// 雲端腳本執行器（v0.50.54）：把一段 Python／Bash／Node 腳本送到 GitHub Actions
// 上跑（workflow_dispatch），等它跑完把輸出拿回來。手機本身不能跑這些，
// GitHub 的 ubuntu runner 可以；用的是使用者既有的 GitHub token 與 repo 設定。
//
// 自動開通（v0.50.63）：CEO 用的是使用者自己的 GitHub token（權限完整），
// 第一次使用時 App 自動建一個專用公開 repo（預設 ai-company-cloud）並用
// Contents API 把 .github/workflows/cloud-script.yml 寫進去，公開 repo 的
// Actions 分鐘數無限，不碰主 repo、不用切公開／私有。手動貼 workflow 只剩
// 當 token 缺 workflow 權限時的備援（設定頁仍可一鍵複製內容）。
//
// 安全設計：腳本以 base64 經 workflow_dispatch inputs 傳遞（不進 shell 字串拼接），
// workflow 裡只用 env 變數接 inputs、language 用 choice 限定三種、timeout 雙層
// （workflow timeout-minutes 15 分鐘 + 腳本本身 timeout 指令），permissions 只有
// contents: read，沒有任何 repo secrets。回傳輸出會遮蔽疑似金鑰並截斷。

import { Preferences } from '@capacitor/preferences';
import { unzipSync } from 'fflate';
import { makeAbortError } from './appError';
import { scanSecrets } from './secretPatterns';
import { loadCeoRepo, loadGhConn } from './ceoStore';
import { recordDiag, recordError, redactSecrets } from './diagnostics';
import {
  GhHttpError,
  cancelWorkflowRun,
  createRepoNamed,
  dispatchWorkflowInputs,
  ensureInitialCommit,
  getArtifactZip,
  getFileContentWithSha,
  getJobLogs,
  getLogin,
  getRepo,
  getRepoTree,
  getRun,
  getRunJobs,
  getWorkflowStatus,
  listRunArtifacts,
  listWorkflowRuns,
  putRepoFile,
  setRepoVisibility,
  type GhRepo,
  type GhRun,
} from './githubBuild';
import {
  cancelTaskRecord,
  failTaskRecord,
  startTaskRecord,
  succeedTaskRecord,
  updateTaskStep,
} from './taskMachine';

export const CLOUD_SCRIPT_WORKFLOW_FILE = 'cloud-script.yml';
export const CLOUD_SCRIPT_WORKFLOW_PATH = '.github/workflows/cloud-script.yml';
export const CLOUD_SCRIPT_MAX_BYTES = 30 * 1024;
export const CLOUD_SCRIPT_DEFAULT_TIMEOUT_SEC = 300;
export const CLOUD_SCRIPT_MAX_TIMEOUT_SEC = 840;
const OUTPUT_MAX_CHARS = 8000;
const ARTIFACT_MAX_BYTES = 2 * 1024 * 1024;
const REPO_CONFIG_KEY = 'ai_company_cloud_script_repo_v1';
export const CLOUD_SCRIPT_DEFAULT_REPO = 'ai-company-cloud';
const CLOUD_REPO_MARKER = 'AI智能公司雲端腳本專用 repo';

export type CloudScriptLanguage = 'python' | 'bash' | 'node';

/**
 * 要貼進目標 repo 的 workflow 內容（.github/workflows/cloud-script.yml）。
 * 這裡是唯一來源：docs/cloud-script-workflow.md 與設定頁複製按鈕都用同一份。
 */
export const CLOUD_SCRIPT_WORKFLOW_YAML = `name: Cloud Script
run-name: Cloud script \${{ inputs.run_name }}

on:
  workflow_dispatch:
    inputs:
      language:
        description: Script language
        required: true
        type: choice
        options:
          - python
          - bash
          - node
      script_b64:
        description: Script content (base64)
        required: true
        type: string
      timeout_seconds:
        description: Script timeout in seconds
        required: false
        default: "300"
        type: string
      run_name:
        description: Run label from the app
        required: false
        default: ""
        type: string

permissions:
  contents: read

jobs:
  run:
    runs-on: ubuntu-latest
    timeout-minutes: 15
    steps:
      - name: Run script
        env:
          LANGUAGE: \${{ inputs.language }}
          SCRIPT_B64: \${{ inputs.script_b64 }}
          TIMEOUT_SECONDS: \${{ inputs.timeout_seconds }}
        run: |
          set +e
          mkdir -p cloud-script-out
          case "$TIMEOUT_SECONDS" in
            ''|*[!0-9]*) TIMEOUT_SECONDS=300 ;;
          esac
          if [ "$TIMEOUT_SECONDS" -gt 840 ]; then TIMEOUT_SECONDS=840; fi
          if [ "$TIMEOUT_SECONDS" -lt 1 ]; then TIMEOUT_SECONDS=300; fi
          printf '%s' "$SCRIPT_B64" | base64 -d > cloud-script-out/script.txt
          case "$LANGUAGE" in
            python) cp cloud-script-out/script.txt cloud-script-out/script.py; CMD="python3 cloud-script-out/script.py" ;;
            node) cp cloud-script-out/script.txt cloud-script-out/script.js; CMD="node cloud-script-out/script.js" ;;
            *) cp cloud-script-out/script.txt cloud-script-out/script.sh; CMD="bash cloud-script-out/script.sh" ;;
          esac
          echo "===== CLOUD SCRIPT OUTPUT START ====="
          timeout -k 10s --signal=TERM "\${TIMEOUT_SECONDS}s" $CMD 2>&1 | tee cloud-script-out/output.raw.txt
          CODE=\${PIPESTATUS[0]}
          echo "===== CLOUD SCRIPT OUTPUT END (exit $CODE) ====="
          head -c 1048576 cloud-script-out/output.raw.txt > cloud-script-out/output.txt
          rm -f cloud-script-out/output.raw.txt
          echo "$CODE" > cloud-script-out/exit-code.txt
          exit "$CODE"
      - name: Upload output
        if: always()
        uses: actions/upload-artifact@v4
        with:
          name: cloud-script-output
          path: |
            cloud-script-out/output.txt
            cloud-script-out/exit-code.txt
          retention-days: 7
          if-no-files-found: ignore
`;

/** 一次性設定步驟（工具偵測不到 workflow、設定頁共用同一份文字） */
export function cloudScriptSetupGuide(slug: string): string {
  const repo = slug || '你的 repo';
  return [
    '雲端腳本還沒設定好：repo「' + repo + '」裡找不到 ' + CLOUD_SCRIPT_WORKFLOW_PATH + '。',
    '只要做一次（約一分鐘）：',
    '1. 用瀏覽器打開 github.com/' + repo + '，點上方「Actions」分頁。',
    '2. 點「New workflow」，再點「set up a workflow yourself」。',
    '3. 把檔名改成 ' + CLOUD_SCRIPT_WORKFLOW_FILE + '（路徑就是 ' + CLOUD_SCRIPT_WORKFLOW_PATH + '）。',
    '4. 把編輯器裡原本的內容全部刪掉，貼上 App 設定頁「雲端腳本」卡片裡「複製 workflow 內容」複製到的整份內容（也可以看 repo 裡 docs/cloud-script-workflow.md）。',
    '5. 點「Commit changes」存到預設分支（main）。',
    '完成後再叫我跑一次腳本就可以了。注意：workflow 必須在預設分支上，GitHub 才允許手動觸發。',
  ].join('\n');
}

// ---------------------------------------------------------------------------
// 設定：專用 repo（留空就用 CEO 目前的 repo）
// ---------------------------------------------------------------------------

/** 解析 "owner/repo"；格式不對回 null（純函式） */
export function parseRepoSlug(slug: string): { owner: string; repo: string; slug: string } | null {
  const s = String(slug ?? '').trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/\/+$/, '');
  const m = /^([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9._-]+)$/.exec(s);
  if (!m) return null;
  return { owner: m[1], repo: m[2], slug: m[1] + '/' + m[2] };
}

export async function loadCloudScriptRepo(): Promise<string> {
  try {
    const { value } = await Preferences.get({ key: REPO_CONFIG_KEY });
    return value && value.trim() ? value.trim() : '';
  } catch {
    return '';
  }
}

export async function saveCloudScriptRepo(slug: string): Promise<void> {
  await Preferences.set({ key: REPO_CONFIG_KEY, value: slug.trim() });
}

export interface CloudScriptTarget {
  owner: string;
  repo: string;
  slug: string;
  /** config = 設定頁專用 repo；ceo-repo = 沿用 CEO 目前的 repo */
  source: 'config' | 'ceo-repo';
}

export async function resolveCloudScriptTarget(): Promise<CloudScriptTarget | null> {
  const configured = parseRepoSlug(await loadCloudScriptRepo());
  if (configured) return { ...configured, source: 'config' };
  const ceo = parseRepoSlug(await loadCeoRepo());
  if (ceo) return { ...ceo, source: 'ceo-repo' };
  return null;
}

export type CloudScriptSetupState =
  | 'ready'
  | 'missing-workflow'
  | 'no-token'
  | 'no-repo'
  | 'error';

export interface CloudScriptSetup {
  state: CloudScriptSetupState;
  slug?: string;
  source?: 'config' | 'ceo-repo';
  message: string;
}

/** 設定檢查（設定頁與工具共用）：token、repo、workflow 三樣齊了才算 ready */
export async function checkCloudScriptSetup(): Promise<CloudScriptSetup> {
  const conn = await loadGhConn();
  if (!conn.token) {
    return { state: 'no-token', message: '還沒有設定 GitHub token，請先在設定頁 GitHub 分頁貼上 token。' };
  }
  const target = await resolveCloudScriptTarget();
  if (!target) {
    return {
      state: 'no-repo',
      message: '尚未開通：按「自動開通」App 會自動建立專用公開 repo ' + CLOUD_SCRIPT_DEFAULT_REPO + ' 並寫入 workflow。',
    };
  }
  const wf = await getWorkflowStatus(conn.token, target.owner, target.repo, CLOUD_SCRIPT_WORKFLOW_FILE);
  if (wf.exists && wf.state && wf.state !== 'active') {
    return { state: 'error', slug: target.slug, source: target.source,
      message: target.slug + ' 的 cloud-script workflow 狀態是 ' + wf.state + '（未啟用），請到 Actions 分頁 Enable 後再試。' };
  }
  if (wf.exists) {
    return {
      state: 'ready',
      slug: target.slug,
      source: target.source,
      message: '已就緒：' + target.slug + ' 的 ' + CLOUD_SCRIPT_WORKFLOW_PATH + ' 可以觸發。',
    };
  }
  if (wf.status === 404) {
    return {
      state: 'missing-workflow',
      slug: target.slug,
      source: target.source,
      message: cloudScriptSetupGuide(target.slug),
    };
  }
  return {
    state: 'error',
    slug: target.slug,
    source: target.source,
    message:
      '檢查 ' + target.slug + ' 的 workflow 失敗（' + (wf.error || '未知錯誤') +
      '）。請確認 token 有這個 repo 的 Actions 權限、repo 名稱正確。',
  };
}


// ---------------------------------------------------------------------------
// 自動開通：專用公開 repo + workflow 檔（冪等，可重複檢查）
// ---------------------------------------------------------------------------

export interface ProvisionApi {
  getLogin(token: string): Promise<{ login: string }>;
  getRepo(token: string, owner: string, repo: string): Promise<GhRepo>;
  createRepo(token: string, name: string): Promise<GhRepo>;
  setPublic(token: string, owner: string, repo: string): Promise<unknown>;
  ensureInitialCommit(token: string, owner: string, repo: string, branch: string): Promise<unknown>;
  listTreePaths(token: string, owner: string, repo: string): Promise<string[]>;
  getFile(token: string, owner: string, repo: string, path: string): Promise<{ content: string; sha: string } | null>;
  putFile(token: string, owner: string, repo: string, path: string, content: string, message: string, sha?: string): Promise<void>;
  workflowStatus(token: string, owner: string, repo: string): Promise<{ exists: boolean; state?: string; status?: number; error?: string }>;
}

const defaultProvisionApi: ProvisionApi = {
  getLogin: (t) => getLogin(t),
  getRepo: (t, o, r) => getRepo(t, o, r),
  createRepo: (t, name) => createRepoNamed(t, name, false, CLOUD_REPO_MARKER + '（GitHub Actions 執行雲端腳本）'),
  setPublic: (t, o, r) => setRepoVisibility(t, o, r, false),
  ensureInitialCommit: (t, o, r, b) => ensureInitialCommit(t, o, r, b),
  listTreePaths: async (t, o, r) => (await getRepoTree(t, o, r)).map((e) => e.path),
  getFile: (t, o, r, path) => getFileContentWithSha(t, o, r, path),
  putFile: (t, o, r, path, content, message, sha) => putRepoFile(t, o, r, path, content, message, sha),
  workflowStatus: (t, o, r) => getWorkflowStatus(t, o, r, CLOUD_SCRIPT_WORKFLOW_FILE),
};

export interface ProvisionResult {
  ok: boolean;
  slug?: string;
  created?: boolean;
  message: string;
  warnings: string[];
}

/** 開通錯誤分類（純函式）：講清楚缺哪個權限 */
export function classifyProvisionError(status: number | undefined, message: string): string {
  const m = message || '';
  if (status === 401) return 'GitHub token 不對或已失效，請在設定頁 GitHub 分頁重新貼 token。';
  if ((status === 403 || status === 404) && /workflow/i.test(m)) {
    return 'token 缺少 workflow 權限，沒辦法自動寫入 ' + CLOUD_SCRIPT_WORKFLOW_PATH +
      '。Classic token 請勾選 workflow scope；fine-grained token 請把 Workflows 設為 Read and write（同時 Contents 與 Actions 也要 Read and write）。改好權限後再按一次自動開通，或用設定頁複製 workflow 內容手動貼一次。';
  }
  if (status === 403 && /rate limit/i.test(m)) return 'GitHub API 觸發 rate limit，請等幾分鐘再試。';
  if (status === 403) {
    return 'token 權限不足（HTTP 403：' + m + '）。自動開通需要：建立 repo、Contents 讀寫、Workflows 讀寫、Actions 讀寫。Classic token 勾 repo + workflow；fine-grained token 對應勾 Administration／Contents／Workflows／Actions 的 Read and write。';
  }
  if (status === 422) return 'GitHub 拒絕這次操作（422：' + m + '），可能是 repo 名稱已被占用或 workflow 內容不被接受。';
  return '自動開通失敗：' + m;
}

function errStatus(e: unknown): number | undefined {
  if (e instanceof GhHttpError) return e.status;
  const st = (e as { status?: unknown } | null)?.status;
  return typeof st === 'number' ? st : undefined;
}
function errMsg(e: unknown): string {
  return redactSecrets(e instanceof Error ? e.message : String(e));
}

/** 這個既有 repo 是不是我們的雲端腳本 repo（或近乎空白、可以接手） */
export function isAdoptableCloudRepo(paths: string[], workflowContent: string | null, readmeContent: string | null): boolean {
  if (workflowContent !== null) return true;
  if (readmeContent && readmeContent.includes(CLOUD_REPO_MARKER)) return true;
  const meaningful = paths.filter((p) => p !== 'README.md' && !p.startsWith('.github/'));
  return meaningful.length === 0;
}

/**
 * 自動開通雲端腳本：確保專用公開 repo 與 cloud-script workflow 存在。
 * 冪等：已開通就只驗證；名稱被無關內容占用自動加 -2／-3 後綴；
 * 既有 repo 是私有的就切公開（公開 Actions 分鐘無限，符合本 App 設計），
 * 切不動就警告額度問題但繼續。成功後把 slug 存進設定。
 */
let provisionChain: Promise<unknown> = Promise.resolve();
export function provisionCloudScript(
  opts: { api?: ProvisionApi; stage?: (text: string) => void; sleepMs?: (ms: number) => Promise<void> } = {},
): Promise<ProvisionResult> {
  const run = provisionChain.then(() => provisionCloudScriptInner(opts));
  provisionChain = run.catch(() => undefined);
  return run;
}
async function provisionCloudScriptInner(
  opts: { api?: ProvisionApi; stage?: (text: string) => void; sleepMs?: (ms: number) => Promise<void> } = {},
): Promise<ProvisionResult> {
  const api = opts.api || defaultProvisionApi;
  const stage = opts.stage || (() => undefined);
  const warnings: string[] = [];
  const conn = await loadGhConn();
  if (!conn.token) {
    return { ok: false, warnings, message: '還沒有設定 GitHub token，請先在設定頁 GitHub 分頁貼上 token（要有 repo + workflow 權限），App 就能自動開通。' };
  }
  const token = conn.token;
  try {
    stage('確認 GitHub 帳號…');
    const { login } = await api.getLogin(token);
    const configured = parseRepoSlug(await loadCloudScriptRepo());
    // 使用者明確指定了別人的 repo：不能代建，只能驗證 workflow
    if (configured && configured.owner.toLowerCase() !== login.toLowerCase()) {
      const wf = await api.workflowStatus(token, configured.owner, configured.repo);
      if (wf.exists) return { ok: true, slug: configured.slug, created: false, warnings, message: '已就緒：' + configured.slug + ' 的 cloud-script workflow 可以觸發。' };
      return { ok: false, slug: configured.slug, warnings, message: '指定的 repo ' + configured.slug + ' 不在你的帳號下，App 不能代建 workflow。請把設定改成你帳號下的 repo 名稱（或留空用 ' + CLOUD_SCRIPT_DEFAULT_REPO + '），App 會自動開通；或照設定頁步驟手動貼一次。' };
    }
    const baseName = configured ? configured.repo : CLOUD_SCRIPT_DEFAULT_REPO;
    const candidates = configured ? [baseName] : [baseName, baseName + '-2', baseName + '-3'];
    let slug = '';
    let repoInfo: GhRepo | null = null;
    let created = false;
    for (const name of candidates) {
      stage('檢查 repo ' + login + '/' + name + '…');
      let info: GhRepo | null = null;
      try {
        info = await api.getRepo(token, login, name);
      } catch (e) {
        if (errStatus(e) !== 404) throw e;
      }
      if (!info) {
        stage('建立公開 repo ' + login + '/' + name + '…');
        info = await api.createRepo(token, name);
        created = true;
        await api.ensureInitialCommit(token, login, name, info.default_branch || 'main').catch(() => undefined);
      } else if (!configured) {
        // 預設名稱已被占用：是我們的（或近乎空白）才接手，否則換下一個後綴
        const [paths, wfFile, readme] = await Promise.all([
          api.listTreePaths(token, login, name).catch(() => [] as string[]),
          api.getFile(token, login, name, CLOUD_SCRIPT_WORKFLOW_PATH).catch(() => null),
          api.getFile(token, login, name, 'README.md').catch(() => null),
        ]);
        if (!isAdoptableCloudRepo(paths, wfFile?.content ?? null, readme?.content ?? null)) {
          warnings.push(login + '/' + name + ' 已有其他內容，改用下一個名稱。');
          continue;
        }
      }
      slug = login + '/' + name;
      repoInfo = info;
      break;
    }
    if (!repoInfo || !slug) {
      return { ok: false, warnings, message: '預設名稱 ' + candidates.join('、') + ' 都被其他內容占用。請在設定頁雲端腳本卡片指定一個專用 repo 名稱，App 會自動建立。' };
    }
    const owner = login;
    const repo = slug.split('/')[1];
    if (repoInfo.private && !created) {
      // 絕不把使用者既有的私有 repo 切公開（可能含私人程式碼）；只有 App 新建的專用 repo 是公開
      warnings.push(slug + ' 是既有私有 repo，維持私有不切公開：雲端腳本會吃私有 repo 每月 2,000 分鐘免費額度。想用無限分鐘請改用 App 自動建立的專用公開 repo（設定留空）。');
    }
    stage('寫入 cloud-script workflow…');
    const existing = await api.getFile(token, owner, repo, CLOUD_SCRIPT_WORKFLOW_PATH);
    if (!existing || existing.content.trim() !== CLOUD_SCRIPT_WORKFLOW_YAML.trim()) {
      await api.putFile(
        token, owner, repo, CLOUD_SCRIPT_WORKFLOW_PATH, CLOUD_SCRIPT_WORKFLOW_YAML,
        existing ? '更新 cloud-script workflow（AI智能公司自動開通）' : '新增 cloud-script workflow（AI智能公司自動開通）',
        existing?.sha || undefined,
      );
    }
    // GitHub 需要一點時間索引新 workflow，短暫重試驗證
    stage('驗證 workflow 可觸發…');
    let wf = await api.workflowStatus(token, owner, repo);
    for (let i = 0; i < 4 && !wf.exists; i++) {
      await (opts.sleepMs ? opts.sleepMs(3000) : sleep(3000));
      wf = await api.workflowStatus(token, owner, repo);
    }
    if (!wf.exists) {
      return { ok: false, slug, created, warnings, message: 'workflow 已寫入 ' + slug + '，但 GitHub 還沒索引到（或 Actions 被停用）。等一分鐘再按一次自動開通檢查；若 repo 的 Actions 分頁顯示停用，請先 Enable。' };
    }
    if (wf.state && wf.state !== 'active') {
      return { ok: false, slug, created, warnings, message: 'workflow 已寫入 ' + slug + '，但狀態是 ' + wf.state + '（未啟用）。請到 Actions 分頁把它 Enable 後再按一次自動開通。' };
    }
    await saveCloudScriptRepo(slug);
    recordDiag({ category: 'tool', source: 'cloudScript.provision', message: '雲端腳本自動開通完成：' + slug, meta: { created } });
    return {
      ok: true, slug, created, warnings,
      message: '已就緒：' + slug + (created ? '（剛自動建立）' : '') + ' 的 cloud-script workflow 可以觸發，公開 repo Actions 分鐘無限。',
    };
  } catch (e) {
    recordError('cloudScript.provision', e, 'tool');
    return { ok: false, warnings, message: classifyProvisionError(errStatus(e), errMsg(e)) };
  }
}

// ---------------------------------------------------------------------------
// 純函式：輸入驗證、dispatch payload、輸出處理（可測）
// ---------------------------------------------------------------------------

export function normalizeLanguage(raw: unknown): CloudScriptLanguage | null {
  const s = String(raw ?? '').trim().toLowerCase();
  if (s === 'python' || s === 'python3' || s === 'py') return 'python';
  if (s === 'bash' || s === 'sh' || s === 'shell') return 'bash';
  if (s === 'node' || s === 'nodejs' || s === 'js' || s === 'javascript') return 'node';
  return null;
}

export interface ValidatedScript {
  language: CloudScriptLanguage;
  script: string;
  timeoutSec: number;
}

export function validateScriptInput(args: Record<string, unknown>): ValidatedScript | { error: string } {
  const language = normalizeLanguage(args.language ?? args.lang ?? 'python');
  if (!language) {
    return { error: 'language 只能是 python、bash 或 node（收到：' + String(args.language ?? args.lang) + '）。' };
  }
  const script = typeof args.script === 'string' ? args.script : typeof args.code === 'string' ? args.code : '';
  if (!script.trim()) return { error: '缺少 script（要跑的腳本內容）。' };
  const bytes = new TextEncoder().encode(script).length;
  if (bytes > CLOUD_SCRIPT_MAX_BYTES) {
    return {
      error:
        '腳本太大（' + bytes + ' bytes，上限 ' + CLOUD_SCRIPT_MAX_BYTES +
        ' bytes）。workflow_dispatch 的 inputs 有大小限制，請把腳本精簡，或拆成多次執行。',
    };
  }
  let timeoutSec = Number(args.timeout_seconds ?? args.timeout ?? CLOUD_SCRIPT_DEFAULT_TIMEOUT_SEC);
  if (!Number.isFinite(timeoutSec) || timeoutSec <= 0) timeoutSec = CLOUD_SCRIPT_DEFAULT_TIMEOUT_SEC;
  timeoutSec = Math.min(CLOUD_SCRIPT_MAX_TIMEOUT_SEC, Math.max(10, Math.round(timeoutSec)));
  return { language, script, timeoutSec };
}

function base64Utf8(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/** 組 workflow_dispatch inputs（腳本 base64，避免引號／換行問題） */
export function buildDispatchInputs(
  v: ValidatedScript,
  runName: string,
): Record<string, string> {
  return {
    language: v.language,
    script_b64: base64Utf8(v.script),
    timeout_seconds: String(v.timeoutSec),
    run_name: runName,
  };
}

/** dispatch／查詢錯誤是不是「workflow 不存在」 */
export function isMissingWorkflowError(status: number | undefined, message: string): boolean {
  if (status === 404) return true;
  return /workflow.*not found|not found.*workflow|no workflow/i.test(message || '');
}

/** 輸出截斷：保留頭尾、中間省略並註明省略字數 */
export function truncateLog(text: string, maxChars: number = OUTPUT_MAX_CHARS): string {
  const s = String(text ?? '');
  if (s.length <= maxChars) return s;
  const head = Math.floor(maxChars * 0.4);
  const tail = maxChars - head;
  const omitted = s.length - head - tail;
  return s.slice(0, head) + '\n…（中間省略 ' + omitted + ' 字）…\n' + s.slice(s.length - tail);
}

/**
 * 從 job log 抽出腳本輸出：去掉 GitHub 每行前面的時間戳，
 * 只留 START／END 標記之間；找不到標記就回清理過的整份 log。
 */
export function extractScriptOutput(log: string): string {
  const cleaned = String(log ?? '')
    .replace(/\x1b\[[0-9;]*m/g, '')
    .split('\n')
    .map((line) => line.replace(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z\s?/, ''))
    .join('\n');
  const start = cleaned.indexOf('===== CLOUD SCRIPT OUTPUT START =====');
  const end = cleaned.indexOf('===== CLOUD SCRIPT OUTPUT END');
  if (start >= 0 && end > start) {
    return cleaned.slice(start + '===== CLOUD SCRIPT OUTPUT START ====='.length, end).replace(/^\n+|\n+$/g, '');
  }
  return cleaned.trim();
}

// ---------------------------------------------------------------------------
// 執行：dispatch → 輪詢 → 取輸出（artifact 優先，log 備援）
// ---------------------------------------------------------------------------

export interface CloudScriptResult {
  ok: boolean;
  text: string;
  /** 腳本輸出（已截斷＋遮蔽），供產物串接 */
  output?: string;
  runUrl?: string;
  conclusion?: string;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(makeAbortError());
      return;
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(makeAbortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function fetchArtifactOutput(
  token: string,
  target: CloudScriptTarget,
  runId: number,
): Promise<{ output?: string; artifactNames: string[] }> {
  const names: string[] = [];
  try {
    const arts = await listRunArtifacts(token, target.owner, target.repo, runId);
    for (const a of arts) names.push(a.name + '（' + a.size_in_bytes + ' bytes）');
    const out = arts.find((a) => a.name === 'cloud-script-output' && !a.expired);
    if (!out || out.size_in_bytes > ARTIFACT_MAX_BYTES) return { artifactNames: names };
    const zip = await getArtifactZip(token, target.owner, target.repo, out.id);
    const files = unzipSync(zip);
    const key = Object.keys(files).find((k) => k.endsWith('output.txt'));
    if (!key) return { artifactNames: names };
    return { output: new TextDecoder().decode(files[key]), artifactNames: names };
  } catch {
    return { artifactNames: names };
  }
}

async function fetchLogOutput(
  token: string,
  target: CloudScriptTarget,
  runId: number,
): Promise<string> {
  try {
    const jobs = await getRunJobs(token, target.owner, target.repo, runId);
    const parts: string[] = [];
    for (const job of jobs.slice(0, 3)) {
      try {
        parts.push(extractScriptOutput(await getJobLogs(token, target.owner, target.repo, job.id)));
      } catch {
        /* 單一 job log 抓不到就跳過 */
      }
    }
    return parts.filter(Boolean).join('\n');
  } catch {
    return '';
  }
}

export async function runCloudScript(
  args: Record<string, unknown>,
  opts: { signal?: AbortSignal; stage?: (text: string) => void } = {},
): Promise<CloudScriptResult> {
  const validated = validateScriptInput(args);
  if ('error' in validated) return { ok: false, text: 'run_cloud_script：' + validated.error };
  const secretKinds = scanSecrets(validated.script);
  if (secretKinds.length) {
    return { ok: false, text: 'run_cloud_script：腳本裡偵測到疑似祕密（' + secretKinds.join('、') + '），雲端 repo 與 Actions log 可能公開，已擋下不送出。請把金鑰改成環境變數或移除後再跑。' };
  }

  const taskId = 'cloud-script-' + Date.now().toString(36) + '-' + Math.floor(Math.random() * 46656).toString(36);
  const label = '雲端腳本（' + validated.language + '）';
  startTaskRecord({ id: taskId, kind: 'script', label, step: '檢查設定' });
  const stage = (text: string) => {
    updateTaskStep(taskId, text);
    opts.stage?.(text);
  };

  // 使用者取消時要能同步取消雲端 run，不要讓它在背景繼續跑
  let activeRun: { token: string; target: CloudScriptTarget; runId: number } | null = null;
  let dispatchedInfo: { token: string; target: CloudScriptTarget; runName: string } | null = null;
  try {
    const conn = await loadGhConn();
    if (!conn.token) {
      failTaskRecord(taskId, '沒有 GitHub token');
      return {
        ok: false,
        text: 'run_cloud_script：還沒有設定 GitHub token，雲端腳本要用使用者自己的 GitHub Actions 跑。請使用者在設定頁 GitHub 分頁貼一次 token（要有目標 repo 的 Actions 讀寫權限）。',
      };
    }
    let target = await resolveCloudScriptTarget();
    // 第一次使用或 workflow 不存在：自動開通專用公開 repo，不用使用者手動貼
    let wf = target
      ? await getWorkflowStatus(conn.token, target.owner, target.repo, CLOUD_SCRIPT_WORKFLOW_FILE)
      : null;
    if (!target || (wf && !wf.exists && wf.status === 404)) {
      stage('自動開通雲端腳本專用 repo…');
      const prov = await provisionCloudScript({ stage });
      if (!prov.ok || !prov.slug) {
        failTaskRecord(taskId, '自動開通失敗');
        return { ok: false, text: 'run_cloud_script：' + prov.message };
      }
      const parsed = parseRepoSlug(prov.slug);
      if (!parsed) {
        failTaskRecord(taskId, '開通結果異常');
        return { ok: false, text: 'run_cloud_script：自動開通回傳的 repo 格式異常：' + prov.slug };
      }
      target = { ...parsed, source: 'config' };
      wf = await getWorkflowStatus(conn.token, target.owner, target.repo, CLOUD_SCRIPT_WORKFLOW_FILE);
    }
    if (!target || !wf) {
      failTaskRecord(taskId, '沒有指定 repo');
      return { ok: false, text: 'run_cloud_script：雲端腳本 repo 尚未就緒，請到設定頁 CEO 分頁「雲端腳本」卡片按自動開通。' };
    }
    if (wf.exists && wf.state && wf.state !== 'active') {
      failTaskRecord(taskId, 'workflow 未啟用：' + wf.state);
      return {
        ok: false,
        text:
          'run_cloud_script：' + target.slug + ' 的 cloud-script workflow 目前狀態是 ' + wf.state +
          '（未啟用）。請使用者到 GitHub repo 的 Actions 分頁把它 Enable 後再試。',
      };
    }

    // 預設分支（workflow_dispatch 只能觸發預設分支上的 workflow）
    let branch = 'main';
    try {
      branch = (await getRepo(conn.token, target.owner, target.repo)).default_branch || 'main';
    } catch {
      /* 拿不到就用 main 試 */
    }

    const runName = taskId;
    const dispatchedAt = Date.now();
    dispatchedInfo = { token: conn.token, target, runName };
    stage('把腳本送到 GitHub Actions（' + target.slug + '）…');
    const dispatched = await dispatchWorkflowInputs(
      conn.token,
      target.owner,
      target.repo,
      CLOUD_SCRIPT_WORKFLOW_FILE,
      branch,
      buildDispatchInputs(validated, runName),
    );
    if (!dispatched.ok) {
      const errMsg = dispatched.error || '未知錯誤';
      failTaskRecord(taskId, errMsg);
      recordError('cloudScript.dispatch', new Error(errMsg), 'tool');
      if (isMissingWorkflowError(dispatched.status, errMsg)) {
        return { ok: false, text: 'run_cloud_script：workflow 剛開通可能還在索引中，請等一分鐘再試；若持續失敗，到設定頁 CEO 分頁「雲端腳本」卡片按自動開通檢查。' };
      }
      if (dispatched.status === 422) {
        return {
          ok: false,
          text:
            'run_cloud_script：GitHub 拒絕觸發（422：' + errMsg + '）。通常是 workflow 還沒在預設分支（' +
            branch + '）上、或 workflow 內容跟 App 預期的 inputs 不一樣。到設定頁按自動開通會自動修復 workflow 內容。',
        };
      }
      if (dispatched.status === 401 || dispatched.status === 403) {
        return {
          ok: false,
          text:
            'run_cloud_script：token 權限不足（HTTP ' + dispatched.status + '：' + errMsg +
            '）。請確認 token 有 ' + target.slug + ' 的 Actions 讀寫權限（fine-grained token 要勾 Actions: Read and write）。',
        };
      }
      return { ok: false, text: 'run_cloud_script：觸發失敗：' + errMsg };
    }

    // 輪詢：先找到自己剛觸發的那次 run（run-name 帶唯一標籤），再等它跑完
    const deadline = dispatchedAt + (validated.timeoutSec + 240) * 1000;
    let run: GhRun | null = null;
    stage('等 GitHub Actions 開始跑…');
    while (!run && Date.now() < deadline) {
      await sleep(5000, opts.signal);
      try {
        const runs = await listWorkflowRuns(conn.token, target.owner, target.repo, CLOUD_SCRIPT_WORKFLOW_FILE, 10);
        // 只認 run_name 唯一標籤，絕不用時間猜（會誤認別人的 run）
        run = runs.find((r) => (r.display_title || '').includes(runName)) || null;
      } catch {
        /* 查詢偶爾失敗就下一輪再試 */
      }
    }
    if (!run) {
      failTaskRecord(taskId, '找不到剛觸發的 run');
      recordError('cloudScript.poll', new Error('dispatch 後找不到 run'), 'tool');
      return {
        ok: false,
        text:
          'run_cloud_script：已送出觸發，但在 ' + target.slug +
          ' 找不到這次執行（可能 Actions 排隊太久或被停用）。請到 GitHub repo 的 Actions 分頁看 Cloud Script 的執行狀況。',
      };
    }

    activeRun = { token: conn.token, target, runId: run.id };
    let pollFails = 0;
    while (run.status !== 'completed' && Date.now() < deadline) {
      stage('雲端腳本執行中（' + run.status + '）…');
      await sleep(5000, opts.signal);
      try {
        run = await getRun(conn.token, target.owner, target.repo, run.id);
        pollFails = 0;
      } catch (e) {
        pollFails += 1;
        if (pollFails >= 8) throw e;
      }
    }

    if (run.status !== 'completed') {
      // 整體逾時：取消 run，不要讓它在雲端繼續燒分鐘數
      await cancelWorkflowRun(conn.token, target.owner, target.repo, run.id).catch(() => false);
      failTaskRecord(taskId, '整體逾時，已取消 run');
      recordError('cloudScript.timeout', new Error('cloud script overall timeout'), 'timeout');
      return {
        ok: false,
        runUrl: run.html_url,
        text:
          'run_cloud_script：等太久了（超過 ' + Math.round((validated.timeoutSec + 240) / 60) +
          ' 分鐘），已取消這次執行。run：' + run.html_url +
          '。腳本可能卡住或 Actions 排隊太久，可以把 timeout_seconds 加大（上限 ' +
          CLOUD_SCRIPT_MAX_TIMEOUT_SEC + '）或把腳本拆小再試。',
      };
    }

    stage('取回腳本輸出…');
    const artifact = await fetchArtifactOutput(conn.token, target, run.id);
    let rawOutput = artifact.output ?? '';
    if (!rawOutput) rawOutput = await fetchLogOutput(conn.token, target, run.id);
    const output = truncateLog(redactSecrets(rawOutput.trim()));
    const ok = run.conclusion === 'success';
    const seconds = Math.max(
      0,
      Math.round((Date.parse(run.updated_at) - Date.parse(run.created_at)) / 1000),
    );
    if (ok) {
      succeedTaskRecord(taskId, '完成');
      recordDiag({
        category: 'tool',
        source: 'cloudScript.run',
        message: '雲端腳本成功（' + validated.language + '，' + target.slug + '）',
        meta: { seconds, outputChars: output.length },
      });
    } else {
      failTaskRecord(taskId, 'conclusion=' + (run.conclusion || 'unknown'));
      recordError(
        'cloudScript.run',
        new Error('cloud script conclusion=' + (run.conclusion || 'unknown')),
        'tool',
      );
    }
    const lines: string[] = [
      'run_cloud_script：' +
        (ok ? '執行成功' : '執行失敗（' + (run.conclusion || 'unknown') + '）') +
        '（' + validated.language + '，' + target.slug + '，約 ' + seconds + ' 秒）',
      'run：' + run.html_url,
    ];
    if (artifact.artifactNames.length) lines.push('產物：' + artifact.artifactNames.join('、'));
    lines.push('輸出：\n' + (output || '（沒有輸出）'));
    if (!ok && /exit 124|timed out/i.test(rawOutput)) {
      lines.push('（看起來是腳本超過 timeout_seconds=' + validated.timeoutSec + ' 被中斷，可以加大或拆小。）');
    }
    return { ok, text: lines.join('\n'), output, runUrl: run.html_url, conclusion: run.conclusion || undefined };
  } catch (e) {
    if (opts.signal?.aborted) {
      cancelTaskRecord(taskId, '使用者取消');
      if (activeRun) {
        void cancelWorkflowRun(activeRun.token, activeRun.target.owner, activeRun.target.repo, activeRun.runId).catch(
          () => false,
        );
      } else if (dispatchedInfo) {
        const info = dispatchedInfo;
        void (async () => {
          for (let i = 0; i < 6; i++) {
            const runs = await listWorkflowRuns(info.token, info.target.owner, info.target.repo, CLOUD_SCRIPT_WORKFLOW_FILE, 10).catch(() => []);
            const mine = runs.find((r) => (r.display_title || '').includes(info.runName));
            if (mine) { await cancelWorkflowRun(info.token, info.target.owner, info.target.repo, mine.id).catch(() => false); return; }
            await new Promise((r) => setTimeout(r, 5000));
          }
        })();
      }
      throw makeAbortError();
    }
    failTaskRecord(taskId, e);
    recordError('cloudScript.run', e, 'tool');
    return {
      ok: false,
      text: 'run_cloud_script：失敗：' + redactSecrets(e instanceof Error ? e.message : String(e)),
    };
  }
}

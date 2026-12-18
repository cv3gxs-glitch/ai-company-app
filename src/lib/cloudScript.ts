// 雲端腳本執行器（v0.50.54）：把一段 Python／Bash／Node 腳本送到 GitHub Actions
// 上跑（workflow_dispatch），等它跑完把輸出拿回來。手機本身不能跑這些，
// GitHub 的 ubuntu runner 可以；用的是使用者既有的 GitHub token 與 repo 設定。
//
// 一次性設定：目標 repo 需要一支 .github/workflows/cloud-script.yml。
// 這支 workflow 沒辦法由 App 自動建立（token 權限與 GitHub 限制），
// 使用者要在 GitHub 網頁貼上一次（內容見 WORKFLOW_YAML 與 docs/cloud-script-workflow.md，
// 設定頁「雲端腳本」卡片也能一鍵複製）。偵測不到 workflow 時工具會回傳完整步驟。
//
// 安全設計：腳本以 base64 經 workflow_dispatch inputs 傳遞（不進 shell 字串拼接），
// workflow 裡只用 env 變數接 inputs、language 用 choice 限定三種、timeout 雙層
// （workflow timeout-minutes 15 分鐘 + 腳本本身 timeout 指令），permissions 只有
// contents: read，沒有任何 repo secrets。回傳輸出會遮蔽疑似金鑰並截斷。

import { Preferences } from '@capacitor/preferences';
import { unzipSync } from 'fflate';
import { makeAbortError } from './appError';
import { loadCeoRepo, loadGhConn } from './ceoStore';
import { recordDiag, recordError, redactSecrets } from './diagnostics';
import {
  cancelWorkflowRun,
  dispatchWorkflowInputs,
  getArtifactZip,
  getJobLogs,
  getRepo,
  getRun,
  getRunJobs,
  getWorkflowStatus,
  listRunArtifacts,
  listWorkflowRuns,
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
          timeout --signal=TERM "\${TIMEOUT_SECONDS}s" $CMD 2>&1 | tee cloud-script-out/output.raw.txt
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
          path: cloud-script-out/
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
      message: '還沒有指定雲端腳本要用的 repo：請在設定頁「雲端腳本」卡片填 owner/repo，或先讓 CEO 設定目前的 repo。',
    };
  }
  const wf = await getWorkflowStatus(conn.token, target.owner, target.repo, CLOUD_SCRIPT_WORKFLOW_FILE);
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

  const taskId = 'cloud-script-' + Date.now().toString(36) + '-' + Math.floor(Math.random() * 46656).toString(36);
  const label = '雲端腳本（' + validated.language + '）';
  startTaskRecord({ id: taskId, kind: 'script', label, step: '檢查設定' });
  const stage = (text: string) => {
    updateTaskStep(taskId, text);
    opts.stage?.(text);
  };

  // 使用者取消時要能同步取消雲端 run，不要讓它在背景繼續跑
  let activeRun: { token: string; target: CloudScriptTarget; runId: number } | null = null;
  try {
    const conn = await loadGhConn();
    if (!conn.token) {
      failTaskRecord(taskId, '沒有 GitHub token');
      return {
        ok: false,
        text: 'run_cloud_script：還沒有設定 GitHub token，雲端腳本要用使用者自己的 GitHub Actions 跑。請使用者在設定頁 GitHub 分頁貼一次 token（要有目標 repo 的 Actions 讀寫權限）。',
      };
    }
    const target = await resolveCloudScriptTarget();
    if (!target) {
      failTaskRecord(taskId, '沒有指定 repo');
      return {
        ok: false,
        text: 'run_cloud_script：還沒有指定雲端腳本要用的 repo。請使用者在設定頁「雲端腳本」卡片填 owner/repo，或先用 github_set_repo 設定目前的 repo。',
      };
    }

    stage('檢查 ' + target.slug + ' 的 cloud-script workflow…');
    const wf = await getWorkflowStatus(conn.token, target.owner, target.repo, CLOUD_SCRIPT_WORKFLOW_FILE);
    if (!wf.exists && wf.status === 404) {
      failTaskRecord(taskId, 'workflow 不存在');
      return { ok: false, text: 'run_cloud_script：\n' + cloudScriptSetupGuide(target.slug) };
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
        return { ok: false, text: 'run_cloud_script：\n' + cloudScriptSetupGuide(target.slug) };
      }
      if (dispatched.status === 422) {
        return {
          ok: false,
          text:
            'run_cloud_script：GitHub 拒絕觸發（422：' + errMsg + '）。通常是 workflow 還沒在預設分支（' +
            branch + '）上、或 workflow 內容跟 App 預期的 inputs 不一樣。\n' + cloudScriptSetupGuide(target.slug),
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
        run =
          runs.find((r) => (r.display_title || '').includes(runName)) ||
          runs.find((r) => Date.parse(r.created_at) >= dispatchedAt - 30000) ||
          null;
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

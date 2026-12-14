// CEO 代理人：對話 → 讀 repo → 寫程式 → 推 GitHub → 等 Actions → 看 log 修錯 → 交 APK。
// 自動修錯不設次數上限（使用者可按停止）；同一個錯重複出現會自動換模型。

import { chat, type ChatMessage } from './llm';
import { keyVision, type AppSettings, type KeyEntry } from './store';
import { isNative, LocalModel } from './native';
import {
  GhConflictError,
  dispatchWorkflow,
  getBranchHead,
  getJobLogs,
  getReleaseByTag,
  getRepo,
  getRepoFile,
  getRepoTree,
  getRunJobs,
  latestRelease,
  listRuns,
  pushChanges,
  workflowFilesIn,
  type GhJob,
  type GhRelease,
  type GhRepo,
  type GhRun,
  type GhTreeEntry,
} from './githubBuild';
import { singleFileProject, workflowYml } from './androidTemplate';
import { CEO_ACTION_PROTOCOL, CEO_SYSTEM_RULES, CEO_TOOL_PROMPT, runCeoTool, type CeoToolCtx } from './ceoTools';
import {
  addCeoMessage,
  getCeoState,
  getCeoTask,
  hydrateCeo,
  loadGhConn,
  loadCeoRepo,
  patchCeoTask,
  setCeoRuntime,
  upsertCeoTask,
  type CeoTask,
} from './ceoStore';

const ABORT_MSG = '__CEO_ABORT__';

function abortError(): Error {
  return new Error(ABORT_MSG);
}

function isAbort(e: unknown): boolean {
  if (!e) return false;
  if (e instanceof Error && e.message === ABORT_MSG) return true;
  const name = (e as { name?: string })?.name;
  return name === 'AbortError';
}

function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError();
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

let currentAbort: AbortController | null = null;

export function stopCeo(): void {
  currentAbort?.abort();
}

function cleanIncoming(text: string): string {
  // 移除換行與多餘空白，當成標題
  return text.replace(/\s+/g, ' ').trim().slice(0, 40) || '新任務';
}

function extractRepoTarget(text: string, saved: string): string {
  const url = /https?:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)/i.exec(text);
  if (url) return url[1] + '/' + url[2].replace(/\.git$/i, '');
  const kw =
    /(?:丟到|推到|放到|上傳到|傳到|寫到|存到|repo|repository|儲存庫)\s*(?:是|到|在|:|：)?\s*([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/i.exec(
      text,
    );
  if (kw) return kw[1].replace(/\.git$/i, '');
  return saved.trim().replace(/\.git$/i, '');
}

function stripDataUrl(s: string): string {
  const i = s.indexOf(',');
  return i >= 0 ? s.slice(i + 1) : s;
}

// ---------------------------------------------------------------------------
// 訊息解析：模型用 <ceo> JSON 陣列呼叫工具
// ---------------------------------------------------------------------------

export interface CeoAction {
  tool: string;
  args: Record<string, unknown>;
}

interface ParsedResponse {
  actions: CeoAction[];
  prose: string;
  invalid?: string;
}

function parseCeoResponse(raw: string): ParsedResponse {
  const text = raw.trim();
  let jsonText = '';
  let prose = text;
  const tag = /<ceo>([\s\S]*?)<\/ceo>/i.exec(text);
  if (tag) {
    jsonText = tag[1].trim();
    prose = (text.slice(0, tag.index) + text.slice(tag.index + tag[0].length)).trim();
  } else {
    const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
    if (fence && /"tool"/.test(fence[1])) {
      jsonText = fence[1].trim();
      prose = text.replace(fence[0], '').trim();
    } else if (/^\s*[\[{]/.test(text) && /"tool"/.test(text)) {
      jsonText = text;
      prose = '';
    }
  }
  if (!jsonText) return { actions: [], prose };
  try {
    const data: unknown = JSON.parse(jsonText);
    const rawList: unknown[] = Array.isArray(data) ? data : [data];
    const flat: unknown[] = [];
    for (const item of rawList) {
      if (item && typeof item === 'object' && Array.isArray((item as { calls?: unknown[] }).calls)) {
        flat.push(...((item as { calls: unknown[] }).calls || []));
      } else {
        flat.push(item);
      }
    }
    const actions: CeoAction[] = [];
    for (const item of flat) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const tool = String(rec.tool ?? rec.name ?? '').trim();
      let args: unknown = rec.args ?? rec.arguments ?? {};
      if (typeof args === 'string') {
        try {
          args = JSON.parse(args);
        } catch {
          args = {};
        }
      }
      if (tool) {
        actions.push({
          tool,
          args: args && typeof args === 'object' ? (args as Record<string, unknown>) : {},
        });
      }
    }
    if (actions.length === 0) return { actions: [], prose, invalid: '區塊裡沒有可用的 tool 呼叫' };
    return { actions, prose };
  } catch (e) {
    return {
      actions: [],
      prose,
      invalid: e instanceof Error ? e.message : 'JSON 解析失敗',
    };
  }
}

// ---------------------------------------------------------------------------
// 模型呼叫（自動換模型、失敗重試、maxTokens 自動降）
// ---------------------------------------------------------------------------

function usableKeys(keys: KeyEntry[]): KeyEntry[] {
  return keys.filter((k) => !!k.apiKey && !!k.baseUrl && !!k.model);
}

function orderedCandidates(
  keys: KeyEntry[],
  settings: AppSettings,
  choice: string,
  needVision: boolean,
  offset: number,
): KeyEntry[] {
  const usable = usableKeys(keys);
  const order = settings.brainOrder ?? [];
  const idx = (k: KeyEntry) => {
    const i = order.indexOf(k.id);
    return i < 0 ? 1000 : i;
  };
  let list = usable.slice().sort((a, b) => idx(a) - idx(b));
  if (choice.startsWith('key:')) {
    const preferred = usable.find((k) => k.id === choice.slice(4));
    if (preferred) {
      list = [preferred, ...list.filter((k) => k.id !== preferred.id)];
    }
  }
  if (needVision) {
    list = [...list.filter((k) => keyVision(k)), ...list.filter((k) => !keyVision(k))];
  }
  if (offset > 0 && list.length > 1) {
    const n = offset % list.length;
    list = [...list.slice(n), ...list.slice(0, n)];
  }
  return list;
}

async function callModel(
  messages: ChatMessage[],
  systemPrompt: string,
  opts: {
    keys: KeyEntry[];
    settings: AppSettings;
    choice: string;
    signal?: AbortSignal;
    maxTokens?: number;
    images?: string[];
    modelOffset?: number;
    allowLocal?: boolean;
  },
): Promise<{ text: string; label: string }> {
  const candidates = orderedCandidates(
    opts.keys,
    opts.settings,
    opts.choice,
    (opts.images?.length ?? 0) > 0,
    opts.modelOffset ?? 0,
  );
  if (candidates.length === 0) {
    if (opts.allowLocal && isNative() && (opts.choice === 'local' || !opts.images?.length)) {
      const last = [...messages].reverse().find((m) => m.role === 'user');
      const text = typeof last?.content === 'string' ? last.content : '';
      const r = await LocalModel.localChat({
        text,
        system: systemPrompt,
        maxNumTokens: 8192,
        imageBase64: opts.images?.[0] ? stripDataUrl(opts.images[0]) : '',
      });
      return { text: r.text, label: '地端 · Gemma 4 E2B' };
    }
    throw new Error('目前沒有可用的雲端模型金鑰，請先到「設定」新增一組金鑰（寫程式需要雲端模型）。');
  }

  const baseTokens = opts.maxTokens ?? 8192;
  const tokenSteps = Array.from(new Set([baseTokens, 4096, 2048])).filter((n) => n > 0);
  const errors: string[] = [];

  // 網路／額度這類暫時錯誤，整輪候選模型輪完後再等 5 秒重試，共 3 輪
  for (let round = 0; round < 3; round++) {
    checkAbort(opts.signal);
    for (const key of candidates) {
      checkAbort(opts.signal);
      const label = key.label || key.model;
      for (const maxTokens of tokenSteps) {
        try {
          const res = await chat(key, messages, {
            systemPrompt,
            images: opts.images,
            maxTokens,
            signal: opts.signal,
          });
          if (res.text && res.text.trim()) return { text: res.text, label };
          errors.push(label + '：沒有回傳內容');
          break;
        } catch (e) {
          if (isAbort(e) || opts.signal?.aborted) throw abortError();
          const msg = e instanceof Error ? e.message : String(e);
          errors.push(label + '：' + msg.slice(0, 200));
          // 金鑰錯誤或模型不存在，換下一組
          if (/401|403|invalid|unauthorized|api key|not found|404/i.test(msg)) break;
          // 輸出上限錯誤：降低 max_tokens 再試一次同一個模型
          if (/max_tokens|maximum|context length|too large|token limit|exceeds/i.test(msg)) continue;
          break;
        }
      }
    }
    if (round < 2) {
      try {
        await sleep(5000, opts.signal);
      } catch (e) {
        throw isAbort(e) ? abortError() : e;
      }
    }
  }
  const detail = errors.slice(-3).join('\n');
  throw new Error('所有模型都打不通：\n' + detail);
}

function trimHistory(msgs: ChatMessage[], maxChars = 110000): ChatMessage[] {
  let total = msgs.reduce((n, m) => n + (typeof m.content === 'string' ? m.content.length : 0), 0);
  if (total <= maxChars) return msgs;
  const out = msgs.slice();
  // 保留第一則（需求）與最新的內容；中間舊的工具結果先縮短
  for (let i = 1; i < out.length - 3 && total > maxChars; i++) {
    const c = out[i].content;
    if (typeof c !== 'string' || c.length < 2000) continue;
    const keep = 600;
    const cut = c.length - keep;
    out[i] = { role: out[i].role, content: c.slice(0, 1200) + '\n…（中間省略）…\n' + c.slice(c.length - keep) };
    total -= cut - 1200;
  }
  return out;
}

// ---------------------------------------------------------------------------
// 任務執行
// ---------------------------------------------------------------------------

interface StagedFile {
  content: string;
}

interface RunCtx {
  task: CeoTask;
  token: string;
  login: string;
  keys: KeyEntry[];
  settings: AppSettings;
  choice: string;
  images: string[];
  signal: AbortSignal;
  owner: string;
  repo: string;
  branch: string;
  repoInfo: GhRepo;
  tree: GhTreeEntry[];
  treePaths: Set<string>;
  headSha: string;
  stagedWrites: Record<string, StagedFile>;
  stagedDeletes: Set<string>;
  filesTouched: Set<string>;
  messages: ChatMessage[];
  systemPrompt: string;
  modelOffset: number;
  lastFingerprint: string;
  toolCtx: CeoToolCtx;
  seeded: string[];
  lastNotifyAt: number;
}

function makeTask(requirement: string, repo: string): CeoTask {
  return {
    id: 't_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36),
    title: cleanIncoming(requirement),
    requirement,
    repo,
    branch: '',
    status: 'running',
    phase: '準備中',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    attempts: 0,
  };
}

function stageOf(ctx: RunCtx, text: string): void {
  setCeoRuntime({ stage: text });
  patchCeoTask(ctx.task.id, { phase: text });
  ctx.task = { ...ctx.task, phase: text };
  if (isNative()) {
    const now = Date.now();
    if (now - ctx.lastNotifyAt > 1500) {
      ctx.lastNotifyAt = now;
      void LocalModel.ceoKeepAlive({ title: 'CEO 工作中：' + ctx.task.title, text }).catch(() => undefined);
    }
  }
}

function buildSystemPrompt(ctx: RunCtx): string {
  const lines: string[] = [];
  lines.push('請一律使用繁體中文（台灣用語）回覆與寫給使用者的說明。');
  lines.push(CEO_SYSTEM_RULES);
  lines.push(CEO_ACTION_PROTOCOL);
  lines.push(CEO_TOOL_PROMPT);
  lines.push(
    `目前目標 GitHub repo：${ctx.owner}/${ctx.repo}\n分支：${ctx.branch}\n` +
      '這個 repo 已經（或等一下會）有標準 Android Gradle 專案結構與 GitHub Actions workflow；' +
      '原始碼通常放在 app/src/main/java/...、版面在 app/src/main/res/layout/、網頁檔可放 app/src/main/assets/。',
  );
  return lines.join('\n\n');
}

function initialPrompt(ctx: RunCtx, requirement: string, imagesCount: number): string {
  const paths = Array.from(ctx.treePaths).sort();
  const list = paths.slice(0, 260).join('\n');
  const more = paths.length > 260 ? `\n…還有 ${paths.length - 260} 個檔案` : '';
  const seeded =
    ctx.seeded.length > 0
      ? `\n【系統已先幫你把標準專案模板放進暫存變更】\n${ctx.seeded.join(', ')}\n（可以直接改其中檔案；commit 時會一起推上去）`
      : '';
  return (
    `【使用者需求】\n${requirement}\n` +
    (imagesCount > 0 ? `\n（使用者附了 ${imagesCount} 張圖片，你可以在這一輪看到）\n` : '') +
    `\n【目前 repo 檔案清單（${ctx.owner}/${ctx.repo}，分支 ${ctx.branch}）】\n${list || '（空 repo）'}${more}` +
    seeded +
    `\n\n請開始：需要先看哪些檔案就用 read_file；寫好程式用 write_file 寫完整檔案，然後用 commit 推上 GitHub。` +
    `\n如果你覺得需求還需要問使用者，直接回文字問，不要呼叫工具。`
  );
}

async function initRepoCtx(
  task: CeoTask,
  token: string,
  login: string,
  keys: KeyEntry[],
  settings: AppSettings,
  choice: string,
  images: string[],
  signal: AbortSignal,
  requirement: string,
): Promise<RunCtx> {
  const [owner, repo] = task.repo.split('/');
  if (!owner || !repo) throw new Error('repo 格式要是 owner/repo。');
  let repoInfo: GhRepo;
  try {
    repoInfo = await getRepo(token, owner, repo);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (/404|not found/i.test(msg)) {
      throw new Error(
        `找不到 repo「${task.repo}」（或 token 沒有權限）。請確認 repo 名稱正確，` +
          '且 token 有 Contents、Actions、Workflows 的讀寫權限。',
      );
    }
    throw e;
  }
  const branch = repoInfo.default_branch || 'main';
  let tree: GhTreeEntry[] = [];
  try {
    tree = await getRepoTree(token, owner, repo, branch);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (/empty|409/i.test(msg)) tree = [];
    else throw e;
  }
  let headSha = '';
  try {
    headSha = await getBranchHead(token, owner, repo, branch);
  } catch {
    headSha = '';
  }

  const treePaths = new Set<string>();
  for (const e of tree) if (e.type === 'blob') treePaths.add(e.path);

  const stagedWrites: Record<string, StagedFile> = {};
  const stagedDeletes = new Set<string>();
  const filesTouched = new Set<string>();
  const seeded: string[] = [];

  const hasGradle = tree.some((e) => /(^|\/)settings\.gradle(\.kts)?$/.test(e.path));
  const workflows = workflowFilesIn(tree);
  const appName = repo;
  const base = singleFileProject({ name: appName, lang: 'kotlin' });
  const fixBranch = (yml: string) => yml.replace(/branches:\s*\[main\]/, `branches: [${branch}]`);
  if (!hasGradle) {
    for (const [path, content] of Object.entries(base)) {
      if (!treePaths.has(path)) {
        const fixed = path.endsWith('build.yml') ? fixBranch(content) : content;
        stagedWrites[path] = { content: fixed };
        treePaths.add(path);
        filesTouched.add(path);
        seeded.push(path);
      }
    }
  } else if (workflows.length === 0) {
    const path = '.github/workflows/build.yml';
    if (!treePaths.has(path)) {
      stagedWrites[path] = { content: fixBranch(workflowYml()) };
      treePaths.add(path);
      filesTouched.add(path);
      seeded.push(path);
    }
  }

  const toolCtx: CeoToolCtx = {
    settings,
    keys,
    images,
    online: typeof navigator === 'undefined' ? true : navigator.onLine !== false,
    signal,
    stage: (s: string) => {
      setCeoRuntime({ stage: s });
    },
  };

  const ctx: RunCtx = {
    task: { ...task, branch },
    token,
    login,
    keys,
    settings,
    choice,
    images,
    signal,
    owner,
    repo,
    branch,
    repoInfo,
    tree,
    treePaths,
    headSha,
    stagedWrites,
    stagedDeletes,
    filesTouched,
    messages: [],
    systemPrompt: '',
    modelOffset: 0,
    lastFingerprint: task.lastFingerprint || '',
    toolCtx,
    seeded,
    lastNotifyAt: 0,
  };
  ctx.systemPrompt = buildSystemPrompt(ctx);
  if (task.lastFingerprint) ctx.lastFingerprint = task.lastFingerprint;
  return ctx;
}

function normalizePath(p: string): string {
  let path = p.trim().replace(/\\/g, '/');
  while (path.startsWith('./')) path = path.slice(2);
  path = path.replace(/^\/+/, '');
  if (!path || path.includes('..')) throw new Error('檔案路徑不對：' + p);
  return path;
}

function listFilesText(ctx: RunCtx, prefix: string): string {
  const pre = prefix.trim().replace(/^\/+/, '').replace(/\/+$/, '');
  const paths = Array.from(ctx.treePaths)
    .filter((p) => !ctx.stagedDeletes.has(p))
    .filter((p) => (pre ? p === pre || p.startsWith(pre + '/') : true))
    .sort();
  if (paths.length === 0) return '（沒有符合的檔案）';
  const shown = paths.slice(0, 400);
  return (
    shown.join('\n') +
    (paths.length > shown.length ? `\n…還有 ${paths.length - shown.length} 個檔案` : '')
  ).slice(0, 8000);
}

async function readFileText(ctx: RunCtx, rawPath: string): Promise<string> {
  const path = normalizePath(rawPath);
  if (ctx.stagedWrites[path]) {
    return ctx.stagedWrites[path].content.slice(0, 26000);
  }
  if (!ctx.treePaths.has(path)) return '（檔案不存在）';
  try {
    const content = await getRepoFile(ctx.token, ctx.owner, ctx.repo, path, ctx.branch);
    return content.slice(0, 26000) + (content.length > 26000 ? '\n…（內容太長，後面省略）' : '');
  } catch (e) {
    return '讀取失敗：' + (e instanceof Error ? e.message : String(e));
  }
}

async function commitStaged(ctx: RunCtx, message: string): Promise<{ ok: boolean; text: string; sha?: string }> {
  const writes: Record<string, string> = {};
  for (const [path, f] of Object.entries(ctx.stagedWrites)) writes[path] = f.content;
  const deletes = Array.from(ctx.stagedDeletes);
  if (Object.keys(writes).length === 0 && deletes.length === 0) {
    return { ok: false, text: '目前沒有暫存的變更可以提交（先用 write_file 寫檔案）。' };
  }
  const msg = message.trim() || '更新程式';
  try {
    const r = await pushChanges(
      ctx.token,
      ctx.owner,
      ctx.repo,
      ctx.branch,
      writes,
      deletes,
      msg,
      ctx.headSha || undefined,
    );
    ctx.headSha = r.commit;
    const changed = [...new Set([...Object.keys(writes), ...deletes])];
    for (const p of Object.keys(writes)) ctx.filesTouched.add(p);
    for (const p of deletes) ctx.filesTouched.add(p);
    ctx.stagedWrites = {};
    ctx.stagedDeletes.clear();
    stageOf(ctx, '已推上 GitHub，等待編譯開始…');
    patchCeoTask(ctx.task.id, {
      commitSha: r.commit,
      commitUrl: `https://github.com/${ctx.owner}/${ctx.repo}/commit/${r.commit}`,
      files: Array.from(ctx.filesTouched),
    });
    ctx.task = {
      ...ctx.task,
      commitSha: r.commit,
      commitUrl: `https://github.com/${ctx.owner}/${ctx.repo}/commit/${r.commit}`,
    };
    return {
      ok: true,
      sha: r.commit,
      text: `已提交並推上 ${ctx.branch}：commit ${r.commit.slice(0, 7)}（${changed.length} 個檔案：${changed
        .slice(0, 12)
        .join(', ')}${changed.length > 12 ? '…' : ''}）`,
    };
  } catch (e) {
    if (e instanceof GhConflictError) {
      try {
        ctx.headSha = await getBranchHead(ctx.token, ctx.owner, ctx.repo, ctx.branch);
      } catch {
        /* ignore */
      }
      return { ok: false, text: '推不上去：' + e.message + '（請重新 list_files / read_file 確認最新內容後再 commit）' };
    }
    return { ok: false, text: '推上 GitHub 失敗：' + (e instanceof Error ? e.message : String(e)) };
  }
}

function extractErrorLog(log: string): string {
  if (!log) return '（抓不到編譯紀錄）';
  const lines = log.split('\n');
  const marked = lines.filter((l) =>
    /error:|^e: |FAILURE:|Execution failed|What went wrong|> Task .* FAILED|\*\*\*|Caused by|Exception|Unresolved reference|error\b|FAILED|Cannot|not found|Could not/i.test(
      l,
    ),
  );
  let out = '';
  if (marked.length > 0) {
    out += marked.slice(-150).join('\n') + '\n';
  }
  const tail = lines.slice(-140).join('\n');
  out += '\n--- 最後 140 行 ---\n' + tail;
  return out.slice(-15000);
}

function fingerprintOf(log: string): string {
  const lines = log.split('\n').map((l) => l.trim());
  const key = lines.filter((l) => /error|failed|exception|unresolved/i.test(l)).slice(-8).join(' | ');
  return (key || lines.slice(-8).join(' | ')).slice(0, 500);
}

interface BuildOutcome {
  success: boolean;
  run?: GhRun;
  log?: string;
  prompt?: string;
  error?: string;
  sameError?: boolean;
}

async function findRunForCommit(
  ctx: RunCtx,
  commitSha: string,
  pushedAt: number,
): Promise<GhRun | null> {
  const match = (runs: GhRun[]): GhRun | null => {
    const bySha = runs.find((r) => r.head_sha === commitSha);
    if (bySha) return bySha;
    const fresh = runs.find(
      (r) =>
        (r.head_branch === ctx.branch || !r.head_branch) &&
        new Date(r.created_at).getTime() >= pushedAt - 15000,
    );
    return fresh || null;
  };
  let run = match(await listRuns(ctx.token, ctx.owner, ctx.repo, ctx.branch, 10));
  if (run) return run;
  // 等 15 秒看 push 觸發的 run 有沒有出現
  for (let i = 0; i < 3; i++) {
    await sleep(5000, ctx.signal);
    run = match(await listRuns(ctx.token, ctx.owner, ctx.repo, ctx.branch, 10));
    if (run) return run;
  }
  // push 沒觸發：手動 dispatch 每個 workflow 檔
  const workflows = Array.from(ctx.treePaths)
    .filter((p) => /^\.github\/workflows\/[^/]+\.(ya?ml)$/i.test(p))
    .concat(workflowFilesIn(ctx.tree).filter((p) => !ctx.treePaths.has(p)));
  for (const wf of Array.from(new Set(workflows))) {
    await dispatchWorkflow(ctx.token, ctx.owner, ctx.repo, wf, ctx.branch).catch(() => false);
  }
  for (let i = 0; i < 18; i++) {
    await sleep(5000, ctx.signal);
    run = match(await listRuns(ctx.token, ctx.owner, ctx.repo, ctx.branch, 10));
    if (run) return run;
  }
  return null;
}

async function collectFailureLog(ctx: RunCtx, run: GhRun): Promise<{ log: string; steps: string }> {
  let jobs: GhJob[] = [];
  try {
    jobs = await getRunJobs(ctx.token, ctx.owner, ctx.repo, run.id);
  } catch {
    jobs = [];
  }
  const failed = jobs.filter(
    (j) => j.conclusion === 'failure' || j.conclusion === 'timed_out' || j.conclusion === 'cancelled' || j.conclusion === 'startup_failure',
  );
  const targets = failed.length > 0 ? failed.slice(0, 2) : jobs.slice(0, 1);
  let log = '';
  const steps: string[] = [];
  for (const job of targets) {
    const badSteps = (job.steps || [])
      .filter((s) => s.conclusion && s.conclusion !== 'success' && s.conclusion !== 'skipped')
      .map((s) => s.name + '（' + s.conclusion + '）');
    if (badSteps.length) steps.push(job.name + '：' + badSteps.join('、'));
    try {
      const text = await getJobLogs(ctx.token, ctx.owner, ctx.repo, job.id);
      log += '\n// job ' + job.name + '\n' + text;
    } catch (e) {
      log += '\n（抓 job ' + job.name + ' 的 log 失敗：' + (e instanceof Error ? e.message : String(e)) + '）';
    }
  }
  return { log: extractErrorLog(log), steps: steps.join('；') };
}

async function waitForRunCompletion(ctx: RunCtx, run: GhRun, attemptNo: number): Promise<BuildOutcome> {
  let current = run;
  const started = Date.now();
  patchCeoTask(ctx.task.id, {
    runId: run.id,
    runUrl: run.html_url,
    runNumber: run.run_number,
  });
  ctx.task = { ...ctx.task, runId: run.id, runUrl: run.html_url, runNumber: run.run_number };

  for (;;) {
    checkAbort(ctx.signal);
    if (current.status === 'completed') break;
    const elapsed = Math.floor((Date.now() - started) / 1000);
    stageOf(ctx, `GitHub 編譯中（第 ${attemptNo} 次，已等 ${Math.floor(elapsed / 60)} 分 ${elapsed % 60} 秒）…`);
    await sleep(15000, ctx.signal);
    checkAbort(ctx.signal);
    try {
      const runs = await listRuns(ctx.token, ctx.owner, ctx.repo, ctx.branch, 10);
      const found = runs.find((r) => r.id === current.id);
      if (found) current = found;
    } catch {
      // 網路暫時失敗，下一輪再查
    }
  }

  patchCeoTask(ctx.task.id, {
    runId: current.id,
    runUrl: current.html_url,
    runNumber: current.run_number,
  });
  ctx.task = { ...ctx.task, runId: current.id, runUrl: current.html_url, runNumber: current.run_number };

  if (current.conclusion === 'success') {
    // 找 Release 上的 APK（模板 workflow 會建 build-<run_number> release）
    let release: GhRelease | null = null;
    for (let i = 0; i < 8 && !release; i++) {
      try {
        release = await getReleaseByTag(ctx.token, ctx.owner, ctx.repo, `build-${current.run_number}`);
      } catch {
        release = null;
      }
      if (!release) release = await latestRelease(ctx.token, ctx.owner, ctx.repo);
      if (release) break;
      await sleep(4000, ctx.signal);
    }
    const asset = release?.assets?.find((a) => /\.apk$/i.test(a.name)) || release?.assets?.[0];
    if (!release || !asset) {
      const msg =
        `【編譯成功，但找不到 APK】GitHub Actions 第 ${current.run_number} 次編譯成功了（${current.html_url}），` +
        '但 Release 裡找不到 .apk 檔。請檢查 repo 的 workflow，確認最後有把 build/outputs/apk 的 APK 上傳成 Release（' +
        '可參考標準 workflow：用 softprops/action-gh-release 或 gh release create "build-${GITHUB_RUN_NUMBER}"）。' +
        '修好 workflow 後再 commit 一次，讓它重新編譯並建立 Release。';
      return { success: false, run: current, log: '', prompt: msg };
    }
    patchCeoTask(ctx.task.id, {
      apkUrl: asset.browser_download_url,
      apkName: asset.name,
      releaseUrl: release.html_url,
      runUrl: current.html_url,
      runNumber: current.run_number,
    });
    ctx.task = {
      ...ctx.task,
      apkUrl: asset.browser_download_url,
      apkName: asset.name,
      releaseUrl: release.html_url,
      runUrl: current.html_url,
      runNumber: current.run_number,
    };
    return { success: true, run: current };
  }

  // 失敗：抓 log
  stageOf(ctx, '編譯失敗，下載錯誤紀錄…');
  const { log, steps } = await collectFailureLog(ctx, current);
  const fp = fingerprintOf(log);
  const sameError = !!ctx.lastFingerprint && ctx.lastFingerprint === fp;
  if (sameError) {
    ctx.modelOffset += 1;
  }
  ctx.lastFingerprint = fp;
  patchCeoTask(ctx.task.id, { lastFingerprint: fp });
  const number = ctx.task.attempts;
  const prompt =
    `【第 ${number} 次編譯失敗】GitHub Actions：${current.html_url}\n` +
    (steps ? `失敗的工作／步驟：${steps}\n` : '') +
    `【最新 commit】${ctx.headSha}\n【錯誤紀錄摘錄】\n${log || '（沒有 log）'}\n\n` +
    '請直接判斷原因（哪個檔案、哪一行、什麼錯誤），先看需要看的檔案，再用 write_file 寫出修正後的完整檔案，然後 commit 推上去。' +
    '不要只講計畫或只寫 diff。' +
    (sameError
      ? '\n注意：這個錯誤跟上一輪一模一樣。請換一個完全不同的修法（例如換寫法、補上缺少的 dependency、改 workflow），不要重複上一次的修改；系統這輪會優先換另一顆模型。'
      : '');
  return { success: false, run: current, log, prompt, sameError };
}

async function buildAndWait(ctx: RunCtx, commitSha: string): Promise<BuildOutcome> {
  const pushedAt = Date.now();
  const attemptNo = ctx.task.attempts + 1;
  patchCeoTask(ctx.task.id, { attempts: attemptNo, phase: '等待 GitHub Actions 開始' });
  ctx.task = { ...ctx.task, attempts: attemptNo };
  stageOf(ctx, `等待 GitHub Actions 開始（第 ${attemptNo} 次）…`);
  const run = await findRunForCommit(ctx, commitSha, pushedAt);
  if (!run) {
    const wfs = Array.from(ctx.treePaths).filter((p) => /^\.github\/workflows\/[^/]+\.(ya?ml)$/i.test(p));
    const prompt =
      `【推上 GitHub 後一直沒有開始編譯】commit：${commitSha}\n` +
      `repo 裡的 workflow 檔：${wfs.length ? wfs.join(', ') : '（沒有任何 .github/workflows/*.yml）'}\n` +
      '請檢查並新增／修正 .github/workflows/build.yml：要能在 push 到這個分支或手動 workflow_dispatch 時執行，' +
      '用 Java 17（或 21）＋ gradle 編譯 Android 專案，並把產出的 APK 發成 Release（例如 gh release create "build-${GITHUB_RUN_NUMBER}" <apk>）。' +
      '寫好後再用 commit 推上去。';
    const fp = 'no-workflow-run';
    const sameError = ctx.lastFingerprint === fp;
    ctx.lastFingerprint = fp;
    if (sameError) ctx.modelOffset += 1;
    patchCeoTask(ctx.task.id, { lastFingerprint: fp });
    return { success: false, prompt, log: '', sameError };
  }
  return await waitForRunCompletion(ctx, run, attemptNo);
}

function finalMessage(task: CeoTask, summary: string): string {
  const lines: string[] = [];
  lines.push(`✅ 「${task.title}」做好了`);
  if (summary.trim()) lines.push('', summary.trim());
  lines.push('');
  if (task.files && task.files.length > 0) {
    lines.push(`這次動到的檔案（${task.files.length}）：` + task.files.slice(0, 12).join('、') + (task.files.length > 12 ? '…' : ''));
  }
  if (task.commitUrl) lines.push('Commit：' + task.commitUrl);
  if (task.runUrl) lines.push('GitHub Actions：' + task.runUrl);
  lines.push(`總共編譯 ${task.attempts} 次` + (task.attempts > 1 ? `（自動修錯 ${task.attempts - 1} 輪）` : ''));
  lines.push('', 'APK 在下面的卡片，按「下載並安裝」就可以裝到手機上。還要改哪裡嗎？');
  return lines.join('\n');
}

async function postToolAttachments(result: { images?: string[]; audios?: string[]; videos?: string[] }, label: string): Promise<void> {
  const has = (result.images?.length || 0) + (result.audios?.length || 0) + (result.videos?.length || 0) > 0;
  if (!has) return;
  addCeoMessage({
    role: 'assistant',
    text: label,
    // CeoMsg 只存 images；語音與影片用其他型式時放進文字連結，避免型別膨脹
    images: result.images,
  });
  if (result.audios?.length || result.videos?.length) {
    const extra = [...(result.audios || []), ...(result.videos || [])].filter(Boolean);
    if (extra.length > 0) {
      addCeoMessage({ role: 'assistant', text: '產出檔案：\n' + extra.join('\n') });
    }
  }
}

async function executeTask(ctx: RunCtx, startPrompt: string, imagesFirst: boolean): Promise<void> {
  const taskId = ctx.task.id;
  ctx.messages.push({ role: 'user', content: startPrompt });

  let firstCall = imagesFirst;
  let savedSummary = '';
  let consecutiveNoOp = 0;
  let iterations = 0;

  for (;;) {
    checkAbort(ctx.signal);
    iterations += 1;
    if (iterations > 200) {
      throw new Error('這輪執行的動作次數太多了，先停下來。請再送一次「繼續」或把需求拆小一點。');
    }
    stageOf(ctx, '思考中…');
    const trimmed = trimHistory(ctx.messages);
    const res = await callModel(trimmed, ctx.systemPrompt, {
      keys: ctx.keys,
      settings: ctx.settings,
      choice: ctx.choice,
      signal: ctx.signal,
      maxTokens: 8192,
      images: firstCall ? ctx.images : undefined,
      modelOffset: ctx.modelOffset,
      allowLocal: false,
    });
    firstCall = false;
    if (!ctx.task.model || ctx.task.model !== res.label) {
      ctx.task = { ...ctx.task, model: res.label };
      patchCeoTask(taskId, { model: res.label });
    }
    checkAbort(ctx.signal);

    const parsed = parseCeoResponse(res.text);
    if (parsed.invalid) {
      ctx.messages.push({ role: 'assistant', content: res.text.slice(0, 20000) });
      ctx.messages.push({
        role: 'user',
        content:
          '你的 <ceo> 區塊 JSON 解析失敗：' +
          parsed.invalid +
          '。請重新輸出合法的 JSON（字串裡的換行一定要寫成 \\n，不要有結尾逗號），不要加 code fence。',
      });
      continue;
    }

    if (parsed.actions.length === 0) {
      // 沒有工具動作：這是給使用者的回覆（例如反問需求或總結）
      const prose = parsed.prose || res.text;
      addCeoMessage({
        role: 'assistant',
        text: prose,
        kind: 'text',
      });
      patchCeoTask(taskId, {
        status: 'success',
        phase: '已回覆',
        summary: prose.slice(0, 500),
      });
      return;
    }

    const resultLines: string[] = [];
    let committedSha: string | null = null;
    let finishSummary: string | null = null;
    let askedQuestion = false;

    for (const action of parsed.actions) {
      checkAbort(ctx.signal);
      const name = action.tool;
      const args = action.args || {};
      if (name === 'list_files') {
        const prefix = String(args.path ?? '');
        resultLines.push('list_files' + (prefix ? ' ' + prefix : '') + ':\n' + listFilesText(ctx, prefix));
        continue;
      }
      if (name === 'read_file') {
        const path = String(args.path ?? '');
        const text = await readFileText(ctx, path);
        resultLines.push('read_file ' + path + ':\n' + text);
        continue;
      }
      if (name === 'write_file') {
        try {
          const path = normalizePath(String(args.path ?? ''));
          const content = typeof args.content === 'string' ? args.content : String(args.content ?? '');
          if (!content && content !== '') {
            resultLines.push('write_file ' + path + ' 失敗：沒有 content');
            continue;
          }
          ctx.stagedWrites[path] = { content };
          ctx.stagedDeletes.delete(path);
          ctx.treePaths.add(path);
          ctx.filesTouched.add(path);
          resultLines.push(`write_file ${path}：已寫入暫存（${content.length} 字元）`);
        } catch (e) {
          resultLines.push('write_file 失敗：' + (e instanceof Error ? e.message : String(e)));
        }
        continue;
      }
      if (name === 'delete_file') {
        try {
          const path = normalizePath(String(args.path ?? ''));
          if (ctx.stagedWrites[path]) {
            delete ctx.stagedWrites[path];
            ctx.treePaths.delete(path);
            resultLines.push('delete_file ' + path + '：已移除暫存的新檔案（還沒推上 GitHub）');
          } else if (ctx.treePaths.has(path)) {
            ctx.treePaths.delete(path);
            ctx.stagedDeletes.add(path);
            ctx.filesTouched.add(path);
            resultLines.push('delete_file ' + path + '：已排入刪除');
          } else {
            resultLines.push('delete_file ' + path + '：檔案不存在');
          }
        } catch (e) {
          resultLines.push('delete_file 失敗：' + (e instanceof Error ? e.message : String(e)));
        }
        continue;
      }
      if (name === 'commit') {
        const message = String(args.message ?? '').trim() || '依需求更新程式';
        const r = await commitStaged(ctx, message);
        resultLines.push('commit：' + r.text);
        if (r.ok && r.sha) committedSha = r.sha;
        continue;
      }
      if (name === 'finish') {
        finishSummary = String(args.summary ?? '').trim() || '完成了。';
        continue;
      }
      if (name === 'ask_user') {
        const q = String(args.question ?? '').trim();
        if (q) addCeoMessage({ role: 'assistant', text: q, kind: 'text' });
        askedQuestion = true;
        continue;
      }
      // 其他工具：App 內建能力
      try {
        stageOf(ctx, '使用工具：' + name);
        const tr = await runCeoTool(name, args, ctx.toolCtx);
        await postToolAttachments(tr, tr.text.slice(0, 200));
        resultLines.push(name + '：\n' + tr.text.slice(0, 20000));
      } catch (e) {
        if (isAbort(e) || ctx.signal.aborted) throw abortError();
        resultLines.push(name + ' 失敗：' + (e instanceof Error ? e.message : String(e)));
      }
    }

    ctx.messages.push({ role: 'assistant', content: res.text.slice(0, 20000) });

    if (askedQuestion) {
      patchCeoTask(taskId, { status: 'success', phase: '等你回覆', summary: '已詢問使用者' });
      return;
    }

    if (finishSummary !== null && !committedSha) {
      addCeoMessage({ role: 'assistant', text: finishSummary, kind: 'text' });
      patchCeoTask(taskId, {
        status: 'success',
        phase: '完成',
        summary: finishSummary.slice(0, 500),
      });
      return;
    }

    resultLines.push(
      '請繼續：需要動作就輸出 <ceo>…</ceo>；完成或要跟使用者說話就直接回文字。',
    );
    if (parsed.prose && parsed.prose.trim()) {
      // 模型在動作前後夾的文字：當成進度附註顯示，不中斷流程
      addCeoMessage({ role: 'assistant', text: parsed.prose.trim().slice(0, 500), kind: 'note', taskId });
    }
    ctx.messages.push({ role: 'user', content: '【工具結果】\n' + resultLines.join('\n\n') });

    if (committedSha) {
      // 有推 commit：等編譯結果
      const outcome = await buildAndWait(ctx, committedSha);
      if (outcome.success) {
        const taskNow = getCeoTask(taskId) || ctx.task;
        const summary = finishSummary || savedSummary || '程式已推上 GitHub，編譯成功。';
        addCeoMessage({
          role: 'assistant',
          text: finalMessage(taskNow, summary),
          kind: 'text',
          taskId,
        });
        patchCeoTask(taskId, {
          status: 'success',
          phase: '完成',
          summary: summary.slice(0, 500),
          elapsedMs: Date.now() - ctx.task.createdAt,
        });
        void notifyDone('CEO 任務完成', '「' + ctx.task.title + '」編好了，可以下載安裝。');
        return;
      }
      if (finishSummary !== null) savedSummary = finishSummary;
      // 把錯誤 prompt 丟回模型，下一輪繼續修（不設次數上限）
      if (outcome.prompt) {
        ctx.messages.push({ role: 'user', content: outcome.prompt });
      }
      consecutiveNoOp = 0;
      continue;
    }

    // 沒 commit 也沒 finish：只是讀檔或工具；若一直沒進展則提醒
    if (Object.keys(ctx.stagedWrites).length > 0) consecutiveNoOp = 0;
    else consecutiveNoOp += 1;
    if (consecutiveNoOp >= 25) {
      ctx.messages.push({
        role: 'user',
        content: '你已經連續很多輪沒有寫入任何檔案了。請直接寫程式並 commit，或直接回文字告訴使用者還缺什麼。',
      });
      consecutiveNoOp = 0;
    }
  }
}

async function notifyDone(title: string, text: string): Promise<void> {
  if (!isNative()) return;
  try {
    await LocalModel.ceoStopKeepAlive({ notifyTitle: title, notifyText: text });
  } catch {
    /* 通知失敗不影響結果 */
  }
}

async function cleanupKeepAlive(): Promise<void> {
  if (!isNative()) return;
  try {
    await LocalModel.ceoStopKeepAlive();
  } catch {
    /* ignore */
  }
}

// ---------------------------------------------------------------------------
// 對外入口
// ---------------------------------------------------------------------------

export interface CeoRunInput {
  keys: KeyEntry[];
  settings: AppSettings;
  images?: string[];
}

export async function sendCeoMessage(text: string, input: CeoRunInput): Promise<void> {
  const requirement = text.trim();
  if (!requirement) return;
  if (getCeoState().busy) {
    addCeoMessage({ role: 'assistant', text: '上一個任務還在跑。要換需求請先按上面的「停止」。', kind: 'note' });
    return;
  }
  const images = input.images ?? [];

  addCeoMessage({ role: 'user', text: requirement, images: images.length ? images : undefined });

  const conn = await loadGhConn();
  if (!conn.token) {
    addCeoMessage({
      role: 'assistant',
      text: '還沒有 GitHub token。請點右上角「設定」，貼上 GitHub Personal Access Token（需要 Contents、Actions、Workflows 的讀寫權限），跟填目標 repo（owner/repo）。',
      kind: 'error',
    });
    return;
  }
  const savedRepo = await loadCeoRepo();
  const repoSlug = extractRepoTarget(requirement, savedRepo);
  if (!repoSlug || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repoSlug)) {
    addCeoMessage({
      role: 'assistant',
      text: '還沒有指定要丟哪個 GitHub repo。請點右上角「設定」填目標 repo（owner/repo），或在訊息裡寫「丟到 owner/repo」。',
      kind: 'error',
    });
    return;
  }

  const choice = getCeoState().modelChoice;
  const usable = usableKeys(input.keys);
  if (choice === 'local' || usable.length === 0) {
    if (choice === 'local' && isNative()) {
      // 地端模型只做問答，不能真的自動寫 App
      addCeoMessage({
        role: 'assistant',
        text: '目前選的是地端模型（只適合一般問答，沒有辦法自動寫程式跟推 GitHub）。要我做 App 請在模型選單改選「自動」或某個雲端金鑰；如果只是想聊天，直接問我就好。',
        kind: 'note',
      });
      try {
        const r = await LocalModel.localChat({
          text: requirement,
          system: '你是 AI智能公司的 CEO 助理，用繁體中文簡潔回答。',
          maxNumTokens: 8192,
          imageBase64: images[0] ? stripDataUrl(images[0]) : '',
        });
        addCeoMessage({ role: 'assistant', text: r.text, kind: 'text' });
      } catch (e) {
        addCeoMessage({
          role: 'assistant',
          text: '地端模型沒有回覆：' + (e instanceof Error ? e.message : String(e)),
          kind: 'error',
        });
      }
      return;
    }
    addCeoMessage({
      role: 'assistant',
      text: '還沒有可用的雲端模型金鑰。請先到「設定」新增一組（Agnes、Gemini、Groq…都可以）。',
      kind: 'error',
    });
    return;
  }

  const task = makeTask(requirement, repoSlug);
  upsertCeoTask(task);
  setCeoRuntime({ busy: true, stage: '準備中', activeTaskId: task.id });
  currentAbort = new AbortController();
  const signal = currentAbort.signal;
  if (isNative()) {
    void LocalModel.requestNotificationPermission().catch(() => undefined);
    void LocalModel.ceoKeepAlive({ title: 'CEO 工作中：' + task.title, text: '準備中…' }).catch(() => undefined);
  }

  try {
    const ctx = await initRepoCtx(
      task,
      conn.token,
      conn.login,
      input.keys,
      input.settings,
      choice,
      images,
      signal,
      requirement,
    );
    const prompt = initialPrompt(ctx, requirement, images.length);
    await executeTask(ctx, prompt, images.length > 0);
  } catch (e) {
    await handleTaskError(task.id, e, true);
  } finally {
    currentAbort = null;
    setCeoRuntime({ busy: false, stage: '', activeTaskId: '' });
  }
}

export async function resumeCeoTask(taskId: string, input: CeoRunInput): Promise<void> {
  if (getCeoState().busy) return;
  const task = getCeoTask(taskId);
  if (!task) return;
  const conn = await loadGhConn();
  if (!conn.token) {
    addCeoMessage({
      role: 'assistant',
      text: '還沒有 GitHub token，請先到右上角「設定」貼上。',
      kind: 'error',
    });
    return;
  }
  const choice = getCeoState().modelChoice;
  setCeoRuntime({ busy: true, stage: '接續上次進度…', activeTaskId: task.id });
  patchCeoTask(task.id, { status: 'running', phase: '接續上次進度…', error: undefined });
  currentAbort = new AbortController();
  const signal = currentAbort.signal;
  if (isNative()) {
    void LocalModel.ceoKeepAlive({ title: 'CEO 工作中：' + task.title, text: '接續上次進度…' }).catch(() => undefined);
  }
  try {
    const ctx = await initRepoCtx(
      task,
      conn.token,
      conn.login,
      input.keys,
      input.settings,
      choice,
      [],
      signal,
      task.requirement,
    );
    stageOf(ctx, '接續上次進度…');
    const runs = await listRuns(ctx.token, ctx.owner, ctx.repo, ctx.branch, 10);
    const related = runs.find(
      (r) =>
        (task.commitSha && r.head_sha === task.commitSha) ||
        (task.runId && r.id === task.runId) ||
        new Date(r.created_at).getTime() >= task.createdAt - 60000,
    );
    if (related && related.status !== 'completed') {
      const outcome = await waitForRunCompletion(ctx, related, Math.max(1, task.attempts));
      if (outcome.success) {
        const now = getCeoTask(taskId) || ctx.task;
        const summary = task.summary || '程式已推上 GitHub，編譯成功。';
        addCeoMessage({ role: 'assistant', text: finalMessage(now, summary), kind: 'text', taskId });
        patchCeoTask(taskId, { status: 'success', phase: '完成', summary: summary.slice(0, 500) });
        return;
      }
      await executeTask(
        ctx,
        (outcome.prompt || '請繼續修正編譯錯誤。') + '\n\n（這是接續上次被中斷的任務，需求是：' + task.requirement + '）',
        false,
      );
      return;
    }
    if (related && related.status === 'completed') {
      const outcome = await waitForRunCompletion(ctx, related, Math.max(1, task.attempts));
      if (outcome.success) {
        const now = getCeoTask(taskId) || ctx.task;
        const summary = task.summary || '程式已推上 GitHub，編譯成功。';
        addCeoMessage({ role: 'assistant', text: finalMessage(now, summary), kind: 'text', taskId });
        patchCeoTask(taskId, { status: 'success', phase: '完成', summary: summary.slice(0, 500) });
        return;
      }
      await executeTask(
        ctx,
        (outcome.prompt || '請繼續修正編譯錯誤。') + '\n\n（這是接續上次被中斷的任務，需求是：' + task.requirement + '）',
        false,
      );
      return;
    }
    // 還沒有編譯紀錄：重新從需求開始（已讀最新 repo 狀態）
    await executeTask(ctx, initialPrompt(ctx, task.requirement, 0), false);
  } catch (e) {
    await handleTaskError(taskId, e, false);
  } finally {
    currentAbort = null;
    setCeoRuntime({ busy: false, stage: '', activeTaskId: '' });
  }
}

async function handleTaskError(taskId: string, e: unknown, userFacing: boolean): Promise<void> {
  if (isAbort(e) || currentAbort?.signal.aborted) {
    patchCeoTask(taskId, { status: 'stopped', phase: '已停止', error: '' });
    if (userFacing) {
      addCeoMessage({
        role: 'assistant',
        text: '已停止。已經推上 GitHub 的 commit 會留著；要接著做可以按任務上的「繼續」。',
        kind: 'note',
        taskId,
      });
    }
    await cleanupKeepAlive();
    return;
  }
  const msg = e instanceof Error ? e.message : String(e);
  patchCeoTask(taskId, { status: 'failed', phase: '執行失敗', error: msg.slice(0, 800) });
  addCeoMessage({ role: 'assistant', text: '任務中斷：' + msg, kind: 'error', taskId });
  await notifyDone('CEO 任務失敗', msg.slice(0, 80));
}

/** 頁面打開時確認狀態已從手機儲存載入 */
export async function ensureCeoHydrated(): Promise<void> {
  await hydrateCeo();
}

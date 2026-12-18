// 真平行子代理核心（v0.50.80）：spawn_parallel 的純邏輯層。
// CEO 把一個任務拆成 2-3 個彼此獨立、prompt 自包含的子任務，同時派給
// 不同供應商的模型（或雲端腳本）平行跑，結果標籤化回來給 CEO 綜合。
// 這裡只做參數驗證／上限、供應商去重分配、平行執行器（逾時、取消傳播、
// 失敗隔離、輸出截斷、牆鐘指標）；實際呼叫模型／腳本在 parallel.ts。
// 純函式＋注入 worker，Node 測試可直接 import（tests/parallel.test.mjs）。

export const PARALLEL_MIN_SUBTASKS = 2;
export const PARALLEL_MAX_SUBTASKS = 3;
/** 每個子任務 prompt 上限（字元）：自包含但不能把整份上下文塞進去 */
export const PARALLEL_MAX_PROMPT_CHARS = 12000;
/** 每個子任務腳本上限（字元），與 run_cloud_script 的 30KB 對齊取較小 */
export const PARALLEL_MAX_SCRIPT_CHARS = 30000;
/** 每個子任務回傳 CEO 的輸出上限（字元），3 個合計不超過約 18k */
export const PARALLEL_MAX_OUTPUT_CHARS = 6000;
export const PARALLEL_DEFAULT_TIMEOUT_MS = 120_000;
export const PARALLEL_MIN_TIMEOUT_MS = 15_000;
export const PARALLEL_MAX_TIMEOUT_MS = 240_000;
/** 每個模型子任務的輸出 token 上限（預設／硬上限） */
export const PARALLEL_DEFAULT_MAX_TOKENS = 2048;
export const PARALLEL_MAX_TOKENS_PER_SUBTASK = 4096;
/** 一次 spawn 全部模型子任務的輸出 token 總上限 */
export const PARALLEL_MAX_TOTAL_TOKENS = 8192;

export type ParallelSubtaskKind = 'model' | 'script';

export interface ParallelSubtask {
  index: number;
  label: string;
  kind: ParallelSubtaskKind;
  /** kind=model：自包含的子任務說明（子代理看不到 CEO 的對話） */
  prompt: string;
  /** kind=model：可選的角色／格式要求 */
  system: string;
  /** kind=model：可選指定模型（金鑰 label／模型名稱），沒指定由路由分配 */
  modelHint: string;
  /** kind=script */
  language: 'python' | 'bash' | 'node';
  script: string;
  /** kind=model 的輸出 token 上限（已夾在總預算內） */
  maxTokens: number;
}

export type ParallelValidation =
  | {
    ok: true;
    subtasks: ParallelSubtask[];
    timeoutMs: number;
    /** 超過上限被丟掉的子任務數（第 4 個起） */
    dropped: number;
    /** 內容重複被去重的子任務數 */
    deduped: number;
  }
  | { ok: false; error: string };

function clampInt(v: unknown, fallback: number, min: number, max: number): number {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : v == null ? '' : String(v);
}

/**
* 驗證 spawn_parallel 參數並正規化。規則：
* - subtasks 必須是 2-3 個；超過 3 個只跑前 3 個並回報 dropped（不整批失敗，
* 免得 CEO 為了格式多耗一輪），少於 2 個直接拒絕（單一任務用 ask_model／
* run_cloud_script 就好，平行派工只會多花額度）。
* - 每個子任務 prompt 必須自包含；kind=script 必須有 language＋script。
* - 子任務內容提到 spawn_parallel 視為想巢狀派工，拒絕（子代理沒有工具）。
* - 完全重複（同 kind＋同內容）的子任務去重；去重後不足 2 個拒絕。
* - 輸出 token：每顆夾 256-4096，總和超過 8192 時等比縮到總預算內。
*/
export function validateParallelArgs(args: Record<string, unknown>): ParallelValidation {
  const a = args || {};
  const raw = Array.isArray(a.subtasks) ? a.subtasks : Array.isArray(a.tasks) ? a.tasks : null;
  if (!raw) {
    return {
      ok: false,
      error:
        'spawn_parallel 缺少 subtasks 陣列。格式：{"subtasks":[{"label":"短標籤","prompt":"自包含的子任務說明"},' +
        '{"label":"...","prompt":"..."}],"timeout_seconds":120}；腳本子任務用 {"label":"...","kind":"script","language":"python","script":"..."}。',
    };
  }
  if (raw.length < PARALLEL_MIN_SUBTASKS) {
    return {
      ok: false,
      error:
        'spawn_parallel 需要 2-3 個彼此獨立的子任務；只有一個任務不要平行派工，' +
        '直接用 ask_model（問模型）或 run_cloud_script（跑腳本）。',
    };
  }
  const dropped = Math.max(0, raw.length - PARALLEL_MAX_SUBTASKS);
  const items = raw.slice(0, PARALLEL_MAX_SUBTASKS);

  const subtasks: ParallelSubtask[] = [];
  const seen = new Set<string>();
  let deduped = 0;
  for (let i = 0; i < items.length; i++) {
    const rec = (items[i] && typeof items[i] === 'object' ? items[i] : {}) as Record<string, unknown>;
    const kindRaw = str(rec.kind ?? rec.type).trim().toLowerCase();
    const kind: ParallelSubtaskKind =
      kindRaw === 'script' || kindRaw === 'cloud_script' || (!kindRaw && str(rec.script).trim())
        ? 'script'
        : 'model';
    const label = (str(rec.label ?? rec.title).trim() || '子任務 ' + (i + 1)).slice(0, 40);
    const prompt = str(rec.prompt ?? rec.task ?? rec.text).trim();
    const script = str(rec.script).trim();
    if (/spawn_parallel/i.test(prompt) || /spawn_parallel/i.test(script) || /spawn_parallel/i.test(str(rec.system))) {
      return {
        ok: false,
        error:
          '子任務「' + label + '」提到了 spawn_parallel：子代理沒有工具、不能再派子任務（禁止巢狀派工）。' +
          '請把子任務改寫成它自己能直接完成的自包含說明。',
      };
    }
    if (kind === 'script') {
      const language = str(rec.language).trim().toLowerCase();
      if (language !== 'python' && language !== 'bash' && language !== 'node') {
        return { ok: false, error: '腳本子任務「' + label + '」的 language 必須是 python|bash|node。' };
      }
      if (!script) return { ok: false, error: '腳本子任務「' + label + '」缺少 script 內容。' };
      if (script.length > PARALLEL_MAX_SCRIPT_CHARS) {
        return {
          ok: false,
          error: '腳本子任務「' + label + '」的 script 超過 ' + PARALLEL_MAX_SCRIPT_CHARS + ' 字上限，請精簡或拆開。',
        };
      }
    } else {
      if (!prompt) {
        return {
          ok: false,
          error:
            '子任務「' + label + '」缺少 prompt。子代理看不到你的對話與上下文，' +
            'prompt 必須自包含：背景、要做的事、輸出格式都寫在裡面。',
        };
      }
      if (prompt.length > PARALLEL_MAX_PROMPT_CHARS) {
        return {
          ok: false,
          error:
            '子任務「' + label + '」的 prompt 超過 ' + PARALLEL_MAX_PROMPT_CHARS +
            ' 字上限，請精簡（只給它完成該子任務需要的資料）。',
        };
      }
    }
    const dedupeKey = kind + '|' + (kind === 'script' ? script : prompt).replace(/\s+/g, ' ');
    if (seen.has(dedupeKey)) {
      deduped += 1;
      continue;
    }
    seen.add(dedupeKey);
    subtasks.push({
      index: subtasks.length,
      label,
      kind,
      prompt,
      system: str(rec.system).trim().slice(0, 2000),
      modelHint: str(rec.model).trim(),
      language: (str(rec.language).trim().toLowerCase() || 'python') as ParallelSubtask['language'],
      script,
      maxTokens: clampInt(rec.max_tokens, PARALLEL_DEFAULT_MAX_TOKENS, 256, PARALLEL_MAX_TOKENS_PER_SUBTASK),
    });
  }
  if (subtasks.length < PARALLEL_MIN_SUBTASKS) {
    return {
      ok: false,
      error: '去重後只剩 ' + subtasks.length + ' 個不同子任務；平行派工需要至少 2 個彼此獨立、內容不同的子任務。',
    };
  }
  // 輸出 token 總預算：超過就等比縮（每顆至少 512），避免一次 spawn 燒掉太多額度
  const modelSubs = subtasks.filter((s) => s.kind === 'model');
  const total = modelSubs.reduce((n, s) => n + s.maxTokens, 0);
  if (total > PARALLEL_MAX_TOTAL_TOKENS) {
    const ratio = PARALLEL_MAX_TOTAL_TOKENS / total;
    for (const s of modelSubs) s.maxTokens = Math.max(512, Math.floor(s.maxTokens * ratio));
  }
  const timeoutMs =
    clampInt(a.timeout_seconds, PARALLEL_DEFAULT_TIMEOUT_MS / 1000, PARALLEL_MIN_TIMEOUT_MS / 1000, PARALLEL_MAX_TIMEOUT_MS / 1000) * 1000;
  return { ok: true, subtasks, timeoutMs, dropped, deduped };
}

// ---------------------------------------------------------------------------
// 供應商去重分配：ranked 已由 ModelRouter 排好（好→差），分配時優先讓每個
// 子任務拿到不同供應商的模型（避免同一家免費額度／TPM 被同時打爆，也讓
// 結果觀點多樣）；供應商不夠時才重用，且重用順序照排名輪替。
// ---------------------------------------------------------------------------

export interface ParallelCandidateLike {
  id: string;
  provider?: string;
  label?: string;
  model?: string;
}

function providerKey(c: ParallelCandidateLike): string {
  return (c.provider || '').trim().toLowerCase() || c.id;
}

/** 依排名貪婪挑出「供應商盡量不重複」的順序（同供應商的後排到第二圈） */
export function diverseOrder<T extends ParallelCandidateLike>(ranked: T[]): T[] {
  const first: T[] = [];
  const rest: T[] = [];
  const seenProviders = new Set<string>();
  const seenIds = new Set<string>();
  for (const c of ranked) {
    if (seenIds.has(c.id)) continue;
    seenIds.add(c.id);
    const p = providerKey(c);
    if (seenProviders.has(p)) rest.push(c);
    else {
      seenProviders.add(p);
      first.push(c);
    }
  }
  return [...first, ...rest];
}

/**
* 把模型分配給 count 個子任務：先照 diverseOrder 取不重複的，
* 候選不夠時照同一順序輪替重用（只有一顆模型時全部共用它，照樣平行）。
* hints[i] 有指定且找得到對應候選時該子任務優先用它，並從其他子任務的
* 候選池移除（除非池子會空掉）。
*/
export function assignParallelModels<T extends ParallelCandidateLike>(
  ranked: T[],
  count: number,
  hints: Array<string | undefined> = [],
): Array<T | null> {
  if (count <= 0) return [];
  if (!ranked.length) return Array.from({ length: count }, () => null);
  const ordered = diverseOrder(ranked);
  const out: Array<T | null> = Array.from({ length: count }, () => null);
  const usedIds = new Set<string>();
  // 先處理指定模型
  for (let i = 0; i < count; i++) {
    const hint = (hints[i] || '').trim().toLowerCase();
    if (!hint || hint === 'auto') continue;
    const hit =
      ordered.find(
        (c) =>
          !usedIds.has(c.id) &&
          (c.id.toLowerCase() === hint || (c.label || '').toLowerCase() === hint || (c.model || '').toLowerCase() === hint),
      ) ||
      ordered.find(
        (c) =>
          !usedIds.has(c.id) &&
          ((c.label || '').toLowerCase().includes(hint) || (c.model || '').toLowerCase().includes(hint)),
      );
    if (hit) {
      out[i] = hit;
      usedIds.add(hit.id);
    }
  }
  // 其餘照 diverseOrder 補不重複的；不夠再輪替重用
  const pool = ordered.filter((c) => !usedIds.has(c.id));
  let poolIdx = 0;
  let reuseIdx = 0;
  for (let i = 0; i < count; i++) {
    if (out[i]) continue;
    if (poolIdx < pool.length) {
      out[i] = pool[poolIdx++];
    } else {
      out[i] = ordered[reuseIdx % ordered.length];
      reuseIdx += 1;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// 平行執行器
// ---------------------------------------------------------------------------

export type ParallelSubtaskStatus = 'ok' | 'failed' | 'timeout' | 'cancelled';

export interface ParallelWorkerOutput {
  text: string;
  /** 這次呼叫的 token 用量（輸入估計＋輸出），用量護欄用 */
  tokens?: number;
  /** 實際執行的模型／腳本標籤（結果標籤化用） */
  executorLabel?: string;
}

export interface ParallelSubtaskResult {
  index: number;
  label: string;
  kind: ParallelSubtaskKind;
  status: ParallelSubtaskStatus;
  /** 成功時的輸出（已截斷到上限）；失敗時為空 */
  text: string;
  truncated: boolean;
  error?: string;
  executorLabel?: string;
  tokens: number;
  elapsedMs: number;
}

export interface ParallelRunSummary {
  results: ParallelSubtaskResult[];
  /** 牆鐘時間（全部子任務從派工到最後一個回來的實際耗時） */
  wallMs: number;
  /** 各子任務耗時總和（依序跑的估計時間） */
  sumMs: number;
  /** 平行省下的時間：sumMs - wallMs（不小於 0） */
  savedMs: number;
  /** 加速比 sumMs / wallMs */
  speedup: number;
  okCount: number;
  failedCount: number;
  /** 模型呼叫次數（腳本子任務不算） */
  modelCalls: number;
  totalTokens: number;
  cancelled: boolean;
}

export interface ParallelProgressEvent {
  index: number;
  label: string;
  status: 'started' | ParallelSubtaskStatus;
  doneCount: number;
  total: number;
}

export function truncateParallelOutput(text: string, maxChars = PARALLEL_MAX_OUTPUT_CHARS): { text: string; truncated: boolean } {
  const t = String(text ?? '');
  if (t.length <= maxChars) return { text: t, truncated: false };
  return { text: t.slice(0, maxChars) + '\n…（子任務輸出超過 ' + maxChars + ' 字，已截斷）', truncated: true };
}

/**
* 同時跑全部子任務（真平行：worker 在 map 裡同步啟動，不等前一個完成）。
* - 失敗隔離：單一子任務失敗／逾時不影響其他，結果照原順序回傳。
* - 取消傳播：parent signal 中止時，全部子任務的 signal 一起中止，
* 狀態標 cancelled（不丟例外，呼叫端再決定怎麼收尾）。
* - 逾時：每個子任務有自己的計時器；worker 就算不理 signal，
* 逾時也會用 race 先回來（晚到的結果丟棄、晚到的 rejection 吞掉）。
*/
export async function runParallelSubtasks(
  subtasks: ParallelSubtask[],
  worker: (subtask: ParallelSubtask, signal: AbortSignal) => Promise<ParallelWorkerOutput>,
  opts: {
    signal?: AbortSignal;
    timeoutMs?: number;
    maxOutputChars?: number;
    onProgress?: (event: ParallelProgressEvent) => void;
    now?: () => number;
  } = {},
): Promise<ParallelRunSummary> {
  const now = opts.now ?? Date.now;
  const timeoutMs = clampInt(opts.timeoutMs, PARALLEL_DEFAULT_TIMEOUT_MS, 1, PARALLEL_MAX_TIMEOUT_MS);
  const maxOutputChars = opts.maxOutputChars ?? PARALLEL_MAX_OUTPUT_CHARS;
  const startedAt = now();
  let doneCount = 0;

  const runOne = async (subtask: ParallelSubtask): Promise<ParallelSubtaskResult> => {
    const t0 = now();
    const controller = new AbortController();
    let timedOut = false;
    const onParentAbort = () => controller.abort();
    if (opts.signal) {
      if (opts.signal.aborted) controller.abort();
      else opts.signal.addEventListener('abort', onParentAbort, { once: true });
    }
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    opts.onProgress?.({ index: subtask.index, label: subtask.label, status: 'started', doneCount, total: subtasks.length });
    let result: ParallelSubtaskResult;
    try {
      const work = Promise.resolve().then(() => worker(subtask, controller.signal));
      // 逾時／取消後 worker 晚到的 rejection 不能變成 unhandled
      work.catch(() => undefined);
      const out = await Promise.race([
        work,
        new Promise<never>((_resolve, reject) => {
          const check = () => {
            if (controller.signal.aborted) {
              const e = new Error(timedOut ? '子任務逾時' : '子任務已取消');
              e.name = timedOut ? 'TimeoutError' : 'AbortError';
              reject(e);
            }
          };
          if (controller.signal.aborted) check();
          else controller.signal.addEventListener('abort', check, { once: true });
        }),
      ]);
      const { text, truncated } = truncateParallelOutput(out?.text ?? '', maxOutputChars);
      result = {
        index: subtask.index,
        label: subtask.label,
        kind: subtask.kind,
        status: 'ok',
        text,
        truncated,
        executorLabel: out?.executorLabel,
        tokens: Math.max(0, Math.round(out?.tokens ?? 0)),
        elapsedMs: Math.max(0, now() - t0),
      };
    } catch (e) {
      const parentAborted = !!opts.signal?.aborted;
      const status: ParallelSubtaskStatus = parentAborted ? 'cancelled' : timedOut ? 'timeout' : 'failed';
      result = {
        index: subtask.index,
        label: subtask.label,
        kind: subtask.kind,
        status,
        text: '',
        truncated: false,
        error:
          status === 'timeout'
            ? '超過 ' + Math.round(timeoutMs / 1000) + ' 秒逾時，已中止這個子任務'
            : status === 'cancelled'
              ? '使用者取消，子任務已中止'
              : e instanceof Error
                ? e.message
                : String(e),
        tokens: 0,
        elapsedMs: Math.max(0, now() - t0),
      };
    } finally {
      clearTimeout(timer);
      if (opts.signal) opts.signal.removeEventListener('abort', onParentAbort);
    }
    doneCount += 1;
    opts.onProgress?.({ index: subtask.index, label: subtask.label, status: result.status, doneCount, total: subtasks.length });
    return result;
  };

  // map 同步啟動全部 worker（runOne 第一個 await 前就呼叫到 worker 排程），
  // 這是真平行而不是依序 await；結果照原順序。
  const results = await Promise.all(subtasks.map((s) => runOne(s)));
  const wallMs = Math.max(0, now() - startedAt);
  const sumMs = results.reduce((n, r) => n + r.elapsedMs, 0);
  const okCount = results.filter((r) => r.status === 'ok').length;
  return {
    results,
    wallMs,
    sumMs,
    savedMs: Math.max(0, sumMs - wallMs),
    speedup: wallMs > 0 ? sumMs / wallMs : 1,
    okCount,
    failedCount: results.length - okCount,
    modelCalls: subtasks.filter((s) => s.kind === 'model').length,
    totalTokens: results.reduce((n, r) => n + r.tokens, 0),
    cancelled: !!opts.signal?.aborted,
  };
}

/** 結果標籤化格式：CEO 綜合時一眼分得出哪段是誰做的、成功還是失敗 */
export function formatParallelResults(
  summary: ParallelRunSummary,
  notes: { dropped?: number; deduped?: number } = {},
): string {
  const sec = (ms: number) => (ms / 1000).toFixed(1) + 's';
  const head: string[] = [];
  head.push(
    'spawn_parallel 平行派工完成：' + summary.results.length + ' 個子任務同時執行，成功 ' +
    summary.okCount + '、未成功 ' + summary.failedCount +
    '；牆鐘 ' + sec(summary.wallMs) + '（依序跑約 ' + sec(summary.sumMs) +
    '，省約 ' + sec(summary.savedMs) + '／' + summary.speedup.toFixed(1) + 'x）' +
    '；模型呼叫 ' + summary.modelCalls + ' 次、約 ' + summary.totalTokens + ' tokens。',
  );
  if (notes.dropped) {
    head.push('注意：一次最多派 ' + PARALLEL_MAX_SUBTASKS + ' 個子任務，第 ' + (PARALLEL_MAX_SUBTASKS + 1) +
      ' 個起共 ' + notes.dropped + ' 個沒有執行，需要的話下一輪再派。');
  }
  if (notes.deduped) head.push('注意：有 ' + notes.deduped + ' 個內容重複的子任務被去重，沒有重複執行。');
  head.push('請綜合下面標籤化的子任務結果再回覆／繼續；未成功的子任務不要當成已完成，需要就自己補做或重新派工。');
  const blocks = summary.results.map((r) => {
    const statusText =
      r.status === 'ok' ? '成功' : r.status === 'timeout' ? '逾時' : r.status === 'cancelled' ? '已取消' : '失敗';
    const title =
      '[子任務 ' + (r.index + 1) + ' | ' + r.label + ' | ' +
      (r.executorLabel || (r.kind === 'script' ? '雲端腳本' : '模型')) +
      ' | ' + sec(r.elapsedMs) + ' | ' + statusText + ']';
    return title + '\n' + (r.status === 'ok' ? r.text || '（子任務沒有回傳內容）' : '錯誤：' + (r.error || '未知錯誤'));
  });
  return head.join('\n') + '\n\n' + blocks.join('\n\n');
}

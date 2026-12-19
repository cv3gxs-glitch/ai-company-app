// 免費模型實測驗證執行層（v0.50.98）：對每顆主力模型打一個極小請求
// （「回一個字：好」，輸出上限 64 token），併發上限 3、省額度。
// 結果寫入 modelVerifyCore 儲存；付費牆直接把條目付費隔離（回傳更新後
// keys，呼叫端持久化）。手動「立即驗證全部模型」全測；自動（同步後/夜間）
// 只測到期者（新模型/未驗證/滿一週），節流不燒額度。
import { isNonTextKey, keyPurposes, type KeyEntry } from './store';
import { isRoutableKey } from './paidModelCore';
import { recordDiag } from './diagnostics';
import {
  classifyVerifyError,
  isIncompatibleModelName,
  loadVerifyStore,
  recordVerifyOutcome,
  saveVerifyStore,
  summarizeVerify,
  verifyDue,
  verifyKeyOf,
  VERIFY_PROBE_TIMEOUT_MS,
  VERIFY_SLOW_MS,
  type VerifyStatus,
  type VerifySummary,
} from './modelVerifyCore';

export {
  loadVerifyStore,
  summarizeVerify,
  verifyRecordFor,
  type VerifyRecord,
  type VerifyStatus,
  type VerifySummary,
} from './modelVerifyCore';

export interface VerifyLine {
  provider: string;
  model: string;
  label: string;
  status: VerifyStatus;
  latencyMs: number | null;
  detail: string;
}

export interface VerifyRunResult {
  keys: KeyEntry[];
  changed: boolean;
  probed: number;
  skipped: boolean;
  lines: VerifyLine[];
  summary: VerifySummary;
  lastRunAt: number;
}

export interface VerifyOptions {
  /** 手動全測（不受到期節流） */
  force?: boolean;
  /** 自動模式每輪上限（預設 12，避免同步後一次打爆額度） */
  limit?: number;
  concurrency?: number;
  now?: number;
  onProgress?: (done: number, total: number, line: VerifyLine) => void;
}

const CONCURRENCY = 3;

let verifyChain: Promise<unknown> = Promise.resolve();
export function runModelVerification(
  keys: KeyEntry[],
  opts: VerifyOptions = {},
): Promise<VerifyRunResult> {
  const run = verifyChain.then(() => runInner(keys, opts));
  verifyChain = run.catch(() => undefined);
  return run;
}

async function runInner(keys: KeyEntry[], opts: VerifyOptions): Promise<VerifyRunResult> {
  const now = opts.now ?? Date.now();
  const store = loadVerifyStore();
  // 驗證對象（v0.50.99）：未付費隔離的一般用途文字模型，含備援庫裡
  // 未驗證者——主力只給已驗證者，若只測主力，未驗證者永遠升不上去（死鎖）。
  // 專家（翻譯/aya/vision/coding，purposes 無 chat/general）不測、不進清單。
  const byModel = new Map<string, KeyEntry>();
  for (const k of keys) {
    if (!isRoutableKey(k) || isNonTextKey(k)) continue;
    const tags = keyPurposes(k);
    if (!tags.includes('chat') && !tags.includes('general')) continue;
    const id = verifyKeyOf(k.provider, k.model);
    if (!byModel.has(id)) byModel.set(id, k);
  }
  const active = [...byModel.values()];
  let targets = active.filter((k) => {
    if (isIncompatibleModelName(k.model)) return false; // 名稱已判定不相容，不打
    return verifyDue(store.byKey[verifyKeyOf(k.provider, k.model)], now, !!opts.force);
  });
  if (!opts.force) targets = targets.slice(0, Math.max(0, opts.limit ?? 12));

  const summaryOf = () => summarizeVerify(active, loadVerifyStore().byKey);
  if (!targets.length) {
    return { keys, changed: false, probed: 0, skipped: true, lines: [], summary: summaryOf(), lastRunAt: store.lastRunAt };
  }

  const { chat } = await import('./llm');
  const lines: VerifyLine[] = [];
  const paidIds = new Set<string>();
  let done = 0;
  let cursor = 0;
  const worker = async () => {
    while (cursor < targets.length) {
      const entry = targets[cursor++];
      const startedAt = Date.now();
      let line: VerifyLine;
      try {
        const r = await chat(entry, [{ role: 'user', content: '回一個字：好' }], {
          temperature: 0,
          maxTokens: 64,
          taskKind: 'probe',
          skipStats: true,
          signal: AbortSignal.timeout(VERIFY_PROBE_TIMEOUT_MS),
        });
        const latencyMs = Date.now() - startedAt;
        if (!r.text || !r.text.trim()) {
          recordVerifyOutcome(entry.provider, entry.model, {
            status: 'error', latencyMs, detail: '實測回空內容，先放備援之後重驗', source: 'probe',
          });
          line = { provider: entry.provider, model: entry.model, label: entry.label, status: 'error', latencyMs, detail: '回空內容' };
        } else if (latencyMs > VERIFY_SLOW_MS) {
          recordVerifyOutcome(entry.provider, entry.model, {
            status: 'timeout', latencyMs,
            detail: `小請求就花 ${Math.round(latencyMs / 1000)} 秒，太慢降備援`, source: 'probe',
          });
          line = { provider: entry.provider, model: entry.model, label: entry.label, status: 'timeout', latencyMs, detail: '太慢降備援' };
        } else {
          recordVerifyOutcome(entry.provider, entry.model, {
            status: 'verified', latencyMs, detail: '實測免費可用', source: 'probe',
          });
          line = { provider: entry.provider, model: entry.model, label: entry.label, status: 'verified', latencyMs, detail: '已驗證免費' };
        }
      } catch (e) {
        const latencyMs = Date.now() - startedAt;
        const msg = e instanceof Error ? e.message : String(e);
        const status = (e as { status?: number })?.status;
        const verdict = classifyVerifyError(msg, status);
        recordVerifyOutcome(entry.provider, entry.model, {
          status: verdict.status, latencyMs, detail: verdict.detail, source: 'probe',
        });
        if (verdict.status === 'paid') paidIds.add(verifyKeyOf(entry.provider, entry.model));
        line = { provider: entry.provider, model: entry.model, label: entry.label, status: verdict.status, latencyMs, detail: verdict.detail };
      }
      lines.push(line);
      done += 1;
      opts.onProgress?.(done, targets.length, line);
    }
  };
  const lanes = Math.max(1, Math.min(opts.concurrency ?? CONCURRENCY, targets.length));
  await Promise.all(Array.from({ length: lanes }, () => worker()));

  // 付費牆：同 provider+model 的條目全部付費隔離（不試用規則）
  let next = keys;
  if (paidIds.size) {
    next = keys.map((k) =>
      paidIds.has(verifyKeyOf(k.provider, k.model)) && !k.paidIsolated
        ? { ...k, paidIsolated: true, paidReason: '實測驗證回付費牆', roster: undefined, rosterReason: undefined }
        : k,
    );
  }
  const after = loadVerifyStore();
  after.lastRunAt = Date.now();
  saveVerifyStore(after);
  const summary = summaryOf();
  recordDiag({
    category: 'tool',
    source: 'model-verify',
    message:
      `免費模型實測驗證：測 ${lines.length} 顆，已驗證 ${summary.verified}、付費隔離 ${summary.paid}` +
      `、不相容 ${summary.incompatible}、逾時 ${summary.timeout}、金鑰錯誤 ${summary.auth}、未驗證 ${summary.unverified}`,
    meta: { probed: lines.length, ...summary },
  });
  return {
    keys: next,
    changed: next !== keys,
    probed: lines.length,
    skipped: false,
    lines,
    summary,
    lastRunAt: after.lastRunAt,
  };
}

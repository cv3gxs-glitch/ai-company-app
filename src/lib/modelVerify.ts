// 免費模型實測驗證執行層（v0.50.98）：對每顆主力模型打一個極小請求
// （「回一個字：好」，輸出上限 64 token），併發上限 3、省額度。
// 結果寫入 modelVerifyCore 儲存；付費牆直接把條目付費隔離（回傳更新後
// keys，呼叫端持久化）。手動「立即驗證全部模型」全測；自動（同步後/夜間）
// 只測到期者（新模型/未驗證/滿一週），節流不燒額度。
import type { KeyEntry } from './store';
import { challengerScore, eligibleTextKeys } from './modelEligibilityCore';
import { freeEvidenceOf } from './paidModelCore';
import { addTombstones } from './modelTombstoneCore';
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
  /** 自動模式每輪上限（預設 24，挑戰者盡快驗證不囤積） */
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
  // 驗證對象＝單一資格集合（routable 層含備援未驗證者，auth 可重驗）
  const byModel = new Map<string, KeyEntry>();
  for (const k of eligibleTextKeys(keys, store.byKey, { tier: 'routable', now, includeAuthBlocked: true })) { // 主力＋工人專家都驗證，工人才列得出來
    const id = verifyKeyOf(k.provider, k.model);
    if (!byModel.has(id)) byModel.set(id, k);
  }
  const active = [...byModel.values()];
  // Gate1（v0.50.103）：無免費證據者不探測（探測可能扣費），
  // 自動條目直接刪除＋墓碑；手動保留標示。既有清單同步重審。
  const gate1Fail = active.filter(
    (k) => freeEvidenceOf(k.provider, k.model) === 'none' && k.autoManaged && !k.manualModel,
  );
  let baseKeys = keys;
  if (gate1Fail.length) {
    const failKeys = new Set(gate1Fail.map((k) => verifyKeyOf(k.provider, k.model)));
    baseKeys = keys.filter(
      (k) => !(failKeys.has(verifyKeyOf(k.provider, k.model)) && k.autoManaged && !k.manualModel),
    );
    addTombstones(gate1Fail.map((k) => ({
      provider: k.provider, model: k.model, reason: 'Gate1 無免費證據（推定付費），未探測刪除',
    })), now);
    recordDiag({
      category: 'tool', source: 'model-verify',
      message: `Gate1 免費證據重審：${gate1Fail.length} 顆無證據模型未探測直接刪除（${gate1Fail.slice(0, 6).map((k) => k.provider + ':' + k.model).join('、')}）`,
      meta: { removed: gate1Fail.length },
    });
  }
  let targets = active.filter((k) => {
    if (freeEvidenceOf(k.provider, k.model) === 'none') return false; // Gate1 不過不探測
    if (isIncompatibleModelName(k.model)) return false; // 名稱已判定不相容，不打
    return verifyDue(store.byKey[verifyKeyOf(k.provider, k.model)], now, !!opts.force);
  });
  // 驗證優先序（v0.50.103，Gemini 死鎖修復）：整家還沒有已驗證主力者
  // 最優先（新版 flash 先測），未驗證者先於到期重驗者，不再照清單
  // 順序打到額度用完、後面的供應商永遠輪不到。
  const verifiedProviders = new Set(
    active.filter((k) => store.byKey[verifyKeyOf(k.provider, k.model)]?.status === 'verified')
      .map((k) => k.provider),
  );
  targets.sort((a, b) =>
    Number(verifiedProviders.has(a.provider)) - Number(verifiedProviders.has(b.provider)) ||
    Number(!!store.byKey[verifyKeyOf(a.provider, a.model)]) - Number(!!store.byKey[verifyKeyOf(b.provider, b.model)]) ||
    challengerScore(b) - challengerScore(a),
  );
  if (!opts.force) targets = targets.slice(0, Math.max(0, opts.limit ?? 24));

  const summaryOf = () => summarizeVerify(active, loadVerifyStore().byKey);
  if (!targets.length) {
    return { keys: baseKeys, changed: baseKeys !== keys, probed: 0, skipped: true, lines: [], summary: summaryOf(), lastRunAt: store.lastRunAt };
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
        } else if (freeEvidenceOf(entry.provider, entry.model) === 'none') {
          // 探測成功≠免費（v0.50.103）：Pro/高階型號無免費證據，
          // 打得通可能在燒付費額度，不列入可用、刪除＋墓碑。
          recordVerifyOutcome(entry.provider, entry.model, {
            status: 'paid', latencyMs,
            detail: '實測打得通但無免費證據（Pro/高階推定付費），不列入', source: 'probe',
          });
          paidIds.add(verifyKeyOf(entry.provider, entry.model));
          line = { provider: entry.provider, model: entry.model, label: entry.label, status: 'paid', latencyMs, detail: '無免費證據，不列入' };
        } else {
          recordVerifyOutcome(entry.provider, entry.model, {
            status: 'verified', latencyMs, detail: '實測可用＋免費證據', source: 'probe',
          });
          line = { provider: entry.provider, model: entry.model, label: entry.label, status: 'verified', latencyMs, detail: '實測可用＋免費證據' };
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

  // 實測不通過直接刪除＋墓碑（v0.50.103，廢除付費隔離/備援顯示）：
  // paid/incompatible/timeout 的自動條目刪掉不再出現，墓碑擋重新加入
  // （一個月後重查）；手動/釘選保留並標示。auth（金鑰問題）與
  // error（429/5xx 暫時性）保留挑戰者身分，修好/退燒後重驗。
  const failIds = new Map<string, string>();
  for (const l of lines) {
    if (l.status === 'paid' || l.status === 'incompatible' || l.status === 'timeout') {
      failIds.set(verifyKeyOf(l.provider, l.model), l.detail);
    }
  }
  let next = baseKeys;
  if (failIds.size) {
    const tomb: Array<{ provider: string; model: string; reason: string }> = [];
    next = baseKeys.filter((k) => {
      const reason = failIds.get(verifyKeyOf(k.provider, k.model));
      if (!reason) return true;
      if (!k.autoManaged || k.manualModel) return true; // 手動保留標示
      tomb.push({ provider: k.provider, model: k.model, reason: '實測不通過：' + reason });
      return false;
    });
    if (tomb.length) addTombstones(tomb);
    // 手動條目撞付費牆：標示警告（不自動使用）
    next = next.map((k) =>
      paidIds.has(verifyKeyOf(k.provider, k.model)) && !k.paidIsolated
        ? { ...k, paidIsolated: true, paidReason: '實測驗證回付費牆', paidWarning: true, roster: undefined, rosterReason: undefined }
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
      `模型實測驗證：測 ${lines.length} 顆，實測可用 ${summary.verified}、付費/無證據刪除 ${summary.paid}` +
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

/** 每家供應商最新失敗原因（Gemini 診斷用）：billing/prepay/429/金鑰錯誤
 *  直接顯示在同步彙總，不讓使用者猜為什麼整家沒有主力。 */
export function providerVerifyIssues(
  keys: KeyEntry[],
): string[] {
  const byKey = loadVerifyStore().byKey;
  const latest = new Map<string, { status: string; detail: string; at: number }>();
  for (const k of keys) {
    const rec = byKey[verifyKeyOf(k.provider, k.model)];
    if (!rec || rec.status === 'verified') continue;
    const prev = latest.get(k.provider);
    if (!prev || rec.lastAttemptAt > prev.at) {
      latest.set(k.provider, { status: rec.status, detail: rec.detail, at: rec.lastAttemptAt });
    }
  }
  return [...latest.entries()].map(([prov, v]) => {
    const kind =
      /prepay|billing|付費|儲值/i.test(v.detail) ? '帳單/預付牆'
      : v.status === 'auth' ? '金鑰錯誤'
      : v.status === 'timeout' ? '逾時太慢'
      : v.status === 'incompatible' ? '端點不相容'
      : v.status === 'paid' ? '付費/無免費證據'
      : '暫時性錯誤（限流/伺服器）';
    return prov + '：' + kind + '（' + v.detail.slice(0, 60) + '）';
  });
}

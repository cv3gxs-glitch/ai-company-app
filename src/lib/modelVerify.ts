// 免費模型實測驗證執行層（v0.50.98）：對每顆主力模型打一個極小請求
// （「回一個字：好」，輸出上限 64 token），併發上限 3、省額度。
// 結果寫入 modelVerifyCore 儲存；付費牆直接把條目付費隔離（回傳更新後
// keys，呼叫端持久化）。手動「立即驗證全部模型」全測；自動（同步後/夜間）
// 只測到期者（新模型/未驗證/滿一週），節流不燒額度。
import type { KeyEntry } from './store';
import { challengerScore, eligibleTextKeys } from './modelEligibilityCore';
import { freeEvidenceOf } from './paidModelCore';
import { addTombstones } from './modelTombstoneCore';
import { capabilityPriorForModel, isSimCandidateModel, purposesForModel } from './modelRouter';
import { buildCeoSimPrompt, classifyModelFailure, isTransientSimFailure, judgeCeoSimReply } from './modelSimCore';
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
  withHardTimeout,
  isVerifyCancelled,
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
  /** 使用者按停止驗證（v0.50.110）：已測的照常入帳，沒測的不假裝測過 */
  cancelled?: boolean;
}

export interface VerifyOptions {
  /** 手動全測（不受到期節流） */
  force?: boolean;
  /** 自動模式每輪上限（預設 24，挑戰者盡快驗證不囤積） */
  limit?: number;
  concurrency?: number;
  now?: number;
  onProgress?: (done: number, total: number, line: VerifyLine) => void;
  /** 開始測某一顆時通知（進度顯示目前模型＋已等秒數，v0.50.110） */
  onCurrent?: (done: number, total: number, label: string) => void;
  /** 停止驗證（v0.50.110） */
  signal?: AbortSignal;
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


/** CEO 模擬候選（v0.50.111）：一般用途＋能力先驗 ≥60，不看 roster——
 *  挑戰者也要先跑 sim 才有升主力/大腦資格；先驗 <60（Agnes 58、
 *  laguna-xs 55）sim 過也當不了大腦，不燒額度。判定在 modelRouter
 *  的 isSimCandidateModel（純函式可測），這裡只做 entry 轉接。 */
function isSimCandidate(entry: KeyEntry): boolean {
  return isSimCandidateModel(entry.provider, entry.model, entry.vision);
}

/** 不跑 sim 的原因（專家工人／先驗太低），記錄與顯示共用 */
function simSkipReason(entry: KeyEntry): string {
  if (!purposesForModel(entry.provider, entry.model, entry.vision).includes('general')) {
    return '專家工人不跑 CEO 模擬';
  }
  return `能力先驗 ${capabilityPriorForModel(entry.provider, entry.model)} 未達 60，不跑 CEO 模擬（當不了大腦）`;
}

type ChatFn = typeof import('./llm').chat;

interface SimOutcome {
  ok: boolean;
  latencyMs: number;
  detail: string;
  /** 429/逾時/413 沒測成（v0.50.111）：記 untested 之後重測，不算 fail */
  untested?: boolean;
  /** 模擬撞到付費/404：整顆定案（刪除＋墓碑） */
  fatalStatus?: 'paid' | 'incompatible';
}

/** sim 結果 → 記錄狀態：pass／untested（暫時性）／fail（真的不過） */
function simStatusOf(sim: SimOutcome): 'pass' | 'fail' | 'untested' {
  return sim.ok ? 'pass' : sim.untested ? 'untested' : 'fail';
}

/** CEO 模擬：長提示＋工具清單/規則＋串流＋工具格式回覆（v0.50.109） */
async function runCeoSim(chat: ChatFn, entry: KeyEntry, external?: AbortSignal): Promise<SimOutcome> {
  const { systemPrompt, userPrompt } = buildCeoSimPrompt();
  const startedAt = Date.now();
  let streamed = '';
  try {
    const r = await withHardTimeout(
      (signal) => chat(entry, [{ role: 'user', content: userPrompt }], {
        systemPrompt,
        temperature: 0,
        maxTokens: 1024,
        taskKind: 'probe',
        skipStats: true,
        inactivityMs: VERIFY_PROBE_TIMEOUT_MS,
        signal,
        onDelta: (text) => { streamed = text; },
      }),
      VERIFY_PROBE_TIMEOUT_MS,
      external,
    );
    const latencyMs = Date.now() - startedAt;
    const verdict = judgeCeoSimReply(r.text || streamed);
    return { ok: verdict.ok, latencyMs, detail: verdict.detail };
  } catch (e) {
    if (isVerifyCancelled(e)) throw e;
    const latencyMs = Date.now() - startedAt;
    const msg = e instanceof Error ? e.message : String(e);
    const c = classifyModelFailure(msg, (e as { status?: number })?.status);
    return {
      ok: false,
      latencyMs,
      detail: c.reasonZh,
      untested: isTransientSimFailure(c),
      fatalStatus: c.status === 'paid' || c.status === 'incompatible' ? c.status : undefined,
    };
  }
}

const sec = (ms: number) => (ms / 1000).toFixed(1) + ' 秒';

/**
 * 手動測試按鈕（v0.50.109 真實情境）：基本＋CEO 模擬兩段分開顯示，
 * 失敗給錯誤碼＋中文原因。無免費證據（推定付費）不探測。
 */
export async function runRealisticModelTest(entry: KeyEntry): Promise<string> {
  if (freeEvidenceOf(entry.provider, entry.model) === 'none') {
    return '推定付費（無免費證據），依全免費規則不探測、不試用';
  }
  const { chat } = await import('./llm');
  const startedAt = Date.now();
  try {
    const r = await withHardTimeout(
      (signal) => chat(entry, [{ role: 'user', content: '回一個字：好' }], {
        temperature: 0, maxTokens: 64, taskKind: 'probe', skipStats: true, signal,
      }),
      VERIFY_PROBE_TIMEOUT_MS,
    );
    if (!r.text || !r.text.trim()) {
      recordVerifyOutcome(entry.provider, entry.model, {
        status: 'error', latencyMs: Date.now() - startedAt,
        detail: '基本測試回空內容（思考把輸出額度用完）', source: 'probe',
      });
      return '基本 ✗ 回空內容（思考把輸出額度用完）';
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const c = classifyModelFailure(msg, (e as { status?: number })?.status);
    recordVerifyOutcome(entry.provider, entry.model, {
      status: c.status, latencyMs: Date.now() - startedAt,
      detail: '基本測試失敗：' + c.reasonZh, source: 'probe',
    });
    return '基本 ✗ ' + c.reasonZh;
  }
  const basicMs = Date.now() - startedAt;
  if (!isSimCandidate(entry)) {
    const reason = simSkipReason(entry);
    recordVerifyOutcome(entry.provider, entry.model, {
      status: 'verified', latencyMs: basicMs, detail: '實測可用＋免費證據（' + reason + '）',
      source: 'probe', simStatus: 'skipped', simDetail: reason,
    });
    return `基本 ✓ ${sec(basicMs)}／CEO 模擬：${reason}`;
  }
  const sim = await runCeoSim(chat, entry);
  recordVerifyOutcome(entry.provider, entry.model, {
    status: sim.fatalStatus ?? 'verified',
    latencyMs: basicMs,
    detail: sim.ok
      ? '實測可用＋免費證據＋CEO 模擬通過'
      : sim.untested
        ? '基本可用，CEO 模擬未測成（' + sim.detail + '），之後重測'
        : '基本可用但 CEO 模擬未通過：' + sim.detail,
    source: 'probe',
    simStatus: simStatusOf(sim),
    simDetail: sim.detail,
    simLatencyMs: sim.latencyMs,
  });
  return sim.ok
    ? `基本 ✓ ${sec(basicMs)}／CEO 模擬 ✓ ${sec(sim.latencyMs)}（${sim.detail}）`
    : sim.untested
      ? `基本 ✓ ${sec(basicMs)}／CEO 模擬未測成：${sim.detail}（不算失敗，之後重測）`
      : `基本 ✓ ${sec(basicMs)}／CEO 模擬 ✗ ${sim.detail}（不當大腦/主力）`;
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
    const rec = store.byKey[verifyKeyOf(k.provider, k.model)];
    if (opts.force) {
      // 立即驗證範圍（v0.50.110/111）：只測 sim 候選（一般＋先驗≥60）＋
      // 新/未驗證/未通過者；已驗證的工人與挑戰者不重打，45 顆全測
      // 又慢又燒額度、還容易卡在最後一顆。
      return isSimCandidate(k) || !rec || rec.status !== 'verified';
    }
    return verifyDue(rec, now, false, isSimCandidate(k));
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
  let cancelled = false;
  const worker = async () => {
    while (cursor < targets.length) {
      if (opts.signal?.aborted) { cancelled = true; return; }
      const entry = targets[cursor++];
      opts.onCurrent?.(done, targets.length, entry.label || entry.model);
      const startedAt = Date.now();
      let line: VerifyLine;
      try {
        const r = await withHardTimeout(
          (signal) => chat(entry, [{ role: 'user', content: '回一個字：好' }], {
            temperature: 0,
            maxTokens: 64,
            taskKind: 'probe',
            skipStats: true,
            signal,
          }),
          VERIFY_PROBE_TIMEOUT_MS,
          opts.signal,
        );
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
        } else if (isSimCandidate(entry)) {
          // 第二段 CEO 模擬（v0.50.109）：基本過不算數，長提示＋工具格式
          // 過了才有大腦/主力資格；不過先當工人，404/付費整顆定案刪除。
          const sim = await runCeoSim(chat, entry, opts.signal);
          const status = sim.fatalStatus ?? 'verified';
          recordVerifyOutcome(entry.provider, entry.model, {
            status, latencyMs,
            detail: sim.ok
              ? '實測可用＋免費證據＋CEO 模擬通過'
              : sim.untested
                ? '基本可用，CEO 模擬未測成（' + sim.detail + '），之後重測'
                : '基本可用但 CEO 模擬未通過：' + sim.detail,
            source: 'probe',
            simStatus: simStatusOf(sim),
            simDetail: sim.detail,
            simLatencyMs: sim.latencyMs,
          });
          if (status === 'paid') paidIds.add(verifyKeyOf(entry.provider, entry.model));
          line = {
            provider: entry.provider, model: entry.model, label: entry.label, status, latencyMs,
            detail: sim.ok
              ? `基本 ✓ ${sec(latencyMs)}／CEO 模擬 ✓ ${sec(sim.latencyMs)}`
              : sim.untested
                ? `基本 ✓ ${sec(latencyMs)}／CEO 模擬未測成（${sim.detail}，之後重測）`
                : `基本 ✓ ${sec(latencyMs)}／CEO 模擬 ✗ ${sim.detail}`,
          };
        } else {
          const reason = simSkipReason(entry);
          recordVerifyOutcome(entry.provider, entry.model, {
            status: 'verified', latencyMs, detail: '實測可用＋免費證據', source: 'probe',
            simStatus: 'skipped', simDetail: reason,
          });
          line = { provider: entry.provider, model: entry.model, label: entry.label, status: 'verified', latencyMs, detail: `基本 ✓（${reason}）` };
        }
      } catch (e) {
        if (isVerifyCancelled(e)) { cancelled = true; return; }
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
    cancelled,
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

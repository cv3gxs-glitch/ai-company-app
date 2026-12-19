// 免費模型實測驗證（v0.50.98）：清單裡「看起來免費」不等於真的能用。
// 每顆主力模型打一個極小請求實測，分類：已驗證免費可用／付費隔離／
// 端點不相容（sys/systemone 型）／逾時太慢降備援／金鑰錯誤／其他錯誤。
// 只有已驗證（或近期真實使用成功）的模型進主力路由與大腦；
// 未驗證先放備援，驗證通過自動回主力。純分類函式＋本機儲存。
import { isPaymentErrorText } from './paidModelCore.ts';
import { classifyModelFailure, isTransientSimDetail } from './modelSimCore.ts';

export type VerifyStatus =
  | 'verified' // 實測免費可用
  | 'paid' // 402/付費牆 → 付費隔離
  | 'incompatible' // 端點不相容（400 要求別的路徑等）→ 排除文字路由
  | 'timeout' // 逾時或太慢 → 降備援
  | 'auth' // 401/403 金鑰錯誤 → 不進主力
  | 'error' // 其他（限流/5xx/空回覆）→ 備援，之後重驗
  | 'unverified'; // 還沒驗證

export interface VerifyRecord {
  /** provider:model */
  key: string;
  provider: string;
  model: string;
  status: Exclude<VerifyStatus, 'unverified'>;
  /** 最後一次驗證成功時間（status=verified 時） */
  verifiedAt: number;
  lastAttemptAt: number;
  latencyMs: number | null;
  detail: string;
  source: 'probe' | 'real';
  /** CEO 模擬測試（v0.50.109）：pass 才有大腦/主力資格；skipped=專家/低先驗不測；
   * untested=429/逾時/413 沒測成（v0.50.111），之後重測、不算 fail */
  simStatus?: 'pass' | 'fail' | 'skipped' | 'untested';
  simDetail?: string;
  simAt?: number;
  simLatencyMs?: number | null;
}

export const VERIFY_INTERVAL_MS = 7 * 86_400_000; // 每週重驗
export const VERIFY_FRESH_MS = 14 * 86_400_000; // 驗證成功 14 天內算主力資格
export const VERIFY_SLOW_MS = 25_000; // 小請求超過 25 秒＝太慢，降備援
export const VERIFY_PROBE_TIMEOUT_MS = 30_000;
/** sim untested（429/逾時/413）重測間隔：比 fail 的一天短，限流退燒後盡快補測 */
export const SIM_UNTESTED_RETRY_MS = 60 * 60_000;

/** 有效 sim 狀態：舊紀錄把 429/逾時/413 記成 fail 的，遷移視同 untested */
export function effectiveSimStatus(
  record: Pick<VerifyRecord, 'simStatus' | 'simDetail'> | undefined,
): 'pass' | 'fail' | 'skipped' | 'untested' | undefined {
  if (!record?.simStatus) return undefined;
  if (record.simStatus === 'fail' && isTransientSimDetail(record.simDetail)) return 'untested';
  return record.simStatus;
}

/**
 * 硬逾時（v0.50.110）：探測請求就算底層 fetch/WebView 不理 abort signal
 * （驗證卡在最後一顆不動的截圖實例），到時也強制放棄等待、標逾時繼續，
 * 不讓整輪驗證/探測永遠卡住。外部 signal（停止驗證）同樣立刻放棄。
 * 被放棄的請求之後自己結束/失敗都吞掉，不影響結果。
 */
export async function withHardTimeout<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  ms: number = VERIFY_PROBE_TIMEOUT_MS,
  external?: AbortSignal,
): Promise<T> {
  const ctl = new AbortController();
  const onExternal = () => ctl.abort();
  if (external) {
    if (external.aborted) ctl.abort();
    else external.addEventListener('abort', onExternal, { once: true });
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      ctl.abort();
      reject(new Error(`探測逾時（${Math.round(ms / 1000)} 秒無回應，已跳過）`));
    }, ms);
  });
  const cancelled = new Promise<never>((_, reject) => {
    if (!external) return;
    if (external.aborted) reject(new Error('驗證已取消'));
    else external.addEventListener('abort', () => reject(new Error('驗證已取消')), { once: true });
  });
  try {
    return await Promise.race([fn(ctl.signal), timeout, cancelled]);
  } finally {
    if (timer) clearTimeout(timer);
    external?.removeEventListener('abort', onExternal);
  }
}

export function isVerifyCancelled(e: unknown): boolean {
  return e instanceof Error && /驗證已取消/.test(e.message);
}

function bareModel(model?: string): string {
  const raw = (model || '').toLowerCase().trim();
  return raw.includes('/') ? raw.split('/').pop() || raw : raw;
}

/**
 * 端點不相容型號（名稱判定）：Agnes agnes-sys1-1.0 是 System One 模型，
 * 要走 /v1/systemone，chat completions 打它必回 400。進清單就先排除文字路由。
 */
export function isIncompatibleModelName(model?: string): boolean {
  const m = bareModel(model);
  return /(^|[-_/])sys\d|system[-_]?one|systemone/.test(m);
}

/**
 * 看圖專家型號（名稱判定）：command-a-vision、*-vl、llava 等。
 * 專家只做看圖，永遠不當大腦、不進一般 CEO 迴圈（v0.50.98 修漏）。
 * 一般多模態（gemini/claude/gpt-4o）名稱不帶 vision/vl 標記，不受影響。
 */
export function isVisionSpecialistName(model?: string): boolean {
  const m = bareModel(model);
  return /(^|[-_/])vision($|[-_/])|llava|moondream|pixtral|(^|[-_/])vl($|[-_/])|qwen[\w.-]*-vl/.test(m);
}

/** 驗證錯誤分類：依 HTTP 狀態＋錯誤文字判定這顆模型能不能免費用 */
export function classifyVerifyError(
  message: string,
  status?: number,
): { status: Exclude<VerifyStatus, 'verified' | 'unverified'>; detail: string } {
  const msg = String(message || '');
  const code = status ?? Number(/\b(400|401|402|403|404|408|422|429|5\d\d)\b/.exec(msg)?.[1] ?? 0);
  if (isPaymentErrorText(msg, code || undefined)) {
    return { status: 'paid', detail: '實測回付費牆（402/餘額/付費方案），付費隔離不試用' };
  }
  const c = classifyModelFailure(msg, code || undefined);
  return { status: c.status, detail: '實測失敗：' + c.reasonZh };
}

export type VerifyGate = 'active' | 'reserve' | 'blocked';

/**
 * 路由資格：verified 且新鮮 → 主力；未驗證/逾時/錯誤/過期 → 備援
 * （主力全不可用時備援仍會啟用，不會死鎖）；付費/不相容/金鑰錯誤 → 擋。
 */
export function verifyGateOf(
  record: VerifyRecord | undefined,
  now: number = Date.now(),
): VerifyGate {
  if (!record) return 'reserve';
  switch (record.status) {
    case 'verified':
      // CEO 模擬不過（v0.50.109）：基本能聊但 CEO 任務用不了，不進主力/大腦，
      // 先當工人/備援（聊天與 fallback 仍可路由），模擬重驗通過自動回主力。
      // untested（429/逾時/413 沒測成）不降備援，大腦資格另由 sim pass 把關。
      if (effectiveSimStatus(record) === 'fail') return 'reserve';
      return now - record.verifiedAt <= VERIFY_FRESH_MS ? 'active' : 'reserve';
    case 'paid':
    case 'incompatible':
    case 'auth':
      return 'blocked';
    default:
      return 'reserve';
  }
}

export function verifyStatusOf(record: VerifyRecord | undefined): VerifyStatus {
  return record?.status ?? 'unverified';
}

/** 該不該（重新）驗證：沒驗過、驗證滿一週、失敗滿一天（避免一直打壞模型） */
export function verifyDue(record: VerifyRecord | undefined, now: number, force = false, needSim = false): boolean {
  if (force) return true;
  if (!record) return true;
  if (record.status === 'verified') {
    if (now - record.verifiedAt >= VERIFY_INTERVAL_MS) return true;
    // 主力候選還沒過 CEO 模擬（v0.50.109）：到期重測，模擬失敗一天後再試
    // （429 冷卻），沒測過立刻測，讓大腦資格有依據而不是猜。
    if (needSim && effectiveSimStatus(record) !== 'pass') {
      // untested 是沒測成不是失敗：一小時後就重測，不等 fail 的一天
      if (effectiveSimStatus(record) === 'untested') {
        return !record.simAt || now - record.simAt >= SIM_UNTESTED_RETRY_MS;
      }
      return !record.simAt || now - record.simAt >= 86_400_000;
    }
    return false;
  }
  if (record.status === 'paid' || record.status === 'incompatible') return false; // 已定案，不再打
  return now - record.lastAttemptAt >= 86_400_000;
}

export interface VerifySummary {
  verified: number;
  paid: number;
  incompatible: number;
  timeout: number;
  auth: number;
  error: number;
  unverified: number;
}

export function summarizeVerify(
  models: Array<{ provider?: string; model?: string }>,
  byKey: Record<string, VerifyRecord>,
): VerifySummary {
  const out: VerifySummary = { verified: 0, paid: 0, incompatible: 0, timeout: 0, auth: 0, error: 0, unverified: 0 };
  for (const m of models) {
    const st = verifyStatusOf(byKey[verifyKeyOf(m.provider, m.model)]);
    out[st] += 1;
  }
  return out;
}

// ---------------------------------------------------------------------------
// 本機儲存（localStorage；Node 測試環境靜默回空）
// ---------------------------------------------------------------------------

const VERIFY_KEY = 'ai-company-model-verify-v1';

export function verifyKeyOf(provider?: string, model?: string): string {
  return (provider || '') + ':' + (model || '');
}

export interface VerifyStore {
  byKey: Record<string, VerifyRecord>;
  lastRunAt: number;
}

function storage(): Storage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

export function loadVerifyStore(): VerifyStore {
  try {
    const raw = storage()?.getItem(VERIFY_KEY);
    if (raw) {
      const p = JSON.parse(raw) as Partial<VerifyStore>;
      return {
        byKey: p.byKey && typeof p.byKey === 'object' ? (p.byKey as Record<string, VerifyRecord>) : {},
        lastRunAt: typeof p.lastRunAt === 'number' ? p.lastRunAt : 0,
      };
    }
  } catch {
    /* 損壞就重來，驗證紀錄可重建 */
  }
  return { byKey: {}, lastRunAt: 0 };
}

export function saveVerifyStore(store: VerifyStore): void {
  try {
    storage()?.setItem(VERIFY_KEY, JSON.stringify(store));
  } catch {
    /* 存不下就算了 */
  }
}

export function verifyRecordFor(provider?: string, model?: string): VerifyRecord | undefined {
  if (!provider && !model) return undefined;
  return loadVerifyStore().byKey[verifyKeyOf(provider, model)];
}

/** 寫入一筆驗證結果（探測或真實使用學習共用） */
export function recordVerifyOutcome(
  provider: string,
  model: string,
  outcome: {
    status: Exclude<VerifyStatus, 'unverified'>;
    latencyMs?: number | null;
    detail: string;
    source: 'probe' | 'real';
    now?: number;
    simStatus?: 'pass' | 'fail' | 'skipped' | 'untested';
    simDetail?: string;
    simLatencyMs?: number | null;
  },
): VerifyRecord {
  const now = outcome.now ?? Date.now();
  const store = loadVerifyStore();
  const key = verifyKeyOf(provider, model);
  const prev = store.byKey[key];
  const rec: VerifyRecord = {
    key,
    provider,
    model,
    status: outcome.status,
    verifiedAt: outcome.status === 'verified' ? now : prev?.verifiedAt ?? 0,
    lastAttemptAt: now,
    latencyMs: outcome.latencyMs ?? prev?.latencyMs ?? null,
    detail: outcome.detail,
    source: outcome.source,
    simStatus: outcome.simStatus ?? prev?.simStatus,
    simDetail: outcome.simDetail ?? prev?.simDetail,
    simAt: outcome.simStatus ? now : prev?.simAt,
    simLatencyMs: outcome.simLatencyMs ?? prev?.simLatencyMs ?? null,
  };
  store.byKey[key] = rec;
  saveVerifyStore(store);
  return rec;
}

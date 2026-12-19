// 付費模型隔離純邏輯（v0.50.83）：使用者規則——不是免費的模型直接隔離，
// 不試用、不探測、不路由。判定順序：價格資訊 > 免費標記 > 已知免費層
// 供應商/免費型號型態 > 其餘一律隔離（寧可錯隔離，不燒額度試）。
// 不 import 有副作用模組，Node runtime test 可直接載入。

export type FreeVerdict = 'free' | 'paid' | 'unknown';

/** 有公開免費層、清單內模型預設可免費用（額度內）的供應商 */
const FREE_TIER_PROVIDERS = new Set([
  'agnes',
  'groq',
  'nvidia',
  'cohere',
  'coherecode',
  'cloudflare',
]);

/** 沒有免費 API 層的供應商：清單模型一律付費隔離（手動指定例外，見呼叫端） */
const PAID_ONLY_PROVIDERS = new Set(['openai', 'anthropic', 'deepseek', 'xai']);

/** 驗證兩道門（v0.50.103）：Gate1 免費證據（價格0/:free/免費層名單/
 *  已知免費供應商的 flash-lite-small 階）先過，才准 Gate2 實測探測；
 *  探測本身可能扣費，無證據者永遠不探測。
 *  高階型號（pro/premium/ultra/max/opus）：推定付費，除非明確免費證據。
 *  Agnes agnes-3.0-pro 這類在免費層供應商清單裡出現，不代表免費可用；
 *  實測打得通也可能是在燒付費額度，探測成功不算免費證據。 */
export function isPremiumTierName(model: string): boolean {
  const id = (model || '').toLowerCase();
  return /(^|[-_/])(pro|premium|ultra|max|opus)($|[-_/])/.test(id);
}

export type FreeEvidence = 'price-zero' | 'free-marker' | 'free-tier' | 'none';

/** 免費證據類型（誠實標示用）：價格0／免費標記／免費層名單／無 */
export function freeEvidenceOf(provider: string, model: string, freeFlag?: boolean): FreeEvidence {
  const p = (provider || '').toLowerCase();
  const id = (model || '').toLowerCase();
  if (freeFlag === true) return 'price-zero';
  if (hasFreeMarker(id)) return 'free-marker';
  if (isPremiumTierName(id)) return 'none'; // 高階型號：免費層名單不算證據
  if (p === 'gemini') return /flash/.test(id) ? 'free-tier' : 'none';
  if (FREE_TIER_PROVIDERS.has(p)) return 'free-tier';
  return 'none';
}

export function freeEvidenceLabel(ev: FreeEvidence): string {
  return ev === 'price-zero' ? '價格0' : ev === 'free-marker' ? '免費標記' : ev === 'free-tier' ? '免費層名單' : '無免費證據';
}

/** 型號本身標明免費的型態（任何供應商都算免費證據） */
export function hasFreeMarker(model: string): boolean {
  const id = (model || '').toLowerCase();
  return id.endsWith(':free') || /(^|[-_/])free($|[-_/])/.test(id);
}

/**
 * 判定一顆發現的模型是否免費。
 * freeFlag：清單價格資訊算出的結果（true=價格 0，false=價格 >0，undefined=無價格資訊）。
 */
export function classifyDiscoveredModel(
  provider: string,
  model: string,
  freeFlag?: boolean,
): { verdict: FreeVerdict; reason: string } {
  const p = (provider || '').toLowerCase();
  const id = (model || '').toLowerCase();
  if (freeFlag === false) return { verdict: 'paid', reason: '清單價格大於 0' };
  if (freeFlag === true || hasFreeMarker(id)) return { verdict: 'free', reason: '標明免費' };
  if (isPremiumTierName(id)) return { verdict: 'paid', reason: 'Pro/高階型號無明確免費證據，推定付費' };
  if (PAID_ONLY_PROVIDERS.has(p)) return { verdict: 'paid', reason: '此供應商無免費 API 層' };
  if (p === 'gemini') {
    // Gemini 免費層只涵蓋 flash 系；pro 系在免費層不可用或極受限，直接隔離不試
    if (/flash/.test(id)) return { verdict: 'free', reason: 'Gemini 免費層 flash 系' };
    return { verdict: 'paid', reason: 'Gemini 非 flash 系不在免費層' };
  }
  if (p === 'openrouter') {
    // OpenRouter 只有 :free / 價格 0 才是免費，其餘一律付費
    return { verdict: 'paid', reason: 'OpenRouter 非免費標記模型' };
  }
  if (FREE_TIER_PROVIDERS.has(p)) return { verdict: 'free', reason: '供應商有免費層' };
  // custom / 未知供應商：沒有免費證據就隔離，不探測
  return { verdict: 'unknown', reason: '無免費證據，未知價格直接隔離' };
}

/** 執行期付費錯誤：402 / 餘額不足 / 需付費方案等。命中就永久隔離，不重試。 */
export function isPaymentErrorText(text: string, status?: number): boolean {
  if (status === 402) return true;
  // 429 是限流/額度冷卻，不是付費牆（v0.50.102：Groq gpt-oss-120b 曾被
  // 429 的 insufficient_quota 文字誤判付費隔離）。只有 402/帳單訊號算付費。
  if (status === 429) return false;
  const head = (text || '').slice(0, 120);
  if (/\b429\b|rate[ _-]?limit|too many requests/i.test(head) && !/\b402\b/.test(head)) return false;
  const t = (text || '').toLowerCase();
  // 只認強訊號：免費額度用完（quota/rate limit）不是付費牆，不可誤隔離
  return /insufficient[ _-]?(balance|credit|funds)|insufficient_quota|payment required|billing (required|not enabled|account)|requires? (a )?(paid|premium) (plan|tier|subscription)|not available on (the )?free|free tier (does not|doesn't) (include|support)|餘額不足|需付費方案|付費方案|請先儲值|帳戶餘額不足/.test(
    t,
  );
}

/**
 * 一次性清理判定：從未成功、且失敗紀錄是付費類錯誤的既有條目直接隔離。
 * manual/pinned 由呼叫端保護（只警告不隔離）。
 */
export function shouldIsolateFromHistory(input: {
  successCount: number;
  failureCount: number;
  lastError?: string;
}): boolean {
  if (input.successCount > 0) return false;
  if (input.failureCount <= 0) return false;
  return isPaymentErrorText(input.lastError || '');
}

// ---------------------------------------------------------------------------
// 單一可路由規則（v0.50.88）：paidIsolated 永遠不自動使用，任何入口都一樣
// （平行子代理、偵察員、聊天/翻譯、生圖 fallback、驗證、規劃、探測、圓桌）。
// 所有挑選金鑰的地方都必須先過 isRoutableKey / routableKeys；
// llm.chat / generateImageWithKey 另有最後防線（除非 explicit manual allow）。
// ---------------------------------------------------------------------------

export interface RoutableKeyLike {
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  paidIsolated?: boolean;
  label?: string;
  provider?: string;
  paidReason?: string;
}

/** 唯一自動路由判定：金鑰/端點/模型齊全且未被付費隔離。 */
export function isRoutableKey(k: RoutableKeyLike | null | undefined): boolean {
  return !!k && !!k.apiKey && !!k.baseUrl && !!k.model && !k.paidIsolated;
}

export function routableKeys<T extends RoutableKeyLike>(keys: T[]): T[] {
  return keys.filter(isRoutableKey);
}

/** 手動指定/鎖定到付費隔離模型時的誠實訊息：不試用、不偷換別顆。 */
export function paidIsolatedMessage(k: RoutableKeyLike): string {
  const who = k.label || k.model || k.provider || '這個模型';
  const reason = k.paidReason ? '（' + k.paidReason + '）' : '';
  return (
    '「' + who + '」是非免費模型，已付費隔離' + reason +
    '，依規則不試用、不自動使用。請改選免費模型或「自動」，' +
    '或到設定頁確認這顆模型的免費狀態後再手動解除隔離。'
  );
}

/**
 * 受保護條目（v0.50.88）：只有使用者手動填的模型（manualModel）與
 * CEO 寫程式指定（ceoCodingModel 釘選）受保護；brainOrder 整串不再
 * 視為保護（舊行為會讓菁英名單與付費隔離失效）。保護只擋移除/降權/
 * 備援化，付費隔離照常適用（手動付費一樣隔離、不試用）。
 */
export function protectedIdsFor(
  keys: Array<{ id: string; manualModel?: boolean }>,
  ceoCodingModel?: string,
): Set<string> {
  const out = new Set<string>();
  for (const k of keys) if (k.manualModel) out.add(k.id);
  const coding = (ceoCodingModel || '').trim();
  if (coding.startsWith('key:') && coding.length > 4) out.add(coding.slice(4));
  return out;
}

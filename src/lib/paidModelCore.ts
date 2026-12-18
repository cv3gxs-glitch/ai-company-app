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
  const t = (text || '').toLowerCase();
  return /insufficient[ _-]?(balance|credit|funds|quota)|payment required|billing (required|not enabled|account)|requires? (a )?(paid|pro|premium) (plan|tier|subscription)|upgrade (to|your) (plan|pro|paid)|not available on (the )?free|free tier (does not|doesn't) (include|support)|餘額不足|需付費|付費方案|付費模型|請先儲值|帳戶餘額/.test(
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

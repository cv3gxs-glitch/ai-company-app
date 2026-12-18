// ask_web_ai 決策核心（v0.50.87）：CEO 評估「品質收益 vs 等待成本」再決定
// 要不要去問網頁版 ChatGPT/Gemini。純函式、無副作用，runtime 在 webAiAsk.ts。
// 使用者規則：除了明確要求/API 全掛/驗證未解等硬觸發，CEO 還要評估速度與
// 品質，有需要就調用——不是只當 fallback，也不是每題都問（網頁版慢）。

export type WebAiSite = 'chatgpt' | 'gemini';
export type WebAiTrigger =
  | 'explicit' // 使用者明確要求問網頁版
  | 'api_down' // API 模型全部失敗/額度用完
  | 'verifier_unresolved' // 跨模型驗證退回仍未解
  | 'second_opinion' // 難題/規劃要第二意見
  | 'quality' // CEO 評估品質收益值得等
  | 'auto';
export type RoutingPref = 'speed' | 'balanced' | 'quality';
export type Difficulty = 'simple' | 'normal' | 'hard';

export interface WebAiSiteStats {
  calls: number;
  successes: number;
  /** 延遲 EMA（ms），0=尚無實測 */
  latencyEmaMs: number;
  lastFailureAt: number;
  cooldownUntil: number;
}

export type WebAiStats = Record<WebAiSite, WebAiSiteStats>;

export function emptyWebAiStats(): WebAiStats {
  const blank = (): WebAiSiteStats => ({
    calls: 0, successes: 0, latencyEmaMs: 0, lastFailureAt: 0, cooldownUntil: 0,
  });
  return { chatgpt: blank(), gemini: blank() };
}

/** 預設預估延遲：網頁版送出到答完常見 30–120 秒，取 60 秒 */
export const DEFAULT_WEB_LATENCY_MS = 60000;
export const WEB_AI_FAILURE_COOLDOWN_MS = 10 * 60 * 1000;
export const WEB_AI_MAX_PER_TASK = 2;

export function expectedLatencyMs(s: WebAiSiteStats): number {
  return s.latencyEmaMs > 0 ? Math.round(s.latencyEmaMs) : DEFAULT_WEB_LATENCY_MS;
}

export function successRate(s: WebAiSiteStats): number {
  return s.calls > 0 ? s.successes / s.calls : 0.8; // 無實測先樂觀估計，失敗後自然修正
}

export function recordWebAiResult(
  stats: WebAiStats, site: WebAiSite, ok: boolean, latencyMs: number, now: number,
): WebAiStats {
  const cur = stats[site];
  const next: WebAiSiteStats = {
    calls: cur.calls + 1,
    successes: cur.successes + (ok ? 1 : 0),
    latencyEmaMs: ok && latencyMs > 0
      ? (cur.latencyEmaMs > 0 ? cur.latencyEmaMs * 0.7 + latencyMs * 0.3 : latencyMs)
      : cur.latencyEmaMs,
    lastFailureAt: ok ? cur.lastFailureAt : now,
    cooldownUntil: ok ? 0 : now + WEB_AI_FAILURE_COOLDOWN_MS,
  };
  return { ...stats, [site]: next };
}

/** auto 選站：不在冷卻、成功率高、預估延遲低者優先；兩站都冷卻回 null */
export function pickWebAiSite(
  stats: WebAiStats, want: WebAiSite | 'auto', now: number,
): WebAiSite | null {
  const sites: WebAiSite[] = want === 'auto' ? ['chatgpt', 'gemini'] : [want];
  const avail = sites.filter((s) => stats[s].cooldownUntil <= now);
  if (!avail.length) return null;
  if (avail.length === 1) return avail[0];
  const score = (s: WebAiSite) =>
    successRate(stats[s]) * 100 - expectedLatencyMs(stats[s]) / 1000;
  return score('chatgpt') >= score('gemini') ? 'chatgpt' : 'gemini';
}

export interface WebAiDecisionInput {
  trigger: WebAiTrigger;
  difficulty: Difficulty;
  /** 預估需要的推理/產出長度（字元），長推理品質收益高 */
  promptChars: number;
  /** API 模型健康：0–1，低=常失敗/冷卻中/額度緊 */
  apiHealth: number;
  /** 驗證者與產出有實質分歧 */
  verifierDisagreement?: boolean;
  preference: RoutingPref;
  stats: WebAiStats;
  site: WebAiSite | 'auto';
  now: number;
  /** 本任務已調用次數 */
  usedThisTask: number;
  enabled: boolean;
}

export interface WebAiDecision {
  invoke: boolean;
  site: WebAiSite | null;
  /** 品質收益分 */
  score: number;
  /** 依偏好與延遲成本算出的門檻 */
  threshold: number;
  expectedLatencyMs: number;
  reasons: string[];
}

const HARD_TRIGGERS: WebAiTrigger[] = ['explicit', 'api_down', 'verifier_unresolved'];

export function decideWebAi(input: WebAiDecisionInput): WebAiDecision {
  const reasons: string[] = [];
  const site = pickWebAiSite(input.stats, input.site, input.now);
  const latency = site ? expectedLatencyMs(input.stats[site]) : DEFAULT_WEB_LATENCY_MS;
  const base = { site, expectedLatencyMs: latency };

  if (!input.enabled) return { ...base, invoke: false, score: 0, threshold: 0, reasons: ['設定已關閉網頁版 AI 調用'] };
  if (input.usedThisTask >= WEB_AI_MAX_PER_TASK) {
    return { ...base, invoke: false, score: 0, threshold: 0, reasons: [`本任務已調用 ${input.usedThisTask} 次，達上限避免迴圈`] };
  }
  if (!site) return { ...base, invoke: false, score: 0, threshold: 0, reasons: ['網頁版站台都在失敗冷卻中'] };

  // 硬觸發：直接調用（速度模式也一樣——API 全掛時沒有更快的選項）
  if (HARD_TRIGGERS.includes(input.trigger)) {
    reasons.push(
      input.trigger === 'explicit' ? '使用者明確要求'
        : input.trigger === 'api_down' ? 'API 模型全部失敗/額度用完'
        : '驗證未解，需要更強模型裁決',
    );
    return { ...base, invoke: true, score: 100, threshold: 0, reasons };
  }

  // 簡單/快速任務永遠不值得等網頁版
  if (input.difficulty === 'simple') {
    return { ...base, invoke: false, score: 0, threshold: 0, reasons: ['簡單任務，API 模型已足夠，不值得等網頁版'] };
  }

  // 品質收益分
  let score = 0;
  if (input.difficulty === 'hard') { score += 40; reasons.push('難題，強模型收益高'); }
  else { score += 15; reasons.push('一般難度'); }
  if (input.promptChars >= 4000) { score += 20; reasons.push('長推理/長產出'); }
  else if (input.promptChars >= 1500) { score += 10; reasons.push('中長推理'); }
  if (input.verifierDisagreement) { score += 25; reasons.push('驗證者有實質分歧'); }
  if (input.trigger === 'second_opinion') { score += 15; reasons.push('需要第二意見'); }
  const health = Math.max(0, Math.min(1, input.apiHealth));
  if (health < 0.4) { score += 25; reasons.push('API 模型健康差/額度緊'); }
  else if (health < 0.7) { score += 10; reasons.push('API 模型狀況普通'); }
  if (site && input.stats[site].calls >= 3 && successRate(input.stats[site]) < 0.5) {
    score -= 20; reasons.push('該站近期成功率低');
  }

  // 門檻：偏好決定願意等多久；預估延遲越長門檻越高
  const prefBase = input.preference === 'quality' ? 30 : input.preference === 'balanced' ? 50 : 85;
  const latencyPenalty = Math.max(0, Math.round((latency - DEFAULT_WEB_LATENCY_MS) / 10000)) * 5;
  const threshold = prefBase + latencyPenalty;
  reasons.push(
    `偏好=${input.preference === 'quality' ? '品質' : input.preference === 'balanced' ? '均衡' : '速度'}` +
    `，預估等待約 ${Math.round(latency / 1000)} 秒，收益分 ${score}／門檻 ${threshold}`,
  );
  return { ...base, invoke: score >= threshold, score, threshold, reasons };
}

/**
 * 送往網頁版 AI 前的祕密檢查：金鑰/token/密碼一律遮蔽後才送，
 * 遮蔽量異常多（疑似整段是憑證）就整段擋下。
 */
export function sanitizeWebAiPrompt(prompt: string): { text: string; masked: number; blocked: boolean } {
  let masked = 0;
  const sub = (re: RegExp, rep: string) => {
    prompt = prompt.replace(re, () => { masked += 1; return rep; });
  };
  sub(/\b(sk|pk|rk|ghp|gho|github_pat|xox[baprs]|AIza|ya29)[-_A-Za-z0-9.]{8,}\b/g, '[已遮蔽金鑰]');
  sub(/\bBearer\s+[A-Za-z0-9._\-+/=]{8,}/gi, 'Bearer [已遮蔽]');
  sub(/\b(api[_-]?key|access[_-]?token|token|password|passwd|secret|authorization)\b\s*[:=]\s*\S+/gi, '$1=[已遮蔽]');
  sub(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[已遮蔽私鑰]');
  return { text: prompt, masked, blocked: masked >= 5 };
}

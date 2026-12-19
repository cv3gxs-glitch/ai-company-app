// 統一模型路由核心（強化階段 2）：Chat 先接，CEO／圓桌之後共用同一份評分。
// 純函式、不讀全域狀態，方便單元測試；統計與冷卻由呼叫端（perf.ts）提供。

import { modalityForModel, seriesKey, compareVersions } from './modelSeriesCore.ts';
import { healthCapabilityDelta, healthLatencyFactor } from './failureLearningCore.ts';

export { modalityForModel, seriesKey, compareVersions, splitSeries } from './modelSeriesCore.ts';

export type RouteTaskKind = 'chat' | 'coding' | 'vision' | 'roundtable' | 'planning' | 'light' | 'general';

/** 自動挑模型的單一路由偏好（v0.50.71，取代舊「速度優先」開關）：
 * speed＝實測延遲優先；balanced＝延遲與能力混合；quality＝能力優先、延遲只作 tie-break */
export type RoutingPreference = 'speed' | 'balanced' | 'quality';

/** 一般能力先驗（0-100）：依模型名稱粗估，quality/balanced 排序用；呼叫端有更好分數時以 capabilityScore 覆蓋 */
export function capabilityPriorForModel(provider?: string, model?: string): number {
  const m = (model || '').toLowerCase();
  const p = (provider || '').toLowerCase();
  let score = 55;
  if (/opus|gpt-5|o3|o4|ultra|max|235b|405b/.test(m)) score = 95;
  else if (/sonnet|gpt-4\.1|gemini.*(pro|2\.5|3)|deepseek|grok-[34]|qwen.*(max|235)|command-a-plus|north-mini-code/.test(m)) score = 86;
  else if (/haiku|flash|mini|lite|nano|small|instant|turbo|8b|7b|3b|1\.5b/.test(m)) score = 48;
  else if (/llama|qwen|mistral|nemotron|gpt-oss|command/.test(m)) score = 66;
  else if (/agnes/.test(m)) score = 58;
  if (p === 'anthropic' || p === 'openai') score = Math.max(score, 86);
  if (p === 'groq') score = Math.min(score, 62);
  return score;
}

export interface RouteCandidate {
  /** 穩定識別，建議 provider+model，避免同 label 不同供應商互相污染 */
  id: string;
  provider?: string;
  model?: string;
  label?: string;
  /** 能力標籤：vision 看圖、coding 寫程式（0-100 適合度，缺省視為未知） */
  vision?: boolean;
  codingScore?: number;
  /** 使用者手動優先順序（越小越優先）；速度優先時只作同分 tie-break */
  priority?: number;
  /** 使用者指定偏好（CEO 寫程式模型）：能力排序時排最前（coding 先看 compileRank）；同時覆蓋用途標籤限制 */
  pinned?: boolean;
  /** 使用者手動指定這一顆：覆蓋用途標籤與 TPM 預算限制（仍受看圖能力限制） */
  manual?: boolean;
  /** 新模型隔離期（v0.50.66）：低權重試用，成功累積後由 modelSync 晉升 */
  quarantine?: boolean;
  /** 能力健康分 0-100（v0.50.79 探測：JSON／格式／工具呼叫，不看速度）；
   * 缺省不獎不罰；低分在能力排序扣分、速度排序拉長等效延遲 */
  healthScore?: number | null;
  /** 已從清單消失降權（v0.50.73 系列備援判定用） */
  demoted?: boolean;
  /** v0.50.83 付費隔離：非免費模型永不自動路由（手動指定才可用） */
  paidIsolated?: boolean;
  /** v0.50.85 備援庫：主力可用時不路由，全部主力不可用才作最後 fallback */
  reserve?: boolean;
  /** 用途標籤（v0.50.64）：沒給時由 provider+model 推導；任務用途不在標籤內就排到備援 */
  purposes?: ModelPurposeTag[];
  /** 這顆模型的 TPM 預算覆寫；沒給時照 PROVIDER_TPM_BUDGETS */
  tpmBudget?: ProviderTpmBudget | null;
  /** 能力分數（越高越好）：coding/planning 用 codingScore+記憶微調，general 用記憶微調 */
  capabilityScore?: number;
  /** 實際編譯成功率排名（越高越好）；只有 CEO coding 任務提供 */
  compileRank?: number;
  /** 無實測延遲時的靜態估計（CEO light 任務用，取代探索先驗） */
  fallbackLatencyMs?: number;
  stats?: {
    /** 已量測樣本數；0 或缺省代表未量測 */
    samples?: number;
    avgLatencyMs?: number | null;
    /** 0-1；缺省視為未知，不獎不罰 */
    successRate?: number | null;
    /** 冷卻到期時間（epoch ms）；未到期者排到最後 */
    cooldownUntil?: number | null;
  };
}

export interface RouteTask {
  kind: RouteTaskKind;
  needsVision?: boolean;
  /** 估計的 prompt token 數（estimatePromptTokens）；有給才做 TPM 預算判斷 */
  estimatedPromptTokens?: number;
  /** 預留的輸出 token 數；缺省用預算設定的 reservedOutputTokens */
  reservedOutputTokens?: number;
}

export interface RankOptions {
  /** 路由偏好（v0.50.71）：給了就以它決定延遲／能力權重，優先於 speedFirst；
   * ordering 明確給 priority/capability 時仍以 ordering 為準（手動順序與寫程式任務不被偏好覆蓋） */
  preference?: RoutingPreference;
  /** 速度優先：照實測延遲排；關閉時照 priority 排（舊行為） */
  speedFirst?: boolean;
  now?: number;
  /** 未量測模型的先驗延遲（ms）；缺省用已量測者的中位數，再缺省 4000 */
  priorLatencyMs?: number;
  /** 排序模式：latency 速度（預設）、capability 能力、priority 手動順序 */
  ordering?: 'latency' | 'capability' | 'priority';
  /** 精確延遲模式（CEO light）：實測需 >=2 樣本，否則用 fallbackLatencyMs，不加探索折扣/成功率懲罰 */
  exactLatency?: boolean;
  /** 各 provider 近一分鐘已用 token（測試注入）；缺省讀全域用量窗 */
  tokenUsageLastMinute?: Record<string, number>;
}

export interface RankedCandidate {
  candidate: RouteCandidate;
  /** 越小越優先（等效延遲，含成功率懲罰與探索折扣） */
  score: number;
  eligible: boolean;
  reasons: string[];
  inCooldown: boolean;
  visionMismatch: boolean;
  /** 用途標籤不含這次任務（專家模型被排到備援） */
  purposeMismatch: boolean;
  /** 超過 provider TPM 軟上限（排到備援，不硬擋） */
  overBudget: boolean;
}


// ---------------------------------------------------------------------------
// 用途標籤（v0.50.64）：每顆模型能做哪一類工作。專家模型（寫程式專用、
// 生圖／語音／embedding 等非文字模型）不進不相符的自動路由；使用者手動
// 指定（manual）或指定偏好（pinned）時覆蓋標籤。
// ---------------------------------------------------------------------------

export type ModelPurposeTag = RouteTaskKind;

const ALL_PURPOSES: ModelPurposeTag[] = ['chat', 'general', 'planning', 'light', 'vision', 'coding', 'roundtable'];

/** 各 provider 預設模型的用途（使用者換了模型名稱時，purposesForModel 會再依名稱修正） */
export const PROVIDER_PURPOSE_TAGS: Record<string, ModelPurposeTag[]> = {
  // Agnes：一般對話/輕量為主，寫程式能力弱（codingScore 42）不進 coding 自動路由
  agnes: ['chat', 'general', 'light', 'vision', 'roundtable'],
  gemini: ALL_PURPOSES,
  // Groq：快，適合短任務；規劃不排它（TPM 8000 也裝不下規劃長 prompt）
  groq: ['chat', 'general', 'light', 'coding', 'roundtable'],
  // NVIDIA Nemotron Lightning：小而快，輕量/一般為主
  nvidia: ['chat', 'general', 'light', 'roundtable'],
  // Cohere Command：一般/規劃強，寫程式弱（codingScore 34）
  cohere: ['chat', 'general', 'planning', 'light', 'roundtable'],
  // Cohere North Mini Code：寫程式專用，鎖死 coding
  cohereCode: ['coding'],
  cloudflare: ['chat', 'general', 'light', 'roundtable'],
  openai: ALL_PURPOSES,
  anthropic: ALL_PURPOSES,
  deepseek: ['chat', 'general', 'planning', 'coding', 'roundtable'],
  xai: ALL_PURPOSES,
  openrouter: ALL_PURPOSES,
  custom: ALL_PURPOSES,
};

/** 非文字模型：生圖／語音／embedding／rerank 等，完全不進文字路由 */
const NON_TEXT_MODEL = /(embedding|embed-|rerank|whisper|tts|text-to-speech|dall-e|imagen|flux|sdxl|stable-diffusion|midjourney|moderation|guard|safety|transcri)/i;
/** 寫程式專用模型（不分 provider，自訂/OpenRouter 填了也一樣鎖） */
const CODING_ONLY_MODEL = /(north-mini-code|codellama|starcoder|deepseek-coder|qwen[\w.-]*coder|coder[\w.-]*instruct|codex)/i;
/** 看圖專用模型 */
const VISION_ONLY_MODEL = /(llava|moondream|vision-only)/i;

/**
 * 推導一顆模型的用途標籤：先看模型名稱的專家型號（最優先），
 * 再看 provider 預設；vision 標籤以實際看圖能力為準（vision 參數）。
 */
export function purposesForModel(
  provider?: string,
  model?: string,
  vision?: boolean,
): ModelPurposeTag[] {
  const m = (model || '').toLowerCase();
  const p = (provider || '').toLowerCase();
  // Cohere 有兩顆不同的模型，用途以 model id 為準、不是 provider-wide 鎖（v0.50.65 核對）：
  // north-mini-code-1.0 是寫程式專家，鎖死 coding（不論掛在哪個 provider 條目下）；
  // command 家族（command-a-plus-05-2026／command-a-03-2025）是一般模型，
  // chat/general/planning/light/roundtable 都能進、不進 coding 自動路由，
  // 就算使用者把 command 填進 cohereCode 條目也照 model id 判定。
  if (/north-mini-code/.test(m)) return ['coding'];
  if (/^command[-_]/.test(m) || m === 'command') {
    const tags: ModelPurposeTag[] = ['chat', 'general', 'planning', 'light', 'roundtable'];
    if (vision === true) tags.push('vision');
    return tags;
  }
  // 沒填模型名稱時才用 provider 條目推斷（cohereCode 條目預設就是 north-mini-code-1.0）
  if (p === 'coherecode' && !m) return ['coding'];
  // 模態偵測（v0.50.73）：生圖/生影片/語音/embedding 不進文字路由
  // （agnes-image-*/agnes-video-* 曾被誤標 chat/general/light/vision/roundtable）
  if (modalityForModel(m) !== 'text') return [];
  if (NON_TEXT_MODEL.test(m)) return [];
  if (CODING_ONLY_MODEL.test(m)) return ['coding'];
  if (VISION_ONLY_MODEL.test(m)) return ['vision', 'chat'];
  let tags = [...(PROVIDER_PURPOSE_TAGS[p] ?? ALL_PURPOSES)];
  // 模型名稱明顯是輕量型號：補 light；明顯是大推理型號：補 planning/coding
  if (/flash-lite|mini|lite|nano|haiku|small|instant|turbo|lightning/.test(m) && !tags.includes('light')) tags.push('light');
  if (/claude|gpt-5|gpt-4\.1|gemini.*pro|deepseek|grok/.test(m)) {
    for (const t of ['planning', 'coding'] as ModelPurposeTag[]) if (!tags.includes(t)) tags.push(t);
  }
  if (vision === false) tags = tags.filter((t) => t !== 'vision');
  if (vision === true && !tags.includes('vision')) tags.push('vision');
  return tags;
}

export function purposeAllowed(tags: ModelPurposeTag[], kind: RouteTaskKind): boolean {
  // vision 任務：能看圖的模型都行（chat/general 標籤＋vision 能力由 needsVision 另外把關）
  if (kind === 'vision') return tags.includes('vision') || tags.includes('chat');
  return tags.includes(kind);
}

// ---------------------------------------------------------------------------
// Provider TPM 預算（v0.50.64）：Groq 免費方案 8000 TPM（輸入＋輸出/分鐘）。
// 軟上限取 75%（6000）：估計 prompt＋預留輸出超過就跳過/排備援，
// 短任務反而優先用它（快又省其他家的額度）。其他 provider 要設預算加一列即可。
// ---------------------------------------------------------------------------

export interface ProviderTpmBudget {
  /** 每分鐘 token 上限（輸入＋輸出） */
  tpm: number;
  /** 軟上限比例（0-1）；缺省 0.75 */
  softRatio?: number;
  /** 預留輸出 token；缺省 1024 */
  reservedOutputTokens?: number;
}

export const PROVIDER_TPM_BUDGETS: Record<string, ProviderTpmBudget> = {
  groq: { tpm: 8000, softRatio: 0.75, reservedOutputTokens: 1024 },
};

export function tpmBudgetFor(provider?: string, baseUrl?: string): ProviderTpmBudget | null {
  const p = (provider || '').toLowerCase();
  if (PROVIDER_TPM_BUDGETS[p]) return PROVIDER_TPM_BUDGETS[p];
  if (/api\.groq\.com/i.test(baseUrl || '')) return PROVIDER_TPM_BUDGETS.groq;
  return null;
}

export function softCapTokens(budget: ProviderTpmBudget): number {
  return Math.floor(budget.tpm * (budget.softRatio ?? 0.75));
}

/**
 * 估計 prompt token 數（字元啟發式，CJK-aware）：中日韓字元約 1 token/字
 * （保守估，寧可高估避開 429），其他字元約 4 字元 1 token；
 * 每則訊息另加 4 token 的角色/格式 overhead。圖片每張約 800 token。
 */
export function estimatePromptTokens(
  input: string | Array<{ content?: unknown }> | null | undefined,
  extraText = '',
  imageCount = 0,
): number {
  let tokens = imageCount * 800;
  const addText = (text: string) => {
    let cjk = 0;
    let other = 0;
    for (const ch of text) {
      const code = ch.codePointAt(0) ?? 0;
      if (
        (code >= 0x4e00 && code <= 0x9fff) || // CJK 統一表意
        (code >= 0x3400 && code <= 0x4dbf) ||
        (code >= 0x3040 && code <= 0x30ff) || // 日文假名
        (code >= 0xac00 && code <= 0xd7af) || // 韓文
        (code >= 0xf900 && code <= 0xfaff)
      ) cjk += 1;
      else other += 1;
    }
    tokens += cjk + Math.ceil(other / 4);
  };
  if (typeof input === 'string') addText(input);
  else if (Array.isArray(input)) {
    for (const m of input) {
      tokens += 4;
      if (typeof m?.content === 'string') addText(m.content);
      else if (Array.isArray(m?.content)) {
        for (const part of m.content as Array<{ type?: string; text?: string }>) {
          if (part?.type === 'text' && typeof part.text === 'string') addText(part.text);
          else if (part?.type === 'image_url') tokens += 800;
        }
      }
    }
  }
  if (extraText) addText(extraText);
  return tokens;
}

/** 近一分鐘 token 用量滑動窗（per provider；純邏輯可注入時間測試） */
export class TokenUsageWindow {
  private events = new Map<string, Array<{ at: number; tokens: number }>>();
  constructor(private windowMs = 60_000) {}
  record(provider: string, tokens: number, now = Date.now()): void {
    if (!provider || !(tokens > 0)) return;
    const list = this.events.get(provider) ?? [];
    list.push({ at: now, tokens: Math.round(tokens) });
    this.events.set(provider, list.filter((e) => now - e.at < this.windowMs));
  }
  usedInWindow(provider: string, now = Date.now()): number {
    const list = (this.events.get(provider) ?? []).filter((e) => now - e.at < this.windowMs);
    this.events.set(provider, list);
    return list.reduce((n, e) => n + e.tokens, 0);
  }
  clear(): void {
    this.events.clear();
  }
}

/** 全域用量窗：llm.ts 送出時登記，router 排序時讀取 */
export const providerTokenUsage = new TokenUsageWindow();

export function recordProviderTokenUsage(provider: string, tokens: number, now = Date.now()): void {
  providerTokenUsage.record((provider || '').toLowerCase(), tokens, now);
}

export interface BudgetDecision {
  hasBudget: boolean;
  /** 估計 prompt＋預留輸出＋近一分鐘用量是否超過軟上限 */
  overSoftCap: boolean;
  /** 短任務（投影用量在軟上限一半內）：優先用這家 */
  preferredForShortTask: boolean;
  projectedTokens: number;
  softCap: number;
  usedLastMinute: number;
  reason: string;
}

export function budgetDecision(
  budget: ProviderTpmBudget | null,
  estimatedPromptTokens: number,
  reservedOutputTokens?: number,
  usedLastMinute = 0,
): BudgetDecision {
  if (!budget) {
    return { hasBudget: false, overSoftCap: false, preferredForShortTask: false, projectedTokens: 0, softCap: 0, usedLastMinute, reason: '' };
  }
  const softCap = softCapTokens(budget);
  const reserved = reservedOutputTokens ?? budget.reservedOutputTokens ?? 1024;
  const projected = Math.max(0, estimatedPromptTokens) + Math.max(0, reserved);
  const over = projected > softCap || usedLastMinute + projected > softCap;
  return {
    hasBudget: true,
    overSoftCap: over,
    preferredForShortTask: !over && projected <= softCap / 2,
    projectedTokens: projected,
    softCap,
    usedLastMinute,
    reason: over
      ? `TPM 預算：估計 ${projected}＋近一分鐘已用 ${usedLastMinute} 超過軟上限 ${softCap}（上限 ${budget.tpm}/分鐘）`
      : projected <= softCap / 2
        ? `TPM 預算內短任務（估計 ${projected}／軟上限 ${softCap}），優先使用`
        : `TPM 預算內（估計 ${projected}／軟上限 ${softCap}）`,
  };
}

/**
 * 解析 429 的 retry-after：支援秒數、HTTP 日期、Groq 錯誤訊息
 * 「Please try again in 7.66s」與「in 1m2.5s」。
 */
export function parseRetryAfterMs(raw: string | null | undefined, now = Date.now()): number | undefined {
  if (!raw) return undefined;
  const text = String(raw).trim();
  const sec = Number(text);
  if (Number.isFinite(sec) && sec > 0) return Math.round(sec * 1000);
  const at = Date.parse(text);
  if (Number.isFinite(at) && at > now) return at - now;
  const m = /try again in\s+(?:(\d+(?:\.\d+)?)m)?\s*(\d+(?:\.\d+)?)s/i.exec(text)
    || /retry[- ]?after[:\s]+(\d+(?:\.\d+)?)s/i.exec(text);
  if (m) {
    const minutes = m.length > 2 && m[1] ? Number(m[1]) : 0;
    const seconds = Number(m[m.length - 1]);
    const total = (minutes * 60 + seconds) * 1000;
    if (Number.isFinite(total) && total > 0) return Math.round(total);
  }
  return undefined;
}

const DEFAULT_PRIOR_MS = 4000;
/** 未量測者給先驗再打折，確保新模型有機會被選中量測，不會永遠排最後 */
const EXPLORE_DISCOUNT = 0.85;
/** 樣本很少時也給小幅探索折扣，量測越充分折扣越少 */
const LOW_SAMPLE_DISCOUNT = 0.95;

function median(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function rankCandidates(
  candidates: RouteCandidate[],
  task: RouteTask,
  opts: RankOptions = {},
): RankedCandidate[] {
  const now = opts.now ?? Date.now();
  const measured = candidates
    .map((c) => c.stats?.avgLatencyMs)
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0);
  const prior = opts.priorLatencyMs ?? median(measured) ?? DEFAULT_PRIOR_MS;

  // 同系列只用最新版（v0.50.73）：舊版排備援，最新版冷卻/失敗時才啟用；
  // 手動指定/釘選的舊版照用。
  const seriesGroups = new Map<string, RouteCandidate[]>();
  for (const c of candidates) {
    if (!c.model) continue;
    const key = seriesKey(c.provider, c.model);
    const list = seriesGroups.get(key) || [];
    list.push(c);
    seriesGroups.set(key, list);
  }
  const newerUsable = (candidate: RouteCandidate): RouteCandidate | null => {
    if (!candidate.model) return null;
    const list = seriesGroups.get(seriesKey(candidate.provider, candidate.model)) || [];
    const newer = list.filter((c) => c !== candidate && compareVersions(c.model, candidate.model) > 0);
    for (const c of newer.sort((a, b) => compareVersions(b.model, a.model))) {
      const st = c.stats ?? {};
      if ((st.cooldownUntil ?? 0) > now) continue;
      if (c.demoted) continue;
      if (c.paidIsolated) continue; // 付費隔離的新版不能擋住免費舊版
      const sr = st.successRate;
      const samples = st.samples ?? 0;
      if (typeof sr === 'number' && samples >= 3 && sr < 0.3) continue; // 最新版實測失敗
      if (c.quarantine && typeof sr === 'number' && samples >= 3 && sr < 0.6) continue; // 隔離試用失敗
      const tags = c.purposes ?? purposesForModel(c.provider, c.model, c.vision);
      if (!purposeAllowed(tags, task.kind) && !c.manual && !c.pinned) continue;
      if (task.needsVision && !c.vision) continue;
      return c;
    }
    return null;
  };

  // 菁英名單（v0.50.85）：有主力可用時備援庫一律不排；主力全冷卻/用途不符時備援才啟用
  const hasActiveUsable = candidates.some((c) => {
    if (c.reserve || c.paidIsolated) return false;
    if (task.needsVision && !c.vision) return false;
    const tags = c.purposes ?? purposesForModel(c.provider, c.model, c.vision);
    if (!purposeAllowed(tags, task.kind) && !c.manual && !c.pinned) return false;
    if ((c.stats?.cooldownUntil ?? 0) > now) return false;
    return true;
  });
  const ranked = candidates.map((candidate, index) => {
    const reasons: string[] = [];
    const stats = candidate.stats ?? {};
    const samples = stats.samples ?? 0;
    const avg = stats.avgLatencyMs;
    const unmeasured = !(typeof avg === 'number' && Number.isFinite(avg) && avg > 0);

    let eligible = true;
    if (candidate.paidIsolated) {
      // v0.50.88：付費隔離永遠不自動使用，手動/釘選也不例外（不試用）
      eligible = false;
      reasons.push('付費隔離（非免費模型，不自動路由）');
    }
    if (candidate.reserve && !candidate.manual && !candidate.pinned) {
      if (hasActiveUsable) {
        eligible = false;
        reasons.push('備援庫（主力可用時不路由）');
      } else {
        reasons.push('備援庫啟用（主力全不可用，最後 fallback）');
      }
    }
    if (task.needsVision && !candidate.vision) {
      eligible = false;
      reasons.push('不支援看圖');
    }
    // 用途標籤（v0.50.64）：專家模型不進不相符的自動路由，排到備援；
    // 使用者手動指定（manual）或指定偏好（pinned）覆蓋標籤。
    const tags = candidate.purposes ?? purposesForModel(candidate.provider, candidate.model, candidate.vision);
    const purposeMismatch = !purposeAllowed(tags, task.kind);
    if (purposeMismatch && !candidate.manual && !candidate.pinned) {
      eligible = false;
      reasons.push(tags.length ? `用途不符（標籤：${tags.join('/')}，任務：${task.kind}）` : '非文字模型，不進文字路由');
    } else if (purposeMismatch) {
      reasons.push('用途標籤不符，但使用者指定，照用');
    }
    // TPM 預算（v0.50.64）：超過軟上限排備援；短任務優先（下方折扣）。
    const budget = candidate.tpmBudget !== undefined ? candidate.tpmBudget : tpmBudgetFor(candidate.provider);
    const usedLastMinute = budget
      ? (opts.tokenUsageLastMinute?.[(candidate.provider || '').toLowerCase()] ??
        providerTokenUsage.usedInWindow((candidate.provider || '').toLowerCase(), now))
      : 0;
    const decision = budget && typeof task.estimatedPromptTokens === 'number'
      ? budgetDecision(budget, task.estimatedPromptTokens, task.reservedOutputTokens, usedLastMinute)
      : null;
    const overBudget = !!decision?.overSoftCap;
    if (decision) reasons.push(decision.reason);
    if (overBudget && !candidate.manual && !candidate.pinned) eligible = false;
    const newer = newerUsable(candidate);
    if (newer && !candidate.manual && !candidate.pinned) {
      eligible = false;
      reasons.push('同系列舊版備援（最新版 ' + (newer.model || '') + ' 可用時不排）');
    } else if (newer) {
      reasons.push('同系列舊版，但使用者指定，照用');
    }
    const cooldownUntil = stats.cooldownUntil ?? 0;
    const inCooldown = cooldownUntil > now;
    if (inCooldown) {
      eligible = false;
      reasons.push(`冷卻中（剩 ${Math.ceil((cooldownUntil - now) / 1000)} 秒）`);
    }

    let score: number;
    const pref = opts.ordering ? undefined : opts.preference;
    const ordering =
      opts.ordering ??
      (pref === 'quality' ? 'capability' : opts.speedFirst === false && !pref ? 'priority' : 'latency');
    const capability =
      candidate.capabilityScore ?? capabilityPriorForModel(candidate.provider, candidate.model);
    if (ordering === 'capability') {
      // quality：能力主導，實測延遲只作小幅 tie-break（每 10 秒約 1 分）
      const latencyTie = pref === 'quality' && !unmeasured ? Math.min(3, (avg as number) / 10000) : 0;
      score = -capability + latencyTie;
      reasons.push(`能力分數 ${capability}`);
    } else if (opts.exactLatency) {
      score = samples >= 2 && !unmeasured ? (avg as number) : (candidate.fallbackLatencyMs ?? prior);
      reasons.push(samples >= 2 && !unmeasured ? `實測平均 ${Math.round(avg as number)}ms` : '靜態速度估計');
    } else if (ordering === 'priority') {
      // 舊行為：照使用者優先順序，延遲不參與
      score = (candidate.priority ?? index) * 1000;
      reasons.push('照手動優先順序');
    } else if (unmeasured) {
      score = prior * EXPLORE_DISCOUNT;
      reasons.push(`未量測，先驗 ${Math.round(prior)}ms 探索`);
    } else {
      score = avg as number;
      reasons.push(`實測平均 ${Math.round(avg as number)}ms（${samples} 次）`);
      if (samples > 0 && samples < 3) {
        score *= LOW_SAMPLE_DISCOUNT;
        reasons.push('樣本少，探索折扣');
      }
    }

    const sr = stats.successRate;
    if (!opts.exactLatency && ordering === 'latency' && typeof sr === 'number' && Number.isFinite(sr)) {
      const clamped = Math.min(1, Math.max(0, sr));
      if (clamped < 1) {
        score *= 1 + (1 - clamped) * 2;
        reasons.push(`成功率 ${Math.round(clamped * 100)}%，懲罰後 ${Math.round(score)}`);
      }
    }

    if (pref === 'balanced' && ordering === 'latency') {
      // 均衡：等效延遲依能力打折（能力 100 最多折 40%），快而強者優先
      const factor = 1 - Math.min(100, Math.max(0, capability)) / 250;
      score *= factor;
      reasons.push(`均衡權重（能力 ${capability}，等效 ${Math.round(score)}）`);
    }
    if (ordering === 'latency' && task.kind === 'coding' && typeof candidate.codingScore === 'number') {
      // 寫程式任務：能力越強等效延遲越低（最多折扣 50%）
      const factor = 1 - Math.min(100, Math.max(0, candidate.codingScore)) / 200;
      score *= factor;
      reasons.push(`寫程式適合度 ${candidate.codingScore}`);
    }

    // 能力健康（v0.50.79）：探測分數調整路由權重（不看速度本身）
    const healthDelta = healthCapabilityDelta(candidate.healthScore);
    if (healthDelta !== 0 && ordering !== 'priority' && !opts.exactLatency) {
      if (ordering === 'capability') {
        score -= healthDelta;
      } else {
        score *= healthLatencyFactor(candidate.healthScore);
      }
      reasons.push(`能力健康分 ${candidate.healthScore}（權重調整 ${healthDelta > 0 ? '+' : ''}${healthDelta}）`);
    }
    if (candidate.quarantine && !candidate.manual && !candidate.pinned) {
      // 隔離期新模型／健康降權：各排序模式都大幅降權，先在備援位置小量試用
      score = ordering === 'capability' ? score + 40 : score * 3 + 500000;
      reasons.push('隔離試用／健康降權（低權重）');
    }
    if (decision?.preferredForShortTask && ordering !== 'priority' && !purposeMismatch) {
      // 短任務優先用有 TPM 預算的快模型（Groq）：等效延遲打折／能力分加分
      score = ordering === 'capability' ? score - 15 : score * 0.7;
      reasons.push('短任務優先（TPM 預算內）');
    }

    return { candidate, score, eligible, reasons, index, inCooldown, cooldownUntil, visionMismatch: !!(task.needsVision && !candidate.vision), purposeMismatch, overBudget, ordering };
  });

  ranked.sort((a, b) => {
    if (a.eligible !== b.eligible) return a.eligible ? -1 : 1;
    if (!a.eligible && a.inCooldown && b.inCooldown) {
      // 全部冷卻時，先解凍的排前面，呼叫端可決定要不要等
      if (a.cooldownUntil !== b.cooldownUntil) return a.cooldownUntil - b.cooldownUntil;
    }
    if (a.ordering === 'capability') {
      const ca = a.candidate.compileRank;
      const cb = b.candidate.compileRank;
      if (typeof ca === 'number' && typeof cb === 'number' && Math.abs(cb - ca) > 0.0001) return cb - ca;
      const pinA = a.candidate.pinned ? 0 : 1;
      const pinB = b.candidate.pinned ? 0 : 1;
      if (pinA !== pinB) return pinA - pinB;
    }
    if (a.score !== b.score) return a.score - b.score;
    if (a.ordering === 'priority') {
      const capA = a.candidate.capabilityScore ?? 0;
      const capB = b.candidate.capabilityScore ?? 0;
      if (capB !== capA) return capB - capA;
    }
    const pa = a.candidate.priority ?? a.index;
    const pb = b.candidate.priority ?? b.index;
    if (pa !== pb) return pa - pb;
    return a.index - b.index;
  });

  return ranked.map(({ candidate, score, eligible, reasons, inCooldown, visionMismatch, purposeMismatch, overBudget }) => ({
    candidate,
    score,
    eligible,
    reasons,
    inCooldown,
    visionMismatch,
    purposeMismatch,
    overBudget,
  }));
}

/** 取第一位可用候選；全部不可用回 null */
export function pickCandidate(
  candidates: RouteCandidate[],
  task: RouteTask,
  opts: RankOptions = {},
): RankedCandidate | null {
  return rankCandidates(candidates, task, opts).find((r) => r.eligible) ?? null;
}

/**
 * 多樣性重排（圓桌用）：在 router 排名基礎上貪婪挑選，
 * 已挑過的供應商每多一顆就加重罰分，讓前段盡量來自不同供應商，
 * 避免同一家模型包辦整場討論、觀點同質化。冷卻中者仍排最後當備援，
 * 不剔除（原生端失敗會自動跳過換人）。純函式，方便測試。
 */
export function diversifyRanked(ranked: RankedCandidate[]): RankedCandidate[] {
  const pool = [...ranked];
  const out: RankedCandidate[] = [];
  const providerCount = new Map<string, number>();
  while (pool.length) {
    let bestIdx = 0;
    let bestScore = Infinity;
    for (let i = 0; i < pool.length; i++) {
      const r = pool[i];
      const provider = r.candidate.provider || r.candidate.id;
      const dup = providerCount.get(provider) ?? 0;
      // 同供應商第 2 顆起等效延遲加倍遞增；冷卻中者整體後移但保留相對順序
      const adjusted = r.score * (1 + dup) + (!r.eligible ? 1e12 : 0) + (r.inCooldown ? 1e11 : 0);
      if (adjusted < bestScore) {
        bestScore = adjusted;
        bestIdx = i;
      }
    }
    const [picked] = pool.splice(bestIdx, 1);
    out.push(picked);
    const provider = picked.candidate.provider || picked.candidate.id;
    providerCount.set(provider, (providerCount.get(provider) ?? 0) + 1);
  }
  return out;
}

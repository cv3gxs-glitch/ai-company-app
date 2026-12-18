// 免費 AI API 供應商偵察員純邏輯（v0.50.67）：候選正規化/去重/評分、
// 輕量模型萃取解析、註冊狀態機、API key 與驗證信萃取。
// 不 import 有副作用的模組，Node runtime test 可直接載入。
// 界線：使用者自己的信箱、每家一個帳號、不繞 captcha、不綁信用卡。

export type CandidateStatus =
  | 'new'
  | 'approved'
  | 'dismissed'
  | 'registering'
  | 'registered'
  | 'failed';

export interface ProviderCandidate {
  id: string;
  name: string;
  /** 正規化主機名（去重鍵） */
  host: string;
  signupUrl: string;
  /** OpenAI 相容端點（可能空，註冊後再猜/問） */
  endpoint: string;
  freeQuota: string;
  creditCardRequired: boolean | null;
  openAiCompatible: boolean | null;
  notableModels: string[];
  score: number;
  status: CandidateStatus;
  source: string;
  discoveredAt: number;
  updatedAt: number;
  /** 失敗/略過原因（不含祕密） */
  note?: string;
  /** 註冊成功後對應的金鑰條目 id */
  keyEntryId?: string;
}

export interface CandidateInput {
  name?: unknown;
  signupUrl?: unknown;
  signup_url?: unknown;
  url?: unknown;
  endpoint?: unknown;
  baseUrl?: unknown;
  freeQuota?: unknown;
  free_quota?: unknown;
  creditCardRequired?: unknown;
  credit_card_required?: unknown;
  openAiCompatible?: unknown;
  openai_compatible?: unknown;
  notableModels?: unknown;
  models?: unknown;
}

function str(v: unknown, max = 300): string {
  return typeof v === 'string' ? v.trim().slice(0, max) : '';
}

function boolOrNull(v: unknown): boolean | null {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    if (['true', 'yes', '是', '需要'].includes(s)) return true;
    if (['false', 'no', '否', '不需要', '免綁卡', 'no credit card'].includes(s)) return false;
  }
  return null;
}

export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

/** 供應商身分鍵：主機名優先，名字正規化備援（去重用） */
export function candidateKey(name: string, signupUrl: string): string {
  const host = hostOf(signupUrl);
  if (host) return 'host:' + host;
  const n = (name || '').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]/g, '');
  return n ? 'name:' + n : '';
}

function hashId(text: string): string {
  let h = 0;
  for (let i = 0; i < text.length; i++) h = ((h << 5) - h + text.charCodeAt(i)) | 0;
  return Math.abs(h).toString(36);
}

/** 評分：免綁卡、OpenAI 相容、額度大、模型強者優先；要綁卡直接壓到最低 */
export function scoreCandidate(c: {
  freeQuota: string;
  creditCardRequired: boolean | null;
  openAiCompatible: boolean | null;
  notableModels: string[];
  endpoint: string;
}): number {
  if (c.creditCardRequired === true) return -100;
  let score = 10;
  if (c.creditCardRequired === false) score += 30;
  if (c.openAiCompatible === true) score += 25;
  if (c.endpoint) score += 10;
  const q = c.freeQuota.toLowerCase();
  if (/unlimited|無限|免費|free/.test(q)) score += 8;
  const num = q.match(/([\d,.]+)\s*(m|million|百萬|k|thousand)?\s*(tokens?|requests?|次|額度|credits?|\$)/);
  if (num) {
    let n = parseFloat(num[1].replace(/,/g, ''));
    if (num[2] === 'm' || num[2] === 'million' || num[2] === '百萬') n *= 1_000_000;
    if (num[2] === 'k' || num[2] === 'thousand') n *= 1_000;
    if (n >= 1_000_000) score += 20;
    else if (n >= 100_000) score += 14;
    else if (n >= 10_000) score += 9;
    else if (n >= 1_000) score += 5;
    else if (n > 0) score += 2;
  }
  if (/per day|\/day|每日|每天|daily/.test(q)) score += 8;
  else if (/per month|\/month|每月|monthly/.test(q)) score += 4;
  else if (/trial|試用|one-time|一次性/.test(q)) score -= 6;
  score += Math.min(10, c.notableModels.length * 2);
  const models = c.notableModels.join(' ').toLowerCase();
  if (/gpt|claude|gemini|deepseek|qwen|llama|mistral|glm|kimi/.test(models)) score += 6;
  return score;
}

/** 把輕量模型/來源給的原始候選正規化；不合格（沒名字或沒 http 網址）回 null */
export function normalizeCandidate(
  input: CandidateInput,
  source: string,
  now: number,
): ProviderCandidate | null {
  const name = str(input.name, 80);
  const signupUrl = str(input.signupUrl ?? input.signup_url ?? input.url, 500);
  if (!name || !/^https?:\/\//i.test(signupUrl)) return null;
  const endpointRaw = str(input.endpoint ?? input.baseUrl, 500);
  const endpoint = /^https?:\/\//i.test(endpointRaw) ? endpointRaw.replace(/\/+$/, '') : '';
  const modelsRaw = input.notableModels ?? input.models;
  const notableModels = Array.isArray(modelsRaw)
    ? modelsRaw.map((m) => str(m, 80)).filter(Boolean).slice(0, 6)
    : str(modelsRaw, 300)
      ? str(modelsRaw, 300).split(/[,、/]/).map((s) => s.trim()).filter(Boolean).slice(0, 6)
      : [];
  const base = {
    freeQuota: str(input.freeQuota ?? input.free_quota, 200),
    creditCardRequired: boolOrNull(input.creditCardRequired ?? input.credit_card_required),
    openAiCompatible: boolOrNull(input.openAiCompatible ?? input.openai_compatible),
    notableModels,
    endpoint,
  };
  const key = candidateKey(name, signupUrl);
  return {
    id: 'scout_' + hashId(key || name + signupUrl),
    name,
    host: hostOf(signupUrl),
    signupUrl,
    ...base,
    score: scoreCandidate(base),
    status: 'new',
    source: source.slice(0, 120),
    discoveredAt: now,
    updatedAt: now,
  };
}

/**
 * 合併新候選進註冊表（純函式）：已知的（任何狀態，含略過/已註冊）
 * 不重複加入，只更新 updatedAt 與較完整的欄位；回傳新增清單。
 */
export function mergeCandidates(
  existing: ProviderCandidate[],
  incoming: ProviderCandidate[],
  knownKeys: Set<string>,
  now: number,
): { registry: ProviderCandidate[]; added: ProviderCandidate[] } {
  const byKey = new Map<string, ProviderCandidate>();
  for (const c of existing) byKey.set(candidateKey(c.name, c.signupUrl), c);
  const added: ProviderCandidate[] = [];
  const registry = [...existing];
  for (const cand of incoming) {
    const key = candidateKey(cand.name, cand.signupUrl);
    if (!key || knownKeys.has(key)) continue;
    const prev = byKey.get(key);
    if (prev) {
      // 已見過（含 dismissed/registered）：不重新浮現，只補欄位
      const idx = registry.findIndex((c) => c.id === prev.id);
      if (idx >= 0) {
        registry[idx] = {
          ...prev,
          endpoint: prev.endpoint || cand.endpoint,
          freeQuota: prev.freeQuota || cand.freeQuota,
          creditCardRequired: prev.creditCardRequired ?? cand.creditCardRequired,
          openAiCompatible: prev.openAiCompatible ?? cand.openAiCompatible,
          notableModels: prev.notableModels.length ? prev.notableModels : cand.notableModels,
          updatedAt: now,
        };
        byKey.set(key, registry[idx]);
      }
      continue;
    }
    byKey.set(key, cand);
    registry.push(cand);
    added.push(cand);
  }
  registry.sort((a, b) => b.score - a.score || b.discoveredAt - a.discoveredAt);
  return { registry: registry.slice(0, 200), added };
}

/** 已知供應商身分鍵集合：既有金鑰條目的主機/標籤＋內建 preset 名稱 */
export function knownProviderKeys(
  entries: Array<{ label: string; baseUrl: string }>,
  presetNames: string[],
): Set<string> {
  const out = new Set<string>();
  for (const e of entries) {
    const k = candidateKey(e.label, e.baseUrl);
    if (k) out.add(k);
    const nk = candidateKey(e.label, '');
    if (nk) out.add(nk);
  }
  for (const n of presetNames) {
    const k = candidateKey(n, '');
    if (k) out.add(k);
  }
  // 內建供應商的註冊主機（清單裡出現時直接視為已知，不重複推薦）
  for (const h of [
    'openrouter.ai', 'aistudio.google.com', 'console.groq.com', 'build.nvidia.com',
    'dashboard.cohere.com', 'dash.cloudflare.com', 'platform.openai.com',
    'console.anthropic.com', 'platform.deepseek.com', 'console.x.ai',
    'apihub.agnes-ai.com', 'ai.google.dev', 'makersuite.google.com',
  ]) out.add('host:' + h);
  return out;
}

// ---------------------------------------------------------------------------
// 輕量模型萃取解析
// ---------------------------------------------------------------------------

/** 解析輕量模型回的 JSON 陣列（容忍 code fence 與前後雜訊） */
export function parseScoutExtraction(text: string): CandidateInput[] {
  if (!text) return [];
  const cleaned = text.replace(/```(?:json)?/gi, '').trim();
  const start = cleaned.indexOf('[');
  const end = cleaned.lastIndexOf(']');
  if (start < 0 || end <= start) return [];
  try {
    const parsed = JSON.parse(cleaned.slice(start, end + 1)) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (x): x is CandidateInput => !!x && typeof x === 'object',
    ).slice(0, 30);
  } catch {
    return [];
  }
}

/**
 * 來源清單（markdown）的啟發式解析備援：抓「### [名稱](網址)」與
 * 「- [名稱](網址)」段落，輕量模型不可用時也能產出候選。
 */
export function parseMarkdownProviders(md: string, max = 40): CandidateInput[] {
  const out: CandidateInput[] = [];
  const seen = new Set<string>();
  const re = /\[([^\]]{2,60})\]\((https?:\/\/[^)\s]+)\)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(md)) && out.length < max) {
    const name = m[1].replace(/[*_`]/g, '').trim();
    const url = m[2].trim();
    if (/github\.com|img\.shields|badge|license|contributing/i.test(url)) continue;
    if (/^(here|link|docs?|documentation|website|homepage|api|pricing)$/i.test(name)) continue;
    const key = candidateKey(name, url);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    // 段落後 400 字找額度/綁卡線索
    const ctx = md.slice(m.index, m.index + 500);
    const quota = ctx.match(/([^\n]{0,80}(?:requests?\/|tokens?\/|per day|per month|free tier|免費)[^\n]{0,60})/i);
    out.push({
      name,
      signupUrl: url,
      freeQuota: quota ? quota[1].replace(/[*_`#>|]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160) : '',
      creditCardRequired: /no credit card|免綁卡|不需要信用卡/i.test(ctx) ? false : null,
      openAiCompatible: /openai[- ]compatible|openai 相容/i.test(ctx) ? true : null,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// 註冊狀態機
// ---------------------------------------------------------------------------

const TRANSITIONS: Record<CandidateStatus, CandidateStatus[]> = {
  new: ['approved', 'dismissed'],
  approved: ['registering', 'dismissed', 'new'],
  dismissed: ['new'],
  registering: ['registered', 'failed'],
  registered: [],
  failed: ['approved', 'dismissed', 'registering'],
};

export function canTransition(from: CandidateStatus, to: CandidateStatus): boolean {
  return TRANSITIONS[from]?.includes(to) ?? false;
}

export function transitionCandidate(
  c: ProviderCandidate,
  to: CandidateStatus,
  now: number,
  note?: string,
): ProviderCandidate {
  if (c.status === to) return c;
  if (!canTransition(c.status, to)) {
    throw new Error(`候選狀態不能從 ${c.status} 轉到 ${to}`);
  }
  return { ...c, status: to, updatedAt: now, note: note !== undefined ? note.slice(0, 300) : c.note };
}

/** 能不能開始註冊：已註冊/註冊中/要綁卡一律擋（防重複帳號與綁卡） */
export function registerBlockReason(c: ProviderCandidate): string | null {
  if (c.status === 'registered') return '這家已經註冊過了，不重複申請帳號。';
  if (c.status === 'registering') return '這家正在註冊中，等它完成。';
  if (c.creditCardRequired === true) return '這家需要綁信用卡，依規則跳過不申請。';
  if (!/^https?:\/\//i.test(c.signupUrl)) return '候選沒有有效的註冊網址。';
  return null;
}

// ---------------------------------------------------------------------------
// API key / 驗證信萃取
// ---------------------------------------------------------------------------

const KEY_PATTERNS: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{20,}\b/,
  /\bsk-ant-[A-Za-z0-9_-]{20,}\b/,
  /\bgsk_[A-Za-z0-9]{20,}\b/,
  /\bnvapi-[A-Za-z0-9_-]{20,}\b/,
  /\bAIza[A-Za-z0-9_-]{30,}\b/,
  /\bhf_[A-Za-z0-9]{20,}\b/,
  /\bxai-[A-Za-z0-9]{20,}\b/,
  /\b(?:api[_-]?key|access[_-]?token)\b\s*[:=]\s*["']?([A-Za-z0-9][A-Za-z0-9._-]{15,})["']?/i,
];

/** 從頁面文字萃取 API key（只回 key 本身，呼叫端絕不記錄原文） */
export function extractApiKey(text: string): string | null {
  if (!text) return null;
  for (const re of KEY_PATTERNS) {
    const m = text.match(re);
    if (m) return (m[1] || m[0]).trim();
  }
  // 通用長 token：出現在 key/token 字樣附近的 24+ 字元不含空白字串
  const near = text.match(
    /(?:api\s*key|secret|token|金鑰)[^\n]{0,80}?([A-Za-z0-9][A-Za-z0-9._-]{23,})/i,
  );
  if (near && !/^(https?|www\.)/i.test(near[1])) return near[1].trim();
  return null;
}

/** 遮蔽文字裡疑似 key 的字串（診斷/回報用） */
export function maskSecrets(text: string): string {
  let out = text || '';
  for (const re of KEY_PATTERNS) out = out.replace(new RegExp(re.source, 'gi'), '******');
  return out;
}

export interface VerificationInfo {
  link?: string;
  code?: string;
}

/** 從驗證信內文萃取驗證連結或 4–8 位數字碼 */
export function extractVerification(body: string): VerificationInfo {
  const out: VerificationInfo = {};
  if (!body) return out;
  const links = body.match(/https?:\/\/[^\s"'<>\])]+/g) || [];
  const verifyLink = links.find((u) =>
    /verify|confirm|activate|auth|token|magic|signup|register/i.test(u),
  );
  if (verifyLink) out.link = verifyLink.replace(/[.,;]+$/, '');
  const codeMatch =
    body.match(/(?:code|驗證碼|verification|otp)[^\d]{0,30}(\d{4,8})\b/i) ||
    body.match(/\b(\d{6})\b/);
  if (codeMatch) out.code = codeMatch[1];
  return out;
}

/** 產生強密碼（rng 可注入測試；預設 crypto） */
export function generatePassword(rng?: () => number): string {
  const rand = rng ?? (() => {
    const buf = new Uint32Array(1);
    globalThis.crypto.getRandomValues(buf);
    return buf[0] / 4294967296;
  });
  const sets = [
    'ABCDEFGHJKLMNPQRSTUVWXYZ',
    'abcdefghijkmnpqrstuvwxyz',
    '23456789',
    '!@#$%^&*_-',
  ];
  const all = sets.join('');
  const chars: string[] = sets.map((s) => s[Math.floor(rand() * s.length)]);
  while (chars.length < 20) chars.push(all[Math.floor(rand() * all.length)]);
  // 洗牌
  for (let i = chars.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join('');
}

/** 註冊後猜 API keys 頁面網址（依序嘗試） */
export function guessKeyPageUrls(c: ProviderCandidate): string[] {
  const urls: string[] = [];
  try {
    const origin = new URL(c.signupUrl).origin;
    for (const p of [
      '/api-keys', '/keys', '/settings/api-keys', '/dashboard/api-keys',
      '/console/api-keys', '/account/api-keys', '/settings/keys', '/tokens',
    ]) urls.push(origin + p);
  } catch {
    /* 網址壞掉就沒得猜 */
  }
  return urls;
}

/** 端點猜測：候選沒給 endpoint 時用常見 OpenAI 相容路徑 */
export function guessEndpoint(c: ProviderCandidate): string {
  if (c.endpoint) return c.endpoint;
  try {
    const u = new URL(c.signupUrl);
    const host = u.hostname.replace(/^(www|console|dashboard|app|platform)\./, '');
    return 'https://api.' + host + '/v1';
  } catch {
    return '';
  }
}

export function formatCandidateLine(c: ProviderCandidate): string {
  const bits = [
    c.name,
    c.freeQuota ? '免費額度：' + c.freeQuota : '',
    c.creditCardRequired === false ? '免綁卡' : c.creditCardRequired === true ? '需綁卡（跳過）' : '綁卡未知',
    c.openAiCompatible === true ? 'OpenAI 相容' : '',
    c.notableModels.length ? '模型：' + c.notableModels.slice(0, 3).join('、') : '',
    '分數 ' + c.score,
  ].filter(Boolean);
  return '- ' + bits.join('｜') + '\n  ' + c.signupUrl;
}

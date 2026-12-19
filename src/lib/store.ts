import { Preferences } from '@capacitor/preferences';
import { DEFAULT_WEB_SETTINGS, type WebToolSettings } from './web';
import { purposesForModel, visionForModel, PROVIDER_PURPOSE_TAGS, type ModelPurposeTag, type RoutingPreference } from './modelRouter';
import { makeId } from './util';
import { dedupeKeyEntries, mergeKeysForSave } from './keyDedupeCore';
import { backupCorruptValue } from './storageCore';
import { clearTombstone, diffFieldTombstones, recordTombstones } from './tombstoneCore';

export { mergeKeysForSave };

export type { RoutingPreference };

export type { ModelPurposeTag };

export type ProviderId =
  | 'agnes'
  | 'gemini'
  | 'groq'
  | 'nvidia'
  | 'cohere'
  | 'cohereCode'
  | 'cloudflare'
  | 'openai'
  | 'anthropic'
  | 'deepseek'
  | 'xai'
  | 'openrouter'
  | 'custom';

export interface KeyEntry {
  id: string;
  label: string;
  provider: ProviderId;
  model: string;
  baseUrl: string;
  /** Cloudflare Workers AI 的 Account ID（端點位址會由它組出來） */
  accountId?: string;
  apiKey: string;
  createdAt: number;
  /** 最後編輯時間（v0.50.89 同步合併判定；舊條目沒有就用 createdAt） */
  updatedAt?: number;
  /** 這個模型能不能看圖；沒填就照 provider 預設 */
  vision?: boolean;
  /** 這組金鑰能不能生圖；沒填就照 provider 預設 */
  image?: boolean;
  /** v0.50.66 模型自動迭代：CEO 從 provider 模型清單自動加入的條目（共用同組金鑰） */
  autoManaged?: boolean;
  /** 使用者在進階區手動填的模型：自動同步永不移除/降權 */
  manualModel?: boolean;
  /** 新模型隔離期：路由低權重，成功累積後晉升（modelSync 判定） */
  quarantine?: boolean;
  discoveredAt?: number;
  lastSeenAt?: number;
  /** 連續幾次同步在 provider 清單找不到（autoManaged 才計，>=3 移除） */
  missCount?: number;
  /** 已從清單消失、降權待移除 */
  demoted?: boolean;
  /** v0.50.83 付費隔離：非免費模型直接隔離，不試用、不探測、不路由 */
  paidIsolated?: boolean;
  paidReason?: string;
  /** 手動/釘選但疑似付費：保留可用，只在設定頁警告 */
  paidWarning?: boolean;
  /** v0.50.85 菁英名單：active 主力（每家≤6）／reserve 備援庫（不路由，主力全掛才 fallback） */
  roster?: 'active' | 'reserve';
  rosterReason?: string;
  /** 最後一次隔離探測時間（備援/隔離探測輪替與低頻節流用） */
  lastProbeAt?: number;
}

/** 預設哪些服務的金鑰能生圖（只有使用者按過開關才會蓋掉） */
export const DEFAULT_IMAGE: Record<ProviderId, boolean> = {
  agnes: true,
  gemini: true,
  groq: false,
  nvidia: false,
  cohere: false,
  cohereCode: false,
  cloudflare: false,
  openai: true,
  anthropic: false,
  deepseek: false,
  xai: true,
  openrouter: false,
  custom: false,
};

/** 預設哪些服務的模型能看圖（只有使用者按過開關才會蓋掉） */
export const DEFAULT_VISION: Record<ProviderId, boolean> = {
  agnes: true,
  gemini: true,
  groq: false,
  nvidia: false,
  cohere: false,
  cohereCode: false,
  cloudflare: false,
  openai: true,
  anthropic: true,
  deepseek: false,
  xai: true,
  openrouter: false,
  custom: false,
};

export const PROVIDER_PRESETS: Record<Exclude<ProviderId, 'custom'>, { name: string; baseUrl: string; model: string; purposes: ModelPurposeTag[] }> = {
  // Agnes 的 API 在 apihub.agnes-ai.com；舊版寫的 api.agnes.ai 打不通（2026-12-12 修）
  agnes: { name: 'Agnes', baseUrl: 'https://apihub.agnes-ai.com/v1', model: 'agnes-3.0-flash', purposes: PROVIDER_PURPOSE_TAGS.agnes },
  gemini: {
    name: 'Gemini',
    // latest 別名跟著 Google 目前的 flash-lite 走，不會因為版次改名失效
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    model: 'gemini-flash-lite-latest',
    purposes: PROVIDER_PURPOSE_TAGS.gemini,
  },
  groq: { name: 'Groq', baseUrl: 'https://api.groq.com/openai/v1', model: 'openai/gpt-oss-120b', purposes: PROVIDER_PURPOSE_TAGS.groq },
  nvidia: {
    name: 'NVIDIA',
    baseUrl: 'https://integrate.api.nvidia.com/v1',
    model: 'nvidia/nemotron-3.5-lightning-30b-a3b',
    purposes: PROVIDER_PURPOSE_TAGS.nvidia,
  },
  cohere: { name: 'Cohere', baseUrl: 'https://api.cohere.ai/compatibility/v1', model: 'command-a-plus-05-2026', purposes: PROVIDER_PURPOSE_TAGS.cohere },
  // 同一個 Cohere 端點與金鑰，模型換成專門寫程式的 North Mini Code（設定頁新增時會自動沿用 Cohere 金鑰）
  cohereCode: { name: 'Cohere 寫程式', baseUrl: 'https://api.cohere.ai/compatibility/v1', model: 'north-mini-code-1.0', purposes: PROVIDER_PURPOSE_TAGS.cohereCode },
  cloudflare: {
    name: 'Cloudflare',
    // Account ID 會由 cloudflareBaseUrl() 組出完整端點位址
    baseUrl: '',
    model: '@cf/openai/gpt-oss-20b',
    purposes: PROVIDER_PURPOSE_TAGS.cloudflare,
  },
  openai: { name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-5.1-mini', purposes: PROVIDER_PURPOSE_TAGS.openai },
  anthropic: { name: 'Claude', baseUrl: 'https://api.anthropic.com/v1', model: 'claude-sonnet-5-5', purposes: PROVIDER_PURPOSE_TAGS.anthropic },
  deepseek: { name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', purposes: PROVIDER_PURPOSE_TAGS.deepseek },
  xai: { name: 'Grok', baseUrl: 'https://api.x.ai/v1', model: 'grok-4', purposes: PROVIDER_PURPOSE_TAGS.xai },
  openrouter: { name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', model: 'anthropic/claude-sonnet-5-5', purposes: PROVIDER_PURPOSE_TAGS.openrouter },
};

export function cloudflareBaseUrl(accountId: string): string {
  const id = (accountId || '').trim();
  return id ? 'https://api.cloudflare.com/client/v4/accounts/' + id + '/ai/v1' : '';
}

const KEYS_STORAGE = 'ai_company_keys_v1';
const SETTINGS_STORAGE = 'ai_company_settings_v1';
const FINMIND_STORAGE = 'ai_company_finmind_v1';

/** FinMind 的 API token：股票題的行情、法人、估值、融資都靠它；沒填就退回 Yahoo。 */
export async function loadFinmind(): Promise<string> {
  const { value } = await Preferences.get({ key: FINMIND_STORAGE });
  return value ?? '';
}

export async function saveFinmind(token: string): Promise<void> {
  await Preferences.set({ key: FINMIND_STORAGE, value: token.trim() });
}

/** 舊版帶過的預設值：載入時自動換成新的，使用者不用重新輸入金鑰 */
const LEGACY_PRESETS: Partial<Record<ProviderId, { baseUrl?: string[]; model?: string[] }>> = {
  agnes: { baseUrl: ['https://api.agnes.ai/v1'] },
  gemini: { model: ['gemini-2.5-flash', 'gemini-2.0-flash', 'gemini-1.5-flash'] },
  groq: { model: ['llama-3.3-70b-versatile', 'llama-3.1-70b-versatile'] },
  nvidia: { model: ['nvidia/nemotron-3.5-lightning'] },
  cohere: { model: ['command-a-03-2025'] },
};

function migrateKeys(list: KeyEntry[]): { list: KeyEntry[]; changed: boolean; idMap: Map<string, string> } {
  let changed = false;
  const mapped = list.map((k) => {
    if (!k || !k.provider || k.provider === 'custom') return k;
    const p = PROVIDER_PRESETS[k.provider];
    if (!p) return k;
    const legacy = LEGACY_PRESETS[k.provider];
    let next = k;
    // 手動填的模型/端點永不被舊預設遷移覆寫（v0.50.92）；cloudflare 端點組裝照跑
    if (!k.manualModel && legacy?.baseUrl && legacy.baseUrl.includes(k.baseUrl) && k.baseUrl !== p.baseUrl) {
      next = { ...next, baseUrl: p.baseUrl };
      changed = true;
    }
    if (!k.manualModel && legacy?.model && legacy.model.includes(k.model) && k.model !== p.model) {
      next = { ...next, model: p.model };
      changed = true;
    }
    if (k.provider === 'cloudflare' && k.accountId) {
      const cfUrl = cloudflareBaseUrl(k.accountId);
      if (cfUrl && k.baseUrl !== cfUrl) {
        next = { ...next, baseUrl: cfUrl };
        changed = true;
      }
    }
    return next;
  });
  // v0.50.72：合併重複 provider 條目（Cohere/Cohere 寫程式同端點同金鑰）
  const deduped = dedupeKeyEntries(mapped);
  if (deduped.removed > 0 || deduped.keys.some((k, i) => k.provider !== mapped[i]?.provider)) changed = true;
  // 舊條目的 vision/image 多半是建條目時塞的 provider 預設、不是使用者選擇：
  // 與預設相同就清掉，改由 model id 推導；與預設不同視為使用者明確開關，保留
  const outList = deduped.keys.map((k) => {
    let next = k;
    if (k.vision === DEFAULT_VISION[k.provider]) { next = { ...next, vision: undefined }; changed = true; }
    if (k.image === DEFAULT_IMAGE[k.provider]) { next = { ...next, image: undefined }; changed = true; }
    return next;
  });
  return { list: outList, changed, idMap: deduped.idMap };
}

export async function loadKeys(): Promise<KeyEntry[]> {
  const { value } = await Preferences.get({ key: KEYS_STORAGE });
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    if (!Array.isArray(parsed)) {
      backupCorruptValue(KEYS_STORAGE, value);
      return [];
    }
    const { list, changed, idMap } = migrateKeys(parsed as KeyEntry[]);
    if (changed) await saveKeys(list);
    if (idMap.size) {
      // brainOrder/ceoCodingModel 指向被合併掉的條目時改指保留條目
      try {
        const settings = await loadSettings();
        let touched = false;
        const brainOrder = settings.brainOrder.map((id) => {
          const mappedId = idMap.get(id);
          if (mappedId) touched = true;
          return mappedId || id;
        });
        const brainPinnedIds = (settings.brainPinnedIds ?? []).map((id) => {
          const mappedId = idMap.get(id);
          if (mappedId) touched = true;
          return mappedId || id;
        });
        let ceoCodingModel = settings.ceoCodingModel;
        if (ceoCodingModel.startsWith('key:')) {
          const mappedId = idMap.get(ceoCodingModel.slice(4));
          if (mappedId) { ceoCodingModel = 'key:' + mappedId; touched = true; }
        }
        if (touched) await saveSettings({ ...settings, brainOrder: [...new Set(brainOrder)], brainPinnedIds: [...new Set(brainPinnedIds)], ceoCodingModel });
      } catch { /* 設定遷移失敗不擋金鑰載入 */ }
    }
    return list;
  } catch {
    backupCorruptValue(KEYS_STORAGE, value);
    return [];
  }
}

/**
 * 存金鑰清單（整包）：內容有變的條目 bump updatedAt、被移除的條目記墓碑
 * （刪除跨裝置傳播）、重新出現的清墓碑。回傳是否存成功。
 * opts.mergeWithCurrent：背景流程用，存檔前先與現況合併（見 mergeKeysForSave）。
 */
let saveKeysChain: Promise<unknown> = Promise.resolve();
export function saveKeys(
  keys: KeyEntry[],
  opts?: { mergeBase?: KeyEntry[] },
): Promise<boolean> {
  // 存檔序列化（v0.50.92）：並發 saveKeys 不再互相覆寫/墓碑競態
  const run = saveKeysChain.then(() => saveKeysInner(keys, opts));
  saveKeysChain = run.catch(() => undefined);
  return run;
}
async function saveKeysInner(
  keys: KeyEntry[],
  opts?: { mergeBase?: KeyEntry[] },
): Promise<boolean> {
  try {
    const { value } = await Preferences.get({ key: KEYS_STORAGE });
    let current: KeyEntry[] = [];
    try {
      const parsed = value ? (JSON.parse(value) as unknown) : [];
      if (Array.isArray(parsed)) current = parsed as KeyEntry[];
    } catch {
      if (value) backupCorruptValue(KEYS_STORAGE, value);
    }
    const effective = opts?.mergeBase ? mergeKeysForSave(opts.mergeBase, keys, current) : keys;
    const currentById = new Map(current.map((k) => [k.id, k]));
    const now = Date.now();
    const stripVolatile = (k: KeyEntry) => {
      const { updatedAt: _u, lastSeenAt: _l, missCount: _m, ...rest } = k;
      return JSON.stringify(rest);
    };
    const out = effective.map((k) => {
      const prev = currentById.get(k.id);
      if (!prev) return { ...k, updatedAt: k.updatedAt ?? now };
      if (stripVolatile(k) !== stripVolatile(prev)) return { ...k, updatedAt: now };
      return { ...k, updatedAt: k.updatedAt ?? prev.updatedAt ?? prev.createdAt };
    });
    await Preferences.set({ key: KEYS_STORAGE, value: JSON.stringify(out) });
    const keptIds = new Set(out.map((k) => k.id));
    recordTombstones(
      current
        .filter((k) => !keptIds.has(k.id))
        .map((k) => ({ kind: 'key' as const, id: k.id })),
    );
    for (const k of out) clearTombstone('key', k.id, undefined, k.updatedAt ?? k.createdAt);
    return true;
  } catch {
    return false;
  }
}

export function newKeyEntry(provider: ProviderId): KeyEntry {
  const preset = provider === 'custom' ? null : PROVIDER_PRESETS[provider];
  return {
    id: makeId('k_'),
    label: preset ? preset.name : '自訂模型',
    provider,
    model: preset ? preset.model : '',
    baseUrl: preset ? preset.baseUrl : '',
    accountId: '',
    apiKey: '',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

export function keyVision(k: KeyEntry): boolean {
  // 使用者明確開關優先；沒設就以 model id 判定，再退 provider 預設
  if (typeof k.vision === 'boolean') return k.vision;
  return visionForModel(k.provider, k.model) ?? DEFAULT_VISION[k.provider] ?? false;
}

export function keyImage(k: KeyEntry): boolean {
  if (typeof k.image === 'boolean') return k.image;
  const m = (k.model || '').toLowerCase();
  if (/image|imagen|dall-e|flux|sdxl/.test(m)) return true;
  return DEFAULT_IMAGE[k.provider] ?? false;
}

/** 這把金鑰的用途標籤（v0.50.64）：provider 預設＋模型名稱專家型號推導 */
export function keyPurposes(k: KeyEntry): ModelPurposeTag[] {
  return purposesForModel(k.provider, k.model, keyVision(k));
}

/** 寫程式專用模型（Cohere North Mini Code 等）：只給 CEO 寫程式／修編譯用，
 *  不進一般聊天、規劃、輕量、圓桌與自動輪替；使用者手動指定時才覆蓋 */
export function isCodingOnlyKey(k: KeyEntry): boolean {
  const tags = keyPurposes(k);
  return tags.length === 1 && tags[0] === 'coding';
}

/** 非文字模型（生圖／語音／embedding 等）：不進任何文字路由 */
export function isNonTextKey(k: KeyEntry): boolean {
  return keyPurposes(k).length === 0;
}

// ---- 設定（工具來源、系統提示、背景行為） ----

export interface AppSettings extends WebToolSettings {
  /** 每次送出前自動查網路（也可以只針對單次按一下 🔍） */
  autoWeb: boolean;
  /** 自動挑模型的路由偏好（v0.50.71，取代舊「速度優先」開關）：
   * speed 延遲優先＋低思考＋短上下文；balanced 延遲與能力混合；quality 能力優先＋完整思考與較長上下文。
   * 手動排序（brainOrder）、指定模型（pinned/locked）不受偏好覆蓋。 */
  routingPreference: RoutingPreference;
  /** 系統提示：App 每次都會帶在對話最前面 */
  systemPrompt: string;
  /** 需要看圖、去背這類工作時，先試地端模型 */
  preferLocal: boolean;
  /** 對談裡自動判斷這句話要用哪個能力（關掉就只有 /指令 才會叫工具） */
  autoRoute: boolean;
  /**
   * 「自動」挑大腦的優先順序：字串是 'local' 或金鑰 id。
   * 沒列到的排後面；沒網路一律走地端，不看這個。
   */
  brainOrder: string[];
  /** 手動釘選為大腦的金鑰 id（v0.50.95 大腦分層）：專家/小模型釘了才准當 CEO 主迴圈大腦；
   * 付費隔離與非文字模型釘選也不當大腦。沒釘的照 brainTierCore 自動分類。 */
  brainPinnedIds: string[];
  /** CEO 寫程式／修編譯時優先用的模型：'' 自動依模型寫程式能力挑、'key:<金鑰 id>' 指定某一顆 */
  ceoCodingModel: string;
  /** 規劃圓桌（v0.50.62，預設開）：全新 App／大型修改在 propose_plan 前先讓 2–3 顆模型批評盲點 */
  ceoPlanningRoundtable: boolean;
  /** 跨模型驗證（v0.50.81，預設開）：重要產出（報告／計畫／長答覆／hard）由不同供應商模型照 checklist 驗證，取代 finish 自檢；一般任務維持輕量自檢 */
  ceoVerifierEnabled: boolean;
  /** CEO 瀏覽器（v0.50.65，預設開）：browse_web 工具操作背景 WebView；關掉後 CEO 只能用 web_search/web_fetch */
  ceoBrowserEnabled: boolean;
  /** 網頁版 AI 調用（v0.50.87，預設開）：CEO 評估速度/品質後可用 ask_web_ai 問網頁版 ChatGPT/Gemini */
  ceoWebAiEnabled: boolean;
  /** 選到的雲端模型不能看圖時，交給地端大腦看 */
  imageLocalFallback: boolean;
  /** 即時聽譯的來源語言：auto 自動偵測，其餘指定語言 */
  liveFrom: 'auto' | 'en' | 'zh' | 'ja' | 'ko';
  /** 每次開啟 App 自動查有沒有新版本 */
  autoUpdateCheck: boolean;
  /** 介面主題：跟隨系統、固定淺色、固定深色 */
  theme: 'system' | 'light' | 'dark';
  /** 介面字級倍率：0.92 小、1 中、1.08 大 */
  fontScale: number;
  /** 雲端生圖比例（1:1、4:3、3:4、16:9、9:16） */
  imageRatio: string;
}

export const DEFAULT_SETTINGS: AppSettings = {
  ...DEFAULT_WEB_SETTINGS,
  autoWeb: false,
  routingPreference: 'balanced',
  systemPrompt: '',
  preferLocal: true,
  autoRoute: true,
  brainOrder: [],
  brainPinnedIds: [],
  ceoCodingModel: '',
  ceoPlanningRoundtable: true,
  ceoVerifierEnabled: true,
  ceoBrowserEnabled: true,
  ceoWebAiEnabled: true,
  imageLocalFallback: true,
  liveFrom: 'auto',
  autoUpdateCheck: true,
  theme: 'system',
  fontScale: 1,
  imageRatio: '1:1',
};

export async function loadSettings(): Promise<AppSettings> {
  const { value } = await Preferences.get({ key: SETTINGS_STORAGE });
  if (!value) return { ...DEFAULT_SETTINGS };
  try {
    const raw = JSON.parse(value) as Partial<AppSettings> & { fastMode?: boolean };
    const merged: AppSettings = { ...DEFAULT_SETTINGS, ...raw };
    // v0.50.71 遷移：舊「速度優先」開→speed、關→quality；已存新偏好者以新偏好為準
    if (
      raw.routingPreference !== 'speed' &&
      raw.routingPreference !== 'balanced' &&
      raw.routingPreference !== 'quality'
    ) {
      merged.routingPreference =
        raw.fastMode === true ? 'speed' : raw.fastMode === false ? 'quality' : 'balanced';
    }
    return merged;
  } catch {
    backupCorruptValue(SETTINGS_STORAGE, value);
    return { ...DEFAULT_SETTINGS };
  }
}

let saveSettingsChain: Promise<unknown> = Promise.resolve();
export function saveSettings(s: AppSettings): Promise<boolean> {
  const run = saveSettingsChain.then(() => saveSettingsInner(s));
  saveSettingsChain = run.catch(() => undefined);
  return run;
}
async function saveSettingsInner(s: AppSettings): Promise<boolean> {
  try {
    // brainOrder 移除的元素記 field 墓碑，同步合併時不復活
    try {
      const prev = await loadSettings();
      diffFieldTombstones(SETTINGS_STORAGE, 'brainOrder', prev.brainOrder, s.brainOrder);
    } catch {
      /* 墓碑失敗不擋存檔 */
    }
    await Preferences.set({ key: SETTINGS_STORAGE, value: JSON.stringify(s) });
    return true;
  } catch {
    return false;
  }
}

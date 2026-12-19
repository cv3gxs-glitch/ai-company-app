// 備份包核心（v0.50.69 建立，v0.50.70 Drive 備份完全移除後保留）：加密備份與同步的純邏輯。
// 這裡不碰 Preferences／localStorage／網路，只做「哪些 key 能進備份包、
// 大型媒體剝除、gzip 壓縮、還原合併、舊備份格式偵測」，方便 runtime test。
//
// 安全界線（寫死，不可由設定放寬）：
// - GitHub token（ai_company_gh_token_v1）與備份密碼（ai_company_sync_passphrase_v1）
//   永遠不進備份包：備份檔就放在 GitHub repo 裡，把鑰匙放進去等於跟鎖放一起；
//   新裝置自己貼 token、填密碼。
// - 舊 Google Drive 連線殘留、訂閱／試用狀態不進包（本機授權與權益不跨裝置搬）。
// - API 金鑰類（模型金鑰、FinMind、Gmail 應用程式密碼、偵察員註冊密碼）
//   只在使用者打開「包含金鑰」時才進包；包本身用使用者密碼 AES-GCM 加密。

import { gzipSync, gunzipSync } from 'fflate';
import {
  fieldTombstoneId,
  isTombstoned,
  type Tombstone,
  type TombstoneKind,
} from './tombstoneCore.ts';

/** 備份密碼存在本機 Preferences 的 key（v0.50.71）：只在本機，永遠不進備份包／不同步 */
export const SYNC_PASSPHRASE_PREF_KEY = 'ai_company_sync_passphrase_v1';

/** 永遠不進備份包的 Preferences key（精確比對；白名單之外的 key 本來就不進包，這裡是雙重保險） */
export const BACKUP_NEVER_KEYS = new Set([
  'ai_company_gh_token_v1', // GitHub token：永遠不進包
  SYNC_PASSPHRASE_PREF_KEY, // 備份密碼：永遠不進包（進包等於鑰匙跟鎖放一起）
  'ai_company_trial_v1',
  'ai_company_paid_until_v1',
  'ai_company_dev_unlock_v1',
  'ai_company_orders_v1',
  'ai_company_last_seen_v1',
]);

/** 永遠不進備份包的 key 前綴（舊 Drive 連線殘留與舊備份 meta；v0.50.70 起只剩排除與清理用途） */
export const BACKUP_NEVER_PREFIXES = ['ai_company_gdrive_', 'ai_company_backup_'];

/**
 * 備份白名單註冊表（v0.50.89）：Preferences key 必須在這裡登記才進備份包，
 * 新 key 預設不進包（避免未來新增的 token／揮發狀態被前綴規則誤帶）。
 * secret=true 的只在 includeKeys 時進包。
 */
export const BACKUP_PREF_REGISTRY: Record<string, { secret?: boolean }> = {
  ai_company_settings_v1: {},
  ai_company_chat_v1: {},
  ai_company_ceo_chat_v1: {},
  ai_company_ceo_tasks_v1: {},
  ai_company_ceo_groups_v1: {},
  ai_company_ceo_active_group_v1: {},
  ai_company_ceo_model_v1: {},
  ai_company_ceo_repo_v1: {},
  ai_company_ceo_checkpoints_v1: {},
  ai_company_ceo_memory_v1: {},
  ai_company_model_memory_v1: {},
  ai_company_model_settings_v1: {},
  ai_company_cloud_script_repo_v1: {},
  ai_company_gh_login_v1: {},
  ai_company_gh_vis_v1: {},
  ai_company_gh_auto_public_v1: {},
  ai_company_gh_auto_download_v1: {},
  ai_company_locale_v1: {},
  ai_company_video_log_v1: {},
  gmail_email_v1: {},
  ai_company_keys_v1: { secret: true },
  ai_company_finmind_v1: { secret: true },
  gmail_app_password_v1: { secret: true },
};

/** 登記過的 secret 前綴（免費 API 偵察員幫使用者註冊時產生的帳號密碼） */
export const BACKUP_SECRET_PREFIXES = ['scout_provider_password_'];

export const BACKUP_SECRET_KEYS = new Set(
  Object.entries(BACKUP_PREF_REGISTRY).filter(([, v]) => v.secret).map(([k]) => k),
);

/**
 * 這個 Preferences key 能不能進備份包：白名單註冊表決定，
 * 沒登記的新 key 一律不進（v0.50.89 起不再用 ai_company_ 前綴放行）。
 */
export function isBackupPrefKey(key: string, includeKeys: boolean): boolean {
  if (!key) return false;
  if (BACKUP_NEVER_KEYS.has(key)) return false;
  if (BACKUP_NEVER_PREFIXES.some((p) => key.startsWith(p))) return false;
  if (key.endsWith('_corrupt') || key.endsWith('_bak')) return false;
  if (BACKUP_SECRET_PREFIXES.some((p) => key.startsWith(p))) return includeKeys;
  const reg = BACKUP_PREF_REGISTRY[key];
  if (!reg) return false;
  return reg.secret ? includeKeys : true;
}

/**
 * 一起進包的 localStorage key 白名單（結構化資料由同步包欄位另外帶，
 * 這裡是其餘索引／註冊表／墓碑）；沒登記的新 key 預設不進包。
 */
export const BACKUP_LOCAL_REGISTRY: Record<string, { secret?: boolean }> = {
  'ai-company-artifact-bus-v1': {}, // 產物索引（只有位置與中繼資料，鐵則不存 base64 本體）
  'ai-company-provider-registry-v1': {}, // 免費 API 偵察員候選註冊表
  'ai-company-provider-scout-v1': {}, // 偵察員設定
  'ai-company-model-sync-v1': {}, // 模型自動迭代狀態（隔離／晉升紀錄）
  'ai-company-tombstones-v1': {}, // 刪除墓碑（刪掉的不要在別台復活）
  'ai_company_browser_v1': {}, // 網頁 AI 對話輪次
  'ai-company-task-machine-v1': {}, // 任務紀錄
  'ai-company-caution-notes-v1': {}, // 失敗學習注意事項
  'ai_company_ceo_mode_v1': {}, // CEO 模式（plan/exec）
};

/** 登記過的 localStorage 前綴（拖曳排序） */
export const BACKUP_LOCAL_PREFIXES = ['ai_company_drag_order_v1_'];

export const BACKUP_LOCAL_KEYS = Object.keys(BACKUP_LOCAL_REGISTRY);

export function isBackupLocalKey(key: string): boolean {
  if (!key || key.endsWith('_corrupt') || key.endsWith('_bak')) return false;
  if (key in BACKUP_LOCAL_REGISTRY) return true;
  return BACKUP_LOCAL_PREFIXES.some((p) => key.startsWith(p));
}

/** 備份包大小警告門檻（壓縮＋加密後）：GitHub Contents API 對大檔案不友善 */
export const BACKUP_SIZE_WARN_BYTES = 10 * 1024 * 1024;

/** 單一字串超過這個長度且看起來像 dataURL／base64 本體就剝除 */
export const MEDIA_STRIP_MIN_CHARS = 50_000;

export const MEDIA_STRIPPED_MARKER = '[備份已略過大型媒體本體]';

function looksLikeMediaBody(v: string): boolean {
  if (/^data:[^,]*;base64,/i.test(v)) return true;
  // 純 base64 長字串（沒有空白與路徑結構）
  return v.length >= MEDIA_STRIP_MIN_CHARS && /^[A-Za-z0-9+/=\r\n]+$/.test(v.slice(0, 4096));
}

/**
 * 遞迴剝除大型媒體本體（dataURL／base64），只留中繼資料。
 * 回傳新值與剝除筆數；不修改原值。
 */
export function stripLargeMedia(value: unknown): { value: unknown; stripped: number } {
  let stripped = 0;
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') {
      if (v.length >= MEDIA_STRIP_MIN_CHARS && looksLikeMediaBody(v)) {
        stripped += 1;
        return MEDIA_STRIPPED_MARKER;
      }
      return v;
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) out[k] = walk(val);
      return out;
    }
    return v;
  };
  return { value: walk(value), stripped };
}

/**
 * 處理一個 Preferences 字串值：能 parse JSON 就遞迴剝媒體再 stringify，
 * 不能 parse 就原樣（除非整串本身就是媒體本體）。
 */
export function stripMediaFromPrefValue(raw: string): { value: string; stripped: number } {
  if (raw.length < MEDIA_STRIP_MIN_CHARS) return { value: raw, stripped: 0 };
  try {
    const parsed = JSON.parse(raw) as unknown;
    const { value, stripped } = stripLargeMedia(parsed);
    if (stripped === 0) return { value: raw, stripped: 0 };
    return { value: JSON.stringify(value), stripped };
  } catch {
    if (looksLikeMediaBody(raw)) return { value: MEDIA_STRIPPED_MARKER, stripped: 1 };
    return { value: raw, stripped: 0 };
  }
}

// ---------------------------------------------------------------------------
// gzip（fflate，與既有 unzip 同一套；同步 API 在手機上對數 MB 沒問題）
// ---------------------------------------------------------------------------

const GZIP_MAGIC_0 = 0x1f;
const GZIP_MAGIC_1 = 0x8b;

export function gzipText(text: string): Uint8Array {
  return gzipSync(new TextEncoder().encode(text), { level: 6 });
}

export function isGzipBytes(bytes: Uint8Array): boolean {
  return bytes.length >= 2 && bytes[0] === GZIP_MAGIC_0 && bytes[1] === GZIP_MAGIC_1;
}

/** 解 gzip；不是 gzip 就當一般 UTF-8 文字（舊版同步包沒有壓縮） */
export function gunzipToText(bytes: Uint8Array): string {
  if (isGzipBytes(bytes)) return new TextDecoder().decode(gunzipSync(bytes));
  return new TextDecoder().decode(bytes);
}

// ---------------------------------------------------------------------------
// 還原合併（Preferences 字串 map）：merge＝逐 key 聯集合併，replace＝整包取代
// ---------------------------------------------------------------------------

function parseJson<T>(raw: string | undefined, fallback: T): T {
  if (raw === undefined || raw === null || raw === '') return fallback;
  try {
    const v = JSON.parse(raw) as T;
    return v === null || v === undefined ? fallback : v;
  } catch {
    return fallback;
  }
}

function isNonEmpty(v: unknown): boolean {
  if (v === null || v === undefined) return false;
  if (typeof v === 'string') return v.trim().length > 0;
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === 'object') return Object.keys(v as object).length > 0;
  return true;
}

/** 陣列型 pref key 對應的墓碑種類（刪除傳播用） */
const ARRAY_PREF_TOMBSTONE_KIND: Record<string, TombstoneKind> = {
  ai_company_chat_v1: 'conversation',
  ai_company_ceo_chat_v1: 'ceo-conversation',
  ai_company_ceo_tasks_v1: 'ceo-task',
  ai_company_ceo_groups_v1: 'ceo-group',
  ai_company_keys_v1: 'key',
};

/**
 * 陣列型資料（對話／任務／金鑰／群組）：依 id 聯集，同 id 取較新的
 * （同時間 preferred 勝）；被墓碑刪掉的 id 不復活（條目比刪除新才保留）。
 */
export function mergeArraysById(
  preferredRaw: string | undefined,
  otherRaw: string | undefined,
  tombstones: Tombstone[] = [],
  kind?: TombstoneKind,
): string | undefined {
  const preferred = parseJson<Array<Record<string, unknown>>>(preferredRaw, []);
  const other = parseJson<Array<Record<string, unknown>>>(otherRaw, []);
  if (!Array.isArray(preferred) || !Array.isArray(other)) {
    return preferredRaw !== undefined ? preferredRaw : otherRaw;
  }
  const map = new Map<string, Record<string, unknown>>();
  const order: string[] = [];
  const keyOf = (item: Record<string, unknown>, idx: number) => {
    if (item && (item.id || item.sha || item.taskId)) return String(item.id || item.sha || item.taskId);
    return 'idx:' + idx + ':' + JSON.stringify(item).slice(0, 80);
  };
  const timeOf = (item: Record<string, unknown>) =>
    Number(item?.updatedAt || item?.at || item?.createdAt || item?.lastUsedAt || 0);
  const put = (item: Record<string, unknown>, idx: number, isPreferred: boolean) => {
    if (!item || typeof item !== 'object') return;
    const k = keyOf(item, idx);
    const prev = map.get(k);
    if (!prev) {
      order.push(k);
      map.set(k, item);
    } else if (timeOf(item) > timeOf(prev) || (isPreferred && timeOf(item) === timeOf(prev))) {
      map.set(k, item);
    }
  };
  other.forEach((item, idx) => put(item, idx, false));
  preferred.forEach((item, idx) => put(item, idx, true));
  let merged = order.map((k) => map.get(k)).filter(Boolean) as Array<Record<string, unknown>>;
  if (kind && tombstones.length) {
    merged = merged.filter(
      (item) => !isTombstoned(tombstones, kind, String(item.id ?? ''), timeOf(item)),
    );
  }
  return JSON.stringify(merged);
}

export interface MergeObjectOptions {
  /** 陣列欄位聯集合併（ceoMemory notes／modelMemory rules）；false＝preferred 陣列整欄勝出（含空陣列清空） */
  arrayUnion?: boolean;
  /** 計數欄位取 max（modelMemory 成功／失敗次數） */
  numericMaxFields?: Set<string>;
  tombstones?: Tombstone[];
  prefKey?: string;
}

const MODEL_MEMORY_COUNT_FIELDS = new Set([
  'successCount', 'failureCount', 'compileSuccessCount', 'compileFailureCount',
  'tooLargeCount', 'rateLimitCount', 'authFailCount', 'emptyCount',
  'totalTokens', 'latencySamples', 'updatedAt',
]);

function fieldTombstoned(
  tombstones: Tombstone[],
  prefKey: string,
  fieldPath: string,
  element: unknown,
): boolean {
  if (!tombstones.length || !prefKey) return false;
  const id = fieldTombstoneId(prefKey, fieldPath, element);
  return tombstones.some((t) => t.kind === 'field' && t.id === id);
}

function mergeObjectValues(
  preferred: Record<string, unknown>,
  other: Record<string, unknown>,
  opts: MergeObjectOptions,
  path: string,
): Record<string, unknown> {
  const tombstones = opts.tombstones ?? [];
  const prefKey = opts.prefKey ?? '';
  const out: Record<string, unknown> = {};
  // other 獨有的欄位保留（除非整個欄位被墓碑刪掉，例如 resetModelMemories 刪一顆模型）
  for (const [k, v] of Object.entries(other)) {
    if (!(k in preferred)) {
      if (fieldTombstoned(tombstones, prefKey, path, k)) continue;
      out[k] = v;
    }
  }
  for (const [k, v] of Object.entries(preferred)) {
    const ov = other[k];
    const fieldPath = path ? path + '.' + k : k;
    if (
      v && ov && typeof v === 'object' && typeof ov === 'object' &&
      !Array.isArray(v) && !Array.isArray(ov)
    ) {
      out[k] = mergeObjectValues(
        v as Record<string, unknown>,
        ov as Record<string, unknown>,
        opts,
        fieldPath,
      );
    } else if (Array.isArray(v) && Array.isArray(ov) && opts.arrayUnion) {
      const seen = new Set<string>();
      const union: unknown[] = [];
      for (const item of [...ov, ...v]) {
        const sig = typeof item === 'string' ? item : JSON.stringify(item);
        if (seen.has(sig)) continue;
        seen.add(sig);
        if (fieldTombstoned(tombstones, prefKey, fieldPath, item)) continue;
        union.push(item);
      }
      out[k] = union;
    } else if (
      opts.numericMaxFields?.has(k) &&
      typeof v === 'number' && typeof ov === 'number'
    ) {
      out[k] = Math.max(v, ov);
    } else {
      // preferred 勝出，包含空字串／空陣列／0／false（清空也要同步）
      out[k] = Array.isArray(v)
        ? v.filter((item) => !fieldTombstoned(tombstones, prefKey, fieldPath, item))
        : v;
    }
  }
  return out;
}

/**
 * 物件型資料合併：preferred 欄位勝出（空值也算，清空會同步），
 * other 獨有欄位補上；巢狀物件遞迴。arrayUnion 的 key 陣列欄位聯集
 * 並套用 field 墓碑（刪掉的元素不復活）。
 */
export function mergeObjectPref(
  preferredRaw: string | undefined,
  otherRaw: string | undefined,
  opts: MergeObjectOptions = {},
): string | undefined {
  const preferred = parseJson<Record<string, unknown>>(preferredRaw, {});
  const other = parseJson<Record<string, unknown>>(otherRaw, {});
  if (!preferred || typeof preferred !== 'object' || Array.isArray(preferred)) {
    return preferredRaw !== undefined ? preferredRaw : otherRaw;
  }
  if (!other || typeof other !== 'object' || Array.isArray(other)) {
    return preferredRaw !== undefined ? preferredRaw : otherRaw;
  }
  return JSON.stringify(mergeObjectValues(preferred, other, opts, ''));
}

const ARRAY_PREF_KEYS = new Set(Object.keys(ARRAY_PREF_TOMBSTONE_KIND));

/** 陣列欄位聯集合併的 pref key（筆記／規則類）；其餘物件陣列欄位 preferred 整欄勝出 */
const ARRAY_UNION_PREF_KEYS = new Set([
  'ai_company_ceo_memory_v1',
  'ai_company_model_memory_v1',
]);

/**
 * 單一 key 的 merge 結果：preferred 是操作來源邊（上傳＝本機、下載＝遠端），
 * 純量與物件欄位以 preferred 為準，空字串代表明確清空、照樣同步。
 * undefined＝不用寫（兩邊相同或 preferred 沒有這個 key 時由呼叫端決定）。
 */
export function mergePrefValue(
  key: string,
  preferredRaw: string | undefined,
  otherRaw: string | undefined,
  tombstones: Tombstone[] = [],
): string | undefined {
  if (preferredRaw === undefined || preferredRaw === null) {
    // preferred 沒有這個 key：保留 other（但套墓碑過濾陣列）
    if (otherRaw === undefined || otherRaw === null) return undefined;
    if (ARRAY_PREF_KEYS.has(key) && tombstones.length) {
      return mergeArraysById(otherRaw, '[]', tombstones, ARRAY_PREF_TOMBSTONE_KIND[key]);
    }
    return otherRaw;
  }
  if (preferredRaw === '') return ''; // 明確清空
  if (otherRaw === undefined || otherRaw === null || otherRaw === '') return preferredRaw;
  if (preferredRaw === otherRaw) return undefined;
  if (ARRAY_PREF_KEYS.has(key)) {
    return mergeArraysById(preferredRaw, otherRaw, tombstones, ARRAY_PREF_TOMBSTONE_KIND[key]);
  }
  const preferredVal = parseJson<unknown>(preferredRaw, null);
  const otherVal = parseJson<unknown>(otherRaw, null);
  if (
    preferredVal && otherVal && typeof preferredVal === 'object' && typeof otherVal === 'object' &&
    !Array.isArray(preferredVal) && !Array.isArray(otherVal)
  ) {
    return mergeObjectPref(preferredRaw, otherRaw, {
      arrayUnion: ARRAY_UNION_PREF_KEYS.has(key),
      numericMaxFields: key === 'ai_company_model_memory_v1' ? MODEL_MEMORY_COUNT_FIELDS : undefined,
      tombstones,
      prefKey: key,
    });
  }
  if (Array.isArray(preferredVal) && Array.isArray(otherVal)) {
    return mergeArraysById(preferredRaw, otherRaw, tombstones, ARRAY_PREF_TOMBSTONE_KIND[key]);
  }
  return preferredRaw; // 純量：preferred 勝出（含 0／false／空字串 JSON）
}

export interface PrefRestorePlan {
  /** 要寫入的 key→value */
  set: Record<string, string>;
  /** replace 模式要刪掉的本機 key（備份裡沒有的） */
  remove: string[];
}

/**
 * 算還原計畫。只處理 isBackupPrefKey 允許的 key（includeKeys 決定金鑰類）：
 * 備份裡就算混進 GitHub token 或舊 Drive 連線也不會被寫回。
 * merge：remote 是 preferred（下載還原以遠端為準）；replace：整包取代，
 * 備份沒有的白名單本機 key 刪掉、備份的空值照寫（清空同步）。
 */
export function planPrefRestore(
  local: Record<string, string>,
  remote: Record<string, string>,
  mode: 'merge' | 'replace',
  includeKeys: boolean,
  tombstones: Tombstone[] = [],
): PrefRestorePlan {
  const set: Record<string, string> = {};
  const remove: string[] = [];
  if (mode === 'replace') {
    for (const key of Object.keys(local)) {
      if (isBackupPrefKey(key, includeKeys) && !(key in remote)) remove.push(key);
    }
    for (const [key, value] of Object.entries(remote)) {
      if (!isBackupPrefKey(key, includeKeys)) continue;
      if (local[key] !== value) set[key] = value;
    }
    return { set, remove };
  }
  for (const [key, remoteVal] of Object.entries(remote)) {
    if (!isBackupPrefKey(key, includeKeys)) continue;
    const merged = mergePrefValue(key, remoteVal, local[key], tombstones);
    if (merged !== undefined && merged !== local[key]) set[key] = merged;
  }
  return { set, remove };
}

// ---------------------------------------------------------------------------
// 穩定序列化（指紋用）：物件 key 排序、剝除揮發欄位
// ---------------------------------------------------------------------------

/** 指紋不計的揮發欄位（每次使用／同步都會變，不代表使用者資料變更） */
export const FINGERPRINT_VOLATILE_FIELDS = new Set([
  'exportedAt',
  'strippedMedia',
  'lastSeenAt',
  'missCount',
  'nextFireAt',
  'lastFiredAt',
  'lastMissedAt',
  'fireCount',
  'lastRunAt',
  'lastScoutAt',
  'lastUsedAt',
]);

export function stripVolatileForFingerprint(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripVolatileForFingerprint);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (FINGERPRINT_VOLATILE_FIELDS.has(k)) continue;
      out[k] = stripVolatileForFingerprint(v);
    }
    return out;
  }
  if (typeof value === 'string') {
    // prefs/local 的值是 JSON 字串：能 parse 就剝揮發欄位再穩定序列化
    const trimmed = value.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        return stripVolatileForFingerprint(JSON.parse(trimmed) as unknown);
      } catch {
        return value;
      }
    }
  }
  return value;
}

/** 物件 key 遞迴排序的穩定 JSON（同內容不同 key 順序指紋相同） */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  const keys = Object.keys(value as Record<string, unknown>).sort();
  return (
    '{' +
    keys
      .map(
        (k) =>
          JSON.stringify(k) + ':' + stableStringify((value as Record<string, unknown>)[k]),
      )
      .join(',') +
    '}'
  );
}

/** 舊 Google Drive 備份留在裝置上的 Preferences key（連線憑證與 meta） */
export function isLegacyDrivePrefKey(key: string): boolean {
  return key.startsWith('ai_company_gdrive_') || key.startsWith('ai_company_backup_');
}

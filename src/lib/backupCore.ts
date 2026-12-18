// 備份包核心（v0.50.69）：Drive 備份與加密同步合併後的純邏輯。
// 這裡不碰 Preferences／localStorage／網路，只做「哪些 key 能進備份包、
// 大型媒體剝除、gzip 壓縮、還原合併、舊備份格式偵測」，方便 runtime test。
//
// 安全界線（寫死，不可由設定放寬）：
// - GitHub token（ai_company_gh_token_v1）永遠不進備份包：備份檔就放在
//   GitHub repo 裡，把 token 放進去等於鑰匙跟鎖放一起；新裝置自己貼一次。
// - Google Drive 連線、訂閱／試用狀態不進包（本機授權與權益不跨裝置搬）。
// - API 金鑰類（模型金鑰、FinMind、Gmail 應用程式密碼、偵察員註冊密碼）
//   只在使用者打開「包含金鑰」時才進包；包本身用使用者密碼 AES-GCM 加密。

import { gzipSync, gunzipSync } from 'fflate';

/** 永遠不進備份包的 Preferences key（精確比對） */
export const BACKUP_NEVER_KEYS = new Set([
  'ai_company_gh_token_v1', // GitHub token：永遠不進包
  'ai_company_trial_v1',
  'ai_company_paid_until_v1',
  'ai_company_dev_unlock_v1',
  'ai_company_orders_v1',
  'ai_company_last_seen_v1',
]);

/** 永遠不進備份包的 key 前綴（Drive 連線與舊備份 meta） */
export const BACKUP_NEVER_PREFIXES = ['ai_company_gdrive_', 'ai_company_backup_'];

/** 金鑰類 key：只有 includeKeys=true 才進包 */
export const BACKUP_SECRET_KEYS = new Set([
  'ai_company_keys_v1',
  'ai_company_finmind_v1',
  'gmail_app_password_v1',
]);

/** 金鑰類 key 前綴（免費 API 偵察員幫使用者註冊時產生的帳號密碼） */
export const BACKUP_SECRET_PREFIXES = ['scout_provider_password_'];

/** 不以 ai_company_ 開頭、但屬於使用者資料、應該進包的 key */
export const BACKUP_EXTRA_KEYS = new Set(['gmail_email_v1']);

/**
 * 這個 Preferences key 能不能進備份包。
 * 一般規則：ai_company_ 開頭的使用者資料都進（設定、對話、CEO 任務／
 * 專案記憶、模型記憶、排序釘選都在裡面）；上面的排除清單優先。
 */
export function isBackupPrefKey(key: string, includeKeys: boolean): boolean {
  if (!key) return false;
  if (BACKUP_NEVER_KEYS.has(key)) return false;
  if (BACKUP_NEVER_PREFIXES.some((p) => key.startsWith(p))) return false;
  const isSecret =
    BACKUP_SECRET_KEYS.has(key) || BACKUP_SECRET_PREFIXES.some((p) => key.startsWith(p));
  if (isSecret) return includeKeys;
  if (BACKUP_EXTRA_KEYS.has(key)) return true;
  return key.startsWith('ai_company_');
}

/** 一起進包的 localStorage key（結構化資料由同步包欄位另外帶，這裡是其餘索引／註冊表） */
export const BACKUP_LOCAL_KEYS = [
  'ai-company-artifact-bus-v1', // 產物索引（只有位置與中繼資料，鐵則不存 base64 本體）
  'ai-company-provider-registry-v1', // 免費 API 偵察員候選註冊表
  'ai-company-provider-scout-v1', // 偵察員設定
  'ai-company-model-sync-v1', // 模型自動迭代狀態（隔離／晉升紀錄）
] as const;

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
  if (!raw) return fallback;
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

/** 陣列型資料（對話／任務／金鑰／群組）：依 id 聯集，同 id 取較新的 */
export function mergeArraysById(
  localRaw: string | undefined,
  remoteRaw: string | undefined,
): string | undefined {
  const local = parseJson<Array<Record<string, unknown>>>(localRaw, []);
  const remote = parseJson<Array<Record<string, unknown>>>(remoteRaw, []);
  if (!Array.isArray(local) || !Array.isArray(remote)) {
    return isNonEmpty(parseJson(localRaw, null)) ? localRaw : remoteRaw;
  }
  const map = new Map<string, Record<string, unknown>>();
  const order: string[] = [];
  const keyOf = (item: Record<string, unknown>, idx: number) => {
    if (item && (item.id || item.sha || item.taskId)) return String(item.id || item.sha || item.taskId);
    return 'idx:' + idx + ':' + JSON.stringify(item).slice(0, 80);
  };
  const timeOf = (item: Record<string, unknown>) =>
    Number(item?.updatedAt || item?.at || item?.createdAt || item?.lastUsedAt || 0);
  remote.forEach((item, idx) => {
    if (!item || typeof item !== 'object') return;
    const k = keyOf(item, idx);
    if (!map.has(k)) order.push(k);
    map.set(k, item);
  });
  local.forEach((item, idx) => {
    if (!item || typeof item !== 'object') return;
    const k = keyOf(item, idx);
    const prev = map.get(k);
    if (!prev) {
      order.push(k);
      map.set(k, item);
    } else if (timeOf(item) >= timeOf(prev)) {
      map.set(k, item);
    }
  });
  const merged = order.map((k) => map.get(k)).filter(Boolean) as Array<Record<string, unknown>>;
  return JSON.stringify(merged);
}

/** 物件型資料（設定／專案記憶／模型記憶）：逐欄位合併，本機有值優先、空的用備份補 */
export function mergeObjectPref(
  localRaw: string | undefined,
  remoteRaw: string | undefined,
): string | undefined {
  const local = parseJson<Record<string, unknown>>(localRaw, {});
  const remote = parseJson<Record<string, unknown>>(remoteRaw, {});
  if (!local || typeof local !== 'object' || Array.isArray(local)) {
    return isNonEmpty(localRaw) ? localRaw : remoteRaw;
  }
  if (!remote || typeof remote !== 'object' || Array.isArray(remote)) {
    return isNonEmpty(localRaw) ? localRaw : remoteRaw;
  }
  if (!isNonEmpty(local)) return remoteRaw;
  if (!isNonEmpty(remote)) return localRaw;
  const out: Record<string, unknown> = { ...remote };
  for (const [k, v] of Object.entries(local)) {
    const rv = out[k];
    if (
      v && rv && typeof v === 'object' && typeof rv === 'object' &&
      !Array.isArray(v) && !Array.isArray(rv)
    ) {
      // 巢狀物件（例如每個 repo 的專案記憶）再往下一層合併
      out[k] = JSON.parse(mergeObjectPref(JSON.stringify(v), JSON.stringify(rv)) || '{}') as unknown;
    } else if (Array.isArray(v) && Array.isArray(rv)) {
      const seen = new Set<string>();
      const union: unknown[] = [];
      for (const item of [...rv, ...v]) {
        const sig = typeof item === 'string' ? item : JSON.stringify(item);
        if (!seen.has(sig)) {
          seen.add(sig);
          union.push(item);
        }
      }
      out[k] = union;
    } else if (isNonEmpty(v) || !(k in out)) {
      out[k] = v;
    }
  }
  return JSON.stringify(out);
}

const ARRAY_PREF_KEYS = new Set([
  'ai_company_chat_v1',
  'ai_company_ceo_chat_v1',
  'ai_company_ceo_tasks_v1',
  'ai_company_ceo_groups_v1',
  'ai_company_keys_v1',
]);

/** 單一 key 的 merge 結果（undefined＝不用寫） */
export function mergePrefValue(
  key: string,
  localRaw: string | undefined,
  remoteRaw: string | undefined,
): string | undefined {
  const localHas = localRaw !== undefined && localRaw !== null && localRaw !== '';
  const remoteHas = remoteRaw !== undefined && remoteRaw !== null && remoteRaw !== '';
  if (!localHas) return remoteHas ? remoteRaw : undefined;
  if (!remoteHas) return undefined; // 本機已有、備份沒有：保留本機，不用寫
  if (localRaw === remoteRaw) return undefined;
  if (ARRAY_PREF_KEYS.has(key)) return mergeArraysById(localRaw, remoteRaw);
  const localVal = parseJson<unknown>(localRaw, null);
  const remoteVal = parseJson<unknown>(remoteRaw, null);
  if (
    localVal && remoteVal && typeof localVal === 'object' && typeof remoteVal === 'object' &&
    !Array.isArray(localVal) && !Array.isArray(remoteVal)
  ) {
    return mergeObjectPref(localRaw, remoteRaw);
  }
  if (!isNonEmpty(localVal)) return remoteRaw;
  return undefined; // 純量設定：本機有值就保留本機
}

export interface PrefRestorePlan {
  /** 要寫入的 key→value */
  set: Record<string, string>;
  /** replace 模式要刪掉的本機 key（備份裡沒有的） */
  remove: string[];
}

/**
 * 算還原計畫。只處理 isBackupPrefKey 允許的 key（includeKeys 決定金鑰類）：
 * 備份裡就算混進 GitHub token 或 Drive 連線也不會被寫回。
 */
export function planPrefRestore(
  local: Record<string, string>,
  remote: Record<string, string>,
  mode: 'merge' | 'replace',
  includeKeys: boolean,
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
    const merged = mergePrefValue(key, local[key], remoteVal);
    if (merged !== undefined && merged !== local[key]) set[key] = merged;
  }
  return { set, remove };
}

// ---------------------------------------------------------------------------
// 舊備份格式偵測（進階還原用）
// ---------------------------------------------------------------------------

export type LegacyBackupKind = 'sync-envelope' | 'gdrive-legacy' | 'unknown';

/**
 * 判斷一段文字是哪種備份：新版加密信封 JSON、舊 Drive 備份（base64 blob，
 * 前 12 bytes 是 IV）、或其他。只看格式不解密。
 */
export function detectLegacyBackup(text: string): LegacyBackupKind {
  const trimmed = String(text ?? '').trim();
  if (!trimmed) return 'unknown';
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as { format?: string; ciphertext?: string };
      if (parsed && parsed.format === 'ai-company-sync' && typeof parsed.ciphertext === 'string') {
        return 'sync-envelope';
      }
    } catch {
      /* 不是 JSON，往下判斷 */
    }
    return 'unknown';
  }
  // 舊 Drive 備份是純 base64（IV + AES-GCM 密文），長度至少要有 IV+tag
  if (/^[A-Za-z0-9+/=\s]+$/.test(trimmed) && trimmed.replace(/\s+/g, '').length >= 40) {
    return 'gdrive-legacy';
  }
  return 'unknown';
}

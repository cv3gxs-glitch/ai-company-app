// 備份與同步（v0.50.57 加密跨裝置同步；v0.50.69 與 Drive 備份合併成完整備份）：
// 把長期記憶／目標／技能／排程／設定／對話與任務紀錄／模型排序釘選／
// 產物索引／供應商註冊表（以及可選的 API 金鑰）打包，gzip 壓縮後用使用者
// 自訂的密碼（passphrase）以 PBKDF2 + AES-GCM 加密，存成一個檔案放在
// GitHub repo。換手機／重裝後填同一個 repo 與密碼就能下載還原。
// 舊 Google Drive 備份已完全移除（v0.50.70），舊備份不再支援還原。
//
// 為什麼選 GitHub：App 已經有 GitHub token 流程
// （CEO／雲端腳本／編譯都在用 loadGhConn），同步直接沿用、零新設定。
// 代價是同步檔會出現在 repo 裡——但內容是加密信封（見下），
// 就算 repo 是公開的，別人也只看得到密文；上傳／下載時仍會檢查 repo
// 可見性，公開時在設定頁提醒使用者（建議用私有 repo）。
//
// 安全設計：
// - 密碼存在本機 Preferences（v0.50.71，使用者要求自動上傳跨重啟存活），
//   但永遠不進備份包、不同步到其他裝置（backupCore 排除清單）；
//   設定頁可清除。衍生金鑰不落地。
// - 每次上傳都用新的隨機 salt（16B）與 IV（12B），PBKDF2-HMAC-SHA256
//   310,000 次迭代衍生 AES-GCM-256 金鑰（WebCrypto）。
// - 信封 JSON 帶 format／version／kdf 參數，未來升級可辨識舊格式；
//   version 比本機支援的新就明確報錯，不亂猜。
// - API 金鑰由「包含金鑰」開關控制（預設開，使用者走免費服務策略；
//   加密後才上傳，設定頁有清楚標示）。GitHub token 本身永遠不進備份包
//   （新裝置自己貼一次），舊 Drive 連線殘留與訂閱狀態也不進包（見 backupCore）。
// - 大型媒體本體（dataURL／base64）不進包，只留中繼資料與產物索引；
//   紀錄頁的地端模型紀錄存在原生儲存，不在備份範圍。
// - 衝突處理：記憶／目標／技能／排程逐筆以 updatedAt 最新勝合併
//   （同 id 或同主題／同標題／同名視為同一筆），不是整包覆蓋；
//   設定（簡報／夜間整理／通知規則／雲端腳本 repo）以操作來源邊為準
//   （上傳＝本機、下載＝遠端）。被覆蓋的那邊會先存一份本機備份
//   （只留最近一份），設定頁可還原。
// - 沒有核准層（使用者一貫要求）：按了就做，錯誤用診斷紀錄＋清楚訊息。

import { recordDiag, recordError } from './diagnostics';
import {
  listMemoryEntries,
  normalizeMemoryKey,
  replaceMemoryEntries,
  type MemoryEntry,
} from './memoryProfile';
import { listGoals, normalizeGoalTitle, replaceGoals, type Goal } from './goalStore';
import { listSkills, normalizeSkillName, replaceSkills, type SkillRecord } from './skillStore';
import { listSchedules, replaceSchedules, type ScheduleRecord } from './scheduleStore';
import {
  BRIEFING_KINDS,
  loadBriefingConfigs,
  saveBriefingConfig,
  type BriefingConfig,
  type BriefingKind,
} from './briefing';
import { loadNightlyConfig, saveNightlyConfig } from './nightly';
import {
  loadNotificationConfig,
  saveNotificationConfig,
  type NotificationConfig,
} from './notifications';
import { loadCloudScriptRepo, parseRepoSlug, saveCloudScriptRepo } from './cloudScript';
import { loadCeoRepo, loadGhConn } from './ceoStore';
import { loadKeys, saveKeys, type KeyEntry } from './store';
import { Preferences } from '@capacitor/preferences';
import {
  BACKUP_LOCAL_KEYS,
  BACKUP_SIZE_WARN_BYTES,
  gunzipToText,
  gzipText,
  isBackupPrefKey,
  mergePrefValue,
  planPrefRestore,
  SYNC_PASSPHRASE_PREF_KEY,
  stripMediaFromPrefValue,
} from './backupCore';

export const SYNC_FORMAT = 'ai-company-sync';
export const SYNC_ENVELOPE_VERSION = 1;
export const SYNC_PAYLOAD_VERSION = 2;
export const SYNC_PBKDF2_ITERATIONS = 310_000;
export const SYNC_DEFAULT_PATH = 'ai-company-sync.enc.json';
export const SYNC_MIN_PASSPHRASE = 8;

const CONFIG_KEY = 'ai-company-sync-config-v1';
const BACKUP_KEY = 'ai-company-sync-backup-v1';
const API = 'https://api.github.com';
const AUTO_THROTTLE_MS = 120_000;

// ---------------------------------------------------------------------------
// 型別
// ---------------------------------------------------------------------------

/** 同步包裡的排程：不帶 nextFireAt 等揮發欄位，還原時重算 */
export type SyncSchedule = Omit<
  ScheduleRecord,
  'nextFireAt' | 'lastFiredAt' | 'lastMissedAt' | 'fireCount' | 'builtin'
>;

export interface SyncSettings {
  briefings: Record<BriefingKind, BriefingConfig>;
  nightly: { enabled: boolean; hour: number; minute: number };
  notifications: NotificationConfig;
  cloudScriptRepo: string;
}

export interface SyncPayload {
  version: number;
  exportedAt: number;
  memory: MemoryEntry[];
  goals: Goal[];
  skills: SkillRecord[];
  schedules: SyncSchedule[];
  settings: SyncSettings;
  /** 只有使用者打開「包含金鑰」才有；預設 undefined */
  keys?: KeyEntry[];
  /** v2 完整備份：Preferences 全量快照（設定／對話／任務／排序釘選…，已剝媒體、已排除 token） */
  prefs?: Record<string, string>;
  /** v2 完整備份：localStorage 索引／註冊表快照（產物索引、供應商註冊表、模型迭代狀態） */
  local?: Record<string, string>;
  /** 打包時剝除的大型媒體本體筆數 */
  strippedMedia?: number;
}

export interface SyncEnvelope {
  format: string;
  version: number;
  createdAt: number;
  kdf: { name: 'PBKDF2'; hash: 'SHA-256'; iterations: number; salt: string };
  cipher: { name: 'AES-GCM'; iv: string };
  /** v2 起明文先 gzip 再加密；舊信封沒有這個欄位＝未壓縮 */
  compression?: 'gzip';
  ciphertext: string;
}

export interface SyncConfig {
  /** owner/repo；空字串＝沿用 CEO 目前的 repo */
  repo: string;
  path: string;
  autoUpload: boolean;
  includeKeys: boolean;
  lastSyncAt: number;
  lastDirection: 'upload' | 'download' | '';
  /** 上次備份檔大小（bytes，加密後） */
  lastSizeBytes: number;
  /** 上次成功同步時的內容指紋（自動上傳偵測變更用；只是雜湊，不是內容） */
  lastFingerprint: string;
}

export const DEFAULT_SYNC_CONFIG: SyncConfig = {
  repo: '',
  path: SYNC_DEFAULT_PATH,
  autoUpload: false,
  // 預設包含金鑰（免費服務策略，完整備份換機不用重貼）；可在卡片關掉
  includeKeys: true,
  lastSyncAt: 0,
  lastDirection: '',
  lastSizeBytes: 0,
  lastFingerprint: '',
};

export type SyncErrorCode =
  | 'weak-passphrase'
  | 'no-passphrase'
  | 'wrong-passphrase'
  | 'unsupported-version'
  | 'bad-envelope'
  | 'no-token'
  | 'no-repo'
  | 'bad-path'
  | 'auth'
  | 'repo-not-found'
  | 'no-remote-file'
  | 'network'
  | 'http';

export class SyncError extends Error {
  code: SyncErrorCode;
  status?: number;
  constructor(code: SyncErrorCode, message: string, status?: number) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export interface SyncResult {
  direction: 'upload' | 'download';
  repo: string;
  path: string;
  repoPublic: boolean;
  at: number;
  counts: { memory: number; goals: number; skills: number; schedules: number; keys: number };
  /** 完整備份內容統計（v2） */
  prefsCount: number;
  strippedMedia: number;
  /** 加密後檔案大小（bytes）與是否超過警告門檻 */
  sizeBytes: number;
  sizeWarn: boolean;
  /** 被覆蓋邊的備份有沒有存好（上傳＝遠端舊包；下載＝本機舊包） */
  backupSaved: boolean;
  /** 上傳時遠端原本就有檔案（合併過） */
  remoteExisted: boolean;
}

// ---------------------------------------------------------------------------
// 設定與 session 密碼（密碼永遠不落地）
// ---------------------------------------------------------------------------

export function loadSyncConfig(): SyncConfig {
  try {
    const raw = localStorage.getItem(CONFIG_KEY);
    if (!raw) return { ...DEFAULT_SYNC_CONFIG };
    const p = JSON.parse(raw) as Partial<SyncConfig>;
    return {
      repo: typeof p.repo === 'string' ? p.repo : '',
      path: typeof p.path === 'string' && p.path.trim() ? p.path.trim() : SYNC_DEFAULT_PATH,
      autoUpload: p.autoUpload === true,
      includeKeys: p.includeKeys !== false,
      lastSyncAt: typeof p.lastSyncAt === 'number' ? p.lastSyncAt : 0,
      lastDirection: p.lastDirection === 'upload' || p.lastDirection === 'download' ? p.lastDirection : '',
      lastSizeBytes: typeof p.lastSizeBytes === 'number' ? p.lastSizeBytes : 0,
      lastFingerprint: typeof p.lastFingerprint === 'string' ? p.lastFingerprint : '',
    };
  } catch {
    return { ...DEFAULT_SYNC_CONFIG };
  }
}

export function saveSyncConfig(cfg: SyncConfig): SyncConfig {
  const clean: SyncConfig = {
    ...cfg,
    repo: cfg.repo.trim(),
    path: cfg.path.trim() || SYNC_DEFAULT_PATH,
  };
  try {
    localStorage.setItem(CONFIG_KEY, JSON.stringify(clean));
  } catch {
    /* 存不下不擋流程 */
  }
  return clean;
}

let sessionPassphrase = '';

/** 設定本次使用的密碼（同時存進本機 Preferences，讓自動上傳跨 App 重啟存活；
 * 密碼本身永遠不進備份包，見 backupCore 排除清單） */
export function setSessionPassphrase(pass: string): void {
  sessionPassphrase = pass;
  if (pass) {
    void Preferences.set({ key: SYNC_PASSPHRASE_PREF_KEY, value: pass }).catch(() => undefined);
  }
}

export function hasSessionPassphrase(): boolean {
  return sessionPassphrase.length > 0;
}

export function clearSessionPassphrase(): void {
  sessionPassphrase = '';
}

/** 讀本機儲存的備份密碼（沒有回空字串）；順便放進 session 供後續使用 */
export async function loadStoredPassphrase(): Promise<string> {
  if (sessionPassphrase) return sessionPassphrase;
  try {
    const { value } = await Preferences.get({ key: SYNC_PASSPHRASE_PREF_KEY });
    if (value) sessionPassphrase = value;
    return value || '';
  } catch {
    return '';
  }
}

/** 本機有沒有存備份密碼（設定頁狀態顯示用，不回傳密碼本身） */
export async function hasStoredPassphrase(): Promise<boolean> {
  if (sessionPassphrase) return true;
  try {
    const { value } = await Preferences.get({ key: SYNC_PASSPHRASE_PREF_KEY });
    return !!value;
  } catch {
    return false;
  }
}

/** 清除本機儲存的備份密碼（session 一併清；遠端加密檔不刪，之後自動上傳停用直到重新填密碼） */
export async function clearStoredPassphrase(): Promise<void> {
  sessionPassphrase = '';
  try {
    await Preferences.remove({ key: SYNC_PASSPHRASE_PREF_KEY });
  } catch {
    /* ignore */
  }
}

/** 清除同步設定（本機設定＋備份＋儲存的密碼；遠端加密檔不刪） */
export function clearSyncSetup(): void {
  void clearStoredPassphrase();
  try {
    localStorage.removeItem(CONFIG_KEY);
    localStorage.removeItem(BACKUP_KEY);
  } catch {
    /* ignore */
  }
}

// ---------------------------------------------------------------------------
// 本機備份（被覆蓋邊的最後一份，只留一份）
// ---------------------------------------------------------------------------

export interface SyncBackup {
  at: number;
  /** upload＝上傳前遠端的舊包；download＝下載前本機的舊包；restore＝還原備份前的本機包 */
  direction: 'upload' | 'download' | 'restore';
  payload: SyncPayload;
}

export function loadSyncBackup(): SyncBackup | null {
  try {
    const raw = localStorage.getItem(BACKUP_KEY);
    if (!raw) return null;
    const p = JSON.parse(raw) as SyncBackup;
    if (!p || typeof p.at !== 'number' || !p.payload || typeof p.payload !== 'object') return null;
    return p;
  } catch {
    return null;
  }
}

function saveSyncBackup(direction: SyncBackup['direction'], payload: SyncPayload): boolean {
  try {
    const backup: SyncBackup = { at: Date.now(), direction, payload };
    localStorage.setItem(BACKUP_KEY, JSON.stringify(backup));
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// 打包／套用
// ---------------------------------------------------------------------------

function stripSchedule(r: ScheduleRecord): SyncSchedule {
  return {
    id: r.id,
    kind: r.kind,
    title: r.title,
    prompt: r.prompt,
    recurrence: r.recurrence,
    enabled: r.enabled,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt ?? r.createdAt,
  };
}

/** Preferences 全量快照（完整備份）：排除 token／舊 Drive 殘留／訂閱，剝除大型媒體本體 */
async function snapshotPrefs(
  includeKeys: boolean,
): Promise<{ prefs: Record<string, string>; strippedMedia: number }> {
  const prefs: Record<string, string> = {};
  let strippedMedia = 0;
  try {
    const { keys } = await Preferences.keys();
    const targets = (keys || []).filter((k) => isBackupPrefKey(k, includeKeys));
    await Promise.all(
      targets.map(async (key) => {
        try {
          const { value } = await Preferences.get({ key });
          if (value === null || value === undefined) return;
          const stripped = stripMediaFromPrefValue(value);
          strippedMedia += stripped.stripped;
          prefs[key] = stripped.value;
        } catch {
          /* 單一 key 讀不到就略過 */
        }
      }),
    );
  } catch {
    /* Preferences 不可用（例如網頁預覽）就只帶結構化欄位 */
  }
  return { prefs, strippedMedia };
}

function snapshotLocal(): Record<string, string> {
  const local: Record<string, string> = {};
  try {
    for (const key of BACKUP_LOCAL_KEYS) {
      const value = localStorage.getItem(key);
      if (value !== null) local[key] = stripMediaFromPrefValue(value).value;
    }
  } catch {
    /* ignore */
  }
  return local;
}

/** 組備份包。includeKeys=false 時金鑰類完全不進包（keys 欄位與 prefs 裡的金鑰 key 都沒有）。 */
export async function buildSyncPayload(includeKeys: boolean, now: number = Date.now()): Promise<SyncPayload> {
  const nightly = loadNightlyConfig();
  const payload: SyncPayload = {
    version: SYNC_PAYLOAD_VERSION,
    exportedAt: now,
    memory: listMemoryEntries(now),
    goals: listGoals(),
    skills: listSkills(),
    schedules: listSchedules().filter((r) => !r.builtin).map(stripSchedule),
    settings: {
      briefings: loadBriefingConfigs(),
      nightly: { enabled: nightly.enabled, hour: nightly.hour, minute: nightly.minute },
      notifications: loadNotificationConfig(),
      cloudScriptRepo: await loadCloudScriptRepo(),
    },
  };
  if (includeKeys) payload.keys = await loadKeys();
  const snap = await snapshotPrefs(includeKeys);
  payload.prefs = snap.prefs;
  payload.local = snapshotLocal();
  payload.strippedMedia = snap.strippedMedia;
  return payload;
}

function countsOf(p: SyncPayload): SyncResult['counts'] {
  return {
    memory: p.memory.length,
    goals: p.goals.length,
    skills: p.skills.length,
    schedules: p.schedules.length,
    keys: p.keys?.length ?? 0,
  };
}

export type RestoreMode = 'merge' | 'overwrite';

/**
 * 把 payload 套回本機。merge（預設）：逐筆與本機現況合併（最新勝），
 * 設定以備份為準，金鑰依 id 合併。overwrite：結構化資料與 prefs 快照
 * 整包取代本機（備份沒有的本機 key 會刪）。呼叫端負責先存備份。
 */
export async function applySyncPayload(
  payload: SyncPayload,
  mode: RestoreMode = 'merge',
): Promise<SyncResult['counts']> {
  const local = await buildSyncPayload(!!payload.keys);
  const merged = mode === 'overwrite' ? payload : mergeSyncPayloads(local, payload, 'remote');
  // 先套 prefs／local 快照（設定、對話、排序釘選…），再套結構化欄位，
  // 讓結構化欄位（記憶／目標／技能／排程／金鑰）成為最終值。
  if (merged.prefs) {
    const plan = planPrefRestore(local.prefs ?? {}, merged.prefs, mode === 'overwrite' ? 'replace' : 'merge', !!payload.keys);
    for (const key of plan.remove) {
      try { await Preferences.remove({ key }); } catch { /* ignore */ }
    }
    for (const [key, value] of Object.entries(plan.set)) {
      try { await Preferences.set({ key, value }); } catch { /* ignore */ }
    }
  }
  if (merged.local) {
    try {
      for (const key of BACKUP_LOCAL_KEYS) {
        const remoteVal = merged.local[key];
        if (remoteVal === undefined) continue;
        if (mode === 'overwrite') {
          localStorage.setItem(key, remoteVal);
        } else {
          const mergedVal = mergePrefValue(key, local.local?.[key], remoteVal);
          if (mergedVal !== undefined) localStorage.setItem(key, mergedVal);
        }
      }
    } catch {
      /* ignore */
    }
  }
  replaceMemoryEntries(merged.memory);
  replaceGoals(merged.goals);
  replaceSkills(merged.skills);
  replaceSchedules(
    merged.schedules.map((s) => ({
      ...s,
      nextFireAt: null,
      fireCount: 0,
      builtin: undefined,
    })),
  );
  for (const kind of BRIEFING_KINDS) {
    saveBriefingConfig(merged.settings.briefings[kind], kind);
  }
  saveNightlyConfig({ ...merged.settings.nightly, lastRunAt: loadNightlyConfig().lastRunAt });
  saveNotificationConfig(merged.settings.notifications);
  await saveCloudScriptRepo(merged.settings.cloudScriptRepo || '');
  if (merged.keys) await saveKeys(merged.keys);
  return countsOf(merged);
}

/** 還原上次備份（與本機合併、設定以備份為準）；還原前的本機包會變成新備份。 */
export async function restoreSyncBackup(): Promise<SyncResult['counts']> {
  const backup = loadSyncBackup();
  if (!backup) throw new SyncError('no-remote-file', '還沒有同步備份可以還原。');
  const local = await buildSyncPayload(!!backup.payload.keys);
  saveSyncBackup('restore', local);
  const counts = await applySyncPayload(backup.payload);
  const cfg = loadSyncConfig();
  saveSyncConfig({ ...cfg, lastFingerprint: syncFingerprint(await buildSyncPayload(cfg.includeKeys)) });
  return counts;
}

// ---------------------------------------------------------------------------
// 合併（純函式，可測）：逐筆最新勝
// ---------------------------------------------------------------------------

function mergeItems<T>(
  local: T[],
  remote: T[],
  keysOf: (item: T) => string[],
  tsOf: (item: T) => number,
): T[] {
  const out: T[] = [];
  const indexByKey = new Map<string, number>();
  const place = (item: T, replaceIfNewer: boolean) => {
    const keys = keysOf(item).filter(Boolean);
    let idx = -1;
    for (const k of keys) {
      const found = indexByKey.get(k);
      if (found !== undefined) {
        idx = found;
        break;
      }
    }
    if (idx < 0) {
      idx = out.length;
      out.push(item);
    } else if (replaceIfNewer && tsOf(item) > tsOf(out[idx])) {
      out[idx] = item;
    }
    for (const k of keys) indexByKey.set(k, idx);
  };
  for (const item of local) place(item, true);
  for (const item of remote) place(item, true);
  return out;
}

/**
 * 合併兩包：記憶／目標／技能／排程逐筆最新勝（同 id 或同主題／標題／名稱
 * 視為同一筆，跨裝置各自建立的同主題不會變兩筆）；設定以 settingsSource
 * 那邊為準；金鑰兩邊都有才合併（同 id 以 settingsSource 邊為準），
 * 只有一邊有就用那邊的（上傳時呼叫端會先依開關決定要不要帶）。
 */
export function mergeSyncPayloads(
  local: SyncPayload,
  remote: SyncPayload,
  settingsSource: 'local' | 'remote',
): SyncPayload {
  const memory = mergeItems(
    local.memory,
    remote.memory,
    (e) => ['id:' + e.id, 'subj:' + e.category + ':' + e.status + ':' + normalizeMemoryKey(e.subject)],
    (e) => e.updatedAt || e.createdAt || 0,
  );
  const goals = mergeItems(
    local.goals,
    remote.goals,
    (g) => ['id:' + g.id, 'title:' + (g.status === 'done' ? 'done' : 'open') + ':' + normalizeGoalTitle(g.title)],
    (g) => g.updatedAt || g.createdAt || 0,
  );
  const skills = mergeItems(
    local.skills,
    remote.skills,
    (s) => ['id:' + s.id, 'name:' + normalizeSkillName(s.name)],
    (s) => s.updatedAt || s.createdAt || 0,
  );
  const schedules = mergeItems(
    local.schedules,
    remote.schedules,
    (s) => ['id:' + s.id],
    (s) => s.updatedAt || s.createdAt || 0,
  );
  let keys: KeyEntry[] | undefined;
  if (local.keys || remote.keys) {
    const byId = new Map<string, KeyEntry>();
    const first = settingsSource === 'local' ? remote.keys : local.keys;
    const winner = settingsSource === 'local' ? local.keys : remote.keys;
    for (const k of first ?? []) byId.set(k.id, k);
    for (const k of winner ?? []) byId.set(k.id, k);
    keys = [...byId.values()];
  }
  // prefs／local 快照：逐 key 合併（陣列聯集、物件逐欄位、純量以 settingsSource 邊為準）
  let prefs: Record<string, string> | undefined;
  if (local.prefs || remote.prefs) {
    const winner = settingsSource === 'local' ? local.prefs : remote.prefs;
    const loser = settingsSource === 'local' ? remote.prefs : local.prefs;
    prefs = { ...(loser ?? {}) };
    for (const [key, winnerVal] of Object.entries(winner ?? {})) {
      const mergedVal = mergePrefValue(key, winnerVal, prefs[key]);
      prefs[key] = mergedVal !== undefined ? mergedVal : winnerVal;
    }
  }
  let localSnap: Record<string, string> | undefined;
  if (local.local || remote.local) {
    const winner = settingsSource === 'local' ? local.local : remote.local;
    const loser = settingsSource === 'local' ? remote.local : local.local;
    localSnap = { ...(loser ?? {}) };
    for (const [key, winnerVal] of Object.entries(winner ?? {})) {
      const mergedVal = mergePrefValue(key, winnerVal, localSnap[key]);
      localSnap[key] = mergedVal !== undefined ? mergedVal : winnerVal;
    }
  }
  return {
    version: SYNC_PAYLOAD_VERSION,
    exportedAt: Math.max(local.exportedAt || 0, remote.exportedAt || 0),
    memory,
    goals,
    skills,
    schedules,
    settings: settingsSource === 'local' ? local.settings : remote.settings,
    ...(keys ? { keys } : {}),
    ...(prefs ? { prefs } : {}),
    ...(localSnap ? { local: localSnap } : {}),
    strippedMedia: Math.max(local.strippedMedia ?? 0, remote.strippedMedia ?? 0),
  };
}

/** 內容指紋（FNV-1a 雜湊＋長度）：只用來偵測「有沒有變」，不是安全用途 */
export function syncFingerprint(payload: SyncPayload): string {
  const { exportedAt: _ignored, ...rest } = payload;
  const text = JSON.stringify(rest);
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
  }
  return h1.toString(16) + '-' + h2.toString(16) + '-' + text.length;
}

// ---------------------------------------------------------------------------
// 加密／解密（WebCrypto：PBKDF2-SHA256 + AES-GCM-256）
// ---------------------------------------------------------------------------

function bytesToB64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function b64ToBytes(b64: string): Uint8Array {
  const binary = atob(String(b64).replace(/\s+/g, ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function deriveKey(passphrase: string, salt: Uint8Array, iterations: number): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(passphrase),
    'PBKDF2',
    false,
    ['deriveKey'],
  );
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt: salt as BufferSource, iterations },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export async function encryptSyncPayload(
  payload: SyncPayload,
  passphrase: string,
  now: number = Date.now(),
): Promise<SyncEnvelope> {
  if (!passphrase || passphrase.length < SYNC_MIN_PASSPHRASE) {
    throw new SyncError('weak-passphrase', '同步密碼至少要 ' + SYNC_MIN_PASSPHRASE + ' 個字元。');
  }
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(passphrase, salt, SYNC_PBKDF2_ITERATIONS);
  const plain = gzipText(JSON.stringify(payload));
  const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv as BufferSource }, key, plain as BufferSource);
  return {
    format: SYNC_FORMAT,
    version: SYNC_ENVELOPE_VERSION,
    createdAt: now,
    kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations: SYNC_PBKDF2_ITERATIONS, salt: bytesToB64(salt) },
    cipher: { name: 'AES-GCM', iv: bytesToB64(iv) },
    compression: 'gzip',
    ciphertext: bytesToB64(new Uint8Array(cipher)),
  };
}

function parseEnvelope(raw: unknown): SyncEnvelope {
  if (!raw || typeof raw !== 'object') {
    throw new SyncError('bad-envelope', '同步檔格式不對（不是加密信封）。');
  }
  const e = raw as Partial<SyncEnvelope>;
  if (e.format !== SYNC_FORMAT) {
    throw new SyncError('bad-envelope', '同步檔格式不對（不是 AI智能公司 的同步檔）。');
  }
  if (typeof e.version !== 'number' || e.version < 1) {
    throw new SyncError('bad-envelope', '同步檔版本欄位不對。');
  }
  if (e.version > SYNC_ENVELOPE_VERSION) {
    throw new SyncError(
      'unsupported-version',
      '同步檔是較新版本（v' + e.version + '）產生的，請先把 App 更新到最新版再同步。',
    );
  }
  const iterations = e.kdf?.iterations;
  if (
    e.kdf?.name !== 'PBKDF2' ||
    e.kdf?.hash !== 'SHA-256' ||
    typeof iterations !== 'number' ||
    iterations < 10_000 ||
    iterations > 5_000_000 ||
    typeof e.kdf?.salt !== 'string' ||
    e.cipher?.name !== 'AES-GCM' ||
    typeof e.cipher?.iv !== 'string' ||
    typeof e.ciphertext !== 'string'
  ) {
    throw new SyncError('bad-envelope', '同步檔的加密參數不完整或不支援。');
  }
  return e as SyncEnvelope;
}

function normalizePayload(raw: unknown): SyncPayload {
  if (!raw || typeof raw !== 'object') {
    throw new SyncError('bad-envelope', '解密後的同步內容格式不對。');
  }
  const p = raw as Partial<SyncPayload>;
  if (typeof p.version === 'number' && p.version > SYNC_PAYLOAD_VERSION) {
    throw new SyncError(
      'unsupported-version',
      '同步內容是較新版本（v' + p.version + '）產生的，請先把 App 更新到最新版再同步。',
    );
  }
  const settings = (p.settings ?? {}) as Partial<SyncSettings>;
  return {
    version: SYNC_PAYLOAD_VERSION,
    exportedAt: typeof p.exportedAt === 'number' ? p.exportedAt : 0,
    memory: Array.isArray(p.memory) ? p.memory : [],
    goals: Array.isArray(p.goals) ? p.goals : [],
    skills: Array.isArray(p.skills) ? p.skills : [],
    schedules: Array.isArray(p.schedules) ? p.schedules : [],
    settings: {
      briefings: settings.briefings ?? loadBriefingConfigs(),
      nightly: settings.nightly ?? { enabled: true, hour: 3, minute: 0 },
      notifications: settings.notifications ?? { enabled: true, keywords: [], apps: [] },
      cloudScriptRepo: typeof settings.cloudScriptRepo === 'string' ? settings.cloudScriptRepo : '',
    },
    ...(Array.isArray(p.keys) ? { keys: p.keys } : {}),
    ...(p.prefs && typeof p.prefs === 'object' ? { prefs: p.prefs as Record<string, string> } : {}),
    ...(p.local && typeof p.local === 'object' ? { local: p.local as Record<string, string> } : {}),
    ...(typeof p.strippedMedia === 'number' ? { strippedMedia: p.strippedMedia } : {}),
  };
}

export async function decryptSyncEnvelope(raw: unknown, passphrase: string): Promise<SyncPayload> {
  const env = parseEnvelope(raw);
  if (!passphrase) throw new SyncError('no-passphrase', '請先輸入同步密碼。');
  let plain: ArrayBuffer;
  try {
    const key = await deriveKey(passphrase, b64ToBytes(env.kdf.salt), env.kdf.iterations);
    plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: b64ToBytes(env.cipher.iv) as BufferSource },
      key,
      b64ToBytes(env.ciphertext) as BufferSource,
    );
  } catch {
    // AES-GCM 驗證失敗：密碼錯或檔案被改過，兩者無法區分，訊息講清楚
    throw new SyncError('wrong-passphrase', '同步密碼不正確（或同步檔已損壞）。請確認密碼與上傳時填的一樣。');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(gunzipToText(new Uint8Array(plain)));
  } catch {
    throw new SyncError('bad-envelope', '解密後的同步內容不是有效 JSON。');
  }
  return normalizePayload(parsed);
}

// ---------------------------------------------------------------------------
// GitHub Contents API
// ---------------------------------------------------------------------------

export function validateSyncPath(path: string): string {
  const p = String(path ?? '').trim().replace(/^\/+/, '');
  if (!p || p.includes('..') || p.includes('\\') || /[\s?#]/.test(p)) {
    throw new SyncError('bad-path', '同步檔路徑不合法（例如 ai-company-sync.enc.json）。');
  }
  return p;
}

interface SyncTarget {
  owner: string;
  repo: string;
  slug: string;
  path: string;
  token: string;
}

async function resolveTarget(cfg: SyncConfig): Promise<SyncTarget> {
  const conn = await loadGhConn();
  if (!conn.token) {
    throw new SyncError('no-token', '還沒有設定 GitHub token，請先在設定頁 GitHub 分頁貼上 token。');
  }
  const parsed = parseRepoSlug(cfg.repo) ?? parseRepoSlug(await loadCeoRepo());
  if (!parsed) {
    throw new SyncError(
      'no-repo',
      '還沒有指定同步要用的 repo：請在同步卡片填 owner/repo（建議用私有 repo），或先讓 CEO 設定目前的 repo。',
    );
  }
  return { ...parsed, path: validateSyncPath(cfg.path), token: conn.token };
}

async function ghFetch(target: SyncTarget, urlPath: string, init?: RequestInit): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(API + urlPath, {
      ...init,
      headers: {
        Authorization: 'Bearer ' + target.token,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      },
      signal: AbortSignal.timeout(30_000),
    });
  } catch (e) {
    throw new SyncError('network', '連不上 GitHub（網路問題）：' + (e instanceof Error ? e.message : String(e)));
  }
  return res;
}

async function ghError(res: Response, what: string): Promise<SyncError> {
  let detail = '';
  try {
    const body = (await res.json()) as { message?: string };
    detail = body?.message ? '：' + body.message : '';
  } catch {
    /* 沒有 JSON 內容就算了 */
  }
  if (res.status === 401 || res.status === 403) {
    return new SyncError(
      'auth',
      what + '失敗（HTTP ' + res.status + '）：GitHub token 無效或權限不足，請確認 token 有這個 repo 的 Contents 讀寫權限' + detail,
      res.status,
    );
  }
  if (res.status === 404) {
    return new SyncError(
      'repo-not-found',
      what + '失敗（HTTP 404）：找不到 repo，或 token 沒有這個 repo 的權限' + detail,
      res.status,
    );
  }
  return new SyncError('http', what + '失敗（HTTP ' + res.status + '）' + detail, res.status);
}

/** repo 是否公開（查不到就當未知、回 false，不擋同步；404 視為 repo 不存在直接報錯） */
async function fetchRepoPublic(target: SyncTarget): Promise<boolean> {
  const res = await ghFetch(target, '/repos/' + target.owner + '/' + target.repo);
  if (res.status === 404) throw await ghError(res, '檢查同步 repo');
  if (!res.ok) return false;
  try {
    const body = (await res.json()) as { private?: boolean };
    return body.private === false;
  } catch {
    return false;
  }
}

interface RemoteFile {
  sha: string;
  text: string;
}

async function fetchRemoteFile(target: SyncTarget): Promise<RemoteFile | null> {
  const res = await ghFetch(
    target,
    '/repos/' + target.owner + '/' + target.repo + '/contents/' + target.path.split('/').map(encodeURIComponent).join('/'),
  );
  if (res.status === 404) return null;
  if (!res.ok) throw await ghError(res, '讀取同步檔');
  const body = (await res.json()) as { sha?: string; content?: string; encoding?: string };
  if (typeof body.sha !== 'string' || typeof body.content !== 'string') {
    throw new SyncError('bad-envelope', 'GitHub 回傳的同步檔格式不對。');
  }
  const text = new TextDecoder().decode(b64ToBytes(body.content));
  return { sha: body.sha, text };
}

async function putRemoteFile(target: SyncTarget, text: string, sha: string | null): Promise<void> {
  const body: Record<string, string> = {
    message: 'AI智能公司 加密同步 ' + new Date().toISOString(),
    content: bytesToB64(new TextEncoder().encode(text)),
  };
  if (sha) body.sha = sha;
  const res = await ghFetch(
    target,
    '/repos/' + target.owner + '/' + target.repo + '/contents/' + target.path.split('/').map(encodeURIComponent).join('/'),
    { method: 'PUT', body: JSON.stringify(body) },
  );
  if (!res.ok) throw await ghError(res, '上傳同步檔');
}

async function requirePassphrase(): Promise<string> {
  const pass = sessionPassphrase || (await loadStoredPassphrase());
  if (!pass) {
    throw new SyncError('no-passphrase', '請先輸入備份密碼（會存在這台手機，之後自動上傳不用重填）。');
  }
  return pass;
}

function finishSync(
  cfg: SyncConfig,
  direction: 'upload' | 'download',
  fingerprint: string,
  sizeBytes = 0,
): number {
  const at = Date.now();
  saveSyncConfig({
    ...cfg,
    lastSyncAt: at,
    lastDirection: direction,
    lastFingerprint: fingerprint,
    ...(sizeBytes > 0 ? { lastSizeBytes: sizeBytes } : {}),
  });
  return at;
}

/**
 * 上傳：先讀遠端舊包（若有）解密備份＋逐筆合併（別台裝置的新資料不會被蓋掉），
 * 設定以本機為準，加密後寫回（帶 sha；衝突就重讀 sha 再試一次）。
 * 合併結果也會套回本機，讓兩邊收斂到同一份。
 */
export async function uploadSync(): Promise<SyncResult> {
  const cfg = loadSyncConfig();
  try {
    const passphrase = await requirePassphrase();
    const target = await resolveTarget(cfg);
    const repoPublic = await fetchRepoPublic(target);
    const local = await buildSyncPayload(cfg.includeKeys);
    const remoteFile = await fetchRemoteFile(target);
    let merged = local;
    let backupSaved = false;
    if (remoteFile) {
      let remotePayload: SyncPayload;
      try {
        remotePayload = await decryptSyncEnvelope(JSON.parse(remoteFile.text) as unknown, passphrase);
      } catch (e) {
        if (e instanceof SyncError && e.code === 'wrong-passphrase') {
          throw new SyncError(
            'wrong-passphrase',
            '遠端已有同步檔，但用目前密碼解不開（密碼與上傳時不同，或檔案損壞）。為避免蓋掉別台裝置的資料，這次沒有上傳；請確認密碼，或改用新的同步檔路徑。',
          );
        }
        throw e;
      }
      backupSaved = saveSyncBackup('upload', remotePayload);
      merged = mergeSyncPayloads(local, remotePayload, 'local');
      if (!cfg.includeKeys) {
        delete merged.keys;
        if (merged.prefs) {
          merged.prefs = Object.fromEntries(
            Object.entries(merged.prefs).filter(([k]) => isBackupPrefKey(k, false)),
          );
        }
      }
    }
    merged.exportedAt = Date.now();
    const envelope = await encryptSyncPayload(merged, passphrase);
    const text = JSON.stringify(envelope, null, 2);
    try {
      await putRemoteFile(target, text, remoteFile?.sha ?? null);
    } catch (e) {
      // sha 衝突（別台裝置剛上傳）：重讀 sha 再試一次，內容不變
      if (e instanceof SyncError && (e.status === 409 || e.status === 422)) {
        const fresh = await fetchRemoteFile(target);
        await putRemoteFile(target, text, fresh?.sha ?? null);
      } else {
        throw e;
      }
    }
    // 合併結果套回本機（設定以本機為準所以不會被遠端設定蓋掉）；
    // 備份槽保留剛才存的「被覆蓋的遠端舊包」，不在這裡覆寫掉
    await applySyncPayload({ ...merged, settings: local.settings });
    const sizeBytes = new TextEncoder().encode(text).length;
    const at = finishSync(cfg, 'upload', syncFingerprint(await buildSyncPayload(cfg.includeKeys)), sizeBytes);
    recordDiag({
      category: 'unknown',
      source: 'encryptedSync.upload',
      message:
        '同步上傳完成 ' + target.slug + '/' + target.path +
        (repoPublic ? '（repo 公開，內容為加密信封）' : ''),
    });
    return {
      direction: 'upload',
      repo: target.slug,
      path: target.path,
      repoPublic,
      at,
      counts: countsOf(merged),
      prefsCount: Object.keys(merged.prefs ?? {}).length,
      strippedMedia: merged.strippedMedia ?? 0,
      sizeBytes,
      sizeWarn: sizeBytes > BACKUP_SIZE_WARN_BYTES,
      backupSaved,
      remoteExisted: !!remoteFile,
    };
  } catch (e) {
    if (e instanceof SyncError && e.code === 'wrong-passphrase') {
      recordDiag({ category: 'auth', source: 'encryptedSync.upload', message: e.message });
    } else {
      recordError('encryptedSync.upload', e);
    }
    throw e;
  }
}

/**
 * 下載還原：讀遠端加密檔解密，本機現況先備份，再逐筆合併（最新勝）、
 * 設定以遠端為準套用。金鑰若包裡有會一併合併進來。
 */
export async function downloadSync(mode: RestoreMode = 'merge'): Promise<SyncResult> {
  const cfg = loadSyncConfig();
  try {
    const passphrase = await requirePassphrase();
    const target = await resolveTarget(cfg);
    const repoPublic = await fetchRepoPublic(target);
    const remoteFile = await fetchRemoteFile(target);
    if (!remoteFile) {
      throw new SyncError(
        'no-remote-file',
        '在 ' + target.slug + ' 找不到同步檔 ' + target.path + '。請先在另一台裝置按「上傳同步」，或確認 repo／路徑填對。',
      );
    }
    let remotePayload: SyncPayload;
    try {
      remotePayload = await decryptSyncEnvelope(JSON.parse(remoteFile.text) as unknown, passphrase);
    } catch (e) {
      if (e instanceof SyntaxError) {
        throw new SyncError('bad-envelope', '同步檔不是有效 JSON（可能不是同步檔，或檔案損壞）。');
      }
      throw e;
    }
    const local = await buildSyncPayload(!!remotePayload.keys);
    const backupSaved = saveSyncBackup('download', local);
    const counts = await applySyncPayload(remotePayload, mode);
    const sizeBytes = new TextEncoder().encode(remoteFile.text).length;
    const at = finishSync(cfg, 'download', syncFingerprint(await buildSyncPayload(cfg.includeKeys)), sizeBytes);
    recordDiag({
      category: 'unknown',
      source: 'encryptedSync.download',
      message: '同步下載完成 ' + target.slug + '/' + target.path,
    });
    return {
      direction: 'download',
      repo: target.slug,
      path: target.path,
      repoPublic,
      at,
      counts,
      prefsCount: Object.keys(remotePayload.prefs ?? {}).length,
      strippedMedia: remotePayload.strippedMedia ?? 0,
      sizeBytes,
      sizeWarn: sizeBytes > BACKUP_SIZE_WARN_BYTES,
      backupSaved,
      remoteExisted: true,
    };
  } catch (e) {
    if (e instanceof SyncError && e.code === 'wrong-passphrase') {
      recordDiag({ category: 'auth', source: 'encryptedSync.download', message: e.message });
    } else {
      recordError('encryptedSync.download', e);
    }
    throw e;
  }
}

// ---------------------------------------------------------------------------
// 自動上傳（App 定時呼叫）：開了開關＋本機有存密碼＋內容有變＋節流
// ---------------------------------------------------------------------------

let autoBusy = false;
let lastAutoAttemptAt = 0;

/** 回傳 true 表示這次真的觸發了上傳（成功或失敗都算嘗試過） */
export async function maybeAutoUploadSync(now: number = Date.now()): Promise<boolean> {
  if (autoBusy) return false;
  const cfg = loadSyncConfig();
  if (!cfg.autoUpload) return false;
  // v0.50.71：密碼存本機，App 重啟後自動上傳照常運作
  if (!sessionPassphrase && !(await loadStoredPassphrase())) return false;
  if (now - lastAutoAttemptAt < AUTO_THROTTLE_MS) return false;
  let fingerprint: string;
  try {
    fingerprint = syncFingerprint(await buildSyncPayload(cfg.includeKeys));
  } catch {
    return false;
  }
  if (fingerprint === cfg.lastFingerprint) return false;
  lastAutoAttemptAt = now;
  autoBusy = true;
  try {
    await uploadSync();
  } catch {
    /* 錯誤已由 uploadSync 記診斷；自動上傳失敗不打擾使用者，下次變更再試 */
  } finally {
    autoBusy = false;
  }
  return true;
}

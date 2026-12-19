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

import { recordDiag, recordError, redactSecrets } from './diagnostics';
import {
  listMemoryEntries,
  memoryIdentityKey,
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
  syncAllBriefingSchedules,
  type BriefingConfig,
  type BriefingKind,
} from './briefing';
import { loadNightlyConfig, saveNightlyConfig, syncNightlySchedule } from './nightly';
import {
  loadNotificationConfig,
  saveNotificationConfig,
  type NotificationConfig,
} from './notifications';
import { loadCloudScriptRepo, parseRepoSlug, saveCloudScriptRepo } from './cloudScript';
import { loadCeoRepo, loadGhConn, rehydrateCeo } from './ceoStore';
import { loadKeys, saveKeys, type KeyEntry } from './store';
import { Preferences } from '@capacitor/preferences';
import {
  BACKUP_SIZE_WARN_BYTES,
  gunzipToText,
  gzipText,
  isBackupLocalKey,
  isBackupPrefKey,
  mergePrefValue,
  planPrefRestore,
  stableStringify,
  stripMediaFromPrefValue,
  stripVolatileForFingerprint,
  SYNC_PASSPHRASE_PREF_KEY,
} from './backupCore';
import {
  applyTombstones,
  loadTombstones,
  mergeTombstones,
  saveTombstones,
  TOMBSTONE_STORE_KEY,
  type Tombstone,
} from './tombstoneCore';
import { dedupeKeyEntries } from './keyDedupeCore';
import { pausePersist } from './persistGuard';
import { clearCeoMemoryCache } from './ceoMemory';
import { clearModelMemoryCache } from './modelMemory';
import { rehydrateChat } from './chatStore';
import { rehydrateBrowser } from './browserStore';
import { initLocale } from './i18n';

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
  /** 刪除墓碑（v0.50.89）：刪掉的金鑰／記憶／目標／技能／排程／對話不要在別台復活 */
  tombstones?: Tombstone[];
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
  | 'apply-failed'
  | 'backup-save-failed'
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

export interface SyncBackupMeta {
  at: number;
  direction: SyncBackup['direction'];
  encrypted: boolean;
  structuredOnly: boolean;
}

interface StoredSyncBackup {
  at: number;
  direction: SyncBackup['direction'];
  /** v0.50.89 起加密信封（與遠端同步檔同一把密碼）；舊版是明文 payload */
  envelope?: SyncEnvelope;
  payload?: SyncPayload;
  structuredOnly?: boolean;
}

function readStoredBackup(): StoredSyncBackup | null {
  try {
    const raw = localStorage.getItem(BACKUP_KEY);
    if (!raw) return null;
    const p = JSON.parse(raw) as StoredSyncBackup;
    if (!p || typeof p.at !== 'number' || (!p.envelope && !p.payload)) return null;
    return p;
  } catch {
    return null;
  }
}

/** 備份槽中繼資料（UI 顯示用，不解密） */
export function loadSyncBackupMeta(): SyncBackupMeta | null {
  const stored = readStoredBackup();
  if (!stored) return null;
  return {
    at: stored.at,
    direction: stored.direction,
    encrypted: !!stored.envelope,
    structuredOnly: !!stored.structuredOnly,
  };
}

/** 讀本機備份（加密的用目前密碼解；舊明文備份相容讀取，下次存檔改加密） */
export async function loadSyncBackup(): Promise<SyncBackup | null> {
  const stored = readStoredBackup();
  if (!stored) return null;
  if (stored.payload) {
    return { at: stored.at, direction: stored.direction, payload: normalizePayload(stored.payload) };
  }
  const passphrase = sessionPassphrase || (await loadStoredPassphrase());
  if (!passphrase) {
    throw new SyncError('no-passphrase', '本機備份是加密的，請先輸入同步密碼再還原備份。');
  }
  const payload = await decryptSyncEnvelope(stored.envelope, passphrase);
  return { at: stored.at, direction: stored.direction, payload };
}

/**
 * 存本機備份槽：有密碼就用同一把密碼加密（明文金鑰／對話不落地）；
 * 沒密碼只存結構化欄位（記憶／目標／技能／排程／設定，不含 prefs／金鑰）。
 * 回傳是否存成功——失敗時呼叫端必須中止覆寫。
 */
async function saveSyncBackup(
  direction: SyncBackup['direction'],
  payload: SyncPayload,
): Promise<boolean> {
  try {
    const passphrase = sessionPassphrase || (await loadStoredPassphrase());
    let stored: StoredSyncBackup;
    if (passphrase && passphrase.length >= SYNC_MIN_PASSPHRASE) {
      stored = {
        at: Date.now(),
        direction,
        envelope: await encryptSyncPayload(payload, passphrase),
      };
    } else {
      const { prefs: _p, local: _l, keys: _k, ...structured } = payload;
      stored = { at: Date.now(), direction, payload: structured, structuredOnly: true };
    }
    localStorage.setItem(BACKUP_KEY, JSON.stringify(stored));
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// 同步 mutex：上傳／下載／還原備份／套用同一時間只跑一個，避免互相覆寫
// ---------------------------------------------------------------------------

let syncBusy = false;
let syncChain: Promise<unknown> = Promise.resolve();

export function isSyncBusy(): boolean {
  return syncBusy;
}

async function withSyncMutex<T>(fn: () => Promise<T>): Promise<T> {
  const run = syncChain.then(async () => {
    syncBusy = true;
    try {
      return await fn();
    } finally {
      syncBusy = false;
    }
  });
  syncChain = run.catch(() => undefined);
  return run;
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
          // ceoMemory／modelMemory 筆記可能混入祕密，進包前再遮蔽一次
          prefs[key] =
            key === 'ai_company_ceo_memory_v1' || key === 'ai_company_model_memory_v1'
              ? redactSecrets(stripped.value)
              : stripped.value;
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
    // 白名單註冊表掃描（含拖曳排序前綴）；沒登記的新 key 不進包
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key || !isBackupLocalKey(key)) continue;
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
  payload.tombstones = loadTombstones(now);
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

/** 還原後重建內建排程＋清 cache＋rehydrate 全部 in-memory store */
async function rehydrateAllStores(): Promise<void> {
  clearCeoMemoryCache();
  clearModelMemoryCache();
  try {
    syncAllBriefingSchedules();
  } catch {
    /* ignore */
  }
  try {
    syncNightlySchedule();
  } catch {
    /* ignore */
  }
  try {
    const scout = await import('./providerScout');
    scout.syncScoutSchedule();
  } catch {
    /* ignore */
  }
  await Promise.allSettled([rehydrateChat(), rehydrateCeo(), initLocale()]);
  try {
    rehydrateBrowser();
  } catch {
    /* ignore */
  }
  try {
    const { syncNativeSchedules } = await import('./scheduleNative');
    await syncNativeSchedules();
  } catch {
    /* ignore */
  }
  try {
    window.dispatchEvent(new CustomEvent('ai-company:sync-applied'));
  } catch {
    /* 非瀏覽器環境忽略 */
  }
}

/**
 * 把 payload 套回本機（內部版，呼叫端已持有 sync mutex）。
 * merge：逐筆與本機現況合併（最新勝＋墓碑），設定以備份為準。
 * overwrite：備份範圍內整包取代（prefs／local 白名單 key 備份沒有的刪掉、
 * 空值照寫；金鑰只有備份有帶才取代，沒帶不動本機金鑰）。
 * 套用前完整驗證；任一寫入失敗就用套用前快照 rollback 並拋出失敗報告。
 * 套用期間暫停 in-memory persist，結束後 rehydrate 全部 store，
 * 舊狀態不會把還原結果蓋回去。
 */
async function applySyncPayloadInner(
  payload: SyncPayload,
  mode: RestoreMode = 'merge',
): Promise<SyncResult['counts']> {
  const validated = validateSyncPayload(payload);
  const resume = pausePersist();
  try {
    const local = await buildSyncPayload(true);
    const merged =
      mode === 'overwrite'
        ? {
            ...validated,
            tombstones: mergeTombstones(validated.tombstones, []),
            ...(validated.keys ? { keys: dedupeKeyEntries(validated.keys).keys } : {}),
          }
        : mergeSyncPayloads(local, validated, 'remote');
    const failures: string[] = [];
    const note = (label: string, ok: boolean) => {
      if (!ok) failures.push(label);
    };
    try {
      // 先套 prefs／local 快照，再套結構化欄位（結構化成為最終值）
      if (merged.prefs || mode === 'overwrite') {
        const includeKeys = !!validated.keys;
        const plan =
          mode === 'overwrite'
            ? planPrefRestore(local.prefs ?? {}, merged.prefs ?? {}, 'replace', includeKeys)
            : {
                // merged 已是合併結果：直接寫差異，不再與本機重合併（遠端 winner 不被翻盤）
                set: Object.fromEntries(
                  Object.entries(merged.prefs ?? {}).filter(
                    ([k, v]) => isBackupPrefKey(k, includeKeys) && (local.prefs ?? {})[k] !== v,
                  ),
                ),
                remove: [] as string[],
              };
        for (const key of plan.remove) {
          try {
            await Preferences.remove({ key });
          } catch {
            note('刪除設定 ' + key, false);
          }
        }
        for (const [key, value] of Object.entries(plan.set)) {
          try {
            await Preferences.set({ key, value });
          } catch {
            note('寫入設定 ' + key, false);
          }
        }
      }
      // local 快照：merge 寫合併差異；overwrite 刪掉備份沒有的白名單 key
      try {
        const mergedLocal = merged.local ?? {};
        if (mode === 'overwrite') {
          const localKeys: string[] = [];
          for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i);
            if (k && isBackupLocalKey(k) && k !== TOMBSTONE_STORE_KEY) localKeys.push(k);
          }
          for (const key of localKeys) {
            if (!(key in mergedLocal)) localStorage.removeItem(key);
          }
        }
        for (const [key, value] of Object.entries(mergedLocal)) {
          if (!isBackupLocalKey(key) || key === TOMBSTONE_STORE_KEY) continue;
          if (local.local?.[key] !== value) localStorage.setItem(key, value);
        }
      } catch {
        note('寫入本機快照', false);
      }
      // 墓碑：merge 聯集、overwrite 以備份為準
      note(
        '寫入刪除墓碑',
        saveTombstones(
          mode === 'overwrite'
            ? (merged.tombstones ?? [])
            : mergeTombstones(local.tombstones, merged.tombstones),
        ),
      );
      note('寫入長期記憶', replaceMemoryEntries(merged.memory));
      note('寫入目標', replaceGoals(merged.goals));
      note('寫入技能', replaceSkills(merged.skills));
      note(
        '寫入排程',
        replaceSchedules(
          merged.schedules.map((s) => ({
            ...s,
            nextFireAt: null,
            fireCount: 0,
            builtin: undefined,
          })),
        ),
      );
      for (const kind of BRIEFING_KINDS) {
        saveBriefingConfig(merged.settings.briefings[kind], kind);
      }
      saveNightlyConfig({
        ...merged.settings.nightly,
        lastRunAt: loadNightlyConfig().lastRunAt,
        lastRunForDate: loadNightlyConfig().lastRunForDate,
      });
      saveNotificationConfig(merged.settings.notifications);
      await saveCloudScriptRepo(merged.settings.cloudScriptRepo || '');
      if (merged.keys) note('寫入金鑰', await saveKeys(merged.keys));
      // 設定類寫入驗證（save 函式吞錯誤時靠讀回比對發現）
      const briefingNow = loadBriefingConfigs();
      for (const kind of BRIEFING_KINDS) {
        const want = merged.settings.briefings[kind];
        const got = briefingNow[kind];
        if (got.enabled !== want.enabled || got.hour !== want.hour || got.minute !== want.minute) {
          note('寫入簡報設定', false);
        }
      }
    } catch (e) {
      failures.push(e instanceof Error ? e.message : String(e));
    }
    if (failures.length) {
      // rollback：用套用前快照整包覆寫回去（金鑰快照有帶，一併還原）
      let rollbackOk = true;
      try {
        await applySyncPayloadRollback(local);
      } catch {
        rollbackOk = false;
      }
      throw new SyncError(
        'apply-failed',
        '還原套用失敗：' + failures.slice(0, 5).join('；') +
          (rollbackOk
            ? '。已自動回復到還原前的狀態。'
            : '。自動回復也失敗，可用「還原備份」回復到覆寫前的本機備份。'),
      );
    }
    await rehydrateAllStores();
    return countsOf(merged);
  } finally {
    resume();
  }
}

/** rollback 專用：直接覆寫快照，不再驗證／不再遞迴 rollback */
async function applySyncPayloadRollback(snapshot: SyncPayload): Promise<void> {
  const resume = pausePersist();
  try {
    const plan = planPrefRestore({}, snapshot.prefs ?? {}, 'replace', true);
    // 先刪白名單現有 key 再寫快照，避免殘留
    try {
      const { keys } = await Preferences.keys();
      for (const key of keys || []) {
        if (isBackupPrefKey(key, true) && !(key in (snapshot.prefs ?? {}))) {
          await Preferences.remove({ key });
        }
      }
    } catch {
      /* ignore */
    }
    for (const [key, value] of Object.entries(plan.set)) {
      await Preferences.set({ key, value });
    }
    for (const [key, value] of Object.entries(snapshot.local ?? {})) {
      if (isBackupLocalKey(key) && key !== TOMBSTONE_STORE_KEY) {
        localStorage.setItem(key, value);
      }
    }
    saveTombstones(snapshot.tombstones ?? []);
    replaceMemoryEntries(snapshot.memory);
    replaceGoals(snapshot.goals);
    replaceSkills(snapshot.skills);
    replaceSchedules(
      snapshot.schedules.map((s) => ({ ...s, nextFireAt: null, fireCount: 0, builtin: undefined })),
    );
    for (const kind of BRIEFING_KINDS) saveBriefingConfig(snapshot.settings.briefings[kind], kind);
    saveNightlyConfig({ ...snapshot.settings.nightly, lastRunAt: loadNightlyConfig().lastRunAt });
    saveNotificationConfig(snapshot.settings.notifications);
    await saveCloudScriptRepo(snapshot.settings.cloudScriptRepo || '');
    if (snapshot.keys) await saveKeys(snapshot.keys);
    await rehydrateAllStores();
  } finally {
    resume();
  }
}

/** 把 payload 套回本機（公開版：走 sync mutex，避免與上傳／下載同時跑） */
export async function applySyncPayload(
  payload: SyncPayload,
  mode: RestoreMode = 'merge',
): Promise<SyncResult['counts']> {
  return withSyncMutex(() => applySyncPayloadInner(payload, mode));
}

/** 還原上次備份（與本機合併、設定以備份為準）；還原前的本機包會變成新備份，存失敗就中止。 */
export async function restoreSyncBackup(): Promise<SyncResult['counts']> {
  return withSyncMutex(async () => {
    const backup = await loadSyncBackup();
    if (!backup) throw new SyncError('no-remote-file', '還沒有同步備份可以還原。');
    const local = await buildSyncPayload(!!backup.payload.keys);
    if (!(await saveSyncBackup('restore', local))) {
      throw new SyncError(
        'backup-save-failed',
        '還原前的本機備份存不進去（手機空間可能不足），為避免資料遺失，這次沒有還原。',
      );
    }
    const counts = await applySyncPayloadInner(backup.payload);
    const cfg = loadSyncConfig();
    saveSyncConfig({ ...cfg, lastFingerprint: syncFingerprint(await buildSyncPayload(cfg.includeKeys)) });
    return counts;
  });
}

// ---------------------------------------------------------------------------
// 合併（純函式，可測）：逐筆最新勝
// ---------------------------------------------------------------------------

function mergeItems<T>(
  local: T[],
  remote: T[],
  keysOf: (item: T) => string[],
  tsOf: (item: T) => number,
  preferRemoteOnTie: boolean,
): T[] {
  const out: T[] = [];
  const indexByKey = new Map<string, number>();
  const place = (item: T, isRemote: boolean) => {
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
    } else {
      const curTs = tsOf(out[idx]);
      const nextTs = tsOf(item);
      if (nextTs > curTs || (nextTs === curTs && isRemote === preferRemoteOnTie)) {
        out[idx] = item;
      }
    }
    for (const k of keys) indexByKey.set(k, idx);
  };
  for (const item of local) place(item, false);
  for (const item of remote) place(item, true);
  return out;
}

/**
 * 合併兩包：記憶／目標／技能／排程逐筆最新勝（同 id 或同主題／標題／名稱
 * 視為同一筆，identity 不帶 status——完成與進行中是同一筆的狀態變化）；
 * 刪除墓碑勝過舊條目；設定以 settingsSource 那邊為準；
 * 金鑰以 updatedAt 最新勝（同時間 settingsSource 勝）並在合併後 dedupe；
 * prefs／local 逐 key 以 settingsSource 為 preferred 合併（空值清空照傳播）。
 */
export function mergeSyncPayloads(
  local: SyncPayload,
  remote: SyncPayload,
  settingsSource: 'local' | 'remote',
): SyncPayload {
  const preferRemote = settingsSource === 'remote';
  const tombstones = mergeTombstones(local.tombstones, remote.tombstones);
  const memory = applyTombstones(
    mergeItems(
      local.memory,
      remote.memory,
      (e) => ['id:' + e.id, 'subj:' + memoryIdentityKey(e.category, e.subject, e.text)],
      (e) => e.updatedAt || e.createdAt || 0,
      preferRemote,
    ),
    tombstones,
    'memory',
    (e) => e.id,
    (e) => e.updatedAt || e.createdAt || 0,
    (e) => memoryIdentityKey(e.category, e.subject, e.text),
  );
  const goals = applyTombstones(
    mergeItems(
      local.goals,
      remote.goals,
      (g) => ['id:' + g.id, 'title:' + normalizeGoalTitle(g.title)],
      (g) => g.updatedAt || g.createdAt || 0,
      preferRemote,
    ),
    tombstones,
    'goal',
    (g) => g.id,
    (g) => g.updatedAt || g.createdAt || 0,
    (g) => normalizeGoalTitle(g.title),
  );
  const skillByIdentity = new Map<string, SkillRecord[]>();
  for (const s of [...local.skills, ...remote.skills]) {
    const k = normalizeSkillName(s.name);
    skillByIdentity.set(k, [...(skillByIdentity.get(k) ?? []), s]);
  }
  const skills = applyTombstones(
    mergeItems(
      local.skills,
      remote.skills,
      (s) => ['id:' + s.id, 'name:' + normalizeSkillName(s.name)],
      (s) => s.updatedAt || s.createdAt || 0,
      preferRemote,
    ),
    tombstones,
    'skill',
    (s) => s.id,
    (s) => s.updatedAt || s.createdAt || 0,
    (s) => normalizeSkillName(s.name),
  ).map((winner) => {
    // 技能內容以最新勝，但使用次數／最後使用取兩邊 max、建立時間取 min
    const all = skillByIdentity.get(normalizeSkillName(winner.name)) ?? [winner];
    return {
      ...winner,
      usageCount: Math.max(...all.map((s) => s.usageCount || 0)),
      lastUsedAt: Math.max(...all.map((s) => s.lastUsedAt || 0)) || undefined,
      createdAt: Math.min(...all.map((s) => s.createdAt || winner.createdAt)),
    };
  });
  const schedules = applyTombstones(
    mergeItems(
      local.schedules,
      remote.schedules,
      (s) => ['id:' + s.id],
      (s) => s.updatedAt || s.createdAt || 0,
      preferRemote,
    ),
    tombstones,
    'schedule',
    (s) => s.id,
    (s) => s.updatedAt || s.createdAt || 0,
  );
  let keys: KeyEntry[] | undefined;
  if (local.keys || remote.keys) {
    const mergedKeys = mergeItems(
      local.keys ?? [],
      remote.keys ?? [],
      (k) => ['id:' + k.id],
      (k) => k.updatedAt || k.createdAt || 0,
      preferRemote,
    );
    const alive = applyTombstones(
      mergedKeys,
      tombstones,
      'key',
      (k) => k.id,
      (k) => k.updatedAt || k.createdAt || 0,
    );
    keys = dedupeKeyEntries(alive).keys;
  }
  const mergeSnap = (
    localSnap: Record<string, string> | undefined,
    remoteSnap: Record<string, string> | undefined,
  ): Record<string, string> | undefined => {
    if (!localSnap && !remoteSnap) return undefined;
    const winner = settingsSource === 'local' ? localSnap : remoteSnap;
    const loser = settingsSource === 'local' ? remoteSnap : localSnap;
    const out: Record<string, string> = { ...(loser ?? {}) };
    for (const [key, winnerVal] of Object.entries(winner ?? {})) {
      const mergedVal = mergePrefValue(key, winnerVal, out[key], tombstones);
      out[key] = mergedVal !== undefined ? mergedVal : winnerVal;
    }
    // loser 獨有的陣列 key 也要套墓碑（刪掉的對話不要從 loser 復活）
    for (const key of Object.keys(out)) {
      if (winner && key in winner) continue;
      const filtered = mergePrefValue(key, undefined, out[key], tombstones);
      if (filtered !== undefined) out[key] = filtered;
    }
    return out;
  };
  const prefs = mergeSnap(local.prefs, remote.prefs);
  const localSnap = mergeSnap(local.local, remote.local);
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
    tombstones,
  };
}

/**
 * 內容指紋（FNV-1a 雜湊＋長度）：只用來偵測「有沒有變」，不是安全用途。
 * 物件 key 遞迴排序（同內容不同順序指紋相同）、揮發欄位不計
 * （exportedAt／lastSeenAt／排程觸發狀態／排程 updatedAt 等）。
 */
export function syncFingerprint(payload: SyncPayload): string {
  const { exportedAt: _ignored, ...rest } = payload;
  const normalized = {
    ...rest,
    schedules: (rest.schedules ?? []).map((s) => {
      const { updatedAt: _u, ...keep } = s;
      return keep;
    }),
  };
  const text = stableStringify(stripVolatileForFingerprint(normalized));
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

const MEMORY_CATEGORIES_SET = new Set(['profile', 'preferences', 'people', 'commitments', 'decisions']);

/**
 * 完整驗證同步包（套用前）：結構化欄位逐筆檢查型別、設定形狀、
 * prefs／local 只能是白名單 key 的字串值。任一不合法整包拒絕並回報，
 * 不做部分套用。舊版缺欄位（prefs／local／keys／tombstones）視為沒有。
 */
export function validateSyncPayload(raw: unknown): SyncPayload {
  const issues: string[] = [];
  const fail = (msg: string) => {
    if (issues.length < 8) issues.push(msg);
  };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new SyncError('bad-envelope', '解密後的同步內容格式不對（不是物件）。');
  }
  const p = raw as Partial<SyncPayload>;
  if (typeof p.version === 'number' && p.version > SYNC_PAYLOAD_VERSION) {
    throw new SyncError(
      'unsupported-version',
      '同步內容是較新版本（v' + p.version + '）產生的，請先把 App 更新到最新版再同步。',
    );
  }
  const isNum = (v: unknown) => typeof v === 'number' && Number.isFinite(v);
  const checkArray = (name: string, v: unknown): unknown[] => {
    if (v === undefined) return [];
    if (!Array.isArray(v)) {
      fail(name + ' 不是陣列');
      return [];
    }
    return v;
  };
  const memory = checkArray('memory', p.memory);
  memory.forEach((e, i) => {
    const r = e as Record<string, unknown>;
    if (!r || typeof r !== 'object' || typeof r.id !== 'string' || !r.id ||
        !MEMORY_CATEGORIES_SET.has(String(r.category)) ||
        typeof r.subject !== 'string' || typeof r.text !== 'string' || !r.text ||
        !isNum(r.createdAt) || !isNum(r.updatedAt)) {
      fail('memory[' + i + '] 欄位不完整');
    }
  });
  const goals = checkArray('goals', p.goals);
  goals.forEach((g, i) => {
    const r = g as Record<string, unknown>;
    if (!r || typeof r !== 'object' || typeof r.id !== 'string' || !r.id ||
        typeof r.title !== 'string' || !r.title.trim() ||
        !['active', 'done', 'paused'].includes(String(r.status)) ||
        !Array.isArray(r.notes) || typeof r.nextStep !== 'string' ||
        !isNum(r.createdAt) || !isNum(r.updatedAt)) {
      fail('goals[' + i + '] 欄位不完整');
    }
  });
  const skills = checkArray('skills', p.skills);
  skills.forEach((s, i) => {
    const r = s as Record<string, unknown>;
    if (!r || typeof r !== 'object' || typeof r.id !== 'string' || !r.id ||
        typeof r.name !== 'string' || !r.name.trim() ||
        !Array.isArray(r.steps) || !r.steps.length ||
        !isNum(r.createdAt) || !isNum(r.updatedAt)) {
      fail('skills[' + i + '] 欄位不完整');
    }
  });
  const schedules = checkArray('schedules', p.schedules);
  schedules.forEach((s, i) => {
    const r = s as Record<string, unknown>;
    const rec = (r?.recurrence ?? {}) as Record<string, unknown>;
    const recOk =
      (rec.type === 'once' && isNum(rec.at)) ||
      (rec.type === 'daily' && isNum(rec.hour) && isNum(rec.minute)) ||
      (rec.type === 'weekly' && isNum(rec.weekday) && isNum(rec.hour) && isNum(rec.minute));
    if (!r || typeof r !== 'object' || typeof r.id !== 'string' || !r.id ||
        (r.kind !== 'reminder' && r.kind !== 'task') ||
        typeof r.title !== 'string' || !recOk || typeof r.enabled !== 'boolean') {
      fail('schedules[' + i + '] 欄位不完整');
    }
  });
  let keys: KeyEntry[] | undefined;
  if (p.keys !== undefined) {
    if (!Array.isArray(p.keys)) {
      fail('keys 不是陣列');
    } else {
      keys = p.keys;
      keys.forEach((k, i) => {
        const r = k as unknown as Record<string, unknown>;
        if (!r || typeof r !== 'object' || typeof r.id !== 'string' || !r.id ||
            typeof r.provider !== 'string' || typeof r.model !== 'string' ||
            typeof r.apiKey !== 'string' || typeof r.baseUrl !== 'string') {
          fail('keys[' + i + '] 欄位不完整');
        }
      });
    }
  }
  const checkSnap = (
    name: 'prefs' | 'local',
    v: unknown,
    allowed: (key: string) => boolean,
  ): Record<string, string> | undefined => {
    if (v === undefined) return undefined;
    if (!v || typeof v !== 'object' || Array.isArray(v)) {
      fail(name + ' 不是物件');
      return undefined;
    }
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(v as Record<string, unknown>)) {
      if (typeof value !== 'string') {
        fail(name + '.' + key + ' 不是字串');
        continue;
      }
      if (!allowed(key)) continue; // 非白名單 key 直接丟棄（token 等永不寫回）
      out[key] = value;
    }
    return out;
  };
  const prefs = checkSnap('prefs', p.prefs, (k) => isBackupPrefKey(k, true));
  const local = checkSnap('local', p.local, isBackupLocalKey);
  let tombstones: Tombstone[] | undefined;
  if (p.tombstones !== undefined) {
    if (!Array.isArray(p.tombstones)) {
      fail('tombstones 不是陣列');
    } else {
      tombstones = p.tombstones.filter((t) => {
        const r = t as unknown as Record<string, unknown>;
        return !!r && typeof r.kind === 'string' && typeof r.id === 'string' && isNum(r.deletedAt);
      }) as Tombstone[];
      if (tombstones.length !== p.tombstones.length) fail('tombstones 有不合法條目');
    }
  }
  const settingsRaw = (p.settings ?? {}) as Partial<SyncSettings>;
  if (p.settings !== undefined && (typeof p.settings !== 'object' || Array.isArray(p.settings))) {
    fail('settings 不是物件');
  }
  const briefingsRaw = (settingsRaw.briefings ?? {}) as Record<string, unknown>;
  const briefings = {} as Record<BriefingKind, BriefingConfig>;
  for (const kind of BRIEFING_KINDS) {
    const b = briefingsRaw[kind] as Partial<BriefingConfig> | undefined;
    if (b !== undefined && (typeof b !== 'object' || b === null ||
        typeof b.enabled !== 'boolean' || !isNum(b.hour) || !isNum(b.minute) ||
        (b.hour as number) < 0 || (b.hour as number) > 23 ||
        (b.minute as number) < 0 || (b.minute as number) > 59)) {
      fail('settings.briefings.' + kind + ' 不合法');
    }
    briefings[kind] = b && typeof b === 'object'
      ? { enabled: b.enabled === true, hour: Math.floor(b.hour ?? 8), minute: Math.floor(b.minute ?? 0) }
      : loadBriefingConfigs()[kind];
  }
  const nightlyRaw = settingsRaw.nightly;
  if (nightlyRaw !== undefined && (typeof nightlyRaw !== 'object' || nightlyRaw === null ||
      typeof nightlyRaw.enabled !== 'boolean' || !isNum(nightlyRaw.hour) || !isNum(nightlyRaw.minute))) {
    fail('settings.nightly 不合法');
  }
  const notifRaw = settingsRaw.notifications;
  if (notifRaw !== undefined && (typeof notifRaw !== 'object' || notifRaw === null ||
      typeof notifRaw.enabled !== 'boolean' ||
      !Array.isArray(notifRaw.keywords) || !Array.isArray(notifRaw.apps))) {
    fail('settings.notifications 不合法');
  }
  if (settingsRaw.cloudScriptRepo !== undefined && typeof settingsRaw.cloudScriptRepo !== 'string') {
    fail('settings.cloudScriptRepo 不合法');
  }
  if (issues.length) {
    throw new SyncError(
      'bad-envelope',
      '同步包驗證失敗，沒有套用任何資料：' + issues.join('；') + '。同步檔可能已損壞，請在另一台裝置重新上傳。',
    );
  }
  return {
    version: SYNC_PAYLOAD_VERSION,
    exportedAt: typeof p.exportedAt === 'number' ? p.exportedAt : 0,
    memory: memory as MemoryEntry[],
    goals: goals as Goal[],
    skills: skills as SkillRecord[],
    schedules: schedules as SyncSchedule[],
    settings: {
      briefings,
      nightly: nightlyRaw && typeof nightlyRaw === 'object'
        ? { enabled: nightlyRaw.enabled === true, hour: Math.floor(nightlyRaw.hour), minute: Math.floor(nightlyRaw.minute) }
        : { enabled: true, hour: 3, minute: 0 },
      notifications: notifRaw && typeof notifRaw === 'object'
        ? {
            enabled: notifRaw.enabled !== false,
            keywords: notifRaw.keywords.filter((x): x is string => typeof x === 'string'),
            apps: notifRaw.apps.filter((x): x is string => typeof x === 'string'),
          }
        : { enabled: true, keywords: [], apps: [] },
      cloudScriptRepo: typeof settingsRaw.cloudScriptRepo === 'string' ? settingsRaw.cloudScriptRepo : '',
    },
    ...(keys ? { keys } : {}),
    ...(prefs ? { prefs } : {}),
    ...(local ? { local } : {}),
    ...(typeof p.strippedMedia === 'number' ? { strippedMedia: p.strippedMedia } : {}),
    ...(tombstones ? { tombstones } : {}),
  };
}

function normalizePayload(raw: unknown): SyncPayload {
  return validateSyncPayload(raw);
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
  return withSyncMutex(uploadSyncInner);
}

async function uploadSyncInner(): Promise<SyncResult> {
  const cfg = loadSyncConfig();
  try {
    const passphrase = await requirePassphrase();
    const target = await resolveTarget(cfg);
    const repoPublic = await fetchRepoPublic(target);
    const local = await buildSyncPayload(cfg.includeKeys);
    let merged = local;
    let backupSaved = false;
    let remoteExisted = false;
    let text = '';
    // sha 衝突（別台裝置剛上傳）：重新下載遠端、重新合併再上傳，最多 3 次，
    // 絕不用舊內容直接蓋掉別台的新資料
    for (let attempt = 0; attempt < 3; attempt++) {
      const remoteFile = await fetchRemoteFile(target);
      remoteExisted = !!remoteFile;
      merged = local;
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
        backupSaved = await saveSyncBackup('upload', remotePayload);
        if (!backupSaved) {
          throw new SyncError(
            'backup-save-failed',
            '被覆蓋的遠端舊包備份存不進去（手機空間可能不足），為避免資料遺失，這次沒有上傳。',
          );
        }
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
      text = JSON.stringify(envelope, null, 2);
      try {
        await putRemoteFile(target, text, remoteFile?.sha ?? null);
        break;
      } catch (e) {
        if (e instanceof SyncError && (e.status === 409 || e.status === 422) && attempt < 2) {
          continue; // 重下載＋重合併
        }
        throw e;
      }
    }
    // 合併結果套回本機（設定以本機為準所以不會被遠端設定蓋掉）；
    // 備份槽保留剛才存的「被覆蓋的遠端舊包」，不在這裡覆寫掉
    await applySyncPayloadInner({ ...merged, settings: local.settings });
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
      remoteExisted,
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
  return withSyncMutex(() => downloadSyncInner(mode));
}

async function downloadSyncInner(mode: RestoreMode = 'merge'): Promise<SyncResult> {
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
    const backupSaved = await saveSyncBackup('download', local);
    if (!backupSaved) {
      throw new SyncError(
        'backup-save-failed',
        '還原前的本機備份存不進去（手機空間可能不足），為避免資料遺失，這次沒有還原。',
      );
    }
    const counts = await applySyncPayloadInner(remotePayload, mode);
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
  if (autoBusy || syncBusy) return false; // 手動同步進行中不插隊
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

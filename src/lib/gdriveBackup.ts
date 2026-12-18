// Google 雲端硬碟備份：把 App 所有本機資料（金鑰、設定、記憶、對話、任務、GitHub 連線）
// 用內建金鑰 AES-GCM 加密後，存到使用者 Google 雲端硬碟裡可見的「AI智能公司備份」資料夾。
// 還原時按一下就自動解密寫回，不需要使用者再輸入密碼或重填任何資料。
// 第一次使用或換手機時，只需要登入一次 Google 帳號授權雲端硬碟權限。

import { Preferences } from '@capacitor/preferences';
import { recordError } from './diagnostics';

const CONN_KEY = 'ai_company_gdrive_v1';
const META_KEY = 'ai_company_backup_meta_v1';
const BACKUP_FILE_NAME = 'ai-company-backup.enc';
const BACKUP_FOLDER_NAME = 'AI智能公司備份';
const SCOPE = 'https://www.googleapis.com/auth/drive.file openid email';
const DEVICE_CODE_URL = 'https://oauth2.googleapis.com/device/code';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const DRIVE_API = 'https://www.googleapis.com/drive/v3';
const DRIVE_UPLOAD = 'https://www.googleapis.com/upload/drive/v3';

/** 不上傳到備份、還原時也不覆蓋的本機資訊 */
const LOCAL_ONLY_PREFIXES = ['ai_company_gdrive_', 'ai_company_backup_'];
const LOCAL_ONLY_EXACT = new Set([
  'ai_company_trial_v1',
  'ai_company_paid_until_v1',
  'ai_company_dev_unlock_v1',
  'ai_company_orders_v1',
  'ai_company_last_seen_v1',
]);

export interface GdriveConn {
  clientId: string;
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  email: string;
  connectedAt: number;
}

export interface BackupMeta {
  lastBackupAt?: number;
  lastError?: string;
  fileId?: string;
  size?: number;
  prefCount?: number;
}

export interface GdriveDeviceSession {
  clientId: string;
  deviceCode: string;
  userCode: string;
  verificationUrl: string;
  intervalSec: number;
  expiresAt: number;
}

export interface BackupPayload {
  app: 'ai-company-app';
  version: 1;
  createdAt: number;
  prefs: Record<string, string>;
}

export interface BackupPreview {
  createdAt: number;
  prefCount: number;
  keyCount: number;
  chatCount: number;
  taskCount: number;
  memoryRepos: number;
  hasGithub: boolean;
  fileName: string;
  size?: number;
}

export type RestoreMode = 'replace' | 'merge';

export interface RestoreResult {
  mode: RestoreMode;
  restoredKeys: number;
  addedKeys: number;
  keptKeys: number;
}

function isBackupKey(key: string): boolean {
  if (!key.startsWith('ai_company_')) return false;
  if (LOCAL_ONLY_EXACT.has(key)) return false;
  if (LOCAL_ONLY_PREFIXES.some((p) => key.startsWith(p))) return false;
  return true;
}

function bytesToB64(bytes: Uint8Array): string {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function b64ToBytes(text: string): Uint8Array {
  const bin = atob(text.trim());
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** 固定的 App 內建金鑰材料：資料在雲端是加密的、無法直接讀，還原時 App 自動解密 */
const BUILTIN_SECRET = 'CubeLV::AI Company App::GDrive Backup::v1::2026';
const BUILTIN_SALT = 'ai-company-backup-salt-v1';

async function deriveKey(): Promise<CryptoKey> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error('這台裝置不支援加密功能，無法備份。');
  const base = await subtle.importKey('raw', new TextEncoder().encode(BUILTIN_SECRET), 'PBKDF2', false, [
    'deriveKey',
  ]);
  return await subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: new TextEncoder().encode(BUILTIN_SALT),
      iterations: 120000,
      hash: 'SHA-256',
    },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

async function encryptPayload(payload: BackupPayload): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error('這台裝置不支援加密功能，無法備份。');
  const key = await deriveKey();
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const plain = new TextEncoder().encode(JSON.stringify(payload));
  const enc = await subtle.encrypt({ name: 'AES-GCM', iv }, key, plain);
  const body = new Uint8Array(enc);
  const combined = new Uint8Array(iv.length + body.length);
  combined.set(iv, 0);
  combined.set(body, iv.length);
  return bytesToB64(combined);
}

async function decryptPayload(text: string): Promise<BackupPayload> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error('這台裝置不支援解密功能，無法還原。');
  const raw = b64ToBytes(text);
  if (raw.length < 20) throw new Error('雲端備份檔內容不完整或已損毀。');
  const iv = raw.slice(0, 12);
  const body = raw.slice(12);
  const key = await deriveKey();
  let plain: ArrayBuffer;
  try {
    plain = await subtle.decrypt({ name: 'AES-GCM', iv }, key, body);
  } catch {
    throw new Error('雲端備份檔無法解密（檔案可能損毀，或不是這個 App 產生的備份）。');
  }
  const parsed = JSON.parse(new TextDecoder().decode(plain)) as BackupPayload;
  if (!parsed || parsed.app !== 'ai-company-app' || !parsed.prefs || typeof parsed.prefs !== 'object') {
    throw new Error('雲端備份檔格式不對，無法還原。');
  }
  return parsed;
}

// ---- Google 授權（裝置流程：顯示一組代碼，手機或電腦打開 Google 網址輸入即完成） ----


/** 雲端備份的網路請求要有上限：沒有逾時的話網路卡住時備份／還原會無限等下去。
 *  一般請求 30 秒；上傳／下載備份檔給 120 秒（資料量大、網路慢時才不會誤殺）。 */
async function fetchWithTimeout(url: string, init: RequestInit | undefined, timeoutMs: number): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } catch (e) {
    if (ctrl.signal.aborted) throw new Error('Google 雲端硬碟請求逾時（timeout），請檢查網路後再試。');
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

async function postForm(url: string, form: Record<string, string>): Promise<Record<string, unknown>> {
  const res = await fetchWithTimeout(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(form).toString(),
  }, 30000);
  const text = await res.text();
  let data: Record<string, unknown> = {};
  try {
    data = JSON.parse(text) as Record<string, unknown>;
  } catch {
    data = { error: text.slice(0, 200) };
  }
  if (!res.ok && !data.error) data.error = 'HTTP ' + res.status;
  return data;
}

export async function loadGdriveConn(): Promise<GdriveConn | null> {
  try {
    const { value } = await Preferences.get({ key: CONN_KEY });
    if (!value) return null;
    const parsed = JSON.parse(value) as Partial<GdriveConn>;
    if (!parsed || !parsed.clientId || !parsed.refreshToken) return null;
    return {
      clientId: parsed.clientId,
      accessToken: parsed.accessToken || '',
      refreshToken: parsed.refreshToken,
      expiresAt: parsed.expiresAt || 0,
      email: parsed.email || '',
      connectedAt: parsed.connectedAt || Date.now(),
    };
  } catch {
    return null;
  }
}

async function saveGdriveConn(conn: GdriveConn): Promise<void> {
  await Preferences.set({ key: CONN_KEY, value: JSON.stringify(conn) });
}

export async function clearGdriveConn(): Promise<void> {
  await Preferences.remove({ key: CONN_KEY });
}

export async function loadBackupMeta(): Promise<BackupMeta> {
  try {
    const { value } = await Preferences.get({ key: META_KEY });
    if (!value) return {};
    const parsed = JSON.parse(value) as BackupMeta;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

async function saveBackupMeta(meta: BackupMeta): Promise<void> {
  try {
    await Preferences.set({ key: META_KEY, value: JSON.stringify(meta) });
  } catch {
    /* ignore */
  }
}

export async function startGdriveDeviceAuth(clientIdRaw: string): Promise<GdriveDeviceSession> {
  const clientId = clientIdRaw.trim();
  if (!clientId) throw new Error('請先填入 Google OAuth 用戶端 ID。');
  const data = await postForm(DEVICE_CODE_URL, { client_id: clientId, scope: SCOPE });
  if (data.error) {
    const err = String(data.error_description || data.error);
    throw new Error('無法開始 Google 授權：' + err);
  }
  const deviceCode = String(data.device_code || '');
  const userCode = String(data.user_code || '');
  const verificationUrl = String(data.verification_url || data.verification_uri || 'https://www.google.com/device');
  const intervalSec = Math.max(5, Number(data.interval || 5));
  const expiresIn = Math.max(60, Number(data.expires_in || 1800));
  if (!deviceCode || !userCode) throw new Error('Google 沒有回傳授權代碼，請稍後再試。');
  return {
    clientId,
    deviceCode,
    userCode,
    verificationUrl,
    intervalSec,
    expiresAt: Date.now() + expiresIn * 1000,
  };
}

export interface PollAuthResult {
  status: 'pending' | 'slow_down' | 'connected' | 'error';
  message?: string;
  conn?: GdriveConn;
}

export async function pollGdriveDeviceAuth(session: GdriveDeviceSession): Promise<PollAuthResult> {
  if (Date.now() > session.expiresAt) return { status: 'error', message: '授權代碼已過期，請重新產生一次。' };
  const data = await postForm(TOKEN_URL, {
    client_id: session.clientId,
    device_code: session.deviceCode,
    grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
  });
  const err = data.error ? String(data.error) : '';
  if (err === 'authorization_pending') return { status: 'pending' };
  if (err === 'slow_down') return { status: 'slow_down' };
  if (err) {
    const desc = String(data.error_description || err);
    return { status: 'error', message: desc };
  }
  const accessToken = String(data.access_token || '');
  if (!accessToken) return { status: 'pending' };
  const refreshToken = String(data.refresh_token || '');
  if (!refreshToken) {
    return { status: 'error', message: 'Google 沒有回傳續期授權，請移除授權後重新連接一次。' };
  }
  const expiresIn = Number(data.expires_in || 3600);
  let email = '';
  try {
    const ui = await fetchWithTimeout('https://www.googleapis.com/oauth2/v3/userinfo', {
      headers: { Authorization: 'Bearer ' + accessToken },
    }, 30000);
    if (ui.ok) {
      const info = (await ui.json()) as { email?: string };
      email = info.email || '';
    }
  } catch {
    email = '';
  }
  const conn: GdriveConn = {
    clientId: session.clientId,
    accessToken,
    refreshToken,
    expiresAt: Date.now() + expiresIn * 1000,
    email,
    connectedAt: Date.now(),
  };
  await saveGdriveConn(conn);
  return { status: 'connected', conn };
}

async function getAccessToken(conn: GdriveConn): Promise<string> {
  if (conn.accessToken && conn.expiresAt > Date.now() + 60 * 1000) return conn.accessToken;
  const data = await postForm(TOKEN_URL, {
    client_id: conn.clientId,
    refresh_token: conn.refreshToken,
    grant_type: 'refresh_token',
  });
  const accessToken = String(data.access_token || '');
  if (!accessToken || data.error) {
    const desc = String(data.error_description || data.error || '沒有取得新的授權');
    throw new Error('Google 雲端硬碟授權已失效，請到設定分頁重新連接：' + desc);
  }
  const next: GdriveConn = {
    ...conn,
    accessToken,
    expiresAt: Date.now() + Number(data.expires_in || 3600) * 1000,
    ...(data.refresh_token ? { refreshToken: String(data.refresh_token) } : {}),
  };
  await saveGdriveConn(next);
  return accessToken;
}

interface DriveFile {
  id: string;
  name?: string;
  modifiedTime?: string;
  size?: string;
}

async function driveJson<T>(token: string, url: string, init?: RequestInit, timeoutMs = 30000): Promise<T> {
  const res = await fetchWithTimeout(url, {
    ...init,
    headers: {
      Authorization: 'Bearer ' + token,
      ...(init?.headers || {}),
    },
  }, timeoutMs);
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok) {
    const obj = (data || {}) as { error?: { message?: string } | string };
    const msg =
      typeof obj.error === 'string'
        ? obj.error
        : obj.error?.message || text.slice(0, 200) || 'HTTP ' + res.status;
    throw new Error('Google 雲端硬碟操作失敗：' + msg);
  }
  return data as T;
}

async function ensureBackupFolder(token: string): Promise<string> {
  const q = `name = '${BACKUP_FOLDER_NAME}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`;
  const found = await driveJson<{ files?: DriveFile[] }>(
    token,
    `${DRIVE_API}/files?q=${encodeURIComponent(q)}&spaces=drive&fields=${encodeURIComponent('files(id,name)')}`,
  );
  if (found.files && found.files.length > 0) return found.files[0].id;
  const created = await driveJson<DriveFile>(token, `${DRIVE_API}/files?fields=${encodeURIComponent('id,name')}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: BACKUP_FOLDER_NAME, mimeType: 'application/vnd.google-apps.folder' }),
  });
  if (!created?.id) throw new Error('無法在 Google 雲端硬碟建立備份資料夾。');
  return created.id;
}

async function findBackupFile(token: string, folderId: string): Promise<DriveFile | null> {
  const q = `'${folderId}' in parents and name = '${BACKUP_FILE_NAME}' and trashed = false`;
  const found = await driveJson<{ files?: DriveFile[] }>(
    token,
    `${DRIVE_API}/files?q=${encodeURIComponent(q)}&spaces=drive&fields=${encodeURIComponent('files(id,name,modifiedTime,size)')}`,
  );
  return found.files && found.files.length > 0 ? found.files[0] : null;
}

async function snapshotPrefs(): Promise<Record<string, string>> {
  const { keys } = await Preferences.keys();
  const targets = (keys || []).filter(isBackupKey);
  const out: Record<string, string> = {};
  await Promise.all(
    targets.map(async (key) => {
      try {
        const { value } = await Preferences.get({ key });
        if (value !== null && value !== undefined) out[key] = value;
      } catch {
        /* 單一 key 讀不到就略過 */
      }
    }),
  );
  return out;
}

export async function backupToGdrive(): Promise<{ at: number; size: number; prefCount: number }> {
  const conn = await loadGdriveConn();
  if (!conn) throw new Error('尚未連接 Google 雲端硬碟。');
  const meta = await loadBackupMeta();
  try {
    const token = await getAccessToken(conn);
    const prefs = await snapshotPrefs();
    const payload: BackupPayload = {
      app: 'ai-company-app',
      version: 1,
      createdAt: Date.now(),
      prefs,
    };
    const encText = await encryptPayload(payload);
    const folderId = await ensureBackupFolder(token);
    const existing = await findBackupFile(token, folderId);
    let file: DriveFile;
    if (existing) {
      file = await driveJson<DriveFile>(
        token,
        `${DRIVE_UPLOAD}/files/${existing.id}?uploadType=media&fields=${encodeURIComponent('id,name,modifiedTime,size')}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: encText,
        },
        120000,
      );
    } else {
      const created = await driveJson<DriveFile>(
        token,
        `${DRIVE_API}/files?fields=${encodeURIComponent('id,name')}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: BACKUP_FILE_NAME, parents: [folderId] }),
        },
      );
      if (!created?.id) throw new Error('無法在雲端硬碟建立備份檔。');
      file = await driveJson<DriveFile>(
        token,
        `${DRIVE_UPLOAD}/files/${created.id}?uploadType=media&fields=${encodeURIComponent('id,name,modifiedTime,size')}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: encText,
        },
        120000,
      );
    }
    const size = Number(file?.size || encText.length);
    const nextMeta: BackupMeta = {
      lastBackupAt: payload.createdAt,
      lastError: undefined,
      fileId: file?.id || existing?.id,
      size,
      prefCount: Object.keys(prefs).length,
    };
    await saveBackupMeta(nextMeta);
    return { at: payload.createdAt, size, prefCount: Object.keys(prefs).length };
  } catch (e) {
    recordError('gdrive.backup', e);
    const msg = e instanceof Error ? e.message : String(e);
    await saveBackupMeta({ ...meta, lastError: msg });
    throw e;
  }
}

let pendingRemote: { payload: BackupPayload; fileName: string; size?: number } | null = null;

export async function previewGdriveRestore(): Promise<BackupPreview> {
  const conn = await loadGdriveConn();
  if (!conn) throw new Error('尚未連接 Google 雲端硬碟。');
  const token = await getAccessToken(conn);
  const folderId = await ensureBackupFolder(token);
  const file = await findBackupFile(token, folderId);
  if (!file) throw new Error('雲端硬碟的「' + BACKUP_FOLDER_NAME + '」資料夾裡還沒有備份，請先備份一次。');
  const res = await fetchWithTimeout(`${DRIVE_API}/files/${file.id}?alt=media`, {
    headers: { Authorization: 'Bearer ' + token },
  }, 120000);
  if (!res.ok) {
    const t = await res.text();
    throw new Error('下載雲端備份失敗：' + (t.slice(0, 160) || 'HTTP ' + res.status));
  }
  const text = await res.text();
  const payload = await decryptPayload(text);
  pendingRemote = { payload, fileName: BACKUP_FILE_NAME, size: Number(file.size || text.length) };
  const prefs = payload.prefs;
  let keyCount = 0;
  let chatCount = 0;
  let taskCount = 0;
  let memoryRepos = 0;
  try {
    const keysRaw = prefs['ai_company_keys_v1'];
    if (keysRaw) {
      const arr = JSON.parse(keysRaw);
      if (Array.isArray(arr)) keyCount = arr.length;
    }
  } catch {
    /* ignore */
  }
  try {
    const chatRaw = prefs['ai_company_ceo_chat_v1'];
    if (chatRaw) {
      const arr = JSON.parse(chatRaw);
      if (Array.isArray(arr)) chatCount = arr.length;
    }
  } catch {
    /* ignore */
  }
  try {
    const tasksRaw = prefs['ai_company_ceo_tasks_v1'];
    if (tasksRaw) {
      const arr = JSON.parse(tasksRaw);
      if (Array.isArray(arr)) taskCount = arr.length;
    }
  } catch {
    /* ignore */
  }
  try {
    const memRaw = prefs['ai_company_ceo_memory_v1'];
    if (memRaw) {
      const obj = JSON.parse(memRaw);
      if (obj && typeof obj === 'object') memoryRepos = Object.keys(obj).length;
    }
  } catch {
    /* ignore */
  }
  return {
    createdAt: payload.createdAt,
    prefCount: Object.keys(prefs).length,
    keyCount,
    chatCount,
    taskCount,
    memoryRepos,
    hasGithub: !!(prefs['ai_company_gh_token_v1'] || '').trim(),
    fileName: BACKUP_FILE_NAME,
    size: pendingRemote.size,
  };
}

function parseJson<T>(raw: string | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    const v = JSON.parse(raw);
    return (v === null || v === undefined ? fallback : v) as T;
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

function mergeArraysById(localRaw: string | undefined, remoteRaw: string | undefined): string | undefined {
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
    } else {
      // 同一筆取較新的；時間一樣保留本機
      if (timeOf(item) >= timeOf(prev)) map.set(k, item);
    }
  });
  const merged = order.map((k) => map.get(k)).filter(Boolean) as Array<Record<string, unknown>>;
  return JSON.stringify(merged);
}

function mergeRepoMemories(localRaw: string | undefined, remoteRaw: string | undefined): string | undefined {
  const local = parseJson<Record<string, Record<string, unknown>>>(localRaw, {});
  const remote = parseJson<Record<string, Record<string, unknown>>>(remoteRaw, {});
  if (!isNonEmpty(local)) return remoteRaw;
  if (!isNonEmpty(remote)) return localRaw;
  const out: Record<string, Record<string, unknown>> = { ...remote };
  const uniq = (a: unknown, b: unknown): string[] => {
    const arr = [...(Array.isArray(a) ? (a as string[]) : []), ...(Array.isArray(b) ? (b as string[]) : [])];
    return Array.from(new Set(arr.filter(Boolean)));
  };
  for (const [repo, lm] of Object.entries(local)) {
    const rm = out[repo];
    if (!rm) {
      out[repo] = lm;
      continue;
    }
    const merged: Record<string, unknown> = {
      ...rm,
      ...lm,
      notes: uniq(rm.notes, lm.notes),
      conventions: uniq(rm.conventions, lm.conventions),
      history: uniq(rm.history, lm.history),
    };
    if (lm.lastSummary && !rm.lastSummary) merged.lastSummary = lm.lastSummary;
    if (rm.projectMap || lm.projectMap) {
      const lt = Number((lm.projectMap as { updatedAt?: number } | undefined)?.updatedAt || 0);
      const rt = Number((rm.projectMap as { updatedAt?: number } | undefined)?.updatedAt || 0);
      merged.projectMap = lt >= rt ? lm.projectMap : rm.projectMap;
    }
    out[repo] = merged;
  }
  return JSON.stringify(out);
}

function mergeSimpleObject(localRaw: string | undefined, remoteRaw: string | undefined): string | undefined {
  const local = parseJson<Record<string, unknown>>(localRaw, {});
  const remote = parseJson<Record<string, unknown>>(remoteRaw, {});
  if (!local || typeof local !== 'object' || Array.isArray(local)) return isNonEmpty(localRaw) ? localRaw : remoteRaw;
  if (!remote || typeof remote !== 'object' || Array.isArray(remote)) return isNonEmpty(localRaw) ? localRaw : remoteRaw;
  const out: Record<string, unknown> = { ...remote };
  for (const [k, v] of Object.entries(local)) {
    if (isNonEmpty(v) || !(k in out)) out[k] = v;
  }
  return JSON.stringify(out);
}

function mergeModelMemory(localRaw: string | undefined, remoteRaw: string | undefined): string | undefined {
  const local = parseJson<Record<string, Record<string, unknown>>>(localRaw, {});
  const remote = parseJson<Record<string, Record<string, unknown>>>(remoteRaw, {});
  if (!isNonEmpty(local)) return remoteRaw;
  if (!isNonEmpty(remote)) return localRaw;
  const out: Record<string, unknown> = { ...remote };
  for (const [k, lv] of Object.entries(local)) {
    const rv = out[k] as Record<string, unknown> | undefined;
    if (!rv || typeof rv !== 'object') {
      out[k] = lv;
      continue;
    }
    const merged = { ...rv, ...lv };
    const ls = Number(lv.successCount || 0);
    const rs = Number(rv.successCount || 0);
    const lf = Number(lv.failureCount || 0);
    const rf = Number(rv.failureCount || 0);
    merged.successCount = Math.max(ls, rs);
    merged.failureCount = Math.max(lf, rf);
    merged.rules = Array.from(
      new Set([
        ...(Array.isArray(lv.rules) ? (lv.rules as string[]) : []),
        ...(Array.isArray(rv.rules) ? (rv.rules as string[]) : []),
      ]),
    );
    const ll = Number(lv.lastUsedAt || 0);
    const rl = Number(rv.lastUsedAt || 0);
    merged.lastUsedAt = Math.max(ll, rl) || undefined;
    const lUpdated = Number(lv.updatedAt || 0);
    const rUpdated = Number(rv.updatedAt || 0);
    if (lUpdated || rUpdated) merged.updatedAt = Math.max(lUpdated, rUpdated);
    out[k] = merged;
  }
  return JSON.stringify(out);
}

function mergePrefValue(key: string, localRaw: string | undefined, remoteRaw: string | undefined): string | undefined {
  const localHas = localRaw !== undefined && localRaw !== null && localRaw !== '';
  const remoteHas = remoteRaw !== undefined && remoteRaw !== null && remoteRaw !== '';
  if (!localHas) return remoteHas ? remoteRaw : localRaw;
  if (!remoteHas) return localRaw;
  if (key === 'ai_company_ceo_chat_v1' || key === 'ai_company_chat_v1') {
    return mergeArraysById(localRaw, remoteRaw);
  }
  if (key === 'ai_company_ceo_tasks_v1' || key === 'ai_company_ceo_groups_v1' || key === 'ai_company_keys_v1') {
    return mergeArraysById(localRaw, remoteRaw);
  }
  if (key === 'ai_company_ceo_memory_v1') return mergeRepoMemories(localRaw, remoteRaw);
  if (key === 'ai_company_model_memory_v1') return mergeModelMemory(localRaw, remoteRaw);
  if (key === 'ai_company_settings_v1') return mergeSimpleObject(localRaw, remoteRaw);
  // 其他：本機有內容就保留本機，空的才用備份補
  const localVal = parseJson<unknown>(localRaw, localRaw);
  if (!isNonEmpty(localVal)) return remoteRaw;
  return localRaw;
}

export async function applyGdriveRestore(mode: RestoreMode): Promise<RestoreResult> {
  if (!pendingRemote) throw new Error('請先按「從雲端還原」讀取備份摘要。');
  const payload = pendingRemote.payload;
  const remotePrefs = payload.prefs || {};
  let restoredKeys = 0;
  let addedKeys = 0;
  let keptKeys = 0;

  if (mode === 'replace') {
    const { keys } = await Preferences.keys();
    const localKeys = (keys || []).filter((k) => isBackupKey(k));
    for (const key of localKeys) {
      if (!(key in remotePrefs)) {
        await Preferences.remove({ key });
        keptKeys += 0;
      }
    }
    for (const [key, value] of Object.entries(remotePrefs)) {
      if (!isBackupKey(key)) continue;
      await Preferences.set({ key, value });
      restoredKeys += 1;
    }
  } else {
    const { keys } = await Preferences.keys();
    const localKeySet = new Set(keys || []);
    const allKeys = new Set<string>([...Object.keys(remotePrefs), ...Array.from(localKeySet)]);
    for (const key of allKeys) {
      if (!isBackupKey(key)) continue;
      const remoteVal = remotePrefs[key];
      let localVal: string | undefined;
      if (localKeySet.has(key)) {
        try {
          const r = await Preferences.get({ key });
          localVal = r.value ?? undefined;
        } catch {
          localVal = undefined;
        }
      }
      if (localVal === undefined || localVal === null || localVal === '') {
        if (remoteVal !== undefined && remoteVal !== null && remoteVal !== '') {
          await Preferences.set({ key, value: remoteVal });
          addedKeys += 1;
        }
        continue;
      }
      if (remoteVal === undefined || remoteVal === null || remoteVal === '') {
        keptKeys += 1;
        continue;
      }
      const merged = mergePrefValue(key, localVal, remoteVal);
      if (merged !== undefined && merged !== localVal) {
        await Preferences.set({ key, value: merged });
        restoredKeys += 1;
      } else {
        keptKeys += 1;
      }
    }
  }
  pendingRemote = null;
  // 記憶體快取（專案記憶等）要先重載才算真的還原：由呼叫畫面重新載入 App
  return { mode, restoredKeys, addedKeys, keptKeys };
}

// ---- 每次任務結束後自動備份（去抖，失敗不影響任務） ----

let autoTimer: number | null = null;
let autoRunning = false;

export function scheduleAutoBackup(delayMs = 1500): void {
  if (typeof window === 'undefined') return;
  if (autoTimer) window.clearTimeout(autoTimer);
  autoTimer = window.setTimeout(() => {
    autoTimer = null;
    void (async () => {
      if (autoRunning) {
        // 上一輪還在備份：等它結束後再備份最新的資料
        scheduleAutoBackup(3000);
        return;
      }
      try {
        const conn = await loadGdriveConn();
        if (!conn) return;
        autoRunning = true;
        await backupToGdrive();
      } catch {
        /* 自動備份失敗只記在 meta，不打擾使用者 */
      } finally {
        autoRunning = false;
      }
    })();
  }, delayMs);
}

/** 給除錯或測試用：清掉尚未套用的下載備份 */
export function clearPendingGdriveRestore(): void {
  pendingRemote = null;
}

// 手機通知監聽（v0.50.55）：Android NotificationListenerService 把其他 App 的通知
// 存進本機（上限 200 則、驗證碼遮蔽、排除本 App），CEO 用 read_notifications 讀取；
// 重要通知規則（關鍵字／App）命中時原生端跳摘要通知（去重＋節流，App 關著也有效）。
// 紀錄只存手機本機、不上傳；設定頁可關閉與清除。iOS／網頁沒有對應 API，工具會明說不支援。
// 遮蔽／比對／節流純函式與原生 NotificationStore.java 是同一套規則，改一邊要改另一邊。

import { registerPlugin } from '@capacitor/core';
import { recordDiag, redactSecrets } from './diagnostics';
import { backupCorruptValue } from './storageCore';
import { isAndroidNative } from './scheduleNative';

export interface PhoneNotification {
  /** StatusBarNotification key（原生端去重用，舊紀錄沒有） */
  key?: string;
  package: string;
  appName: string;
  title: string;
  text: string;
  postedAt: number;
}

export interface NotificationConfig {
  enabled: boolean;
  keywords: string[];
  apps: string[];
}

export interface NotificationStatus {
  supported: boolean;
  accessGranted: boolean;
  enabled: boolean;
  count: number;
}

interface NotificationsNativePlugin {
  getStatus(): Promise<{ supported: boolean; accessGranted: boolean; enabled: boolean; count: number }>;
  openListenerSettings(): Promise<{ ok: boolean }>;
  getNotifications(): Promise<{ items: PhoneNotification[]; accessGranted: boolean }>;
  clearNotifications(): Promise<{ ok: boolean }>;
  setConfig(options: NotificationConfig): Promise<{ ok: boolean }>;
}

const NotificationsNative = registerPlugin<NotificationsNativePlugin>('Notifications');

const CONFIG_KEY = 'ai-company-notification-config-v1';
export const MAX_NOTIFICATIONS = 200;

export function loadNotificationConfig(): NotificationConfig {
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(CONFIG_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<NotificationConfig>;
      return {
        enabled: parsed.enabled !== false,
        keywords: Array.isArray(parsed.keywords) ? parsed.keywords.filter((s) => typeof s === 'string') : [],
        apps: Array.isArray(parsed.apps) ? parsed.apps.filter((s) => typeof s === 'string') : [],
      };
    }
  } catch {
    if (raw) backupCorruptValue(CONFIG_KEY, raw);
  }
  return { enabled: true, keywords: [], apps: [] };
}

/** 存設定並同步給原生端（listener 在 App 關著時照原生 prefs 運作） */
export function saveNotificationConfig(cfg: NotificationConfig): NotificationConfig {
  const clean: NotificationConfig = {
    enabled: cfg.enabled,
    keywords: cfg.keywords.map((s) => s.trim()).filter(Boolean).slice(0, 50),
    apps: cfg.apps.map((s) => s.trim()).filter(Boolean).slice(0, 50),
  };
  try {
    localStorage.setItem(CONFIG_KEY, JSON.stringify(clean));
  } catch {
    /* 存不下不擋流程 */
  }
  void syncNotificationConfig(clean);
  return clean;
}

export async function syncNotificationConfig(cfg?: NotificationConfig): Promise<void> {
  if (!isAndroidNative()) return;
  try {
    await NotificationsNative.setConfig(cfg ?? loadNotificationConfig());
  } catch (e) {
    recordDiag({
      category: 'native',
      source: 'notifications.syncConfig',
      message: '通知規則同步失敗：' + (e instanceof Error ? e.message : String(e)).slice(0, 160),
    });
  }
}

export async function notificationStatus(): Promise<NotificationStatus> {
  if (!isAndroidNative()) {
    return { supported: false, accessGranted: false, enabled: loadNotificationConfig().enabled, count: 0 };
  }
  try {
    const s = await NotificationsNative.getStatus();
    return { supported: true, accessGranted: !!s.accessGranted, enabled: !!s.enabled, count: s.count ?? 0 };
  } catch {
    return { supported: true, accessGranted: false, enabled: loadNotificationConfig().enabled, count: 0 };
  }
}

/** 跳系統「通知存取」設定頁（授權只能使用者手動開） */
export async function openNotificationAccessSettings(): Promise<boolean> {
  if (!isAndroidNative()) return false;
  try {
    const r = await NotificationsNative.openListenerSettings();
    return !!r.ok;
  } catch {
    return false;
  }
}

export async function listPhoneNotifications(): Promise<{ items: PhoneNotification[]; accessGranted: boolean }> {
  if (!isAndroidNative()) return { items: [], accessGranted: false };
  try {
    const r = await NotificationsNative.getNotifications();
    const items = Array.isArray(r.items) ? r.items : [];
    const seenKeys = new Set<string>();
    const deduped = items
      .filter((it) => it && typeof it.postedAt === 'number')
      .filter((it) => {
        if (!it.key) return true;
        if (seenKeys.has(it.key)) return false;
        seenKeys.add(it.key);
        return true;
      })
      .map((it) => ({
        ...it,
        title: maskNotificationText(it.title || ''),
        text: maskNotificationText(it.text || ''),
      }));
    return {
      items: deduped.slice(0, MAX_NOTIFICATIONS),
      accessGranted: !!r.accessGranted,
    };
  } catch (e) {
    recordDiag({
      category: 'native',
      source: 'notifications.list',
      message: '讀通知紀錄失敗：' + (e instanceof Error ? e.message : String(e)).slice(0, 160),
    });
    return { items: [], accessGranted: false };
  }
}

export async function clearPhoneNotifications(): Promise<void> {
  if (!isAndroidNative()) return;
  try {
    await NotificationsNative.clearNotifications();
  } catch {
    /* 清除失敗不擋流程 */
  }
}

// ---------- 純函式（與 NotificationStore.java 同規則，可單元測試） ----------

/** 遮蔽驗證碼與長數字串（卡號／帳號類）；一般金額、時間盡量保留 */
export function maskNotificationText(s: string): string {
  if (!s) return '';
  return redactSecrets(
    s
      .replace(
        /(驗證碼|验证码|認證碼|认证码|動態密碼|一次性密碼|otp|one[- ]?time (?:code|password)|verification code|security code|passcode|pin\s*碼)([^0-9A-Za-z]{0,12})([0-9A-Za-z]{4,8})/gi,
        '$1$2******',
      )
      .replace(/(密碼|password|passwd)\s*(?:是|為|:|：|=)\s*\S+/gi, '$1 [已遮蔽]')
      .replace(/[0-9][0-9 \-]{11,}[0-9]/g, '************')
      .replace(/\b[0-9]{6}\b/g, '******'),
  );
}

/** 重要規則：關鍵字命中標題／內容，或 App 名稱／package 命中清單（不分大小寫、子字串） */
export function matchesImportantRule(
  item: Pick<PhoneNotification, 'package' | 'appName' | 'title' | 'text'>,
  cfg: Pick<NotificationConfig, 'keywords' | 'apps'>,
): boolean {
  const hay = (item.title + '\n' + item.text).toLowerCase();
  for (const kw of cfg.keywords) {
    const k = kw.trim().toLowerCase();
    if (k && hay.includes(k)) return true;
  }
  const pkg = item.package.toLowerCase();
  const app = item.appName.toLowerCase();
  for (const a of cfg.apps) {
    const needle = a.trim().toLowerCase();
    if (needle && (pkg.includes(needle) || app.includes(needle))) return true;
  }
  return false;
}

export interface AlertState {
  /** 已提醒時間（epoch ms），只留最近一小時 */
  times: number[];
  /** 去重鍵 -> 上次提醒時間 */
  hashes: Record<string, number>;
}

export const ALERT_DEDUPE_WINDOW_MS = 30 * 60 * 1000;
export const ALERT_MIN_INTERVAL_MS = 60 * 1000;
export const ALERT_MAX_PER_HOUR = 6;

export function alertHash(item: Pick<PhoneNotification, 'package' | 'title' | 'text'>): string {
  return item.package + '|' + item.title + '|' + item.text;
}

/** 去重＋節流判定（純函式版；原生端 claimAlert 同規則）。通過回傳新狀態，否則 null */
export function claimAlert(state: AlertState, hash: string, now: number): AlertState | null {
  const lastSame = state.hashes[hash] ?? 0;
  if (now - lastSame < ALERT_DEDUPE_WINDOW_MS) return null;
  const kept = state.times.filter((t) => now - t < 60 * 60 * 1000);
  if (kept.length >= ALERT_MAX_PER_HOUR) return null;
  const lastAny = kept.length ? Math.max(...kept) : 0;
  if (lastAny > 0 && now - lastAny < ALERT_MIN_INTERVAL_MS) return null;
  const hashes: Record<string, number> = {};
  for (const [k, v] of Object.entries(state.hashes)) {
    if (now - v < ALERT_DEDUPE_WINDOW_MS) hashes[k] = v;
  }
  hashes[hash] = now;
  return { times: [...kept, now], hashes };
}

export interface NotificationFilter {
  app?: string;
  keyword?: string;
  hours?: number;
  limit?: number;
}

export function filterNotifications(
  items: PhoneNotification[],
  filter: NotificationFilter,
  now: number = Date.now(),
): PhoneNotification[] {
  const app = (filter.app ?? '').trim().toLowerCase();
  const keyword = (filter.keyword ?? '').trim().toLowerCase();
  const hours = filter.hours && filter.hours > 0 ? filter.hours : 0;
  const limit = Math.max(1, Math.min(MAX_NOTIFICATIONS, filter.limit ?? 30));
  return items
    .filter((it) => {
      if (hours && now - it.postedAt > hours * 60 * 60 * 1000) return false;
      if (app && !it.appName.toLowerCase().includes(app) && !it.package.toLowerCase().includes(app)) {
        return false;
      }
      if (keyword && !(it.title + '\n' + it.text).toLowerCase().includes(keyword)) return false;
      return true;
    })
    .slice()
    .sort((a, b) => b.postedAt - a.postedAt)
    .slice(0, limit);
}

// ---------- CEO 工具 ----------

export async function toolReadNotifications(args: Record<string, unknown>): Promise<string> {
  if (!isAndroidNative()) {
    return '讀手機通知只有 Android App 能用（iOS／網頁沒有通知監聽 API）。';
  }
  await syncNotificationConfig();
  const cfg = loadNotificationConfig();
  if (!cfg.enabled) {
    return '通知記錄目前是關閉的。請使用者到「設定 → App」分頁的「手機通知」卡片開啟記錄。';
  }
  const { items, accessGranted } = await listPhoneNotifications();
  if (!accessGranted) {
    return (
      '還沒有授予「通知存取」權限，所以讀不到其他 App 的通知。' +
      '請使用者到「設定 → App」分頁的「手機通知」卡片，點「開啟通知存取設定」，' +
      '在系統設定裡找到本 App 並開啟（只要做一次）。'
    );
  }
  const filtered = filterNotifications(items, {
    app: String(args.app ?? ''),
    keyword: String(args.keyword ?? args.query ?? ''),
    hours: Number(args.hours ?? 0) || 0,
    limit: Number(args.limit ?? 30) || 30,
  });
  if (!filtered.length) {
    return items.length
      ? '目前存了 ' + items.length + ' 則通知，但沒有符合條件的。放寬 app／keyword／hours 再試。'
      : '目前還沒有存到任何通知。授權剛開啟的話，要等其他 App 有新通知進來才會開始記錄。';
  }
  return filtered
    .map(
      (it) =>
        '- [' + new Date(it.postedAt).toLocaleString() + '] ' + it.appName +
        (matchesImportantRule(it, cfg) ? '（重要）' : '') +
        '：' + (it.title || '(無標題)') +
        (it.text ? ' — ' + it.text : ''),
    )
    .join('\n');
}

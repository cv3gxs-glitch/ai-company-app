// 排程原生橋接（v0.50.52）：Android 走 SchedulePlugin（AlarmManager 精確鬧鐘＋通知），
// iOS／網頁沒有原生實作，優雅降級為「App 開著時定時檢查＋下次開啟浮現錯過」
// （iOS 之後要做需加 UNUserNotificationCenter 外掛，這裡先留同介面）。
// 所有呼叫失敗都吞掉記診斷，排程資料本身在 scheduleStore，不因原生失敗遺失。

import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import { recordDiag } from './diagnostics';
import { listSchedules, type ScheduleRecord } from './scheduleStore';
import { isPersistPaused } from './persistGuard';

export interface NativeScheduleItem {
  id: string;
  kind: 'reminder' | 'task';
  title: string;
  text: string;
  triggerAt: number;
  /** 週期資訊讓原生端在 App 關著時也能自己推進下一次（daily/weekly） */
  recurrenceType: 'once' | 'daily' | 'weekly';
  hour: number;
  minute: number;
  weekday: number;
}

export interface PendingFire {
  id: string;
  kind: 'reminder' | 'task';
  title: string;
  text: string;
  firedAt: number;
  missed: boolean;
}

interface SchedulePlugin {
  syncSchedules(options: { items: NativeScheduleItem[] }): Promise<{ ok: boolean; exact: boolean }>;
  cancelSchedule(options: { id: string }): Promise<{ ok: boolean }>;
  getPendingFires(): Promise<{ fires: PendingFire[] }>;
  ackPendingFires(options: { keys: string[] }): Promise<{ ok: boolean }>;
  clearPendingFires(): Promise<{ ok: boolean }>;
  getStatus(): Promise<{ exactAlarm: boolean; notifications: boolean; sdk: number }>;
  requestNotificationPermission(): Promise<{ ok: boolean }>;
  openExactAlarmSettings(): Promise<{ ok: boolean }>;
  getLaunchSchedule(): Promise<{ id: string }>;
  addListener(
    eventName: 'scheduleFired',
    listener: (data: PendingFire) => void,
  ): Promise<PluginListenerHandle>;
}

const ScheduleNative = registerPlugin<SchedulePlugin>('Schedule');

export function isAndroidNative(): boolean {
  return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
}

/** iOS／網頁：沒有原生鬧鐘，UI 要顯示降級說明 */
export function hasNativeAlarms(): boolean {
  return isAndroidNative();
}

function toNativeItem(rec: ScheduleRecord): NativeScheduleItem | null {
  if (!rec.enabled || rec.nextFireAt === null) return null;
  const r = rec.recurrence;
  return {
    id: rec.id,
    kind: rec.kind,
    title: rec.kind === 'task' ? '排程任務：' + rec.title : rec.title,
    text:
      rec.builtin === 'briefing'
        ? '☀️ 今日晨報準備中：行事曆、承諾、目標與通知摘要，點開看完整簡報。'
        : rec.builtin === 'briefing-afternoon'
          ? '🌤️ 午間簡報準備中：接下來的行程、承諾、目標與通知摘要，點開看完整簡報。'
          : rec.builtin === 'briefing-evening'
            ? '🌆 晚間簡報準備中：今天回顧、承諾、目標與通知摘要，點開看完整簡報。'
            : rec.builtin === 'nightly'
              ? '🌙 夜間整理完成中：記憶整理與自檢報告，早上會附在簡報裡。'
              : rec.kind === 'task'
                ? (rec.prompt ?? rec.title).slice(0, 300)
                : rec.title,
    triggerAt: rec.nextFireAt,
    recurrenceType: r.type,
    hour: r.type === 'once' ? -1 : r.hour,
    minute: r.type === 'once' ? -1 : r.minute,
    weekday: r.type === 'weekly' ? r.weekday : -1,
  };
}

/** 把目前所有啟用中的排程整批同步給原生端（原生端以此為準重設鬧鐘＋存檔供開機重註冊） */
export async function syncNativeSchedules(): Promise<void> {
  if (!isAndroidNative() || isPersistPaused()) return;
  try {
    const items = listSchedules()
      .map(toNativeItem)
      .filter((x): x is NativeScheduleItem => !!x);
    const res = await ScheduleNative.syncSchedules({ items });
    if (!res.exact) {
      recordDiag({
        category: 'native',
        source: 'scheduleNative.sync',
        message: '精確鬧鐘權限未開，提醒可能延遲（已用非精確鬧鐘備援）',
      });
    }
  } catch (e) {
    recordDiag({
      category: 'native',
      source: 'scheduleNative.sync',
      message: '原生鬧鐘同步失敗：' + (e instanceof Error ? e.message : String(e)).slice(0, 160),
    });
  }
}

export async function cancelNativeSchedule(id: string): Promise<void> {
  if (!isAndroidNative()) return;
  try {
    await ScheduleNative.cancelSchedule({ id });
  } catch {
    /* 整批 sync 也會清掉，單筆失敗可忽略 */
  }
}

/**
 * 原生端累積的觸發事件（App 關著時觸發的）：先 peek 不清除，
 * 處理成功後 ackPendingFires 才移除（處理中被殺掉下次還會再送）。
 */
export async function drainPendingFires(): Promise<PendingFire[]> {
  if (!isAndroidNative()) return [];
  try {
    const { fires } = await ScheduleNative.getPendingFires();
    return Array.isArray(fires) ? fires : [];
  } catch {
    return [];
  }
}

export function pendingFireKey(fire: PendingFire): string {
  return fire.id + '@' + fire.firedAt;
}

/** 處理完的 pending fires 確認移除（未 ack 的保留，下次開啟重送） */
export async function ackPendingFires(fires: PendingFire[]): Promise<void> {
  if (!isAndroidNative() || !fires.length) return;
  try {
    await ScheduleNative.ackPendingFires({ keys: fires.map(pendingFireKey) });
  } catch {
    /* ack 失敗下次會重送，runtime 有 handledFireKeys 去重 */
  }
}

export async function scheduleNativeStatus(): Promise<{
  exactAlarm: boolean;
  notifications: boolean;
} | null> {
  if (!isAndroidNative()) return null;
  try {
    const s = await ScheduleNative.getStatus();
    return { exactAlarm: !!s.exactAlarm, notifications: !!s.notifications };
  } catch {
    return null;
  }
}

export async function requestSchedulePermissions(): Promise<void> {
  if (!isAndroidNative()) return;
  try {
    await ScheduleNative.requestNotificationPermission();
  } catch {
    /* 使用者不給也能存排程，只是收不到通知 */
  }
}

export async function openExactAlarmSettings(): Promise<void> {
  if (!isAndroidNative()) return;
  try {
    await ScheduleNative.openExactAlarmSettings();
  } catch {
    /* ignore */
  }
}

/** 點通知開啟 App 時帶的排程 id（沒有回空字串） */
export async function launchScheduleId(): Promise<string> {
  if (!isAndroidNative()) return '';
  try {
    const r = await ScheduleNative.getLaunchSchedule();
    return r.id || '';
  } catch {
    return '';
  }
}

export function onNativeScheduleFired(cb: (fire: PendingFire) => void): void {
  if (!isAndroidNative()) return;
  void ScheduleNative.addListener('scheduleFired', cb).catch(() => undefined);
}

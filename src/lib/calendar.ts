// 手機行事曆（v0.50.53）：Android 走 Calendar Provider（CalendarPlugin.java），
// 直接讀寫手機行事曆——Google 帳號同步進來的行事曆也在內，不用 OAuth 登入。
// iOS／網頁沒有原生實作：工具回覆會明說不支援，晨報則照跑只是沒有行事曆段落。
// 時間一律手機本地時區；全天事件依 Android 慣例以 UTC 午夜儲存（EVENT_TIMEZONE=UTC），
// 這一層負責本地日期 ↔ UTC 午夜的換算，顯示時全天事件只看 UTC 日期。
// 建立事件前先查衝突：有重疊照建但在結果註明；完全重複（同標題同時間）不重複建。

import { registerPlugin } from '@capacitor/core';
import { recordDiag } from './diagnostics';
import { isAndroidNative } from './scheduleNative';

export interface CalendarEvent {
  id: string;
  /** 原生 event_id（重複事件每一場相同，id 欄位同值；新版原生另外回傳） */
  eventId?: string;
  /** 重複規則（原生回傳時才有） */
  rrule?: string;
  title: string;
  /** epoch ms；全天事件為 UTC 午夜 */
  begin: number;
  end: number;
  allDay: boolean;
  location?: string;
  description?: string;
  calendarName?: string;
}

export interface CalendarPermission {
  /** 是否有原生行事曆（Android） */
  supported: boolean;
  read: boolean;
  write: boolean;
}

interface CalendarNativePlugin {
  getPermissionStatus(): Promise<{ read: boolean; write: boolean; sdk: number }>;
  requestCalendarPermission(): Promise<{ read: boolean; write: boolean }>;
  openAppSettings(): Promise<{ ok: boolean }>;
  listEvents(options: {
    fromMs: number;
    toMs: number;
    limit: number;
  }): Promise<{ ok: boolean; error?: string; events: CalendarEvent[] }>;
  createEvent(options: {
    title: string;
    beginMs: number;
    endMs: number;
    allDay: boolean;
    location: string;
    description: string;
    rrule: string;
    timezone: string;
  }): Promise<{ ok: boolean; error?: string; id?: string; calendarName?: string }>;
}

const CalendarNative = registerPlugin<CalendarNativePlugin>('Calendar');

export function deviceTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Taipei';
  } catch {
    return 'Asia/Taipei';
  }
}

export async function calendarPermissionStatus(): Promise<CalendarPermission> {
  if (!isAndroidNative()) return { supported: false, read: false, write: false };
  try {
    const s = await CalendarNative.getPermissionStatus();
    return { supported: true, read: !!s.read, write: !!s.write };
  } catch {
    return { supported: true, read: false, write: false };
  }
}

/** 跳系統權限對話框（READ+WRITE_CALENDAR 一起要）；回傳要完之後的狀態 */
export async function requestCalendarPermission(): Promise<CalendarPermission> {
  if (!isAndroidNative()) return { supported: false, read: false, write: false };
  try {
    const s = await CalendarNative.requestCalendarPermission();
    return { supported: true, read: !!s.read, write: !!s.write };
  } catch {
    return calendarPermissionStatus();
  }
}

/** 權限被拒且不再跳對話框時，帶使用者去 App 系統設定頁手動開 */
export async function openCalendarAppSettings(): Promise<void> {
  if (!isAndroidNative()) return;
  try {
    await CalendarNative.openAppSettings();
  } catch {
    /* ignore */
  }
}

// ---------------------------------------------------------------------------
// 純函式：時間解析／格式化／衝突偵測（可測）
// ---------------------------------------------------------------------------

export interface ParsedEventTime {
  ms: number;
  /** 只給日期（YYYY-MM-DD）視為全天，ms 為該日 UTC 午夜 */
  dateOnly: boolean;
}

/** 解析事件時間：epoch ms／秒、"YYYY-MM-DD HH:mm"（本地）、ISO、"YYYY-MM-DD"（全天） */
export function parseEventTime(v: unknown): ParsedEventTime | null {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
    return { ms: v < 10_000_000_000 ? v * 1000 : v, dateOnly: false };
  }
  const s = String(v ?? '').trim();
  if (!s) return null;
  const dateOnly = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (dateOnly) {
    const [y, mo, da] = [Number(dateOnly[1]), Number(dateOnly[2]), Number(dateOnly[3])];
    const ms = Date.UTC(y, mo - 1, da);
    const check = new Date(ms);
    // 日期有效性：2026-02-30 會被正規化成 3 月，逐欄比對擋掉
    if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== da) {
      return null;
    }
    return { ms, dateOnly: true };
  }
  const local = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (local) {
    const [y, mo, da, h, mi, se] = [
      Number(local[1]), Number(local[2]), Number(local[3]),
      Number(local[4]), Number(local[5]), Number(local[6] ?? 0),
    ];
    const d = new Date(y, mo - 1, da, h, mi, se);
    if (
      d.getFullYear() !== y || d.getMonth() !== mo - 1 || d.getDate() !== da ||
      d.getHours() !== h || d.getMinutes() !== mi || d.getSeconds() !== se
    ) return null;
    return { ms: d.getTime(), dateOnly: false };
  }
  // ISO 字串先驗證日期欄位有效性（Date.parse 對 2026-02-30 的行為各引擎不一）
  const isoDate = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (isoDate) {
    const [y, mo, da] = [Number(isoDate[1]), Number(isoDate[2]), Number(isoDate[3])];
    const check = new Date(Date.UTC(y, mo - 1, da));
    if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== da) {
      return null;
    }
  }
  const parsed = Date.parse(s);
  return Number.isNaN(parsed) ? null : { ms: parsed, dateOnly: false };
}

/** 本地某日的 UTC 午夜（全天事件儲存格式） */
export function allDayMsForLocalDate(d: Date): number {
  return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
}

const DAY_MS = 86_400_000;

export interface ParsedCreateEvent {
  title: string;
  begin: number;
  end: number;
  allDay: boolean;
  location: string;
  description: string;
  /** RFC5545 RRULE（不含 "RRULE:" 前綴），空字串＝不重複 */
  rrule: string;
}

const RRULE_FREQ: Record<string, string> = {
  daily: 'DAILY',
  every_day: 'DAILY',
  每天: 'DAILY',
  weekly: 'WEEKLY',
  every_week: 'WEEKLY',
  每週: 'WEEKLY',
  monthly: 'MONTHLY',
  每月: 'MONTHLY',
  yearly: 'YEARLY',
  annually: 'YEARLY',
  每年: 'YEARLY',
};

/** recurrence/count/until → RRULE 字串；無法辨識回 error */
export function buildRrule(args: Record<string, unknown>): { rrule: string } | { error: string } {
  const type = String(args.recurrence ?? args.repeat ?? '').trim().toLowerCase();
  if (!type || type === 'none' || type === 'once') return { rrule: '' };
  const freq = RRULE_FREQ[type];
  if (!freq) {
    return { error: 'recurrence 只支援 daily／weekly／monthly／yearly（或省略＝不重複）。' };
  }
  const parts = ['FREQ=' + freq];
  const interval = Number(args.interval);
  if (Number.isFinite(interval) && interval > 1) parts.push('INTERVAL=' + Math.floor(interval));
  const count = Number(args.count);
  if (Number.isFinite(count) && count > 0) {
    parts.push('COUNT=' + Math.floor(count));
  } else if (args.until !== undefined) {
    const until = parseEventTime(args.until);
    if (!until) return { error: 'until 時間看不懂，請用 "2026-12-31" 或 "2026-12-31 23:59"。' };
    // RRULE UNTIL 用 UTC 基本格式 YYYYMMDDTHHMMSSZ
    const d = new Date(until.dateOnly ? until.ms + DAY_MS - 1000 : until.ms);
    const p = (n: number) => String(n).padStart(2, '0');
    parts.push(
      'UNTIL=' +
        d.getUTCFullYear() + p(d.getUTCMonth() + 1) + p(d.getUTCDate()) +
        'T' + p(d.getUTCHours()) + p(d.getUTCMinutes()) + p(d.getUTCSeconds()) + 'Z',
    );
  }
  return { rrule: parts.join(';') };
}

/**
 * 解析 create_event 參數：
 * title 必填；start（或 at/begin）"2026-12-19 14:00" 或全天 "2026-12-19"；
 * end 省略：一般事件 +1 小時、全天 +1 天；duration_minutes 可代替 end；
 * all_day:true 時 start 只取日期部分。過去的時間不擋（補登行事曆是合理需求）。
 */
export function parseCreateEventArgs(
  args: Record<string, unknown>,
): ParsedCreateEvent | { error: string } {
  const a = args || {};
  const title = String(a.title ?? a.text ?? a.name ?? '').trim();
  if (!title) return { error: '缺少 title（事件標題）。' };
  const startRaw = a.start ?? a.at ?? a.begin ?? a.datetime;
  const start = parseEventTime(startRaw);
  if (!start) {
    return {
      error:
        '缺少或看不懂 start。請給 "2026-12-19 14:00"（手機本地時間），全天事件給 "2026-12-19"。',
    };
  }
  const allDay = a.all_day === true || a.allDay === true || start.dateOnly;
  let begin: number;
  let end: number;
  if (allDay) {
    begin = start.dateOnly ? start.ms : allDayMsForLocalDate(new Date(start.ms));
    const endParsed = parseEventTime(a.end);
    if (endParsed) {
      // 全天 end 為「不含當天」的隔日 UTC 午夜；使用者給同一天視為一天
      const endDay = endParsed.dateOnly
        ? endParsed.ms
        : allDayMsForLocalDate(new Date(endParsed.ms));
      end = endDay > begin ? endDay : begin + DAY_MS;
    } else {
      const days = Number(a.duration_days);
      end = begin + (Number.isFinite(days) && days >= 1 ? Math.floor(days) : 1) * DAY_MS;
    }
  } else {
    begin = start.ms;
    const endParsed = parseEventTime(a.end);
    const durationMin = Number(a.duration_minutes ?? a.duration);
    if (endParsed && !endParsed.dateOnly) {
      end = endParsed.ms;
    } else if (Number.isFinite(durationMin) && durationMin > 0) {
      end = begin + Math.round(durationMin) * 60_000;
    } else {
      end = begin + 60 * 60_000;
    }
    if (end <= begin) return { error: 'end 必須晚於 start。' };
  }
  const rr = buildRrule(a);
  if ('error' in rr) return rr;
  return {
    title: title.slice(0, 200),
    begin,
    end,
    allDay,
    location: String(a.location ?? '').trim().slice(0, 200),
    description: String(a.description ?? a.notes ?? '').trim().slice(0, 1000),
    rrule: rr.rrule,
  };
}

export interface ParsedListRange {
  fromMs: number;
  toMs: number;
  limit: number;
}

/**
 * 解析 list_events 參數：from/to（或 start/end）、date（看某一天）、
 * days（從今天起幾天，預設 7）。都沒給＝今天起 7 天。
 */
export function parseListEventsArgs(
  args: Record<string, unknown>,
  now: number = Date.now(),
): ParsedListRange | { error: string } {
  const a = args || {};
  const limitRaw = Number(a.limit);
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(200, Math.floor(limitRaw)) : 100;
  const todayStart = new Date(now);
  todayStart.setHours(0, 0, 0, 0);
  if (a.date !== undefined) {
    const d = parseEventTime(a.date);
    if (!d) return { error: 'date 看不懂，請用 "2026-12-19"。' };
    const local = d.dateOnly
      ? new Date(new Date(d.ms).getUTCFullYear(), new Date(d.ms).getUTCMonth(), new Date(d.ms).getUTCDate())
      : new Date(d.ms);
    local.setHours(0, 0, 0, 0);
    return { fromMs: local.getTime(), toMs: local.getTime() + DAY_MS, limit };
  }
  const from = parseEventTime(a.from ?? a.start);
  const to = parseEventTime(a.to ?? a.end);
  if (from || to) {
    const fromMs = from ? (from.dateOnly ? localMidnightOfUtcDate(from.ms) : from.ms) : todayStart.getTime();
    const toMs = to
      ? to.dateOnly
        ? localMidnightOfUtcDate(to.ms) + DAY_MS
        : to.ms
      : fromMs + 7 * DAY_MS;
    if (toMs <= fromMs) return { error: 'to 必須晚於 from。' };
    return { fromMs, toMs, limit };
  }
  const daysRaw = Number(a.days);
  const days = Number.isFinite(daysRaw) && daysRaw > 0 ? Math.min(366, Math.floor(daysRaw)) : 7;
  return { fromMs: todayStart.getTime(), toMs: todayStart.getTime() + days * DAY_MS, limit };
}

/** UTC 午夜 epoch → 同一日期的本地午夜 epoch（全天查詢範圍換算） */
export function localMidnightOfUtcDate(utcMs: number): number {
  const d = new Date(utcMs);
  return new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()).getTime();
}

/** 事件的有效區間（本地 epoch）：全天事件把 UTC 午夜換成本地午夜起訖 */
export function eventLocalRange(e: CalendarEvent): { begin: number; end: number } {
  if (!e.allDay) return { begin: e.begin, end: e.end };
  return { begin: localMidnightOfUtcDate(e.begin), end: localMidnightOfUtcDate(e.end) };
}

/** 與 [begin,end) 重疊的事件（全天事件以本地日期區間判定） */
export function findConflicts(
  events: CalendarEvent[],
  begin: number,
  end: number,
  allDay: boolean,
): CalendarEvent[] {
  const b = allDay ? localMidnightOfUtcDate(begin) : begin;
  const en = allDay ? localMidnightOfUtcDate(end) : end;
  return events.filter((e) => {
    const r = eventLocalRange(e);
    return r.begin < en && b < r.end;
  });
}

function normalizeTitle(s: string): string {
  return s.trim().toLowerCase().replace(/\s+/g, ' ');
}

/**
 * 完全重複：同標題（正規化）＋同起訖＋同全天屬性；
 * 建立重複事件時還要 rrule 相同（或既有事件本身就是重複事件的某一場，
 * 以 event_id 判定同一事件只算一次），避免把單次事件誤判成重複事件已存在、
 * 或同一重複事件被建兩次。
 */
export function findExactDuplicate(
  events: CalendarEvent[],
  ev: ParsedCreateEvent,
): CalendarEvent | null {
  const matches = events.filter(
    (e) =>
      e.allDay === ev.allDay &&
      e.begin === ev.begin &&
      e.end === ev.end &&
      normalizeTitle(e.title) === normalizeTitle(ev.title),
  );
  if (!matches.length) return null;
  if (!ev.rrule) return matches[0];
  return (
    matches.find((e) => (e.rrule || '').toUpperCase() === ev.rrule.toUpperCase()) ||
    // 原生沒回 rrule 時：同 event_id 的多場展開代表既有的是重複事件，視為已存在
    matches.find(
      (e) =>
        e.eventId &&
        events.some((other) => other !== e && other.eventId === e.eventId),
    ) ||
    null
  );
}

/** 展開清單去重：同 event_id＋同起訖的場次只留一筆（Instances 偶爾重複回傳） */
export function dedupeCalendarEvents(events: CalendarEvent[]): CalendarEvent[] {
  const seen = new Set<string>();
  return events.filter((e) => {
    const key = (e.eventId || e.id) + '|' + e.begin + '|' + e.end;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function hhmm(d: Date): string {
  return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
}

function ymdLocal(d: Date): string {
  return (
    d.getFullYear() + '-' +
    String(d.getMonth() + 1).padStart(2, '0') + '-' +
    String(d.getDate()).padStart(2, '0')
  );
}

/** 事件時間的人看得懂描述：全天只顯示日期，一般事件顯示本地日期時間區間 */
export function formatEventWhen(e: Pick<CalendarEvent, 'begin' | 'end' | 'allDay'>): string {
  if (e.allDay) {
    const start = new Date(e.begin);
    const startStr =
      start.getUTCFullYear() + '-' +
      String(start.getUTCMonth() + 1).padStart(2, '0') + '-' +
      String(start.getUTCDate()).padStart(2, '0');
    const days = Math.round((e.end - e.begin) / DAY_MS);
    return days > 1 ? startStr + ' 起全天（' + days + ' 天）' : startStr + ' 全天';
  }
  const b = new Date(e.begin);
  const en = new Date(e.end);
  if (ymdLocal(b) === ymdLocal(en)) {
    return ymdLocal(b) + ' ' + hhmm(b) + '–' + hhmm(en);
  }
  return ymdLocal(b) + ' ' + hhmm(b) + ' – ' + ymdLocal(en) + ' ' + hhmm(en);
}

export function formatEventLine(e: CalendarEvent): string {
  return (
    '- ' + formatEventWhen(e) + '｜' + (e.title || '（無標題）') +
    (e.location ? '｜地點：' + e.location : '') +
    (e.calendarName ? '｜行事曆：' + e.calendarName : '')
  );
}

// ---------------------------------------------------------------------------
// 原生呼叫（權限處理與工具文字）
// ---------------------------------------------------------------------------

export type ListEventsResult =
  | { status: 'ok'; events: CalendarEvent[] }
  | { status: 'unsupported' }
  | { status: 'no-permission' }
  | { status: 'error'; message: string };

/**
 * 列事件。requestPermission=true（工具路徑）時缺權限會跳系統對話框；
 * false（晨報路徑）只查狀態不打擾使用者。
 */
export async function listCalendarEvents(
  fromMs: number,
  toMs: number,
  limit = 100,
  requestPermission = true,
): Promise<ListEventsResult> {
  if (!isAndroidNative()) return { status: 'unsupported' };
  try {
    let perm = await calendarPermissionStatus();
    if (!perm.read && requestPermission) perm = await requestCalendarPermission();
    if (!perm.read) return { status: 'no-permission' };
    const res = await CalendarNative.listEvents({ fromMs, toMs, limit });
    if (!res.ok) {
      if (res.error === 'permission') return { status: 'no-permission' };
      return { status: 'error', message: res.error || 'unknown' };
    }
    const events = dedupeCalendarEvents(
      (Array.isArray(res.events) ? res.events : []).filter(
        (e) => e && typeof e.begin === 'number',
      ),
    ).sort((x, y) => x.begin - y.begin);
    return { status: 'ok', events };
  } catch (e) {
    recordDiag({
      category: 'native',
      source: 'calendar.list',
      message: '行事曆讀取失敗：' + (e instanceof Error ? e.message : String(e)).slice(0, 160),
    });
    return { status: 'error', message: e instanceof Error ? e.message : String(e) };
  }
}

const UNSUPPORTED_TEXT =
  '這個環境沒有手機行事曆（iOS／網頁尚未支援）：行事曆功能目前只有 Android App 能用。' +
  '可以改用 schedule_reminder 設定提醒。';
const NO_PERMISSION_TEXT =
  '還沒有行事曆權限，所以讀不到／寫不進手機行事曆。請使用者到「設定 → 晨報與行事曆」' +
  '按「允許行事曆權限」，或到系統設定 → 應用程式 → AI智能公司 → 權限開啟「行事曆」，再試一次。';

/** list_events 工具文字 */
export async function toolListEvents(args: Record<string, unknown>): Promise<string> {
  const range = parseListEventsArgs(args);
  if ('error' in range) return range.error;
  const res = await listCalendarEvents(range.fromMs, range.toMs, range.limit, true);
  if (res.status === 'unsupported') return UNSUPPORTED_TEXT;
  if (res.status === 'no-permission') return NO_PERMISSION_TEXT;
  if (res.status === 'error') return '行事曆讀取失敗：' + res.message;
  const span =
    new Date(range.fromMs).toLocaleDateString() + ' – ' + new Date(range.toMs - 1).toLocaleDateString();
  if (!res.events.length) return span + ' 沒有任何行事曆事件。';
  return span + ' 共 ' + res.events.length + ' 個事件（手機本地時間 ' + deviceTimezone() + '）：\n' +
    res.events.map(formatEventLine).join('\n');
}

/**
 * create_event 工具文字：先查同區間衝突；完全重複不重複建；
 * 有重疊照建（沒有核准層）但在結果註明衝突清單。
 */
export async function toolCreateEvent(args: Record<string, unknown>): Promise<string> {
  const parsed = parseCreateEventArgs(args);
  if ('error' in parsed) return parsed.error;
  if (!isAndroidNative()) return UNSUPPORTED_TEXT;
  let perm = await calendarPermissionStatus();
  if (!perm.read || !perm.write) perm = await requestCalendarPermission();
  if (!perm.write) return NO_PERMISSION_TEXT;

  // 衝突檢查範圍：事件前後各放寬一天，涵蓋全天事件與跨日事件
  const local = parsed.allDay
    ? { begin: localMidnightOfUtcDate(parsed.begin), end: localMidnightOfUtcDate(parsed.end) }
    : { begin: parsed.begin, end: parsed.end };
  let conflicts: CalendarEvent[] = [];
  if (perm.read) {
    const res = await listCalendarEvents(local.begin - DAY_MS, local.end + DAY_MS, 200, false);
    if (res.status === 'ok') {
      const dup = findExactDuplicate(res.events, parsed);
      if (dup) {
        return (
          '行事曆裡已經有完全相同的事件（' + formatEventWhen(dup) + '「' + dup.title + '」），' +
          '沒有重複建立。'
        );
      }
      conflicts = findConflicts(res.events, parsed.begin, parsed.end, parsed.allDay);
    }
  }

  try {
    const res = await CalendarNative.createEvent({
      title: parsed.title,
      beginMs: parsed.begin,
      endMs: parsed.end,
      allDay: parsed.allDay,
      location: parsed.location,
      description: parsed.description,
      rrule: parsed.rrule,
      timezone: parsed.allDay ? 'UTC' : deviceTimezone(),
    });
    if (!res.ok) {
      if (res.error === 'permission') return NO_PERMISSION_TEXT;
      if (res.error === 'no_calendar') {
        return '手機上找不到可寫入的行事曆。請先在手機行事曆 App 建立或登入一個行事曆帳號（例如 Google 帳號），再試一次。';
      }
      return '建立行事曆事件失敗：' + (res.error || 'unknown');
    }
    const when = formatEventWhen(parsed);
    let text =
      '已建立行事曆事件：「' + parsed.title + '」' + when +
      (parsed.location ? '，地點：' + parsed.location : '') +
      (parsed.rrule ? '，重複：' + parsed.rrule : '') +
      (res.calendarName ? '（行事曆：' + res.calendarName + '）' : '') + '。';
    if (conflicts.length) {
      text +=
        '\n⚠️ 注意：這個時間與既有 ' + conflicts.length + ' 個事件重疊，事件仍已建立：\n' +
        conflicts.map(formatEventLine).join('\n');
    }
    return text;
  } catch (e) {
    recordDiag({
      category: 'native',
      source: 'calendar.create',
      message: '行事曆建立失敗：' + (e instanceof Error ? e.message : String(e)).slice(0, 160),
    });
    return '建立行事曆事件失敗：' + (e instanceof Error ? e.message : String(e));
  }
}

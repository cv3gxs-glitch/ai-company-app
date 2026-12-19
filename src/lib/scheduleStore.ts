// 排程／提醒儲存（v0.50.52）：一次性／每日／每週，存在手機 localStorage。
// 這一層只管資料與「下一次觸發時間」的純計算；原生鬧鐘同步在 scheduleNative，
// 觸發後要做什麼（通知、排進 CEO 佇列）在 scheduleRuntime。
// 寫入失敗一律吞掉、讀到損壞資料當作沒有，絕不讓 App 開不起來。
// 時間一律用手機本地時區（使用者說「早上九點」就是手機的九點）；
// DST 切換日不存在的時刻（例如春令 2:30）由 JS Date 正規化往後推（變 3:30），
// 重複的時刻（秋令 1:30）取第一次，行為與系統鬧鐘相近。

import { recordDiag, redactSecrets } from './diagnostics';
import { backupCorruptValue } from './storageCore';
import { clearTombstone, recordTombstone, recordTombstones } from './tombstoneCore';

export type ScheduleKind = 'reminder' | 'task';

/** 內建排程種類：'briefing' 是晨報（沿用舊值，相容既有紀錄） */
export type BuiltinKind = 'briefing' | 'briefing-afternoon' | 'briefing-evening' | 'nightly' | 'provider-scout';

export type Recurrence =
  | { type: 'once'; at: number }
  | { type: 'daily'; hour: number; minute: number }
  | { type: 'weekly'; weekday: number; hour: number; minute: number };

export interface ScheduleRecord {
  id: string;
  kind: ScheduleKind;
  /** 提醒文字，或排程任務的標題（已遮蔽） */
  title: string;
  /** kind='task' 時觸發要交給 CEO 的完整指令（已遮蔽） */
  prompt?: string;
  recurrence: Recurrence;
  enabled: boolean;
  createdAt: number;
  /** 下一次觸發 epoch ms；一次性已觸發／已過期為 null */
  nextFireAt: number | null;
  lastFiredAt?: number;
  /** 錯過（App 關著／手機關機）最近一次的時間，浮現給使用者後清除 */
  lastMissedAt?: number;
  fireCount: number;
  /** 內建排程標記（晨報 v0.50.53；午／晚簡報與夜間整理 v0.50.56）：觸發時走專用流程，不當一般排程任務 */
  builtin?: BuiltinKind;
  /** 最後編輯時間（v0.50.57 跨裝置同步衝突判定；舊紀錄沒有就用 createdAt） */
  updatedAt?: number;
}

const STORE_KEY = 'ai-company-schedules-v1';
const MAX_RECORDS = 100;
const MAX_TITLE = 200;
const MAX_PROMPT = 2000;

const listeners = new Set<() => void>();

/** 排程有變動時通知（scheduleNative 訂閱後同步原生鬧鐘） */
export function onSchedulesChanged(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

function emitChanged(): void {
  listeners.forEach((cb) => {
    try {
      cb();
    } catch {
      /* 訂閱者出錯不影響儲存 */
    }
  });
}

function isRecurrence(x: unknown): x is Recurrence {
  if (!x || typeof x !== 'object') return false;
  const r = x as Record<string, unknown>;
  if (r.type === 'once') return typeof r.at === 'number' && Number.isFinite(r.at) && r.at > 0;
  if (r.type === 'daily') return isHourMinute(r.hour, r.minute);
  if (r.type === 'weekly') {
    return (
      typeof r.weekday === 'number' &&
      r.weekday >= 0 &&
      r.weekday <= 6 &&
      isHourMinute(r.hour, r.minute)
    );
  }
  return false;
}

function isHourMinute(h: unknown, m: unknown): boolean {
  return (
    typeof h === 'number' && h >= 0 && h <= 23 && typeof m === 'number' && m >= 0 && m <= 59
  );
}

function isRecord(x: unknown): x is ScheduleRecord {
  if (!x || typeof x !== 'object') return false;
  const r = x as Record<string, unknown>;
  return (
    typeof r.id === 'string' &&
    !!r.id &&
    (r.kind === 'reminder' || r.kind === 'task') &&
    typeof r.title === 'string' &&
    isRecurrence(r.recurrence)
  );
}

function load(): ScheduleRecord[] {
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(STORE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) {
      backupCorruptValue(STORE_KEY, raw);
      recordDiag({ category: 'parse', source: 'scheduleStore.load', message: '排程紀錄格式不是陣列，已備份 _corrupt 後忽略' });
      return [];
    }
    return parsed.filter(isRecord).map((r) => ({
      ...r,
      title: redactSecrets(r.title).slice(0, MAX_TITLE),
      prompt: r.prompt ? redactSecrets(String(r.prompt)).slice(0, MAX_PROMPT) : undefined,
      enabled: r.enabled !== false,
      createdAt: Number(r.createdAt) || Date.now(),
      nextFireAt: typeof r.nextFireAt === 'number' ? r.nextFireAt : null,
      fireCount: typeof r.fireCount === 'number' && r.fireCount >= 0 ? r.fireCount : 0,
      updatedAt: typeof r.updatedAt === 'number' && r.updatedAt > 0 ? r.updatedAt : undefined,
      builtin:
        r.builtin === 'briefing' ||
        r.builtin === 'briefing-afternoon' ||
        r.builtin === 'briefing-evening' ||
        r.builtin === 'nightly' ||
        r.builtin === 'provider-scout'
          ? r.builtin
          : undefined,
    }));
  } catch (e) {
    if (raw) backupCorruptValue(STORE_KEY, raw);
    recordDiag({
      category: 'parse',
      source: 'scheduleStore.load',
      message: '排程紀錄讀取失敗，已備份 _corrupt 後忽略：' + (e instanceof Error ? e.message : String(e)),
    });
    return [];
  }
}

function save(records: ScheduleRecord[]): boolean {
  // 上限保護內建排程：先保留全部 builtin，再留最新的非內建到上限
  let out = records;
  if (out.length > MAX_RECORDS) {
    const builtin = out.filter((r) => r.builtin);
    const rest = out.filter((r) => !r.builtin);
    const keepRest = Math.max(0, MAX_RECORDS - builtin.length);
    const keptIds = new Set([...builtin, ...rest.slice(rest.length - keepRest)].map((r) => r.id));
    out = out.filter((r) => keptIds.has(r.id));
  }
  let ok = true;
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(out));
  } catch {
    ok = false;
  }
  emitChanged();
  return ok;
}

/**
 * 純函式：給定週期與「之後」時間，算下一次觸發（嚴格大於 afterMs）。
 * 一次性已過去回 null。每日／每週用本地時間建構，跨月跨年與 DST 由 Date 處理。
 */
export function computeNextFire(rec: Recurrence, afterMs: number): number | null {
  if (rec.type === 'once') return rec.at > afterMs ? rec.at : null;
  const after = new Date(afterMs);
  if (rec.type === 'daily') {
    const cand = new Date(after.getFullYear(), after.getMonth(), after.getDate(), rec.hour, rec.minute, 0, 0);
    if (cand.getTime() > afterMs) return cand.getTime();
    const next = new Date(after.getFullYear(), after.getMonth(), after.getDate() + 1, rec.hour, rec.minute, 0, 0);
    return next.getTime();
  }
  // weekly
  for (let add = 0; add <= 7; add++) {
    const cand = new Date(
      after.getFullYear(),
      after.getMonth(),
      after.getDate() + add,
      rec.hour,
      rec.minute,
      0,
      0,
    );
    if (cand.getDay() === rec.weekday && cand.getTime() > afterMs) return cand.getTime();
  }
  return null;
}

/** 週期的人看得懂描述（工具回覆與設定頁共用，中文） */
export function describeRecurrence(rec: Recurrence): string {
  const hhmm = (h: number, m: number) =>
    String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0');
  if (rec.type === 'once') return '一次性 ' + new Date(rec.at).toLocaleString();
  if (rec.type === 'daily') return '每天 ' + hhmm(rec.hour, rec.minute);
  const days = ['日', '一', '二', '三', '四', '五', '六'];
  return '每週' + days[rec.weekday] + ' ' + hhmm(rec.hour, rec.minute);
}

export function listSchedules(): ScheduleRecord[] {
  try {
    return load().sort((a, b) => (a.nextFireAt ?? Infinity) - (b.nextFireAt ?? Infinity));
  } catch {
    return [];
  }
}

export function getSchedule(id: string): ScheduleRecord | null {
  return load().find((r) => r.id === id) || null;
}

let idSeq = 0;
function makeId(): string {
  idSeq += 1;
  return 'sched-' + Date.now().toString(36) + '-' + idSeq.toString(36) + Math.floor(Math.random() * 1296).toString(36);
}

export interface ScheduleInput {
  kind: ScheduleKind;
  title: string;
  prompt?: string;
  recurrence: Recurrence;
  builtin?: BuiltinKind;
}

/** 新增排程；一次性時間已過去回傳 null（呼叫端要告訴使用者）。 */
export function addSchedule(input: ScheduleInput, now: number = Date.now()): ScheduleRecord | null {
  const nextFireAt = computeNextFire(input.recurrence, now);
  if (nextFireAt === null) return null;
  const rec: ScheduleRecord = {
    id: makeId(),
    kind: input.kind,
    title: redactSecrets(input.title.trim()).slice(0, MAX_TITLE) || '提醒',
    prompt: input.prompt ? redactSecrets(input.prompt.trim()).slice(0, MAX_PROMPT) : undefined,
    recurrence: input.recurrence,
    enabled: true,
    createdAt: now,
    nextFireAt,
    fireCount: 0,
    builtin: input.builtin,
    updatedAt: now,
  };
  const records = load();
  records.push(rec);
  if (!save(records)) return null;
  clearTombstone('schedule', rec.id, undefined, now);
  return rec;
}

/**
 * 固定 id 的內建排程 upsert（晨報用）：已存在就更新時間／標題並保留觸發紀錄，
 * 不存在就建立。input=null 表示移除（關閉晨報）。回傳紀錄或 null。
 */
export function upsertScheduleWithId(
  id: string,
  input: ScheduleInput | null,
  now: number = Date.now(),
): ScheduleRecord | null {
  const records = load();
  const existing = records.find((r) => r.id === id);
  if (!input) {
    if (existing) {
      save(records.filter((r) => r.id !== id));
      if (!existing.builtin) recordTombstone('schedule', id);
    }
    return null;
  }
  const nextFireAt = computeNextFire(input.recurrence, now);
  if (nextFireAt === null) return null;
  const rec: ScheduleRecord = {
    id,
    kind: input.kind,
    title: redactSecrets(input.title.trim()).slice(0, MAX_TITLE) || '提醒',
    prompt: input.prompt ? redactSecrets(input.prompt.trim()).slice(0, MAX_PROMPT) : undefined,
    recurrence: input.recurrence,
    enabled: true,
    createdAt: existing?.createdAt ?? now,
    nextFireAt,
    lastFiredAt: existing?.lastFiredAt,
    fireCount: existing?.fireCount ?? 0,
    builtin: input.builtin,
    updatedAt: now,
  };
  if (!save([...records.filter((r) => r.id !== id), rec])) return null;
  clearTombstone('schedule', id, undefined, now);
  return rec;
}

export function removeSchedule(id: string): boolean {
  const records = load();
  const target = records.find((r) => r.id === id);
  const next = records.filter((r) => r.id !== id);
  if (!target || next.length === records.length) return false;
  if (!save(next)) return false;
  if (!target.builtin) recordTombstone('schedule', id);
  return true;
}

/** 依 id 或標題關鍵字找（cancel_reminder 讓模型用標題也能取消） */
export function findSchedule(query: string): ScheduleRecord | null {
  const q = query.trim();
  if (!q) return null;
  const records = load();
  return (
    records.find((r) => r.id === q) ||
    records.find((r) => r.title === q) ||
    records.find((r) => r.title.includes(q)) ||
    null
  );
}

/**
 * 標記已觸發（firedAt 為實際觸發時間）：推進 nextFireAt。
 * 一次性觸發後停用但保留紀錄（設定頁看得到、之後可刪）。
 */
export function markScheduleFired(id: string, firedAt: number, missed = false): ScheduleRecord | null {
  const records = load();
  const rec = records.find((r) => r.id === id);
  if (!rec) return null;
  rec.lastFiredAt = firedAt;
  rec.fireCount += 1;
  rec.updatedAt = Math.max(Date.now(), firedAt, rec.updatedAt ?? 0);
  if (missed) rec.lastMissedAt = firedAt;
  rec.nextFireAt = computeNextFire(rec.recurrence, Math.max(firedAt, Date.now()));
  if (rec.nextFireAt === null) rec.enabled = false;
  save(records);
  return rec;
}

/** 錯過的排程已浮現給使用者，清除標記 */
export function clearScheduleMissed(id: string): void {
  const records = load();
  const rec = records.find((r) => r.id === id);
  if (!rec || rec.lastMissedAt === undefined) return;
  delete rec.lastMissedAt;
  save(records);
}

/**
 * 開 App 時檢查：nextFireAt 已過去但沒收到原生觸發事件的（App 被殺、手機關機、
 * 網頁環境沒有原生鬧鐘）視為錯過。回傳錯過清單並推進下一次。
 * graceMs 內剛到期不算錯過（原生事件可能正在路上）。
 */
export function collectMissedSchedules(now: number = Date.now(), graceMs = 90_000): ScheduleRecord[] {
  const records = load();
  const missed: ScheduleRecord[] = [];
  let changed = false;
  for (const rec of records) {
    if (!rec.enabled || rec.nextFireAt === null) continue;
    if (rec.nextFireAt < now - graceMs) {
      const dueAt = rec.nextFireAt;
      rec.lastMissedAt = dueAt;
      rec.lastFiredAt = dueAt;
      rec.fireCount += 1;
      rec.updatedAt = Math.max(now, rec.updatedAt ?? 0);
      rec.nextFireAt = computeNextFire(rec.recurrence, now);
      if (rec.nextFireAt === null) rec.enabled = false;
      missed.push({ ...rec, lastMissedAt: dueAt });
      changed = true;
    }
  }
  if (changed) save(records);
  return missed;
}

/** 目前到期（grace 內）但還沒處理的，給 App 開著時的定時檢查用 */
export function collectDueSchedules(now: number = Date.now()): ScheduleRecord[] {
  return load().filter((r) => r.enabled && r.nextFireAt !== null && r.nextFireAt <= now);
}

// ---------------------------------------------------------------------------
// 工具參數解析（純函式，可測）：模型給的時間字串 → Recurrence
// 接受：at/time = "2026-12-19 09:00"、ISO 字串、epoch ms；
// recurrence = "once|daily|weekly"，weekly 帶 weekday（0=週日…6=週六或「一」…「日」），
// daily/weekly 帶 hour/minute 或 time="09:00"；delay_minutes = 幾分鐘後（一次性）。
// ---------------------------------------------------------------------------

export interface ParsedScheduleArgs {
  recurrence: Recurrence;
}

const WEEKDAY_CHARS: Record<string, number> = {
  日: 0, 天: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6,
};

function parseWeekday(v: unknown): number | null {
  if (typeof v === 'number' && v >= 0 && v <= 6) return Math.floor(v);
  const s = String(v ?? '').trim();
  if (/^[0-6]$/.test(s)) return Number(s);
  const m = s.match(/[日天一二三四五六]/);
  if (m) return WEEKDAY_CHARS[m[0]];
  const en = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].findIndex((d) =>
    s.toLowerCase().startsWith(d),
  );
  return en >= 0 ? en : null;
}

function parseHourMinute(args: Record<string, unknown>): { hour: number; minute: number } | null {
  const timeStr = String(args.time ?? args.at_time ?? '').trim();
  const m = timeStr.match(/^(\d{1,2}):(\d{2})/);
  if (m) {
    const hour = Number(m[1]);
    const minute = Number(m[2]);
    if (hour <= 23 && minute <= 59) return { hour, minute };
    return null;
  }
  const hour = Number(args.hour);
  const minute = args.minute === undefined ? 0 : Number(args.minute);
  if (Number.isFinite(hour) && hour >= 0 && hour <= 23 && Number.isFinite(minute) && minute >= 0 && minute <= 59) {
    return { hour: Math.floor(hour), minute: Math.floor(minute) };
  }
  return null;
}

/** 解析一次性時間：epoch ms、"YYYY-MM-DD HH:mm"（本地時間）、ISO（含時區照 ISO） */
export function parseOnceTime(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
    // 秒級 epoch 也接受
    return v < 10_000_000_000 ? v * 1000 : v;
  }
  const s = String(v ?? '').trim();
  if (!s) return null;
  const local = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (local) {
    const [y, mo, da, h, mi, se] = [
      Number(local[1]), Number(local[2]), Number(local[3]),
      Number(local[4]), Number(local[5]), Number(local[6] ?? 0),
    ];
    const d = new Date(y, mo - 1, da, h, mi, se);
    // 日期有效性：2026-02-30／25:00 這類會被 Date 正規化，逐欄比對擋掉
    if (
      d.getFullYear() !== y || d.getMonth() !== mo - 1 || d.getDate() !== da ||
      d.getHours() !== h || d.getMinutes() !== mi || d.getSeconds() !== se
    ) return null;
    return d.getTime();
  }
  const dateOnly = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (dateOnly) {
    const [y, mo, da] = [Number(dateOnly[1]), Number(dateOnly[2]), Number(dateOnly[3])];
    const d = new Date(y, mo - 1, da, 9, 0, 0);
    if (d.getFullYear() !== y || d.getMonth() !== mo - 1 || d.getDate() !== da) return null;
    return d.getTime();
  }
  const parsed = Date.parse(s);
  return Number.isNaN(parsed) ? null : parsed;
}

export function parseScheduleArgs(
  args: Record<string, unknown>,
  now: number = Date.now(),
): ParsedScheduleArgs | { error: string } {
  const a = args || {};
  const delay = Number(a.delay_minutes ?? a.in_minutes);
  if (Number.isFinite(delay) && delay > 0) {
    return { recurrence: { type: 'once', at: now + Math.round(delay) * 60_000 } };
  }
  const type = String(a.recurrence ?? a.repeat ?? '').trim().toLowerCase();
  if (type === 'daily' || type === 'every_day' || type === '每天') {
    const hm = parseHourMinute(a);
    if (!hm) return { error: '每日排程需要 time（例如 "09:00"）或 hour/minute。' };
    return { recurrence: { type: 'daily', hour: hm.hour, minute: hm.minute } };
  }
  if (type === 'weekly' || type === 'every_week' || type === '每週') {
    const hm = parseHourMinute(a);
    const weekday = parseWeekday(a.weekday ?? a.day);
    if (!hm) return { error: '每週排程需要 time（例如 "09:00"）或 hour/minute。' };
    if (weekday === null) return { error: '每週排程需要 weekday（0=週日、1=週一…6=週六）。' };
    return { recurrence: { type: 'weekly', weekday, hour: hm.hour, minute: hm.minute } };
  }
  // 一次性（預設）：at / time / datetime
  const at = parseOnceTime(a.at ?? a.datetime ?? a.time);
  if (at === null) {
    return {
      error:
        '缺少時間。一次性請給 at（例如 "2026-12-19 09:00"）或 delay_minutes；' +
        '每日給 recurrence:"daily" 加 time:"09:00"；每週再加 weekday（0=週日…6=週六）。',
    };
  }
  if (at <= now) return { error: '這個時間已經過去了（' + new Date(at).toLocaleString() + '），請給未來的時間。' };
  return { recurrence: { type: 'once', at } };
}

/**
 * 整批取代「非內建」排程（v0.50.57 跨裝置同步還原用）：內建排程（簡報／夜間整理）
 * 由設定重建、保留本機現況；還原的排程重算 nextFireAt，一次性已過期就停用保留。
 */
export function replaceSchedules(records: ScheduleRecord[], now: number = Date.now()): boolean {
  const before = load();
  const builtin = before.filter((r) => r.builtin);
  const clean = records
    .filter(isRecord)
    .filter((r) => !r.builtin)
    .map((r) => {
      const nextFireAt = r.enabled === false ? null : computeNextFire(r.recurrence, now);
      return {
        ...r,
        title: redactSecrets(r.title).slice(0, MAX_TITLE),
        prompt: r.prompt ? redactSecrets(String(r.prompt)).slice(0, MAX_PROMPT) : undefined,
        enabled: r.enabled !== false && nextFireAt !== null,
        createdAt: Number(r.createdAt) || now,
        updatedAt: typeof r.updatedAt === 'number' && r.updatedAt > 0 ? r.updatedAt : Number(r.createdAt) || now,
        nextFireAt,
        fireCount: typeof r.fireCount === 'number' && r.fireCount >= 0 ? r.fireCount : 0,
        builtin: undefined,
      } satisfies ScheduleRecord;
    });
  if (!save([...builtin, ...clean])) return false;
  const keptIds = new Set(clean.map((r) => r.id));
  recordTombstones(
    before
      .filter((r) => !r.builtin && !keptIds.has(r.id))
      .map((r) => ({ kind: 'schedule' as const, id: r.id })),
  );
  return true;
}

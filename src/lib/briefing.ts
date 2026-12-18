// 每日晨報（v0.50.53）：內建可選的每日排程（預設關，設定頁開關＋時間，預設 08:00）。
// 觸發時組裝「今日行事曆＋長期記憶承諾＋今日提醒」交給 CEO 產生晨報，
// 結果進 CEO 對話並登記 TaskMachine；通知由排程鬧鐘本身跳（摘要文字）。
// 行事曆權限缺失或環境不支援時晨報照跑，prompt 裡註明沒有行事曆資料。
// 開關狀態存在 localStorage，是唯一事實來源；排程紀錄（固定 id）由 sync 依它重建，
// 所以使用者在別處刪掉排程紀錄，下次開啟 App 也會自動補回（開關沒關的話）。

import { recordDiag} from './diagnostics';
import {
formatEventLine,
listCalendarEvents,
type CalendarEvent,
} from './calendar';
import { listMemoryEntries, type MemoryEntry} from './memoryProfile';
import {
listSchedules,
upsertScheduleWithId,
type ScheduleRecord,
} from './scheduleStore';
import { createTaskRecord, transitionTask} from './taskMachine';

export const BRIEFING_SCHEDULE_ID = 'briefing-daily';
const STORE_KEY = 'ai-company-briefing-v1';

export interface BriefingConfig {
enabled: boolean;
hour: number;
minute: number;
}

export const DEFAULT_BRIEFING: BriefingConfig = { enabled: false, hour: 8, minute: 0};

export function loadBriefingConfig(): BriefingConfig {
try {
const raw = localStorage.getItem(STORE_KEY);
if (!raw) return {...DEFAULT_BRIEFING};
const parsed = JSON.parse(raw) as Partial<BriefingConfig>;
const hour = Number(parsed.hour);
const minute = Number(parsed.minute);
return {
enabled: parsed.enabled === true,
hour: Number.isFinite(hour) && hour >= 0 && hour <= 23? Math.floor(hour): 8,
minute: Number.isFinite(minute) && minute >= 0 && minute <= 59? Math.floor(minute): 0,
};
} catch {
return {...DEFAULT_BRIEFING};
}
}

export function saveBriefingConfig(cfg: BriefingConfig): BriefingConfig {
const clean: BriefingConfig = {
enabled: cfg.enabled === true,
hour: Math.min(23, Math.max(0, Math.floor(cfg.hour) || 0)),
minute: Math.min(59, Math.max(0, Math.floor(cfg.minute) || 0)),
};
try {
localStorage.setItem(STORE_KEY, JSON.stringify(clean));
} catch {
/* 存不下就算了 */
}
syncBriefingSchedule(clean);
return clean;
}

/** 依開關狀態建立／更新／移除晨報排程（App 啟動與設定變更時呼叫） */
export function syncBriefingSchedule(cfg: BriefingConfig = loadBriefingConfig()): ScheduleRecord | null {
try {
if (!cfg.enabled) return upsertScheduleWithId(BRIEFING_SCHEDULE_ID, null);
return upsertScheduleWithId(BRIEFING_SCHEDULE_ID, {
kind: 'task',
title: '每日晨報',
prompt: '產生今日晨報：彙整今天的行事曆、承諾與提醒，給使用者一份簡潔的早晨簡報。',
recurrence: { type: 'daily', hour: cfg.hour, minute: cfg.minute},
builtin: 'briefing',
});
} catch (e) {
recordDiag({
category: 'native',
source: 'briefing.sync',
message: '晨報排程同步失敗：' + (e instanceof Error? e.message: String(e)).slice(0, 160),
});
return null;
}
}

// ---------------------------------------------------------------------------
// 純函式：今日提醒挑選＋晨報 prompt 組裝（可測）
// ---------------------------------------------------------------------------

export interface TodayReminder {
title: string;
kind: 'reminder' | 'task';
/** 今天的觸發時間 epoch ms */
at: number;
}

/** 今天會觸發的提醒／排程任務（排除晨報本身），依時間排序 */
export function todaysReminders(schedules: ScheduleRecord[], now: number): TodayReminder[] {
const d = new Date(now);
const dayStart = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
const dayEnd = dayStart + 86_400_000;
const out: TodayReminder[] = [];
for (const r of schedules) {
if (!r.enabled || r.builtin === 'briefing' || r.id === BRIEFING_SCHEDULE_ID) continue;
const rec = r.recurrence;
let at: number | null = null;
if (rec.type === 'once') {
if (rec.at >= dayStart && rec.at < dayEnd) at = rec.at;
} else if (rec.type === 'daily') {
at = new Date(d.getFullYear(), d.getMonth(), d.getDate(), rec.hour, rec.minute).getTime();
} else if (rec.weekday === d.getDay()) {
at = new Date(d.getFullYear(), d.getMonth(), d.getDate(), rec.hour, rec.minute).getTime();
}
if (at!== null) out.push({ title: r.title, kind: r.kind, at});
}
return out.sort((a, b) => a.at - b.at);
}

export interface BriefingData {
/** 今天日期字串（本地） */
dateLabel: string;
/** null＝拿不到行事曆（無權限／不支援），note 說明原因 */
events: CalendarEvent[] | null;
eventsNote?: string;
commitments: MemoryEntry[];
reminders: TodayReminder[];
}

const WEEKDAY_LABELS = ['週日', '週一', '週二', '週三', '週四', '週五', '週六'];

export function briefingDateLabel(now: number): string {
const d = new Date(now);
return (
d.getFullYear() + '-' +
String(d.getMonth() + 1).padStart(2, '0') + '-' +
String(d.getDate()).padStart(2, '0') +
'（' + WEEKDAY_LABELS[d.getDay()] + '）'
);
}

/** 組裝交給 CEO 的晨報指令（資料已備齊，CEO 只負責寫成簡報，不要再呼叫工具查） */
export function buildBriefingPrompt(data: BriefingData): string {
const lines: string[] = [];
lines.push(
'這是每日晨報任務。請根據下面備齊的資料，用使用者的語言寫一份簡潔的早晨簡報' +
'（開頭一句問候＋今天重點，其餘條列；不要呼叫工具、不要編造資料裡沒有的事）。' +
'若行程有時間重疊或需要提前準備，特別點出來；沒有行程就輕鬆帶過。',
);
lines.push('');
lines.push('' + data.dateLabel);
lines.push('');
if (data.events === null) {
lines.push('拿不到行事曆資料' + (data.eventsNote? '（' + data.eventsNote + '）': '') +
'，簡報裡簡單提一句即可，不要假裝知道今天的行程。');
} else if (!data.events.length) {
lines.push('今天沒有任何行事曆事件。');
} else {
lines.push('共 ' + data.events.length + ' 個事件：');
lines.push(...data.events.map(formatEventLine));
}
lines.push('');
if (!data.commitments.length) {
lines.push('目前沒有未完成的承諾。');
} else {
lines.push('長期記憶裡未完成的承諾：');
for (const c of data.commitments.slice(0, 12)) {
lines.push(
'- ' + c.subject + '：' + c.text +
(c.expiresAt? '（期限 ' + new Date(c.expiresAt).toLocaleDateString() + '）': ''),
);
}
}
lines.push('');
if (!data.reminders.length) {
lines.push('今天沒有提醒或排程任務。');
} else {
lines.push('');
for (const r of data.reminders) {
const t = new Date(r.at);
const hhmm =
String(t.getHours()).padStart(2, '0') + ':' + String(t.getMinutes()).padStart(2, '0');
lines.push('- ' + hhmm + ' [' + (r.kind === 'task'? '排程任務': '提醒') + '] ' + r.title);
}
}
return lines.join('\n');
}

// ---------------------------------------------------------------------------
// 執行：收集資料 → 排進 CEO 佇列（scheduleRuntime 觸發時呼叫）
// ---------------------------------------------------------------------------

export async function collectBriefingData(now: number = Date.now()): Promise<BriefingData> {
const d = new Date(now);
const dayStart = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
// 晨報不跳權限對話框（清晨打擾使用者）；沒權限就註明
const res = await listCalendarEvents(dayStart, dayStart + 86_400_000, 100, false);
let events: CalendarEvent[] | null = null;
let eventsNote: string | undefined;
if (res.status === 'ok') {
events = res.events;
} else if (res.status === 'no-permission') {
eventsNote = '尚未授權行事曆權限，可到設定 → 晨報與行事曆開啟';
} else if (res.status === 'unsupported') {
eventsNote = '此環境不支援手機行事曆（僅 Android）';
} else {
eventsNote = '行事曆讀取失敗：' + res.message;
}
const commitments = listMemoryEntries(now).filter(
(e) => e.category === 'commitments' && e.status === 'active',
);
return {
dateLabel: briefingDateLabel(now),
events,
eventsNote,
commitments,
reminders: todaysReminders(listSchedules(), now),
};
}

/**
* 晨報觸發入口：組 prompt 排進 CEO 佇列，登記 TaskMachine。
* 通知摘要由排程鬧鐘通知承擔（scheduleNative 對晨報給專用文字）；
* 簡報全文由 CEO 寫進 CEO 對話。
*/
export async function runMorningBriefing(firedAt: number, missed: boolean): Promise<void> {
const taskRecordId = 'briefing-run:' + firedAt;
createTaskRecord({
id: taskRecordId,
kind: 'ceo',
label: '每日晨報',
step: missed? '錯過後補跑': '晨報觸發',
resumeRef: 'schedule:' + BRIEFING_SCHEDULE_ID,
});
transitionTask(taskRecordId, 'running', { step: '收集行事曆／承諾／提醒'});
try {
const data = await collectBriefingData(Date.now());
const prompt = buildBriefingPrompt(data);
const agent = await import('./ceoAgent');
await agent.runScheduledCeoTask(prompt, '每日晨報');
transitionTask(taskRecordId, 'succeeded', {
step: '已排進 CEO 佇列' + (data.events === null? '（無行事曆資料）': ''),
});
} catch (e) {
transitionTask(taskRecordId, 'failed', { error: e, step: '晨報組裝／排入失敗'});
recordDiag({
category: 'tool',
source: 'briefing.run',
message: '晨報執行失敗：' + (e instanceof Error? e.message: String(e)).slice(0, 160),
});
throw e;
}
}

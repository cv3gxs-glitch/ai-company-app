// 每日簡報（晨報 v0.50.53；午間／晚間簡報 v0.50.56）：內建可選的每日排程。
// 晨報預設關 08:00、午間預設關 13:00、晚間預設關 21:00，設定頁各有開關＋時間。
// 觸發時組裝「今日行事曆＋承諾＋進行中目標＋手機通知摘要＋今日提醒」交給 CEO 產生簡報，
// 結果進 CEO 對話並登記 TaskMachine；通知由排程鬧鐘本身跳（摘要文字）。
// 晨報另外附上昨夜的夜間整理自檢報告（若有且還沒浮現過）。
// 行事曆／通知權限缺失或環境不支援時簡報照跑，prompt 裡註明缺哪段資料。
// 開關狀態存在 localStorage，是唯一事實來源；排程紀錄（固定 id）由 sync 依它重建，
// 所以使用者在別處刪掉排程紀錄，下次開啟 App 也會自動補回（開關沒關的話）。

import { recordDiag} from './diagnostics';
import { addDaysLocal } from './util';
import { backupCorruptValue } from './storageCore';
import {
formatEventLine,
listCalendarEvents,
type CalendarEvent,
} from './calendar';
import { listMemoryEntries, type MemoryEntry} from './memoryProfile';
import {
listSchedules,
upsertScheduleWithId,
type BuiltinKind,
type ScheduleRecord,
} from './scheduleStore';
import { createTaskRecord, transitionTask} from './taskMachine';
import { formatGoalLine, listGoals, type Goal} from './goalStore';
import {
filterNotifications,
listPhoneNotifications,
loadNotificationConfig,
type PhoneNotification,
} from './notifications';
import { loadNightlyReport, markNightlyReportSurfaced} from './nightly';

export type BriefingKind = 'morning' | 'afternoon' | 'evening';

export const BRIEFING_KINDS: BriefingKind[] = ['morning', 'afternoon', 'evening'];

export const BRIEFING_SCHEDULE_ID = 'briefing-daily';

export const BRIEFING_SCHEDULE_IDS: Record<BriefingKind, string> = {
morning: BRIEFING_SCHEDULE_ID,
afternoon: 'briefing-afternoon',
evening: 'briefing-evening',
};

export const BRIEFING_BUILTIN: Record<BriefingKind, BuiltinKind> = {
morning: 'briefing',
afternoon: 'briefing-afternoon',
evening: 'briefing-evening',
};

export const BRIEFING_LABEL: Record<BriefingKind, string> = {
morning: '每日晨報',
afternoon: '午間簡報',
evening: '晚間簡報',
};

/** 由排程的 builtin 標記反推簡報種類；不是簡報回 null */
export function briefingKindOfBuiltin(builtin: BuiltinKind | undefined): BriefingKind | null {
if (builtin === 'briefing') return 'morning';
if (builtin === 'briefing-afternoon') return 'afternoon';
if (builtin === 'briefing-evening') return 'evening';
return null;
}

const STORE_KEY = 'ai-company-briefings-v2';
/** v0.50.53–55 的晨報設定（遷移來源） */
const LEGACY_STORE_KEY = 'ai-company-briefing-v1';

export interface BriefingConfig {
enabled: boolean;
hour: number;
minute: number;
}

export const DEFAULT_BRIEFINGS: Record<BriefingKind, BriefingConfig> = {
morning: { enabled: false, hour: 8, minute: 0},
afternoon: { enabled: false, hour: 13, minute: 0},
evening: { enabled: false, hour: 21, minute: 0},
};

function cleanConfig(raw: unknown, fallback: BriefingConfig): BriefingConfig {
if (!raw || typeof raw!== 'object') return {...fallback};
const parsed = raw as Partial<BriefingConfig>;
const hour = Number(parsed.hour);
const minute = Number(parsed.minute);
return {
enabled: parsed.enabled === true,
hour: Number.isFinite(hour) && hour >= 0 && hour <= 23? Math.floor(hour): fallback.hour,
minute: Number.isFinite(minute) && minute >= 0 && minute <= 59? Math.floor(minute): fallback.minute,
};
}

export function loadBriefingConfigs(): Record<BriefingKind, BriefingConfig> {
let raw: string | null = null;
try {
raw = localStorage.getItem(STORE_KEY);
if (raw) {
const parsed = JSON.parse(raw) as Partial<Record<BriefingKind, unknown>>;
return {
morning: cleanConfig(parsed.morning, DEFAULT_BRIEFINGS.morning),
afternoon: cleanConfig(parsed.afternoon, DEFAULT_BRIEFINGS.afternoon),
evening: cleanConfig(parsed.evening, DEFAULT_BRIEFINGS.evening),
};
}
// 遷移舊晨報設定（v1 只有晨報一組）
const legacy = localStorage.getItem(LEGACY_STORE_KEY);
if (legacy) {
return {
morning: cleanConfig(JSON.parse(legacy) as unknown, DEFAULT_BRIEFINGS.morning),
afternoon: {...DEFAULT_BRIEFINGS.afternoon},
evening: {...DEFAULT_BRIEFINGS.evening},
};
}
} catch {
if (raw) backupCorruptValue(STORE_KEY, raw);
}
return {
morning: {...DEFAULT_BRIEFINGS.morning},
afternoon: {...DEFAULT_BRIEFINGS.afternoon},
evening: {...DEFAULT_BRIEFINGS.evening},
};
}

export function loadBriefingConfig(kind: BriefingKind = 'morning'): BriefingConfig {
return loadBriefingConfigs()[kind];
}

export function saveBriefingConfig(
cfg: BriefingConfig,
kind: BriefingKind = 'morning',
): BriefingConfig {
const clean = cleanConfig(
{
enabled: cfg.enabled === true,
hour: Math.min(23, Math.max(0, Math.floor(cfg.hour) || 0)),
minute: Math.min(59, Math.max(0, Math.floor(cfg.minute) || 0)),
},
DEFAULT_BRIEFINGS[kind],
);
try {
const all = loadBriefingConfigs();
all[kind] = clean;
localStorage.setItem(STORE_KEY, JSON.stringify(all));
} catch {
/* 存不下就算了 */
}
syncBriefingSchedule(clean, kind);
return clean;
}

const BRIEFING_PROMPTS: Record<BriefingKind, string> = {
morning: '產生今日晨報：彙整今天的行事曆、承諾、目標、通知與提醒，給使用者一份簡潔的早晨簡報。',
afternoon: '產生午間簡報：彙整今天剩下的行事曆、承諾、目標、通知與提醒，給使用者一份簡潔的午間簡報。',
evening: '產生晚間簡報：回顧今天的行事曆與通知，彙整承諾、目標與提醒，給使用者一份簡潔的晚間簡報。',
};

/** 依開關狀態建立／更新／移除某一種簡報排程（App 啟動與設定變更時呼叫） */
export function syncBriefingSchedule(
cfg: BriefingConfig = loadBriefingConfig(),
kind: BriefingKind = 'morning',
): ScheduleRecord | null {
try {
const id = BRIEFING_SCHEDULE_IDS[kind];
if (!cfg.enabled) return upsertScheduleWithId(id, null);
return upsertScheduleWithId(id, {
kind: 'task',
title: BRIEFING_LABEL[kind],
prompt: BRIEFING_PROMPTS[kind],
recurrence: { type: 'daily', hour: cfg.hour, minute: cfg.minute},
builtin: BRIEFING_BUILTIN[kind],
});
} catch (e) {
recordDiag({
category: 'native',
source: 'briefing.sync',
message: '簡報排程同步失敗：' + (e instanceof Error? e.message: String(e)).slice(0, 160),
});
return null;
}
}

/** 三種簡報一起同步（App 啟動時呼叫） */
export function syncAllBriefingSchedules(): void {
const all = loadBriefingConfigs();
for (const kind of BRIEFING_KINDS) syncBriefingSchedule(all[kind], kind);
}

// ---------------------------------------------------------------------------
// 純函式：今日提醒挑選＋通知摘要＋簡報 prompt 組裝（可測）
// ---------------------------------------------------------------------------

export interface TodayReminder {
title: string;
kind: 'reminder' | 'task';
/** 今天的觸發時間 epoch ms */
at: number;
}

/** 今天會觸發的提醒／排程任務（排除所有內建排程），依時間排序 */
export function todaysReminders(schedules: ScheduleRecord[], now: number): TodayReminder[] {
const d = new Date(now);
const dayStart = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
const dayEnd = addDaysLocal(dayStart, 1); // DST 日 23/25 小時
const out: TodayReminder[] = [];
for (const r of schedules) {
if (!r.enabled || r.builtin) continue;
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

/**
* 手機通知摘要（純函式）：依 App 分組計數，每組附最新一則標題，
* 讓簡報 prompt 不用塞進全部通知原文。回傳行陣列（空陣列＝沒有通知）。
*/
export function summarizeNotifications(items: PhoneNotification[], maxApps = 8): string[] {
if (!items.length) return [];
const byApp = new Map<string, { count: number; latest: PhoneNotification}>();
for (const it of items) {
const cur = byApp.get(it.appName);
if (!cur) byApp.set(it.appName, { count: 1, latest: it});
else {
cur.count += 1;
if (it.postedAt > cur.latest.postedAt) cur.latest = it;
}
}
return [...byApp.entries()]
.sort((a, b) => b[1].latest.postedAt - a[1].latest.postedAt)
.slice(0, maxApps)
.map(([app, g]) => {
const title = (g.latest.title || g.latest.text || '').slice(0, 60);
return '- ' + app + ' ' + g.count + ' 則' + (title? '，最新：「' + title + '」': '');
});
}

export interface BriefingData {
kind: BriefingKind;
/** 今天日期字串（本地） */
dateLabel: string;
/** null＝拿不到行事曆（無權限／不支援），note 說明原因 */
events: CalendarEvent[] | null;
eventsNote?: string;
commitments: MemoryEntry[];
/** 進行中的目標 */
goals: Goal[];
/** null＝拿不到通知（未授權／記錄關閉／不支援），note 說明原因 */
notificationLines: string[] | null;
notificationsNote?: string;
reminders: TodayReminder[];
/** 昨夜夜間整理的自檢報告（只有晨報帶，還沒浮現過才帶） */
nightlyReport?: string;
/** 偵察員找到的新免費 API 供應商（只有晨報帶，v0.50.67） */
scoutLines?: string[];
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

const KIND_INTRO: Record<BriefingKind, string> = {
morning:
'這是每日晨報任務。請根據下面備齊的資料，用使用者的語言寫一份簡潔的早晨簡報' +
'（開頭一句問候＋今天重點，其餘條列；不要呼叫工具、不要編造資料裡沒有的事）。' +
'若行程有時間重疊或需要提前準備，特別點出來；沒有行程就輕鬆帶過。',
afternoon:
'這是午間簡報任務。請根據下面備齊的資料，用使用者的語言寫一份簡潔的午間簡報' +
'（重點放在今天接下來還沒發生的行程與還沒處理的事，其餘條列；不要呼叫工具、不要編造資料裡沒有的事）。' +
'上午已過的行程不用重述，除非有後續要跟進。',
evening:
'這是晚間簡報任務。請根據下面備齊的資料，用使用者的語言寫一份簡潔的晚間簡報' +
'（回顧今天發生了什麼、還有什麼沒處理完、明天要注意什麼的線索，其餘條列；不要呼叫工具、不要編造資料裡沒有的事）。',
};

/** 組裝交給 CEO 的簡報指令（資料已備齊，CEO 只負責寫成簡報，不要再呼叫工具查） */
export function buildBriefingPrompt(data: BriefingData): string {
const lines: string[] = [];
lines.push(KIND_INTRO[data.kind]);
lines.push('');
lines.push('日期：' + data.dateLabel);
lines.push('');
if (data.events === null) {
lines.push(
'拿不到行事曆資料' + (data.eventsNote? '（' + data.eventsNote + '）': '') +
'，簡報裡簡單提一句即可，不要假裝知道今天的行程。',
);
} else if (!data.events.length) {
lines.push('今天沒有任何行事曆事件。');
} else {
lines.push('共 ' + data.events.length + ' 個事件：');
lines.push(...data.events.slice(0, 20).map(formatEventLine));
if (data.events.length > 20) lines.push('（另有 ' + (data.events.length - 20) + ' 個事件未列出）');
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
if (!data.goals.length) {
lines.push('目前沒有進行中的長期目標。');
} else {
lines.push('進行中的長期目標（挑跟今天有關的點一句下一步就好）：');
for (const g of data.goals.slice(0, 8)) lines.push(formatGoalLine(g));
}
lines.push('');
if (data.notificationLines === null) {
lines.push(
'拿不到通知資料' +
(data.notificationsNote? '（' + data.notificationsNote + '）': '') +
'，簡報裡不用提通知段落。',
);
} else if (!data.notificationLines.length) {
lines.push('最近沒有新的手機通知。');
} else {
lines.push('最近通知摘要（依 App 分組，只挑重要的提）：');
lines.push(...data.notificationLines);
}
lines.push('');
if (!data.reminders.length) {
lines.push('今天沒有提醒或排程任務。');
} else {
lines.push('今天的提醒／排程任務：');
for (const r of data.reminders.slice(0, 20)) {
const t = new Date(r.at);
const hhmm =
String(t.getHours()).padStart(2, '0') + ':' + String(t.getMinutes()).padStart(2, '0');
lines.push('- ' + hhmm + ' [' + (r.kind === 'task'? '排程任務': '提醒') + '] ' + r.title);
}
if (data.reminders.length > 20) lines.push('（另有 ' + (data.reminders.length - 20) + ' 個提醒未列出）');
}
if (data.scoutLines && data.scoutLines.length) {
lines.push('');
lines.push('免費 API 偵察員找到新的供應商（簡報裡提一句，提醒使用者可到設定 → AI 模型按申請或略過）：');
lines.push(...data.scoutLines);
}
if (data.nightlyReport) {
lines.push('');
lines.push('夜間整理報告（用一兩句話帶過重點即可，不要整段複述）：');
lines.push(data.nightlyReport);
}
return lines.join('\n');
}

// ---------------------------------------------------------------------------
// 執行：收集資料 → 排進 CEO 佇列（scheduleRuntime 觸發時呼叫）
// ---------------------------------------------------------------------------

export async function collectBriefingData(
kind: BriefingKind = 'morning',
now: number = Date.now(),
): Promise<BriefingData> {
const d = new Date(now);
const dayStart = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
// 簡報不跳權限對話框（清晨打擾使用者）；沒權限就註明
const res = await listCalendarEvents(dayStart, addDaysLocal(dayStart, 1), 100, false);
let events: CalendarEvent[] | null = null;
let eventsNote: string | undefined;
if (res.status === 'ok') {
events = res.events;
} else if (res.status === 'no-permission') {
eventsNote = '尚未授權行事曆權限，可到設定 → 簡報與行事曆開啟';
} else if (res.status === 'unsupported') {
eventsNote = '此環境不支援手機行事曆（僅 Android）';
} else {
eventsNote = '行事曆讀取失敗：' + res.message;
}
const commitments = listMemoryEntries(now).filter(
(e) => e.category === 'commitments' && e.status === 'active',
);
// 手機通知摘要：晨報看過去 24 小時，午／晚看過去 12 小時；沒授權就整段略過
let notificationLines: string[] | null = null;
let notificationsNote: string | undefined;
try {
if (!loadNotificationConfig().enabled) {
notificationsNote = '通知記錄已關閉';
} else {
const { items, accessGranted} = await listPhoneNotifications();
if (!accessGranted) {
notificationsNote = '尚未授予通知存取權限';
} else {
const hours = kind === 'morning'? 24: 12;
notificationLines = summarizeNotifications(
filterNotifications(items, { hours, limit: 100}, now),
);
}
}
} catch {
notificationsNote = '通知讀取失敗';
}
// 晨報附昨夜自檢報告（36 小時內、還沒浮現過）
let nightlyReport: string | undefined;
if (kind === 'morning') {
try {
const report = loadNightlyReport();
if (report &&!report.surfaced && now - report.at < 36 * 60 * 60 * 1000) {
nightlyReport = report.text;
}
} catch {
/* 報告讀不到不擋晨報 */
}
}
let scoutLines: string[] | undefined;
if (kind === 'morning') {
try {
const scout = await import('./providerScout');
const lines = scout.scoutBriefingLines();
if (lines.length) scoutLines = lines;
} catch {
/* 偵察清單讀不到不擋晨報 */
}
}
return {
kind,
dateLabel: briefingDateLabel(now),
events,
eventsNote,
commitments,
goals: listGoals('active'),
notificationLines,
notificationsNote,
reminders: todaysReminders(listSchedules(), now),
nightlyReport,
scoutLines,
};
}

/**
* 簡報觸發入口：組 prompt 排進 CEO 佇列，登記 TaskMachine。
* 通知摘要由排程鬧鐘通知承擔（scheduleNative 對簡報給專用文字）；
* 簡報全文由 CEO 寫進 CEO 對話。
*/
export async function runBriefing(
kind: BriefingKind,
firedAt: number,
missed: boolean,
): Promise<void> {
const label = BRIEFING_LABEL[kind];
const taskRecordId = 'briefing-run:' + kind + ':' + firedAt;
createTaskRecord({
id: taskRecordId,
kind: 'ceo',
label,
step: missed? '錯過後補跑': '簡報觸發',
resumeRef: 'schedule:' + BRIEFING_SCHEDULE_IDS[kind],
});
transitionTask(taskRecordId, 'running', { step: '收集行事曆／承諾／目標／通知／提醒'});
try {
const data = await collectBriefingData(kind, Date.now());
const prompt = buildBriefingPrompt(data);
const agent = await import('./ceoAgent');
await agent.runScheduledCeoTask(prompt, label);
if (data.nightlyReport) markNightlyReportSurfaced();
transitionTask(taskRecordId, 'succeeded', {
step: '已排進 CEO 佇列' + (data.events === null? '（無行事曆資料）': ''),
});
} catch (e) {
transitionTask(taskRecordId, 'failed', { error: e, step: '簡報組裝／排入失敗'});
recordDiag({
category: 'tool',
source: 'briefing.run',
message: label + '執行失敗：' + (e instanceof Error? e.message: String(e)).slice(0, 160),
});
throw e;
}
}

/** 晨報入口（相容舊呼叫端） */

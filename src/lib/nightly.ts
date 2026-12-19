// 夜間整理（v0.50.56）：內建每日排程，預設開啟、預設 03:00，設定頁可關／改時間。
// 做四件本機輕量工作（不走地端引擎 mutex；v0.50.79 起另加失敗學習分析，
// 以及每週節流的模型能力探測小請求，見 runNightlyConsolidation）：
// 1. 長期記憶整理：去重／同主題衝突取最新／承諾到期掃描／清掉很舊的已完成與已過期。
// 2. 自檢彙整：最近 24 小時診斷分類、效能與模型實測統計（只彙整進報告；
// modelRouter 先驗由呼叫端即時推導、沒有持久化先驗可調，不回寫路由參數）。
// 3. 把「昨天」摘要（CEO 訊息數、任務結果、排程觸發、目標狀態）寫進紀錄（RAG），
// 之後 CEO 用 rag_search 查得到；非原生環境跳過並在報告註明。
// 4. 產生自檢報告存本機：隔天晨報會附上；沒開晨報的話，下次早上開 App 時
// 以 CEO 訊息浮現一次。
// 充電偏好：原生層沒有電池 API；WebView 的 navigator.getBattery 若可用就把
// 充電狀態寫進報告。整理本身是毫秒級本機運算，所以不因未充電延後執行。
// 錯過處理：排程錯過 24 小時內，開 App 時補跑（scheduleRuntime 給夜間整理較長的補跑窗）；
// 同一天只跑一次（以排程觸發日的本地日期去重，手動「立即整理」不受限）。

import { listDiag, recordDiag, type DiagEntry} from './diagnostics';
import { addDaysLocal } from './util';
import { backupCorruptValue } from './storageCore';
import {
listMemoryEntries,
normalizeMemoryKey,
replaceMemoryEntries,
type MemoryEntry,
} from './memoryProfile';
import {
listSchedules,
upsertScheduleWithId,
type ScheduleRecord,
} from './scheduleStore';
import { createTaskRecord, listTaskRecords, transitionTask} from './taskMachine';
import { listGoals} from './goalStore';
import { modelStatsSummary, perfSummary} from './perf';
import { syncModels} from './modelSync';
import { protectedIdsFor } from './paidModelCore';
import { loadKeys, loadSettings, saveKeys} from './store';
import { isNative, LocalModel} from './native';
import { refreshCautionNotes, runCapabilityProbes} from './failureLearning';
import { runModelVerification} from './modelVerify';
import { compareVersions, seriesKey} from './modelSeriesCore';
import { canonicalProviderId} from './keyDedupeCore';

export const NIGHTLY_SCHEDULE_ID = 'nightly-consolidation';
const CONFIG_KEY = 'ai-company-nightly-v1';
const REPORT_KEY = 'ai-company-nightly-report-v1';
/** 已完成／已過期承諾保留天數，超過就清掉 */
export const STALE_COMMITMENT_DAYS = 90;

export interface NightlyConfig {
enabled: boolean;
hour: number;
minute: number;
/** 上次成功整理時間（epoch ms），沒跑過為 0 */
lastRunAt: number;
/** 上次整理對應的排程日期（本地 YYYY-M-D，去重用；手動整理不寫） */
lastRunForDate?: string;
}

/** 預設開啟：整理是本機輕量工作，半夜跑不打擾；使用者可在設定頁關閉 */
export const DEFAULT_NIGHTLY: NightlyConfig = { enabled: true, hour: 3, minute: 0, lastRunAt: 0};

export function loadNightlyConfig(): NightlyConfig {
let raw: string | null = null;
try {
raw = localStorage.getItem(CONFIG_KEY);
if (!raw) return {...DEFAULT_NIGHTLY};
const parsed = JSON.parse(raw) as Partial<NightlyConfig>;
const hour = Number(parsed.hour);
const minute = Number(parsed.minute);
return {
enabled: parsed.enabled!== false,
hour: Number.isFinite(hour) && hour >= 0 && hour <= 23? Math.floor(hour): 3,
minute: Number.isFinite(minute) && minute >= 0 && minute <= 59? Math.floor(minute): 0,
lastRunAt: typeof parsed.lastRunAt === 'number' && parsed.lastRunAt > 0? parsed.lastRunAt: 0,
lastRunForDate: typeof parsed.lastRunForDate === 'string'? parsed.lastRunForDate: undefined,
};
} catch {
if (raw) backupCorruptValue(CONFIG_KEY, raw);
return {...DEFAULT_NIGHTLY};
}
}

function persistConfig(cfg: NightlyConfig): void {
try {
localStorage.setItem(CONFIG_KEY, JSON.stringify(cfg));
} catch {
/* 存不下就算了 */
}
}

export function saveNightlyConfig(cfg: NightlyConfig): NightlyConfig {
const clean: NightlyConfig = {
enabled: cfg.enabled === true,
hour: Math.min(23, Math.max(0, Math.floor(cfg.hour) || 0)),
minute: Math.min(59, Math.max(0, Math.floor(cfg.minute) || 0)),
lastRunAt: cfg.lastRunAt > 0? cfg.lastRunAt: loadNightlyConfig().lastRunAt,
lastRunForDate: cfg.lastRunForDate ?? loadNightlyConfig().lastRunForDate,
};
persistConfig(clean);
syncNightlySchedule(clean);
return clean;
}

/** 依開關狀態建立／更新／移除夜間整理排程（App 啟動與設定變更時呼叫） */
export function syncNightlySchedule(
cfg: NightlyConfig = loadNightlyConfig(),
): ScheduleRecord | null {
try {
if (!cfg.enabled) return upsertScheduleWithId(NIGHTLY_SCHEDULE_ID, null);
return upsertScheduleWithId(NIGHTLY_SCHEDULE_ID, {
kind: 'task',
title: '夜間整理',
prompt: '夜間整理：整理長期記憶、彙整自檢統計、把昨天摘要寫進紀錄。',
recurrence: { type: 'daily', hour: cfg.hour, minute: cfg.minute},
builtin: 'nightly',
});
} catch (e) {
recordDiag({
category: 'native',
source: 'nightly.sync',
message: '夜間整理排程同步失敗：' + (e instanceof Error? e.message: String(e)).slice(0, 160),
});
return null;
}
}

// ---------------------------------------------------------------------------
// 純函式：記憶整理（可測）
// ---------------------------------------------------------------------------

export interface ConsolidationStats {
before: number;
after: number;
/** 同主題／同內容重複被合併掉的條數 */
deduped: number;
/** 這次掃描新標記為已過期的承諾數 */
expiredNow: number;
/** 清掉的很舊已完成／已過期承諾數 */
prunedStale: number;
}

export interface ConsolidationResult {
entries: MemoryEntry[];
stats: ConsolidationStats;
}

/**
* 整理長期記憶（純函式，不碰儲存）：
* - 承諾到期掃描：active 且 expiresAt 已過 → expired。
* - 去重／衝突：同類別＋同主題（正規化）只留 updatedAt 最新一條（衝突最新勝）；
* 同類別＋同內容也只留最新。已完成／已過期承諾不參與去重（保留歷史），
* 但與 active 同主題時 active 勝出、舊的直接清掉，避免之後又被誤認。
* - 清理：已完成／已過期超過 STALE_COMMITMENT_DAYS 天的承諾刪除。
*/
export function consolidateMemory(entries: MemoryEntry[], now: number): ConsolidationResult {
const stats: ConsolidationStats = {
before: entries.length,
after: 0,
deduped: 0,
expiredNow: 0,
prunedStale: 0,
};
const staleBefore = now - STALE_COMMITMENT_DAYS * 86_400_000;
const kept: MemoryEntry[] = [];
const bySubject = new Map<string, MemoryEntry>();
const byText = new Map<string, MemoryEntry>();
// 新到舊處理：先到先得，舊的同鍵直接丟
const sorted = [...entries].sort((a, b) => b.updatedAt - a.updatedAt);
for (const raw of sorted) {
const e: MemoryEntry = {...raw};
if (e.category === 'commitments' && e.status === 'active' && e.expiresAt && e.expiresAt < now) {
e.status = 'expired';
stats.expiredNow += 1;
}
if (e.status!== 'active' && e.updatedAt < staleBefore) {
stats.prunedStale += 1;
continue;
}
const subjectKey = e.category + '|' + normalizeMemoryKey(e.subject);
const textKey = e.category + '|' + normalizeMemoryKey(e.text);
if (e.status === 'active') {
if (bySubject.has(subjectKey) || byText.has(textKey)) {
stats.deduped += 1;
continue;
}
bySubject.set(subjectKey, e);
byText.set(textKey, e);
kept.push(e);
} else {
// 已完成／已過期：與已保留的 active 同主題就清掉（active 已取代它）
if (bySubject.has(subjectKey)) {
stats.deduped += 1;
continue;
}
kept.push(e);
}
}
stats.after = kept.length;
return { entries: kept, stats};
}

// ---------------------------------------------------------------------------
// 純函式：診斷彙整＋報告組裝＋錯過補跑判定（可測）
// ---------------------------------------------------------------------------

export interface DiagDigest {
total: number;
byCategory: Array<{ category: string; count: number}>;
topSources: Array<{ source: string; count: number}>;
}

/** 最近 windowMs 內的診斷彙整 */
export function digestDiagnostics(
entries: DiagEntry[],
now: number,
windowMs = 24 * 60 * 60 * 1000,
): DiagDigest {
const recent = entries.filter((e) => now - e.t <= windowMs);
const cat = new Map<string, number>();
const src = new Map<string, number>();
for (const e of recent) {
cat.set(e.category, (cat.get(e.category)?? 0) + 1);
src.set(e.source, (src.get(e.source)?? 0) + 1);
}
const sortDesc = (m: Map<string, number>) =>
[...m.entries()].sort((a, b) => b[1] - a[1]);
return {
total: recent.length,
byCategory: sortDesc(cat).map(([category, count]) => ({ category, count})),
topSources: sortDesc(src).slice(0, 5).map(([source, count]) => ({ source, count})),
};
}

export interface NightlyReportData {
dateLabel: string;
missed: boolean;
batteryNote: string;
consolidation: ConsolidationStats;
memoryByCategory: Array<{ category: string; count: number}>;
diag: DiagDigest;
perfLines: string[];
modelLines: string[];
daySummary: string;
recordSaved: boolean;
recordNote?: string;
}

export function buildNightlyReport(data: NightlyReportData): string {
const c = data.consolidation;
const lines: string[] = [];
lines.push('🌙 夜間整理自檢報告（' + data.dateLabel + (data.missed? '，錯過後補跑': '') + '）');
lines.push(
'長期記憶：' + c.before + ' → ' + c.after + ' 條' +
'（合併重複／衝突 ' + c.deduped + '、新標記過期承諾 ' + c.expiredNow +
'、清理舊承諾 ' + c.prunedStale + '）',
);
if (data.memoryByCategory.length) {
lines.push(
'記憶分佈：' + data.memoryByCategory.map((x) => x.category + ' ' + x.count).join('、'),
);
}
if (data.diag.total === 0) {
lines.push('診斷：過去 24 小時沒有錯誤紀錄。');
} else {
lines.push(
'診斷：過去 24 小時 ' + data.diag.total + ' 筆（' +
data.diag.byCategory.map((x) => x.category + ' ' + x.count).join('、') + '）' +
(data.diag.topSources.length
? '；主要來源：' + data.diag.topSources.map((x) => x.source + '×' + x.count).join('、')
: ''),
);
}
if (data.modelLines.length) {
lines.push('模型實測（本次開著期間）：');
lines.push(...data.modelLines.slice(0, 8).map((l) => '- ' + l));
} else {
lines.push('模型實測：本次開著期間還沒有量測資料（統計重開 App 後重新量測）。');
}
if (data.perfLines.length) {
lines.push('效能：' + data.perfLines.slice(0, 4).join('；'));
}
lines.push('昨日摘要：' + data.daySummary);
lines.push(
data.recordSaved
? '昨日摘要已寫進紀錄，之後可用 rag_search 查。'
: '昨日摘要未寫進紀錄' + (data.recordNote? '（' + data.recordNote + '）': '') + '。',
);
lines.push('電池：' + data.batteryNote);
return lines.join('\n');
}

/**
* 純函式：現在開 App，夜間整理是不是「錯過了、該補跑」。
* 規則：已啟用；最近一次預定時間（今天或昨天設定的時刻）已過；
* 距預定時間不超過 24 小時；且上次成功整理早於那個預定時間。
* 回傳該次預定時間（補跑用），不用補跑回 null。
*/
export function missedNightlyDueAt(cfg: NightlyConfig, now: number): number | null {
if (!cfg.enabled) return null;
// 從未跑過（剛更新／剛開啟）：不算錯過，等今晚排程第一次跑，避免白天突然整理＋跳報告
if (!cfg.lastRunAt) return null;
const d = new Date(now);
const todayDue = new Date(d.getFullYear(), d.getMonth(), d.getDate(), cfg.hour, cfg.minute).getTime();
const due = todayDue <= now? todayDue: addDaysLocal(todayDue, -1);
if (now - due > 24 * 60 * 60 * 1000) return null;
if (cfg.lastRunAt >= due) return null;
return due;
}

function localDateKey(ms: number): string {
const d = new Date(ms);
return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
}

// ---------------------------------------------------------------------------
// 報告儲存（晨報附上／早上開 App 浮現）
// ---------------------------------------------------------------------------

export interface NightlyReport {
at: number;
text: string;
surfaced: boolean;
}

export function loadNightlyReport(): NightlyReport | null {
let raw: string | null = null;
try {
raw = localStorage.getItem(REPORT_KEY);
if (!raw) return null;
const parsed = JSON.parse(raw) as Partial<NightlyReport>;
if (typeof parsed.at!== 'number' || typeof parsed.text!== 'string' ||!parsed.text) return null;
return { at: parsed.at, text: parsed.text, surfaced: parsed.surfaced === true};
} catch {
if (raw) backupCorruptValue(REPORT_KEY, raw);
return null;
}
}

function saveNightlyReport(report: NightlyReport): void {
try {
localStorage.setItem(REPORT_KEY, JSON.stringify(report));
} catch {
/* 存不下就算了 */
}
}

export function markNightlyReportSurfaced(): void {
const report = loadNightlyReport();
if (report &&!report.surfaced) saveNightlyReport({...report, surfaced: true});
}

/**
* 早上開 App 時浮現昨夜報告（沒開晨報時的路徑）：報告還沒浮現過、
* 且現在已是早上 6 點後（或報告已超過 12 小時），就以 CEO 訊息顯示一次。
* scheduleRuntime 初始化時呼叫；回傳是否浮現了。
*/
export async function surfaceNightlyReportIfDue(now: number = Date.now()): Promise<boolean> {
try {
const report = loadNightlyReport();
if (!report || report.surfaced) return false;
const hour = new Date(now).getHours();
if (hour < 6 && now - report.at < 12 * 60 * 60 * 1000) return false;
const { addCeoMessage, hydrateCeo} = await import('./ceoStore');
await hydrateCeo().catch(() => undefined);
addCeoMessage({ role: 'assistant', text: report.text, kind: 'note'});
markNightlyReportSurfaced();
return true;
} catch {
return false;
}
}

// ---------------------------------------------------------------------------
// 執行
// ---------------------------------------------------------------------------

async function batteryNote(): Promise<string> {
try {
const nav = navigator as Navigator & {
getBattery?: () => Promise<{ charging: boolean; level: number}>;
};
if (typeof nav.getBattery === 'function') {
const b = await nav.getBattery();
return (
(b.charging? '充電中': '未充電') + '，電量約 ' + Math.round(b.level * 100) +
'%（整理是本機輕量運算，不因未充電延後）'
);
}
} catch {
/* 拿不到就照實說 */
}
return '此環境拿不到充電狀態（原生層無電池 API）；整理是本機輕量運算，照常執行';
}

/** 「昨天」摘要（本地日期的前一天）：CEO 訊息、任務結果、排程觸發、目標狀態 */
async function buildDaySummary(now: number): Promise<string> {
const d = new Date(now);
const todayStart = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
const yStart = addDaysLocal(todayStart, -1);
const yLabel =
new Date(yStart).getFullYear() + '-' +
String(new Date(yStart).getMonth() + 1).padStart(2, '0') + '-' +
String(new Date(yStart).getDate()).padStart(2, '0');
const parts: string[] = [yLabel];
try {
const { getCeoState, hydrateCeo} = await import('./ceoStore');
await hydrateCeo().catch(() => undefined);
const msgs = getCeoState().messages.filter((m) => m.at >= yStart && m.at < todayStart);
const userMsgs = msgs.filter((m) => m.role === 'user').length;
parts.push('CEO 對話 ' + msgs.length + ' 則（使用者 ' + userMsgs + ' 則）');
} catch {
parts.push('CEO 對話資料讀不到');
}
const tasks = listTaskRecords().filter((t) => t.createdAt >= yStart && t.createdAt < todayStart);
if (tasks.length) {
const ok = tasks.filter((t) => t.state === 'succeeded').length;
const bad = tasks.filter((t) => t.state === 'failed' || t.state === 'interrupted').length;
parts.push('任務 ' + tasks.length + ' 件（成功 ' + ok + '、失敗／中斷 ' + bad + '）');
} else {
parts.push('沒有任務紀錄');
}
const fired = listSchedules().filter(
(r) => r.lastFiredAt!== undefined && r.lastFiredAt >= yStart && r.lastFiredAt < todayStart,
);
parts.push(fired.length? '排程觸發 ' + fired.length + ' 個': '排程未觸發');
const goals = listGoals();
const active = goals.filter((g) => g.status === 'active').length;
const doneYesterday = goals.filter(
(g) => g.completedAt!== undefined && g.completedAt >= yStart && g.completedAt < todayStart,
).length;
parts.push('目標進行中 ' + active + ' 個' + (doneYesterday? '，昨天完成 ' + doneYesterday + ' 個': ''));
return parts.join('；') + '。';
}

let running = false;

/**
* 夜間整理入口（排程觸發／錯過補跑／設定頁手動）。
* 排程觸發同一天只跑一次（firedAt 的本地日期與上次整理同日就跳過）；
* manual=true 時不受此限。回傳報告文字；跳過時回 null。
*/
export async function runNightlyConsolidation(
firedAt: number,
missed: boolean,
manual = false,
): Promise<string | null> {
if (running) return null;
const cfg = loadNightlyConfig();
// 關閉夜間整理時排程觸發／補跑都不跑（手動「立即整理」不受限）
if (!manual && !cfg.enabled) return null;
// 以排程日期去重（整理跨午夜完成也不會同一排程日跑兩次）
if (!manual && cfg.lastRunForDate === localDateKey(firedAt)) {
return null;
}
if (!manual && !cfg.lastRunForDate && cfg.lastRunAt && localDateKey(cfg.lastRunAt) === localDateKey(firedAt)) {
return null;
}
running = true;
const taskRecordId = 'nightly-run:' + firedAt;
createTaskRecord({
id: taskRecordId,
kind: 'ceo',
label: '夜間整理',
step: manual? '手動整理': missed? '錯過後補跑': '夜間整理觸發',
resumeRef: 'schedule:' + NIGHTLY_SCHEDULE_ID,
});
transitionTask(taskRecordId, 'running', { step: '整理長期記憶與自檢統計'});
try {
const now = Date.now();
const { entries, stats} = consolidateMemory(listMemoryEntries(now), now);
replaceMemoryEntries(entries);
const byCat = new Map<string, number>();
for (const e of entries) byCat.set(e.category, (byCat.get(e.category)?? 0) + 1);
const daySummary = await buildDaySummary(now);
// 模型自動迭代（v0.50.66）：夜間強制同步各 provider 模型清單
let modelSyncLine = '';
// 失敗學習＋能力健康（v0.50.79）：注意事項每晚重算；探測每顆模型一週一次節流，
// 每輪上限 6 顆、每顆 2 個小請求（JSON／工具呼叫，不看速度）
let learningLines: string[] = [];
try {
const notes = refreshCautionNotes(now);
learningLines.push('失敗學習注意事項：' + notes.length + ' 條（注入 CEO prompt 預算 600 字、30 天到期，可在設定刪除）');
} catch {
/* 分析失敗不擋夜間整理 */
}
try {
const [syncKeys, syncSettings] = await Promise.all([loadKeys(), loadSettings()]);
const protectedIds = protectedIdsFor(syncKeys, syncSettings.ceoCodingModel);
const syncResult = await syncModels(syncKeys, {
force: true,
protectedIds,
});
let currentKeys = syncResult.keys;
if (syncResult.changed) await saveKeys(currentKeys, { mergeBase: syncKeys });
modelSyncLine = '模型同步與驗證：新增 ' + syncResult.added.length + '、移除 ' + syncResult.removed.length + '、晉升 ' + syncResult.promoted.length + (syncResult.errors.length ? '、失敗 ' + syncResult.errors.length + ' 家' : '');
// 與手動按鈕同一管線：同步→免費證據閘門→基本＋CEO 模擬實測→健康探測。
// 夜間只測到期者（節流）；舊系列不探測（排除後原樣併回）。
try {
const bare = (m: string) => (m || '').toLowerCase().split('/').pop() || '';
const isOlder = (k: (typeof currentKeys)[number]) => {
const sameProv = currentKeys.filter((o) => o.id !== k.id && canonicalProviderId(o.provider) === canonicalProviderId(k.provider));
if (/^command-r([-_]|$)/.test(bare(k.model)) && sameProv.some((o) => /^command-a([-_]|$)/.test(bare(o.model)))) return true;
return sameProv.some((o) => seriesKey(o.provider, o.model) === seriesKey(k.provider, k.model) && compareVersions(o.model, k.model) > 0);
};
const excluded = currentKeys.filter(isOlder);
const excludedIds = new Set(excluded.map((k) => k.id));
const verify = await runModelVerification(currentKeys.filter((k) => !excludedIds.has(k.id)), {});
const mergedById = new Map(verify.keys.map((k) => [k.id, k]));
for (const k of excluded) if (!mergedById.has(k.id)) mergedById.set(k.id, k);
const merged = currentKeys.map((k) => mergedById.get(k.id)).filter((k): k is (typeof currentKeys)[number] => !!k);
if (JSON.stringify(merged) !== JSON.stringify(currentKeys)) {
await saveKeys(merged, { mergeBase: currentKeys });
currentKeys = merged;
}
if (!verify.skipped) {
learningLines.push('模型實測驗證：測 ' + verify.probed + ' 顆、實測可用 ' + verify.summary.verified + '、待驗證 ' + verify.summary.unverified);
}
} catch {
/* 驗證失敗不擋夜間整理 */
}
try {
const probe = await runCapabilityProbes(currentKeys, { protectedIds, now });
if (probe.changed) await saveKeys(probe.keys, { mergeBase: currentKeys });
if (!probe.skipped) {
learningLines.push(
'模型健康探測：探 ' + probe.probed + ' 顆' +
(probe.inconclusive ? '、暫時性錯誤不計分 ' + probe.inconclusive + ' 顆' : '') +
(probe.demotedNow.length ? '、新降權 ' + probe.demotedNow.join('、') : '') +
(probe.recoveredNow.length ? '、恢復 ' + probe.recoveredNow.join('、') : ''),
);
}
} catch {
/* 探測失敗不擋夜間整理 */
}
} catch {
/* 同步失敗不擋夜間整理 */
}
let recordSaved = false;
let recordNote: string | undefined;
if (isNative()) {
try {
const r = await LocalModel.ragAdd({
text: '' + daySummary,
source: 'nightly',
});
recordSaved =!!r.ok;
if (!recordSaved) recordNote = r.reason || '紀錄寫入未成功';
} catch (e) {
recordNote = '紀錄寫入失敗：' + (e instanceof Error? e.message: String(e)).slice(0, 80);
}
} else {
recordNote = '此環境沒有本機紀錄庫（僅 Android）';
}
const d = new Date(now);
const report = buildNightlyReport({
dateLabel:
d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' +
String(d.getDate()).padStart(2, '0'),
missed,
batteryNote: await batteryNote(),
consolidation: stats,
memoryByCategory: [...byCat.entries()].map(([category, count]) => ({ category, count})),
diag: digestDiagnostics(listDiag(), now),
perfLines: perfSummary(),
modelLines: [...(modelSyncLine ? [modelSyncLine] : []), ...learningLines, ...modelStatsSummary()],
daySummary,
recordSaved,
recordNote,
});
saveNightlyReport({ at: now, text: report, surfaced: false});
persistConfig({...loadNightlyConfig(), lastRunAt: now, ...(manual? {}: { lastRunForDate: localDateKey(firedAt)})});
transitionTask(taskRecordId, 'succeeded', {
step:
'記憶 ' + stats.before + ' → ' + stats.after + ' 條，報告已存（晨報／早上開 App 浮現）',
});
return report;
} catch (e) {
transitionTask(taskRecordId, 'failed', { error: e, step: '夜間整理失敗'});
recordDiag({
category: 'tool',
source: 'nightly.run',
message: '夜間整理失敗：' + (e instanceof Error? e.message: String(e)).slice(0, 160),
});
throw e;
} finally {
running = false;
}
}

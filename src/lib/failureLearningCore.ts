// 失敗學習＋模型能力健康檢查核心（v0.50.79）：純函式＋本機儲存（localStorage 有守衛，
// Node 測試環境可直接 import）。夜間整理分析診斷／效能紀錄，推導出精簡的
// 「注意事項」注入 CEO prompt；能力探測（JSON／格式／工具呼叫，不看速度）
// 的評分與降權判定也在這裡，執行層在 failureLearning.ts。

import { backupCorruptValue } from './storageCore.ts';

export interface DiagLike {
t: number;
category: string;
source: string;
message: string;
meta?: Record<string, string | number | boolean>;
}

export interface PerfLike {
name: string;
ms: number;
at: number;
detail?: string;
}

export type CautionKind = 'model-task' | 'tool-param' | 'tool-repeat' | 'model-slow' | 'format';

export interface CautionNote {
id: string;
/** 去重鍵：同鍵只留一條，夜間重算時更新次數與到期日 */
key: string;
kind: CautionKind;
text: string;
count: number;
firstSeen: number;
lastSeen: number;
/** lastSeen + 30 天；過期自動清掉，不再注入 */
expiresAt: number;
}

export const CAUTION_MAX_NOTES = 12;
export const CAUTION_PROMPT_BUDGET = 600;
export const CAUTION_EXPIRY_MS = 30 * 86_400_000;
export const CAUTION_WINDOW_MS = 14 * 86_400_000;

const DAY = 86_400_000;

function shortModel(provider: string, model: string): string {
const m = (model || '').trim();
const label = m? (provider? provider + '/' + m: m): provider || '未知模型';
return label.length > 48? label.slice(0, 47) + '…': label;
}

/** 錯誤訊息歸類（給注意事項措辭用）：只分得出「該怎麼避開」的幾類 */
export function failureKindOf(entry: DiagLike): string {
const msg = entry.message || '';
if (entry.category === 'rate_limit' || /\b429\b|rate.?limit|too many requests/i.test(msg)) return 'rate_limit';
if (entry.category === 'timeout' || /逾時|timeout/i.test(msg)) return 'timeout';
if (entry.category === 'auth' || /\b401\b|\b403\b|api.?key|unauthorized/i.test(msg)) return 'auth';
if (/413|too large|context|上下文|token.*(上限|超過)|maximum.*tokens/i.test(msg)) return 'too_large';
if (/沒有回傳內容|empty|空回覆/i.test(msg)) return 'empty';
if (entry.category === 'parse' || /無法解析|parse|JSON/i.test(msg)) return 'parse';
if (/參數|parameter|argument|required|missing|invalid.*(field|type)|型別/i.test(msg)) return 'param';
return entry.category || 'unknown';
}

const KIND_ADVICE: Record<string, string> = {
rate_limit: '容易被限流：不要連續重試同一顆，改用備援模型或縮短請求',
timeout: '容易逾時：長任務拆小、縮短上下文，或改用較快的備援',
auth: '金鑰／權限常出錯：先確認設定裡的金鑰，不要反覆重試',
too_large: '上下文容易爆上限：先壓縮／摘要再送，不要原樣重送長 prompt',
empty: '常回空內容：加大輸出額度或換備援，不要原樣重試',
parse: '回覆格式常無法解析：要求它只回指定格式（JSON 不要加說明或 code fence）',
param: '參數常被拒：逐項核對必填參數與型別後再呼叫',
};

interface Group {
key: string;
kind: CautionKind;
count: number;
firstSeen: number;
lastSeen: number;
kinds: Map<string, number>;
makeText: (count: number, topKind: string) => string;
}

function topKind(g: Group): string {
let best = 'unknown';
let bestN = -1;
for (const [k, n] of g.kinds) {
if (n > bestN) {
best = k;
bestN = n;
}
}
return best;
}

/**
* 從診斷＋效能紀錄推導注意事項（純函式）。
* - 模型×任務：llm.chat 診斷帶 meta.provider/model/task（v0.50.79 起記錄），
* 同組 14 天內失敗 >=3 次成一條；舊紀錄沒有 meta 就不硬湊模型名。
* - 工具參數錯誤：ceo.tool.<name> 且訊息像參數問題，>=2 次成一條。
* - 重複動作／未知工具／未載入工具組：>=2 次成一條。
* - 格式解析失敗（finish-check 等 parse）：>=3 次成一條。
* - 效能：模型呼叫平均 >=20 秒且 >=3 次，提醒長任務避開（只提醒不降權）。
* 使用者取消（user_cancel）不算失敗學習素材。
*/
export function deriveCautionNotes(
entries: DiagLike[],
perf: PerfLike[],
now: number,
opts: { windowMs?: number} = {},
): CautionNote[] {
const windowMs = opts.windowMs?? CAUTION_WINDOW_MS;
const since = now - windowMs;
const groups = new Map<string, Group>();
const add = (
key: string,
kind: CautionKind,
at: number,
failKind: string,
makeText: Group['makeText'],
) => {
let g = groups.get(key);
if (!g) {
g = { key, kind, count: 0, firstSeen: at, lastSeen: at, kinds: new Map(), makeText};
groups.set(key, g);
}
g.count += 1;
g.firstSeen = Math.min(g.firstSeen, at);
g.lastSeen = Math.max(g.lastSeen, at);
g.kinds.set(failKind, (g.kinds.get(failKind)?? 0) + 1);
};

for (const e of entries) {
if (!e || typeof e.t!== 'number' || e.t < since || e.t > now + DAY) continue;
if (e.category === 'user_cancel') continue;
const meta = e.meta?? {};
const failKind = failureKindOf(e);

// 模型×任務（llm.chat 是唯一帶模型身分的來源，避免與 ceo.model 重複計數）
if (e.source === 'llm.chat' && (meta.model || meta.provider)) {
const provider = String(meta.provider?? '');
const model = String(meta.model?? '');
const task = String(meta.task?? 'general');
const label = shortModel(provider, model);
add('model:' + provider + ':' + model + ':' + task, 'model-task', e.t, failKind, (count, top) =>
'模型 ' + label + ' 做 ' + task + ' 任務近 14 天失敗 ' + count + ' 次' +
(KIND_ADVICE[top]? '（' + KIND_ADVICE[top] + '）': '，先換備援模型再排查') + '。',
);
continue;
}

// 工具參數／執行錯誤
const toolMatch = /^ceo\.tool\.([a-z0-9_]+)$/i.exec(e.source);
if (toolMatch && toolMatch[1]!== 'unknown') {
const tool = String(meta.tool?? toolMatch[1]);
const isParam = meta.param === true || failKind === 'param';
if (isParam) {
add('tool-param:' + tool, 'tool-param', e.t, failKind, (count) =>
'工具 ' + tool + ' 近 14 天參數錯誤 ' + count + ' 次：呼叫前逐項核對必填參數名稱與型別，' +
'失敗先讀錯誤訊息改參數，不要用相同參數原樣重試。',
);
}
continue;
}
if (e.source === 'ceo.tool.unknown' || e.source === 'ceo.tool-group.expand') {
const tool = String(meta.tool?? '');
add('tool-unknown:' + (tool || 'any'), 'tool-repeat', e.t, failKind, (count) =>
'近 14 天呼叫了 ' + count + ' 次不存在／未載入的工具' + (tool? '（' + tool + '）': '') +
'：只用系統提示清單裡的工具名稱，不要自創工具名。',
);
continue;
}
if (e.source === 'ceo.repeat-action') {
const tool = String(meta.tool?? '');
add('tool-repeat:' + (tool || 'any'), 'tool-repeat', e.t, failKind, (count) =>
'工具 ' + (tool || '（未記名）') + ' 近 14 天被偵測到 ' + count + ' 次相同參數重複呼叫：' +
'同參數失敗或沒進展就換做法／換參數，不要連續重打。',
);
continue;
}
if (e.category === 'parse' && /finish-check|parse|JSON/i.test(e.source + ' ' + e.message)) {
add('format:parse', 'format', e.t, 'parse', (count) =>
'近 14 天有 ' + count + ' 次回覆格式無法解析：要求只回指定 JSON、不要加說明文字或 code fence，' +
'欄位名稱照規格不要自創。',
);
}
}

// 效能：慢模型提醒（detail 是模型 label；只提醒，不當能力失敗）
const slow = new Map<string, { n: number; total: number; last: number; first: number}>();
for (const p of perf) {
if (!p || p.name!== '模型呼叫' ||!p.detail || p.at < since || p.at > now + DAY) continue;
const cur = slow.get(p.detail)?? { n: 0, total: 0, last: p.at, first: p.at};
cur.n += 1;
cur.total += p.ms;
cur.last = Math.max(cur.last, p.at);
cur.first = Math.min(cur.first, p.at);
slow.set(p.detail, cur);
}
for (const [label, s] of slow) {
if (s.n < 3) continue;
const avg = s.total / s.n;
if (avg < 20_000) continue;
const g: Group = {
key: 'model-slow:' + label,
kind: 'model-slow',
count: s.n,
firstSeen: s.first,
lastSeen: s.last,
kinds: new Map([['timeout', s.n]]),
makeText: (count) =>
'模型 ' + shortModel('', label) + ' 近 14 天平均回應約 ' + Math.round(avg / 1000) +
' 秒（' + count + ' 次）：趕時間或短任務優先用較快的備援，長任務才排它。',
};
groups.set(g.key, g);
}

const notes: CautionNote[] = [];
for (const g of groups.values()) {
const min = g.kind === 'tool-param' || g.kind === 'tool-repeat'? 2: 3;
if (g.count < min) continue;
notes.push({
id: g.key,
key: g.key,
kind: g.kind,
text: g.makeText(g.count, topKind(g)).slice(0, 160),
count: g.count,
firstSeen: g.firstSeen,
lastSeen: g.lastSeen,
expiresAt: g.lastSeen + CAUTION_EXPIRY_MS,
});
}
return sortNotes(notes).slice(0, CAUTION_MAX_NOTES);
}

function sortNotes(notes: CautionNote[]): CautionNote[] {
return [...notes].sort((a, b) => b.count - a.count || b.lastSeen - a.lastSeen);
}

/**
* 合併既有與新推導的注意事項：同 key 去重（次數取新推導值、firstSeen 取最早、
* 到期日依 lastSeen 往後延 30 天）；已過期（expiresAt <= now）清掉；
* 沒再被推導到的舊條目保留到到期為止（診斷環形緩衝會先洗掉舊紀錄，
* 不能因為這次沒看到就立刻忘記）。上限 CAUTION_MAX_NOTES 條。
*/
export function mergeCautionNotes(
existing: CautionNote[],
derived: CautionNote[],
now: number,
): CautionNote[] {
const byKey = new Map<string, CautionNote>();
for (const n of existing) {
if (n && n.key && n.expiresAt > now) byKey.set(n.key, {...n});
}
for (const d of derived) {
const prev = byKey.get(d.key);
byKey.set(d.key, {
...d,
firstSeen: prev? Math.min(prev.firstSeen, d.firstSeen): d.firstSeen,
lastSeen: prev? Math.max(prev.lastSeen, d.lastSeen): d.lastSeen,
expiresAt: Math.max(prev?.expiresAt?? 0, d.lastSeen + CAUTION_EXPIRY_MS),
});
}
return sortNotes([...byKey.values()].filter((n) => n.expiresAt > now)).slice(0, CAUTION_MAX_NOTES);
}

/** 注入 CEO prompt 的注意事項區塊：整行取捨，總長不超過 budget（預設 600 字） */
export function formatCautionPrompt(notes: CautionNote[], now: number, budget = CAUTION_PROMPT_BUDGET): string {
const live = sortNotes(notes.filter((n) => n && n.expiresAt > now && n.text));
if (!live.length) return '';
const header = '【失敗學習注意事項】（夜間整理從最近失敗紀錄歸納，避開這些坑；與使用者當下指示衝突時以使用者為準）';
if (header.length > budget) return '';
const lines = [header];
let used = header.length;
for (const n of live) {
const line = '- ' + n.text;
if (used + 1 + line.length > budget) continue;
lines.push(line);
used += 1 + line.length;
}
return lines.length > 1? lines.join('\n'): '';
}

// ---------------------------------------------------------------------------
// 能力健康探測評分（格式／JSON／工具呼叫；不看速度，延遲不進分數）
// ---------------------------------------------------------------------------

export interface ProbeScore {
/** 0-100：JSON 40 + 格式 30 + 工具呼叫 30 */
score: number;
json: boolean;
format: boolean;
tool: boolean;
}

/** 解析探測 JSON 回覆：容忍 code fence 但格式分扣掉；欄位值必須正確 */
export function scoreJsonProbe(text: string): { json: boolean; format: boolean} {
const raw = String(text?? '').trim();
if (!raw) return { json: false, format: false};
const fenced = /^```/.test(raw);
const stripped = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
let parsed: unknown;
try {
parsed = JSON.parse(stripped);
} catch {
return { json: false, format: false};
}
if (!parsed || typeof parsed!== 'object') return { json: false, format: false};
const obj = parsed as Record<string, unknown>;
const valuesOk = obj.ok === true && Number(obj.answer) === 7;
if (!valuesOk) return { json: false, format: false};
// 格式：只有 JSON 本體、沒有多餘說明／fence，且沒有多出亂加的欄位
const extraKeys = Object.keys(obj).filter((k) => k!== 'ok' && k!== 'answer');
const format =!fenced && stripped === raw && extraKeys.length === 0;
return { json: true, format};
}

/** 工具呼叫探測：必須呼叫 probe_ping 且參數 n=7 */
export function scoreToolProbe(
toolCalls: Array<{ name: string; args?: Record<string, unknown>}> | undefined,
): boolean {
if (!Array.isArray(toolCalls) ||!toolCalls.length) return false;
return toolCalls.some((c) => c && c.name === 'probe_ping' && Number(c.args?.n) === 7);
}

export function combineProbeScore(
  jsonText: string,
  toolCalls: Array<{ name: string; args?: Record<string, unknown> }> | undefined,
): ProbeScore {
const j = scoreJsonProbe(jsonText);
const tool = scoreToolProbe(toolCalls);
return {
json: j.json,
format: j.format,
tool,
score: (j.json? 40: 0) + (j.format? 30: 0) + (tool? 30: 0),
};
}

/** 探測錯誤是不是「暫時性」：限流／逾時／網路／金鑰／額度不算能力失敗，不降權 */
export function isTransientProbeError(message: string): boolean {
return /\b(401|403|408|409|425|429|5\d\d)\b|rate.?limit|too many|逾時|timeout|network|fetch failed|金鑰|額度|billing|quota|overloaded|temporarily/i.test(
String(message?? ''),
);
}

export interface HealthRecord {
/** provider:model */
key: string;
provider: string;
model: string;
/** EMA 健康分 0-100；還沒探測過為 null */
score: number | null;
probes: number;
/** 連續能力失敗（單次探測 <60）次數 */
consecutiveFail: number;
/** 因能力失敗被隔離降權（與新模型隔離分開記，恢復時只解除這種） */
demoted: boolean;
lastProbeAt: number;
/** 最近幾次探測分數（新到舊，上限 6） */
history: number[];
}

export const PROBE_INTERVAL_MS = 7 * DAY;
export const PROBE_FAIL_SCORE = 60;
export const PROBE_RECOVER_SCORE = 80;
export const PROBE_DEMOTE_STREAK = 3;
export const PROBE_MAX_PER_RUN = 6;

export function emptyHealth(provider: string, model: string): HealthRecord {
return {
key: provider + ':' + model,
provider,
model,
score: null,
probes: 0,
consecutiveFail: 0,
demoted: false,
lastProbeAt: 0,
history: [],
};
}

/**
* 套用一次探測結果（純函式）：EMA 更新健康分（新分數權重 0.5）；
* 連續 3 次 <60 或最近 3 次平均 <50 → 降權隔離；單次 >=80 → 解除降權、連敗歸零。
*/
export function applyProbeOutcome(prev: HealthRecord, score: number, now: number): HealthRecord {
const clamped = Math.min(100, Math.max(0, Math.round(score)));
const history = [clamped,...(prev.history?? [])].slice(0, 6);
const consecutiveFail = clamped < PROBE_FAIL_SCORE? (prev.consecutiveFail?? 0) + 1: 0;
const last3 = history.slice(0, 3);
const avg3 = last3.length === 3? last3.reduce((a, b) => a + b, 0) / 3: null;
let demoted =!!prev.demoted;
if (clamped >= PROBE_RECOVER_SCORE) demoted = false;
else if (consecutiveFail >= PROBE_DEMOTE_STREAK || (avg3!== null && avg3 < 50)) demoted = true;
return {
...prev,
score: prev.score === null || prev.score === undefined? clamped: Math.round(prev.score * 0.5 + clamped * 0.5),
probes: (prev.probes?? 0) + 1,
consecutiveFail,
demoted,
lastProbeAt: now,
history,
};
}

/** 距上次探測滿一週（或從未探測）才到期；force（手動）不受限 */
export function probeDue(record: HealthRecord | undefined, now: number, force = false): boolean {
if (force) return true;
if (!record ||!record.lastProbeAt) return true;
return now - record.lastProbeAt >= PROBE_INTERVAL_MS;
}

/** 健康分 → 路由能力分調整（-12..+6）；沒探測過不獎不罰 */
export function healthCapabilityDelta(score: number | null | undefined): number {
if (typeof score!== 'number' ||!Number.isFinite(score)) return 0;
return Math.max(-12, Math.min(6, Math.round((score - 70) / 5)));
}

/** 健康分 → 等效延遲倍率（能力差的模型在速度排序也往後排，但不看它本身的速度） */
export function healthLatencyFactor(score: number | null | undefined): number {
if (typeof score!== 'number' ||!Number.isFinite(score)) return 1;
if (score < 50) return 1.6;
if (score < 70) return 1.25;
if (score >= 85) return 0.92;
return 1;
}

// ---------------------------------------------------------------------------
// 本機儲存（注意事項＋健康紀錄；localStorage 不存在時靜默回空）
// ---------------------------------------------------------------------------

const NOTES_KEY = 'ai-company-caution-notes-v1';
const HEALTH_KEY = 'ai-company-model-health-v1';

function storage(): Storage | null {
try {
return typeof localStorage!== 'undefined'? localStorage: null;
} catch {
return null;
}
}

export function loadCautionNotes(): CautionNote[] {
let raw: string | null | undefined = null;
try {
raw = storage()?.getItem(NOTES_KEY);
if (!raw) return [];
const arr = JSON.parse(raw) as unknown;
if (!Array.isArray(arr)) {
backupCorruptValue(NOTES_KEY, raw);
return [];
}
return arr.filter(
(n): n is CautionNote =>
!!n && typeof n === 'object' && typeof (n as CautionNote).key === 'string' &&
typeof (n as CautionNote).text === 'string',
);
} catch {
if (raw) backupCorruptValue(NOTES_KEY, raw);
return [];
}
}

export function saveCautionNotes(notes: CautionNote[]): CautionNote[] {
const clean = sortNotes(notes).slice(0, CAUTION_MAX_NOTES);
try {
storage()?.setItem(NOTES_KEY, JSON.stringify(clean));
} catch {
/* 存不下就算了 */
}
return clean;
}

export function deleteCautionNote(key: string): CautionNote[] {
return saveCautionNotes(loadCautionNotes().filter((n) => n.key!== key));
}

export function clearCautionNotes(): CautionNote[] {
try {
storage()?.removeItem(NOTES_KEY);
} catch {
/* ignore */
}
return [];
}

/** CEO prompt 注入用：讀儲存＋套 600 字預算（ceoPrompt 直接呼叫） */
export function cautionPromptText(now: number = Date.now()): string {
try {
return formatCautionPrompt(loadCautionNotes(), now);
} catch {
return '';
}
}

export interface HealthStore {
byKey: Record<string, HealthRecord>;
lastRunAt: number;
}

export function loadHealthStore(): HealthStore {
let raw: string | null | undefined = null;
try {
raw = storage()?.getItem(HEALTH_KEY);
if (raw) {
const p = JSON.parse(raw) as Partial<HealthStore>;
return {
byKey: p.byKey && typeof p.byKey === 'object'? (p.byKey as Record<string, HealthRecord>): {},
lastRunAt: typeof p.lastRunAt === 'number'? p.lastRunAt: 0,
};
}
} catch {
if (raw) backupCorruptValue(HEALTH_KEY, raw);
}
return { byKey: {}, lastRunAt: 0};
}

export function saveHealthStore(store: HealthStore): void {
try {
storage()?.setItem(HEALTH_KEY, JSON.stringify(store));
} catch {
/* 存不下就算了 */
}
}

export function healthRecordFor(provider?: string, model?: string): HealthRecord | undefined {
if (!provider &&!model) return undefined;
return loadHealthStore().byKey[(provider || '') + ':' + (model || '')];
}

export function healthScoreFor(provider?: string, model?: string): number | null {
const r = healthRecordFor(provider, model);
return r && typeof r.score === 'number'? r.score: null;
}

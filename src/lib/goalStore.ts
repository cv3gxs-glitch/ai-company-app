// 目標追蹤（v0.50.56）：使用者長期目標，存在手機 localStorage。
// CEO 用 create_goal／update_goal／list_goals 維護，設定頁可看、切狀態、刪除；
// 進行中的目標會注入 CEO 系統提示（字數預算）與每日簡報。
// 寫入前遮蔽疑似金鑰；同標題（正規化後相同）的未完成目標不重複建立，
// 回傳既有那筆讓呼叫端改用 update_goal 補進度。沒有核准層。

import { recordDiag, redactSecrets} from './diagnostics';
import { backupCorruptValue } from './storageCore';
import { clearTombstone, recordTombstone, recordTombstones } from './tombstoneCore';

export type GoalStatus = 'active' | 'done' | 'paused';

export interface GoalNote {
at: number;
text: string;
}

export interface Goal {
id: string;
title: string;
status: GoalStatus;
/** 進度筆記（新到舊存，顯示時自己排序），上限 30 條 */
notes: GoalNote[];
/** 下一步（可空） */
nextStep: string;
createdAt: number;
updatedAt: number;
completedAt?: number;
}

const STORE_KEY = 'ai-company-goals-v1';
const MAX_GOALS = 100;
const MAX_TITLE = 120;
const MAX_NOTE = 300;
const MAX_NOTES = 30;
const MAX_NEXT = 200;

export function normalizeGoalTitle(s: string): string {
return String(s?? '')
.toLowerCase()
.replace(/[\s　，。、：:；;！!？?「」『』（）()[\]"'’‘“”·・\-_/\\]/g, '')
.trim();
}

function isGoal(x: unknown): x is Goal {
if (!x || typeof x!== 'object') return false;
const r = x as Record<string, unknown>;
return typeof r.id === 'string' &&!!r.id && typeof r.title === 'string' &&!!r.title.trim();
}

function cleanGoal(g: Goal): Goal {
const status: GoalStatus = g.status === 'done' || g.status === 'paused'? g.status: 'active';
return {
id: g.id,
title: redactSecrets(g.title).slice(0, MAX_TITLE),
status,
notes: (Array.isArray(g.notes)? g.notes: [])
.filter((n) => n && typeof n.text === 'string' && n.text.trim())
.map((n) => ({ at: Number(n.at) || Date.now(), text: redactSecrets(n.text).slice(0, MAX_NOTE)}))
.slice(-MAX_NOTES),
nextStep: redactSecrets(String(g.nextStep?? '')).slice(0, MAX_NEXT),
createdAt: Number(g.createdAt) || Date.now(),
updatedAt: Number(g.updatedAt) || Date.now(),
completedAt: status === 'done' && typeof g.completedAt === 'number'? g.completedAt: undefined,
};
}

function load(): Goal[] {
let raw: string | null = null;
try {
raw = localStorage.getItem(STORE_KEY);
if (!raw) return [];
const parsed = JSON.parse(raw) as unknown;
if (!Array.isArray(parsed)) {
backupCorruptValue(STORE_KEY, raw);
recordDiag({ category: 'parse', source: 'goalStore.load', message: '目標紀錄格式不是陣列，已備份 _corrupt 後忽略'});
return [];
}
return parsed.filter(isGoal).map(cleanGoal);
} catch (e) {
if (raw) backupCorruptValue(STORE_KEY, raw);
recordDiag({
category: 'parse',
source: 'goalStore.load',
message: '目標紀錄讀取失敗，已備份 _corrupt 後忽略：' + (e instanceof Error? e.message: String(e)),
});
return [];
}
}

function save(goals: Goal[]): boolean {
try {
let out = goals;
if (out.length > MAX_GOALS) {
// 超量先丟最舊的已完成，再丟最舊未更新的
const doneOld = out.filter((g) => g.status === 'done').sort((a, b) => a.updatedAt - b.updatedAt);
const drop = new Set<string>();
for (const g of doneOld) {
if (out.length - drop.size <= MAX_GOALS) break;
drop.add(g.id);
}
out = out.filter((g) =>!drop.has(g.id));
if (out.length > MAX_GOALS) {
out = [...out].sort((a, b) => a.updatedAt - b.updatedAt).slice(out.length - MAX_GOALS);
}
}
localStorage.setItem(STORE_KEY, JSON.stringify(out));
return true;
} catch {
return false;
}
}

const STATUS_RANK: Record<GoalStatus, number> = { active: 0, paused: 1, done: 2};

/** 進行中優先、再比更新時間新到舊 */
export function sortGoals(goals: Goal[]): Goal[] {
return [...goals].sort(
(a, b) => STATUS_RANK[a.status] - STATUS_RANK[b.status] || b.updatedAt - a.updatedAt,
);
}

export function listGoals(status?: GoalStatus): Goal[] {
try {
const all = sortGoals(load());
return status? all.filter((g) => g.status === status): all;
} catch {
return [];
}
}

export function getGoal(id: string): Goal | null {
return load().find((g) => g.id === id) || null;
}

/** 依 id 或標題關鍵字找（update_goal 讓模型用標題也能指） */
export function findGoal(query: string): Goal | null {
const q = String(query?? '').trim();
if (!q) return null;
const goals = sortGoals(load());
const key = normalizeGoalTitle(q);
return (
goals.find((g) => g.id === q) ||
goals.find((g) => normalizeGoalTitle(g.title) === key) ||
goals.find((g) => g.title.includes(q)) ||
null
);
}

let idSeq = 0;
function makeId(): string {
idSeq += 1;
return 'goal-' + Date.now().toString(36) + '-' + idSeq.toString(36) + Math.floor(Math.random() * 1296).toString(36);
}

export interface CreateGoalResult {
goal: Goal;
/** true＝同標題未完成目標已存在，沒有重複建立 */
deduped: boolean;
}

/**
* 建立目標。同標題（正規化相同）且未完成的既有目標直接回傳（deduped=true），
* 並把這次帶的 note／nextStep 補上去；已完成的同名目標不擋新建立。
*/
export function createGoal(
input: { title: string; note?: string; nextStep?: string},
now: number = Date.now(),
): CreateGoalResult | null {
const title = redactSecrets(String(input.title?? '').trim()).slice(0, MAX_TITLE);
if (!title) return null;
const goals = load();
const key = normalizeGoalTitle(title);
const existing = goals.find((g) => g.status!== 'done' && normalizeGoalTitle(g.title) === key);
if (existing) {
const note = redactSecrets(String(input.note?? '').trim()).slice(0, MAX_NOTE);
if (note) existing.notes = [...existing.notes, { at: now, text: note}].slice(-MAX_NOTES);
const next = redactSecrets(String(input.nextStep?? '').trim()).slice(0, MAX_NEXT);
if (next) existing.nextStep = next;
existing.updatedAt = now;
if (!save(goals)) return null;
clearTombstone('goal', existing.id, normalizeGoalTitle(title), now);
return { goal: existing, deduped: true};
}
const note = redactSecrets(String(input.note?? '').trim()).slice(0, MAX_NOTE);
const goal: Goal = {
id: makeId(),
title,
status: 'active',
notes: note? [{ at: now, text: note}]: [],
nextStep: redactSecrets(String(input.nextStep?? '').trim()).slice(0, MAX_NEXT),
createdAt: now,
updatedAt: now,
};
goals.push(goal);
if (!save(goals)) return null;
clearTombstone('goal', goal.id, normalizeGoalTitle(title), now);
return { goal, deduped: false};
}

export interface GoalPatch {
title?: string;
status?: GoalStatus;
/** 追加一條進度筆記 */
note?: string;
nextStep?: string;
}

/** 純函式：把 patch 套到目標上（狀態轉移規則在這裡，可測） */
export function applyGoalPatch(goal: Goal, patch: GoalPatch, now: number): Goal {
const out: Goal = {...goal, notes: [...goal.notes]};
if (patch.title!== undefined) {
const title = redactSecrets(String(patch.title).trim()).slice(0, MAX_TITLE);
if (title) out.title = title;
}
if (patch.status!== undefined && patch.status!== out.status) {
out.status = patch.status;
// 標完成記完成時間；重新啟用／暫停清掉（完成時間只代表目前這次完成）
out.completedAt = patch.status === 'done'? now: undefined;
}
if (patch.note!== undefined) {
const note = redactSecrets(String(patch.note).trim()).slice(0, MAX_NOTE);
if (note) out.notes = [...out.notes, { at: now, text: note}].slice(-MAX_NOTES);
}
if (patch.nextStep!== undefined) {
out.nextStep = redactSecrets(String(patch.nextStep).trim()).slice(0, MAX_NEXT);
}
out.updatedAt = now;
return out;
}

export function updateGoal(id: string, patch: GoalPatch, now: number = Date.now()): Goal | null {
const goals = load();
const idx = goals.findIndex((g) => g.id === id);
if (idx < 0) return null;
goals[idx] = applyGoalPatch(goals[idx], patch, now);
if (!save(goals)) return null;
return goals[idx];
}

export function removeGoal(id: string): boolean {
const goals = load();
const target = goals.find((g) => g.id === id);
const next = goals.filter((g) => g.id!== id);
if (!target || next.length === goals.length) return false;
if (!save(next)) return false;
recordTombstone('goal', id, normalizeGoalTitle(target.title));
return true;
}

export const GOAL_STATUS_LABEL: Record<GoalStatus, string> = {
active: '進行中',
paused: '暫停',
done: '已完成',
};

/** 一行目標描述（工具回覆／簡報共用） */
export function formatGoalLine(g: Goal): string {
const last = g.notes.length? g.notes[g.notes.length - 1]: null;
return (
'- [' + GOAL_STATUS_LABEL[g.status] + '] ' + g.title +
(g.nextStep? '｜下一步：' + g.nextStep: '') +
(last? '｜最近進度：' + last.text: '') +
'｜id：' + g.id
);
}

/**
* 組注入 CEO 系統提示的目標區塊，嚴格不超過 budgetChars。
* 只注入進行中（暫停／完成不佔預算）；沒有進行中目標回空字串。
*/
export function formatGoalsPrompt(budgetChars = 600, goals: Goal[] = listGoals('active')): string {
const active = goals.filter((g) => g.status === 'active');
if (!active.length || budgetChars <= 0) return '';
const header = '（進行中；相關任務主動推進並用 update_goal 記錄進度，不要逐條唸出來）';
if (header.length > budgetChars) return '';
const lines: string[] = [header];
let used = header.length;
for (const g of sortGoals(active)) {
const line = formatGoalLine(g);
if (used + 1 + line.length > budgetChars) continue;
lines.push(line);
used += 1 + line.length;
}
return lines.length > 1? lines.join('\n'): '';
}

/** 整批取代目標（v0.50.57 跨裝置同步還原用）：清洗後存檔，不做去重判定（合併在 encryptedSync）。 */
export function replaceGoals(goals: Goal[]): boolean {
  const before = load();
  const clean = goals.filter(isGoal).map(cleanGoal);
  if (!save(clean)) return false;
  const keptIds = new Set(clean.map((g) => g.id));
  const keptTitles = new Set(clean.map((g) => normalizeGoalTitle(g.title)));
  recordTombstones(
    before
      .filter((g) => !keptIds.has(g.id))
      .map((g) => ({
        kind: 'goal' as const,
        id: g.id,
        identity: keptTitles.has(normalizeGoalTitle(g.title))
          ? undefined
          : normalizeGoalTitle(g.title),
      })),
  );
  return true;
}

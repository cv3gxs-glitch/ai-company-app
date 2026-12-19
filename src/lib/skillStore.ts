// 技能系統（v0.50.54）：CEO 把成功的多步流程存成可重用的 playbook（技能），
// 之後遇到類似任務先 use_skill 拿步驟照做，不用每次重新想。
// 存在手機 localStorage；同名（正規化後）視為同一技能、更新內容並保留使用次數。
// 寫入前遮蔽疑似金鑰；沒有核准層，使用者在設定頁可查看／刪除／清除。

import { recordDiag, redactSecrets} from './diagnostics';
import { backupCorruptValue } from './storageCore';
import { clearTombstone, recordTombstone, recordTombstones } from './tombstoneCore';

export interface SkillRecord {
id: string;
/** 技能名稱（顯示用原文） */
name: string;
/** 一句話說明什麼時候用這個技能 */
description: string;
/** playbook 步驟（依序執行） */
steps: string[];
usageCount: number;
/** 最後一次 use_skill 的時間（epoch ms），沒用過為 undefined */
lastUsedAt?: number;
createdAt: number;
updatedAt: number;
}

const STORE_KEY = 'ai-company-skills-v1';
const MAX_SKILLS = 100;
const MAX_NAME = 60;
const MAX_DESCRIPTION = 200;
const MAX_STEPS = 20;
const MAX_STEP = 300;

/** 名稱正規化（去重／查找用）：小寫、去掉空白與標點 */
export function normalizeSkillName(s: string): string {
return String(s?? '')
.toLowerCase()
.replace(/[\s　，。、：:；;！!？?「」『』（）()[\]"'’‘“”·・\-_/\\]/g, '')
.trim();
}

function cleanSteps(raw: unknown): string[] {
const list: string[] = Array.isArray(raw)
? raw.map((x) =>
typeof x === 'string'
? x
: x && typeof x === 'object'
? String((x as Record<string, unknown>).text?? (x as Record<string, unknown>).title?? '')
: '',
)
: typeof raw === 'string'
? raw.split(/\n+/)
: [];
return list
.map((s) => redactSecrets(s.replace(/^[-*\d.、\s]+/, '').trim()).slice(0, MAX_STEP))
.filter(Boolean)
.slice(0, MAX_STEPS);
}

function isSkill(x: unknown): x is SkillRecord {
if (!x || typeof x!== 'object') return false;
const r = x as Record<string, unknown>;
return (
typeof r.id === 'string' &&
!!r.id &&
typeof r.name === 'string' &&
!!r.name.trim() &&
Array.isArray(r.steps) &&
r.steps.length > 0
);
}

function load(): SkillRecord[] {
let raw: string | null = null;
try {
raw = localStorage.getItem(STORE_KEY);
if (!raw) return [];
const parsed = JSON.parse(raw) as unknown;
if (!Array.isArray(parsed)) {
backupCorruptValue(STORE_KEY, raw);
recordDiag({ category: 'parse', source: 'skillStore.load', message: '技能格式不是陣列，已備份 _corrupt 後忽略'});
return [];
}
return parsed.filter(isSkill).map((e) => ({
id: e.id,
name: redactSecrets(e.name).slice(0, MAX_NAME),
description: redactSecrets(String(e.description?? '')).slice(0, MAX_DESCRIPTION),
steps: cleanSteps(e.steps),
usageCount: Math.max(0, Math.trunc(Number(e.usageCount) || 0)),
lastUsedAt: typeof e.lastUsedAt === 'number' && e.lastUsedAt > 0? e.lastUsedAt: undefined,
createdAt: Number(e.createdAt) || Date.now(),
updatedAt: Number(e.updatedAt) || Date.now(),
})).filter((e) => e.steps.length > 0);
} catch (e) {
if (raw) backupCorruptValue(STORE_KEY, raw);
recordDiag({
category: 'parse',
source: 'skillStore.load',
message: '技能讀取失敗，已備份 _corrupt 後忽略：' + (e instanceof Error? e.message: String(e)),
});
return [];
}
}

function save(skills: SkillRecord[]): boolean {
try {
let out = skills;
if (out.length > MAX_SKILLS) {
// 超量先丟最少用、又最久沒更新的
out = [...out]
.sort((a, b) => a.usageCount - b.usageCount || a.updatedAt - b.updatedAt)
.slice(out.length - MAX_SKILLS);
}
localStorage.setItem(STORE_KEY, JSON.stringify(out));
return true;
} catch {
return false;
}
}

let idSeq = 0;
function makeId(): string {
idSeq += 1;
return 'skill-' + Date.now().toString(36) + '-' + idSeq.toString(36) + Math.floor(Math.random() * 1296).toString(36);
}

/** 全部技能：常用優先，其次最近更新 */
export function listSkills(): SkillRecord[] {
try {
return load().sort((a, b) => b.usageCount - a.usageCount || b.updatedAt - a.updatedAt);
} catch {
return [];
}
}

export interface SkillInput {
name: string;
description?: string;
steps: string[] | string;
}

/**
* 存一個技能。同名（正規化後相同）就更新說明與步驟、保留使用次數與建立時間；
* 新技能才新增。名稱或步驟是空的回 null。
*/
export function saveSkill(input: SkillInput, now: number = Date.now()): SkillRecord | null {
const name = redactSecrets(String(input.name?? '').trim()).slice(0, MAX_NAME);
const steps = cleanSteps(input.steps);
if (!name ||!steps.length) return null;
const description = redactSecrets(String(input.description?? '').trim()).slice(0, MAX_DESCRIPTION);
try {
const skills = load();
const key = normalizeSkillName(name);
const existing = skills.find((s) => normalizeSkillName(s.name) === key);
if (existing) {
existing.name = name;
if (description) existing.description = description;
existing.steps = steps;
existing.updatedAt = now;
if (!save(skills)) return null;
clearTombstone('skill', existing.id, normalizeSkillName(name), now);
return existing;
}
const rec: SkillRecord = {
id: makeId(),
name,
description,
steps,
usageCount: 0,
createdAt: now,
updatedAt: now,
};
skills.push(rec);
if (!save(skills)) return null;
clearTombstone('skill', rec.id, normalizeSkillName(name), now);
return rec;
} catch {
return null;
}
}

/** 用名稱或關鍵字找技能：正規化完全相同優先，其次名稱／說明包含關鍵字 */
export function findSkill(query: string): SkillRecord | null {
const q = normalizeSkillName(query);
if (!q) return null;
const skills = listSkills();
return (
skills.find((s) => normalizeSkillName(s.name) === q) ||
skills.find((s) => normalizeSkillName(s.name).includes(q)) ||
skills.find((s) => normalizeSkillName(s.name + s.description).includes(q)) ||
null
);
}

/** 取用技能 playbook：使用次數 +1、記 lastUsedAt，回傳更新後的紀錄；找不到回 null */
export function useSkill(query: string, now: number = Date.now()): SkillRecord | null {
try {
const skills = load();
const found = findSkill(query);
if (!found) return null;
const rec = skills.find((s) => s.id === found.id);
if (!rec) return null;
rec.usageCount += 1;
rec.lastUsedAt = now;
if (!save(skills)) return null;
return rec;
} catch {
return null;
}
}

export function removeSkill(id: string): boolean {
try {
const skills = load();
const target = skills.find((s) => s.id === id);
const next = skills.filter((s) => s.id!== id);
if (!target || next.length === skills.length) return false;
if (!save(next)) return false;
recordTombstone('skill', id, normalizeSkillName(target.name));
return true;
} catch {
return false;
}
}

export function clearSkills(): void {
try {
const skills = load();
localStorage.removeItem(STORE_KEY);
recordTombstones(skills.map((s) => ({
kind: 'skill' as const,
id: s.id,
identity: normalizeSkillName(s.name),
})));
} catch {
/* ignore */
}
}

/** 與查詢的相關分數：名稱／說明關鍵字重疊（中文逐字二元組、英文單字） */
export function skillRelevance(skill: SkillRecord, query: string): number {
const q = normalizeSkillName(query);
if (!q) return 0;
const hay = normalizeSkillName(skill.name + skill.description);
let score = 0;
if (hay.includes(q)) score += 10;
const grams = new Set<string>();
for (let i = 0; i + 2 <= q.length; i++) grams.add(q.slice(i, i + 2));
for (const g of grams) if (hay.includes(g)) score += 1;
return score;
}

/**
* 組注入 CEO prompt 的技能清單（只有名稱＋說明，不含步驟），嚴格不超過 budgetChars。
* 排序：與 query 相關者優先，其次常用、再比更新時間。沒有技能回空字串。
*/
export function formatSkillsPrompt(budgetChars = 800, query = ''): string {
const skills = listSkills();
if (!skills.length || budgetChars <= 0) return '';
const scored = skills
.map((s) => ({ s, rel: skillRelevance(s, query)}))
.sort((a, b) => b.rel - a.rel || b.s.usageCount - a.s.usageCount || b.s.updatedAt - a.s.updatedAt);
const header =
'（過去成功流程存下來的 playbook；任務看起來符合某個技能時，先用 use_skill 拿完整步驟照做，不要憑印象）';
if (header.length > budgetChars) return '';
const lines: string[] = [header];
let used = header.length;
for (const { s} of scored) {
const line =
'- ' + s.name + (s.description? '：' + s.description: '') + '（用過 ' + s.usageCount + ' 次）';
if (used + 1 + line.length > budgetChars) continue;
lines.push(line);
used += 1 + line.length;
}
return lines.length > 1? lines.join('\n'): '';
}

/** 整批取代技能（v0.50.57 跨裝置同步還原用）：清洗後存檔，合併判定在 encryptedSync。 */
export function replaceSkills(skills: SkillRecord[]): boolean {
  const before = load();
  const clean = skills
    .filter(isSkill)
    .map((e) => ({
      id: e.id,
      name: redactSecrets(e.name).slice(0, MAX_NAME),
      description: redactSecrets(String(e.description ?? '')).slice(0, MAX_DESCRIPTION),
      steps: cleanSteps(e.steps),
      usageCount: Math.max(0, Math.trunc(Number(e.usageCount) || 0)),
      lastUsedAt: typeof e.lastUsedAt === 'number' && e.lastUsedAt > 0 ? e.lastUsedAt : undefined,
      createdAt: Number(e.createdAt) || Date.now(),
      updatedAt: Number(e.updatedAt) || Date.now(),
    }))
    .filter((e) => e.steps.length > 0);
  if (!save(clean)) return false;
  const keptIds = new Set(clean.map((e) => e.id));
  const keptNames = new Set(clean.map((e) => normalizeSkillName(e.name)));
  recordTombstones(
    before
      .filter((e) => !keptIds.has(e.id))
      .map((e) => ({
        kind: 'skill' as const,
        id: e.id,
        identity: keptNames.has(normalizeSkillName(e.name))
          ? undefined
          : normalizeSkillName(e.name),
      })),
  );
  return true;
}

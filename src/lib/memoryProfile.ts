// 結構化長期記憶（v0.50.52）：使用者檔案／偏好／人物／承諾／決定五類，
// 存在手機 localStorage。與既有 remember（專案記憶）與 RAG（紀錄搜尋）並存、互不干擾。
// 寫入前遮蔽疑似金鑰；同主題衝突以最新為準（upsert 覆蓋）；承諾可標完成或到期。
// 沒有核准層：背景萃取（memoryExtract）直接寫入，使用者在設定頁可查看／刪除／清除。

import { recordDiag, redactSecrets} from './diagnostics';
import { backupCorruptValue } from './storageCore';
import {
clearTombstone,
recordTombstone,
recordTombstones,
tombstoneHash,
} from './tombstoneCore';

export type MemoryCategory = 'profile' | 'preferences' | 'people' | 'commitments' | 'decisions';

export const MEMORY_CATEGORIES: MemoryCategory[] = [
'profile',
'preferences',
'people',
'commitments',
'decisions',
];

export interface MemoryEntry {
id: string;
category: MemoryCategory;
/** 主題鍵（正規化後用於去重／衝突判定），例如「稱呼」「媽媽生日」 */
subject: string;
/** 記憶內容（已遮蔽） */
text: string;
createdAt: number;
updatedAt: number;
/** 來源：ceo 對話／chat 對話／手動 */
source: 'ceo' | 'chat' | 'manual';
/** commitments 專用：到期時間（epoch ms），過期自動標 expired 不再注入 */
expiresAt?: number;
/** commitments 專用狀態；其他類別恆為 active */
status: 'active' | 'done' | 'expired';
}

const STORE_KEY = 'ai-company-memory-profile-v1';
const MAX_ENTRIES = 300;
const MAX_SUBJECT = 60;
const MAX_TEXT = 300;

/** 主題／內容正規化（去重與衝突判定共用；nightly 整理也用同一把尺） */
export function normalizeMemoryKey(s: string): string {
return s
.toLowerCase()
.replace(/[\s　，。、：:；;！!？?「」『』（）()\[\]"'’‘“”·・\-_/\\]/g, '')
.trim();
}

/** 記憶 identity（去重／合併／墓碑共用）：正規化後為空（純標點主題）就用原文 hash，避免全部撞同一鍵 */
export function memoryIdentityKey(category: string, subject: string, text = ''): string {
const norm = normalizeMemoryKey(subject);
return category + ':' + (norm || 'hash:' + tombstoneHash(subject + '|' + text));
}

function isEntry(x: unknown): x is MemoryEntry {
if (!x || typeof x!== 'object') return false;
const r = x as Record<string, unknown>;
return (
typeof r.id === 'string' &&
!!r.id &&
MEMORY_CATEGORIES.includes(r.category as MemoryCategory) &&
typeof r.subject === 'string' &&
typeof r.text === 'string' &&
!!r.text
);
}

function load(): MemoryEntry[] {
let raw: string | null = null;
try {
raw = localStorage.getItem(STORE_KEY);
if (!raw) return [];
const parsed = JSON.parse(raw) as unknown;
if (!Array.isArray(parsed)) {
backupCorruptValue(STORE_KEY, raw);
recordDiag({ category: 'parse', source: 'memoryProfile.load', message: '結構化記憶格式不是陣列，已備份 _corrupt 後忽略'});
return [];
}
return parsed.filter(isEntry).map((e) => ({
...e,
subject: redactSecrets(e.subject).slice(0, MAX_SUBJECT),
text: redactSecrets(e.text).slice(0, MAX_TEXT),
createdAt: Number(e.createdAt) || Date.now(),
updatedAt: Number(e.updatedAt) || Date.now(),
source: e.source === 'ceo' || e.source === 'chat'? e.source: 'manual',
status: e.status === 'done' || e.status === 'expired'? e.status: 'active',
expiresAt: typeof e.expiresAt === 'number'? e.expiresAt: undefined,
}));
} catch (e) {
if (raw) backupCorruptValue(STORE_KEY, raw);
recordDiag({
category: 'parse',
source: 'memoryProfile.load',
message: '結構化記憶讀取失敗，已備份 _corrupt 後忽略：' + (e instanceof Error? e.message: String(e)),
});
return [];
}
}

function save(entries: MemoryEntry[]): boolean {
try {
let out = entries;
if (out.length > MAX_ENTRIES) {
// 超量先丟已完成／已過期的承諾，再丟最舊未更新的
const droppable = out
.filter((e) => e.status!== 'active')
.sort((a, b) => a.updatedAt - b.updatedAt);
const drop = new Set<string>();
for (const e of droppable) {
if (out.length - drop.size <= MAX_ENTRIES) break;
drop.add(e.id);
}
out = out.filter((e) =>!drop.has(e.id));
if (out.length > MAX_ENTRIES) {
out = [...out].sort((a, b) => a.updatedAt - b.updatedAt).slice(out.length - MAX_ENTRIES);
}
}
localStorage.setItem(STORE_KEY, JSON.stringify(out));
return true;
} catch {
return false;
}
}

/** 把已到期的承諾標 expired（讀取時順手做，寫回一次） */
function refreshExpiry(entries: MemoryEntry[], now: number): MemoryEntry[] {
let changed = false;
for (const e of entries) {
if (e.category === 'commitments' && e.status === 'active' && e.expiresAt && e.expiresAt < now) {
e.status = 'expired';
changed = true;
}
}
if (changed) save(entries);
return entries;
}

export function listMemoryEntries(now: number = Date.now()): MemoryEntry[] {
try {
return refreshExpiry(load(), now).sort((a, b) => b.updatedAt - a.updatedAt);
} catch {
return [];
}
}

let idSeq = 0;
function makeId(): string {
idSeq += 1;
return 'mem-' + Date.now().toString(36) + '-' + idSeq.toString(36) + Math.floor(Math.random() * 1296).toString(36);
}

export interface MemoryInput {
category: MemoryCategory;
subject: string;
text: string;
source?: MemoryEntry['source'];
expiresAt?: number;
}

/**
* 寫入一條記憶：同類別＋同主題（正規化後相同）視為同一件事，
* 新內容覆蓋舊內容（衝突最新勝），保留 createdAt；內容完全相同只更新時間。
* 主題為空時用內容本身當去重鍵。回傳寫入後的條目，內容為空回 null。
*/
export function upsertMemory(input: MemoryInput, now: number = Date.now()): MemoryEntry | null {
const text = redactSecrets(String(input.text?? '').trim()).slice(0, MAX_TEXT);
if (!text) return null;
if (!MEMORY_CATEGORIES.includes(input.category)) return null;
const subject = redactSecrets(String(input.subject?? '').trim()).slice(0, MAX_SUBJECT) || text.slice(0, MAX_SUBJECT);
const entries = refreshExpiry(load(), now);
const identity = memoryIdentityKey(input.category, subject, text);
const textKey = normalizeMemoryKey(text);
const existing = entries.find(
(e) =>
e.category === input.category &&
e.status === 'active' &&
(memoryIdentityKey(e.category, e.subject, e.text) === identity ||
(textKey !== '' && normalizeMemoryKey(e.text) === textKey)),
);
if (existing) {
existing.subject = subject;
existing.text = text;
existing.updatedAt = now;
if (input.source) existing.source = input.source;
if (input.category === 'commitments') {
existing.expiresAt = input.expiresAt?? existing.expiresAt;
existing.status = 'active';
}
if (!save(entries)) return null;
clearTombstone('memory', existing.id, identity, now);
return existing;
}
const entry: MemoryEntry = {
id: makeId(),
category: input.category,
subject,
text,
createdAt: now,
updatedAt: now,
source: input.source?? 'manual',
expiresAt: input.category === 'commitments'? input.expiresAt: undefined,
status: 'active',
};
entries.push(entry);
if (!save(entries)) return null;
clearTombstone('memory', entry.id, identity, now);
return entry;
}

/** 批次寫入（萃取結果）；回傳實際寫入條數 */
export function upsertMemories(inputs: MemoryInput[], now: number = Date.now()): number {
let n = 0;
for (const input of inputs.slice(0, 12)) {
if (upsertMemory(input, now)) n += 1;
}
return n;
}

export function removeMemoryEntry(id: string): boolean {
const entries = load();
const target = entries.find((e) => e.id === id);
const next = entries.filter((e) => e.id!== id);
if (!target || next.length === entries.length) return false;
if (!save(next)) return false;
recordTombstone('memory', id, memoryIdentityKey(target.category, target.subject, target.text));
return true;
}

export function clearMemoryEntries(): void {
try {
const entries = load();
localStorage.removeItem(STORE_KEY);
recordTombstones(entries.map((e) => ({
kind: 'memory' as const,
id: e.id,
identity: memoryIdentityKey(e.category, e.subject, e.text),
})));
} catch {
/* ignore */
}
}

/** 承諾標記完成（不再注入 prompt，設定頁仍看得到） */
export function completeCommitment(id: string): boolean {
const entries = load();
const e = entries.find((x) => x.id === id);
if (!e || e.category!== 'commitments') return false;
e.status = 'done';
e.updatedAt = Date.now();
return save(entries);
}

const CATEGORY_LABEL: Record<MemoryCategory, string> = {
profile: '使用者檔案',
preferences: '偏好',
people: '人物',
commitments: '承諾與待辦',
decisions: '已做的決定',
};

/** 與查詢的相關分數：主題／內容關鍵字重疊（中文逐字二元組、英文單字） */
export function memoryRelevance(entry: MemoryEntry, query: string): number {
const q = normalizeMemoryKey(query);
if (!q) return 0;
const hay = normalizeMemoryKey(entry.subject + entry.text);
let score = 0;
if (hay.includes(q)) score += 10;
const grams = new Set<string>();
for (let i = 0; i + 2 <= q.length; i++) grams.add(q.slice(i, i + 2));
for (const g of grams) if (hay.includes(g)) score += 1;
return score;
}

/**
* 組注入 prompt 的記憶區塊，嚴格不超過 budgetChars。
* 排序：與 query 相關者優先，其次類別優先序（檔案＞偏好＞承諾＞人物＞決定），
* 再比更新時間新到舊。已完成／已過期承諾不注入。沒有記憶回空字串。
*/
export function formatMemoryPrompt(
budgetChars = 1200,
query = '',
now: number = Date.now(),
): string {
const entries = listMemoryEntries(now).filter((e) => e.status === 'active');
if (!entries.length || budgetChars <= 0) return '';
const catRank: Record<MemoryCategory, number> = {
profile: 0,
preferences: 1,
commitments: 2,
people: 3,
decisions: 4,
};
const scored = entries
.map((e) => ({ e, rel: memoryRelevance(e, query)}))
.sort(
(a, b) =>
b.rel - a.rel ||
catRank[a.e.category] - catRank[b.e.category] ||
b.e.updatedAt - a.e.updatedAt,
);
const header = '（過去對話累積的使用者資訊，自然地運用，不要逐條唸出來；與使用者剛說的衝突時以剛說的為準）';
if (header.length > budgetChars) return '';
const lines: string[] = [header];
let used = header.length;
let currentCat: MemoryCategory | null = null;
for (const { e} of scored) {
const expiry =
e.category === 'commitments' && e.expiresAt
? '（期限 ' + new Date(e.expiresAt).toLocaleDateString() + '）'
: '';
const line = '- [' + CATEGORY_LABEL[e.category] + '] ' + e.subject + '：' + e.text + expiry;
if (used + 1 + line.length > budgetChars) continue;
lines.push(line);
used += 1 + line.length;
currentCat = e.category;
}
void currentCat;
return lines.length > 1? lines.join('\n'): '';
}

/**
* 解析輕量模型萃取輸出（純函式，可測）：容忍 code fence 與前後雜訊，
* 期望 JSON 陣列 [{category, subject, text, expiresAt?}]；不合法項目逐條丟棄。
*/
export function parseExtraction(raw: string): MemoryInput[] {
const s = String(raw?? '');
const start = s.indexOf('[');
const end = s.lastIndexOf(']');
if (start < 0 || end <= start) return [];
let arr: unknown;
try {
arr = JSON.parse(s.slice(start, end + 1));
} catch {
return [];
}
if (!Array.isArray(arr)) return [];
const out: MemoryInput[] = [];
for (const item of arr) {
if (!item || typeof item!== 'object') continue;
const r = item as Record<string, unknown>;
const category = String(r.category?? '').trim() as MemoryCategory;
if (!MEMORY_CATEGORIES.includes(category)) continue;
const text = String(r.text?? '').trim();
if (!text) continue;
const subject = String(r.subject?? '').trim();
let expiresAt: number | undefined;
if (typeof r.expiresAt === 'number' && Number.isFinite(r.expiresAt) && r.expiresAt > 0) {
expiresAt = r.expiresAt < 10_000_000_000? r.expiresAt * 1000: r.expiresAt;
} else if (typeof r.expiresAt === 'string' && r.expiresAt.trim()) {
const p = Date.parse(r.expiresAt.trim());
if (!Number.isNaN(p)) expiresAt = p;
}
out.push({ category, subject, text, expiresAt});
if (out.length >= 12) break;
}
return out;
}

/**
 * 整批取代記憶（v0.50.56 夜間整理用）：呼叫端先用純函式算好整理結果，
 * 這裡只做清洗（遮蔽、截斷、丟不合法）與存檔，不做去重判定。
 */
export function replaceMemoryEntries(entries: MemoryEntry[]): boolean {
  const before = load();
  const clean = entries.filter(isEntry).map((e) => ({
    ...e,
    subject: redactSecrets(e.subject).slice(0, MAX_SUBJECT),
    text: redactSecrets(e.text).slice(0, MAX_TEXT),
    status: e.status === 'done' || e.status === 'expired' ? e.status : ('active' as const),
  }));
  if (!save(clean)) return false;
  const keptIds = new Set(clean.map((e) => e.id));
  const keptIdentities = new Set(clean.map((e) => memoryIdentityKey(e.category, e.subject, e.text)));
  recordTombstones(
    before
      .filter((e) => !keptIds.has(e.id))
      .map((e) => ({
        ...e,
        identity: keptIdentities.has(memoryIdentityKey(e.category, e.subject, e.text))
          ? undefined
          : memoryIdentityKey(e.category, e.subject, e.text),
      }))
      .map((e) => e)
      .map((e) => ({
        kind: 'memory' as const,
        id: e.id,
        identity: e.identity,
      })),
  );
  return true;
}

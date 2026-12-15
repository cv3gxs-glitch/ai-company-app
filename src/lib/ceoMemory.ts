// CEO 的專案記憶：記住每個 repo 的慣例、決策、上次成果與任務歷史。
// 存在這台手機的 Preferences 裡，不上傳到 GitHub。

import { Preferences } from '@capacitor/preferences';

export interface RepoMemory {
  repo: string;
  notes: string[];
  conventions: string[];
  /** 做過的任務紀錄（日期、標題、結果、改了哪些檔），新的一筆在後面 */
  history?: string[];
  lastSummary?: string;
  stableSha?: string;
  stableUrl?: string;
  updatedAt: number;
}

const STORAGE = 'ai_company_ceo_memory_v1';
const MAX_NOTES = 30;
const MAX_HISTORY = 50;
const MAX_TEXT = 600;

let cache: Record<string, RepoMemory> | null = null;

function normalize(key: string, raw: Partial<RepoMemory> | undefined): RepoMemory {
  const m = raw || {};
  return {
    repo: key,
    notes: Array.isArray(m.notes) ? m.notes.map((x) => String(x)).filter(Boolean) : [],
    conventions: Array.isArray(m.conventions) ? m.conventions.map((x) => String(x)).filter(Boolean) : [],
    history: Array.isArray(m.history) ? m.history.map((x) => String(x)).filter(Boolean) : [],
    lastSummary: m.lastSummary,
    stableSha: m.stableSha,
    stableUrl: m.stableUrl,
    updatedAt: m.updatedAt || Date.now(),
  };
}

async function loadAll(): Promise<Record<string, RepoMemory>> {
  if (cache) return cache;
  try {
    const { value } = await Preferences.get({ key: STORAGE });
    if (value) {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === 'object') {
        const out: Record<string, RepoMemory> = {};
        for (const [k, v] of Object.entries(parsed)) {
          out[k] = normalize(k, v as Partial<RepoMemory>);
        }
        cache = out;
        return cache;
      }
    }
  } catch {
    /* 壞掉就當空的 */
  }
  cache = {};
  return cache;
}

async function saveAll(all: Record<string, RepoMemory>): Promise<void> {
  cache = all;
  try {
    await Preferences.set({ key: STORAGE, value: JSON.stringify(all) });
  } catch {
    /* 存不下就算了 */
  }
}

function clean(text: string): string {
  return String(text || '').replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT);
}

function keyOf(repo: string): string {
  return repo || '_assistant';
}

export async function getRepoMemory(repo: string): Promise<RepoMemory | null> {
  const all = await loadAll();
  return all[keyOf(repo)] || null;
}

export async function listRepoMemories(): Promise<RepoMemory[]> {
  const all = await loadAll();
  return Object.values(all);
}

async function mutate(repo: string, fn: (cur: RepoMemory) => RepoMemory): Promise<RepoMemory> {
  const all = { ...(await loadAll()) };
  const key = keyOf(repo);
  const cur = all[key] || normalize(key, undefined);
  const next = fn(cur);
  next.updatedAt = Date.now();
  all[key] = next;
  await saveAll(all);
  return next;
}

export async function addRepoNote(
  repo: string,
  text: string,
  kind: 'note' | 'convention' = 'note',
): Promise<void> {
  const cleanText = clean(text);
  if (!cleanText) return;
  await mutate(repo, (cur) => {
    const list = kind === 'convention' ? [...(cur.conventions || [])] : [...(cur.notes || [])];
    if (!list.includes(cleanText)) {
      list.push(cleanText);
      while (list.length > MAX_NOTES) list.shift();
    }
    return kind === 'convention' ? { ...cur, conventions: list } : { ...cur, notes: list };
  });
}

/** 每次任務結束自動記一筆歷史，不必靠模型記得呼叫 remember */
export async function addRepoHistory(repo: string, entry: string): Promise<void> {
  const text = clean(entry);
  if (!text) return;
  await mutate(repo, (cur) => {
    const list = [...(cur.history || [])];
    if (list[list.length - 1] !== text) list.push(text);
    while (list.length > MAX_HISTORY) list.shift();
    return { ...cur, history: list };
  });
}

export async function rememberRepoSummary(
  repo: string,
  summary: string,
  stableSha?: string,
  stableUrl?: string,
): Promise<void> {
  await mutate(repo, (cur) => ({
    ...cur,
    lastSummary: clean(summary),
    ...(stableSha ? { stableSha, stableUrl } : {}),
  }));
}

/** 修改某一條記憶（筆記／慣例／歷史）或新增 */
export async function updateRepoMemoryItem(
  repo: string,
  kind: 'notes' | 'conventions' | 'history',
  index: number,
  text: string,
): Promise<void> {
  const cleanText = clean(text);
  await mutate(repo, (cur) => {
    const list = [...((cur[kind] as string[] | undefined) || [])];
    if (index < 0 || index >= list.length) {
      if (cleanText) list.push(cleanText);
    } else if (!cleanText) {
      list.splice(index, 1);
    } else {
      list[index] = cleanText;
    }
    const cap = kind === 'history' ? MAX_HISTORY : MAX_NOTES;
    while (list.length > cap) list.shift();
    return { ...cur, [kind]: list } as RepoMemory;
  });
}

export async function deleteRepoMemoryItem(
  repo: string,
  kind: 'notes' | 'conventions' | 'history',
  index: number,
): Promise<void> {
  await mutate(repo, (cur) => {
    const list = [...((cur[kind] as string[] | undefined) || [])];
    if (index >= 0 && index < list.length) list.splice(index, 1);
    return { ...cur, [kind]: list } as RepoMemory;
  });
}

export async function setRepoLastSummary(repo: string, summary: string): Promise<void> {
  await mutate(repo, (cur) => ({ ...cur, lastSummary: clean(summary) }));
}

export async function clearRepoMemory(repo: string): Promise<void> {
  const all = { ...(await loadAll()) };
  delete all[keyOf(repo)];
  await saveAll(all);
}

export function formatRepoMemory(mem: RepoMemory | null): string {
  if (!mem) return '（這個 repo 還沒有記憶）';
  const lines: string[] = [];
  if (mem.conventions?.length) {
    lines.push('慣例與規則：');
    for (const c of mem.conventions) lines.push('- ' + c);
  }
  if (mem.notes?.length) {
    lines.push('決策與注意事項：');
    for (const n of mem.notes) lines.push('- ' + n);
  }
  if (mem.lastSummary) lines.push('上次成果：' + mem.lastSummary);
  if (mem.history?.length) {
    lines.push('最近做過的任務（新的在下面）：');
    for (const h of mem.history.slice(-12)) lines.push('- ' + h);
  }
  if (mem.stableSha) lines.push('上次穩定版 commit：' + mem.stableSha);
  return lines.length ? lines.join('\n') : '（這個 repo 還沒有記憶）';
}

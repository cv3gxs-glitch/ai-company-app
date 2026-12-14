// CEO 的專案記憶：記住每個 repo 的慣例、決策、上次成果與上次穩定版。
// 存在這台手機的 Preferences 裡，不上傳到 GitHub。

import { Preferences } from '@capacitor/preferences';

export interface RepoMemory {
  repo: string;
  notes: string[];
  conventions: string[];
  lastSummary?: string;
  stableSha?: string;
  stableUrl?: string;
  updatedAt: number;
}

const STORAGE = 'ai_company_ceo_memory_v1';
const MAX_NOTES = 15;
const MAX_TEXT = 400;

let cache: Record<string, RepoMemory> | null = null;

async function loadAll(): Promise<Record<string, RepoMemory>> {
  if (cache) return cache;
  try {
    const { value } = await Preferences.get({ key: STORAGE });
    if (value) {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === 'object') {
        cache = parsed as Record<string, RepoMemory>;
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

export async function getRepoMemory(repo: string): Promise<RepoMemory | null> {
  const all = await loadAll();
  const key = repo || '_assistant';
  return all[key] || null;
}

export async function addRepoNote(
  repo: string,
  text: string,
  kind: 'note' | 'convention' = 'note',
): Promise<void> {
  const cleanText = clean(text);
  if (!cleanText) return;
  const all = { ...(await loadAll()) };
  const key = repo || '_assistant';
  const cur: RepoMemory = all[key] || {
    repo: key,
    notes: [],
    conventions: [],
    updatedAt: Date.now(),
  };
  const list = kind === 'convention' ? [...(cur.conventions || [])] : [...(cur.notes || [])];
  if (!list.includes(cleanText)) {
    list.push(cleanText);
    while (list.length > MAX_NOTES) list.shift();
  }
  const next: RepoMemory =
    kind === 'convention'
      ? { ...cur, conventions: list, updatedAt: Date.now() }
      : { ...cur, notes: list, updatedAt: Date.now() };
  all[key] = next;
  await saveAll(all);
}

export async function rememberRepoSummary(
  repo: string,
  summary: string,
  stableSha?: string,
  stableUrl?: string,
): Promise<void> {
  const all = { ...(await loadAll()) };
  const key = repo || '_assistant';
  const cur: RepoMemory = all[key] || {
    repo: key,
    notes: [],
    conventions: [],
    updatedAt: Date.now(),
  };
  all[key] = {
    ...cur,
    lastSummary: clean(summary),
    ...(stableSha ? { stableSha, stableUrl } : {}),
    updatedAt: Date.now(),
  };
  await saveAll(all);
}

export async function clearRepoMemory(repo: string): Promise<void> {
  const all = { ...(await loadAll()) };
  delete all[repo || '_assistant'];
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
  if (mem.stableSha) lines.push('上次穩定版 commit：' + mem.stableSha);
  return lines.length ? lines.join('\n') : '（這個 repo 還沒有記憶）';
}

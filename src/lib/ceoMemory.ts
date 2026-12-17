// CEO 的專案記憶：記住每個 repo 的慣例、決策、上次成果與任務歷史。
// 存在這台手機的 Preferences 裡，不上傳到 GitHub。

import { Preferences } from '@capacitor/preferences';

export interface ProjectMap {
  /** 這個 App 是做什麼的（一兩句） */
  overview?: string;
  /** 技術棧與版本（例如 Android Gradle、Compose、React） */
  stack?: string[];
  /** 主要畫面與入口（畫面名稱：位置或用途） */
  screens?: string[];
  /** 核心檔案與用途（路徑：用途） */
  files?: string[];
  /** 資料流程、儲存方式與重要互動 */
  flows?: string[];
  /** 已知限制、地雷與注意事項 */
  pitfalls?: string[];
  /** 怎麼驗證（編譯指令、測試、檢查方式） */
  verify?: string[];
  /** 最後一次成功編譯的 commit */
  sha?: string;
  updatedAt?: number;
}

export interface RepoMemory {
  repo: string;
  notes: string[];
  conventions: string[];
  /** 做過的任務紀錄（日期、標題、結果、改了哪些檔），新的一筆在後面 */
  history?: string[];
  /** 自動累積的專案地圖 */
  projectMap?: ProjectMap;
  lastSummary?: string;
  stableSha?: string;
  stableUrl?: string;
  updatedAt: number;
}

const STORAGE = 'ai_company_ceo_memory_v1';
const MAX_NOTES = 30;
const MAX_HISTORY = 50;
const MAX_TEXT = 600;
const MAX_MAP_ITEMS = 12;

function cleanMapList(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const raw of v) {
    const s = clean(String(raw));
    if (s && !out.includes(s)) out.push(s);
    if (out.length >= MAX_MAP_ITEMS) break;
  }
  return out;
}

function normalizeMap(raw: unknown): ProjectMap | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const m = raw as Partial<ProjectMap>;
  const map: ProjectMap = {
    ...(m.overview ? { overview: clean(m.overview) } : {}),
    ...(Array.isArray(m.stack) && m.stack.length ? { stack: cleanMapList(m.stack) } : {}),
    ...(Array.isArray(m.screens) && m.screens.length ? { screens: cleanMapList(m.screens) } : {}),
    ...(Array.isArray(m.files) && m.files.length ? { files: cleanMapList(m.files) } : {}),
    ...(Array.isArray(m.flows) && m.flows.length ? { flows: cleanMapList(m.flows) } : {}),
    ...(Array.isArray(m.pitfalls) && m.pitfalls.length ? { pitfalls: cleanMapList(m.pitfalls) } : {}),
    ...(Array.isArray(m.verify) && m.verify.length ? { verify: cleanMapList(m.verify) } : {}),
    ...(m.sha ? { sha: clean(m.sha) } : {}),
    ...(m.updatedAt ? { updatedAt: m.updatedAt } : {}),
  };
  return Object.keys(map).length ? map : undefined;
}

let cache: Record<string, RepoMemory> | null = null;

function normalize(key: string, raw: Partial<RepoMemory> | undefined): RepoMemory {
  const m = raw || {};
  return {
    repo: key,
    notes: Array.isArray(m.notes) ? m.notes.map((x) => String(x)).filter(Boolean) : [],
    conventions: Array.isArray(m.conventions) ? m.conventions.map((x) => String(x)).filter(Boolean) : [],
    history: Array.isArray(m.history) ? m.history.map((x) => String(x)).filter(Boolean) : [],
    projectMap: normalizeMap(m.projectMap),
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

export async function updateRepoProjectMap(
  repo: string,
  map: Partial<ProjectMap>,
  sha?: string,
): Promise<ProjectMap | null> {
  const cleaned = normalizeMap({ ...(map || {}) });
  if (!cleaned) return null;
  let out: ProjectMap | null = null;
  await mutate(repo, (cur) => {
    const next: ProjectMap = {
      ...(cur.projectMap || {}),
      ...cleaned,
      ...(sha ? { sha } : {}),
      updatedAt: Date.now(),
    };
    out = next;
    return { ...cur, projectMap: next };
  });
  return out;
}

/** 專案地圖加一條條目（給 remember kind:"map" 或設定頁手動新增用） */
export async function addProjectMapItem(
  repo: string,
  section: keyof Omit<ProjectMap, 'overview' | 'sha' | 'updatedAt'>,
  text: string,
): Promise<void> {
  const cleanText = clean(text);
  if (!cleanText) return;
  await mutate(repo, (cur) => {
    const map: ProjectMap = { ...(cur.projectMap || {}) };
    const list = [...(map[section] || [])];
    if (!list.includes(cleanText)) list.push(cleanText);
    while (list.length > MAX_MAP_ITEMS) list.shift();
    (map as Record<string, unknown>)[section] = list;
    map.updatedAt = Date.now();
    return { ...cur, projectMap: map };
  });
}

export async function updateProjectMapOverview(repo: string, overview: string): Promise<void> {
  const text = clean(overview);
  await mutate(repo, (cur) => ({
    ...cur,
    projectMap: { ...(cur.projectMap || {}), overview: text || undefined, updatedAt: Date.now() },
  }));
}

export async function clearRepoProjectMap(repo: string): Promise<void> {
  await mutate(repo, (cur) => {
    const next = { ...cur };
    delete next.projectMap;
    return next;
  });
}

export function formatProjectMap(map: ProjectMap | undefined, maxChars = 3500): string {
  if (!map) return '';
  const lines: string[] = [];
  if (map.overview) lines.push('這個 App：' + map.overview);
  const section = (label: string, list?: string[]) => {
    if (!list?.length) return;
    lines.push(label + '：');
    for (const item of list) lines.push('- ' + item);
  };
  section('技術棧與版本', map.stack);
  section('主要畫面與入口', map.screens);
  section('核心檔案與用途', map.files);
  section('資料流程與互動', map.flows);
  section('已知限制與地雷', map.pitfalls);
  section('驗證方式', map.verify);
  if (map.sha) lines.push('地圖對應的成功 commit：' + map.sha);
  const text = lines.join('\n');
  return text.length > maxChars ? text.slice(0, maxChars) + '\n…（地圖太長，已截斷）' : text;
}

export function formatMapForEditor(map: ProjectMap | undefined): string {
  if (!map) return '';
  const lines: string[] = [];
  if (map.overview) lines.push('App：' + map.overview);
  const section = (label: string, list?: string[]) => {
    if (!list?.length) return;
    lines.push('[' + label + ']');
    for (const item of list) lines.push('- ' + item);
  };
  section('技術', map.stack);
  section('畫面', map.screens);
  section('檔案', map.files);
  section('流程', map.flows);
  section('地雷', map.pitfalls);
  section('驗證', map.verify);
  return lines.join('\n');
}

export function parseMapFromEditor(text: string): Partial<ProjectMap> {
  const out: Partial<ProjectMap> = {};
  const buckets: Record<string, string[]> = { stack: [], screens: [], files: [], flows: [], pitfalls: [], verify: [] };
  let current = '';
  for (const rawLine of String(text || '').split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^App[:：]/.test(line)) {
      out.overview = line.replace(/^App[:：]\s*/, '').trim();
      continue;
    }
    const head = /^\[([^\]]+)\]$/.exec(line);
    if (head) {
      const label = head[1];
      if (/技術|tech/i.test(label)) current = 'stack';
      else if (/畫面|screen/i.test(label)) current = 'screens';
      else if (/檔案|file/i.test(label)) current = 'files';
      else if (/流程|flow/i.test(label)) current = 'flows';
      else if (/地雷|pitfall|限制/i.test(label)) current = 'pitfalls';
      else if (/驗證|verify/i.test(label)) current = 'verify';
      else current = '';
      continue;
    }
    const item = line.replace(/^[-*•]\s*/, '').trim();
    if (item && current) buckets[current].push(item);
  }
  for (const [k, list] of Object.entries(buckets)) {
    if (list.length) (out as Record<string, unknown>)[k] = list;
  }
  return out;
}

export function formatRepoMemory(mem: RepoMemory | null): string {
  if (!mem) return '（這個 repo 還沒有記憶）';
  const lines: string[] = [];
  const mapText = formatProjectMap(mem.projectMap);
  if (mapText) lines.push('【專案地圖】\n' + mapText);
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

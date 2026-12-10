import { Preferences } from '@capacitor/preferences';

export interface Favorite {
  id: string;
  title: string;
  body: string;
  url: string;
  tags: string[];
  at: number;
}

const STORAGE = 'ai_company_favorites_v1';
let cache: Favorite[] | null = null;

function makeId(): string {
  return 'f_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
}

export async function loadFavorites(force = false): Promise<Favorite[]> {
  if (cache && !force) return cache;
  const { value } = await Preferences.get({ key: STORAGE });
  if (!value) {
    cache = [];
    return cache;
  }
  try {
    const parsed = JSON.parse(value);
    cache = Array.isArray(parsed) ? (parsed as Favorite[]) : [];
  } catch {
    cache = [];
  }
  return cache;
}

async function persist(items: Favorite[]): Promise<void> {
  cache = items;
  await Preferences.set({ key: STORAGE, value: JSON.stringify(items) });
}

export async function addFavorite(input: Omit<Favorite, 'id' | 'at'>): Promise<Favorite> {
  const items = await loadFavorites();
  const item: Favorite = { ...input, id: makeId(), at: Date.now() };
  await persist([item, ...items]);
  return item;
}

export async function removeFavorite(id: string): Promise<void> {
  const items = await loadFavorites();
  await persist(items.filter((f) => f.id !== id));
}

export async function updateFavorite(id: string, patch: Partial<Favorite>): Promise<void> {
  const items = await loadFavorites();
  await persist(items.map((f) => (f.id === id ? { ...f, ...patch } : f)));
}

/**
 * 從收藏庫撈跟這句話最相關的幾筆。
 * 不用向量模型：中文用「字元二元組」比對就夠準，而且完全離線、不花錢。
 */
export function pickRelevant(text: string, items: Favorite[], limit = 2): Favorite[] {
  const q = text.toLowerCase().replace(/\s+/g, '');
  if (q.length < 2 || items.length === 0) return [];

  const grams = (s: string): Set<string> => {
    const clean = s.toLowerCase().replace(/\s+/g, '');
    const out = new Set<string>();
    for (let i = 0; i < clean.length - 1; i += 1) out.add(clean.slice(i, i + 2));
    return out;
  };

  const qg = grams(q);
  const scored = items
    .map((f) => {
      const fg = grams(f.title + ' ' + f.body + ' ' + f.tags.join(' '));
      let hit = 0;
      for (const g of qg) if (fg.has(g)) hit += 1;
      const score = hit / Math.max(1, qg.size);
      return { f, score };
    })
    .filter((x) => x.score >= 0.08)
    .sort((a, b) => b.score - a.score);

  return scored.slice(0, limit).map((x) => x.f);
}

// 模型墓碑（v0.50.103）：不能用的模型直接刪除、不再出現，
// 只留一筆墓碑（供應商+模型+原因+日期）防止下次同步又加回來；
// 一個月後到期可重查（免費政策可能變）。純邏輯＋本機儲存。
export interface ModelTombstone {
  key: string; // provider:model
  provider: string;
  model: string;
  reason: string;
  at: number;
  recheckAt: number;
}

export const TOMBSTONE_RECHECK_MS = 30 * 86_400_000; // 一個月後重查
const TOMBSTONE_KEY = 'ai-company-model-tombstones-v1';
const MAX_TOMBSTONES = 500;

export function tombstoneKeyOf(provider?: string, model?: string): string {
  return (provider || '').toLowerCase() + ':' + (model || '');
}

function storage(): Storage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

export function loadTombstones(now: number = Date.now()): ModelTombstone[] {
  try {
    const raw = storage()?.getItem(TOMBSTONE_KEY);
    if (raw) {
      const arr = JSON.parse(raw) as ModelTombstone[];
      if (Array.isArray(arr)) return arr.filter((t) => t && t.key && t.recheckAt > now);
    }
  } catch { /* 損壞就重來 */ }
  return [];
}

export function saveTombstones(list: ModelTombstone[]): void {
  try {
    storage()?.setItem(TOMBSTONE_KEY, JSON.stringify(list.slice(-MAX_TOMBSTONES)));
  } catch { /* 存不下就算了 */ }
}

/** 記墓碑（同 key 覆寫更新日期/原因） */
export function addTombstones(
  items: Array<{ provider: string; model: string; reason: string }>,
  now: number = Date.now(),
): ModelTombstone[] {
  if (!items.length) return loadTombstones(now);
  const byKey = new Map(loadTombstones(now).map((t) => [t.key, t]));
  for (const it of items) {
    if (!it.model) continue;
    const key = tombstoneKeyOf(it.provider, it.model);
    byKey.set(key, {
      key, provider: it.provider, model: it.model, reason: it.reason,
      at: now, recheckAt: now + TOMBSTONE_RECHECK_MS,
    });
  }
  const list = [...byKey.values()];
  saveTombstones(list);
  return list;
}

/** 未到期墓碑的 key 集合（同步進口閘門用） */
export function activeTombstoneKeys(now: number = Date.now()): Set<string> {
  return new Set(loadTombstones(now).map((t) => t.key));
}

export function isTombstoned(
  provider: string, model: string,
  keys: Set<string> = activeTombstoneKeys(),
): boolean {
  return keys.has(tombstoneKeyOf(provider, model));
}

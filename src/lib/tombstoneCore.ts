// 刪除墓碑（v0.50.89）：跨裝置同步時「刪掉的東西不要復活」。
// 每筆墓碑只有 id + deletedAt（+可選 identity hash），保留 90 天；
// 合併時墓碑勝過 updatedAt <= deletedAt 的同 id／同 identity 條目，
// 之後重新建立／編輯（updatedAt 較新）則條目勝出、墓碑清除。
// identity 與物件陣列欄位元素都只存 hash，不存原文（避免把刪掉的內容又存回來）。

export type TombstoneKind =
  | 'key'
  | 'memory'
  | 'goal'
  | 'skill'
  | 'schedule'
  | 'conversation'
  | 'ceo-conversation'
  | 'ceo-group'
  | 'ceo-task'
  | 'field';

export interface Tombstone {
  kind: TombstoneKind;
  id: string;
  deletedAt: number;
  /** 同主題／同標題／同名等 identity 的 hash（跨裝置不同 id 也擋得住） */
  identity?: string;
}

export const TOMBSTONE_TTL_MS = 90 * 24 * 60 * 60 * 1000;
export const TOMBSTONE_STORE_KEY = 'ai-company-tombstones-v1';
const MAX_TOMBSTONES = 2000;

/** 穩定 hash（FNV-1a 雙路），只用來比對 identity／欄位元素，不是安全用途 */
export function tombstoneHash(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
  }
  return h1.toString(16) + '-' + h2.toString(16) + '-' + text.length;
}

export function fieldTombstoneId(prefKey: string, fieldPath: string, element: unknown): string {
  return prefKey + ':' + fieldPath + ':' + tombstoneHash(JSON.stringify(element) ?? 'null');
}

const KINDS = new Set<string>([
  'key', 'memory', 'goal', 'skill', 'schedule',
  'conversation', 'ceo-conversation', 'ceo-group', 'ceo-task', 'field',
]);

export function isTombstone(x: unknown): x is Tombstone {
  if (!x || typeof x !== 'object') return false;
  const r = x as Record<string, unknown>;
  return (
    typeof r.kind === 'string' && KINDS.has(r.kind) &&
    typeof r.id === 'string' && !!r.id &&
    typeof r.deletedAt === 'number' && Number.isFinite(r.deletedAt) && r.deletedAt > 0 &&
    (r.identity === undefined || typeof r.identity === 'string')
  );
}

export function pruneTombstones(list: Tombstone[], now: number = Date.now()): Tombstone[] {
  const byKey = new Map<string, Tombstone>();
  for (const t of list) {
    if (!isTombstone(t)) continue;
    if (now - t.deletedAt > TOMBSTONE_TTL_MS) continue;
    const k = t.kind + '|' + t.id;
    const prev = byKey.get(k);
    if (!prev || t.deletedAt > prev.deletedAt) byKey.set(k, t);
  }
  return [...byKey.values()]
    .sort((a, b) => b.deletedAt - a.deletedAt)
    .slice(0, MAX_TOMBSTONES);
}

/** 兩邊墓碑聯集（同 kind+id 取 deletedAt 較新），順便清過期 */
export function mergeTombstones(
  a: Tombstone[] | undefined,
  b: Tombstone[] | undefined,
  now: number = Date.now(),
): Tombstone[] {
  return pruneTombstones([...(a ?? []), ...(b ?? [])], now);
}

/**
 * 這筆條目是否被墓碑刪掉：同 kind 且（id 相同或 identity hash 相同），
 * 且 deletedAt >= 條目 updatedAt（條目在刪除之後又被編輯／重建就活著）。
 */
export function isTombstoned(
  tombstones: Tombstone[],
  kind: TombstoneKind,
  id: string,
  updatedAt: number,
  identity?: string,
): boolean {
  const identityHash = identity ? tombstoneHash(identity) : undefined;
  return tombstones.some(
    (t) =>
      t.kind === kind &&
      t.deletedAt >= updatedAt &&
      (t.id === id || (!!identityHash && t.identity === identityHash)),
  );
}

/** 過濾掉被墓碑刪掉的條目；回傳保留清單與「因條目較新而失效」的墓碑鍵 */
export function applyTombstones<T>(
  items: T[],
  tombstones: Tombstone[],
  kind: TombstoneKind,
  idOf: (item: T) => string,
  tsOf: (item: T) => number,
  identityOf?: (item: T) => string | undefined,
): T[] {
  if (!tombstones.length) return items;
  return items.filter(
    (item) => !isTombstoned(tombstones, kind, idOf(item), tsOf(item), identityOf?.(item)),
  );
}

// ---------------------------------------------------------------------------
// 本機儲存（localStorage；同步包 local 快照會帶走，見 backupCore 白名單）
// ---------------------------------------------------------------------------

export function loadTombstones(now: number = Date.now()): Tombstone[] {
  try {
    const raw = localStorage.getItem(TOMBSTONE_STORE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return pruneTombstones(parsed.filter(isTombstone), now);
  } catch {
    return [];
  }
}

export function saveTombstones(list: Tombstone[], now: number = Date.now()): boolean {
  try {
    localStorage.setItem(TOMBSTONE_STORE_KEY, JSON.stringify(pruneTombstones(list, now)));
    return true;
  } catch {
    return false;
  }
}

/** 記錄刪除（可多筆）；identity 傳原文，這裡只存 hash */
export function recordTombstones(
  entries: Array<{ kind: TombstoneKind; id: string; identity?: string }>,
  now: number = Date.now(),
): void {
  if (!entries.length) return;
  try {
    const next = loadTombstones(now);
    for (const e of entries) {
      if (!e.id) continue;
      next.push({
        kind: e.kind,
        id: e.id,
        deletedAt: now,
        ...(e.identity ? { identity: tombstoneHash(e.identity) } : {}),
      });
    }
    saveTombstones(next, now);
  } catch {
    /* 墓碑寫不進去不擋刪除本身 */
  }
}

export function recordTombstone(
  kind: TombstoneKind,
  id: string,
  identity?: string,
  now: number = Date.now(),
): void {
  recordTombstones([{ kind, id, identity }], now);
}

/** 條目被重新建立／編輯（updatedAt 較新）時清掉對應墓碑，避免之後又被擋 */
export function clearTombstone(
  kind: TombstoneKind,
  id: string,
  identity?: string,
  /** 只清 deletedAt 早於這個時間的墓碑（條目在刪除之後重建／編輯才算復活） */
  newerThan?: number,
): void {
  try {
    const identityHash = identity ? tombstoneHash(identity) : undefined;
    const list = loadTombstones();
    const next = list.filter(
      (t) =>
        !(
          t.kind === kind &&
          (newerThan === undefined || t.deletedAt < newerThan) &&
          (t.id === id || (!!identityHash && t.identity === identityHash))
        ),
    );
    if (next.length !== list.length) saveTombstones(next);
  } catch {
    /* ignore */
  }
}

/**
 * 物件陣列欄位元素刪除偵測：old 有、next 沒有的元素記 field 墓碑；
 * next 重新出現的元素清墓碑。ceoMemory notes／modelMemory rules／
 * settings brainOrder 等靠這個讓刪除跨裝置傳播（合併 union 不再復活）。
 */
export function diffFieldTombstones(
  prefKey: string,
  fieldPath: string,
  oldList: unknown[] | undefined,
  nextList: unknown[] | undefined,
  now: number = Date.now(),
): void {
  try {
    const oldSigs = new Map<string, unknown>();
    for (const el of oldList ?? []) oldSigs.set(JSON.stringify(el) ?? 'null', el);
    const nextSigs = new Map<string, unknown>();
    for (const el of nextList ?? []) nextSigs.set(JSON.stringify(el) ?? 'null', el);
    const removed: Array<{ kind: TombstoneKind; id: string }> = [];
    for (const [sig, el] of oldSigs) {
      if (!nextSigs.has(sig)) {
        removed.push({ kind: 'field', id: fieldTombstoneId(prefKey, fieldPath, el) });
      }
    }
    if (removed.length) recordTombstones(removed, now);
    for (const [, el] of nextSigs) {
      clearTombstone('field', fieldTombstoneId(prefKey, fieldPath, el), undefined, now);
    }
  } catch {
    /* ignore */
  }
}

// 重複 provider 條目合併（v0.50.72）：Cohere / Cohere 寫程式共用同一端點與
// 金鑰，modelSync 把完整清單加進兩邊變成兩張 13 顆的卡。canonical provider
// ＋端點＋金鑰相同視為同一家，模型以 id 去重，手動/釘選/順序保留。
// 純邏輯，Node runtime test 可直接載入。

export interface DedupeEntry {
  id: string;
  label: string;
  provider: string;
  model: string;
  baseUrl: string;
  accountId?: string;
  apiKey: string;
  createdAt: number;
  /** 最後編輯時間（v0.50.89 同步合併判定；舊條目沒有就用 createdAt） */
  updatedAt?: number;
  vision?: boolean;
  image?: boolean;
  autoManaged?: boolean;
  manualModel?: boolean;
  quarantine?: boolean;
  discoveredAt?: number;
  lastSeenAt?: number;
  missCount?: number;
  demoted?: boolean;
  paidIsolated?: boolean;
  paidReason?: string;
  paidWarning?: boolean;
  roster?: 'active' | 'reserve';
  rosterReason?: string;
  lastProbeAt?: number;
}

/** 同一家供應商的 provider id 正規化（cohereCode 是 Cohere 的寫程式模型入口） */
export function canonicalProviderId(provider: string): string {
  const p = (provider || '').trim();
  if (p === 'cohereCode' || p.toLowerCase() === 'coherecode') return 'cohere';
  return p.toLowerCase();
}

/** 金鑰雜湊（分組鍵不嵌明文金鑰，避免進 log/診斷外洩） */
export function keyHash(apiKey: string): string {
  const text = (apiKey || '').trim();
  let h1 = 0x811c9dc5;
  let h2 = 5381;
  for (let i = 0; i < text.length; i++) {
    h1 = Math.imul(h1 ^ text.charCodeAt(i), 0x01000193);
    h2 = (Math.imul(h2, 33) ^ text.charCodeAt(i)) | 0;
  }
  return (h1 >>> 0).toString(36) + '.' + (h2 >>> 0).toString(36) + '.' + text.length;
}

export function normalizeEndpoint(baseUrl: string): string {
  return (baseUrl || '').trim().replace(/\/+$/, '').toLowerCase();
}

/** 同一家判定鍵：canonical provider＋端點＋金鑰（custom 也適用） */
export function entryGroupKey(k: DedupeEntry): string {
  return [
    canonicalProviderId(k.provider),
    normalizeEndpoint(k.baseUrl) || (k.accountId ? 'acct:' + k.accountId.trim() : ''),
    keyHash(k.apiKey || ''),
  ].join('|');
}

function keepScore(k: DedupeEntry, protectedIds: Set<string>): number {
  let s = 0;
  if (protectedIds.has(k.id)) s += 100;
  if (k.manualModel) s += 50;
  if (!k.autoManaged) s += 20;
  if (!k.quarantine) s += 5;
  return s;
}

export interface DedupeResult<T extends DedupeEntry> {
  keys: T[];
  /** 被移除條目 id → 保留條目 id（brainOrder/ceoCodingModel 遷移用） */
  idMap: Map<string, string>;
  removed: number;
}

/**
 * 合併重複條目：同組（canonical provider＋端點＋金鑰）同模型只留一顆，
 * 保留位置以第一次出現為準；provider 統一改 canonical（cohereCode→cohere，
 * 用途標籤本來就以 model id 判定，north-mini-code 仍 coding-only）。
 */
export function dedupeKeyEntries<T extends DedupeEntry>(
  keys: T[],
  protectedIds: Set<string> = new Set(),
): DedupeResult<T> {
  const idMap = new Map<string, string>();
  const byModel = new Map<string, { entry: T; index: number }>();
  const order: Array<{ entry: T; index: number }> = [];
  keys.forEach((raw, index) => {
    const k = (canonicalProviderId(raw.provider) !== raw.provider
      ? { ...raw, provider: canonicalProviderId(raw.provider) }
      : raw) as T;
    const modelKey = entryGroupKey(k) + '|' + (k.model || '').trim().toLowerCase();
    // 沒填模型的條目不合併（可能是使用者剛新增還沒填）
    if (!k.model?.trim()) {
      order.push({ entry: k, index });
      return;
    }
    const prev = byModel.get(modelKey);
    if (!prev) {
      const slot = { entry: k, index };
      byModel.set(modelKey, slot);
      order.push(slot);
      return;
    }
    // 同模型重複：挑保留者，合併旗標
    const winner = keepScore(k, protectedIds) > keepScore(prev.entry, protectedIds) ? k : prev.entry;
    const loser = winner === k ? prev.entry : k;
    idMap.set(loser.id, winner.id);
    prev.entry = {
      ...winner,
      manualModel: winner.manualModel || loser.manualModel || undefined,
      autoManaged: winner.manualModel || loser.manualModel ? undefined : winner.autoManaged && loser.autoManaged ? true : winner.autoManaged,
      quarantine: winner.manualModel || loser.manualModel ? false : winner.quarantine && loser.quarantine ? true : winner.quarantine,
      demoted: winner.demoted && loser.demoted ? true : winner.demoted,
      // 付費隔離：任一邊隔離就隔離，手動合併也不解除（v0.50.88）
      paidIsolated: winner.paidIsolated || loser.paidIsolated || undefined,
      paidReason: winner.paidReason || loser.paidReason,
      paidWarning: winner.paidWarning || loser.paidWarning || undefined,
      vision: winner.vision ?? loser.vision,
      image: winner.image ?? loser.image,
      lastProbeAt: Math.max(winner.lastProbeAt || 0, loser.lastProbeAt || 0) || undefined,
      createdAt: Math.min(winner.createdAt || loser.createdAt, loser.createdAt || winner.createdAt),
      updatedAt: Math.max(winner.updatedAt || 0, loser.updatedAt || 0) || undefined,
      discoveredAt: winner.discoveredAt ?? loser.discoveredAt,
      lastSeenAt: Math.max(winner.lastSeenAt || 0, loser.lastSeenAt || 0) || undefined,
      missCount: Math.min(winner.missCount ?? 0, loser.missCount ?? 0),
    } as T;
  });
  const out = order.map((s) => s.entry);
  return { keys: out, idMap, removed: keys.length - out.length };
}

/**
 * 背景流程（夜間模型同步／探測）存回金鑰時與現況合併，不整包覆寫（v0.50.89）：
 * base＝流程開始時讀到的清單，next＝流程算出的清單，current＝存檔當下的清單。
 * - 流程期間使用者新增的條目保留；使用者刪掉的條目不被流程復活。
 * - 流程刪除的條目（base 有、next 沒有）刪掉，除非使用者期間編輯過（updatedAt 變新）。
 * - 同 id 欄位：使用者期間改過的欄位（與 base 不同）保留使用者版本，其餘用 next。
 */
export function mergeKeysForSave<T extends DedupeEntry>(base: T[], next: T[], current: T[]): T[] {
  const baseById = new Map(base.map((k) => [k.id, k]));
  const nextById = new Map(next.map((k) => [k.id, k]));
  const out: T[] = [];
  for (const cur of current) {
    const b = baseById.get(cur.id);
    const n = nextById.get(cur.id);
    if (!b) {
      out.push(cur); // 使用者期間新增
      continue;
    }
    if (!n) {
      // 流程刪掉：使用者期間編輯過就保留
      if ((cur.updatedAt || 0) > (b.updatedAt || 0)) out.push(cur);
      continue;
    }
    const merged: Record<string, unknown> = { ...(n as Record<string, unknown>) };
    const baseRec = b as Record<string, unknown>;
    const curRec = cur as Record<string, unknown>;
    for (const field of Object.keys(curRec)) {
      if (field === 'updatedAt') continue;
      if (JSON.stringify(curRec[field]) !== JSON.stringify(baseRec[field])) {
        merged[field] = curRec[field];
      }
    }
    merged.updatedAt = Math.max(n.updatedAt || 0, cur.updatedAt || 0) || undefined;
    out.push(merged as T);
  }
  const currentIds = new Set(current.map((k) => k.id));
  for (const n of next) {
    if (currentIds.has(n.id)) continue;
    if (baseById.has(n.id)) continue; // 使用者期間刪掉，不復活
    out.push(n); // 流程新增
  }
  return out;
}

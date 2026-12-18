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
}

/** 同一家供應商的 provider id 正規化（cohereCode 是 Cohere 的寫程式模型入口） */
export function canonicalProviderId(provider: string): string {
  if (provider === 'cohereCode') return 'cohere';
  return provider;
}

export function normalizeEndpoint(baseUrl: string): string {
  return (baseUrl || '').trim().replace(/\/+$/, '').toLowerCase();
}

/** 同一家判定鍵：canonical provider＋端點＋金鑰（custom 也適用） */
export function entryGroupKey(k: DedupeEntry): string {
  return [
    canonicalProviderId(k.provider),
    normalizeEndpoint(k.baseUrl),
    (k.apiKey || '').trim(),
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
      // 付費隔離：任一邊隔離就隔離（手動條目只警告不隔離）
      paidIsolated: winner.manualModel || loser.manualModel ? undefined : winner.paidIsolated || loser.paidIsolated || undefined,
      paidReason: winner.paidReason || loser.paidReason,
      paidWarning: winner.paidWarning || loser.paidWarning || undefined,
      vision: winner.vision || loser.vision,
      image: winner.image || loser.image,
      createdAt: Math.min(winner.createdAt || loser.createdAt, loser.createdAt || winner.createdAt),
      discoveredAt: winner.discoveredAt ?? loser.discoveredAt,
      lastSeenAt: Math.max(winner.lastSeenAt || 0, loser.lastSeenAt || 0) || undefined,
      missCount: Math.min(winner.missCount ?? 0, loser.missCount ?? 0),
    } as T;
  });
  const out = order.map((s) => s.entry);
  return { keys: out, idMap, removed: keys.length - out.length };
}

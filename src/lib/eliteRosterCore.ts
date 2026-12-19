// 菁英名單制（v0.50.85）：每家最多 6 顆主力，其餘進備援庫。
// 純邏輯可測。規則（使用者核准）：
// - 每家供應商最多 6 顆 active 主力，依用途覆蓋（一般/寫程式/輕量/看圖/推理）
//   ＋成功率/延遲/最新系列挑選；其餘 reserve 備援庫，不路由，
//   主力全不可用（冷卻/失敗）時才作最後 fallback（modelRouter 處理）。
// - 同一基礎模型跨供應商只留最好的 2 家 active，其餘備援。
// - 變體（instruct/chat/量化 fp8/int4…）合併算一顆，留最好的。
// - 手動/釘選優先 active，但算在每家 6 顆上限內（v0.50.99：截圖主力 9/7
//   就是保護條目繞過上限）；超過上限的釘選降備援並註明原因。
// - 驗證閘門（v0.50.99，gateOf 提供時）：只有已驗證免費（gate=active）
//   能當主力；未驗證/逾時/不相容/金鑰錯誤一律備援，清單跟著驗證結果走。
// - 新模型（quarantine）是挑戰者：用途槽位空/弱或同系列更新版才進主力試用，
//   否則直接備援；晉升後重算，贏不過現任就回備援。
import { capabilityPriorForModel, purposesForModel, type ModelPurposeTag } from './modelRouter.ts';
import { compareVersions, seriesKey } from './modelSeriesCore.ts';
import { entryGroupKey } from './keyDedupeCore.ts';
import { visionForModel } from './modelRouter.ts';
import type { KeyEntry } from './store.ts';

export const MAX_ACTIVE_PER_PROVIDER = 6;
export const MAX_PROVIDERS_PER_BASE_MODEL = 2;

export interface RosterStats {
  successRate?: number | null;
  samples?: number;
  avgLatencyMs?: number | null;
  healthScore?: number | null;
}

export interface RosterResult {
  keys: KeyEntry[];
  active: number;
  reserve: number;
  paid: number;
  /** 本次由主力降備援 / 備援升主力的 model 標籤 */
  demotedToReserve: string[];
  promotedToActive: string[];
}

const VARIANT_SUFFIX =
  /[-_](instruct|chat|it|versatile|fp8|fp16|bf16|int4|int8|awq|gptq|gguf|quantized|w8a8|w4a16|turboquant)([-_].*)?$/i;

/** 基礎模型鍵：跨供應商辨識同一顆（去 org、變體後綴、:free、日期） */
export function baseModelKey(model?: string): string {
  let m = (model || '').toLowerCase().trim();
  m = m.replace(/^@cf\//, '');
  if (m.includes('/')) m = m.split('/').slice(1).join('/');
  m = m.replace(/:free$/, '').replace(/-free$/, '');
  // 去日期段（2026-05 / 05-2026 / 20260514），版號保留（3.3 與 3.1 是不同代）
  m = m.replace(/[-_]20\d\d[-_]\d{1,2}([ -_]\d{1,2})?/g, '');
  m = m.replace(/[-_]\d{1,2}[-_]20\d\d/g, '');
  m = m.replace(/[-_]20\d{6}/g, '');
  // 變體後綴可疊（-instruct-fp8）：反覆剝
  for (let i = 0; i < 3 && VARIANT_SUFFIX.test(m); i++) m = m.replace(VARIANT_SUFFIX, '');
  m = m.replace(/[-_]+/g, '-').replace(/^-|-$/g, '');
  return m;
}

/** 主力挑選分數：能力先驗＋成功率＋延遲＋健康；隔離挑戰者扣分、實測現任加分 */
export function rosterScore(k: KeyEntry, stats?: RosterStats): number {
  let score = capabilityPriorForModel(k.provider, k.model);
  const samples = stats?.samples ?? 0;
  if (typeof stats?.successRate === 'number') {
    score += (stats.successRate - 0.5) * 60; // 100% +30、0% -30
    if (samples >= 3) score += 8; // 實測過的現任優先於未驗證挑戰者
  }
  if (typeof stats?.avgLatencyMs === 'number' && stats.avgLatencyMs > 0) {
    score -= Math.min(15, stats.avgLatencyMs / 2000); // 每 2 秒扣 1 分，上限 15
  }
  if (typeof stats?.healthScore === 'number') score += (stats.healthScore - 50) / 5;
  if (k.quarantine) score -= 12; // 挑戰者要明顯更好才擠掉現任
  if (k.demoted) score -= 25;
  score += Math.min(10, purposesForModel(k.provider, k.model, k.vision ?? visionForModel(k.provider, k.model) ?? undefined).length * 2);
  return score;
}

const PURPOSE_PRIORITY: ModelPurposeTag[] = ['general', 'chat', 'coding', 'light', 'vision', 'planning', 'roundtable'];

function isProtected(k: KeyEntry, protectedIds: Set<string>): boolean {
  return !!k.manualModel || protectedIds.has(k.id);
}

/**
 * 重算菁英名單（冪等）。statsById 以 entry id 為鍵。
 * paidIsolated 與非文字模型不參與（付費隔離維持原狀）。
 */
export interface EliteRosterOptions {
  /** 實測驗證閘門：active=已驗證免費；reserve=未驗證/逾時；blocked=不相容/金鑰/付費 */
  gateOf?: (k: KeyEntry) => 'active' | 'reserve' | 'blocked';
  /** CEO 模擬狀態（v0.50.111 保證名額用）：pass＋先驗 ≥78＋一般用途必定主力 */
  simStatusOf?: (k: KeyEntry) => string | undefined;
}

/** 保證主力名額門檻（v0.50.111）：sim pass＋能力先驗 ≥78 的一般模型
 * （deepseek/gemini flash 80、command-a 78、command-a-plus 86） */
export const GUARANTEED_PRIOR_THRESHOLD = 78;

export function applyEliteRoster(
  keys: KeyEntry[],
  protectedIds: Set<string> = new Set(),
  statsById: Map<string, RosterStats> = new Map(),
  opts: EliteRosterOptions = {},
): RosterResult {
  const pool = keys.filter(
    (k) => k.model?.trim() && !k.paidIsolated && purposesForModel(k.provider, k.model, k.vision ?? visionForModel(k.provider, k.model) ?? undefined).length > 0,
  );
  const scoreOf = (k: KeyEntry) => rosterScore(k, statsById.get(k.id));
  const reserveReason = new Map<string, string>();
  const activeIds = new Set<string>();
  const guaranteedIds = new Set<string>();

  for (const k of pool) if (isProtected(k, protectedIds)) activeIds.add(k.id);

  // 1) 變體合併：同供應商＋同基礎模型只留最好一顆候選，其餘備援
  const variantGroups = new Map<string, KeyEntry[]>();
  for (const k of pool) {
    const key = entryGroupKey(k) + '|' + baseModelKey(k.model);
    const list = variantGroups.get(key) || [];
    list.push(k);
    variantGroups.set(key, list);
  }
  const variantWinners: KeyEntry[] = [];
  for (const list of variantGroups.values()) {
    const sorted = [...list].sort((a, b) => scoreOf(b) - scoreOf(a));
    variantWinners.push(sorted[0]);
    for (const k of sorted.slice(1)) {
      if (!activeIds.has(k.id)) reserveReason.set(k.id, '變體合併（同基礎模型留最好一顆）');
    }
  }

  // 2) 同基礎模型跨供應商：只留最好的 2 家
  const baseGroups = new Map<string, KeyEntry[]>();
  for (const k of variantWinners) {
    const key = baseModelKey(k.model);
    const list = baseGroups.get(key) || [];
    list.push(k);
    baseGroups.set(key, list);
  }
  const crossWinners: KeyEntry[] = [];
  for (const list of baseGroups.values()) {
    const providers = new Set(list.map((k) => entryGroupKey(k)));
    if (providers.size <= MAX_PROVIDERS_PER_BASE_MODEL) {
      crossWinners.push(...list);
      continue;
    }
    const sorted = [...list].sort((a, b) => scoreOf(b) - scoreOf(a));
    const keptProviders = new Set<string>();
    for (const k of sorted) {
      const prov = entryGroupKey(k);
      if (activeIds.has(k.id) || keptProviders.has(prov) || keptProviders.size < MAX_PROVIDERS_PER_BASE_MODEL) {
        keptProviders.add(prov);
        crossWinners.push(k);
      } else {
        reserveReason.set(k.id, '同模型已有更好的供應商（留 2 家）');
      }
    }
  }

  // 3) 每家上限 6：先用途覆蓋貪婪挑選，再依分數補滿。
  //    同系列舊版先讓位（最新版優先，舊版備援）。
  const byProvider = new Map<string, KeyEntry[]>();
  for (const k of crossWinners) {
    const prov = entryGroupKey(k);
    const list = byProvider.get(prov) || [];
    list.push(k);
    byProvider.set(prov, list);
  }
  for (const [groupKey, list] of byProvider.entries()) {
    const protectedHere = list.filter((k) => activeIds.has(k.id));
    // 名額扣除該組全部受保護條目（含變體/跨家階段被擠掉但仍 active 者）
    const protectedInGroup = pool.filter(
      (k) => entryGroupKey(k) === groupKey && activeIds.has(k.id),
    ).length;
    const candidates = list.filter((k) => !activeIds.has(k.id));
    // 同系列只留最新版進候選（手動/釘選已在 active，不受影響）
    const seriesGroups = new Map<string, KeyEntry[]>();
    for (const k of candidates) {
      const key = seriesKey(k.provider, k.model);
      const g = seriesGroups.get(key) || [];
      g.push(k);
      seriesGroups.set(key, g);
    }
    const seriesWinners: KeyEntry[] = [];
    for (const g of seriesGroups.values()) {
      const sorted = [...g].sort(
        (a, b) => compareVersions(b.model, a.model) || scoreOf(b) - scoreOf(a),
      );
      seriesWinners.push(sorted[0]);
      for (const k of sorted.slice(1)) reserveReason.set(k.id, '同系列舊版備援');
    }
    const slots = Math.max(0, MAX_ACTIVE_PER_PROVIDER - protectedInGroup);
    const covered = new Set<ModelPurposeTag>();
    for (const k of protectedHere) {
      for (const p of purposesForModel(k.provider, k.model, k.vision ?? visionForModel(k.provider, k.model) ?? undefined)) covered.add(p);
    }
    const remaining = [...seriesWinners];
    const picked: KeyEntry[] = [];
    // 用途覆蓋：每個未覆蓋用途挑該用途最高分者（挑戰者 quarantine 只在
    // 用途未覆蓋或明顯勝出時才會被挑中——分數已扣 12）
    for (const purpose of PURPOSE_PRIORITY) {
      if (picked.length >= slots) break;
      if (covered.has(purpose)) continue;
      const eligible = remaining
        .filter((k) => purposesForModel(k.provider, k.model, k.vision ?? visionForModel(k.provider, k.model) ?? undefined).includes(purpose))
        .sort((a, b) => scoreOf(b) - scoreOf(a));
      if (!eligible.length) continue;
      const winner = eligible[0];
      picked.push(winner);
      remaining.splice(remaining.indexOf(winner), 1);
      for (const p of purposesForModel(winner.provider, winner.model, winner.vision)) covered.add(p);
    }
    // 補滿名額：依分數
    remaining.sort((a, b) => scoreOf(b) - scoreOf(a));
    while (picked.length < slots && remaining.length) picked.push(remaining.shift()!);
    for (const k of picked) activeIds.add(k.id);
    for (const k of remaining) {
      if (!reserveReason.has(k.id)) {
        reserveReason.set(k.id, k.quarantine ? '挑戰未勝出，進備援庫' : '超出每家主力上限（6）');
      }
    }
  }

  // 4) 驗證閘門（v0.50.99）：未驗證免費可用者不當主力（備援 fallback 仍在，
  //    不死鎖）；不相容/金鑰錯誤同樣降備援並註明，路由層另有硬擋。
  if (opts.gateOf) {
    for (const k of pool) {
      if (!activeIds.has(k.id)) continue;
      const gate = opts.gateOf(k);
      if (gate !== 'active') {
        activeIds.delete(k.id);
        reserveReason.set(
          k.id,
          gate === 'blocked' ? '驗證不通過（不相容/金鑰/付費）' : '尚未驗證免費可用',
        );
      }
    }
  }
  // 4b) 每家保證名額（v0.50.103）：一家只要有已驗證的一般用途模型，
  //     最好那顆必定是主力——Gemini flash 驗證通過卻因跨家去重/變體/
  //     用途覆蓋被擠到備援、整家主力 0 的情況不再發生。
  if (opts.gateOf) {
    const groups = new Map<string, KeyEntry[]>();
    for (const k of pool) {
      const g = entryGroupKey(k);
      const list = groups.get(g) || [];
      list.push(k);
      groups.set(g, list);
    }
    for (const list of groups.values()) {
      const verifiedGeneral = list
        .filter((k) => opts.gateOf!(k) === 'active')
        .filter((k) => {
          const tags = purposesForModel(k.provider, k.model, k.vision ?? visionForModel(k.provider, k.model) ?? undefined);
          return tags.includes('general') || tags.includes('chat');
        })
        .sort((a, b) => scoreOf(b) - scoreOf(a));
      if (!verifiedGeneral.length) continue;
      if (verifiedGeneral.some((k) => activeIds.has(k.id))) continue;
      const winner = verifiedGeneral[0];
      activeIds.add(winner.id);
      reserveReason.delete(winner.id);
      // 名額滿了就擠掉同家最低分、非保護、非保證名額的主力
      const activeHere = list.filter((k) => activeIds.has(k.id));
      if (activeHere.length > MAX_ACTIVE_PER_PROVIDER) {
        const evict = activeHere
          .filter((k) => k.id !== winner.id && !isProtected(k, protectedIds))
          .sort((a, b) => scoreOf(a) - scoreOf(b))[0];
        if (evict) {
          activeIds.delete(evict.id);
          reserveReason.set(evict.id, '讓位給同家已驗證一般主力（保證名額）');
        }
      }
    }
  }
  // 4c) sim-pass 保證名額（v0.50.111）：sim 通過＋先驗 ≥78 的一般模型
  //     必定主力，不被用途覆蓋/跨家去重/同系列/名額擠到備援（deepseek/
  //     gemini flash 驗證全過卻不在主力清單的截圖實例）。名額滿擠掉同家
  //     最低分、非保護、非保證名額的主力；全是保護/保證時 cap 6 優先。
  if (opts.simStatusOf) {
    const guaranteed = pool.filter((k) =>
      opts.simStatusOf!(k) === 'pass' &&
      (!opts.gateOf || opts.gateOf(k) === 'active') &&
      capabilityPriorForModel(k.provider, k.model) >= GUARANTEED_PRIOR_THRESHOLD &&
      purposesForModel(k.provider, k.model, k.vision ?? visionForModel(k.provider, k.model) ?? undefined).includes('general'));
    for (const k of guaranteed) guaranteedIds.add(k.id);
    for (const winner of guaranteed) {
      if (activeIds.has(winner.id)) continue;
      activeIds.add(winner.id);
      reserveReason.delete(winner.id);
      const group = entryGroupKey(winner);
      const activeHere = pool.filter((k) => entryGroupKey(k) === group && activeIds.has(k.id));
      if (activeHere.length > MAX_ACTIVE_PER_PROVIDER) {
        const evict = activeHere
          .filter((k) => k.id !== winner.id && !isProtected(k, protectedIds) && !guaranteedIds.has(k.id))
          .sort((a, b) => scoreOf(a) - scoreOf(b))[0];
        if (evict) {
          activeIds.delete(evict.id);
          reserveReason.set(evict.id, '讓位給 sim 通過的保證主力（先驗 ≥78）');
        } else if (!isProtected(winner, protectedIds)) {
          // 同家全是保護/保證主力、無人可擠：cap 6 與保護優先，保證者讓位
          activeIds.delete(winner.id);
          guaranteedIds.delete(winner.id);
          reserveReason.set(winner.id, 'sim 通過保證主力，但同家主力全為保護/保證名額（cap 6）');
        }
      }
    }
  }
  // 5) 每家上限硬執行（v0.50.99）：保護條目（手動/釘選）也算在 6 顆內。
  //    超額先降未保護的最低分，再降保護的最低分，原因寫清楚。
  {
    const activeByGroup = new Map<string, KeyEntry[]>();
    for (const k of pool) {
      if (!activeIds.has(k.id)) continue;
      const g = entryGroupKey(k);
      const list = activeByGroup.get(g) || [];
      list.push(k);
      activeByGroup.set(g, list);
    }
    for (const list of activeByGroup.values()) {
      if (list.length <= MAX_ACTIVE_PER_PROVIDER) continue;
      const demoteOrder = [...list].sort(
        (a, b) =>
          Number(guaranteedIds.has(a.id)) - Number(guaranteedIds.has(b.id)) ||
          Number(isProtected(a, protectedIds)) - Number(isProtected(b, protectedIds)) ||
          scoreOf(a) - scoreOf(b),
      );
      for (const k of demoteOrder.slice(0, list.length - MAX_ACTIVE_PER_PROVIDER)) {
        activeIds.delete(k.id);
        reserveReason.set(
          k.id,
          isProtected(k, protectedIds)
            ? '釘選超過每家主力上限（6），降備援'
            : '超出每家主力上限（6）',
        );
      }
    }
  }

  const demotedToReserve: string[] = [];
  const promotedToActive: string[] = [];
  let active = 0;
  let reserve = 0;
  let paid = 0;
  const next = keys.map((k) => {
    if (k.paidIsolated) {
      paid++;
      return k.roster ? { ...k, roster: undefined, rosterReason: undefined } : k;
    }
    if (!pool.includes(k)) return k.roster ? { ...k, roster: undefined, rosterReason: undefined } : k;
    const isActive = activeIds.has(k.id);
    if (isActive) active++;
    else reserve++;
    const roster = isActive ? ('active' as const) : ('reserve' as const);
    const reason = isActive ? undefined : reserveReason.get(k.id) || '備援庫';
    if (k.roster === 'active' && !isActive) demotedToReserve.push(k.provider + ':' + k.model);
    if (k.roster === 'reserve' && isActive) promotedToActive.push(k.provider + ':' + k.model);
    if (k.roster === roster && k.rosterReason === reason) return k;
    return { ...k, roster, rosterReason: reason };
  });
  return { keys: next, active, reserve, paid, demotedToReserve, promotedToActive };
}

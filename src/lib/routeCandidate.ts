// 單一候選組裝（v0.50.92）：以前 brains/ceo/parallel/memory/scout/verifier/
// roundtable/pickCloudKey 各自組 RouteCandidate，欄位缺漏不一致（有的沒
// vision/health/tpm/baseUrl、id 用 provider:model 撞號）。統一走這裡：
// id 一律 k.id，vision/purposes/reserve/paid/quarantine/health/stats 齊全。
import { isCodingOnlyKey, keyPurposes, keyVision, type KeyEntry } from './store';
import { eligibleTextKeys } from './modelEligibilityCore';
import { loadVerifyStore } from './modelVerifyCore';
import { modelStats, modelStatsKey } from './perf';
import { healthRecordFor } from './failureLearningCore';
import { verifyGateOf, verifyRecordFor, verifyStatusOf } from './modelVerifyCore';
import {
  capabilityPriorForModel,
  rankCandidates,
  type RankOptions,
  type RankedCandidate,
  type RouteCandidate,
  type RouteTask,
} from './modelRouter';

export interface ToCandidateOptions {
  priority?: number;
  pinned?: boolean;
  manual?: boolean;
  capabilityScore?: number;
  codingScore?: number;
  compileRank?: number;
  fallbackLatencyMs?: number;
  /** 覆寫 stats（CEO light 用模型記憶延遲、冷卻游標等） */
  stats?: RouteCandidate['stats'];
  cooldownUntil?: number | null;
}

export function toRouteCandidate(k: KeyEntry, opts: ToCandidateOptions = {}): RouteCandidate {
  const health = healthRecordFor(k.provider, k.model);
  // 免費實測驗證（v0.50.98）：只有已驗證（或近期真實成功）進主力；
  // 未驗證/逾時/錯誤先備援，不相容/金鑰錯誤由 router 硬擋
  const verify = verifyRecordFor(k.provider, k.model);
  const verifyGate = verifyGateOf(verify);
  const stats = opts.stats ?? modelStats(modelStatsKey(k.provider, k.model), k.label || k.model);
  return {
    id: k.id,
    provider: k.provider,
    model: k.model,
    label: k.label,
    baseUrl: k.baseUrl,
    vision: keyVision(k),
    purposes: keyPurposes(k),
    reserve: k.roster === 'reserve' || verifyGate !== 'active',
    verifyStatus: verifyStatusOf(verify),
    paidIsolated: !!k.paidIsolated,
    quarantine: !!k.quarantine || !!k.demoted || !!health?.demoted,
    demoted: !!k.demoted,
    healthScore: health?.score ?? null,
    capabilityScore: opts.capabilityScore ?? capabilityPriorForModel(k.provider, k.model),
    codingScore: opts.codingScore,
    compileRank: opts.compileRank,
    fallbackLatencyMs: opts.fallbackLatencyMs,
    priority: opts.priority,
    pinned: opts.pinned,
    manual: opts.manual,
    stats:
      opts.cooldownUntil !== undefined
        ? { ...stats, cooldownUntil: opts.cooldownUntil }
        : stats,
  };
}

export interface RankKeysOptions extends RankOptions {
  /** brainOrder：列在裡面的照順序當 priority，沒列的排後面 */
  brainOrder?: string[];
  pinnedId?: string;
  manualId?: string;
  /** 額外能力分調整（模型記憶等），回傳要加的分數 */
  capabilityAdjust?: (k: KeyEntry) => number;
  capabilityScoreOf?: (k: KeyEntry) => number;
  codingScoreOf?: (k: KeyEntry) => number;
  compileRankOf?: (k: KeyEntry) => number | undefined;
  fallbackLatencyOf?: (k: KeyEntry, priority: number) => number;
  statsOf?: (k: KeyEntry) => RouteCandidate['stats'];
  cooldowns?: Record<string, number>;
  /** 允許寫程式專用模型進候選（coding 任務） */
  allowCodingOnly?: boolean;
  /** 不先過濾 routable/非文字（呼叫端已過濾或要完整清單排序時） */
  prefiltered?: boolean;
}

/** 可自動路由的金鑰（付費隔離/非文字/寫程式專用先擋，單一規則） */
export function routableTextKeys(keys: KeyEntry[], allowCodingOnly = false): KeyEntry[] {
  // 單一資格集合（v0.50.102）：與所有清單同一判定
  const eligible = eligibleTextKeys(keys, loadVerifyStore().byKey, { tier: 'routable' });
  return allowCodingOnly ? eligible : eligible.filter((k) => !isCodingOnlyKey(k));
}

export function rankKeys(
  keys: KeyEntry[],
  task: RouteTask,
  opts: RankKeysOptions = {},
): Array<{ key: KeyEntry; ranked: RankedCandidate }> {
  const usable = opts.prefiltered ? keys : routableTextKeys(keys, opts.allowCodingOnly);
  const order = opts.brainOrder ?? [];
  const priorityOf = (k: KeyEntry, i: number) => {
    const idx = order.indexOf(k.id);
    return idx >= 0 ? idx : order.length + i;
  };
  const ranked = rankCandidates(
    usable.map((k, i) => {
      const priority = priorityOf(k, i);
      return toRouteCandidate(k, {
        priority,
        pinned: !!opts.pinnedId && k.id === opts.pinnedId,
        manual: !!opts.manualId && k.id === opts.manualId,
        capabilityScore:
          opts.capabilityScoreOf?.(k) ??
          capabilityPriorForModel(k.provider, k.model) + (opts.capabilityAdjust?.(k) ?? 0),
        codingScore: opts.codingScoreOf?.(k),
        compileRank: opts.compileRankOf?.(k),
        fallbackLatencyMs: opts.fallbackLatencyOf?.(k, priority),
        stats: opts.statsOf?.(k),
        cooldownUntil: opts.cooldowns ? opts.cooldowns[k.id] || null : undefined,
      });
    }),
    task,
    opts,
  );
  const byId = new Map(usable.map((k) => [k.id, k]));
  return ranked
    .map((r) => ({ key: byId.get(r.candidate.id)!, ranked: r }))
    .filter((x) => !!x.key);
}

/** 只要 eligible 的金鑰、照排名（fallback chain 用） */
export function eligibleKeys(
  keys: KeyEntry[],
  task: RouteTask,
  opts: RankKeysOptions = {},
): KeyEntry[] {
  return rankKeys(keys, task, opts)
    .filter((x) => x.ranked.eligible)
    .map((x) => x.key);
}

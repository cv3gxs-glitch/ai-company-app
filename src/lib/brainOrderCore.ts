// 模型清單單一真相（v0.50.99）：「自動挑模型」手動排序清單（brainOrder）
// 跟著實測驗證結果走，不再是另一份會過期的名單。
// - 只有「已驗證免費＋菁英主力＋一般用途（chat/general）」能留在清單；
//   翻譯/aya/OCR/vision/coding 專家、不相容、付費隔離、驗證失敗、
//   同系列舊版（roster 備援）一律自動移除，手動排序不能把不合格者
//   保進主力/路由/大腦——手動排序只決定合資格者之間的先後。
// - 倖存者相對順序不變；新驗證通過者依分數 append 在後面。
// - 供應商計數（主力/備援/付費隔離）同口徑：主力只算已驗證主力，
//   付費隔離含驗證發現的付費牆。
// 純函式，證據（keys/verify 紀錄）由呼叫端提供，方便單元測試。
import { purposesForModel, capabilityPriorForModel } from './modelRouter.ts';
import {
  verifyGateOf,
  verifyKeyOf,
  type VerifyRecord,
} from './modelVerifyCore.ts';
import type { KeyEntry } from './store.ts';
import { eligibleGeneralKeys } from './modelEligibilityCore.ts';
import { isWorkerModel } from './modelEligibilityCore.ts';

/** 一般清單資格：走單一資格選擇器（v0.50.102 連動） */
export function isBrainOrderEligible(
  k: KeyEntry,
  byKey: Record<string, VerifyRecord>,
  now: number = Date.now(),
): boolean {
  return eligibleGeneralKeys([k], byKey, { tier: 'active', now }).length > 0;
}

export interface BrainOrderPruneResult {
  order: string[];
  /** 被移除的條目（id＋標籤＋原因），供診斷/驗證彙總顯示 */
  removed: Array<{ id: string; label: string; reason: string }>;
  /** 新驗證通過、append 進清單的條目 id */
  appended: string[];
  changed: boolean;
}

function removalReason(
  k: KeyEntry | undefined,
  byKey: Record<string, VerifyRecord>,
  now: number,
): string {
  if (!k) return '條目已不存在';
  if (k.paidIsolated) return '付費隔離';
  const rec = byKey[verifyKeyOf(k.provider, k.model)];
  if (rec?.status === 'paid') return '驗證發現付費牆';
  if (rec?.status === 'incompatible') return '端點不相容';
  if (rec?.status === 'auth') return '金鑰錯誤';
  const tags = purposesForModel(k.provider, k.model, k.vision);
  if (!tags.includes('chat') && !tags.includes('general')) return '專家/非一般用途模型';
  if (verifyGateOf(rec, now) !== 'active') return '尚未驗證免費可用';
  if (k.roster !== 'active') return '備援庫（同系列舊版/超出主力上限/挑戰未勝出）';
  return '不合資格';
}

/**
 * 修剪 brainOrder 跟上驗證結果（冪等）。
 * order 為空＝自動模式，不擅自轉成手動清單（UI 清單仍只顯示合資格者）。
 * scoreOf 缺省用能力先驗，決定新加入者的 append 順序。
 */
export function pruneBrainOrder(
  order: string[],
  keys: KeyEntry[],
  byKey: Record<string, VerifyRecord>,
  opts: { now?: number; scoreOf?: (k: KeyEntry) => number } = {},
): BrainOrderPruneResult {
  const now = opts.now ?? Date.now();
  const scoreOf = opts.scoreOf ?? ((k: KeyEntry) => capabilityPriorForModel(k.provider, k.model));
  if (!order.length) return { order: [], removed: [], appended: [], changed: false };
  const byId = new Map(keys.map((k) => [k.id, k]));
  const next: string[] = [];
  const removed: BrainOrderPruneResult['removed'] = [];
  const seen = new Set<string>();
  for (const id of order) {
    if (seen.has(id)) continue;
    seen.add(id);
    if (id === 'local') {
      next.push(id);
      continue;
    }
    const k = byId.get(id);
    if (k && isBrainOrderEligible(k, byKey, now)) {
      next.push(id);
    } else {
      removed.push({
        id,
        label: k ? k.label || k.model || id : id,
        reason: removalReason(k, byKey, now),
      });
    }
  }
  const appended = keys
    .filter((k) => !seen.has(k.id) && isBrainOrderEligible(k, byKey, now))
    .sort((a, b) => scoreOf(b) - scoreOf(a))
    .map((k) => k.id);
  next.push(...appended);
  const changed =
    removed.length > 0 ||
    appended.length > 0 ||
    next.length !== order.length ||
    next.some((id, i) => id !== order[i]);
  return { order: next, removed, appended, changed };
}

export interface ProviderRosterCounts {
  /** 主力：chat/general 一般模型（已驗證） */
  active: number;
  /** 工人：專家能力模型 coding/vision/翻譯/light（已驗證） */
  worker: number;
  reserve: number;
  paid: number;
}

/**
 * 供應商卡計數（v0.50.103 使用者定義）：顯示「主力 n · 工人 n」。
 * 主力＝chat/general 一般模型、工人＝專家能力模型，兩者都只算
 * 已驗證可用（＋手動指定標示）。備援/付費隔離不再顯示——不能用的
 * 已刪除＋墓碑，未驗證的是隱藏挑戰者佇列。大腦＝主力中工具呼叫
 * 最強的子集（brainTierCore），不在此計數。
 */
export function providerRosterCounts(
  group: KeyEntry[],
  byKey: Record<string, VerifyRecord>,
  now: number = Date.now(),
): ProviderRosterCounts {
  let active = 0;
  let worker = 0;
  let reserve = 0;
  let paid = 0;
  for (const k of group) {
    const rec = byKey[verifyKeyOf(k.provider, k.model)];
    if (k.paidIsolated || rec?.status === 'paid') {
      paid += 1;
    } else if (
      k.manualModel ||
      (k.roster === 'active' && verifyGateOf(rec, now) === 'active')
    ) {
      if (isWorkerModel(k)) worker += 1;
      else active += 1;
    } else {
      reserve += 1;
    }
  }
  return { active, worker, reserve, paid };
}

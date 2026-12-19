// 模型清單單一真相（v0.50.102，使用者原則）：所有清單連動同一份
// 「合資格集合」，不是各清單各自過濾、各自為政。
// - 進口閘門（intakeVerdict）：自動迭代只加「有免費證據＋文字模態＋
//   有用途槽位」的模型；付費/未知價格/非文字/端點不相容一律不加進來
//   （只在同步彙總計略過原因，不存成條目污染清單）。
// - 專家（coding/vision/翻譯-light）只進自己的用途池、每家每類上限
//   2 顆最新版，永遠不進一般清單。
// - eligibleKeysForPurpose：自動挑模型/大腦/寫程式選單/聊天選單/圓桌/
//   健康探測/驗證對象/供應商計數/CEO 路由共用同一資格判定。
// 純函式，verify 證據由呼叫端提供，Node runtime test 可直接載入。
import { purposesForModel, type ModelPurposeTag } from './modelRouter.ts';
import { modalityForModel, compareVersions } from './modelSeriesCore.ts';
import { classifyDiscoveredModel, isRoutableKey } from './paidModelCore.ts';
import { isIncompatibleModelName, verifyGateOf, verifyKeyOf, type VerifyRecord } from './modelVerifyCore.ts';
import { entryGroupKey } from './keyDedupeCore.ts';
import type { KeyEntry } from './store.ts';

export type SkipReason = 'paid' | 'unknown-free' | 'non-text' | 'incompatible' | 'specialist-cap' | 'no-slot';
export type SpecialistKind = 'coding' | 'vision' | 'light';

export interface IntakeVerdict {
  add: boolean;
  reason: SkipReason | 'free';
  detail: string;
  purposes: ModelPurposeTag[];
  specialist: SpecialistKind | null;
}

/** 專家判定：用途只剩單一專家用途（coding/vision/light）者 */
export function specialistKindOf(purposes: ModelPurposeTag[]): SpecialistKind | null {
  if (purposes.length === 1 && (purposes[0] === 'coding' || purposes[0] === 'vision' || purposes[0] === 'light')) {
    return purposes[0];
  }
  return null;
}

/**
 * 進口閘門：這顆發現的模型要不要加進清單。
 * 只有免費證據＋文字模態＋有用途才加；其餘略過並給原因（不存條目）。
 */
export function intakeVerdict(provider: string, model: string, freeFlag?: boolean): IntakeVerdict {
  const purposes = purposesForModel(provider, model);
  if (isIncompatibleModelName(model)) {
    return { add: false, reason: 'incompatible', detail: '端點不相容（sys/systemone 型）', purposes, specialist: null };
  }
  if (modalityForModel(model) !== 'text' || !purposes.length) {
    return { add: false, reason: 'non-text', detail: '非文字模型（embedding/生圖/語音等）', purposes, specialist: null };
  }
  const verdict = classifyDiscoveredModel(provider, model, freeFlag);
  if (verdict.verdict === 'paid') {
    return { add: false, reason: 'paid', detail: verdict.reason, purposes, specialist: specialistKindOf(purposes) };
  }
  if (verdict.verdict === 'unknown') {
    return { add: false, reason: 'unknown-free', detail: verdict.reason, purposes, specialist: specialistKindOf(purposes) };
  }
  return { add: true, reason: 'free', detail: verdict.reason, purposes, specialist: specialistKindOf(purposes) };
}

export const MAX_SPECIALIST_PER_PROVIDER = 2;

/** 既有條目是否為自動加入的不合格垃圾（遷移清理用）；手動/釘選不算 */
export function isAutoJunkEntry(k: KeyEntry, protectedIds: Set<string> = new Set()): boolean {
  if (!k.autoManaged || k.manualModel || protectedIds.has(k.id)) return false;
  if (!k.model?.trim()) return false;
  // 非文字/不相容的自動條目（截圖的 nv-embedqa 就是這樣進來的）
  if (isIncompatibleModelName(k.model) || modalityForModel(k.model) !== 'text') return true;
  if (!purposesForModel(k.provider, k.model, k.vision).length) return true;
  // 自動加入的付費隔離條目：新規則根本不該加進來，直接移除
  // （手動條目的付費隔離保留＋警告，不在此列）
  if (k.paidIsolated) return true;
  // 無免費證據的自動條目（未知供應商價格不明）一樣移除
  if (classifyDiscoveredModel(k.provider, k.model).verdict !== 'free') return true;
  return false;
}

export interface PruneJunkResult {
  keys: KeyEntry[];
  removed: Array<{ id: string; label: string; reason: string }>;
  /** 超過專家上限被移除的自動專家（每家每類留最新 2 顆） */
  specialistTrimmed: string[];
}

/**
 * 既有垃圾遷移（冪等）：移除自動加入的不合格條目＋超額專家；
 * 手動/釘選保留（付費者維持隔離＋警告，由呼叫端/既有邏輯處理）。
 */
export function pruneIneligibleEntries(
  keys: KeyEntry[],
  protectedIds: Set<string> = new Set(),
): PruneJunkResult {
  const removed: PruneJunkResult['removed'] = [];
  let next = keys.filter((k) => {
    if (!isAutoJunkEntry(k, protectedIds)) return true;
    removed.push({
      id: k.id,
      label: k.label || k.model,
      reason: k.paidIsolated ? '自動加入的非免費模型' : '非文字/不相容/無免費證據',
    });
    return false;
  });
  // 專家池上限：每家（group）每類留最新 2 顆自動專家，其餘移除
  const specialistTrimmed: string[] = [];
  const groups = new Map<string, KeyEntry[]>();
  for (const k of next) {
    if (!k.autoManaged || k.manualModel || protectedIds.has(k.id)) continue;
    const kind = specialistKindOf(purposesForModel(k.provider, k.model, k.vision));
    if (!kind) continue;
    const gk = entryGroupKey(k) + '|' + kind;
    const list = groups.get(gk) || [];
    list.push(k);
    groups.set(gk, list);
  }
  const trimIds = new Set<string>();
  for (const list of groups.values()) {
    if (list.length <= MAX_SPECIALIST_PER_PROVIDER) continue;
    const sorted = [...list].sort(
      (a, b) => compareVersions(b.model, a.model) || (b.discoveredAt ?? 0) - (a.discoveredAt ?? 0),
    );
    for (const k of sorted.slice(MAX_SPECIALIST_PER_PROVIDER)) {
      trimIds.add(k.id);
      specialistTrimmed.push(k.provider + ':' + k.model);
      removed.push({ id: k.id, label: k.label || k.model, reason: '專家池超額（每家每類留最新 2 顆）' });
    }
  }
  if (trimIds.size) next = next.filter((k) => !trimIds.has(k.id));
  return { keys: next, removed, specialistTrimmed };
}

export type EligibleTier = 'active' | 'routable';

export interface EligibleOptions {
  /** active＝已驗證免費＋菁英主力（選單/大腦/探測用）；
   *  routable＝可自動路由含備援 fallback（路由/圓桌用） */
  tier?: EligibleTier;
  now?: number;
  /** 驗證對象用：金鑰錯誤（auth）修好後要能重驗，允許 blocked 中的 auth */
  includeAuthBlocked?: boolean;
}

/**
 * 單一資格選擇器：某用途的合資格模型集合。
 * 所有清單（自動挑模型/大腦/寫程式選單/聊天選單/圓桌/健康探測/
 * 驗證對象/計數/CEO 路由）都從這裡拿，不再各自過濾。
 */
export function eligibleKeysForPurpose(
  keys: KeyEntry[],
  purpose: ModelPurposeTag,
  byKey: Record<string, VerifyRecord> = {},
  opts: EligibleOptions = {},
): KeyEntry[] {
  const tier = opts.tier ?? 'active';
  const now = opts.now ?? Date.now();
  return keys.filter((k) => {
    if (!isRoutableKey(k)) return false;
    const tags = purposesForModel(k.provider, k.model, k.vision);
    if (!tags.length) return false;
    // vision 用途：看圖專家與能看圖的一般模型都算
    const purposeOk = purpose === 'vision'
      ? tags.includes('vision') || tags.includes('chat')
      : tags.includes(purpose);
    if (!purposeOk) return false;
    if (tier === 'routable') {
      // 路由層：付費/不相容/金鑰錯誤硬擋（verify blocked），備援可 fallback
      const gate = verifyGateOf(byKey[verifyKeyOf(k.provider, k.model)], now);
      if (gate !== 'blocked') return true;
      return !!opts.includeAuthBlocked && byKey[verifyKeyOf(k.provider, k.model)]?.status === 'auth';
    }
    // active 層：已驗證免費＋菁英主力，選單只顯示真的能用的
    if (k.roster !== 'active') return false;
    return verifyGateOf(byKey[verifyKeyOf(k.provider, k.model)], now) === 'active';
  });
}

/** 一般用途合資格集合（chat/general）：大腦/自動挑模型/健康探測共用 */
export function eligibleGeneralKeys(
  keys: KeyEntry[],
  byKey: Record<string, VerifyRecord> = {},
  opts: EligibleOptions = {},
): KeyEntry[] {
  const chat = eligibleKeysForPurpose(keys, 'chat', byKey, opts);
  const seen = new Set(chat.map((k) => k.id));
  const general = eligibleKeysForPurpose(keys, 'general', byKey, opts).filter((k) => !seen.has(k.id));
  return [...chat, ...general];
}

/**
 * 顯示名稱去重：label 已含模型名（自動條目 label＝「Cohere · 模型名」）
 * 就只顯示 label，不再重複接一次 model（截圖的雙倍名稱）。
 */
export function modelDisplayLabel(k: { label?: string; model?: string; provider?: string }): string {
  const label = (k.label || '').trim();
  const model = (k.model || '').trim();
  if (!label) return model || k.provider || '';
  if (!model) return label;
  const tail = model.split('/').pop() || model;
  if (label === model || label.endsWith(model) || label.endsWith(tail)) return label;
  return label + ' · ' + model;
}

/** 全部文字用途合資格集合（路由候選池）：任一用途合資格即可進池，
 *  用途不符由 router 排備援；付費/非文字/不相容永不進池。 */
export function eligibleTextKeys(
  keys: KeyEntry[],
  byKey: Record<string, VerifyRecord> = {},
  opts: EligibleOptions = {},
): KeyEntry[] {
  const purposes: ModelPurposeTag[] = ['chat', 'general', 'planning', 'light', 'vision', 'coding', 'roundtable'];
  const seen = new Set<string>();
  const out: KeyEntry[] = [];
  for (const purpose of purposes) {
    for (const k of eligibleKeysForPurpose(keys, purpose, byKey, { ...opts, tier: opts.tier ?? 'routable' })) {
      if (!seen.has(k.id)) { seen.add(k.id); out.push(k); }
    }
  }
  // 保持原順序
  const order = new Map(keys.map((k, i) => [k.id, i]));
  return out.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
}

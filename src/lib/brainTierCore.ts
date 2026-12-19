// 大腦分層（v0.50.95）：把可用模型分成「大腦 brain」與「工人 worker」。
// 大腦負責 CEO 主迴圈／規劃／圓桌主席（要長推理、工具呼叫、格式穩定）；
// 工人負責輕量／子任務（分類、摘要、批評、翻譯等）。
// 分類依據：能力先驗（capabilityPriorForModel）＋健康探測分
// （JSON／格式／工具呼叫，failureLearningCore）＋任務成功歷史（modelMemory）。
// 真專家（寫程式／看圖／翻譯／OCR／light-only）永遠不當大腦，除非使用者
// 手動釘選（pin）或手動指定（lock，呼叫端處理）。大小詞（mini/lite/
// flash-lite/xs…）只影響先驗、不硬擋（v0.50.111）：gemini-flash-lite
// 先驗 68、sim 過可當大腦；只有 ≤14b／nano／tiny 硬擋。
// 付費隔離與非文字模型釘選也不能當大腦（付費不試用規則不變）。
// 純函式、不讀全域狀態，方便單元測試；證據由呼叫端提供。
import { capabilityPriorForModel, modelNameTokens, purposesForModel } from './modelRouter.ts';
import { compareVersions, seriesKey } from './modelSeriesCore.ts';
import { healthCapabilityDelta, healthRecordFor } from './failureLearningCore.ts';
import {
  effectiveSimStatus,
  isIncompatibleModelName,
  isVisionSpecialistName,
  verifyGateOf,
  verifyRecordFor,
  type VerifyStatus,
} from './modelVerifyCore.ts';

export type BrainTier = 'brain' | 'worker';

export type BrainTierReasonCode =
  | 'pinned' // 使用者手動釘選
  | 'specialist' // 專家／小模型，硬規則不當大腦
  | 'paid' // 付費隔離
  | 'nontext' // 非文字模型
  | 'health' // 健康探測（工具呼叫／格式）太差或被降權
  | 'history' // 任務成功率太低
  | 'capability' // 分數達門檻
  | 'below' // 分數未達門檻
  | 'unverified' // 尚未實測驗證免費可用（v0.50.98）
  | 'reserve' // 備援庫（非菁英主力，v0.50.100 單一真相）
  | 'older-series' // 同系列/同家族已有更新世代
  | 'duplicate' // 同一基礎模型跨供應商已保留最佳 2 家
  | 'sim'; // CEO 模擬測試未通過（v0.50.109，基本能聊但 CEO 任務用不了）

export interface BrainTierInput {
  id: string;
  provider?: string;
  model?: string;
  label?: string;
  paidIsolated?: boolean;
  /** 使用者手動釘選為大腦（settings.brainPinnedIds） */
  manualPinned?: boolean;
  /** 健康探測分 0-100（null/undefined＝還沒探測，不獎不罰） */
  healthScore?: number | null;
  /** 健康探測連續失敗被降權隔離 */
  healthDemoted?: boolean;
  /** 任務成功歷史（modelMemory success/failureCount） */
  successCount?: number;
  failureCount?: number;
  /** 免費實測驗證狀態（v0.50.98）：未驗證/逾時/不相容不當大腦 */
  verifyStatus?: VerifyStatus;
  verifyGate?: 'active' | 'reserve' | 'blocked';
  /** 菁英名單狀態（v0.50.100）：reserve 不當大腦；undefined=尚未計算，視同主力避免死鎖 */
  roster?: 'active' | 'reserve';
  /** CEO 模擬測試（v0.50.109/111）：自動大腦必須 pass，undefined/none/untested 都不算 */
  simStatus?: 'pass' | 'fail' | 'skipped' | 'none' | 'untested';
  simDetail?: string;
}

export interface BrainTierVerdict {
  id: string;
  tier: BrainTier;
  /** 綜合分：能力先驗＋健康調整＋歷史調整（專家/付費仍算分供 UI 顯示） */
  score: number;
  capabilityPrior: number;
  healthDelta: number;
  historyDelta: number;
  specialist: string | null;
  reason: BrainTierReasonCode;
  /** 給執行紀錄看的一句話（中文） */
  detail: string;
}

/** 自動大腦雙門檻（v0.50.111）：調整後先驗（先驗＋參數規模）≥65 且
 * 綜合分（先驗＋健康＋歷史）≥70，另需 sim pass＋驗證閘門 active＋
 * 一般用途＋非真專家。Agnes 58、laguna-xs 55 先驗不過，健康/歷史
 * 補再多也不自動當大腦；gemini-flash-lite 68 靠健康/歷史補到 70 可當。 */
export const BRAIN_PRIOR_THRESHOLD = 65;
export const BRAIN_SCORE_THRESHOLD = 70;
/** 健康探測低於此分（工具呼叫或格式明顯不行）直接工人，不看先驗 */
export const BRAIN_HEALTH_FLOOR = 45;
/** 成功歷史樣本夠多且成功率低於此值直接工人 */
export const BRAIN_HISTORY_MIN_SAMPLES = 12;
export const BRAIN_HISTORY_MIN_RATE = 0.4;

const TRANSLATE_MODEL = /(translat|nllb|seamless|madlad|opus-mt|m2m100|tower|aya[-_])/i;
const OCR_MODEL = /(ocr|paddle|trocr|donut|layoutlm|document-qa|doc-qa)/i;
/** 參數量明顯偏小（≤14b）：長推理與工具呼叫通常撐不住主迴圈，硬擋 */
const SMALL_PARAMS = /(?:^|[-_/])(\d+(?:\.\d+)?)b(?:[-_/.:]|$)/i;

function bareModel(model?: string): string {
  const raw = (model || '').toLowerCase().trim();
  return raw.includes('/') ? raw.split('/').pop() || raw : raw;
}

/** 真專家判定（v0.50.111）：回傳專家種類（中文）或 null，專家永遠工人
 * （釘選除外）。只認用途專家（coding/vision/翻譯/OCR/light-only）與
 * 硬小模型（≤14b、nano、tiny token）；mini/lite/flash-lite/small/xs
 * 等大小詞不硬擋，只透過先驗（52/55/68）與雙門檻把關。 */
export function specialistKindOf(provider?: string, model?: string): string | null {
  const m = bareModel(model);
  const tags = purposesForModel(provider, model);
  if (isIncompatibleModelName(m)) return '端點不相容';
  if (isVisionSpecialistName(m)) return '看圖專家';
  if (tags.length === 0) return '非文字';
  if (tags.length === 1 && tags[0] === 'coding') return '寫程式專用';
  if (TRANSLATE_MODEL.test(m) || /(^|[-_/])aya($|[-_/])/.test(m)) return '翻譯/多語專家';
  if (OCR_MODEL.test(m)) return 'OCR/文件專家';
  if (tags.length === 1 && tags[0] === 'light') return '輕量專家';
  const tokens = modelNameTokens(m);
  if (tokens.includes('nano') || tokens.includes('tiny')) return '小模型';
  const pm = SMALL_PARAMS.exec(m);
  if (pm && Number(pm[1]) <= 14) return '小參數模型';
  return null;
}

/** 成功歷史調整：樣本越多越可信，成功率高加分、低扣分（-10..+6） */
export function historyDeltaOf(successCount = 0, failureCount = 0): number {
  const samples = Math.max(0, successCount) + Math.max(0, failureCount);
  if (samples === 0) return 0;
  const rate = Math.max(0, successCount) / samples;
  const weight = Math.min(1, samples / 10);
  return Math.round(Math.max(-10, Math.min(6, (rate - 0.7) * 20)) * weight);
}

export function paramsBOf(model?: string): number | null {
  const m = /(?:^|[-_/])(\d+(?:\.\d+)?)b(?:[-_/]|$)/i.exec(bareModel(model));
  return m ? Number(m[1]) : null;
}
/** 參數規模調整（v0.50.100）：先驗不看大小曾讓 gpt-oss-20b 靠健康分排到
 * 120b 前面。>=100b +6、60-99b +3、15-35b -8；小模型分數再封頂，
 * 除非健康探測與成功歷史都 exceptional 才放寬。 */
export function sizeDeltaOf(model?: string): number {
  const b = paramsBOf(model);
  if (b === null) return 0;
  if (b >= 100) return 6;
  if (b >= 60) return 3;
  if (b <= 35) return -8;
  return 0;
}

export function classifyBrainTier(input: BrainTierInput): BrainTierVerdict {
  const prior = capabilityPriorForModel(input.provider, input.model) + sizeDeltaOf(input.model);
  const healthDelta = healthCapabilityDelta(input.healthScore);
  const historyDelta = historyDeltaOf(input.successCount, input.failureCount);
  let score = prior + healthDelta + historyDelta;
  const paramsB = paramsBOf(input.model);
  if (paramsB !== null && paramsB > 14 && paramsB <= 35) {
    const samples0 = Math.max(0, input.successCount ?? 0) + Math.max(0, input.failureCount ?? 0);
    const rate0 = samples0 > 0 ? Math.max(0, input.successCount ?? 0) / samples0 : 0;
    const exceptional = (input.healthScore ?? 0) >= 85 && samples0 >= 12 && rate0 >= 0.8;
    score = Math.min(score, exceptional ? 66 : 60);
  }
  const specialist = specialistKindOf(input.provider, input.model);
  const base = { id: input.id, score, capabilityPrior: prior, healthDelta, historyDelta, specialist };
  const samples = Math.max(0, input.successCount ?? 0) + Math.max(0, input.failureCount ?? 0);
  const rate = samples > 0 ? Math.max(0, input.successCount ?? 0) / samples : null;

  // 付費隔離／非文字：釘選也不能當大腦（不試用、不進文字路由的規則不變）
  if (input.paidIsolated) {
    return { ...base, tier: 'worker', reason: 'paid', detail: '付費隔離，不當大腦（釘選也不試用）' };
  }
  if (specialist === '非文字' || specialist === '端點不相容') {
    return { ...base, tier: 'worker', reason: 'nontext', detail: specialist + '模型，不當大腦' };
  }
  if (input.manualPinned) {
    return {
      ...base,
      tier: 'brain',
      reason: 'pinned',
      detail: specialist
        ? `你手動釘選為大腦（本來是${specialist}，照你的指定）`
        : '你手動釘選為大腦',
    };
  }
  if (specialist) {
    return { ...base, tier: 'worker', reason: 'specialist', detail: `${specialist}，只做工人子任務` };
  }
  // 單一真相（v0.50.100）：備援庫/非一般用途不當大腦（釘選已放行）
  if (input.roster === 'reserve') {
    return { ...base, score, tier: 'worker', reason: 'reserve', detail: '備援庫（非菁英主力），先當工人；升上主力會自動重算' };
  }
  if (!purposesForModel(input.provider, input.model).includes('general')) {
    return { ...base, score, tier: 'worker', reason: 'specialist', detail: '非一般用途，只做工人子任務' };
  }
  // 實測驗證（v0.50.98/111）：自動大腦必須驗證閘門 active，
  // 沒給證據（undefined）也不算通過（釘選已在上面放行）
  if (input.verifyGate !== 'active') {
    return {
      ...base, tier: 'worker', reason: 'unverified',
      detail: input.verifyStatus === 'timeout'
        ? '實測逾時/太慢，先當工人（重驗通過會自動升級）'
        : '尚未實測驗證免費可用，先當工人（設定頁「立即驗證全部模型」）',
    };
  }
  // CEO 模擬（v0.50.109/111）：自動大腦必須 sim pass，沒測/untested
  // （429/逾時/413 沒測成，含舊 fail 紀錄遷移）都不算通過、也不算失敗
  const sim = effectiveSimStatus({
    simStatus: input.simStatus === 'none' ? undefined : input.simStatus,
    simDetail: input.simDetail,
  });
  if (sim !== 'pass') {
    return {
      ...base, tier: 'worker', reason: 'sim',
      detail: sim === 'fail'
        ? 'CEO 模擬測試未通過（' + (input.simDetail || '長提示/工具格式失敗') + '），先當工人'
        : sim === 'untested'
          ? 'CEO 模擬未測成（' + (input.simDetail || '429/逾時/413') + '），之後會重測，先當工人'
          : '尚未通過 CEO 模擬測試（設定頁「立即驗證全部模型」會測），先當工人',
    };
  }
  if (input.healthDemoted || (typeof input.healthScore === 'number' && input.healthScore < BRAIN_HEALTH_FLOOR)) {
    return {
      ...base,
      tier: 'worker',
      reason: 'health',
      detail: `健康探測${input.healthDemoted ? '被降權' : `只有 ${input.healthScore} 分`}（工具呼叫/格式不穩），先當工人`,
    };
  }
  if (samples >= BRAIN_HISTORY_MIN_SAMPLES && rate !== null && rate < BRAIN_HISTORY_MIN_RATE) {
    return {
      ...base,
      tier: 'worker',
      reason: 'history',
      detail: `任務成功率 ${Math.round(rate * 100)}%（${samples} 次），先當工人`,
    };
  }
  // 雙門檻（v0.50.111）：調整後先驗 ≥65 且綜合分 ≥70，缺一不可——
  // Agnes 58/laguna-xs 55 靠健康歷史衝到綜合 70 也不自動當大腦
  if (prior >= BRAIN_PRIOR_THRESHOLD && score >= BRAIN_SCORE_THRESHOLD) {
    return {
      ...base,
      tier: 'brain',
      reason: 'capability',
      detail: `綜合分 ${score}（先驗 ${prior}${healthDelta ? `、健康 ${healthDelta > 0 ? '+' : ''}${healthDelta}` : ''}${historyDelta ? `、歷史 ${historyDelta > 0 ? '+' : ''}${historyDelta}` : ''}），可當大腦`,
    };
  }
  return {
    ...base,
    tier: 'worker',
    reason: 'below',
    detail: prior < BRAIN_PRIOR_THRESHOLD
      ? `調整後先驗 ${prior} 未達大腦先驗門檻 ${BRAIN_PRIOR_THRESHOLD}（綜合分 ${score}），先當工人（或手動釘選）`
      : `綜合分 ${score} 未達大腦門檻 ${BRAIN_SCORE_THRESHOLD}（先驗 ${prior}），先當工人（健康探測/成功紀錄好會自動升級，或手動釘選）`,
  };
}

export interface BrainTierEvidence {
  healthScore?: number | null;
  healthDemoted?: boolean;
  successCount?: number;
  failureCount?: number;
  verifyStatus?: VerifyStatus;
  verifyGate?: 'active' | 'reserve' | 'blocked';
  simStatus?: 'pass' | 'fail' | 'skipped' | 'none' | 'untested';
  simDetail?: string;
  /** 菁英名單狀態（v0.50.100）：reserve 不當大腦；undefined=尚未計算，視同主力避免死鎖 */
  roster?: 'active' | 'reserve';
}

/** 批次分類：keys 只要有 id/provider/model/paidIsolated，證據與釘選由呼叫端給 */
export function classifyBrainTiers<K extends { id: string; provider?: string; model?: string; paidIsolated?: boolean; roster?: 'active' | 'reserve' }>(
  keys: K[],
  opts: {
    pinnedIds?: Iterable<string>;
    evidenceOf?: (k: K) => BrainTierEvidence | undefined;
  } = {},
): Map<string, BrainTierVerdict> {
  const pinned = new Set(opts.pinnedIds ?? []);
  const out = new Map<string, BrainTierVerdict>();
  for (const k of keys) {
    const ev = opts.evidenceOf?.(k) ?? {};
    out.set(
      k.id,
      classifyBrainTier({
        id: k.id,
        provider: k.provider,
        model: k.model,
        paidIsolated: k.paidIsolated,
        manualPinned: pinned.has(k.id),
        roster: k.roster,
        ...ev,
      }),
    );
  }
  // 批次後處理（v0.50.100，與驗證/菁英名單同一真相，啟動/同步/驗證後
  // 都經 classifyWithMemories 重算）：同系列舊版、同家族舊世代、
  // 同基礎模型跨供應商超額者降工人。釘選不降。
  const demote = (k: K, reason: BrainTierReasonCode, detail: string) => {
    const v = out.get(k.id)!;
    out.set(k.id, { ...v, tier: 'worker', reason, detail });
  };
  const brains = keys.filter((k) => out.get(k.id)?.tier === 'brain' && !pinned.has(k.id));
  // 同系列：有更新版在場，舊版不當大腦
  for (const k of brains) {
    const newer = keys.some((o) => o.id !== k.id && !o.paidIsolated &&
      seriesKey(o.provider, o.model) === seriesKey(k.provider, k.model) &&
      compareVersions(o.model, k.model) > 0);
    if (newer) demote(k, 'older-series', '同系列已有更新版，舊版只當備援工人');
  }
  // 同家族舊世代：command-r 被 command-a 取代（系列鍵不同，另行判定）
  const hasCommandA = keys.some((o) => !o.paidIsolated && /^command-a([-_]|$)/.test(bareModel(o.model)));
  if (hasCommandA) {
    for (const k of brains) {
      if (out.get(k.id)?.tier === 'brain' && /^command-r([-_]|$)/.test(bareModel(k.model))) {
        demote(k, 'older-series', 'command-r 已被 command-a 取代，只當備援工人');
      }
    }
  }
  // 同基礎模型跨供應商：大腦候選只留分數最佳 2 家
  const byBase = new Map<string, K[]>();
  for (const k of keys) {
    if (out.get(k.id)?.tier !== 'brain' || pinned.has(k.id)) continue;
    const base = bareModel(k.model).replace(/[-_](instruct|chat|versatile|fp8|int4|awq|gguf|free)$/, '');
    if (!base) continue;
    byBase.set(base, [...(byBase.get(base) ?? []), k]);
  }
  for (const list of byBase.values()) {
    if (list.length <= 2) continue;
    const sorted = [...list].sort((a, b) => (out.get(b.id)?.score ?? 0) - (out.get(a.id)?.score ?? 0));
    for (const k of sorted.slice(2)) demote(k, 'duplicate', '同一模型已有更好的供應商當大腦，這家先當工人');
  }
  return out;
}

export function isBrainVerdict(v: BrainTierVerdict | undefined): boolean {
  return v?.tier === 'brain';
}

/** 只留大腦（順序不變）：主迴圈/規劃/主席的候選清單用 */
export function filterBrains<K extends { id: string }>(
  keys: K[],
  verdicts: Map<string, BrainTierVerdict>,
): K[] {
  return keys.filter((k) => isBrainVerdict(verdicts.get(k.id)));
}

/**
 * 大腦黏性（v0.50.95）：offset 輪替只能在同一份清單內轉。
 * 主迴圈清單已先過濾成大腦，輪替不會轉到工人身上；
 * offset 超界/負數一律正規化，空清單回空。
 */
export function rotateWithinTier<K>(list: K[], offset: number): K[] {
  if (list.length <= 1) return list.slice();
  const n = ((Math.trunc(offset) % list.length) + list.length) % list.length;
  if (n === 0) return list.slice();
  return [...list.slice(n), ...list.slice(0, n)];
}

/** 換下一顆（同清單內前進一格，黏性：不跳出清單）；找不到現任從頭開始 */
export function nextIndexWithinTier<K extends { id: string }>(
  list: K[],
  currentId: string,
  fallbackIndex = 0,
): number {
  if (list.length === 0) return -1;
  if (list.length === 1) return 0;
  let start = currentId ? list.findIndex((k) => k.id === currentId) : -1;
  if (start < 0) start = Math.min(Math.max(0, Math.trunc(fallbackIndex)), list.length - 1);
  for (let step = 1; step <= list.length; step++) {
    const i = (start + step) % list.length;
    if (!currentId || list[i].id !== currentId) return i;
  }
  return (start + 1) % list.length;
}

/**
 * 執行期便利版：健康探測直接讀本機紀錄（healthRecordFor），
 * 成功歷史吃 modelMemory 清單（key=provider::model）。UI/圓桌/CEO 共用，
 * 分類口徑一致。純分類邏輯仍在 classifyBrainTier。
 */
export function classifyWithMemories<K extends { id: string; provider?: string; model?: string; paidIsolated?: boolean; roster?: 'active' | 'reserve' }>(
  keys: K[],
  pinnedIds: Iterable<string>,
  memories: Array<{ key: string; successCount?: number; failureCount?: number }> = [],
): Map<string, BrainTierVerdict> {
  const memByKey = new Map(memories.map((m) => [m.key, m]));
  return classifyBrainTiers(keys, {
    pinnedIds,
    evidenceOf: (k) => {
      const health = healthRecordFor(k.provider, k.model);
      const memKey = `${String(k.provider || 'custom').toLowerCase().trim() || 'custom'}::${String(k.model || k.id || '').toLowerCase().trim() || 'unknown'}`;
      const mem = memByKey.get(memKey);
      const verify = verifyRecordFor(k.provider, k.model);
      return {
        verifyStatus: verify?.status ?? 'unverified',
        verifyGate: verifyGateOf(verify),
        simStatus: effectiveSimStatus(verify) ?? 'none',
        simDetail: verify?.simDetail,
        healthScore: health?.score ?? null,
        healthDemoted: !!health?.demoted,
        successCount: mem?.successCount ?? 0,
        failureCount: mem?.failureCount ?? 0,
      };
    },
  });
}

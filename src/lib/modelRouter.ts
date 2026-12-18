// 統一模型路由核心（強化階段 2）：Chat 先接，CEO／圓桌之後共用同一份評分。
// 純函式、不讀全域狀態，方便單元測試；統計與冷卻由呼叫端（perf.ts）提供。

export type RouteTaskKind = 'chat' | 'coding' | 'vision' | 'roundtable';

export interface RouteCandidate {
  /** 穩定識別，建議 provider+model，避免同 label 不同供應商互相污染 */
  id: string;
  provider?: string;
  model?: string;
  label?: string;
  /** 能力標籤：vision 看圖、coding 寫程式（0-100 適合度，缺省視為未知） */
  vision?: boolean;
  codingScore?: number;
  /** 使用者手動優先順序（越小越優先）；速度優先時只作同分 tie-break */
  priority?: number;
  stats?: {
    /** 已量測樣本數；0 或缺省代表未量測 */
    samples?: number;
    avgLatencyMs?: number | null;
    /** 0-1；缺省視為未知，不獎不罰 */
    successRate?: number | null;
    /** 冷卻到期時間（epoch ms）；未到期者排到最後 */
    cooldownUntil?: number | null;
  };
}

export interface RouteTask {
  kind: RouteTaskKind;
  needsVision?: boolean;
}

export interface RankOptions {
  /** 速度優先：照實測延遲排；關閉時照 priority 排（舊行為） */
  speedFirst?: boolean;
  now?: number;
  /** 未量測模型的先驗延遲（ms）；缺省用已量測者的中位數，再缺省 4000 */
  priorLatencyMs?: number;
}

export interface RankedCandidate {
  candidate: RouteCandidate;
  /** 越小越優先（等效延遲，含成功率懲罰與探索折扣） */
  score: number;
  eligible: boolean;
  reasons: string[];
}

const DEFAULT_PRIOR_MS = 4000;
/** 未量測者給先驗再打折，確保新模型有機會被選中量測，不會永遠排最後 */
const EXPLORE_DISCOUNT = 0.85;
/** 樣本很少時也給小幅探索折扣，量測越充分折扣越少 */
const LOW_SAMPLE_DISCOUNT = 0.95;

function median(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function rankCandidates(
  candidates: RouteCandidate[],
  task: RouteTask,
  opts: RankOptions = {},
): RankedCandidate[] {
  const now = opts.now ?? Date.now();
  const measured = candidates
    .map((c) => c.stats?.avgLatencyMs)
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0);
  const prior = opts.priorLatencyMs ?? median(measured) ?? DEFAULT_PRIOR_MS;

  const ranked = candidates.map((candidate, index) => {
    const reasons: string[] = [];
    const stats = candidate.stats ?? {};
    const samples = stats.samples ?? 0;
    const avg = stats.avgLatencyMs;
    const unmeasured = !(typeof avg === 'number' && Number.isFinite(avg) && avg > 0);

    let eligible = true;
    if (task.needsVision && !candidate.vision) {
      eligible = false;
      reasons.push('不支援看圖');
    }
    const cooldownUntil = stats.cooldownUntil ?? 0;
    const inCooldown = cooldownUntil > now;
    if (inCooldown) {
      eligible = false;
      reasons.push(`冷卻中（剩 ${Math.ceil((cooldownUntil - now) / 1000)} 秒）`);
    }

    let score: number;
    if (opts.speedFirst === false) {
      // 舊行為：照使用者優先順序，延遲不參與
      score = (candidate.priority ?? index) * 1000;
      reasons.push('照手動優先順序');
    } else if (unmeasured) {
      score = prior * EXPLORE_DISCOUNT;
      reasons.push(`未量測，先驗 ${Math.round(prior)}ms 探索`);
    } else {
      score = avg as number;
      reasons.push(`實測平均 ${Math.round(avg as number)}ms（${samples} 次）`);
      if (samples > 0 && samples < 3) {
        score *= LOW_SAMPLE_DISCOUNT;
        reasons.push('樣本少，探索折扣');
      }
    }

    const sr = stats.successRate;
    if (typeof sr === 'number' && Number.isFinite(sr)) {
      const clamped = Math.min(1, Math.max(0, sr));
      if (clamped < 1) {
        score *= 1 + (1 - clamped) * 2;
        reasons.push(`成功率 ${Math.round(clamped * 100)}%，懲罰後 ${Math.round(score)}`);
      }
    }

    if (task.kind === 'coding' && typeof candidate.codingScore === 'number') {
      // 寫程式任務：能力越強等效延遲越低（最多折扣 50%）
      const factor = 1 - Math.min(100, Math.max(0, candidate.codingScore)) / 200;
      score *= factor;
      reasons.push(`寫程式適合度 ${candidate.codingScore}`);
    }

    return { candidate, score, eligible, reasons, index, inCooldown, cooldownUntil };
  });

  ranked.sort((a, b) => {
    if (a.eligible !== b.eligible) return a.eligible ? -1 : 1;
    if (!a.eligible && a.inCooldown && b.inCooldown) {
      // 全部冷卻時，先解凍的排前面，呼叫端可決定要不要等
      if (a.cooldownUntil !== b.cooldownUntil) return a.cooldownUntil - b.cooldownUntil;
    }
    if (a.score !== b.score) return a.score - b.score;
    const pa = a.candidate.priority ?? a.index;
    const pb = b.candidate.priority ?? b.index;
    if (pa !== pb) return pa - pb;
    return a.index - b.index;
  });

  return ranked.map(({ candidate, score, eligible, reasons }) => ({
    candidate,
    score,
    eligible,
    reasons,
  }));
}

/** 取第一位可用候選；全部不可用回 null */
export function pickCandidate(
  candidates: RouteCandidate[],
  task: RouteTask,
  opts: RankOptions = {},
): RankedCandidate | null {
  return rankCandidates(candidates, task, opts).find((r) => r.eligible) ?? null;
}

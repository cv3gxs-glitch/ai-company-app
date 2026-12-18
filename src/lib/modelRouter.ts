// 統一模型路由核心（強化階段 2）：Chat 先接，CEO／圓桌之後共用同一份評分。
// 純函式、不讀全域狀態，方便單元測試；統計與冷卻由呼叫端（perf.ts）提供。

export type RouteTaskKind = 'chat' | 'coding' | 'vision' | 'roundtable' | 'planning' | 'light' | 'general';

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
  /** 使用者指定偏好（CEO 寫程式模型）：能力排序時排最前（coding 先看 compileRank） */
  pinned?: boolean;
  /** 能力分數（越高越好）：coding/planning 用 codingScore+記憶微調，general 用記憶微調 */
  capabilityScore?: number;
  /** 實際編譯成功率排名（越高越好）；只有 CEO coding 任務提供 */
  compileRank?: number;
  /** 無實測延遲時的靜態估計（CEO light 任務用，取代探索先驗） */
  fallbackLatencyMs?: number;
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
  /** 排序模式：latency 速度（預設）、capability 能力、priority 手動順序 */
  ordering?: 'latency' | 'capability' | 'priority';
  /** 精確延遲模式（CEO light）：實測需 >=2 樣本，否則用 fallbackLatencyMs，不加探索折扣/成功率懲罰 */
  exactLatency?: boolean;
}

export interface RankedCandidate {
  candidate: RouteCandidate;
  /** 越小越優先（等效延遲，含成功率懲罰與探索折扣） */
  score: number;
  eligible: boolean;
  reasons: string[];
  inCooldown: boolean;
  visionMismatch: boolean;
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
    const ordering = opts.ordering ?? (opts.speedFirst === false ? 'priority' : 'latency');
    if (ordering === 'capability') {
      score = -(candidate.capabilityScore ?? 0);
      reasons.push(`能力分數 ${candidate.capabilityScore ?? 0}`);
    } else if (opts.exactLatency) {
      score = samples >= 2 && !unmeasured ? (avg as number) : (candidate.fallbackLatencyMs ?? prior);
      reasons.push(samples >= 2 && !unmeasured ? `實測平均 ${Math.round(avg as number)}ms` : '靜態速度估計');
    } else if (ordering === 'priority') {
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
    if (!opts.exactLatency && ordering === 'latency' && typeof sr === 'number' && Number.isFinite(sr)) {
      const clamped = Math.min(1, Math.max(0, sr));
      if (clamped < 1) {
        score *= 1 + (1 - clamped) * 2;
        reasons.push(`成功率 ${Math.round(clamped * 100)}%，懲罰後 ${Math.round(score)}`);
      }
    }

    if (ordering === 'latency' && task.kind === 'coding' && typeof candidate.codingScore === 'number') {
      // 寫程式任務：能力越強等效延遲越低（最多折扣 50%）
      const factor = 1 - Math.min(100, Math.max(0, candidate.codingScore)) / 200;
      score *= factor;
      reasons.push(`寫程式適合度 ${candidate.codingScore}`);
    }

    return { candidate, score, eligible, reasons, index, inCooldown, cooldownUntil, visionMismatch: !!(task.needsVision && !candidate.vision), ordering };
  });

  ranked.sort((a, b) => {
    if (a.eligible !== b.eligible) return a.eligible ? -1 : 1;
    if (!a.eligible && a.inCooldown && b.inCooldown) {
      // 全部冷卻時，先解凍的排前面，呼叫端可決定要不要等
      if (a.cooldownUntil !== b.cooldownUntil) return a.cooldownUntil - b.cooldownUntil;
    }
    if (a.ordering === 'capability') {
      const ca = a.candidate.compileRank;
      const cb = b.candidate.compileRank;
      if (typeof ca === 'number' && typeof cb === 'number' && Math.abs(cb - ca) > 0.0001) return cb - ca;
      const pinA = a.candidate.pinned ? 0 : 1;
      const pinB = b.candidate.pinned ? 0 : 1;
      if (pinA !== pinB) return pinA - pinB;
    }
    if (a.score !== b.score) return a.score - b.score;
    if (a.ordering === 'priority') {
      const capA = a.candidate.capabilityScore ?? 0;
      const capB = b.candidate.capabilityScore ?? 0;
      if (capB !== capA) return capB - capA;
    }
    const pa = a.candidate.priority ?? a.index;
    const pb = b.candidate.priority ?? b.index;
    if (pa !== pb) return pa - pb;
    return a.index - b.index;
  });

  return ranked.map(({ candidate, score, eligible, reasons, inCooldown, visionMismatch }) => ({
    candidate,
    score,
    eligible,
    reasons,
    inCooldown,
    visionMismatch,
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

/**
 * 多樣性重排（圓桌用）：在 router 排名基礎上貪婪挑選，
 * 已挑過的供應商每多一顆就加重罰分，讓前段盡量來自不同供應商，
 * 避免同一家模型包辦整場討論、觀點同質化。冷卻中者仍排最後當備援，
 * 不剔除（原生端失敗會自動跳過換人）。純函式，方便測試。
 */
export function diversifyRanked(ranked: RankedCandidate[]): RankedCandidate[] {
  const pool = [...ranked];
  const out: RankedCandidate[] = [];
  const providerCount = new Map<string, number>();
  while (pool.length) {
    let bestIdx = 0;
    let bestScore = Infinity;
    for (let i = 0; i < pool.length; i++) {
      const r = pool[i];
      const provider = r.candidate.provider || r.candidate.id;
      const dup = providerCount.get(provider) ?? 0;
      // 同供應商第 2 顆起等效延遲加倍遞增；冷卻中者整體後移但保留相對順序
      const adjusted = r.score * (1 + dup) + (r.inCooldown ? 1e12 : 0);
      if (adjusted < bestScore) {
        bestScore = adjusted;
        bestIdx = i;
      }
    }
    const [picked] = pool.splice(bestIdx, 1);
    out.push(picked);
    const provider = picked.candidate.provider || picked.candidate.id;
    providerCount.set(provider, (providerCount.get(provider) ?? 0) + 1);
  }
  return out;
}

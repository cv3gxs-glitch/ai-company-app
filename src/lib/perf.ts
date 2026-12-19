// 輕量效能紀錄：只存在本機，不上傳；用來比較優化前後與顯示在設定頁。
import { healthRecordFor } from './failureLearningCore';
export interface PerfMark {
  name: string;
  ms: number;
  at: number;
  detail?: string;
}

const PERF_KEY = 'ai_company_perf_v1';
let marks: PerfMark[] = loadMarks();
let saveTimer: number | null = null;
const latency = new Map<string, number[]>();

function loadMarks(): PerfMark[] {
  try {
    const raw = localStorage.getItem(PERF_KEY);
    if (!raw) return [];
    const list = JSON.parse(raw);
    return Array.isArray(list) ? (list as PerfMark[]).slice(-200) : [];
  } catch {
    return [];
  }
}

function saveSoon(): void {
  try {
    if (saveTimer != null) return;
    saveTimer = window.setTimeout(() => {
      saveTimer = null;
      try {
        localStorage.setItem(PERF_KEY, JSON.stringify(marks.slice(-200)));
      } catch {
        /* 空間不足就只留記憶體 */
      }
    }, 400);
  } catch {
    /* 非瀏覽器環境忽略 */
  }
}

export function recordPerf(name: string, ms: number, detail?: string): void {
  if (!Number.isFinite(ms) || ms < 0) return;
  marks.push({ name, ms: Math.round(ms), at: Date.now(), detail: detail ? detail.slice(0, 40) : undefined });
  if (marks.length > 200) marks = marks.slice(-200);
  saveSoon();
}

/** 每個模型最近實測的延遲（毫秒），只影響速度優先模式且使用者沒手動排優先順序時的取捨 */
const MAX_TRACKED_MODELS = 200;
function capMapSize<V>(map: Map<string, V>): void {
  while (map.size > MAX_TRACKED_MODELS) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export function recordModelLatency(label: string, ms: number): void {
  if (!label || !Number.isFinite(ms) || ms <= 0) return;
  const arr = latency.get(label) || [];
  arr.push(ms);
  if (arr.length > 8) arr.shift();
  latency.delete(label);
  latency.set(label, arr);
  capMapSize(latency);
}

// 模型成功／失敗與冷卻（給 modelRouter 評分用；只存記憶體，重開 App 重新量測）
const outcomes = new Map<string, { ok: number; fail: number; cooldownUntil: number; updatedAt: number }>();
/** 成功/失敗半衰期 30 分鐘：舊失敗不永遠拖累、舊成功也不永遠護航 */
const OUTCOME_HALF_LIFE_MS = 30 * 60_000;
function decayOutcome(cur: { ok: number; fail: number; updatedAt: number }, now: number): void {
  const elapsed = now - (cur.updatedAt || now);
  if (elapsed <= 0) return;
  const factor = Math.pow(0.5, elapsed / OUTCOME_HALF_LIFE_MS);
  cur.ok *= factor;
  cur.fail *= factor;
  cur.updatedAt = now;
}
/** 失敗後冷卻 60 秒，避免剛被限流／出錯的模型立刻又被選中 */
const FAILURE_COOLDOWN_MS = 60_000;

export function recordModelOutcome(label: string, ok: boolean, cooldownMs?: number): void {
  if (!label) return;
  const now = Date.now();
  const cur = outcomes.get(label) || { ok: 0, fail: 0, cooldownUntil: 0, updatedAt: now };
  decayOutcome(cur, now);
  cur.updatedAt = now;
  if (ok) {
    cur.ok += 1;
    cur.cooldownUntil = 0;
  } else {
    cur.fail += 1;
    // 429 有 retry-after 就照它冷卻（Groq 常只有幾秒，不必一律 60 秒）
    const cool = typeof cooldownMs === 'number' && cooldownMs > 0
      ? Math.min(Math.max(cooldownMs, 1000), 60 * 60 * 1000)
      : FAILURE_COOLDOWN_MS;
    cur.cooldownUntil = now + cool;
  }
  // 計數封頂，避免單一模型累積到永遠蓋過新證據
  const totalCount = cur.ok + cur.fail;
  if (totalCount > 40) {
    cur.ok = (cur.ok / totalCount) * 40;
    cur.fail = (cur.fail / totalCount) * 40;
  }
  outcomes.delete(label);
  outcomes.set(label, cur);
  capMapSize(outcomes);
}

export interface ModelStats {
  /** 總樣本（成功＋失敗，衰減後四捨五入）；延遲樣本另計 latencySamples */
  samples: number;
  latencySamples?: number;
  avgLatencyMs: number | null;
  successRate: number | null;
  cooldownUntil: number | null;
}

/** 統一統計鍵：provider+model，避免同 label 不同供應商互相污染 */
export function modelStatsKey(provider?: string, model?: string): string {
  return `${provider || ''}:${model || ''}`;
}

export function modelStats(label: string, legacyLabel?: string): ModelStats {
  // 合併舊 label 鍵的資料（同 session 內升級前記錄的），不遺失已量測統計
  const keys = legacyLabel && legacyLabel !== label ? [label, legacyLabel] : [label];
  const arr = keys.flatMap((k) => latency.get(k) || []);
  let ok = 0;
  let fail = 0;
  let cooldownUntil = 0;
  const now = Date.now();
  for (const k of keys) {
    const out = outcomes.get(k);
    if (out) {
      decayOutcome(out, now);
      ok += out.ok;
      fail += out.fail;
      cooldownUntil = Math.max(cooldownUntil, out.cooldownUntil);
    }
  }
  const total = ok + fail;
  let successRate: number | null = total > 0 ? ok / total : null;
  let samples = Math.round(ok + fail);
  // 能力健康（v0.50.79）：探測分數低／已降權的模型，成功率上限壓低，
  // 讓所有走 modelStats 的路由（CEO／聊天／圓桌）都感受到降權，
  // 不必每個候選組裝處都改。健康分只來自格式／JSON／工具呼叫探測，不看速度。
  try {
    const sep = label.indexOf(':');
    if (sep > 0) {
      const health = healthRecordFor(label.slice(0, sep), label.slice(sep + 1));
      if (health && typeof health.score === 'number') {
        const cap = health.demoted ? 0.2 : health.score < 50 ? 0.4 : health.score < 70 ? 0.7 : 1;
        if (cap < 1) {
          successRate = Math.min(successRate ?? cap, cap);
          samples = Math.max(samples, 3);
        }
      }
    }
  } catch {
    /* 健康紀錄讀不到就不調整 */
  }
  return {
    samples,
    latencySamples: arr.length,
    avgLatencyMs: arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null,
    successRate,
    cooldownUntil: cooldownUntil > Date.now() ? cooldownUntil : null,
  };
}

/** 效能紀錄快照（v0.50.79 夜間失敗學習分析慢模型用） */
export function perfMarksSnapshot(): PerfMark[] {
  return [...marks];
}

export function perfSummary(): string[] {
  const group = new Map<string, PerfMark[]>();
  for (const m of marks) {
    const arr = group.get(m.name) || [];
    arr.push(m);
    group.set(m.name, arr);
  }
  return Array.from(group.entries())
    .map(([name, arr]) => {
      const last = arr[arr.length - 1];
      const avg = arr.reduce((s, x) => s + x.ms, 0) / arr.length;
      const msText = (v: number) => (v >= 1000 ? (v / 1000).toFixed(1) + ' 秒' : Math.round(v) + ' 毫秒');
      return `${name}：最近 ${msText(last.ms)} · 平均 ${msText(avg)}（${arr.length} 次）${last.detail ? ' · ' + last.detail : ''}`;
    })
    .sort((a, b) => a.localeCompare(b, 'zh-Hant'));
}

export function clearPerf(): void {
  marks = [];
  latency.clear();
  outcomes.clear();
  try {
    localStorage.removeItem(PERF_KEY);
  } catch {
    /* ignore */
  }
}

/**
 * 本次執行（session）內每個模型的實測統計摘要（v0.50.56 夜間自檢報告用）。
 * 統計只存記憶體、重開 App 重新量測，所以夜間報告看到的是「這次開著期間」的量測；
 * modelRouter 的先驗延遲由呼叫端即時用已量測中位數推導，沒有持久化的先驗可調整，
 * 這裡只彙整給報告看，不回寫路由參數。
 */
export function modelStatsSummary(): string[] {
  const keys = new Set<string>([...latency.keys(), ...outcomes.keys()]);
  const lines: string[] = [];
  for (const key of keys) {
    const st = modelStats(key);
    if (!st.samples && st.successRate === null) continue;
    const parts: string[] = [];
    if (st.avgLatencyMs !== null) parts.push('平均 ' + Math.round(st.avgLatencyMs) + 'ms（' + st.samples + ' 次）');
    if (st.successRate !== null) parts.push('成功率 ' + Math.round(st.successRate * 100) + '%');
    if (st.cooldownUntil) parts.push('冷卻中');
    lines.push(key + '：' + parts.join(' · '));
  }
  return lines.sort((a, b) => a.localeCompare(b, 'zh-Hant'));
}

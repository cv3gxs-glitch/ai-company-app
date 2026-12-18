// 輕量效能紀錄：只存在本機，不上傳；用來比較優化前後與顯示在設定頁。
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
export function recordModelLatency(label: string, ms: number): void {
  if (!label || !Number.isFinite(ms) || ms <= 0) return;
  const arr = latency.get(label) || [];
  arr.push(ms);
  if (arr.length > 8) arr.shift();
  latency.set(label, arr);
}

export function avgModelLatency(label: string): number | null {
  const arr = latency.get(label);
  if (!arr || arr.length === 0) return null;
  return arr.reduce((a, b) => a + b, 0) / arr.length;
}

// 模型成功／失敗與冷卻（給 modelRouter 評分用；只存記憶體，重開 App 重新量測）
const outcomes = new Map<string, { ok: number; fail: number; cooldownUntil: number }>();
/** 失敗後冷卻 60 秒，避免剛被限流／出錯的模型立刻又被選中 */
const FAILURE_COOLDOWN_MS = 60_000;

export function recordModelOutcome(label: string, ok: boolean): void {
  if (!label) return;
  const cur = outcomes.get(label) || { ok: 0, fail: 0, cooldownUntil: 0 };
  if (ok) {
    cur.ok += 1;
    cur.cooldownUntil = 0;
  } else {
    cur.fail += 1;
    cur.cooldownUntil = Date.now() + FAILURE_COOLDOWN_MS;
  }
  outcomes.set(label, cur);
}

export interface ModelStats {
  samples: number;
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
  for (const k of keys) {
    const out = outcomes.get(k);
    if (out) {
      ok += out.ok;
      fail += out.fail;
      cooldownUntil = Math.max(cooldownUntil, out.cooldownUntil);
    }
  }
  const total = ok + fail;
  return {
    samples: arr.length,
    avgLatencyMs: arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null,
    successRate: total > 0 ? ok / total : null,
    cooldownUntil: cooldownUntil > Date.now() ? cooldownUntil : null,
  };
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

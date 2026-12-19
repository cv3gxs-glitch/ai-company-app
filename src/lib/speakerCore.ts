/**
 * 講者分離純邏輯（與原生 SpeakerCore.java 同一份規則，改一邊要改另一邊）。
 * 原生負責真正的分離與聲紋比對；這裡給 UI 統計與單元測試用。
 */

export interface SpeakerSeg {
  start: number;
  end: number;
  speaker: number;
}

/** 排序 → 同講者相鄰合併 → 丟太短的 → 前後補邊（秒） */
export function mergeSpeakerSegments(
  raw: SpeakerSeg[],
  totalSec = 0,
  mergeGapSec = 0.8,
  minDurSec = 0.4,
  padSec = 0.15,
): SpeakerSeg[] {
  const sorted = (raw ?? [])
    .filter((s) => s && Number.isFinite(s.start) && Number.isFinite(s.end))
    .map((s) => {
      const a = Math.max(0, Math.min(s.start, s.end));
      let b = Math.max(0, Math.max(s.start, s.end));
      if (totalSec > 0) b = Math.min(b, totalSec);
      return { start: a, end: b, speaker: s.speaker };
    })
    .filter((s) => s.end > s.start)
    .sort((x, y) => x.start - y.start || x.end - y.end);
  const merged: SpeakerSeg[] = [];
  for (const s of sorted) {
    const last = merged[merged.length - 1];
    if (last && last.speaker === s.speaker && s.start - last.end <= mergeGapSec) {
      last.end = Math.max(last.end, s.end);
    } else {
      merged.push({ ...s });
    }
  }
  const out: SpeakerSeg[] = [];
  for (const s of merged) {
    if (s.end - s.start < minDurSec) continue;
    let a = Math.max(0, s.start - padSec);
    let b = s.end + padSec;
    if (totalSec > 0) b = Math.min(b, totalSec);
    const prev = out[out.length - 1];
    if (prev && prev.speaker === s.speaker && a < prev.end) a = prev.end;
    if (b > a) out.push({ start: a, end: b, speaker: s.speaker });
  }
  return out;
}

/** 餘弦相似度；長度不同或空向量回 -1 */
export function cosineSimilarity(a: number[] | null | undefined, b: number[] | null | undefined): number {
  if (!a || !b || a.length === 0 || a.length !== b.length) return -1;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na <= 0 || nb <= 0) return -1;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

export interface SpeakerStat {
  speaker: number;
  name: string;
  seconds: number;
  lines: number;
}

/** 從逐字稿行算每位講者講了多久（endMs 缺就用下一行開始時間估） */
export function speakerStats(
  lines: { t: number; endMs?: number; speaker?: number; speakerName?: string }[],
): SpeakerStat[] {
  const map = new Map<number, SpeakerStat>();
  const rows = lines ?? [];
  for (let i = 0; i < rows.length; i++) {
    const l = rows[i];
    if (l.speaker === undefined || l.speaker === null) continue;
    const end = l.endMs && l.endMs > l.t ? l.endMs : (rows[i + 1]?.t ?? l.t + 2000);
    const cur = map.get(l.speaker) ?? {
      speaker: l.speaker,
      name: l.speakerName || '講者' + (l.speaker + 1),
      seconds: 0,
      lines: 0,
    };
    if (l.speakerName) cur.name = l.speakerName;
    cur.seconds += Math.max(0, end - l.t) / 1000;
    cur.lines += 1;
    map.set(l.speaker, cur);
  }
  return [...map.values()].sort((a, b) => b.seconds - a.seconds);
}

/** 「我 12:30 · 講者2 3:05」這種一行統計（CEO 工具與面板共用） */
export function speakerStatsLine(stats: SpeakerStat[]): string {
  return stats
    .map((s) => {
      const total = Math.round(s.seconds);
      const m = Math.floor(total / 60);
      const sec = total % 60;
      return `${s.name} ${m}:${String(sec).padStart(2, '0')}`;
    })
    .join(' · ');
}

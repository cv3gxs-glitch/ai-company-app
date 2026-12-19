// 即時物件辨識純邏輯（v0.50.113）：NMS、計數、結果格式化。
// 原生 YoloEngine 已做一次 NMS；這裡的 nmsBoxes 給面板去重與單元測試共用，
// 規則與原生一致（class-aware、IoU>0.45 抑制、信心高者留）。

export interface DetectionBox {
  label: string;
  labelZh: string;
  classId?: number;
  confidence: number;
  /** 正規化座標（0～1）：左上角 x/y ＋寬高 w/h */
  x: number;
  y: number;
  w: number;
  h: number;
  x1?: number;
  y1?: number;
  x2?: number;
  y2?: number;
}

export function boxIou(a: DetectionBox, b: DetectionBox): number {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.w, b.x + b.w);
  const y2 = Math.min(a.y + a.h, b.y + b.h);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  const union = a.w * a.h + b.w * b.h - inter;
  return union <= 0 ? 0 : inter / union;
}

/** class-aware NMS：同類重疊只留信心最高的；結果依信心由高到低 */
export function nmsBoxes(boxes: DetectionBox[], iouThresh = 0.45, maxBoxes = 50): DetectionBox[] {
  const sorted = [...boxes].sort((a, b) => b.confidence - a.confidence);
  const kept: DetectionBox[] = [];
  for (const d of sorted) {
    const suppressed = kept.some(
      (k) => (k.classId ?? k.label) === (d.classId ?? d.label) && boxIou(k, d) > iouThresh,
    );
    if (!suppressed) {
      kept.push(d);
      if (kept.length >= maxBoxes) break;
    }
  }
  return kept;
}

export interface LabelCount {
  label: string;
  labelZh: string;
  count: number;
  maxConfidence: number;
}

/** 依類別計數（數量多者在前，同數看最高信心） */
export function countByLabel(boxes: DetectionBox[]): LabelCount[] {
  const map = new Map<string, LabelCount>();
  for (const b of boxes) {
    const cur = map.get(b.label);
    if (cur) {
      cur.count += 1;
      cur.maxConfidence = Math.max(cur.maxConfidence, b.confidence);
    } else {
      map.set(b.label, {
        label: b.label,
        labelZh: b.labelZh || b.label,
        count: 1,
        maxConfidence: b.confidence,
      });
    }
  }
  return [...map.values()].sort(
    (a, b) => b.count - a.count || b.maxConfidence - a.maxConfidence,
  );
}

/** 框中心落在哪一格（九宮格中文，給 CEO 描述位置用） */
export function positionWord(box: DetectionBox): string {
  const cx = box.x + box.w / 2;
  const cy = box.y + box.h / 2;
  const col = cx < 1 / 3 ? '左' : cx > 2 / 3 ? '右' : '中';
  const row = cy < 1 / 3 ? '上' : cy > 2 / 3 ? '下' : '中';
  if (row === '中' && col === '中') return '正中央';
  if (row === '中') return col + '邊';
  if (col === '中') return row + '方';
  return col + row; // 左上／右下
}

/** detect_objects 工具結果文字：先計數摘要，再逐框列信心與位置 */
export function formatDetectResult(boxes: DetectionBox[], ms?: number): string {
  if (!boxes.length) {
    return '沒有辨識到物件（YOLO11n 80 類，信心門檻內無結果）。換個角度、靠近一點或光線好一點再試。';
  }
  const counts = countByLabel(boxes)
    .map((c) => `${c.labelZh}×${c.count}`)
    .join('、');
  const lines = [
    `辨識到 ${boxes.length} 個物件：${counts}` +
      (ms !== undefined && ms >= 0 ? `（${ms} ms，地端 YOLO11n）` : '（地端 YOLO11n）'),
  ];
  for (const b of boxes) {
    lines.push(
      `- ${b.labelZh}（${b.label}）${Math.round(b.confidence * 100)}% · ${positionWord(b)}` +
        ` · 框 x=${b.x.toFixed(2)} y=${b.y.toFixed(2)} w=${b.w.toFixed(2)} h=${b.h.toFixed(2)}`,
    );
  }
  return lines.join('\n');
}

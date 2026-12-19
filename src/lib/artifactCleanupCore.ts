// 產物紀錄清理核心（v0.50.109）：只留完整報告/圖片/影片/檔案/APK。
// 章節標題卡（artifact-card）、網頁內容、OCR/翻譯/腳本輸出等中間文字
// 是任務過程碎片，不登記、不顯示（本體仍在原對話/任務裡）。純函式可測。

export interface ArtifactLike {
  kind: string;
  source: string;
  tool?: string;
  label?: string;
  taskId?: string;
  locatorType?: string;
  createdAt?: number;
}

export function isFragmentArtifact(r: ArtifactLike): boolean {
  if (r.kind !== 'text') return false;
  if (r.tool === 'report-autosave') return false; // 完整報告
  if (r.source === 'roundtable') return false; // 圓桌完整結論
  const label = String(r.label || '');
  if (/^(圓桌結論|會議摘要)：/.test(label)) return false;
  return true;
}

/** 清理既有索引：移除片段、報告去重（同任務同標題只留最新/檔案版） */
export function cleanArtifactRecords<T extends ArtifactLike>(records: T[]): T[] {
  const kept = records.filter((r) => !isFragmentArtifact(r));
  const byReport = new Map<string, T>();
  const out: T[] = [];
  for (const r of kept) {
    if (r.kind === 'text' && r.tool === 'report-autosave') {
      const key = (r.taskId || '') + '|' + (r.label || '');
      const prev = byReport.get(key);
      if (prev) {
        const better =
          (r.locatorType === 'file' && prev.locatorType !== 'file') ||
          (r.locatorType === prev.locatorType && (r.createdAt ?? 0) >= (prev.createdAt ?? 0));
        if (better) {
          out[out.indexOf(prev)] = r;
          byReport.set(key, r);
        }
        continue;
      }
      byReport.set(key, r);
    }
    out.push(r);
  }
  return out;
}

// 下載檔名核心（v0.50.97）：純函式，Node 測試可直接 import。
/** 清洗檔名：去掉路徑分隔與非法字元、限制長度、保留副檔名 */
export function sanitizeDownloadName(name: string, fallback = 'ai-company-file'): string {
  let n = (name || '').replace(/[\\/:*?"<>|\n\r]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!n || n === '.' || n === '..') n = fallback;
  if (n.length > 120) {
    const dot = n.lastIndexOf('.');
    const ext = dot > 0 ? n.slice(dot) : '';
    n = n.slice(0, Math.max(1, 120 - ext.length)) + ext;
  }
  return n;
}

/** 標題＋日期檔名（報告下載用）：<標題>-YYYYMMDD-HHmm.<ext> */
export function datedDownloadName(title: string, ext: string, at = new Date()): string {
  const p = (v: number) => String(v).padStart(2, '0');
  const stamp =
    at.getFullYear() + p(at.getMonth() + 1) + p(at.getDate()) + '-' + p(at.getHours()) + p(at.getMinutes());
  const cleanExt = ext.replace(/^\./, '').replace(/[^a-z0-9]/gi, '') || 'txt';
  const base = sanitizeDownloadName(title || 'CEO報告', 'CEO報告').replace(/\.[a-z0-9]+$/i, '');
  return sanitizeDownloadName(base.slice(0, 60) + '-' + stamp + '.' + cleanExt);
}

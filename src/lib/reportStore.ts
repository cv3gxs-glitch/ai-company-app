// 報告自動存檔（v0.50.86）：CEO 長報告／研究產出定稿時自動落地三處——
// 1) Markdown 檔案（App 資料夾 reports/，可下載／分享）
// 2) 紀錄 RAG（LocalModel.ragAdd，之後 rag_search 找得回來）
// 3) ArtifactBus 產物索引（紀錄頁看得到、點了開分享面板）
// 任一處失敗不擋交付，但要在回傳值與診斷裡明說，不假裝存好了。
import { Capacitor } from '@capacitor/core';
import { Directory, Encoding, Filesystem } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';
import { registerArtifact } from './artifactBus';
import { recordDiag } from './diagnostics';
import { isNative, LocalModel } from './native';
import { reportFileName } from './reportArtifactCore';

export interface SavedReport {
  title: string;
  fileName: string;
  /** 原生檔案 uri（網頁預覽為空） */
  uri?: string;
  /** 給使用者看的位置說明 */
  location: string;
  ragSaved: boolean;
  artifactId?: string;
}

export async function saveReportArtifact(input: {
  title: string;
  markdown: string;
  taskId?: string;
}): Promise<SavedReport> {
  const title = input.title || 'CEO 報告';
  // 檔案上限 2MB：超過截斷並在檔尾明說，不無限長
  const markdown =
    input.markdown.length > 2_000_000
      ? input.markdown.slice(0, 2_000_000) + '\n\n（報告超過 2MB，檔案已截斷；完整內容在對話裡）'
      : input.markdown;
  const fileName = reportFileName(title, markdown);
  let uri: string | undefined;
  let location = '紀錄（RAG）與產物索引';
  if (Capacitor.isNativePlatform()) {
    try {
      const written = await Filesystem.writeFile({
        path: 'AI智能公司/reports/' + fileName,
        data: markdown,
        directory: Directory.Data,
        recursive: true,
        encoding: Encoding.UTF8,
      });
      uri = written.uri;
      location = 'App 資料夾 reports/' + fileName + '，也已加入紀錄（RAG）';
    } catch (e) {
      recordDiag({
        category: 'unknown',
        source: 'reportStore.save',
        message: '報告寫檔失敗（仍會登記 RAG／索引）：' + (e instanceof Error ? e.message : String(e)),
      });
    }
  }
  let ragSaved = false;
  if (isNative()) {
    try {
      const r = await LocalModel.ragAdd({
        text: '# ' + title + '\n\n' + input.markdown.slice(0, 30000),
        source: 'ceo-report',
      });
      ragSaved = !!r.ok;
      if (!r.ok) {
        recordDiag({
          category: 'tool',
          source: 'reportStore.rag',
          message: '報告加入紀錄（RAG）失敗：' + (r.reason || '未知原因'),
        });
      }
    } catch (e) {
      recordDiag({
        category: 'tool',
        source: 'reportStore.rag',
        message: '報告加入紀錄（RAG）失敗：' + (e instanceof Error ? e.message : String(e)),
      });
    }
  }
  const reg = registerArtifact({
    kind: 'text',
    source: 'ceo',
    tool: 'report-autosave',
    taskId: input.taskId,
    label: title,
    locatorType: uri ? 'file' : 'storage-ref',
    locator: uri || 'report:ceo:' + fileName,
    sizeBytes: markdown.length,
    mime: 'text/markdown',
  });
  return {
    title,
    fileName,
    uri,
    location: ragSaved ? location : location.replace('，也已加入紀錄（RAG）', '（紀錄 RAG 加入失敗，檔案仍在）'),
    ragSaved,
    artifactId: reg.ok ? reg.record.id : undefined,
  };
}

type ReportFileInput = { title: string; fileName: string; uri?: string; markdown?: string };

function downloadBlob(report: ReportFileInput): void {
  if (!report.markdown) throw new Error('報告內容不在手邊，無法下載');
  const blob = new Blob([report.markdown], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = report.fileName;
  a.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 4000);
}

/** 下載：原生寫到文件資料夾並回傳位置；網頁觸發瀏覽器下載 */
export async function downloadReportFile(report: ReportFileInput): Promise<string> {
  if (Capacitor.isNativePlatform()) {
    if (!report.markdown) throw new Error('報告內容不在手邊，無法下載');
    await Filesystem.writeFile({
      path: 'AI智能公司/reports/' + report.fileName,
      data: report.markdown,
      directory: Directory.Documents,
      recursive: true,
      encoding: Encoding.UTF8,
    });
    return '已存到文件/AI智能公司/reports/' + report.fileName;
  }
  downloadBlob(report);
  return '已開始下載 ' + report.fileName;
}

/** 分享：原生開系統分享面板；網頁用 Web Share，沒有就誠實改下載並說明 */
export async function shareReportFile(report: ReportFileInput): Promise<string> {
  if (Capacitor.isNativePlatform()) {
    if (!report.uri) throw new Error('報告檔案不存在，無法分享（可改用下載）');
    await Share.share({ title: report.title, files: [report.uri], dialogTitle: report.title });
    return '';
  }
  const nav = navigator as Navigator & {
    share?: (data: { title?: string; text?: string }) => Promise<void>;
  };
  if (nav.share && report.markdown) {
    await nav.share({ title: report.title, text: report.markdown.slice(0, 100000) });
    return '';
  }
  downloadBlob(report);
  return '這個瀏覽器不支援分享，已改為下載 ' + report.fileName;
}

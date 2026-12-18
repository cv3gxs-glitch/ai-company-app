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
  const fileName = reportFileName(title, input.markdown);
  let uri: string | undefined;
  let location = '紀錄（RAG）與產物索引';
  if (Capacitor.isNativePlatform()) {
    try {
      const written = await Filesystem.writeFile({
        path: 'AI智能公司/reports/' + fileName,
        data: input.markdown,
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
    sizeBytes: input.markdown.length,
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

/** 開啟／下載／分享報告檔：原生開系統分享面板（可存到檔案或傳出去），網頁直接下載 */
export async function shareReportFile(report: {
  title: string;
  fileName: string;
  uri?: string;
  markdown?: string;
}): Promise<void> {
  if (Capacitor.isNativePlatform() && report.uri) {
    await Share.share({ title: report.title, files: [report.uri], dialogTitle: report.title });
    return;
  }
  if (report.markdown) {
    const blob = new Blob([report.markdown], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = report.fileName;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 4000);
  }
}

// 存到手機公開「下載」資料夾（v0.50.97）：使用者按「下載」的檔案一律進 Downloads，
// 檔案管理員看得到。原生走 DownloadsPlugin（MediaStore），網頁預覽走瀏覽器下載。
import { Capacitor, registerPlugin } from '@capacitor/core';
import { sanitizeDownloadName } from './downloadsCore';

interface DownloadsNativePlugin {
  saveText(opts: { fileName: string; mimeType: string; text: string }): Promise<DownloadResult>;
  saveBase64(opts: { fileName: string; mimeType: string; base64: string }): Promise<DownloadResult>;
}

export interface DownloadResult {
  fileName: string;
  /** 給使用者看的位置，如 Downloads/報告-20261219-1255.md */
  path: string;
  uri?: string;
}

const DownloadsNative = registerPlugin<DownloadsNativePlugin>('Downloads');

function webDownload(fileName: string, blob: Blob): DownloadResult {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 4000);
  return { fileName, path: 'Downloads/' + fileName };
}

export async function saveTextToDownloads(
  fileName: string,
  text: string,
  mimeType = 'text/plain;charset=utf-8',
): Promise<DownloadResult> {
  const name = sanitizeDownloadName(fileName);
  if (Capacitor.isNativePlatform()) {
    return DownloadsNative.saveText({ fileName: name, mimeType, text });
  }
  return webDownload(name, new Blob([text], { type: mimeType }));
}

export async function saveBase64ToDownloads(
  fileName: string,
  base64: string,
  mimeType = 'application/octet-stream',
): Promise<DownloadResult> {
  const name = sanitizeDownloadName(fileName);
  if (Capacitor.isNativePlatform()) {
    return DownloadsNative.saveBase64({ fileName: name, mimeType, base64 });
  }
  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  return webDownload(name, new Blob([bytes], { type: mimeType }));
}

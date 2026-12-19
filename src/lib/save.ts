import { Capacitor } from '@capacitor/core';
import { Clipboard } from '@capacitor/clipboard';
import { Directory, Filesystem } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';
import { saveBase64ToDownloads } from './downloads';

export async function copyText(text: string): Promise<void> {
  try {
    await Clipboard.write({ string: text });
  } catch {
    // 網頁預覽時沒有原生剪貼簿，退回瀏覽器 API
    await navigator.clipboard.writeText(text);
  }
}

function base64FromDataUrl(dataUrl: string): { base64: string; ext: string } {
  const m = /^data:image\/([a-z0-9+.-]+);base64,(.*)$/i.exec(dataUrl);
  if (!m) throw new Error('這張圖的格式看不懂');
  const raw = m[1].toLowerCase();
  const ext = raw === 'jpeg' ? 'jpg' : raw;
  return { base64: m[2], ext };
}

function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + chunk)) as unknown as number[]);
  }
  return btoa(binary);
}

export interface SavedImage {
  uri: string;
  /** 給人看的位置說明 */
  where: string;
}

/** 把一段 wav（base64）寫成 App 快取裡的檔案，回傳檔案網址（播放器與分享都用它） */
export async function writeAudio(base64: string, baseName = 'voice'): Promise<{ uri: string; fileName: string }> {
  const fileName = baseName + '-' + Date.now() + '.wav';
  if (!Capacitor.isNativePlatform()) {
    return { uri: 'data:audio/wav;base64,' + base64, fileName };
  }
  const written = await Filesystem.writeFile({
    path: 'AI智能公司/' + fileName,
    data: base64,
    directory: Directory.Cache,
    recursive: true,
  });
  return { uri: written.uri, fileName };
}

/** 音檔的「儲存／分享」：交給系統的分享面板，可以存到檔案或傳出去 */
export async function shareAudio(uri: string, title = 'AI 語音'): Promise<void> {
  if (!Capacitor.isNativePlatform()) return;
  await Share.share({ title, text: '', files: [uri], dialogTitle: title });
}

/**
 * 把一張圖存到手機公開 Downloads 資料夾（檔案管理員看得到）。
 * 網址來源的圖會先抓下來，dataURL 直接寫檔。
 */
export async function saveImage(url: string, baseName = 'ai-company'): Promise<SavedImage> {
  if (Capacitor.isNativePlatform() && url.startsWith('file://')) {
    const read = await Filesystem.readFile({ path: url });
    const ext = (url.split('.').pop() || 'png').toLowerCase().replace(/[^a-z0-9]/g, '') || 'png';
    const r = await saveBase64ToDownloads(
      baseName + '-' + Date.now() + '.' + ext,
      read.data as string,
      'image/' + (ext === 'jpg' ? 'jpeg' : ext),
    );
    return { uri: r.uri || url, where: '已存到手機 ' + r.path };
  }
  let base64: string;
  let ext = 'png';

  if (url.startsWith('data:')) {
    const parsed = base64FromDataUrl(url);
    base64 = parsed.base64;
    ext = parsed.ext;
  } else {
    const res = await fetch(url);
    if (!res.ok) throw new Error('抓不到這張圖（' + res.status + '）');
    const blob = await res.blob();
    const type = (blob.type || 'image/png').split('/')[1] || 'png';
    ext = type === 'jpeg' ? 'jpg' : type;
    base64 = arrayBufferToBase64(await blob.arrayBuffer());
  }

  const fileName = baseName + '-' + Date.now() + '.' + ext;

  if (!Capacitor.isNativePlatform()) {
    const a = document.createElement('a');
    a.href = 'data:image/' + (ext === 'jpg' ? 'jpeg' : ext) + ';base64,' + base64;
    a.download = fileName;
    a.click();
    return { uri: '', where: '已下載到瀏覽器的下載資料夾' };
  }

  const r = await saveBase64ToDownloads(fileName, base64, 'image/' + (ext === 'jpg' ? 'jpeg' : ext));
  return { uri: r.uri || '', where: '已存到手機 ' + r.path };
}

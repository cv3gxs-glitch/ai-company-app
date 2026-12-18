import { Capacitor } from '@capacitor/core';
import { Directory, Filesystem } from '@capacitor/filesystem';
import { registerArtifact, type ArtifactKind } from './artifactBus';

/**
 * 對話裡的圖片、語音、影片不要用 base64 dataURL 整包塞進 Preferences
 *（愈存愈大、每次寫入都要序列化全部內容，最後寫不進去就被默默吞掉）。
 * 在手機上把 dataURL 寫成 App 資料夾裡的檔案，訊息只留檔案網址。
 */
function extFor(mime: string): string {
  const m = mime.toLowerCase();
  if (m.includes('jpeg') || m === 'image/jpg') return 'jpg';
  if (m.includes('png')) return 'png';
  if (m.includes('webp')) return 'webp';
  if (m.includes('gif')) return 'gif';
  if (m.includes('wav')) return 'wav';
  if (m.includes('mpeg') || m.includes('mp3')) return 'mp3';
  if (m.includes('mp4')) return 'mp4';
  if (m.includes('webm')) return 'webm';
  if (m.includes('ogg')) return 'ogg';
  if (m.includes('m4a')) return 'm4a';
  if (m.includes('plain')) return 'txt';
  return 'bin';
}

export async function persistDataUrl(dataUrl: string, baseName = 'media'): Promise<string> {
  if (!dataUrl || !dataUrl.startsWith('data:')) return dataUrl;
  if (!Capacitor.isNativePlatform()) return dataUrl;
  const m = /^data:([^;]+);base64,(.*)$/s.exec(dataUrl);
  if (!m) return dataUrl;
  try {
    const fileName =
      baseName + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7) + '.' + extFor(m[1]);
    const written = await Filesystem.writeFile({
      path: 'AI智能公司/media/' + fileName,
      data: m[2],
      directory: Directory.Data,
      recursive: true,
    });
    // ArtifactBus：媒體落檔後登記索引（檔案網址），不存 base64 本體；去重靠 locator
    try {
      const mime = m[1];
      const kind: ArtifactKind = mime.startsWith('image/')
        ? 'image'
        : mime.startsWith('video/')
          ? 'video'
          : mime.startsWith('audio/')
            ? 'audio'
            : 'file';
      registerArtifact({
        kind,
        source: 'chat',
        label: fileName,
        locatorType: 'file',
        locator: written.uri,
        mime,
        sizeBytes: Math.floor((m[2].length * 3) / 4),
      });
    } catch {
      /* 索引登記失敗不能影響媒體儲存 */
    }
    return written.uri;
  } catch {
    return dataUrl;
  }
}

export async function offloadMediaList(
  list: string[] | undefined,
  baseName = 'media',
): Promise<{ list: string[] | undefined; changed: boolean }> {
  if (!list || list.length === 0) return { list, changed: false };
  if (!list.some((s) => typeof s === 'string' && s.startsWith('data:'))) return { list, changed: false };
  let changed = false;
  const out: string[] = [];
  for (const s of list) {
    const r = await persistDataUrl(s, baseName);
    if (r !== s) changed = true;
    out.push(r);
  }
  return { list: out, changed };
}

/** 顯示用網址：data:/http/blob 原樣，檔案網址轉成 WebView 讀得到的形式 */
export function displaySrc(src: string): string {
  if (!src) return '';
  if (/^(data:|https?:|blob:|content:)/i.test(src)) return src;
  try {
    return Capacitor.convertFileSrc(src);
  } catch {
    return src;
  }
}

/** 反過來：App 資料夾裡的檔案網址讀回 dataURL（重新帶入附件給模型看時要用） */
export async function toDataUrl(src: string): Promise<string> {
  if (!src || /^(data:|https?:)/i.test(src)) return src;
  try {
    const res = await fetch(displaySrc(src));
    const blob = await res.blob();
    return await new Promise<string>((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(String(fr.result || ''));
      fr.onerror = () => reject(new Error('讀不到這個檔案'));
      fr.readAsDataURL(blob);
    });
  } catch {
    return src;
  }
}

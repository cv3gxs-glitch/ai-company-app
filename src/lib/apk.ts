// 新版 APK 下載與安裝：原生負責下載到 App 專屬資料夾，下載完直接開系統安裝畫面。
import { isNative, LocalModel } from './native';

export interface ApkInstallResult {
  ok: boolean;
  needPermission?: boolean;
  error?: string;
}

/** 下載前先確認載點真的抓得到；回空字串代表可用。私有 repo 的 Release 要帶 token */
export async function probeApk(url: string, token?: string): Promise<string> {
  if (!isNative()) return '';
  try {
    const r = await LocalModel.probeApk({ url, token });
    if (r.ok) return '';
    return r.error || 'HTTP ' + r.status;
  } catch (e) {
    return e instanceof Error ? e.message : '載點連不上';
  }
}

/** 下載並安裝新版；onPct 收到 0～100，-1 代表還不知道總大小 */
export async function downloadAndInstallApk(
  url: string,
  onPct?: (pct: number) => void,
  token?: string,
): Promise<ApkInstallResult> {
  if (!isNative()) return { ok: false, error: 'web' };
  const bad = await probeApk(url, token);
  if (bad) return { ok: false, error: bad };
  const handle = await LocalModel.addListener('apkProgress', (d: { percent?: number }) => {
    onPct?.(typeof d.percent === 'number' ? d.percent : -1);
  });
  try {
    return await LocalModel.downloadApk({ url, token });
  } finally {
    await handle.remove().catch(() => undefined);
  }
}

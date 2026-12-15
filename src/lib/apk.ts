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
    let r = await LocalModel.downloadApk({ url, token });
    // 需要「安裝未知來源」權限：安裝檔已下載好，等使用者允許後回來直接開安裝畫面
    if (r.needPermission) r = await waitForInstallPermission();
    return r;
  } finally {
    await handle.remove().catch(() => undefined);
  }
}

function waitForInstallPermission(): Promise<ApkInstallResult> {
  return new Promise((resolve) => {
    let done = false;
    let trying = false;
    let timer = 0;
    const finish = (r: ApkInstallResult) => {
      if (done) return;
      done = true;
      document.removeEventListener('visibilitychange', onVis);
      window.clearTimeout(timer);
      resolve(r);
    };
    const tryInstall = async () => {
      if (trying || done || document.visibilityState !== 'visible') return;
      trying = true;
      try {
        const r = await LocalModel.installPendingApk();
        if (r.needPermission) finish({ ok: false, needPermission: true, error: '尚未允許安裝未知來源，允許後再按一次安裝' });
        else finish(r);
      } catch (e) {
        // 回來時可能還沒切回前景，下一次 visibilitychange 再試
      } finally {
        trying = false;
      }
    };
    const onVis = () => void tryInstall();
    document.addEventListener('visibilitychange', onVis);
    // 最多等 10 分鐘，沒回來就照權限未允許回報
    timer = window.setTimeout(() => finish({ ok: false, needPermission: true, error: '權限未允許' }), 10 * 60 * 1000);
  });
}

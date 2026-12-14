// App 版本檢查：讀公開的版本清單（只含版號、安裝檔網址與更新說明）。
// 側載的 App 不能默默安裝，這裡只負責發現新版與給下載入口。

const APP_JSON_URL =
  'https://gist.githubusercontent.com/cv3gxs-glitch/84f29c8e3da960aee503ecee97790806/raw/app.json';

export interface AppRelease {
  versionCode: number;
  versionName: string;
  apkUrl: string;
  notes: string;
  publishedAt: string;
}

export interface UpdateCheck {
  latest: AppRelease | null;
  hasUpdate: boolean;
  /** 清單版號比目前 App 還舊：代表發布時沒把清單一起更新，要提醒 */
  stale: boolean;
  /** 檢查失敗的原因；成功時是空字串。錯誤要顯示給使用者，不能默默當成「已最新」 */
  error: string;
}

function fail(error: string): UpdateCheck {
  return { latest: null, hasUpdate: false, stale: false, error };
}

export async function checkAppUpdate(currentCode: number): Promise<UpdateCheck> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 12000);
  try {
    const res = await fetch(APP_JSON_URL + '?t=' + Date.now(), {
      cache: 'no-store',
      signal: ctrl.signal,
    });
    if (!res.ok) return fail('HTTP ' + res.status);
    const data = (await res.json()) as Partial<AppRelease>;
    const code = Number(data.versionCode ?? 0);
    if (!code || !data.apkUrl) return fail('清單格式不對');
    if (!String(data.apkUrl).startsWith('https://')) return fail('安裝檔網址不對');
    const latest: AppRelease = {
      versionCode: code,
      versionName: String(data.versionName ?? ''),
      apkUrl: String(data.apkUrl),
      notes: String(data.notes ?? ''),
      publishedAt: String(data.publishedAt ?? ''),
    };
    return {
      latest,
      hasUpdate: code > currentCode,
      stale: code < currentCode,
      error: '',
    };
  } catch (e) {
    if (ctrl.signal.aborted) return fail('連線逾時');
    return fail(e instanceof Error ? e.message : '連不上更新清單');
  } finally {
    clearTimeout(timer);
  }
}

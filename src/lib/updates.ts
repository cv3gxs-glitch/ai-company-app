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
}

export async function checkAppUpdate(currentCode: number): Promise<UpdateCheck> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 12000);
  try {
    const res = await fetch(APP_JSON_URL + '?t=' + Date.now(), {
      cache: 'no-store',
      signal: ctrl.signal,
    });
    if (!res.ok) return { latest: null, hasUpdate: false };
    const data = (await res.json()) as Partial<AppRelease>;
    const code = Number(data.versionCode ?? 0);
    if (!code || !data.apkUrl) return { latest: null, hasUpdate: false };
    const latest: AppRelease = {
      versionCode: code,
      versionName: String(data.versionName ?? ''),
      apkUrl: String(data.apkUrl),
      notes: String(data.notes ?? ''),
      publishedAt: String(data.publishedAt ?? ''),
    };
    return { latest, hasUpdate: code > currentCode };
  } catch {
    return { latest: null, hasUpdate: false };
  } finally {
    clearTimeout(timer);
  }
}

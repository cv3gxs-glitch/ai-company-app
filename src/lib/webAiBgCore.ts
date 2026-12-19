// 網頁版 AI 背景執行（v0.50.96）純邏輯：登入／驗證牆分類、handoff 錯誤解析、
// 電池白名單引導狀態。原生偵測在 WebAIPlugin.classifyBlock，口徑與這裡一致；
// 這裡負責把原生回報的 handoff: 前綴錯誤翻成 CEO 既有 handoff 流程。

export type WebAiBlock = 'login' | 'captcha';

/** 網址／頁面文字是否落在登入或驗證牆；只認明確訊號，避免誤判回答內容 */
export function classifyWebAiBlock(url: string, text: string): WebAiBlock | null {
  const u = (url || '').toLowerCase();
  if (
    u.includes('challenges.cloudflare.com') ||
    u.includes('/cdn-cgi/challenge') ||
    u.includes('recaptcha') ||
    u.includes('hcaptcha')
  ) {
    return 'captcha';
  }
  if (
    u.includes('accounts.google.com/signin') ||
    u.includes('accounts.google.com/v3/signin') ||
    u.includes('auth.openai.com') ||
    u.includes('login.microsoftonline.com') ||
    u.includes('appleid.apple.com/auth') ||
    u.includes('/auth/login') ||
    u.includes('/login')
  ) {
    return 'login';
  }
  const t = text || '';
  const low = t.toLowerCase();
  if (
    low.includes('verify you are human') ||
    low.includes('confirm you are human') ||
    t.includes('確認您是人類') ||
    t.includes('確認你是人類') ||
    t.includes('我不是機器人') ||
    low.includes("i'm not a robot") ||
    (low.includes('unusual activity') && low.includes('verify'))
  ) {
    return 'captcha';
  }
  return null;
}

/** 原生 handoff 錯誤格式：handoff:<login|captcha>:<給人看的訊息> */
export function parseWebAiHandoff(
  error: string | undefined,
): { reason: WebAiBlock; message: string } | null {
  if (!error) return null;
  const m = /^handoff:(login|captcha):(.*)$/s.exec(error.trim());
  if (!m) return null;
  return { reason: m[1] as WebAiBlock, message: m[2].trim() };
}

/** 設定頁電池白名單引導：已允許／未允許／讀不到（非原生或舊版外掛） */
export type BatteryGuidance = 'allowed' | 'restricted' | 'unknown';

export function batteryGuidanceState(ignoring: boolean | null | undefined): BatteryGuidance {
  if (ignoring === true) return 'allowed';
  if (ignoring === false) return 'restricted';
  return 'unknown';
}

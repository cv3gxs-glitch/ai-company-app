// 統一錯誤分類（強化階段 1：可觀測性）。
// 目的：讓所有失敗都能被歸類計數，不再只能靠使用者回報「卡住了」。
// 這一層只做分類，不改變既有控制流與使用者看到的訊息。

export type AppErrorCategory =
  | 'auth'
  | 'rate_limit'
  | 'timeout'
  | 'network'
  | 'parse'
  | 'tool'
  | 'native'
  | 'user_cancel'
  | 'billing'
  | 'unknown';

export interface ClassifiedError {
  category: AppErrorCategory;
  /** 原始錯誤訊息（未遮蔽；寫入診斷前由 diagnostics 負責遮蔽） */
  message: string;
  /** HTTP status code（推斷得到時） */
  status?: number;
  /** 重試有沒有意義（限流/逾時/網路通常可以；auth/取消不行） */
  retryable: boolean;
  /** 給使用者看的繁中一句話 */
  userMessage: string;
}

/** 全 App 共用的取消錯誤訊息（強化階段 4：原本 CEO 專用的 '__CEO_ABORT__' 一般化）。
 *  舊字串仍被 isAbortError 認得，既有路徑行為不變。 */
export const ABORT_MESSAGE = '__APP_ABORT__';
const LEGACY_ABORT_MESSAGE = '__CEO_ABORT__';

/** 建立共用取消錯誤（name=AbortError，分類為 user_cancel） */
export function makeAbortError(): Error {
  const e = new Error(ABORT_MESSAGE);
  e.name = 'AbortError';
  return e;
}

/** 是否為使用者取消：共用/舊 CEO 取消字串，或原生 AbortError */
export function isAbortError(err: unknown): boolean {
  if (!err) return false;
  if (err instanceof Error && (err.message === ABORT_MESSAGE || err.message === LEGACY_ABORT_MESSAGE)) return true;
  const name = (err as { name?: string })?.name;
  return name === 'AbortError';
}

const USER_MESSAGES: Record<AppErrorCategory, string> = {
  auth: '金鑰或權限有問題，請檢查設定裡的金鑰。',
  rate_limit: '被服務限流或免費額度暫時用完，稍等一下再試。',
  timeout: '等太久沒有回應，可以再試一次。',
  network: '網路連不上，請檢查網路後再試。',
  parse: '回覆格式看不懂，已記錄下來。',
  tool: '工具執行失敗，已記錄下來。',
  native: '手機端功能出問題，已記錄下來。',
  user_cancel: '已取消。',
  billing: '額度或付款狀態有問題，請檢查帳號。',
  unknown: '發生不明錯誤，已記錄下來。',
};

const RETRYABLE: Record<AppErrorCategory, boolean> = {
  auth: false,
  rate_limit: true,
  timeout: true,
  network: true,
  parse: false,
  tool: true,
  native: false,
  user_cancel: false,
  billing: false,
  unknown: false,
};

function messageOf(err: unknown): string {
  if (err instanceof Error) return err.message || err.name;
  if (typeof err === 'string') return err;
  try {
    return JSON.stringify(err) ?? String(err);
  } catch {
    return String(err);
  }
}

function statusOf(err: unknown, message: string): number | undefined {
  if (err && typeof err === 'object') {
    const rec = err as Record<string, unknown>;
    for (const k of ['status', 'statusCode', 'code']) {
      const v = rec[k];
      if (typeof v === 'number' && v >= 100 && v < 600) return v;
      if (typeof v === 'string' && /^\d{3}$/.test(v)) return Number(v);
    }
    const resp = rec['response'];
    if (resp && typeof resp === 'object') {
      const s = (resp as Record<string, unknown>)['status'];
      if (typeof s === 'number') return s;
    }
  }
  const m = /\b(?:http|status|code)[^\d]{0,6}([1-5]\d{2})\b/i.exec(message) || /\b([1-5]\d{2})\b/.exec(message);
  return m ? Number(m[1]) : undefined;
}

function categoryOf(err: unknown, message: string, status?: number): AppErrorCategory {
  const name = err instanceof Error ? err.name : '';
  const text = (name + ' ' + message).toLowerCase();

  if (name === 'AbortError' || /abort|cancelled|canceled|使用者取消|已取消|user.?cancel/.test(text)) {
    // AbortError 多半是使用者按停止；逾時中止通常會帶 timeout 字樣，優先判 timeout
    if (/timeout|timed out|逾時|超時/.test(text)) return 'timeout';
    return 'user_cancel';
  }
  if (status === 401 || status === 403 || /unauthorized|forbidden|invalid api key|invalid_api_key|api key.*(invalid|missing)|authentication|金鑰.*(無效|錯誤|不正確)|權限不足/.test(text)) {
    return 'auth';
  }
  if (status === 402 || /insufficient.*(quota|balance|credit)|billing|payment|餘額不足|額度不足|付費/.test(text)) {
    return 'billing';
  }
  if (status === 429 || /rate.?limit|too many requests|quota exceeded|resource_exhausted|限流|額度用完|請求太頻繁/.test(text)) {
    return 'rate_limit';
  }
  if (/timeout|timed out|deadline|逾時|超時|等太久/.test(text)) return 'timeout';
  if (
    /failed to fetch|network|econn|enotfound|offline|dns|socket|connection (refused|reset|closed)|網路|連不上|無法連線/.test(text) ||
    (status !== undefined && status >= 500)
  ) {
    return 'network';
  }
  if (err instanceof SyntaxError || /json|parse|unexpected token|格式錯誤|解析失敗/.test(text)) return 'parse';
  if (/capacitor|native|plugin|webview|android|ios|原生/.test(text)) return 'native';
  if (/tool|工具/.test(text)) return 'tool';
  return 'unknown';
}

/** 把任意錯誤歸類；可傳 hint 強制分類（例如已知是工具失敗時）。 */
export function classifyError(err: unknown, hint?: AppErrorCategory): ClassifiedError {
  const message = messageOf(err);
  const status = statusOf(err, message);
  const category = hint ?? categoryOf(err, message, status);
  return {
    category,
    message,
    status,
    retryable: RETRYABLE[category],
    userMessage: USER_MESSAGES[category],
  };
}

// 本機診斷環形緩衝（強化階段 1：可觀測性）。
// 只存在手機 localStorage，不上傳；寫入失敗一律吞掉，絕不影響主流程。
// 寫入前自動遮蔽疑似 API key / token / password 的字串。

import { classifyError, type AppErrorCategory } from './appError.ts';
import { backupCorruptValue } from './storageCore.ts';

export interface DiagEntry {
  /** epoch ms */
  t: number;
  category: AppErrorCategory;
  /** 發生位置，如 'ceo.model'、'browserStore.load' */
  source: string;
  message: string;
  meta?: Record<string, string | number | boolean>;
}

const STORE_KEY = 'ai-company-diagnostics-v1';
const MAX_ENTRIES = 300;
const MAX_MESSAGE = 500;

/** 遮蔽疑似金鑰/權杖/密碼，避免診斷匯出時外洩（v0.50.89 補 JSON 欄位、URL query、中文密碼、Gmail 應用程式密碼） */
export function redactSecrets(text: string): string {
  return String(text ?? '')
    // JSON 欄位："apiKey": "..." / "client_secret": '...' / "refreshToken": "..."
    .replace(
      /("(?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|token|password|passwd|secret|client[_-]?secret|authorization|x-api-key|app[_-]?password|private[_-]?key)"\s*:\s*)"[^"]*"/gi,
      '$1"[已遮蔽]"',
    )
    .replace(
      /('(?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|password|passwd|secret|authorization)'\s*:\s*)'[^']*'/gi,
      "$1'[已遮蔽]'",
    )
    // URL query：?key= / &api_key= / &access_token= / &password= / &sig= ...
    .replace(
      /([?&](?:key|api[_-]?key|access[_-]?token|refresh[_-]?token|token|password|passwd|secret|auth|authorization|signature|sig)=)[^&#\s"']+/gi,
      '$1[已遮蔽]',
    )
    // 中文：密碼：xxx / 密碼是 xxx / 金鑰為 xxx / 應用程式密碼 xxx
    .replace(
      /(應用程式密碼|帳號密碼|密碼|金鑰|密鑰|權杖|驗證碼)\s*(?:是|為|:|：|=)\s*(?![不錯誤失敗已未太短長正])([^\s，。；;、]{4,})/g,
      '$1 [已遮蔽]',
    )
    // Gmail 應用程式密碼（四組四碼小寫字母，含無空白 16 碼在 gmail 脈絡下）
    .replace(/\b[a-z]{4}(?: [a-z]{4}){3}\b/g, '[已遮蔽]')
    .replace(/(gmail[^\n]{0,24}?)\b[a-z]{16}\b/gi, '$1[已遮蔽]')
    .replace(/\b(sk|pk|rk|ghp|gho|ghs|github_pat|xox[baprs]|AIza|ya29)[-_A-Za-z0-9.]{8,}\b/g, '[已遮蔽]')
    .replace(/\bBearer\s+[A-Za-z0-9._\-+/=]{8,}/gi, 'Bearer [已遮蔽]')
    .replace(
      /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|token|password|passwd|secret|client[_-]?secret|authorization|x-api-key)\b\s*[:=]\s*\S+/gi,
      '$1=[已遮蔽]',
    )
    .replace(/\b[A-Za-z0-9_\-]{32,}\b/g, '[已遮蔽]');
}

function load(): DiagEntry[] {
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(STORE_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw) as unknown;
    if (!Array.isArray(arr)) {
      backupCorruptValue(STORE_KEY, raw);
      return [];
    }
    // 讀回來再遮蔽一次：舊版寫入時沒擋住的格式，匯出前也要擋住
    return (arr as DiagEntry[]).map((e) => ({
      ...e,
      message: redactSecrets(String(e?.message ?? '')),
      ...(e?.meta
        ? {
            meta: Object.fromEntries(
              Object.entries(e.meta).map(([k, v]) => [
                k,
                typeof v === 'string' ? redactSecrets(v) : v,
              ]),
            ),
          }
        : {}),
    }));
  } catch {
    if (raw) backupCorruptValue(STORE_KEY, raw);
    return [];
  }
}

function save(entries: DiagEntry[]): void {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(entries.slice(-MAX_ENTRIES)));
  } catch {
    /* 存不下就算了，診斷不能影響主流程 */
  }
}

/** 記錄一筆診斷。category 未給時用 classifyError 從 message 推斷。 */
export function recordDiag(input: {
  category?: AppErrorCategory;
  source: string;
  message: string;
  meta?: Record<string, string | number | boolean>;
}): void {
  try {
    const category = input.category ?? classifyError(input.message).category;
    const meta: Record<string, string | number | boolean> | undefined = input.meta
      ? Object.fromEntries(
          Object.entries(input.meta).map(([k, v]) => [k, typeof v === 'string' ? redactSecrets(v) : v]),
        )
      : undefined;
    const entry: DiagEntry = {
      t: Date.now(),
      category,
      source: input.source,
      message: redactSecrets(String(input.message)).slice(0, MAX_MESSAGE),
      ...(meta ? { meta } : {}),
    };
    const entries = load();
    entries.push(entry);
    save(entries);
  } catch {
    /* 診斷寫入失敗不可拋錯 */
  }
}

/** 記錄一個錯誤物件（自動分類＋遮蔽），回傳分類結果供呼叫端參考。 */
export function recordError(
  source: string,
  err: unknown,
  hint?: AppErrorCategory,
  extraMeta?: Record<string, string | number | boolean>,
) {
  const c = classifyError(err, hint);
  recordDiag({
    category: c.category,
    source,
    message: c.message,
    meta: {
      ...(c.status !== undefined ? { status: c.status, retryable: c.retryable } : { retryable: c.retryable }),
      ...(extraMeta ?? {}),
    },
  });
  return c;
}

export function listDiag(): DiagEntry[] {
  return load();
}

/** 依分類計數彙總（回答「最近都卡在哪一類」） */
export function diagSummary(): Record<AppErrorCategory, number> {
  const out = {
    auth: 0, rate_limit: 0, timeout: 0, network: 0, parse: 0,
    tool: 0, native: 0, user_cancel: 0, billing: 0, unknown: 0,
  } as Record<AppErrorCategory, number>;
  for (const e of load()) {
    if (e.category in out) out[e.category] += 1;
  }
  return out;
}

/** 匯出 JSON 字串（已遮蔽，可貼給開發者看） */
export function exportDiagJson(): string {
  // 匯出前整份再遮蔽一次（load 已逐筆遮蔽，這裡擋 meta key 名稱等漏網格式）
  return redactSecrets(
    JSON.stringify({ exportedAt: new Date().toISOString(), summary: diagSummary(), entries: load() }, null, 2),
  );
}

export function clearDiag(): void {
  try {
    localStorage.removeItem(STORE_KEY);
  } catch {
    /* ignore */
  }
}

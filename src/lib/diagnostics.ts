// 本機診斷環形緩衝（強化階段 1：可觀測性）。
// 只存在手機 localStorage，不上傳；寫入失敗一律吞掉，絕不影響主流程。
// 寫入前自動遮蔽疑似 API key / token / password 的字串。

import { classifyError, type AppErrorCategory } from './appError';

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

/** 遮蔽疑似金鑰/權杖/密碼，避免診斷匯出時外洩 */
export function redactSecrets(text: string): string {
  return text
    .replace(/\b(sk|pk|rk|ghp|gho|github_pat|xox[baprs]|AIza|ya29)[-_A-Za-z0-9.]{8,}\b/g, '[已遮蔽]')
    .replace(/\bBearer\s+[A-Za-z0-9._\-+/=]{8,}/gi, 'Bearer [已遮蔽]')
    .replace(/\b(api[_-]?key|access[_-]?token|token|password|passwd|secret|authorization)\b\s*[:=]\s*\S+/gi, '$1=[已遮蔽]')
    .replace(/\b[A-Za-z0-9_\-]{32,}\b/g, '[已遮蔽]');
}

function load(): DiagEntry[] {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw) as unknown;
    return Array.isArray(arr) ? (arr as DiagEntry[]) : [];
  } catch {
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
  return JSON.stringify({ exportedAt: new Date().toISOString(), summary: diagSummary(), entries: load() }, null, 2);
}

export function clearDiag(): void {
  try {
    localStorage.removeItem(STORE_KEY);
  } catch {
    /* ignore */
  }
}

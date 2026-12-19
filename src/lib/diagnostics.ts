// 本機診斷環形緩衝（強化階段 1：可觀測性）。
// 只存在手機 localStorage，不上傳；寫入失敗一律吞掉，絕不影響主流程。
// 寫入前自動遮蔽疑似 API key / token / password 的字串。

import { classifyError, type AppErrorCategory } from './appError.ts';
import { backupCorruptValue } from './storageCore.ts';
import { redactSecretText } from './secretPatterns.ts';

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

/** 遮蔽疑似金鑰/權杖/密碼（共用 secretPatterns，含通用長 token） */
export function redactSecrets(text: string): string {
  return redactSecretText(String(text ?? ''), { genericLongToken: true }).text;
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

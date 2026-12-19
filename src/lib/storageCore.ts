// 本機 store 共用小工具（v0.50.89）：損壞資料先備份再當空的、
// save 回傳 boolean 讓呼叫端（遷移／還原）能檢查寫入是否真的成功。

/**
 * 把損壞的原始字串存到 `<key>_corrupt`（只留最近一份、相同內容不重寫），
 * 之後 store 才可以安全地以空資料繼續，不會把唯一一份原始資料洗掉。
 */
export function backupCorruptValue(key: string, raw: string): boolean {
  try {
    const backupKey = key + '_corrupt';
    if (localStorage.getItem(backupKey) === raw) return true;
    localStorage.setItem(backupKey, raw.slice(0, 500_000));
    return true;
  } catch {
    return false;
  }
}

/** 讀 localStorage JSON 陣列；損壞／非陣列先備份 _corrupt 再回 [] */
export function loadJsonArray(key: string): unknown[] {
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(key);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) {
      backupCorruptValue(key, raw);
      return [];
    }
    return parsed;
  } catch {
    if (raw) backupCorruptValue(key, raw);
    return [];
  }
}

/** 寫 localStorage，回傳是否成功 */
export function saveJsonValue(key: string, value: unknown): boolean {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

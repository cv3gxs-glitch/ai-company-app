// 共用小工具（v0.50.92 清理批次）：sleep／makeId／stripDataUrl／本地日期加減
// 以前各模組各寫一份，行為細節還不一致（取消錯誤型別、id 格式），統一在這裡。
import { makeAbortError } from './appError.ts';

/** 可取消的 sleep：signal abort 時 reject AbortError（與全 App 取消判定一致） */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(makeAbortError());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, Math.max(0, ms));
    const onAbort = () => {
      clearTimeout(timer);
      reject(makeAbortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

let idSeq = 0;
/** 本地唯一 id：prefix + 時間 + 序號 + 隨機，同毫秒大量產生也不撞 */
export function makeId(prefix = ''): string {
  idSeq = (idSeq + 1) % 0xffffff;
  return (
    prefix +
    Date.now().toString(36) +
    idSeq.toString(36) +
    Math.random().toString(36).slice(2, 8)
  );
}

/** dataURL 去掉檔頭，只留 base64 本體（原生端只要純 base64）；非 dataURL 原樣回 */
export function stripDataUrl(s: string): string {
  if (!s.startsWith('data:')) return s;
  const i = s.indexOf(',');
  return i >= 0 ? s.slice(i + 1) : s;
}

/**
 * 本地日期加減天數（DST 安全）：用年月日欄位進位，不用 +86400000ms，
 * 夏令時間切換日（23/25 小時）也不會偏到前後一天的凌晨。
 */
export function addDaysLocal(at: number, days: number): number {
  const d = new Date(at);
  return new Date(
    d.getFullYear(),
    d.getMonth(),
    d.getDate() + days,
    d.getHours(),
    d.getMinutes(),
    d.getSeconds(),
    d.getMilliseconds(),
  ).getTime();
}

/** 本地某日 00:00（DST 安全的 dayStart） */
export function startOfDayLocal(at: number): number {
  const d = new Date(at);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

/** Set 容量上限：超過就丟最舊的（插入序），避免無界成長 */
export function capSet<T>(set: Set<T>, max: number): void {
  while (set.size > max) {
    const first = set.values().next();
    if (first.done) break;
    set.delete(first.value);
  }
}

/** Map 容量上限：超過就丟最舊的（插入序） */
export function capMap<K, V>(map: Map<K, V>, max: number): void {
  while (map.size > max) {
    const first = map.keys().next();
    if (first.done) break;
    map.delete(first.value);
  }
}

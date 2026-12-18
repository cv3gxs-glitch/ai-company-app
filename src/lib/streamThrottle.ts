// 串流渲染節流（強化階段 5）：token 更新合併成約每 intervalMs 一次畫面更新。
// leading + trailing：第一筆立刻畫，間隔內的後續更新只留最新值，
// 間隔到時由 timer 補畫（trailing flush），不會像舊的「太密就丟掉」那樣
// 把暫停前的最後一段文字漏掉。flush() 立刻畫出待畫的最新值；
// cancel() 丟掉待畫值並清 timer，避免任務結束／取消後舊文字又被畫回來。

export interface StreamThrottle<T> {
  push: (value: T) => void;
  flush: () => void;
  cancel: () => void;
}

export function createStreamThrottle<T>(
  apply: (value: T) => void,
  intervalMs = 50,
  // 回傳 true 時不節流、立刻畫（例如 CEO 文字一次長了 24 字以上）
  bypass?: (prev: T | undefined, next: T) => boolean,
): StreamThrottle<T> {
  let lastAt = 0;
  let lastValue: T | undefined;
  let pending: T | undefined;
  let hasPending = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const paint = (value: T) => {
    lastAt = Date.now();
    lastValue = value;
    pending = undefined;
    hasPending = false;
    apply(value);
  };

  const push = (value: T) => {
    const now = Date.now();
    if (lastAt === 0 || now - lastAt >= intervalMs || (bypass && bypass(lastValue, value))) {
      clearTimer();
      paint(value);
      return;
    }
    pending = value;
    hasPending = true;
    if (timer === null) {
      timer = setTimeout(() => {
        timer = null;
        if (hasPending) paint(pending as T);
      }, intervalMs - (now - lastAt));
    }
  };

  const flush = () => {
    clearTimer();
    if (hasPending) paint(pending as T);
  };

  const cancel = () => {
    clearTimer();
    pending = undefined;
    hasPending = false;
  };

  return { push, flush, cancel };
}

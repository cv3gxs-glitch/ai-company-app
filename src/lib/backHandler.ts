/** 各頁的浮層（看圖、紀錄面板、設定抽屜）註冊關閉動作；按 Android 返回鍵時先關最上層的 */
type BackFn = () => boolean;
const stack: BackFn[] = [];

export function pushBackHandler(fn: BackFn): () => void {
  stack.push(fn);
  return () => {
    const i = stack.indexOf(fn);
    if (i >= 0) stack.splice(i, 1);
  };
}

export function handleAppBack(): boolean {
  for (let i = stack.length - 1; i >= 0; i--) {
    try {
      if (stack[i]()) return true;
    } catch {
      /* 這個浮層關不掉就試下一個 */
    }
  }
  return false;
}

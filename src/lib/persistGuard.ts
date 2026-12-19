// 同步套用期間暫停 in-memory store 的 persist（v0.50.89）：
// 還原把新資料寫進 Preferences/localStorage 後，chat/ceo/browser 等
// 模組層 state 若還拿著舊資料，下一次 persist 就會把還原結果蓋回去。
// encryptedSync 套用前 pause、套用後 rehydrate 全部 store 再 resume；
// 暫停期間的 persist 直接丟棄（rehydrate 後以還原結果為準）。

let pauseDepth = 0;

export function isPersistPaused(): boolean {
  return pauseDepth > 0;
}

/** 暫停 persist，回傳 resume 函式（可巢狀，全部 resume 才恢復） */
export function pausePersist(): () => void {
  pauseDepth += 1;
  let resumed = false;
  return () => {
    if (resumed) return;
    resumed = true;
    pauseDepth = Math.max(0, pauseDepth - 1);
  };
}

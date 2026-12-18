// 地端引擎鎖（強化階段 3）：重型地端工具（地端聊天、生圖、生影片、放大、
// OCR、翻譯、語音、聲音克隆、會議摘要）共用同一把鎖序列化執行，
// 避免兩個引擎同時載入模型互相搶記憶體（例如並行唯讀批次裡的 local_chat，
// 或助理任務與 CEO 任務同時跑地端工具）。
// FIFO 排隊；等待中被取消（signal abort）就離開隊列、不執行，
// 並拋出全 App 共用的取消錯誤（appError.makeAbortError，分類 user_cancel）。
// 執行中的取消由工具本身處理。
//
// 鎖覆蓋評估（強化清理批次 2，2026-12-18）：
// - 已入鎖：ChatPage 放大／OCR／翻譯／地端生圖（階段 4）、問紀錄 RAG
//   （向量搜尋＋地端回答，補停止鍵）、ZipVoice 朗讀合成（停止鍵可取消等鎖）。
// - 不入鎖：生影片／圖片動畫——原生背景任務，有自己的進度事件、cancelVideo
//   取消與切頁重掛語意；JS 鎖等候期間畫面會顯示「生成中」但原生還沒開始，
//   停止鍵也取消不到等鎖，硬套會改掉背景進度／取消語意，故維持原樣。
// - 不入鎖：系統語音朗讀（輕量原生播放）、即時聽譯／聽寫（串流互動）、
//   會議摘要與圓桌（原生非同步任務，自有取消）、VoiceClonePanel 生成
//   （無停止鍵，等鎖會變成無聲久等；要入鎖先補取消 UI）。

import { makeAbortError } from './appError';

interface Waiter {
  grant: () => void;
}

let locked = false;
const queue: Waiter[] = [];

/** 目前是否有人在用引擎或排隊（診斷/測試用） */
export function engineBusy(): boolean {
  return locked || queue.length > 0;
}

export async function withEngineLock<T>(
  fn: () => Promise<T>,
  opts?: { signal?: AbortSignal; onWait?: () => void },
): Promise<T> {
  const signal = opts?.signal;
  if (signal?.aborted) throw makeAbortError();
  if (locked) {
    opts?.onWait?.();
    await new Promise<void>((resolve, reject) => {
      const waiter: Waiter = {
        grant: () => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        },
      };
      const onAbort = () => {
        const i = queue.indexOf(waiter);
        if (i >= 0) queue.splice(i, 1);
        reject(makeAbortError());
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      queue.push(waiter);
    });
    // 被授權時鎖已直接交接（locked 維持 true），不用再搶
  } else {
    locked = true;
  }
  try {
    return await fn();
  } finally {
    const next = queue.shift();
    if (next) {
      next.grant();
    } else {
      locked = false;
    }
  }
}

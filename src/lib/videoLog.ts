import { Preferences } from '@capacitor/preferences';

/**
 * 影片生成紀錄：每跑一次（生影片、快速測試、後端對照的每一輪）就記一筆。
 *
 * 為什麼要另外存一份：生影片是手機原生層在跑，閃退、被系統砍掉、
 * 或使用者切到別頁把畫面重掛時，聊天頁上的狀態都會消失。
 * 這份紀錄存在本機，重開 App 還看得到「上一次跑到哪裡、成功還失敗」。
 */
const VIDEO_LOG_KEY = 'ai_company_video_log_v1';
const MAX_ENTRIES = 30;

export interface VideoLogEntry {
  /** 開始時間（毫秒） */
  at: number;
  /** 哪一種：生影片、快速測試、後端對照 · CPU… */
  kind: string;
  backend: string;
  size: string;
  frames: number;
  steps: number;
  ok: boolean;
  /** 花了幾秒（失敗時 0） */
  seconds: number;
  message: string;
}

export async function loadVideoLog(): Promise<VideoLogEntry[]> {
  try {
    const r = await Preferences.get({ key: VIDEO_LOG_KEY });
    if (!r.value) return [];
    const parsed = JSON.parse(r.value) as VideoLogEntry[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export async function addVideoLog(entry: VideoLogEntry): Promise<void> {
  try {
    const all = await loadVideoLog();
    const next = [entry, ...all].slice(0, MAX_ENTRIES);
    await Preferences.set({ key: VIDEO_LOG_KEY, value: JSON.stringify(next) });
  } catch {
    // 紀錄寫不進去不影響生成
  }
}

export async function clearVideoLog(): Promise<void> {
  try {
    await Preferences.remove({ key: VIDEO_LOG_KEY });
  } catch {
    // 同上
  }
}

/** 一行顯示：時間、種類、後端、參數、結果 */
export function formatVideoLogEntry(e: VideoLogEntry): string {
  const when = new Date(e.at).toLocaleString();
  const result = e.ok ? '✅ 成功 ' + Math.round(e.seconds) + ' 秒' : '❌ 失敗 ' + (e.message || '');
  return when + ' · ' + e.kind + ' · ' + e.backend + ' · ' + e.size + '、' + e.frames + ' 幀、' + e.steps + ' 步 · ' + result;
}

import { Preferences } from '@capacitor/preferences';

/**
 * 影片生成紀錄：每跑一次（生影片、快速測試、後端對照的每一輪）就記一筆。
 *
 * 為什麼要另外存一份：生影片是手機原生層在跑，閃退、被系統砍掉、
 * 或使用者切到別頁把畫面重掛時，聊天頁上的狀態都會消失。
 * 這份紀錄存在本機，重開 App 還看得到「上一次跑到哪裡、成功還失敗」。
 *
 * 0.50.0 起加入「進行中」狀態：開始前先寫一筆 status='running'，
 * 若 App 被系統殺掉、下次打開還停在 running，會自動改成「已中斷」並附上最後進度。
 */
const VIDEO_LOG_KEY = 'ai_company_video_log_v1';
const MAX_ENTRIES = 30;

export type VideoLogStatus = 'running' | 'done' | 'failed' | 'interrupted' | 'stopped';

export interface VideoLogEntry {
  /** 這一輪的識別碼（更新同一筆用） */
  id?: string;
  /** 開始時間（毫秒） */
  at: number;
  /** 最後更新時間（毫秒） */
  updatedAt?: number;
  /** 哪一種：生影片、快速測試、後端對照 · CPU… */
  kind: string;
  backend: string;
  size: string;
  frames: number;
  steps: number;
  ok: boolean;
  /** 執行狀態（舊版紀錄沒有，由 ok 推得） */
  status?: VideoLogStatus;
  /** 最後看到的階段名稱與步數（中斷時診斷用） */
  stage?: string;
  step?: string;
  /** 錯誤或附加細節 */
  detail?: string;
  /** 花了幾秒（失敗時 0） */
  seconds: number;
  message: string;
}

function normalize(e: VideoLogEntry): VideoLogEntry {
  const status: VideoLogStatus = e.status || (e.ok ? 'done' : 'failed');
  // 舊版紀錄沒有 id：用開始時間產生固定 id，進行中的舊紀錄才標得到「已中斷」
  const id = e.id || 'legacy_' + e.at + '_' + (e.kind || '');
  return { ...e, status, id };
}

export async function loadVideoLog(): Promise<VideoLogEntry[]> {
  try {
    const r = await Preferences.get({ key: VIDEO_LOG_KEY });
    if (!r.value) return [];
    const parsed = JSON.parse(r.value) as VideoLogEntry[];
    return Array.isArray(parsed) ? parsed.map(normalize) : [];
  } catch {
    return [];
  }
}

export async function addVideoLog(entry: VideoLogEntry): Promise<void> {
  try {
    const all = await loadVideoLog();
    const next = [normalize(entry), ...all].slice(0, MAX_ENTRIES);
    await Preferences.set({ key: VIDEO_LOG_KEY, value: JSON.stringify(next) });
  } catch {
    // 紀錄寫不進去不影響生成
  }
}

/** 更新同一筆生成紀錄（進行中 -> 完成／失敗／中斷，或更新進度）。 */
export async function updateVideoLog(id: string, patch: Partial<VideoLogEntry>): Promise<void> {
  try {
    const all = await loadVideoLog();
    let hit = false;
    const next = all.map((e) => {
      if (e.id !== id) return e;
      hit = true;
      return normalize({ ...e, ...patch, id, updatedAt: Date.now() });
    });
    if (!hit) return;
    await Preferences.set({ key: VIDEO_LOG_KEY, value: JSON.stringify(next) });
  } catch {
    // 同上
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
  const status = e.status || (e.ok ? 'done' : 'failed');
  let result: string;
  if (status === 'running') {
    result = '⏳ 進行中 · ' + (e.stage ? e.stage + (e.step ? '（' + e.step + '）' : '') : '準備中');
  } else if (status === 'interrupted') {
    result = '⚠ 已中斷（沒有正常結束，可能是 App 被系統中止或當掉）' + (e.message ? ' · ' + e.message : '');
  } else if (status === 'stopped') {
    result = '⏹ 已停止' + (e.message ? ' · ' + e.message : '');
  } else if (e.ok) {
    result = '✅ 成功 ' + Math.round(e.seconds) + ' 秒';
  } else {
    result = '❌ 失敗 ' + (e.message || '');
  }
  return when + ' · ' + e.kind + ' · ' + e.backend + ' · ' + e.size + '、' + e.frames + ' 幀、' + e.steps + ' 步 · ' + result;
}

export function isVideoLogBusy(e: VideoLogEntry): boolean {
  return (e.status || (e.ok ? 'done' : 'failed')) === 'running';
}

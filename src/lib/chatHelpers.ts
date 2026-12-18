// 對談頁純 helper（強化階段 5：自 ChatPage 逐字抽出，邏輯未改）：
// 生圖供應商判斷、工具標籤對照、影片後端／NPU 環境設定組裝。

import { getModelSetting } from './modelPrefs';
import type { ToolName } from './router';
import type { KeyEntry } from './store';

export type GenProvider = 'agnes' | 'gemini' | 'other' | 'none';

export function providerOf(entry: KeyEntry | null): GenProvider {
  if (!entry) return 'none';
  if (entry.provider === 'agnes') return 'agnes';
  if (entry.provider === 'gemini') return 'gemini';
  return 'other';
}

export const TOOL_VIA: Record<ToolName, string> = {
  upscale: 'via_up',
  translate: 'via_translate',
  listen: 'via_listen',
  genimage: 'via_genimage',
};

/** 工具跑起來時頂欄要提的標籤：沒列到的就不提名字，只顯示已跑時間 */
export const BUSY_LABEL: Record<string, string> = {
  ocr: 'via_ocr',
  rag: 'via_rag',
  upscale: 'via_up',
  translate: 'via_translate',
  'gen-cloud': 'via_genimage',
  'gen-local': 'via_localimage',
  video: 'via_video',
  anim: 'via_video',
  search: 'via_web',
};

/** 把毫秒寫成「分:秒」，生成中的「已跑」用 */
export function fmtElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
}

/**
 * 「運算後端」設定值 → 引擎吃的 backend 字串。
 * 自動＝CPU：這台手機實測 NPU 極慢（37 分鐘才 3/4 步）、Vulkan 不支援這顆影片模型，
 * 所以預設先走 CPU；要試其他後端在設定裡手動切。
 */
export function backendOf(choice: string): string {
  if (choice === 'HTP（NPU）') return 'HTP0,te=cpu,vae=cpu';
  if (choice === 'Vulkan（GPU）') return 'vulkan0,te=cpu';
  return 'cpu';
}

/** 後端名稱，顯示在狀態列與對照結果用 */
export function backendLabel(choice: string): string {
  if (choice === 'HTP（NPU）') return 'HTP（NPU）';
  if (choice === 'Vulkan（GPU）') return 'Vulkan（GPU）';
  if (choice === 'CPU') return 'CPU';
  return '自動（CPU）';
}

/** 原生端回報「最後真正跑完」的後端字串 → 顯示名稱；失敗退過也能看出實際用哪個 */
export function backendActualLabel(actual: string | undefined, choice: string): string {
  if (!actual) return backendLabel(choice);
  if (actual === 'cpu') return 'CPU';
  if (actual.startsWith('vulkan')) return 'Vulkan（GPU）';
  if (actual.startsWith('HTP')) return 'HTP（NPU）';
  return backendLabel(choice);
}

/** 各階段秒數，寫進影片紀錄；優化前後就看這行 */
export function phaseText(p?: { load?: number; prep?: number; sample?: number; encode?: number; text?: number; vae?: number }): string {
  if (!p) return '';
  const parts: string[] = [];
  if (p.text) parts.push('提示詞編碼 ' + p.text + ' 秒');
  if (p.vae) parts.push('VAE 解碼 ' + p.vae + ' 秒');
  if (p.sample) parts.push('去噪 ' + p.sample + ' 秒');
  if (p.load) parts.push('載入 ' + p.load + ' 秒');
  if (p.prep) parts.push('收尾 ' + p.prep + ' 秒');
  if (p.encode) parts.push('影片編碼 ' + p.encode + ' 秒');
  return parts.length ? '（' + parts.join('・') + '）' : '';
}

/**
 * NPU 診斷用的引擎環境變數。每次都送整組，避免上一次的設定殘留。
 * MBUF 的 total 只是回報給記憶體規劃用；沒設時引擎會看到 0，
 * 把模型權重全擺回 CPU，跟 DGL 指定的 HTP 後端互相矛盾。
 */
export function npuEnvOf(repack: string, batch: string, mbuf: string, vmem: string, mmap: string): string {
  return [
    'GGML_HEXAGON_MBUF=' + (mbuf || '2048,2048,6144'),
    'GGML_HEXAGON_RT_REPACK=' + (repack === '關' ? '0' : '1'),
    'GGML_HEXAGON_OPBATCH=' + (batch || '2048'),
    'GGML_HEXAGON_VMEM=' + (vmem && vmem !== '預設' ? vmem : '3200'),
    // 1＝模型檔直接映射，不在記憶體裡再複製一份
    'SD_ENABLE_MMAP=' + (mmap === '開' ? '1' : '0'),
  ].join(';');
}

/** flash attention 的模組指定：相容模式＝除了文字編碼器外都關掉 */
export function attnOf(v: string): string {
  return v === '相容模式（關閉）' ? 'auto,te=off' : '';
}

/**
 * 生影片與圖片動畫共用的後端設定：後端、執行緒、注意力、加速環境變數一次讀齊。
 * 四個入口（正式、快速、後端對照、圖片動畫）都走這裡，改一處就全部一致。
 */
export async function wanRunConfig(
  id: 'wan13b' | 'wanvace',
): Promise<{ backend: string; threads: number; attn: string; env: string }> {
  const [backend, threadsRaw, attnRaw, repack, batch, mbuf, vmem, mmap] = await Promise.all([
    getModelSetting(id, 'backend', '自動'),
    getModelSetting(id, 'threads', '6'),
    getModelSetting(id, 'attn', '預設'),
    getModelSetting(id, 'repack', '關'),
    getModelSetting(id, 'opbatch', '2048'),
    getModelSetting(id, 'mbuf', '2048,2048,6144'),
    getModelSetting(id, 'vmem', '預設'),
    getModelSetting(id, 'mmap', '開'),
  ]);
  return {
    backend,
    threads: Number(threadsRaw) || 6,
    attn: attnOf(attnRaw),
    env: npuEnvOf(repack, batch, mbuf, vmem, mmap),
  };
}

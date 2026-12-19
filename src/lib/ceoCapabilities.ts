// CEO 的全能力註冊表：列出 App 裡所有雲端模型、地端模型與工具，
// 每個任務開始前檢查一次哪些現在可用，附進系統提示給 CEO 決定怎麼調度。

import { isNative, LocalModel } from './native';
import { keyImage, keyPurposes, keyVision, loadFinmind, type AppSettings, type KeyEntry } from './store';
import { TOOL_NAMES } from './toolRegistry';

export interface CapabilityEntry {
  id: string;
  name: string;
  category: 'cloud' | 'local' | 'tool';
  description: string;
  heavy?: boolean;
}

export interface CapSnapshot {
  native: boolean;
  online: boolean;
  hasFinmind: boolean;
  cloudKeys: Array<{ id: string; label: string; model: string; vision: boolean; image: boolean; purposes: string[] }>;
  localModels: Array<{ id: string; name: string; downloaded: boolean }>;
}

export async function snapshotCapabilities(keys: KeyEntry[], settings: AppSettings): Promise<CapSnapshot> {
  const online = typeof navigator === 'undefined' ? true : navigator.onLine !== false;
  const native = isNative();
  let localModels: Array<{ id: string; name: string; downloaded: boolean }> = [];
  if (native) {
    try {
      const r = await LocalModel.listModels();
      localModels = (r.models || []).map((m) => ({
        id: m.id,
        name: m.name,
        downloaded: !!m.downloaded,
      }));
    } catch {
      localModels = [];
    }
  }
  let hasFinmind = false;
  try {
    hasFinmind = !!(await loadFinmind());
  } catch {
    hasFinmind = false;
  }
  const cloudKeys = keys
    .filter((k) => !!k.apiKey && !!k.baseUrl && !!k.model && !k.paidIsolated)
    .map((k) => ({
      id: k.id,
      label: k.label || k.model,
      model: k.model,
      vision: keyVision(k),
      image: keyImage(k),
      purposes: keyPurposes(k),
    }));
  void settings;
  return { native, online, hasFinmind, cloudKeys, localModels };
}

export function formatCapabilitySnapshot(s: CapSnapshot): string {
  const lines: string[] = [];
  lines.push('【目前可用能力】（每次任務開始檢查，只能宣告可用的；不能用的要跟使用者說明怎麼開啟）');
  lines.push('環境：' + (s.native ? '手機 App（原生功能可用）' : '網頁環境（地端模型與原生功能不可用）') + '，' + (s.online ? '有連網' : '目前離線'));
  if (s.cloudKeys.length === 0) {
    lines.push('雲端模型：沒有設定任何金鑰（只能提示使用者到「設定」新增）');
  } else {
    lines.push(
      '雲端模型（可用，用 ask_model 的 model 參數填 label 指定，例如 "' + s.cloudKeys[0].label + '"）：',
    );
    for (const k of s.cloudKeys) {
      const tags: string[] = ['用途:' + (k.purposes.join('/') || '非文字')];
      if (k.vision) tags.push('可看圖');
      if (k.image) tags.push('可生圖');
      lines.push('- ' + k.label + '（' + k.model + (tags.length ? '，' + tags.join('、') : '') + '）');
    }
  }
  if (!s.native) {
    lines.push('地端模型：只有手機 App 裡能用（目前不是手機環境）。');
  } else if (s.localModels.length === 0) {
    lines.push('地端模型：查不到清單。');
  } else {
    const ready = s.localModels.filter((m) => m.downloaded).map((m) => m.name);
    const missing = s.localModels.filter((m) => !m.downloaded).map((m) => m.name);
    lines.push('地端模型已下載：' + (ready.length ? ready.join('、') : '（無）'));
    lines.push('地端模型未下載：' + (missing.length ? missing.join('、') : '（無）'));
  }
  lines.push('財經資料（FinMind）：' + (s.hasFinmind ? '有設定 token，stock_data/圓桌/聊天可用' : '沒有設定 token（仍可抓，額度較低）'));
  lines.push('內建工具（toolRegistry）：' + TOOL_NAMES.join('、'));
  return lines.join('\n');
}

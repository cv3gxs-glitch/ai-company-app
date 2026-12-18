// CEO 的全能力註冊表：列出 App 裡所有雲端模型、地端模型與工具，
// 每個任務開始前檢查一次哪些現在可用，附進系統提示給 CEO 決定怎麼調度。

import { isNative, LocalModel } from './native';
import { keyImage, keyPurposes, keyVision, loadFinmind, type AppSettings, type KeyEntry } from './store';

export interface CapabilityEntry {
  id: string;
  name: string;
  category: 'cloud' | 'local' | 'tool';
  description: string;
  heavy?: boolean;
}

export const CAPABILITY_CATALOG: CapabilityEntry[] = [
  { id: 'cloud_chat', name: '雲端模型聊天／推理', category: 'cloud', description: '所有已設定金鑰的模型（寫程式、規劃、分析、看圖）' },
  { id: 'cloud_image', name: '雲端生圖', category: 'cloud', description: '用有生圖能力的金鑰生成圖片' },
  { id: 'local_llm', name: '地端 Gemma 4 E2B', category: 'local', description: '離線文字問答與看圖，可當圓桌成員' },
  { id: 'local_image', name: '地端 iris-3b 生圖', category: 'local', description: '完全離線生圖（768×768）' },
  { id: 'local_upscale', name: '地端 4x-UltraSharp', category: 'local', description: '把圖片放大 4 倍' },
  { id: 'local_ocr', name: '地端 OCR（PP-OCRv5／ML Kit）', category: 'local', description: '辨識圖片裡的文字' },
  { id: 'local_translate', name: '離線翻譯', category: 'local', description: '文字翻譯成指定語言，不用連網' },
  { id: 'local_tts', name: '語音合成', category: 'local', description: '系統 TTS 朗讀或存成語音檔' },
  { id: 'local_voiceclone', name: 'ZipVoice 聲音克隆', category: 'local', description: '用使用者設定的參考聲音念文字' },
  { id: 'local_video', name: '地端 Wan 2.1 生影片', category: 'local', description: '文字生成無聲短片（很慢）', heavy: true },
  { id: 'local_imagevideo', name: '地端圖片動畫 VACE', category: 'local', description: '把一張圖變成短片（很慢）', heavy: true },
  { id: 'local_live', name: 'SenseVoice 即時聽譯', category: 'local', description: '麥克風收音即時轉文字與翻譯' },
  { id: 'local_summary', name: '會議摘要', category: 'local', description: '選音檔轉文字並用地端模型摘要（很慢）', heavy: true },
  { id: 'local_rag', name: '紀錄語意搜尋（EmbeddingGemma）', category: 'local', description: '搜尋與新增 App 內的紀錄' },
  { id: 'local_manage', name: '地端模型管理', category: 'local', description: '查下載狀態、可用模型、下載缺少的模型', heavy: true },
  { id: 'web_search', name: '上網搜尋與讀網頁', category: 'tool', description: '查即時資料、抓網頁正文、找圖片' },
  { id: 'ask_model', name: '指定模型回答／交叉檢查', category: 'cloud', description: '叫某一顆雲端或地端模型回答子問題或檢查答案' },
  { id: 'roundtable', name: '多 AI 圓桌討論', category: 'tool', description: '多顆模型＋資料研究一起討論出結論', heavy: true },
  { id: 'artifacts', name: '產物串接', category: 'tool', description: '上一步生成的圖、音訊、文字可帶進下一個工具' },
];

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
  lines.push('內建工具：web_search、web_fetch、image_search、generate_image、generate_image_local、upscale_image、ocr_image、translate_text、text_to_speech、speak_text、voice_clone、rag_search、rag_add、roundtable、generate_video、image_to_video、live_translate、meeting_summary、ask_model、local_chat、capability_status、model_status、model_memory、download_model、remember');
  return lines.join('\n');
}

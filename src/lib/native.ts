import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import type { DetectionBox } from './visionCore';

export type { DetectionBox };

export interface DiagnoseResult {
  platform: string;
  osVersion: string;
  deviceModel: string;
  totalMemMb: number;
  availMemMb: number;
  cores: number;
  litertAvailable: boolean;
  litertVersion: string;
  message: string;
}

export interface ModelInfo {
  id: string;
  name: string;
  kind: string;
  bytes: number;
  hasSource: boolean;
  downloaded: boolean;
  downloadedBytes: number;
  /** 還需要下載的位元組（共用檔已存在就不算） */
  missingBytes?: number;
  version?: number;
  installedVersion?: number;
}

export interface DownloadProgress {
  id: string;
  file?: string;
  percent: number;
  doneBytes: number;
  totalBytes: number;
  retry?: number;
  message?: string;
  /** 目前下載速度（KB/s） */
  speed?: number;
}

export interface RoundtableFact {
  no: string;
  text: string;
  src: string;
  date: string;
  /** 原文網址；FinMind／Yahoo 這類沒有網址的來源不會有 */
  url?: string;
}

export interface RoundtableTurn {
  stage: string;
  role: string;
  text: string;
  model?: string;
  at?: number;
}

/** 一場討論翻成某個語系後的內容（資料順序跟原文一致） */
export interface RoundtableTranslation {
  verdict?: string;
  researchText?: string;
  facts?: string[];
  turns?: string[];
}

export interface RoundtableTask {
  id: string;
  topic: string;
  mode: string;
  state: string;
  step: string;
  progress: number;
  web?: boolean;
  turns?: RoundtableTurn[];
  verdict?: string;
  error?: string;
  stopReason?: string;
  evidence?: string;
  /** 產出時的介面語系（目前固定 zh-Hant） */
  lang?: string;
  /** 這次顯示用的語系與該語系的翻譯內容 */
  viewLang?: string;
  translation?: RoundtableTranslation;
  translations?: Record<string, RoundtableTranslation>;
  research?: {
    facts?: RoundtableFact[];
    sources?: RoundtableFact[];
    text?: string;
    /** 畫面顯示的乾淨卡片（不含來源與編號） */
    card?: string;
    symbol?: string;
    topicType?: string;
    specialist?: string;
  };
  /** 原生 meta 實際欄位（RoundtableEngine 寫入）：roleNames/chairModel 在 meta 不在 research */
  meta?: {
    calls?: number;
    swaps?: number;
    sources?: number;
    elapsedSec?: number;
    topicType?: string;
    specialist?: string;
    roleNames?: string[];
    chairModel?: string;
    swapLog?: Array<{ at?: number; stage?: string; model?: string; error?: string }>;
    verdictFallback?: string;
  };
  preset?: string;
  chairModelId?: string;
  useLocal?: boolean;
  createdAt?: number;
  updatedAt?: number;
  finishedAt?: number;
}

export interface RoundtableRow {
  id: string;
  topic: string;
  mode: string;
  state: string;
  createdAt: number;
  updatedAt: number;
  turns: number;
  calls: number;
  sources: number;
}

export interface NeWebPayResult {
  paid: boolean;
  orderNo: string;
  amt: number;
  plan: 'month' | 'year' | string;
  days: number;
  tradeNo?: string;
  payTime?: string;
  message: string;
}

export interface LiveStatus {
  modelReady: boolean;
  /** SenseVoice 模型檔在不在 */
  sensevoiceReady?: boolean;
  micReady: boolean;
  running: boolean;
}

export interface LiveSession {
  ok: boolean;
  engine?: string;
  sessionId?: string;
}

export interface TranscriptLine {
  t: number;
  text: string;
  tr: string;
  /** 講者分離後才有：結束時間（毫秒） */
  endMs?: number;
  /** 講者編號（cluster id） */
  speaker?: number;
  /** 顯示名（聲紋對到就是註冊名，否則 講者1…；可在紀錄頁改） */
  speakerName?: string;
}

/** 一場會議裡的一位講者 */
export interface SpeakerInfo {
  speaker: number;
  name: string;
  /** 對到的已註冊聲紋 id（沒對到就沒有） */
  enrolledId?: string;
  seconds?: number;
  segments?: number;
  centroid?: number[];
}

/** 已註冊聲紋（不含向量） */
export interface EnrolledSpeaker {
  id: string;
  name: string;
  dim: number;
  createdAt: number;
}

export interface TranscriptRecord {
  id: string;
  startedAt: number;
  endedAt: number;
  engine: string;
  from: string;
  to: string;
  count: number;
  preview: string;
  /** live＝聽譯、meeting＝會議摘要 */
  kind?: 'live' | 'meeting' | string;
  /** 會議摘要記錄的音檔檔名 */
  name?: string;
  /** 會議摘要跑完才有；清單只帶開頭一段 */
  summary?: string;
  status?: 'running' | 'done' | 'error' | 'cancelled' | string;
  durationMs?: number;
  /** 講者分離後的人數與名字（清單用） */
  speakerCount?: number;
  speakerNames?: string;
  /** 沒分講者時的原因（模型沒下載／太長／失敗） */
  diarizeNote?: string;
}

/** 會議摘要：進度與結果 */
export interface MeetingSummaryStatus {
  running: boolean;
  state:
    | 'idle'
    | 'decoding'
    | 'transcribing'
    | 'summarizing'
    | 'done'
    | 'error'
    | 'cancelled'
    | string;
  percent: number;
  message: string;
  recordId: string;
  error: string;
  summary: string;
  /** SenseVoice 模型在不在 */
  svReady: boolean;
  /** Gemma 4 E2B 在不在 */
  llmReady: boolean;
  /** 講者分離模型在不在 */
  speakerReady?: boolean;
  diarized?: boolean;
  speakerNote?: string;
  speakers?: SpeakerInfo[];
}

export interface LiveLine {
  text: string;
  translation: string;
  at: number;
}

export interface LiveStateEvent {
  state: 'listening' | 'thinking' | 'error' | 'idle' | 'info';
  message: string;
}

export interface LlmStatus {
  ready: boolean;
  loaded: boolean;
  bytes: number;
  /** 沒指定就是 gemma4e2b */
  modelId?: LocalModelId;
  /** 這台實際跑的後端（GPU 或 CPU） */
  backend?: string;
}

/** 地端大腦只剩 E2B 一顆 */
export type LocalModelId = 'gemma4e2b';

export interface LlmStateEvent {
  state: 'loading' | 'thinking';
  message: string;
}

export interface LocalModelPlugin {
  echo(options: { text: string }): Promise<{ text: string; native: boolean }>;
  diagnose(): Promise<DiagnoseResult>;
  listModels(): Promise<{ models: ModelInfo[] }>;
  downloadModel(options: { id: string }): Promise<{ ok: boolean; bytes: number; version?: number; cancelled?: boolean; error?: string; code?: string }>;
  cancelDownload(): Promise<{ ok: boolean }>;
  downloadStatus(): Promise<{ busy: boolean; progress?: DownloadProgress | null }>;
  networkInfo(): Promise<{ wifi: boolean; connected: boolean; metered: boolean }>;
  /** Android 13 以後顯示下載通知要使用者同意（不給也能下載） */
  requestNotificationPermission(): Promise<{ ok: boolean }>;
  checkModelUpdates(): Promise<{
    checked: boolean;
    updates: { id: string; name: string; from: number; to: number }[];
  }>;
  appVersion(): Promise<{ versionCode: number; versionName: string }>;
  /** 下載新版 APK 並跳出系統安裝；needPermission 代表要先允許安裝未知應用 */
  downloadApk(options: { url: string; versionName?: string; token?: string }): Promise<{
    ok: boolean;
    needPermission?: boolean;
    needUninstall?: boolean;
    downgrade?: boolean;
    path?: string;
    error?: string;
    installedVersionName?: string;
    apkVersionName?: string;
    installedSha256?: string;
    apkSha256?: string;
  }>;
  /** 允許「安裝未知來源」後回來，安裝剛才下載好的安裝檔 */
  installPendingApk(): Promise<{
    ok: boolean;
    needPermission?: boolean;
    needUninstall?: boolean;
    installing?: boolean;
    path?: string;
    error?: string;
  }>;
  /** 簽章不同時把下載好的安裝檔另存到手機「下載」資料夾，移除舊版後仍能安裝 */
  saveApkToDownloads(options: { path: string; name?: string }): Promise<{
    ok: boolean;
    path?: string;
    name?: string;
    error?: string;
  }>;
  deleteModel(options: { id: string }): Promise<{ ok: boolean }>;
  storageInfo(): Promise<{ usedBytes: number; freeBytes: number }>;
  clearAllModels(): Promise<{ freed: number }>;
  /** 清掉下載中斷留下的半成品，回傳釋放多少空間 */
  cleanTemp(): Promise<{ freed: number }>;
  /** 比對已下載檔案的大小，找出下載不完整的模型 */
  verifyModels(): Promise<{
    ok: boolean;
    bad: { id: string; name: string; gotBytes: number; wantBytes: number }[];
  }>;
  /** 打開系統的「文字轉語音」設定（換聲音、裝語音包） */
  openTtsSettings(): Promise<{ ok: boolean }>;
  upscale(options: { imageBase64: string; tile?: number }): Promise<{ imageBase64: string; width: number; height: number }>;
  bonsaiStatus(): Promise<{ ready: boolean; running: boolean }>;
  bonsaiGenerate(options: {
    prompt: string;
    steps?: number;
    seed?: number;
  }): Promise<{ imageBase64: string; width: number; height: number; ms: number; seed: number }>;
  bonsaiCancel(): Promise<{ ok: boolean }>;
  /** 本機生圖 iris-3b（768×768、四步）：ready 代表 24 個模型檔都齊了 */
  irisStatus(): Promise<{ ready: boolean; running: boolean; missing: string[] }>;
  irisGenerate(options: {
    prompt: string;
    seed?: number;
  }): Promise<{ imageBase64: string; width: number; height: number; ms: number; seed: number }>;
  irisCancel(): Promise<{ ok: boolean }>;
  /** 出一場圓桌：背景服務跑完，關掉畫面也照跑 */
  roundtableStart(options: {
    topic: string;
    mode: 'full' | 'quick';
    web?: boolean;
    useLocal?: boolean;
    maxRounds?: number;
    finmind?: string;
    preset?: string;
    chairModelId?: string;
    roles?: Array<{
      id: string; name: string; lens: string; items: string[];
      deliverable: string; challenge: string; devil: boolean; modelId: string;
    }>;
    models: Array<{
      id: string;
      label: string;
      provider?: string;
      baseUrl?: string;
      apiKey?: string;
      model?: string;
      capability?: number;
      successRate?: number | null;
    }>;
  }): Promise<{ id: string }>;
  roundtableStatus(options: { id: string }): Promise<RoundtableTask>;
  /** 只重寫主席裁決，不動各角色發言 */
  roundtableRewrite(options: { id: string }): Promise<RoundtableTask>;
  /** 把一場討論翻成介面語系（翻過就存檔，第二次直接拿） */
  roundtableTranslate(options: { id: string; lang: string }): Promise<RoundtableTask>;
  roundtableHistory(): Promise<{ items: RoundtableRow[]; running: boolean; runningId: string }>;
  /** 下載安裝檔前先確認載點抓得到（原生做，不受網頁跨域限制） */
  probeApk(options: { url: string; token?: string }): Promise<{ ok: boolean; status: number; error?: string }>;
  /** CEO 分頁跑長時間任務時撐住前景服務，避免切到背景被系統暫停 */
  ceoKeepAlive(options: { title?: string; text?: string }): Promise<{ ok: boolean }>;
  /** 收起前景服務；notifyTitle 有給就順便發一則完成／失敗通知 */
  ceoStopKeepAlive(options?: { notifyTitle?: string; notifyText?: string }): Promise<{ ok: boolean }>;
  roundtableCancel(options: { id: string }): Promise<{ ok: boolean }>;
  roundtableDelete(options: { id: string }): Promise<{ ok: boolean }>;
  /** 測 FinMind token 能不能用（抓台積電最近兩週股價） */
  finmindTest(options: { token: string }): Promise<{ ok: boolean; rows: number }>;
  /** 藍新金流：商店金鑰有沒有設定好 */
  newebpayConfigured(): Promise<{ configured: boolean }>;
  /** 開藍新信用卡頁；回來後原生會再查一次，回 paid 才算付成功 */
  newebpayPay(options: { plan: 'month' | 'year' }): Promise<NeWebPayResult>;
  /** 用商店訂單編號向藍新查詢（換手機恢復購買） */
  newebpayQuery(options: { orderNo: string; plan?: 'month' | 'year' }): Promise<NeWebPayResult>;
  /** 跑大型地端模型前放掉其他引擎；keep 是這次要留下的（llm／iris／…） */
  freeOtherModels(options?: { keep?: string }): Promise<{
    beforeMb: number;
    afterMb: number;
    freedMb: number;
    closed: string[];
  }>;
  liveStatus(): Promise<LiveStatus>;
  liveStart(options: {
    from: string;
    to: string;
    engine?: 'sensevoice';
    speak?: boolean;
    /** 講完停多久算一句（毫秒，預設 700） */
    silenceMs?: number;
  }): Promise<LiveSession>;
  /** 只載入模型、不開麥克風，先確認 SenseVoice 在這台手機載得起來 */
  liveSelfTest(): Promise<{ ok: boolean; ms: number }>;
  /** 聲音克隆：模型在不在、有沒有已經載入 */
  voiceCloneStatus(): Promise<{ ready: boolean; loaded: boolean }>;
  /** 用參考音的聲音念一段文字，回傳 wav（base64） */
  voiceClone(options: {
    text: string;
    refText: string;
    /** 16-bit 單聲道 PCM 的 base64 */
    refPcm: string;
    refRate?: number;
    /** 品質：4 快、8 標準、16 高 */
    steps?: number;
  }): Promise<{ audioBase64: string; sampleRate: number; ms: number }>;
  liveStop(): Promise<{ ok: boolean; sessionId?: string }>;
  liveSession(): Promise<{ sessionId: string }>;
  /** 圖片轉文字（有下載 PP-OCRv5 就用它，沒有就用 ML Kit） */
  ocrImage(options: { imageBase64: string; engine?: 'auto' | 'ppocr' | 'mlkit'; maxSide?: number }): Promise<{
    text: string;
    lines: number;
    engine?: 'ppocr' | 'mlkit';
  }>;
  /** 即時物件辨識模型（YOLO11n）狀態 */
  yoloStatus(): Promise<{ ready: boolean; loaded: boolean }>;
  /** 辨識一張圖裡的物件（YOLO11n 80 類，正規化座標）；conf 信心門檻預設 0.35 */
  detectObjects(options: { imageBase64: string; conf?: number }): Promise<{
    boxes: DetectionBox[];
    count: number;
    width: number;
    height: number;
    ms: number;
  }>;
  /** 紀錄語意搜尋 */
  ragStatus(): Promise<{ ready: boolean; count: number }>;
  ragAdd(options: { text: string; source?: string }): Promise<{ ok: boolean; queued?: boolean; reason?: string }>;
  ragSearch(options: { text: string; k?: number }): Promise<{
    hits: { text: string; source: string; ts: number; score: number }[];
  }>;
  ragClear(): Promise<{ ok: boolean }>;
  ttsStatus(): Promise<{ ready: boolean; error: string }>;
  ttsSpeak(options: { text: string; lang?: string; rate?: number; id?: string }): Promise<{ ok: boolean; lang: boolean; id?: string }>;
  ttsStop(): Promise<{ ok: boolean }>;
  ttsSave(options: { text: string; lang?: string; rate?: number }): Promise<{ ok: boolean; path: string; name: string }>;
  /**
   * 地端生影片：Wan 2.1 T2V 1.3B（480p、5 秒、無聲）。
   * 生成要幾分鐘到幾十分鐘，進度從 videoProgress 事件回來；先走 Vulkan，跑不動會自動換 CPU。
   */
  generateVideo(options: {
    prompt: string;
    negative?: string;
    width?: number;
    height?: number;
    frames?: number;
    fps?: number;
    steps?: number;
    cfg?: number;
    seed?: number;
    backend?: string;
    /** flash attention 模組指定（例："auto,te=off"）；留空用預設全開 */
    attn?: string;
    /** NPU 診斷用的引擎環境變數（KEY=VALUE;KEY=VALUE），平常不用帶 */
    env?: string;
    /** 後端失敗時要不要自動退回（NPU → Vulkan → CPU）；後端對照時傳 false */
    fallback?: boolean;
    /** CPU 執行緒數（4／6／8）；不傳用核心數一半 */
    threads?: number;
  }): Promise<{
    ok: boolean;
    path: string;
    name: string;
    seconds: number;
    message: string;
    /** 有退回別的後端時是 true */
    cpuFallback?: boolean;
    /** 最後真正跑完的後端（例如 NPU 失敗退到 Vulkan 時是 vulkan0,te=cpu） */
    backend?: string;
    /** 各階段秒數：載入模型、準備（提示詞編碼）、去噪、影片編碼 */
    phaseMs?: { load?: number; prep?: number; sample?: number; encode?: number; text?: number; vae?: number };
  }>;
  /**
   * 圖片動畫：拿一張圖當第一幀，生成 4～8 秒的短片（封面、照片微動）。
   * motion：subtle 微動、push 微動＋推近、strong 明顯動作。
   */
  generateImageVideo(options: {
    imageBase64: string;
    /** 使用者打的畫面描述；會跟動靜檔位的動作提示合起來用 */
    prompt?: string;
    width?: number;
    height?: number;
    fps?: number;
    seconds?: number;
    /** 步數，預設 20；越大越細但越慢 */
    steps?: number;
    motion?: 'subtle' | 'push' | 'strong';
    /** 首尾交叉淡化，輸出可以循環播放；預設開 */
    loop?: boolean;
    backend?: string;
    attn?: string;
    /** NPU 診斷用的引擎環境變數（KEY=VALUE;KEY=VALUE），平常不用帶 */
    env?: string;
    /** 後端失敗時要不要自動退回（NPU → Vulkan → CPU）；後端對照時傳 false */
    fallback?: boolean;
    /** CPU 執行緒數（4／6／8）；不傳用核心數一半 */
    threads?: number;
  }): Promise<{
    ok: boolean;
    path: string;
    name: string;
    seconds: number;
    message: string;
    cpuFallback?: boolean;
    backend?: string;
    phaseMs?: { load?: number; prep?: number; sample?: number; encode?: number; text?: number; vae?: number };
  }>;
  /** 停止正在跑的生成 */
  cancelVideo(): Promise<{ ok: boolean }>;
  /** 現在有沒有影片在生成 */
  videoStatus(): Promise<{ busy: boolean }>;
  /** 上次生影片在原生層崩潰的原因（沒有就回空字串）；會保留到按清除紀錄才清 */
  videoCrashLog(): Promise<{ text: string }>;
  /** 引擎紀錄尾段（含心跳、每步、記憶體與錯誤），可指定最多讀多少 bytes */
  videoEngineLog(options?: { maxBytes?: number }): Promise<{ text: string }>;
  /** 清空生影片的引擎紀錄與原生崩潰紀錄 */
  videoClearLogs(): Promise<{ ok: boolean }>;
  /** 生影片背景執行保護：目前有沒有被排除在電池最佳化之外 */
  videoBgStatus(): Promise<{ ignoring: boolean }>;
  /** 請系統跳出允許背景執行的設定 */
  videoBgRequest(): Promise<{ ok: boolean }>;
  /** 原生端目前的生成狀態：是否在跑、開始時間、最後階段與步數 */
  videoRunState(): Promise<{ busy: boolean; startedAt: number; stage: number; step: number; run: string }>;
  /** 會議摘要：選一個音檔（上限 300MB）就開始轉文字與摘要，背景服務跑完 */
  summaryPick(options?: { diarize?: boolean; numSpeakers?: number }): Promise<{ ok: boolean; name?: string; size?: number }>;
  summaryStatus(): Promise<MeetingSummaryStatus>;
  summaryCancel(): Promise<{ ok: boolean }>;
  /** 講者分離模型狀態＋已註冊聲紋 */
  speakerStatus(): Promise<{ ready: boolean; enrolled: EnrolledSpeaker[] }>;
  /** 註冊聲紋：16 kHz 單聲道 16-bit PCM base64，同名更新 */
  speakerEnroll(options: { name: string; pcm: string }): Promise<{ ok: boolean; id: string; name: string; dim: number }>;
  speakerDelete(options: { id: string }): Promise<{ ok: boolean }>;
  speakerRename(options: { id: string; name: string }): Promise<{ ok: boolean }>;
  /** 改一筆紀錄裡某位講者的名字 */
  recordsRenameSpeaker(options: { id: string; speaker: number; name: string }): Promise<{ ok: boolean }>;
  recordsList(): Promise<{ records: TranscriptRecord[] }>;
  recordsGet(options: { id: string }): Promise<{ json: string }>;
  recordsDelete(options: { id: string }): Promise<{ ok: boolean }>;
  recordsExport(options: { id: string; format: 'txt' | 'srt' }): Promise<{ ok: boolean; path: string }>;
  translateText(options: { text: string; from: string; to: string }): Promise<{ text: string }>;
  llmStatus(options?: { modelId?: LocalModelId }): Promise<LlmStatus>;
  localChat(options: {
    text: string;
    system?: string;
    maxNumTokens?: number;
    imageBase64?: string;
    modelId?: LocalModelId;
  }): Promise<{ text: string; ms: number; tokens: number; modelId?: LocalModelId; backend?: string }>;
  localChatReset(): Promise<{ ok: boolean }>;
  localChatCancel(): Promise<{ ok: boolean }>;
  llmFree(): Promise<{ ok: boolean }>;
  micTest(): Promise<{ ok: boolean; peak: number; heard: boolean }>;
  liveErrorLog(options?: { clear?: boolean }): Promise<{ text: string }>;
  addListener(
    eventName: 'llmState',
    listener: (data: LlmStateEvent) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'llmToken',
    listener: (data: { text: string; tokens: number; tps: number }) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'modelProgress',
    listener: (data: DownloadProgress) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'liveText',
    listener: (data: LiveLine) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'liveState',
    listener: (data: LiveStateEvent) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'liveInterim',
    listener: (data: { text: string }) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'imageProgress',
    listener: (data: { stage: string; message: string; percent: number }) => void,
  ): Promise<PluginListenerHandle>;
  /**
   * 生成影片的進度。stage：1 讀模型、2 去噪、3 收尾、4 編碼；
   * step / total 是步數或幀數，percent 已經換算好。
   */
  addListener(
    eventName: 'videoProgress',
    listener: (data: { stage: number; step: number; total: number; percent: number }) => void,
  ): Promise<PluginListenerHandle>;
  /** 生影片結束（成功／失敗／取消）事件：切頁重掛後靠它收掉生成中狀態 */
  addListener(
    eventName: 'videoDone',
    listener: (data: {
      kind: 'video' | 'anim';
      ok: boolean;
      cancelled: boolean;
      message: string;
      path?: string;
      name?: string;
      seconds: number;
      backend?: string;
      phaseMs?: { load?: number; prep?: number; sample?: number; encode?: number; text?: number; vae?: number };
    }) => void,
  ): Promise<PluginListenerHandle>;
  /** 朗讀狀態：start 開始唸、done 唸完或失敗 */
  addListener(
    eventName: 'ttsState',
    listener: (data: { state: 'start' | 'done'; id: string }) => void,
  ): Promise<PluginListenerHandle>;
  /** 朗讀失敗（例如這台手機沒有可用的語音合成） */
  addListener(
    eventName: 'ttsError',
    listener: (data: { message: string }) => void,
  ): Promise<PluginListenerHandle>;
  /** 圓桌每一步的進度（只在本機畫面開著時推送） */
  addListener(
    eventName: 'roundtableProgress',
    listener: (data: RoundtableTask) => void,
  ): Promise<PluginListenerHandle>;
  /** 新版 APK 下載進度；percent 是 -1 代表還不知道檔案多大 */
  addListener(
    eventName: 'apkProgress',
    listener: (data: { received: number; total: number; percent: number }) => void,
  ): Promise<PluginListenerHandle>;
}

export const LocalModel = registerPlugin<LocalModelPlugin>('LocalModel');

export function isNative(): boolean {
  return Capacitor.isNativePlatform();
}


export async function nativeDiagnose(): Promise<DiagnoseResult | null> {
  if (!isNative()) return null;
  try {
    return await LocalModel.diagnose();
  } catch {
    return null;
  }
}

// ---- 手機原生語音辨識（Android 內建 SpeechRecognizer，免下載模型） ----
export interface SystemSpeechPlugin {
  isAvailable(): Promise<{ available: boolean }>;
  start(options: { lang?: string }): Promise<{ started: boolean }>;
  stop(): Promise<void>;
  cancel(): Promise<void>;
  addListener(
    eventName: 'partial' | 'result',
    listener: (data: { text: string }) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'error',
    listener: (data: { code: number; message: string }) => void,
  ): Promise<PluginListenerHandle>;
}

export const SystemSpeech = registerPlugin<SystemSpeechPlugin>('SystemSpeech');

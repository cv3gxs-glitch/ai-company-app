import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  LocalModel,
  isNative,
  nativeDiagnose,
  type DiagnoseResult,
  type DownloadProgress,
  type ModelInfo,
} from '../lib/native';
import { copyText } from '../lib/save';
import { t, useLocale } from '../lib/i18n';
import { loadModelPrefs, saveModelPrefs, type ModelPrefs } from '../lib/modelPrefs';
import {
  clearVideoLog,
  formatVideoLogEntry,
  loadVideoLog,
  type VideoLogEntry,
} from '../lib/videoLog';
import VoiceClonePanel from '../components/VoiceClonePanel';
import SpeakerEnrollPanel from '../components/SpeakerEnrollPanel';
import VisionPanel from '../components/VisionPanel';
import { useNativeListener } from '../lib/useNativeListener';
import { VIDEO_GEN_ENABLED } from '../lib/features';

/** 畫面上顯示的短名字（規格名稱不翻譯） */
const SHORT_NAME: Record<string, string> = {
  gemma4e2b: 'Gemma 4 E2B',
  sensevoice: 'SenseVoice',
  speaker: '講者分離 · Speaker',
  yolo: 'YOLO11n · 即時辨識',
  zipvoice: 'ZipVoice',
  embed: 'EmbeddingGemma',
  ultrasharp: '4x-UltraSharp',
  bonsai: 'Bonsai 4B',
  iris: 'iris-3b Turbo',
  ppocr: 'PP-OCRv5',
  'z-image': 'Z-Image Turbo',
  'ltx-video': 'LTX-Video',
  wan13b: 'Wan 2.1 T2V',
  wanvace: '圖片動畫 · VACE 1.3B',
};

const KIND_KEY: Record<string, string> = {
  去背: 'kind_bg',
  離線聊天: 'kind_chat',
  '即時聽打（地端）': 'kind_dictate',
  '模仿聲音（地端）': 'kind_clone',
  '講者分離（地端）': 'kind_speaker',
  '即時辨識（地端）': 'kind_vision',
  放大: 'kind_upscale',
  生圖: 'kind_image',
  圖片生影片: 'kind_video',
  圖片動畫: 'kind_video',
  生影片: 'kind_makevideo',
  掃描文字: 'kind_ocr',
  語意搜尋: 'kind_chat',
};

/** 網頁預覽時沒有原生層，用這份固定清單讓畫面還是看得懂。 */
const FALLBACK: ModelInfo[] = [
  { id: 'gemma4e2b', name: 'Gemma 4 E2B', kind: '離線聊天', bytes: 2588147712, hasSource: true, downloaded: false, downloadedBytes: 0 },
  { id: 'embed', name: 'EmbeddingGemma 2', kind: '語意搜尋', bytes: 164626432, hasSource: true, downloaded: false, downloadedBytes: 0 },
  { id: 'sensevoice', name: 'SenseVoice（中英日韓粵）', kind: '即時聽打（地端）', bytes: 239549735, hasSource: true, downloaded: false, downloadedBytes: 0 },
  { id: 'speaker', name: '講者分離＋聲紋（中英）', kind: '講者分離（地端）', bytes: 34274078, hasSource: true, downloaded: false, downloadedBytes: 0 },
  { id: 'yolo', name: 'YOLO11n 即時物件辨識', kind: '即時辨識（地端）', bytes: 10699288, hasSource: true, downloaded: false, downloadedBytes: 0 },
  { id: 'zipvoice', name: 'ZipVoice 聲音克隆（中英）', kind: '模仿聲音（地端）', bytes: 204152464, hasSource: true, downloaded: false, downloadedBytes: 0 },
  { id: 'ultrasharp', name: '4x-UltraSharp', kind: '放大', bytes: 67002795, hasSource: true, downloaded: false, downloadedBytes: 0 },
  { id: 'bonsai', name: 'Bonsai 4B', kind: '生圖', bytes: 4264287292, hasSource: true, downloaded: false, downloadedBytes: 0 },
  { id: 'iris', name: 'iris-3b Turbo', kind: '生圖', bytes: 14685590872, hasSource: true, downloaded: false, downloadedBytes: 0 },
  { id: 'ppocr', name: 'PP-OCRv5', kind: '掃描文字', bytes: 21469411, hasSource: true, downloaded: false, downloadedBytes: 0 },
  { id: 'wan13b', name: '地端影片 · Wan 2.1 T2V 1.3B（480p）', kind: '生影片', bytes: 4725021654, hasSource: true, downloaded: false, downloadedBytes: 0 },
  { id: 'wanvace', name: '圖片動畫 · Wan 2.1 VACE 1.3B（480p）', kind: '圖片動畫', bytes: 1471882016, hasSource: true, downloaded: false, downloadedBytes: 0 },
];

/** 這幾顆目前手機上有原生推論可用；其餘仍列在清單、推論還沒接上。 */
const READY_IDS = ['sensevoice', 'speaker', 'yolo', 'zipvoice', 'gemma4e2b', 'ultrasharp', 'ppocr', 'embed', 'wan13b', 'wanvace', 'bonsai', 'iris'];

/** 先收起來的模型：Bonsai 下載一直不穩，等 0.16.0 換 iris-3b；另外兩顆沒有可用模型檔 */
const HIDDEN_IDS = ['bonsai', 'z-image', 'ltx-video'];

/** 每張卡「用途」那一行的對應字串（統一格式：用途一句，不混記憶體資訊） */
const PURPOSE_KEY: Record<string, string> = {
  gemma4e2b: 'purpose_gemma',
  embed: 'purpose_embed',
  sensevoice: 'purpose_sensevoice',
  zipvoice: 'purpose_zipvoice',
  speaker: 'purpose_speaker',
  yolo: 'purpose_yolo',
  ultrasharp: 'purpose_ultrasharp',
  ppocr: 'purpose_ppocr',
  wan13b: 'purpose_wan13b',
  wanvace: 'purpose_wanvace',
  bonsai: 'purpose_iris',
  iris: 'purpose_iris',
};

/** 每顆模型跑得動的記憶體門檻（MB）與一行說明 */
const NEEDS: Record<string, { ramMb: number; note: string }> = {
  ultrasharp: { ramMb: 2048, note: 'note_esrgan' },
  embed: { ramMb: 2048, note: 'note_embed' },
  gemma4e2b: { ramMb: 5120, note: 'note_gemma' },
  sensevoice: { ramMb: 2048, note: 'note_sensevoice' },
  zipvoice: { ramMb: 4096, note: 'note_zipvoice' },
  speaker: { ramMb: 2048, note: 'note_speaker' },
  yolo: { ramMb: 2048, note: 'note_yolo' },
  bonsai: { ramMb: 4096, note: 'note_bonsai' },
  iris: { ramMb: 4096, note: 'note_iris' },
  ppocr: { ramMb: 2048, note: 'note_ppocr' },
  wan13b: { ramMb: 6144, note: 'note_wan13b' },
  wanvace: { ramMb: 6144, note: 'note_wanvace' },
};

/** 分組順序；畫面照這個排，模型卡的內容格式全部一致 */
const GROUPS: { key: string; title: string; ids: string[] }[] = [
  { key: 'video', title: 'grp_video', ids: ['wan13b', 'wanvace'] },
  { key: 'image', title: 'grp_image', ids: ['iris', 'bonsai', 'z-image'] },
  { key: 'voice', title: 'grp_voice', ids: ['sensevoice', 'speaker', 'zipvoice', 'tts'] },
  { key: 'text', title: 'grp_text', ids: ['gemma4e2b', 'embed'] },
  { key: 'tools', title: 'grp_tools', ids: ['ultrasharp', 'ppocr', 'yolo'] },
];

/** 語音設定卡的虛擬 id（系統朗讀不用下載模型） */
const TTS_ID = 'tts';

interface FieldDef {
  key: string;
  label: string;
  type: 'select' | 'text';
  options?: string[];
  def: string;
  hint?: string;
}

/**
 * 影片生成的後端與 NPU 診斷設定（生影片、圖片動畫兩張卡共用同一組欄位）。
 * 平常不用動；NPU 閃退時照著「快速測試／後端對照」的步驟調。
 */
const NPU_DIAG_FIELDS: FieldDef[] = [
  {
    key: 'backend',
    label: '運算後端',
    type: 'select',
    options: ['自動', 'HTP（NPU）', 'Vulkan（GPU）', 'CPU'],
    def: '自動',
    hint: '自動＝CPU（實測 NPU 太慢、Vulkan 不支援這顆影片模型）；要試其他後端手動指定，失敗會自動退回。',
  },
  {
    key: 'threads',
    label: 'CPU 執行緒',
    type: 'select',
    options: ['4', '6', '8'],
    def: '6',
    hint: 'CPU 用幾條執行緒跑；6 條吃大核與中核，8 條會用到省電小核，有時反而變慢',
  },
  {
    key: 'mmap',
    label: '權重載入',
    type: 'select',
    options: ['關', '開'],
    def: '開',
    hint: '預設開：直接映射模型檔，不在記憶體裡再複製一份，載入較快、較省記憶體；少數手機會因此變慢，覺得怪就切回關',
  },
  {
    key: 'attn',
    label: 'flash attention',
    type: 'select',
    options: ['預設', '相容模式（關閉）'],
    def: '預設',
    hint: 'NPU 中途閃退時改「相容模式」，排除 flash attention 這一關',
  },
  {
    key: 'repack',
    label: 'NPU 權重 repack',
    type: 'select',
    options: ['關', '開'],
    def: '關',
    hint: '只影響 NPU，CPU 完全不受這個開關影響。預設關：0.30.2 實測閃退就死在 repack 的權重重排（ggml_hexagon_graph_repack）；開＝權重先轉成 NPU 的排列，目前還會閃退',
  },
  {
    key: 'opbatch',
    label: 'NPU 批次',
    type: 'select',
    options: ['2048', '1024', '512'],
    def: '2048',
    hint: '一批送多少運算；還是閃退就往下調，小一點比較不擠',
  },
  {
    key: 'mbuf',
    label: 'NPU 記憶體（動態,權重,總量）',
    type: 'select',
    options: ['2048,2048,6144', '1024,2048,6144', '3072,3072,8192'],
    def: '2048,2048,6144',
    hint: '單位 MiB。總量要讓引擎知道 NPU 有記憶體可用，不然它會把權重全擺回 CPU',
  },
  {
    key: 'vmem',
    label: 'NPU 位址空間上限',
    type: 'select',
    options: ['3200', '3584', '4096'],
    def: '3200',
    hint: '單位 MiB；出現「塞不進」的錯誤時再往上調',
  },
  {
    key: 'compareCpu',
    label: '對照時也跑 CPU 基準',
    type: 'select',
    options: ['關', '開'],
    def: '關',
    hint: '關＝按後端對照只跑你選的後端；開＝先跑 CPU 再跑選的後端（兩輪，時間約兩倍）',
  },
];

/** 每顆模型的細項設定（點開卡片才看到）；生成與聲音的共用設定在最上面的 global 卡 */
const SETTINGS_DEF: Record<string, FieldDef[]> = {
  ultrasharp: [
    {
      key: 'tile',
      label: '分塊大小',
      type: 'select',
      options: ['96', '128', '192'],
      def: '128',
      hint: '越大細節越多、越吃記憶體；很慢就調小',
    },
  ],
  gemma4e2b: [{ key: 'maxtok', label: '最長回覆', type: 'select', options: ['256', '512', '1024', '2048'], def: '1024' }],
  sensevoice: [
    {
      key: 'silence',
      label: '講完停多久算一句',
      type: 'select',
      options: ['400', '700', '1000', '1500'],
      def: '700',
      hint: '單位毫秒；句子常被切斷就調大',
    },
  ],
  zipvoice: [
    { key: 'steps', label: '生成品質', type: 'select', options: ['4', '8', '16'], def: '8', hint: '4 快、8 標準、16 高' },
  ],
  ppocr: [
    {
      key: 'engine',
      label: '辨識引擎',
      type: 'select',
      options: ['自動', 'PP-OCRv5', 'ML Kit'],
      def: '自動',
      hint: '自動＝有下載 PP-OCRv5 就用它，失敗才退回 ML Kit',
    },
    {
      key: 'maxSide',
      label: '辨識尺寸',
      type: 'select',
      options: ['640', '960', '1280'],
      def: '960',
      hint: '越大越準、越慢；小字看不清楚就調大',
    },
  ],
  embed: [{ key: 'topk', label: '找幾段紀錄', type: 'select', options: ['3', '5', '8', '10'], def: '5' }],
  iris: [
    {
      key: 'seed',
      label: '種子',
      type: 'select',
      options: ['隨機', '固定上一次'],
      def: '隨機',
      hint: '固定上一次＝每次都用同一組起始雜訊，提示詞不變就能重現同一張，方便逐步微調；想換畫面就切回隨機',
    },
    {
      key: 'free',
      label: '生圖前釋放其他模型',
      type: 'select',
      options: ['開', '關'],
      def: '開',
      hint: '生圖很吃記憶體，先把聊天、聽譯那些模型放掉比較不會被系統中斷',
    },
    {
      key: 'release',
      label: '生完放掉生圖模型',
      type: 'select',
      options: ['關', '開'],
      def: '關',
      hint: '開＝生完就把 iris 從記憶體放掉、省 RAM，但下一張要重新載入（慢一些）',
    },
  ],
  bonsai: [{ key: 'steps', label: '生成步數', type: 'select', options: ['4', '6', '8'], def: '4', hint: '4 步就成形；多加步數會慢，細部不一定更好' }],
  wan13b: [
    { key: 'seconds', label: '片長', type: 'select', options: ['2', '4', '6'], def: '2', hint: '手機 CPU 上 2 秒最實用；4、6 秒的幀數更多，去噪與解碼都會久很多' },
    { key: 'steps', label: '生成步數', type: 'select', options: ['10', '15', '20', '30'], def: '15', hint: '手機 CPU 上 15 步是平衡點；10 步最快但動作較粗，30 步細節多但久很多' },
    {
      key: 'height',
      label: '解析度',
      type: 'select',
      options: ['192', '288', '360', '384', '480'],
      def: '360',
      hint: '192（320×192）最快，適合先試提示詞效果；360／384 是日常尺寸；480 是模型原生尺寸，慢約一半',
    },
    ...NPU_DIAG_FIELDS,
  ],
  wanvace: [
    {
      key: 'motion',
      label: '動靜程度',
      type: 'select',
      options: ['微動', '微動＋推近', '明顯動作'],
      def: '微動',
      hint: '微動＝頭髮、雲、雨的細微變化；推近＝鏡頭緩緩靠近；明顯動作＝車子在動、頭髮被風吹',
    },
    {
      key: 'size',
      label: '解析度',
      type: 'select',
      options: ['480×480', '512×512', '432×768', '832×480'],
      def: '480×480',
      hint: '正方形適合唱片封面；432×768 是直式；832×480 是橫式',
    },
    { key: 'seconds', label: '片長', type: 'select', options: ['2', '4', '6'], def: '2', hint: '手機 CPU 上 2 秒最實用；4、6 秒會久很多' },
    { key: 'steps', label: '生成步數', type: 'select', options: ['8', '12', '20'], def: '12', hint: '手機 CPU 上 12 步是平衡點；8 步最快，20 步細節多但久很多' },
    ...NPU_DIAG_FIELDS,
  ],
};

function formatSize(bytes: number): string {
  if (!bytes) return '';
  const mb = bytes / (1024 * 1024);
  return mb >= 1024 ? (mb / 1024).toFixed(1) + ' GB' : Math.round(mb) + ' MB';
}

/** 現在是不是 Wi-Fi／有線；判斷不出來就當作不是，避免偷吃行動網路。 */
function onWifi(): boolean {
  const c = (navigator as unknown as { connection?: { type?: string } }).connection;
  const ty = c?.type ?? '';
  return ty === 'wifi' || ty === 'ethernet';
}

function readTtsRate(): string {
  try {
    const saved = localStorage.getItem('tts.rate') || '3';
    return ['1', '2', '3', '4'].includes(saved) ? saved : '3';
  } catch {
    return '3';
  }
}

export default function LocalModelsPage({
  pro,
  onNeedPro,
  focusId,
  dev,
}: {
  /** 三天試用內或已訂閱才有；到期後地端模型整頁鎖住 */
  pro: boolean;
  /** 按「去訂閱」帶去設定頁的訂閱卡 */
  onNeedPro: () => void;
  /** 從對話頁帶過來要看的模型卡（例如圖片動畫沒下載時）：進頁就滾到那一張 */
  focusId?: string;
  /** 開發者解鎖：影片生成這組還在調，只給開發者看 */
  dev: boolean;
}) {
  const locale = useLocale();
  void locale;
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [diag, setDiag] = useState<DiagnoseResult | null>(null);
  const [progress, setProgress] = useState<Record<string, DownloadProgress>>({});
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');
  const [openId, setOpenId] = useState<string>('');
  const [openSettings, setOpenSettings] = useState<string>('');
  const [modelSettings, setModelSettings] = useState<ModelPrefs>({});
  const [storage, setStorage] = useState<{ usedBytes: number; freeBytes: number } | null>(null);
  const [clearAsk, setClearAsk] = useState(false);
  const [errLog, setErrLog] = useState('');
  const [videoLog, setVideoLog] = useState<VideoLogEntry[]>([]);
  const [engineLog, setEngineLog] = useState('');
  const [crashLog, setCrashLog] = useState('');
  const [bgIgnoring, setBgIgnoring] = useState<boolean | null>(null);
  const [logBusy, setLogBusy] = useState(false);
  const [logClearAsk, setLogClearAsk] = useState('');
  const [updates, setUpdates] = useState<Record<string, boolean>>({});
  const [autoMsg, setAutoMsg] = useState('');
  const [sel, setSel] = useState<string[]>([]);
  const [queue, setQueue] = useState<{ ids: string[]; i: number } | null>(null);
  /** 原生網路狀態：WebView 的 navigator.connection 拿不到 Wi-Fi 判斷，改由原生回報 */
  const [net, setNet] = useState<{ wifi: boolean; connected: boolean; metered: boolean } | null>(null);
  /** 這一頁開著時接回之前就開始的下載（切分頁回來還看得到進度和停止） */
  const restoredDownloadRef = useRef<string>('');
  const [confirmDel, setConfirmDel] = useState<string[] | null>(null);
  const [cloneOpen, setCloneOpen] = useState(false);
  const [voiceUrl, setVoiceUrl] = useState('');
  const [checking, setChecking] = useState(false);
  const [ttsRate, setTtsRate] = useState(readTtsRate);
  const stopRef = useRef(false);
  const checkedRef = useRef(false);

  const refresh = useCallback(async () => {
    if (!isNative()) {
      setModels(FALLBACK.filter((m) => !HIDDEN_IDS.includes(m.id)));
      return;
    }
    try {
      const r = await LocalModel.listModels();
      setModels(r.models.filter((m) => !HIDDEN_IDS.includes(m.id)));
    } catch (e) {
      setErr(e instanceof Error ? e.message : t('list_fail'));
    }
  }, []);

  useNativeListener<DownloadProgress>(
    isNative(),
    (handler) => LocalModel.addListener('modelProgress', handler),
    (p) => setProgress((prev) => ({ ...prev, [p.id]: p })),
  );

  useEffect(() => {
    void refresh();
    void nativeDiagnose().then(setDiag);
    void loadModelPrefs().then(setModelSettings);
    void loadVideoLog().then(setVideoLog);
    if (!isNative()) return;
    void LocalModel.storageInfo().then(setStorage).catch(() => {});
    void LocalModel.networkInfo().then(setNet).catch(() => {});
    void LocalModel.videoBgStatus().then((r) => setBgIgnoring(!!r.ignoring)).catch(() => {});
    void LocalModel.liveErrorLog().then((r) => setErrLog(r.text)).catch(() => {});
    void refreshVideoDiag();
    // 之前開著下載、切到別頁再回來：把原生層還在跑的狀態接回來
    void LocalModel.downloadStatus()
      .then((st) => {
        const pr = st.progress;
        if (st.busy && pr && pr.id) {
          restoredDownloadRef.current = pr.id;
          setBusy(pr.id);
          setProgress((prev) => ({ ...prev, [pr.id]: pr as DownloadProgress }));
        }
      })
      .catch(() => undefined);
    const poll = window.setInterval(() => {
      const rid = restoredDownloadRef.current;
      if (!rid) return;
      void LocalModel.downloadStatus()
        .then((st) => {
          if (st.progress && st.progress.id === rid) {
            setProgress((prev) => ({ ...prev, [rid]: st.progress as DownloadProgress }));
          }
          if (!st.busy) {
            restoredDownloadRef.current = '';
            setBusy('');
            setProgress((prev) => {
              const next = { ...prev };
              delete next[rid];
              return next;
            });
            void refresh();
            void LocalModel.storageInfo().then(setStorage).catch(() => undefined);
          }
        })
        .catch(() => undefined);
    }, 2000);
    return () => {
      window.clearInterval(poll);
    };
  }, [refresh]);

  // 從對話頁帶過來「要看某顆模型」時，等卡片長出來就滾到那一張
  useEffect(() => {
    if (!focusId || !models.length) return;
    const el = document.getElementById('model-card-' + focusId);
    if (el) el.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }, [focusId, models.length]);

  /** 進頁先偵測一次版本，只標記、不自動下載：要不要更新由使用者勾選後按 */
  useEffect(() => {
    if (!isNative() || !models.length || checkedRef.current) return;
    checkedRef.current = true;
    void checkUpdates(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [models.length]);

  async function refreshStorage() {
    if (!isNative()) return;
    try {
      setStorage(await LocalModel.storageInfo());
    } catch {
      /* 讀不到就不顯示 */
    }
  }

  async function clearAll() {
    setClearAsk(false);
    setBusy('clear');
    try {
      const r = await LocalModel.clearAllModels();
      await refresh();
      await refreshStorage();
      setSel([]);
      setUpdates({});
      setErr('');
      setAutoMsg(t('cleared_size', { x: formatSize(r.freed) }));
    } catch (e) {
      setErr(e instanceof Error ? e.message : t('clear_fail'));
    } finally {
      setBusy('');
    }
  }

  async function refreshErrLog() {
    if (!isNative()) return;
    try {
      const r = await LocalModel.liveErrorLog();
      setErrLog(r.text);
    } catch {
      /* 讀不到就不顯示 */
    }
  }

  async function refreshVideoDiag() {
    if (!isNative()) return;
    setLogBusy(true);
    try {
      const [e, c, bg] = await Promise.all([
        LocalModel.videoEngineLog({ maxBytes: 65536 }).catch(() => ({ text: '' })),
        LocalModel.videoCrashLog().catch(() => ({ text: '' })),
        LocalModel.videoBgStatus().catch(() => null),
      ]);
      setEngineLog(e.text || '');
      setCrashLog(c.text || '');
      if (bg) setBgIgnoring(!!bg.ignoring);
    } finally {
      setLogBusy(false);
    }
  }

  async function refreshBgStatus() {
    if (!isNative()) return;
    try {
      const r = await LocalModel.videoBgStatus();
      setBgIgnoring(!!r.ignoring);
    } catch {
      /* 查不到就不顯示 */
    }
  }

  async function requestBgAllow() {
    try {
      const r = await LocalModel.videoBgRequest();
      if (!r.ok) setAutoMsg('這台手機沒有背景執行設定頁，請到系統設定 → 應用程式 → AI智能公司 → 電池，選「不受限制」');
      else setAutoMsg('允許之後回到這個頁面，再按一次「重新檢查」');
    } catch {
      setAutoMsg('開不起系統設定頁，請到系統設定 → 應用程式 → AI智能公司 → 電池，選「不受限制」');
    }
  }

  async function clearErrLog() {
    if (!isNative()) return;
    try {
      await LocalModel.liveErrorLog({ clear: true });
      setErrLog('');
    } catch {
      /* 清不掉就算了 */
    }
  }

  /** 清空引擎與崩潰紀錄（生影片中不允許清，免得把現況洗掉） */
  async function clearEngineLogs(): Promise<boolean> {
    if (!isNative()) return false;
    try {
      const st = await LocalModel.videoRunState();
      if (st.busy) {
        setAutoMsg('生影片進行中，請等生成結束後再清除紀錄');
        return false;
      }
    } catch {
      /* 查不到狀態就照樣清 */
    }
    try {
      await LocalModel.videoClearLogs();
    } catch {
      /* 清不掉就算了 */
    }
    setEngineLog('');
    setCrashLog('');
    setLogClearAsk('');
    try {
      localStorage.removeItem('ai_company_video_crash_seen_v1');
    } catch {
      /* ignore */
    }
    return true;
  }

  /** 清空這個分頁的全部紀錄：先確認沒在生影片，再一起清掉生成、引擎／崩潰與錯誤紀錄 */
  async function clearAllLogs() {
    if (isNative()) {
      try {
        const st = await LocalModel.videoRunState();
        if (st.busy) {
          setAutoMsg('生影片進行中，請等生成結束後再清除紀錄');
          setLogClearAsk('');
          return;
        }
      } catch {
        /* 查不到狀態就照樣清 */
      }
    }
    await clearVideoLog();
    setVideoLog([]);
    if (isNative()) await clearEngineLogs();
    await clearErrLog();
    setLogClearAsk('');
  }

  /** 複製最近一次：最後一段引擎紀錄（最後一個 == env == 起）＋最新一筆生成紀錄 */
  async function copyLatest() {
    const i = engineLog.lastIndexOf('== env ==');
    const seg = i >= 0 ? engineLog.slice(i) : engineLog;
    const parts = [
      videoLog[0] ? '== 生成紀錄 ==\n' + formatVideoLogEntry(videoLog[0]) + (videoLog[0].detail ? '\n' + videoLog[0].detail : '') : '',
      seg ? '== 最近一次引擎紀錄 ==\n' + seg : '',
      crashLog.trim() ? '== 原生崩潰紀錄 ==\n' + crashLog.trim() : '',
    ].filter(Boolean);
    if (parts.length) await copyText(parts.join('\n\n'));
  }

  async function saveModelSetting(id: string, key: string, value: string) {
    const next: ModelPrefs = { ...modelSettings, [id]: { ...(modelSettings[id] ?? {}), [key]: value } };
    setModelSettings(next);
    await saveModelPrefs(next);
  }

  function setTtsRateAndSave(v: string) {
    setTtsRate(v);
    try {
      localStorage.setItem('tts.rate', v);
    } catch {
      /* 存不進去只影響這次 */
    }
    void saveModelSetting(TTS_ID, 'rate', v);
  }

  async function openTtsSettings() {
    try {
      await LocalModel.openTtsSettings();
    } catch {
      setErr(t('tts_open_fail'));
    }
  }

  function hasUpdate(m: ModelInfo): boolean {
    return !!m.downloaded && (m.version ?? 1) > (m.installedVersion ?? 1);
  }

  async function downloadOne(id: string): Promise<boolean> {
    setBusy(id);
    setErr('');
    try {
      void LocalModel.requestNotificationPermission().catch(() => undefined);
      await LocalModel.downloadModel({ id });
      setUpdates((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
      return true;
    } catch (e) {
      if (!stopRef.current) setErr(e instanceof Error ? e.message : t('download_fail'));
      return false;
    } finally {
      setBusy('');
      setProgress((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
    }
  }

  /** 一次處理勾選的模型：順著一顆一顆下載，按停止就停在當下那顆 */
  async function batchRun(ids: string[]) {
    if (!ids.length) {
      setErr(t('sel_none'));
      return;
    }
    if (!pro) {
      setErr(t('batch_need_unlock'));
      return;
    }
    if (isNative()) {
      try {
        setStorage(await LocalModel.storageInfo());
        setNet(await LocalModel.networkInfo());
      } catch {
        /* 查不到就用舊的 */
      }
    }
    let need = 0;
    for (const id of ids) {
      const m = models.find((x) => x.id === id);
      if (m) need += typeof m.missingBytes === 'number' ? m.missingBytes : m.bytes;
    }
    if (storage && storage.freeBytes >= 0 && storage.freeBytes < need * 1.1) {
      setErr(t('space_need', { x: formatSize(Math.ceil(need * 1.1)), y: formatSize(storage.freeBytes) }));
      return;
    }
    const wifiNow = net ? net.wifi : onWifi();
    if (net && net.connected === false) {
      setErr('目前沒有連上網路，等有網路再下載。');
      return;
    }
    if (!wifiNow && need > 200 * 1024 * 1024) {
      setAutoMsg(t('upd_avail_wifi', { n: ids.length }));
    }
    stopRef.current = false;
    setErr('');
    setAutoMsg('');
    setQueue({ ids, i: 0 });
    let ok = 0;
    for (let i = 0; i < ids.length; i++) {
      if (stopRef.current) break;
      setQueue({ ids, i });
      const done = await downloadOne(ids[i]);
      if (!done) break;
      ok += 1;
    }
    setQueue(null);
    if (stopRef.current) setAutoMsg(t('batch_stop'));
    else if (ok) setAutoMsg(t('batch_done', { n: ok }));
    await refresh();
    await refreshStorage();
    setSel([]);
  }

  async function stopDownload() {
    stopRef.current = true;
    try {
      await LocalModel.cancelDownload();
      setAutoMsg(t('dl_stopped'));
    } catch {
      /* 停不下來就算了 */
    }
  }

  async function remove(id: string) {
    setBusy(id);
    try {
      await LocalModel.deleteModel({ id });
      await refresh();
      setUpdates((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
      setSel((prev) => prev.filter((x) => x !== id));
      await refreshStorage();
    } catch (e) {
      setErr(e instanceof Error ? e.message : t('delete_fail'));
    } finally {
      setBusy('');
    }
  }

  async function removeMany(ids: string[]) {
    setConfirmDel(null);
    for (const id of ids) {
      await remove(id);
    }
    setSel([]);
  }

  async function checkUpdates(silent = false) {
    if (!isNative()) return;
    setChecking(true);
    if (!silent) setAutoMsg('');
    try {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        setAutoMsg(t('chk_offline'));
        return;
      }
      const r = await LocalModel.checkModelUpdates();
      if (!r.checked) {
        setAutoMsg(t('chk_offline'));
        return;
      }
      const map: Record<string, boolean> = {};
      for (const u of r.updates) map[u.id] = true;
      setUpdates(map);
      await refresh();
      if (!silent) setAutoMsg(r.updates.length ? t('chk_found', { n: r.updates.length }) : t('chk_none'));
    } catch {
      if (!silent) setAutoMsg(t('chk_offline'));
    } finally {
      setChecking(false);
    }
  }

  async function cleanTemp() {
    setBusy('temp');
    try {
      const r = await LocalModel.cleanTemp();
      setAutoMsg(r.freed > 0 ? t('clean_temp_done', { x: formatSize(r.freed) }) : t('clean_temp_none'));
      await refreshStorage();
    } catch (e) {
      setErr(e instanceof Error ? e.message : t('clear_fail'));
    } finally {
      setBusy('');
    }
  }

  async function verifyFiles() {
    setBusy('verify');
    try {
      const r = await LocalModel.verifyModels();
      if (r.ok) setAutoMsg(t('verify_ok'));
      else {
        const names = r.bad.map((b) => SHORT_NAME[b.id] ?? b.name).join('、');
        setErr(t('verify_bad', { n: r.bad.length, names }));
        const map: Record<string, boolean> = { ...updates };
        for (const b of r.bad) map[b.id] = true;
        setUpdates(map);
      }
    } catch (e) {
      setErr(e instanceof Error ? e.message : t('verify_btn'));
    } finally {
      setBusy('');
    }
  }

  /** 記憶體夠不夠。大模型看總記憶體（16 GB 手機可用常只有 5～7 GB），小模型看當下可用。 */
  function memHave(id: string): number | null {
    const need = NEEDS[id]?.ramMb ?? 1024;
    if (!diag) return null;
    // 4 GB 以上的模型用「手機總記憶體」判斷：16 GB 手機平常可用只有 5～7 GB，
    // 拿當下可用去擋會把明明跑得動的機器關在門外。小模型才看當下可用。
    return need >= 4096 ? diag.totalMemMb : diag.availMemMb;
  }

  function ramOk(id: string): boolean {
    const need = NEEDS[id]?.ramMb ?? 1024;
    const have = memHave(id);
    if (have === null) return true;
    return have >= need;
  }

  /** 這台跑起來的判斷，統一放在卡片標題旁 */
  function runBadge(id: string): { key: string; cls: string } {
    const need = NEEDS[id]?.ramMb ?? 1024;
    const have = memHave(id);
    if (have === null) return { key: 'run_ok', cls: 'badge' };
    if (have < need) return { key: 'run_no', cls: 'badge bad' };
    if (have < need * 1.5) return { key: 'run_slow', cls: 'badge' };
    return { key: 'run_ok', cls: 'badge ok' };
  }

  function toggleSel(id: string) {
    setSel((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  }

  const visibleModels = useMemo(
    () => models.filter((m) => dev || (m.id !== 'wan13b' && m.id !== 'wanvace')),
    [models, dev],
  );

  function selectAll() {
    const ids = visibleModels
      .filter((m) => m.hasSource && (!m.downloaded || hasUpdate(m)))
      .map((m) => m.id);
    setSel(ids);
  }

  const installedN = visibleModels.filter((m) => m.downloaded).length;
  const updN = visibleModels.filter((m) => hasUpdate(m)).length;
  const dlSel = sel.filter((id) => {
    const m = visibleModels.find((x) => x.id === id);
    return !!m && m.hasSource && (!m.downloaded || hasUpdate(m));
  });
  const updSel = sel.filter((id) => {
    const m = visibleModels.find((x) => x.id === id);
    return !!m && hasUpdate(m);
  });
  const delSel = sel.filter((id) => !!visibleModels.find((x) => x.id === id)?.downloaded);
  const labelOf = (id: string) => SHORT_NAME[id] ?? models.find((m) => m.id === id)?.name ?? id;

  /** 一顆模型卡：所有模型都用同一個格式（名稱、狀態、規格、用途、按鈕） */
  function renderCard(m: ModelInfo) {
    const p = progress[m.id];
    const need = NEEDS[m.id];
    const badge = runBadge(m.id);
    const defs = SETTINGS_DEF[m.id] ?? [];
    const open = openId === m.id;
    const shop = openSettings === m.id;
    const up = hasUpdate(m);
    const ready = READY_IDS.includes(m.id);
    const checked = sel.includes(m.id);

    const statusKey = p
      ? 'st_downloading'
      : m.downloaded
        ? 'st_installed'
        : m.hasSource
          ? 'st_not_downloaded'
          : 'not_uploaded';

    const specs = [
      need ? t('spec_mem', { m: Math.round(need.ramMb / 1024) }) : '',
      m.bytes ? t('spec_space', { s: formatSize(m.bytes) }) : '',
      // 共用的檔案（例如文字編碼器）已經在了：這次只要補差額，講清楚才不會被總大小嚇到
      !m.downloaded && m.bytes && m.downloadedBytes > 0 && m.downloadedBytes < m.bytes
        ? t('spec_need_more', { s: formatSize(m.bytes - m.downloadedBytes) })
        : '',
      m.downloaded ? t('ver_installed', { v: m.installedVersion ?? 1 }) : '',
      up ? t('ver_new', { v: m.version ?? 1 }) : m.downloaded ? t('ver_uptodate') : '',
    ]
      .filter(Boolean)
      .join(' · ');

    return (
      <div className="card model-card" key={m.id} id={'model-card-' + m.id}>
        <div className="model-head-row">
          {m.hasSource && m.id !== TTS_ID ? (
            <input
              type="checkbox"
              className="sel-box"
              checked={checked}
              onChange={() => toggleSel(m.id)}
              aria-label={labelOf(m.id)}
            />
          ) : (
            <span className="sel-box" />
          )}
          <button className="model-head grow" onClick={() => setOpenId(open ? '' : m.id)}>
            <div className="model-line1">
              <span className="model-name">{SHORT_NAME[m.id] ?? m.name}</span>
              <span className={p ? 'badge ok' : m.downloaded ? (up ? 'badge' : 'badge ok') : 'badge'}>{t(statusKey)}</span>
              {need ? <span className={badge.cls}>{t(badge.key)}</span> : null}
            </div>
            <div className="model-line2">
              {PURPOSE_KEY[m.id] ? t(PURPOSE_KEY[m.id]) : KIND_KEY[m.kind] ? t(KIND_KEY[m.kind]) : m.kind}
            </div>
            <div className="model-line2 specs">{specs}</div>
          </button>
        </div>

        {open ? (
          <div style={{ marginTop: 8 }}>
            {need ? <div className="muted">{t(need.note)}</div> : null}
            {!ready ? <div className="muted">{t('not_uploaded')}</div> : null}

            {p ? (
              <div style={{ marginTop: 8 }}>
                <div className="muted">
                  {(p.message
                    ? p.message
                    : t('dl_progress', {
                        p: (p.percent >= 0 ? p.percent + '%' : formatSize(p.doneBytes)) + (p.file ? '（' + p.file + '）' : ''),
                      })) + (p.speed ? ' · ' + p.speed + ' KB/s' : '')}
                </div>
                <div style={{ height: 6, background: 'var(--border)', borderRadius: 3, marginTop: 4 }}>
                  <div
                    style={{
                      height: 6,
                      width: Math.max(2, p.percent) + '%',
                      background: 'var(--primary)',
                      borderRadius: 3,
                    }}
                  />
                </div>
              </div>
            ) : null}

            <div className="row wrap" style={{ marginTop: 10 }}>
              {!m.downloaded ? (
                <button
                  className="primary"
                  disabled={busy === m.id || !m.hasSource || !pro || !ramOk(m.id)}
                  onClick={() => void batchRun([m.id])}
                >
                  {!pro
                    ? t('locked')
                    : !ramOk(m.id)
                      ? t('mem_low')
                      : !m.hasSource
                        ? t('not_uploaded')
                        : busy === m.id
                          ? t('downloading')
                          : t('download')}
                </button>
              ) : (
                <>
                  {up ? (
                    <button className="primary" disabled={busy === m.id} onClick={() => void batchRun([m.id])}>
                      {busy === m.id ? t('updating') : t('update_to', { v: m.version ?? 1 })}
                    </button>
                  ) : null}
                  <button className="ghost small" disabled={busy === m.id} onClick={() => void remove(m.id)}>
                    {t('delete')}
                  </button>
                </>
              )}
              {m.id === 'zipvoice' && m.downloaded ? (
                <button
                  className="ghost small"
                  onClick={() => {
                    // 聲音設定在「語音朗讀」卡裡：一起把那一張打開，看得到錄音與選音檔
                    setOpenId(TTS_ID);
                    setCloneOpen(true);
                  }}
                >
                  {t('clone_tool')}
                </button>
              ) : null}
              {busy === m.id ? (
                <button className="danger small" onClick={() => void stopDownload()}>
                  {t('stop_download')}
                </button>
              ) : null}
              {defs.length > 0 ? (
                <button className="ghost small" onClick={() => setOpenSettings(shop ? '' : m.id)}>
                  {t('model_settings')}
                </button>
              ) : null}
            </div>

            {m.id === 'speaker' && m.downloaded ? <SpeakerEnrollPanel /> : null}
            {m.id === 'yolo' ? <VisionPanel downloaded={m.downloaded} /> : null}

            {shop ? (
              <div className="model-settings">
                {defs.map((f) => (
                  <div key={f.key}>
                    <label>{f.label}</label>
                    {f.type === 'select' ? (
                      <select
                        value={modelSettings[m.id]?.[f.key] ?? f.def}
                        onChange={(e) => void saveModelSetting(m.id, f.key, e.target.value)}
                      >
                        {(f.options ?? []).map((o) => (
                          <option key={o} value={o}>
                            {o}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <input
                        value={modelSettings[m.id]?.[f.key] ?? f.def}
                        onChange={(e) => void saveModelSetting(m.id, f.key, e.target.value)}
                        placeholder={f.hint}
                      />
                    )}
                    {f.hint && f.type === 'select' ? <div className="muted">{f.hint}</div> : null}
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    );
  }

  /** 語音朗讀：不是模型，但引擎、語速與存檔格式都在這張卡裡管；可點標題收起 */
  function renderTtsCard() {
    const engine = modelSettings[TTS_ID]?.engine ?? 'system';
    const open = openId === TTS_ID;
    return (
      <div className="card model-card" key={TTS_ID}>
        <div className="model-head-row">
          <span className="sel-box" />
          <button className="model-head grow" onClick={() => setOpenId(open ? '' : TTS_ID)}>
            <div className="model-line1">
              <span className="model-name">{t('voice_read')}</span>
              <span className="badge ok">{engine === 'clone' ? t('voice_clone') : t('voice_sys')}</span>
            </div>
            <div className="model-line2">{t(PURPOSE_KEY[TTS_ID] ?? 'purpose_tts')}</div>
            <div className="model-line2 specs">
              {t('speak_rate')} {ttsRate} · {t('tts_format_val')}
            </div>
          </button>
        </div>
        {open ? (
          <div style={{ marginTop: 8 }}>
            <div className="model-settings">
              <div>
                <label>{t('voice_engine')}</label>
                <select
                  value={engine}
                  onChange={(e) => void saveModelSetting(TTS_ID, 'engine', e.target.value)}
                >
                  <option value="system">{t('voice_sys')}</option>
                  <option value="clone">{t('voice_clone')}</option>
                </select>
              </div>
              {engine === 'clone' ? (
                <>
                  <div className="muted">{t('voice_clone_need')}</div>
                  <div>
                    <button className="ghost small" onClick={() => setCloneOpen(!cloneOpen)}>
                      {cloneOpen ? t('collapse') : t('clone_setup_title')}
                    </button>
                  </div>
                  {cloneOpen ? (
                    <VoiceClonePanel
                      inline
                      onClose={() => setCloneOpen(false)}
                      onError={(m) => setErr(m)}
                      onDone={(url) => setVoiceUrl(url)}
                    />
                  ) : null}
                </>
              ) : (
                <div>
                  <label>{t('speak_rate')}</label>
                  <select value={ttsRate} onChange={(e) => setTtsRateAndSave(e.target.value)}>
                    <option value="1">1.0</option>
                    <option value="2">2.0</option>
                    <option value="3">3.0</option>
                    <option value="4">4.0</option>
                  </select>
                  <div className="muted">{t('speak_rate_note')}</div>
                  <div className="row" style={{ marginTop: 8 }}>
                    <button className="ghost small" onClick={() => void openTtsSettings()}>
                      {t('tts_open')}
                    </button>
                  </div>
                </div>
              )}
              <div>
                <label>{t('tts_format')}</label>
                <div className="muted">{t('tts_format_val')}</div>
              </div>
            </div>
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <div className="page">
      {!pro ? (
        <div className="card">
          <h3>{t('unlock_required')}</h3>
          <p className="muted">{t('unlock_body')}</p>
          <div className="row" style={{ marginTop: 8 }}>
            <button className="primary" onClick={onNeedPro}>
              {t('go_subscribe')}
            </button>
          </div>
        </div>
      ) : null}

      {/* 這一台：裝置規格、儲存、已安裝與可更新數量，以及全域的檢查動作 */}
      <div className="card">
        <div className="row device-head">
          <h3 className="grow">
            {diag?.deviceModel || (isNative() ? t('device_check') : t('device_web'))}
          </h3>
          <span className="device-badges">
            {installedN ? <span className="badge ok">{t('installed_n', { n: installedN })}</span> : null}
            {updN ? <span className="badge">{t('upd_n', { n: updN })}</span> : null}
          </span>
        </div>
        {diag ? (
          <>
            <div className="mono" style={{ display: 'grid', gap: 4 }}>
              <div>
                {t('mem_line', {
                  t: Math.round(diag.totalMemMb / 1024),
                  a: Math.round(diag.availMemMb / 1024),
                  c: diag.cores,
                })}
              </div>
              <div>
                {t('native_line')}
                <span className={diag.litertAvailable ? 'badge ok' : 'badge bad'}>
                  {diag.litertAvailable ? t('available') : t('unavailable')}
                </span>
              </div>
            </div>
            {storage ? (
              <div style={{ marginTop: 8 }}>
                <div className="muted">
                  {t('storage_used', { u: formatSize(storage.usedBytes) })}
                  {storage.freeBytes >= 0 ? t('storage_free', { f: formatSize(storage.freeBytes) }) : ''}
                </div>
                <div style={{ height: 6, background: 'var(--border)', borderRadius: 3, marginTop: 4 }}>
                  <div
                    style={{
                      height: 6,
                      width:
                        storage.freeBytes >= 0 && storage.usedBytes + storage.freeBytes > 0
                          ? Math.min(100, Math.round((storage.usedBytes / (storage.usedBytes + storage.freeBytes)) * 100)) + '%'
                          : '0%',
                      background: 'var(--primary)',
                      borderRadius: 3,
                    }}
                  />
                </div>
              </div>
            ) : (
              <div className="muted" style={{ marginTop: 6 }}>
                {isNative() ? t('storage_reading') : t('storage_web')}
              </div>
            )}
          </>
        ) : (
          <p className="muted">{isNative() ? t('checking') : t('device_web')}</p>
        )}
        <div className="row wrap" style={{ marginTop: 10 }}>
          <button className="ghost small" disabled={checking || !isNative()} onClick={() => void checkUpdates()}>
            {checking ? t('checking') : t('act_check')}
          </button>
          <button className="ghost small" disabled={busy === 'temp' || !isNative()} onClick={() => void cleanTemp()}>
            {busy === 'temp' ? t('clearing') : t('clean_temp')}
          </button>
          <button className="ghost small" disabled={busy === 'verify' || !isNative()} onClick={() => void verifyFiles()}>
            {busy === 'verify' ? t('checking') : t('verify_btn')}
          </button>
          <button className="ghost small" disabled={!isNative()} onClick={() => void refreshStorage()}>
            {t('refresh')}
          </button>
          <button className="danger small" disabled={busy === 'clear' || !isNative()} onClick={() => setClearAsk(true)}>
            {busy === 'clear' ? t('clearing') : t('clear_models')}
          </button>
        </div>
        {clearAsk ? (
          <div className="card confirm" style={{ marginTop: 8 }}>
            <div>{t('clear_models_confirm')}</div>
            <div className="row" style={{ marginTop: 8 }}>
              <button className="danger" onClick={() => void clearAll()}>
                {t('clear_confirm_yes')}
              </button>
              <button className="ghost" onClick={() => setClearAsk(false)}>
                {t('cancel')}
              </button>
            </div>
          </div>
        ) : null}
      </div>

      {/* 批次操作列：勾選後一次下載或更新 */}
      <div className="card">
        <div className="row wrap">
          <button className="ghost small" onClick={selectAll} disabled={!models.length}>
            {t('act_sel_all')}
          </button>
          <button className="ghost small" onClick={() => setSel([])} disabled={!sel.length}>
            {t('act_sel_none')}
          </button>
          <button className="primary small" disabled={!sel.length || !!queue} onClick={() => void batchRun(dlSel)}>
            {t('act_dl_sel', { n: dlSel.length })}
          </button>
          <button className="primary small" disabled={!updSel.length || !!queue} onClick={() => void batchRun(updSel)}>
            {t('act_upd_sel', { n: updSel.length })}
          </button>
          <button className="danger small" disabled={!delSel.length || !!queue} onClick={() => setConfirmDel(delSel)}>
            {t('act_del_sel', { n: delSel.length })}
          </button>
        </div>
        {queue ? (
          <div className="muted" style={{ marginTop: 8 }}>
            {t('queue_pos', { i: queue.i + 1, n: queue.ids.length })} · {labelOf(queue.ids[queue.i])}
          </div>
        ) : null}
        {confirmDel ? (
          <div className="card confirm" style={{ marginTop: 8 }}>
            <div>{t('del_sel_confirm', { n: confirmDel.length })}</div>
            <div className="row" style={{ marginTop: 8 }}>
              <button className="danger" onClick={() => void removeMany(confirmDel)}>
                {t('delete')}
              </button>
              <button className="ghost" onClick={() => setConfirmDel(null)}>
                {t('cancel')}
              </button>
            </div>
          </div>
        ) : null}
      </div>

      {err ? <div className="err">{err}</div> : null}
      {autoMsg ? <div className="muted">{autoMsg}</div> : null}

      {voiceUrl ? (
        <div className="card">
          <div className="muted">{t('kind_clone')}</div>
          <audio controls src={voiceUrl} style={{ width: '100%', marginTop: 6 }} />
        </div>
      ) : null}

      {GROUPS.map((g) => {
        if (g.key === 'video' && (!dev || !VIDEO_GEN_ENABLED)) return null;
        const rows = g.ids
          .map((id) => models.find((m) => m.id === id))
          .filter((m): m is ModelInfo => !!m);
        if (!rows.length && g.key !== 'voice') return null;
        return (
          <div key={g.key} className="model-group">
            <div className="group-title">{t(g.title)}</div>
            {rows.map((m) => renderCard(m))}
            {g.key === 'voice' ? renderTtsCard() : null}
          </div>
        );
      })}

      {VIDEO_GEN_ENABLED ? (
      <div className="card">
        <h3>生成與錯誤紀錄</h3>
        <p className="muted">
          每次生影片、快速測試、後端對照的結果都記在這（最多 30 筆），閃退的原因接在下面。
          切頁、被系統砍掉後回來，照樣看得到上一次跑到哪、成功還是失敗。
        </p>
        {isNative() ? (
          <div className="row wrap" style={{ marginTop: 8, alignItems: 'center' }}>
            <span className="muted" style={{ fontSize: 12.5 }}>
              生影片背景執行保護：
              {bgIgnoring === null ? '檢查中…' : bgIgnoring ? '✅ 已不受電池限制' : '⚠ 受電池限制（長時間生成可能被系統中止）'}
            </span>
            {bgIgnoring === false ? (
              <button className="ghost small" onClick={() => void requestBgAllow()}>
                允許背景執行
              </button>
            ) : null}
            <button className="ghost small" onClick={() => void refreshBgStatus()}>
              重新檢查
            </button>
          </div>
        ) : null}
        {bgIgnoring === false ? (
          <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>
            系統可能在長時間降噪時把 App 收掉。按「允許背景執行」後選「允許／不受限制」，回來再按「重新檢查」。
          </div>
        ) : null}
        <div className="row wrap" style={{ marginTop: 8 }}>
          <button
            className="ghost small"
            onClick={() => {
              void loadVideoLog().then(setVideoLog);
              void refreshErrLog();
              void refreshVideoDiag();
            }}
          >
            {t('refresh')}
          </button>
          <button
            className="ghost small"
            disabled={!videoLog.length && !errLog && !engineLog}
            onClick={() =>
              void copyText(
                [
                  videoLog.map(formatVideoLogEntry).join('\n'),
                  errLog ? '== 錯誤 ==\n' + errLog : '',
                  engineLog ? '== 生影片引擎與心跳紀錄 ==\n' + engineLog : '',
                ]
                  .filter(Boolean)
                  .join('\n\n'),
              )
            }
          >
            {t('copy')}
          </button>
          <button
            className="ghost small"
            disabled={!engineLog && !videoLog.length && !crashLog.trim()}
            onClick={() => void copyLatest()}
          >
            複製最近一次
          </button>
          <button
            className="danger small"
            disabled={!videoLog.length && !errLog && !engineLog && !crashLog}
            onClick={() => setLogClearAsk('all')}
          >
            清除全部紀錄
          </button>
        </div>
        {logClearAsk === 'all' ? (
          <div className="card" style={{ marginTop: 8, padding: 10, borderColor: 'var(--danger, #dc2626)' }}>
            <div style={{ fontSize: 13 }}>要清空全部的生成紀錄、引擎紀錄、崩潰紀錄與錯誤紀錄嗎？清除後無法復原。</div>
            <div className="row wrap" style={{ marginTop: 8 }}>
              <button className="danger small" onClick={() => void clearAllLogs()}>
                確定清除
              </button>
              <button className="ghost small" onClick={() => setLogClearAsk('')}>
                取消
              </button>
            </div>
          </div>
        ) : null}
        {videoLog.length ? (
          <div className="muted" style={{ marginTop: 8, fontSize: 12 }}>
            共 {videoLog.length} 筆，顯示最近 {Math.min(10, videoLog.length)} 筆
          </div>
        ) : null}
        {videoLog.length ? (
          <div style={{ marginTop: 6, display: 'flex', flexDirection: 'column', gap: 6 }}>
            {videoLog.slice(0, 10).map((e) => (
              <details key={(e.id || '') + e.at} className="card" style={{ margin: 0, padding: 8 }}>
                <summary style={{ cursor: 'pointer', fontSize: 12.5 }}>
                  {formatVideoLogEntry(e)}
                </summary>
                <div className="muted" style={{ fontSize: 11.5, marginTop: 4, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                  {e.stage ? '最後階段：' + e.stage + (e.step ? '（' + e.step + '）' : '') + '\n' : ''}
                  {e.detail ? '最後紀錄：\n' + e.detail : '沒有更多細節'}
                </div>
                <button
                  className="ghost small"
                  style={{ marginTop: 4 }}
                  onClick={() => void copyText(formatVideoLogEntry(e) + '\n' + (e.detail || ''))}
                >
                  {t('copy')}
                </button>
              </details>
            ))}
          </div>
        ) : (
          <div className="muted" style={{ marginTop: 6 }}>
            還沒有影片生成紀錄
          </div>
        )}

        <details style={{ marginTop: 12, borderTop: '1px solid var(--border)', paddingTop: 8 }}>
          <summary style={{ cursor: 'pointer', fontWeight: 600, fontSize: 14 }}>
            生影片引擎與心跳紀錄{engineLog ? '（有）' : '（目前沒有）'}
          </summary>
          <p className="muted" style={{ marginTop: 4 }}>
            引擎的階段、每一步降噪、記憶體用量與錯誤都在這裡；生影片中若被系統中止，最後一行就是停在的地方。
          </p>
          {engineLog ? (
            <pre className="mono" style={{ marginTop: 6, maxHeight: 260, overflow: 'auto', whiteSpace: 'pre-wrap', fontSize: 11 }}>
              {engineLog}
            </pre>
          ) : (
            <div className="muted" style={{ marginTop: 4 }}>{logBusy ? '讀取中…' : '目前沒有引擎紀錄'}</div>
          )}
          <div className="row wrap" style={{ marginTop: 6 }}>
            <button className="ghost small" disabled={logBusy} onClick={() => void refreshVideoDiag()}>
              {logBusy ? '讀取中…' : '重新讀取引擎紀錄'}
            </button>
            <button className="ghost small" disabled={!engineLog} onClick={() => void copyText(engineLog)}>
              {t('copy')}
            </button>
            <button className="ghost small" disabled={!engineLog && !crashLog} onClick={() => setLogClearAsk('engine')}>
              清除引擎紀錄
            </button>
          </div>
          {logClearAsk === 'engine' ? (
            <div className="row wrap" style={{ marginTop: 6 }}>
              <span className="muted" style={{ fontSize: 12.5 }}>要清空引擎紀錄與崩潰紀錄嗎？</span>
              <button className="danger small" onClick={() => void clearEngineLogs()}>
                確定清除
              </button>
              <button className="ghost small" onClick={() => setLogClearAsk('')}>
                取消
              </button>
            </div>
          ) : null}
          {crashLog ? (
            <>
              <div style={{ marginTop: 8, fontWeight: 600, fontSize: 13 }}>最後一次原生崩潰紀錄</div>
              <pre className="mono" style={{ marginTop: 4, maxHeight: 220, overflow: 'auto', whiteSpace: 'pre-wrap', fontSize: 11 }}>
                {crashLog}
              </pre>
            </>
          ) : null}
        </details>

        <details style={{ marginTop: 12, borderTop: '1px solid var(--border)', paddingTop: 8 }}>
          <summary style={{ cursor: 'pointer', fontWeight: 600, fontSize: 14 }}>
            最近一次錯誤{errLog ? '（有）' : '（目前沒有）'}
          </summary>
          <p className="muted" style={{ marginTop: 4 }}>{t('errlog_body')}</p>
          {errLog ? (
            <>
              <pre className="mono" style={{ marginTop: 6, maxHeight: 220, overflow: 'auto', whiteSpace: 'pre-wrap', fontSize: 11 }}>
                {errLog}
              </pre>
              <button className="ghost small" style={{ marginTop: 6 }} onClick={() => void clearErrLog()}>
                清除錯誤
              </button>
            </>
          ) : (
            <div className="muted" style={{ marginTop: 4 }}>
              {t('no_errlog')}（被系統直接關掉時不會留下）
            </div>
          )}
        </details>
      </div>
      ) : null}

      <div className="card">
        <h3>{t('how_to')}</h3>
        <p className="muted">{t('how_to_body')}</p>
      </div>

    </div>
  );
}

import { useDragOrder } from '../lib/useDragOrder';
import { useDictation } from '../lib/useDictation';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Capacitor } from '@capacitor/core';
import { Browser } from '@capacitor/browser';
import { Share } from '@capacitor/share';
import { readImageDataUrl } from '../lib/image';
import { copyText, saveImage, shareAudio, writeAudio } from '../lib/save';
import { displaySrc } from '../lib/mediaStore';
import { pushBackHandler } from '../lib/backHandler';
import { generateImage, imageSearch, type ImageHit } from '../lib/web';
import {
  clearChat,
  deleteMessage,
  getChatState,
  pushLiveLine,
  pushNote,
  pushUser,
  searchRecords,
  sendMessage,
  setLiveActive,
  setMessageTranslation,
  stopChat,
  useChatState,
} from '../lib/chatStore';
import { pickBrain } from '../lib/brains';
import { route, type ToolName } from '../lib/router';
import { isNative, LocalModel, nativeDiagnose, type LlmStateEvent, type LlmStatus } from '../lib/native';
import { isCodingOnlyKey, keyImage, type AppSettings, type KeyEntry } from '../lib/store';
import { checkAppUpdate, type AppRelease } from '../lib/updates';
import { apkUninstallNotice, downloadAndInstallApk } from '../lib/apk';
import { Icon } from '../components/icons';
import { Markdown } from '../components/Markdown';
import MeetingSummaryPanel from '../components/MeetingSummaryPanel';
import { useStickToBottom } from '../lib/useStickToBottom';
import { getModelNumber, getModelSetting } from '../lib/modelPrefs';
import { addVideoLog, loadVideoLog, updateVideoLog } from '../lib/videoLog';
import { localeName, t, translateTarget, useLocale } from '../lib/i18n';
import { chat } from '../lib/llm';
import { VIDEO_GEN_ENABLED } from '../lib/features';
import { withEngineLock } from '../lib/engineMutex';
import { isAbortError, makeAbortError } from '../lib/appError';

interface Props {
  keys: KeyEntry[];
  settings: AppSettings;
  /** 全功能（還在試用、付費中或已解鎖）；false 時不能叫地端模型 */
  pro: boolean;
  /** 開發者解鎖：生影片、圖片動畫這些還沒調好的功能只在這裡出現 */
  dev: boolean;
}

type GenProvider = 'agnes' | 'gemini' | 'other' | 'none';

function providerOf(entry: KeyEntry | null): GenProvider {
  if (!entry) return 'none';
  if (entry.provider === 'agnes') return 'agnes';
  if (entry.provider === 'gemini') return 'gemini';
  return 'other';
}

const TOOL_VIA: Record<ToolName, string> = {
  upscale: 'via_up',
  translate: 'via_translate',
  listen: 'via_listen',
  genimage: 'via_genimage',
};

/** 工具跑起來時頂欄要提的標籤：沒列到的就不提名字，只顯示已跑時間 */
const BUSY_LABEL: Record<string, string> = {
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
function fmtElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
}

/**
 * 「運算後端」設定值 → 引擎吃的 backend 字串。
 * 自動＝CPU：這台手機實測 NPU 極慢（37 分鐘才 3/4 步）、Vulkan 不支援這顆影片模型，
 * 所以預設先走 CPU；要試其他後端在設定裡手動切。
 */
function backendOf(choice: string): string {
  if (choice === 'HTP（NPU）') return 'HTP0,te=cpu,vae=cpu';
  if (choice === 'Vulkan（GPU）') return 'vulkan0,te=cpu';
  return 'cpu';
}

/** 後端名稱，顯示在狀態列與對照結果用 */
function backendLabel(choice: string): string {
  if (choice === 'HTP（NPU）') return 'HTP（NPU）';
  if (choice === 'Vulkan（GPU）') return 'Vulkan（GPU）';
  if (choice === 'CPU') return 'CPU';
  return '自動（CPU）';
}

/** 原生端回報「最後真正跑完」的後端字串 → 顯示名稱；失敗退過也能看出實際用哪個 */
function backendActualLabel(actual: string | undefined, choice: string): string {
  if (!actual) return backendLabel(choice);
  if (actual === 'cpu') return 'CPU';
  if (actual.startsWith('vulkan')) return 'Vulkan（GPU）';
  if (actual.startsWith('HTP')) return 'HTP（NPU）';
  return backendLabel(choice);
}

/** 各階段秒數，寫進影片紀錄；優化前後就看這行 */
function phaseText(p?: { load?: number; prep?: number; sample?: number; encode?: number; text?: number; vae?: number }): string {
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
function npuEnvOf(repack: string, batch: string, mbuf: string, vmem: string, mmap: string): string {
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
function attnOf(v: string): string {
  return v === '相容模式（關閉）' ? 'auto,te=off' : '';
}

/**
 * 生影片與圖片動畫共用的後端設定：後端、執行緒、注意力、加速環境變數一次讀齊。
 * 四個入口（正式、快速、後端對照、圖片動畫）都走這裡，改一處就全部一致。
 */
async function wanRunConfig(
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

/**
 * 正在跑的影片生成。放在元件外面：切到「地端模型」頁再回來時，
 * 元件會重新掛載，狀態若只放在元件裡，右上角的已跑時間就會消失。
 */
type ActiveVideoGen = {
  kind: 'video' | 'anim';
  startedAt: number;
  cmp: { i: number; n: number; label: string } | null;
};
let activeVideoGen: ActiveVideoGen | null = null;
/** 正在進行中的影片紀錄 id：進度事件會更新同一筆，App 被關掉也留得住「進行中」 */
let activeVideoLogId: string | null = null;
let lastVideoLogWrite = 0;

function videoGen(kind: 'video' | 'anim'): ActiveVideoGen {
  activeVideoGen = { kind, startedAt: Date.now(), cmp: null };
  return activeVideoGen;
}

export default function ChatPage({ keys, settings, pro, dev }: Props) {
  const state = useChatState();
  const locale = useLocale();
  const [input, setInput] = useState('');
  const [pendingImages, setPendingImages] = useState<string[]>([]);
  const [useWeb, setUseWeb] = useState(settings.autoWeb);
  const [hits, setHits] = useState<ImageHit[]>([]);
  const [viewing, setViewing] = useState<ImageHit | null>(null);
  useEffect(() => {
    if (!viewing) return;
    return pushBackHandler(() => {
      setViewing(null);
      return true;
    });
  }, [viewing]);
  const [toolBusy, setToolBusy] = useState('');
  const [toolMsg, setToolMsg] = useState('');
  const [toolErr, setToolErr] = useState('');
  const [confirmClear, setConfirmClear] = useState(false);
  /** 會議摘要面板：從工具列開關，選檔後在背景跑 */
  const [meetingOpen, setMeetingOpen] = useState(false);
  const [headOpen, setHeadOpen] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  const chatToolsDrag = useDragOrder('chat_tools', ['attach', 'live', 'meeting', 'speak', 'ocr', 'rag', 'genCloud', 'genLocal', 'devVideo', 'devAnim', 'upscale', 'searchImage', 'web', 'trash']);
  const [online, setOnline] = useState(typeof navigator === 'undefined' ? true : navigator.onLine !== false);
  const { listening, micAvail, toggleMic, stopMic: stopMicDict } = useDictation(input, setInput, (m) => setToolErr(m));
  const [llmMsg, setLlmMsg] = useState('');
  const [choice, setChoice] = useState('');
  const [localStat, setLocalStat] = useState<LlmStatus>({ ready: false, loaded: false, bytes: 0 });
  const [appUpdate, setAppUpdate] = useState<AppRelease | null>(null);
  const [apkBusy, setApkBusy] = useState(false);
  const [apkPct, setApkPct] = useState(-1);
  const [apkMsg, setApkMsg] = useState('');
  const [apkFail, setApkFail] = useState(false);
  const [liveSpeak, setLiveSpeak] = useState(false);
  /** 正在朗讀的那一則文字；空字串＝沒在唸 */
  const [speakingText, setSpeakingText] = useState('');
  /** 這一句在系統語音裡的編號：只認這一句的「唸完」，停止鍵才不會亂消失 */
  const speakingIdRef = useRef('');
  /** 朗讀階段：準備中（還在合成）／播放中，按鈕文字才說得清楚 */
  const [speakPhase, setSpeakPhase] = useState<'idle' | 'preparing' | 'playing'>('idle');
  /** ZipVoice 唸出來的 wav 用到的播放器，換句或按停止時要停掉 */
  const cloneAudioRef = useRef<HTMLAudioElement | null>(null);
  /** 上方那一欄的第二種內容：生圖／語音這些沒有 token 的動作顯示花多久 */
  const [actionNote, setActionNote] = useState('');

  const fileRef = useRef<HTMLInputElement>(null);
  const ocrRef = useRef<HTMLInputElement>(null);
  const upRef = useRef<HTMLInputElement>(null);
  /**
   * 圖片動畫：按工具列的「動畫」選一張圖，圖就放進下面那排附件預覽（跟 📎 同一個位置），
   * 之後像平常一樣打字、按送出就開始。動靜、尺寸、秒數、步數都在地端模型頁那張卡設定。
   */
  const animRef = useRef<HTMLInputElement>(null);
  const [animMode, setAnimMode] = useState(false);
  /** 生影片／圖片動畫的起始時間；有值就代表正在生成，右上角顯示階段與已跑時間 */
  const [genStartAt, setGenStartAt] = useState(0);
  /** 每秒跳一次，讓「已跑 2:31」自己走 */
  const [, setGenTick] = useState(0);
  /** 最後一次收到進度訊息的時間：太久沒變就提示可能卡住 */
  const [toolMsgAt, setToolMsgAt] = useState(0);
  /** 其他地端工作（掃描、去背、放大、翻譯、生圖、搜尋）的開始時間：頂欄統一看得到跑多久 */
  const [toolStartAt, setToolStartAt] = useState(0);
  /** 生成中的階段文字與百分比：放在頂欄，工具列收起、換頁回來也看得到 */
  const [genStageText, setGenStageText] = useState('');
  const [genPct, setGenPct] = useState(-1);
  /** 按了停止、還在等引擎跑到下一個檢查點 */
  const [stopping, setStopping] = useState(false);
  const stoppingRef = useRef(false);
  /** 後端對照進行中：記第幾輪、共幾輪、哪個後端，進度訊息要接在後面 */
  const compareRef = useRef<{ i: number; n: number; label: string } | null>(null);
  const [ocrBusy, setOcrBusy] = useState(false);
  /** 地端工具（放大／OCR／翻譯／地端生圖）的取消訊號（強化階段 4）：
   *  等引擎鎖時按停止可離開隊列；執行中按停止則丟棄結果（引擎跑完才放鎖）。 */
  const toolAbortRef = useRef<AbortController | null>(null);
  function beginToolAbort(): AbortSignal {
    toolAbortRef.current = new AbortController();
    return toolAbortRef.current.signal;
  }
  const bottomRef = useRef<HTMLDivElement>(null);
  const touchY = useRef(0);
  const swiped = useRef(false);
  /** 工具列：從把手點開時給長一點，平常碰畫面／打字 4 秒後自己收起 */
  const toolsDelayRef = useRef(4000);
  /** 有工具在跑（生圖、生影片、掃描、聽譯）就不收，跑完再重新計時 */
  const toolsBusy = toolBusy !== '' || ocrBusy || state.liveActive;
  /** 生影片或圖片動畫正在跑：右上角改顯示階段與已跑時間 */
  const generating = toolBusy === 'video' || toolBusy === 'anim';
  /** 頂欄要提的工具名稱，沒有在跑就空字串 */
  const busyLabel = BUSY_LABEL[toolBusy] || (ocrBusy ? BUSY_LABEL.ocr : '');
  const busyText = busyLabel ? t(busyLabel) + ' · ' : '';

  useEffect(() => {
    if (!generating) {
      setGenStartAt(0);
      setGenStageText('');
      setGenPct(-1);
      try {
        localStorage.removeItem('ai_company_video_progress_v1');
      } catch {
        // 記不了不影響生成
      }
      return;
    }
    // 從別頁回來時，開始時間由共用狀態帶進來，不要覆蓋成現在
    setGenStartAt((prev) => (prev > 0 ? prev : Date.now()));
    const id = window.setInterval(() => setGenTick((n) => n + 1), 1000);
    return () => window.clearInterval(id);
  }, [generating]);

  // 一般地端工作也統一計時：一按下去就記，跑完清掉（生影片與動畫走上一個 effect）
  useEffect(() => {
    if (generating) return;
    if (toolBusy === '' && !ocrBusy) {
      setToolStartAt(0);
      return;
    }
    setToolStartAt((prev) => (prev > 0 ? prev : Date.now()));
  }, [generating, toolBusy, ocrBusy]);

  useEffect(() => {
    if (toolStartAt <= 0) return;
    const id = window.setInterval(() => setGenTick((n) => n + 1), 1000);
    return () => window.clearInterval(id);
  }, [toolStartAt]);

  // 切頁回來時，若引擎還在跑，把「已跑時間、第幾輪」接回來
  useEffect(() => {
    if (!isNative()) return;
    let alive = true;
    void LocalModel.videoStatus()
      .then((s) => {
        if (!alive) return;
        if (!s.busy) {
          activeVideoGen = null;
          return;
        }
        const g = activeVideoGen;
        if (!g) return;
        setToolBusy(g.kind === 'anim' ? 'anim' : 'video');
        setGenStartAt(g.startedAt);
        compareRef.current = g.cmp;
        // 換頁或重開 App 回來：把最後一次存下的階段接回頂欄
        try {
          const raw = localStorage.getItem('ai_company_video_progress_v1');
          if (raw) {
            const saved = JSON.parse(raw) as { at?: number; text?: string; pct?: number };
            if (typeof saved.at === 'number' && Date.now() - saved.at < 12 * 3600_000) {
              setGenStageText(saved.text ?? '');
              setGenPct(typeof saved.pct === 'number' ? saved.pct : -1);
            }
          }
        } catch {
          // 存檔壞掉就只顯示已跑時間
        }
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  /** 10 分鐘完全沒收到新進度：狀態列提醒可以停下來改用 CPU */
  const genStuck = generating && toolMsgAt > 0 && Date.now() - toolMsgAt > 600_000;

  // 工具列跟底部工具列一樣會自己收起：沒在動就收起來，碰畫面或打字重新計時。
  // 收起後那一條細把手還在，點一下或往上滑就回來。
  useEffect(() => {
    if (!toolsOpen || toolsBusy) return;
    let delay = toolsDelayRef.current;
    toolsDelayRef.current = 4000;
    let timer = window.setTimeout(() => setToolsOpen(false), delay);
    const wake = () => {
      window.clearTimeout(timer);
      delay = 4000;
      timer = window.setTimeout(() => setToolsOpen(false), delay);
    };
    document.addEventListener('touchstart', wake, { passive: true });
    document.addEventListener('focusin', wake);
    document.addEventListener('input', wake);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('touchstart', wake);
      document.removeEventListener('focusin', wake);
      document.removeEventListener('input', wake);
    };
  }, [toolsOpen, toolsBusy]);

  const imageKey = useMemo(
    () =>
      keys.find((k) => k.id === settings.imageKeyId && !isCodingOnlyKey(k)) ??
      keys.find((k) => k.apiKey && keyImage(k) && !isCodingOnlyKey(k)) ??
      keys.find((k) => k.apiKey && !isCodingOnlyKey(k)) ??
      null,
    [keys, settings.imageKeyId],
  );

  // 訊息長出來、串流每個字進來都往下跟；往上看歷史時會停住，滑回底部再恢復
  const forceScroll = useStickToBottom(
    bottomRef,
    `${state.messages.length}:${state.streaming.length}:${state.busy ? 1 : 0}:${state.stage ?? ''}:${confirmClear ? 1 : 0}:${toolMsg.length}:${toolErr.length}`,
  );

  /** 正在翻的訊息，避免同一個語系重複送 */
  const translatingRef = useRef<Set<string>>(new Set());
  // 介面語系換了，就把最近 20 則訊息翻成新語系；翻過的存起來，切回來不用再翻
  useEffect(() => {
    if (locale === 'zh-Hant') return;
    const entry = keys.find((k) => k.apiKey && k.baseUrl && k.model);
    if (!entry) return;
    const pending = state.messages.filter((m) => m.text && !m.tr?.[locale]).slice(-20);
    if (pending.length === 0) return;
    let alive = true;
    void (async () => {
      for (const m of pending) {
        if (!alive) return;
        const key = m.id + ':' + locale;
        if (translatingRef.current.has(key)) continue;
        translatingRef.current.add(key);
        try {
          const r = await chat(entry, [{ role: 'user', content: m.text }], {
            systemPrompt:
              'Translate the user text into ' +
              localeName(locale) +
              '. Keep numbers, names and [網1]-style source tags as they are. Output only the translation, no explanation.',
            temperature: 0.2,
            maxTokens: 1200,
          });
          if (alive && r.text.trim()) setMessageTranslation(m.id, locale, r.text.trim());
        } catch {
          // 這則翻不動就保留原文，不打斷其他則
        } finally {
          translatingRef.current.delete(key);
        }
      }
    })();
    return () => {
      alive = false;
    };
  }, [locale, state.messages.length]);

  useEffect(() => {
    const on = () => setOnline(true);
    const off = () => setOnline(false);
    window.addEventListener('online', on);
    window.addEventListener('offline', off);
    return () => {
      window.removeEventListener('online', on);
      window.removeEventListener('offline', off);
    };
  }, []);

  useEffect(() => {
    if (!isNative()) return;
    let h: { remove: () => void } | null = null;
    void LocalModel.addListener('llmState', (d: LlmStateEvent) => {
      setLlmMsg(d.message || '');
    }).then((handle) => {
      h = handle;
    });
    return () => {
      h?.remove();
    };
  }, []);

  // 朗讀唸完（或失敗）就把「停止」按鈕收回來
  useEffect(() => {
    if (!isNative()) return;
    let alive = true;
    let h: { remove: () => void } | null = null;
    let errHandle: { remove: () => void } | null = null;
    void LocalModel.addListener('ttsError', (d) => {
      if (!alive) return;
      speakingIdRef.current = '';
      setSpeakingText('');
      setSpeakPhase('idle');
      if (d?.message) setToolErr(d.message);
    }).then((handle) => {
      if (alive) errHandle = handle;
      else handle.remove();
    });
    void LocalModel.addListener('ttsState', (d) => {
      if (!alive) return;
      // 只處理自己送出那一句；其他句（含聽譯自動朗讀）不要動這裡
      if (!d.id || d.id !== speakingIdRef.current) return;
      if (d.state === 'start') {
        setSpeakPhase('playing');
      } else if (d.state === 'done') {
        speakingIdRef.current = '';
        setSpeakingText('');
        setSpeakPhase('idle');
      }
    }).then((handle) => {
      if (alive) h = handle;
      else handle.remove();
    });
    return () => {
      alive = false;
      h?.remove();
      errHandle?.remove();
    };
  }, []);

  // 本機生圖（iris-3b）的進度：一張要幾分鐘，把「現在跑到哪」寫在工具列那一行
  useEffect(() => {
    if (!isNative()) return;
    let alive = true;
    let h: { remove: () => void } | null = null;
    void LocalModel.addListener('imageProgress', (d) => {
      if (!alive) return;
      if (d?.message) setToolMsg('🖌 ' + d.message);
    }).then((handle) => {
      if (alive) h = handle;
      else handle.remove();
    });
    return () => {
      alive = false;
      h?.remove();
    };
  }, []);

  // 上次生影片在原生層崩潰（App 直接跳出）時，把留下的紀錄貼進對話，方便回報
  useEffect(() => {
    if (!isNative()) return;
    let alive = true;
    void LocalModel.videoCrashLog()
      .then((r) => {
        if (!alive || !r?.text) return;
        const seenKey = 'ai_company_video_crash_seen_v1';
        const stamp = r.text.length + ':' + r.text.slice(0, 160);
        let last = '';
        try {
          last = localStorage.getItem(seenKey) || '';
        } catch {
          last = '';
        }
        if (last === stamp) return;
        try {
          localStorage.setItem(seenKey, stamp);
        } catch {
          /* 記不了就算了 */
        }
        pushNote('上次生影片在手機原生層崩潰，留下的紀錄如下：\n\n' + r.text, [], [], 'NPU 診斷');
        setToolErr('上次生影片崩潰了，原因已貼在對話裡');
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  // 上次生成如果還停在「進行中」但原生端已經沒在跑，代表 App 被系統中止或當掉：
  // 改標成「已中斷」，附上引擎日誌尾段與最後進度，讓下次打開看得到原因。
  useEffect(() => {
    if (!isNative()) return;
    let alive = true;
    void (async () => {
      try {
        const log = await loadVideoLog();
        const stale = log.filter((e) => (e.status || (e.ok ? 'done' : 'failed')) === 'running');
        if (!stale.length) return;
        const [st, crash] = await Promise.all([
          LocalModel.videoRunState().catch(() => ({ busy: false })),
          LocalModel.videoCrashLog().catch(() => ({ text: '' })),
        ]);
        if (!alive || st.busy) return;
        let engineTail = '';
        try {
          const r = await LocalModel.videoEngineLog({ maxBytes: 65536 });
          engineTail = (r.text || '').trim();
        } catch {
          engineTail = '';
        }
        const tailLines = engineTail.split('\n').slice(-8).join('\n');
        const crashText = (crash.text || '').trim();
        const crashHead = crashText ? crashText.split('\n').slice(0, 3).join(' | ') : '';
        for (const e of stale) {
          const why = '上次生成沒有正常結束（可能是 App 被系統中止或當掉）'
            + (e.stage ? '，最後停在：' + e.stage : '')
            + (crashHead ? '（原生崩潰：' + crashHead.slice(0, 160) + '）' : '（沒有原生崩潰紀錄，較可能是被系統中止）');
          const detail = [
            e.detail || '',
            tailLines,
            crashText ? '== 崩潰紀錄 ==\n' + crashText.slice(0, 4000) : '',
          ].filter(Boolean).join('\n');
          await updateVideoLog(e.id || '', {
            status: 'interrupted',
            ok: false,
            message: why,
            detail,
          }).catch(() => undefined);
        }
        if (alive) setToolErr('上次生影片中斷了，原因與最後紀錄已放在「地端模型 → 生成與錯誤紀錄」');
      } catch {
        // 讀不到就算了
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  // 地端生影片的進度：一支要跑很久，把「讀模型／去噪第幾步／編碼第幾幀」寫在工具列那一行
  useEffect(() => {
    if (!isNative()) return;
    let alive = true;
    let h: { remove: () => void } | null = null;
    void LocalModel.addListener('videoProgress', (d) => {
      if (!alive) return;
      let what: string;
      if (d.stage === 1) {
        // 模型讀完就沒有新的步數可報：明講正在做提示詞編碼，不然畫面像卡在 100%
        what = d.percent >= 100 ? t('video_stage_prep') : t('video_stage_load') + (d.percent > 0 ? ' ' + d.percent + '%' : '');
      } else if (d.stage === 2) {
        what = t('video_stage_denoise', { a: d.step, b: d.total });
      } else if (d.stage === 4) {
        what = t('video_stage_encode', { a: d.step, b: d.total });
      } else {
        what = t('video_stage_finish');
      }
      // 後端對照時固定帶「第幾輪、哪個後端」，不然兩輪的進度看起來一模一樣
      const cmp = compareRef.current;
      const prefix = (cmp ? '第 ' + cmp.i + '/' + cmp.n + ' 輪 · ' + cmp.label + ' · ' : '')
        + (stoppingRef.current ? '停止中（等這一步算完） · ' : '');
      setToolMsg('🎬 ' + prefix + what);
      setToolMsgAt(Date.now());
      setGenStageText(prefix + what);
      setGenPct(d.stage === 2 || d.stage === 1 || d.stage === 4 ? d.percent : -1);
      // 把「進行中」紀錄的階段與步數寫進本機，程序被砍時至少知道停在哪裡
      if (activeVideoLogId && Date.now() - lastVideoLogWrite > 5000) {
        lastVideoLogWrite = Date.now();
        void updateVideoLog(activeVideoLogId, {
          status: 'running',
          stage: what,
          step: d.total > 0 ? d.step + ' / ' + d.total : '',
        }).catch(() => undefined);
      }
      // 換頁、重開 App 之後，進度事件不會補發；存一份讓回來時看得到上次跑到哪
      try {
        localStorage.setItem(
          'ai_company_video_progress_v1',
          JSON.stringify({ at: Date.now(), text: prefix + what, pct: d.percent }),
        );
      } catch {
        // 記不了不影響生成
      }
    }).then((handle) => {
      if (alive) h = handle;
      else handle.remove();
    });
    return () => {
      alive = false;
      h?.remove();
    };
  }, []);

  // 原生端通知生影片結束（成功／失敗／取消）：切頁回來重掛的畫面靠這個收掉「生成中」
  useEffect(() => {
    if (!isNative()) return;
    let alive = true;
    let h: { remove: () => void } | null = null;
    void LocalModel.addListener('videoDone', (d) => {
      if (!alive) return;
      const cmp = compareRef.current;
      if (cmp) {
        // 後端對照每輪都會有一次完成事件，只有最後一輪才收掉生成中狀態
        if (cmp.i >= cmp.n) {
          setToolBusy((prev) => (prev === 'video' || prev === 'anim' ? '' : prev));
          setStopping(false);
          stoppingRef.current = false;
          setToolMsg('');
          if (!d.ok && !d.cancelled) setToolErr(t('video_fail') + (d.message || ''));
        }
        return;
      }
      setToolBusy((prev) => (prev === 'video' || prev === 'anim' ? '' : prev));
      setStopping(false);
      stoppingRef.current = false;
      activeVideoGen = null;
      activeVideoLogId = null;
      setToolMsg('');
      if (!d.ok) {
        if (d.cancelled) setToolErr('已停止生成');
        else setToolErr(t('video_fail') + (d.message || ''));
      }
    }).then((handle) => {
      if (alive) h = handle;
      else handle.remove();
    });
    return () => {
      alive = false;
      h?.remove();
    };
  }, []);

  // 即時聽譯：整頁只掛一次監聽。之前跟著 liveActive 重掛，
  // 開關幾次就會殘留好幾個監聽，同一句被推好幾次。
  useEffect(() => {
    if (!isNative()) return;
    let alive = true;
    let a: { remove: () => void } | null = null;
    let b: { remove: () => void } | null = null;
    void LocalModel.addListener('liveText', (d) => {
      // 已經按停止之後遲到的句子不要再寫進對話
      if (alive && getChatState().liveActive) pushLiveLine(d.text, d.translation);
    }).then((h) => {
      if (alive) a = h;
      else h.remove();
    });
    void LocalModel.addListener('liveState', (d) => {
      if (!alive) return;
      if (d.state === 'idle') {
        // 自己按停止只是把狀態收回來，不要因此多一則「已停止」的對話
        setLiveActive(false);
        return;
      }
      if (d.state === 'error') {
        setLiveActive(false);
        if (d.message) pushNote(d.message, [], [], t('via_listen'));
      }
    }).then((h) => {
      if (alive) b = h;
      else h.remove();
    });
    return () => {
      alive = false;
      a?.remove();
      b?.remove();
    };
  }, []);

  // App 版本檢查：有新版本就顯示一條提示（設定裡可以關掉自動檢查）
  useEffect(() => {
    if (!isNative() || settings.autoUpdateCheck === false) return;
    let alive = true;
    void (async () => {
      try {
        const v = await LocalModel.appVersion();
        if (!v.versionCode) return;
        const r = await checkAppUpdate(Number(v.versionCode));
        if (alive && r.hasUpdate) setAppUpdate(r.latest);
      } catch {
        /* 檢查不到就算了 */
      }
    })();
    return () => {
      alive = false;
    };
  }, [settings.autoUpdateCheck]);

  async function installUpdate() {
    if (!appUpdate || apkBusy) return;
    if (!isNative()) {
      void Browser.open({ url: appUpdate.apkUrl });
      return;
    }
    setApkBusy(true);
    setApkPct(-1);
    setApkMsg('');
    setApkFail(false);
    try {
      const r = await downloadAndInstallApk(appUpdate.apkUrl, setApkPct);
      if (r.needPermission) {
        setApkMsg(t('update_need_permission'));
        return;
      }
      if (r.needUninstall) {
        setApkMsg(apkUninstallNotice(r));
        return;
      }
      if (!r.ok) {
        setApkMsg(t('update_failed', { m: r.error || '' }));
        setApkFail(true);
      }
    } catch (e) {
      setApkMsg(t('update_failed', { m: e instanceof Error ? e.message : String(e) }));
      setApkFail(true);
    } finally {
      setApkBusy(false);
    }
  }

  useEffect(() => {
    if (!state.busy) setLlmMsg('');
  }, [state.busy]);

  useEffect(() => {
    if (!isNative()) return;
    void LocalModel.llmStatus().then(setLocalStat).catch(() => undefined);
  }, [online, choice]);

  async function onPickFile(e: React.ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files ?? []);
    e.target.value = '';
    if (files.length === 0) return;
    try {
      const urls: string[] = [];
      for (const f of files.slice(0, 4)) urls.push(await readImageDataUrl(f));
      setPendingImages((prev) => [...prev, ...urls].slice(0, 4));
    } catch (err) {
      setToolErr(err instanceof Error ? err.message : t('save_failed'));
    }
  }

  function onBarTouchStart(e: React.TouchEvent) {
    touchY.current = e.touches[0]?.clientY ?? 0;
    swiped.current = false;
  }

  function onBarTouchEnd(e: React.TouchEvent) {
    const dy = (e.changedTouches[0]?.clientY ?? touchY.current) - touchY.current;
    if (dy < -24) {
      swiped.current = true;
      toolsDelayRef.current = 8000;
      setToolsOpen(true);
    } else if (dy > 24) {
      swiped.current = true;
      setToolsOpen(false);
    }
  }

  function onHandleClick() {
    if (swiped.current) {
      swiped.current = false;
      return;
    }
    if (!toolsOpen) toolsDelayRef.current = 8000;
    setToolsOpen((v) => !v);
  }

  /** 開始即時聽譯：直接開，不再叫使用者跑去別的分頁 */
  async function startListening(): Promise<void> {
    setToolErr('');
    if (!isNative()) {
      setToolErr(t('tool_web_only'));
      return;
    }
    try {
      const st = await LocalModel.liveStatus();
      if (!st.modelReady) {
        pushNote(t('live_need_model'), [], [], t('via_listen'));
        return;
      }
      const silenceMs = await getModelNumber('sensevoice', 'silence', 700);
      await LocalModel.liveStart({
        from: settings.liveFrom || 'auto',
        to: translateTarget(locale),
        engine: 'sensevoice',
        speak: liveSpeak,
        silenceMs,
      });
      setLiveActive(true);
      pushNote(t('listening_started'), [], [], t('via_listen'));
    } catch (e) {
      setToolErr(t('listening_start_fail') + (e instanceof Error ? e.message : String(e)));
    }
  }

  function stopListening(): void {
    setLiveActive(false);
    void LocalModel.liveStop().catch(() => undefined);
  }

  /** 把這場聽譯存成字幕檔（txt） */
  async function saveTranscript(): Promise<void> {
    setToolErr('');
    setToolMsg('');
    try {
      const s = await LocalModel.liveSession();
      if (!s.sessionId) {
        setToolErr(t('live_save_fail'));
        return;
      }
      const r = await LocalModel.recordsExport({ id: s.sessionId, format: 'txt' });
      if (r.ok) pushNote(t('live_saved', { p: r.path }), [], [], t('via_listen'));
      else setToolErr(t('live_save_fail'));
    } catch {
      setToolErr(t('live_save_fail'));
    }
  }

  /** 放大照片：選一張 → 4x-UltraSharp 放大 4 倍 → 結果貼回對話 */
  async function runUpscale(e: React.ChangeEvent<HTMLInputElement>): Promise<void> {
    const f = e.target.files?.[0];
    if (!f) return;
    if (!needProLocal()) {
      e.target.value = '';
      return;
    }
    setToolErr('');
    setToolMsg('');
    if (!isNative()) {
      setToolErr(t('tool_web_only'));
      e.target.value = '';
      return;
    }
    setToolBusy('upscale');
    setToolMsg(t('up_progress'));
    const signal = beginToolAbort();
    try {
      const models = await LocalModel.listModels();
      const m = models.models.find((x) => x.id === 'ultrasharp');
      if (!m || !m.downloaded) {
        setToolErr(t('up_need_model'));
        return;
      }
      const url = await readImageDataUrl(f);
      const b64 = url.includes(',') ? url.slice(url.indexOf(',') + 1) : url;
      const tile = await getModelNumber('ultrasharp', 'tile', 128);
      const r = await withEngineLock(() => LocalModel.upscale({ imageBase64: b64, tile }), {
        signal,
        onWait: () => setToolMsg('等候地端引擎空出來…'),
      });
      if (signal.aborted) throw makeAbortError();
      pushNote(
        t('up_done', { w: r.width, h: r.height }),
        ['data:image/png;base64,' + r.imageBase64],
        [],
        t('via_up'),
      );
    } catch (err) {
      if (!isAbortError(err)) setToolErr(t('up_fail') + (err instanceof Error ? err.message : String(err)));
    } finally {
      setToolBusy('');
      setToolMsg('');
      e.target.value = '';
    }
  }

  /** 掃描圖片裡的文字 */
  async function runOcr(e: React.ChangeEvent<HTMLInputElement>): Promise<void> {
    const f = e.target.files?.[0];
    if (!f) return;
    if (!needProLocal()) {
      e.target.value = '';
      return;
    }
    setOcrBusy(true);
    setToolErr('');
    setToolMsg(t('ocr_working'));
    const signal = beginToolAbort();
    try {
      const url = await readImageDataUrl(f);
      const b64 = url.includes(',') ? url.slice(url.indexOf(',') + 1) : url;
      const ocrPref = await getModelSetting('ppocr', 'engine', '自動');
      const maxSide = await getModelNumber('ppocr', 'maxSide', 960);
      const ocrEngine = ocrPref === 'PP-OCRv5' ? 'ppocr' : ocrPref === 'ML Kit' ? 'mlkit' : 'auto';
      const r = await withEngineLock(
        () => LocalModel.ocrImage({ imageBase64: b64, engine: ocrEngine, maxSide }),
        { signal, onWait: () => setToolMsg('等候地端引擎空出來…') },
      );
      if (signal.aborted) throw makeAbortError();
      const text = (r.text || '').trim();
      if (!text) {
        pushNote(t('ocr_empty'), [], [], t('via_ocr'));
      } else {
        const via = r.engine === 'ppocr' ? 'PP-OCRv5' : 'ML Kit';
        pushNote(text, [], [], via + ' · ' + t('ocr_done', { n: String(r.lines || 0) }));
        setInput((prev) => (prev ? prev + '\n' : '') + text);
      }
    } catch (err) {
      if (!isAbortError(err)) setToolErr(t('ocr_fail') + (err instanceof Error ? err.message : String(err)));
    } finally {
      setOcrBusy(false);
      setToolMsg('');
      e.target.value = '';
    }
  }

  /** 問手機裡的紀錄：先用向量找相關段落，再交給地端大腦回答 */
  async function askRecords(): Promise<void> {
    const q = input.trim();
    if (!q) {
      setToolErr(t('rag_need_q'));
      return;
    }
    if (!needProLocal()) return;
    setToolErr('');
    setToolMsg('');
    setInput('');
    pushUser(q);
    setToolBusy('rag');
    try {
      const topK = await getModelNumber('embed', 'topk', 5);
      const hits = await searchRecords(q, topK);
      if (hits.length === 0) {
        pushNote(t('rag_empty'), [], [], t('via_rag'));
        return;
      }
      setToolMsg(t('rag_hits', { n: String(hits.length) }));
      const ctx = hits.map((h, i) => `[${i + 1}] ${h.text}`).join('\n\n');
      let answer = '';
      try {
        const maxTok = await getModelNumber('gemma4e2b', 'maxtok', 1024);
        const r = await LocalModel.localChat({
          text: q,
          system: '以下是我手機裡的紀錄。只根據這些內容回答，找不到就說找不到，不要編造。\n\n' + ctx,
          maxNumTokens: maxTok,
        });
        answer = (r.text || '').trim();
      } catch {
        answer = '';
      }
      if (answer) pushNote(answer, [], [], t('via_rag'));
      else pushNote(t('rag_no_local') + '\n\n' + ctx, [], [], t('via_rag'));
    } catch (err) {
      setToolErr(err instanceof Error ? err.message : t('processing'));
    } finally {
      setToolBusy('');
      setToolMsg('');
      setStopping(false);
      stoppingRef.current = false;
    }
  }

  /** 依回覆實際使用的文字挑語音，不拿介面語言硬唸（英文回覆用中文語音會又慢又怪） */
  function speakLangOf(text: string): string {
    if (/[぀-ヿ]/.test(text)) return 'ja';
    if (/[가-힯]/.test(text)) return 'ko';
    if (/[一-鿿]/.test(text)) return 'zh';
    if (/[฀-๿]/.test(text)) return 'th';
    if (/[ăâđêôơưĂÂĐÊÔƠƯ]/.test(text)) return 'vi';
    return 'en';
  }

  /** 朗讀語速：在地端模型頁設定，每次唸都讀一次，改了馬上生效 */
  function speakRateOf(): number {
    let raw = '3';
    try {
      raw = localStorage.getItem('tts.rate') || '3';
    } catch {
      /* 讀不到就用 3 */
    }
    const v = Number(raw);
    return Number.isFinite(v) && v >= 1 && v <= 4 ? v : 3;
  }

  /** 停掉 ZipVoice 那條播放器（系統語音由 native 自己停） */
  function stopCloneAudio(): void {
    const a = cloneAudioRef.current;
    cloneAudioRef.current = null;
    if (a) {
      try {
        a.pause();
      } catch {
        /* 已經停了就算了 */
      }
    }
  }

  /** 用設好的聲音念（ZipVoice）；還沒設定聲音或模型沒下載就講清楚 */
  async function speakClone(text: string): Promise<void> {
    let ref: { pcm: string; refText: string } | null = null;
    try {
      const raw = localStorage.getItem('voiceclone.ref.v1');
      if (raw) ref = JSON.parse(raw) as { pcm: string; refText: string };
    } catch {
      ref = null;
    }
    if (!ref || !ref.pcm || !ref.refText) {
      setSpeakingText('');
      setSpeakPhase('idle');
      setToolErr(t('voice_clone_need'));
      return;
    }
    const token = 'clone-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
    speakingIdRef.current = token;
    setSpeakingText(text);
    setSpeakPhase('preparing');
    try {
      const steps = await getModelNumber('zipvoice', 'steps', 8);
      setToolMsg(t('clone_first_run'));
      const t0 = Date.now();
      const r = await LocalModel.voiceClone({
        text,
        refText: ref.refText,
        refPcm: ref.pcm,
        refRate: 16000,
        steps,
      });
      setActionNote(t('took_sec', { n: String(Math.round((Date.now() - t0) / 1000)) }) + ' · ' + t('voice_label'));
      // 合成途中按了停止或換了句子，就不要突然播出來
      if (speakingIdRef.current !== token) return;
      // 先寫成檔案：對話裡留一張可以重播、可以存下來的卡片，關掉 App 也還在
      try {
        const saved = await writeAudio(r.audioBase64, 'voice');
        pushNote(
          text,
          [],
          [],
          t('voice_label') + ' · ' + t('took_sec', { n: String(Math.round((Date.now() - t0) / 1000)) }),
          [],
          [saved.uri],
        );
      } catch {
        // 檔案寫不進去還是要讓他聽到
      }
      const audio = new Audio('data:audio/wav;base64,' + r.audioBase64);
      cloneAudioRef.current = audio;
      audio.onended = () => {
        if (cloneAudioRef.current === audio) {
          cloneAudioRef.current = null;
          speakingIdRef.current = '';
          setSpeakingText('');
          setSpeakPhase('idle');
        }
      };
      setToolMsg('');
      await audio.play();
      setSpeakPhase('playing');
    } catch (e) {
      if (speakingIdRef.current === token) {
        stopCloneAudio();
        speakingIdRef.current = '';
        setSpeakingText('');
        setSpeakPhase('idle');
        setToolMsg('');
        setToolErr(t('clone_fail') + (e instanceof Error ? e.message : String(e)));
      }
    }
  }

  /** 把這則回覆唸出來；正在唸或正在準備的這一則再按一次就是停止 */
  async function speak(text: string): Promise<void> {
    if (!isNative()) {
      setToolErr(t('tool_web_only'));
      return;
    }
    setToolErr('');
    if (speakingText === text) {
      speakingIdRef.current = '';
      setSpeakingText('');
      setSpeakPhase('idle');
      setToolMsg('');
      stopCloneAudio();
      await LocalModel.ttsStop().catch(() => undefined);
      return;
    }
    // 先把上一句停掉，避免兩句疊在一起唸。
    // 先放掉舊編號：上一句「唸完」事件晚到時，才不會把這一句的狀態清掉。
    speakingIdRef.current = '';
    stopCloneAudio();
    await LocalModel.ttsStop().catch(() => undefined);
    // 朗讀引擎在地端模型頁的「語音朗讀」卡選：系統語音或 ZipVoice
    const engine = await getModelSetting('tts', 'engine', 'system');
    if (engine === 'clone') {
      await speakClone(text);
      return;
    }
    // 自己產生這一句的編號，先記下來再送出去：
    // 聲音一開始播，native 回報的事件就一定對得上，畫面不會停在「準備中」。
    const id = 'manual-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
    try {
      setSpeakingText(text);
      setSpeakPhase('preparing');
      setToolMsg('');
      speakingIdRef.current = id;
      const r = await LocalModel.ttsSpeak({ text, lang: speakLangOf(text), rate: speakRateOf(), id });
      if (speakingIdRef.current !== id) return;
      if (r.id && r.id !== id) speakingIdRef.current = r.id;
      if (!r.lang) {
        speakingIdRef.current = '';
        setSpeakingText('');
        setSpeakPhase('idle');
        setToolErr(t('tts_missing_lang'));
        return;
      }
      // 保險：4 秒內沒收到「開始播放」也讓停止鍵出來，不會永遠停在準備中
      setTimeout(() => {
        if (speakingIdRef.current === (r.id || id)) {
          setSpeakPhase((ph) => (ph === 'preparing' ? 'playing' : ph));
        }
      }, 4000);
    } catch (e) {
      speakingIdRef.current = '';
      setSpeakingText('');
      setSpeakPhase('idle');
      setToolErr(e instanceof Error ? e.message : t('processing'));
    }
  }

  function needProLocal(): boolean {
    if (pro) return true;
    setToolErr(t('pro_local_locked'));
    return false;
  }

  async function runTool(tool: ToolName, body: string, images: string[]): Promise<void> {
    setToolErr('');
    setToolMsg('');
    if ((tool === 'upscale' || tool === 'translate') && !needProLocal()) return;
    if (tool === 'listen') {
      await startListening();
      return;
    }
    if (!isNative() && (tool === 'translate' || tool === 'upscale')) {
      setToolErr(t('tool_web_only'));
      return;
    }
    if (tool === 'genimage') {
      setInput(body);
      await runGenerate(body);
      return;
    }
    if (tool === 'upscale' && images.length === 0) {
      setToolErr(t('need_image_up'));
      return;
    }
    const b64 =
      images.length > 0 ? (images[0].includes(',') ? images[0].slice(images[0].indexOf(',') + 1) : images[0]) : '';
    setToolBusy(tool);
    const signal = beginToolAbort();
    try {
      if (tool === 'upscale') {
        setToolMsg(t('up_progress'));
        const tile = await getModelNumber('ultrasharp', 'tile', 128);
        const r = await withEngineLock(() => LocalModel.upscale({ imageBase64: b64, tile }), {
          signal,
          onWait: () => setToolMsg('等候地端引擎空出來…'),
        });
        if (signal.aborted) throw makeAbortError();
        pushNote(
          t('up_done', { w: r.width, h: r.height }),
          ['data:image/png;base64,' + r.imageBase64],
          [],
          t(TOOL_VIA[tool]),
        );
        setToolMsg('');
      } else if (tool === 'translate') {
        if (!body.trim()) {
          setToolErr(t('translate_need'));
          return;
        }
        const r = await withEngineLock(
          () => LocalModel.translateText({ text: body, from: 'auto', to: translateTarget(locale) }),
          { signal, onWait: () => setToolMsg('等候地端引擎空出來…') },
        );
        if (signal.aborted) throw makeAbortError();
        pushNote(r.text, [], [], t(TOOL_VIA[tool]));
      }
    } catch (e) {
      if (!isAbortError(e)) setToolErr(e instanceof Error ? e.message : t('processing'));
    } finally {
      setToolBusy('');
    }
  }

  async function send(): Promise<void> {
    // 動畫模式：選好圖之後，打一句描述按送出就開始做圖片動畫
    if (VIDEO_GEN_ENABLED && animMode && pendingImages.length > 0) {
      const animText = input.trim();
      if (!animText) {
        setToolErr('打一句畫面描述（例如：頭髮在飄、下著小雨），再按送出');
        return;
      }
      const animImage = pendingImages[0];
      setInput('');
      setPendingImages([]);
      setAnimMode(false);
      await runAnimVideo(animText, animImage);
      return;
    }
    const text = input.trim();
    if (!text && pendingImages.length === 0) return;
    if (!text) {
      setToolErr(t('type_first'));
      return;
    }
    setToolErr('');
    setToolMsg('');
    forceScroll();
    const images = pendingImages;
    const r = route(text, images.length > 0);
    const manual = text.startsWith('/');
    setInput('');
    setPendingImages([]);
    if (r.tool && (manual || settings.autoRoute)) {
      pushUser(text, images);
      await runTool(r.tool, r.text, images);
      return;
    }

    // /離線 或下拉選單指定誰；其他照設定自動挑
    const localChoice = choice === 'local';
    let manualBrain = choice === '' ? 'auto' : localChoice ? choice : 'key:' + choice;
    if (r.prefer === 'local') manualBrain = 'local';
    if (r.prefer === 'cloud' && !online) {
      pushNote(t('web_offline_cloud'), [], [], t('auto_pick_model'));
      return;
    }
    if (!online && choice !== '' && !localChoice) {
      const k = keys.find((x) => x.id === choice);
      pushNote((k?.label ?? '') + ' · ' + t('web_offline_cloud'), [], [], t('auto_pick_model'));
      return;
    }
    const pick = pickBrain({
      keys,
      settings,
      online,
      needsImage: images.length > 0,
      manual: manualBrain,
    });
    if (!pick.brain) {
      pushNote(pick.reason, [], [], t('auto_pick_model'));
      return;
    }
    if (pick.brain.kind === 'local' && !pro) {
      pushNote(t('pro_local_locked'), [], [], t('local_gemma'));
      return;
    }
    if (pick.brain.kind === 'local' && isNative()) {
      // 地端大腦只有 E2B 一顆，先確認它下載好了沒有
      const st = localStat.ready ? localStat : await LocalModel.llmStatus().catch(() => localStat);
      if (!st.ready) {
        pushNote(t('local_not_ready'), [], [], t('local_gemma'));
        return;
      }
      // 地端大腦 2.4～3.4 GB：先放掉其他地端引擎，手機記憶體留給它
      try {
        await LocalModel.freeOtherModels({ keep: 'llm' });
      } catch {
        /* 釋放失敗不擋對話 */
      }
    }
    await sendMessage(pick.brain, settings, {
      text: r.text,
      images,
      useWeb,
      allowTools: settings.autoRoute,
      keys,
      // 0.15.1：本機生圖先收起，生圖一律走雲端金鑰
      localImageReady: false,
      // 生影片改成地端（Wan 2.1 1.3B），要跑幾分鐘以上，不讓對話中的模型自己叫
      videoReady: false,
    });
  }

  /** 生圖（雲端）：用你設定的 Agnes／Gemini 金鑰，比例照地端模型頁的設定 */
  async function runGenerateCloud(raw: string) {
    const p = raw.trim();
    if (!p) {
      setToolErr(t('gen_need_text'));
      return;
    }
    const useKey = imageKey;
    if (!useKey || !useKey.apiKey) {
      setToolErr(t('need_image_key'));
      return;
    }
    const ratio = settings.imageRatio || '1:1';
    setToolErr('');
    setToolBusy('gen-cloud');
    setToolMsg(t('gen_with', { n: useKey.label }));
    try {
      const t0 = Date.now();
      const r = await generateImage(p, {
        provider: providerOf(useKey),
        key: useKey.apiKey,
        ratio,
        entry: useKey,
      });
      setActionNote(t('took_sec', { n: String(Math.round((Date.now() - t0) / 1000)) }) + ' · ' + t('gen_label'));
      pushNote(t('via_genimage') + '：' + p, [r.url]);
      setInput('');
      setToolMsg('');
    } catch (e) {
      setToolErr(e instanceof Error ? e.message : t('processing'));
    } finally {
      setToolBusy('');
    }
  }

  /** 生圖（地端）：手機上的 iris-3b，離線、不扣點、固定正方形、比較慢 */
  async function runGenerateLocal(raw: string) {
    const p = raw.trim();
    if (!p) {
      setToolErr(t('gen_need_text'));
      return;
    }
    if (!needProLocal()) return;
    if (!isNative()) {
      setToolErr(t('tool_web_only'));
      return;
    }
    let ready = false;
    try {
      ready = (await LocalModel.irisStatus()).ready;
    } catch {
      ready = false;
    }
    if (!ready) {
      setToolErr(t('gen_local_missing'));
      return;
    }
    setToolErr('');
    setToolBusy('gen-local');
    setToolMsg('🖌 ' + t('iris_local_start'));
    const signal = beginToolAbort();
    try {
      // 釋放其他引擎＋生圖＋釋放 iris 整段入鎖（強化階段 4），
      // 避免等鎖期間把別人正在用的引擎放掉，或生圖中被別的工具搶記憶體。
      await withEngineLock(
        async () => {
      if ((await getModelSetting('iris', 'free', '開')) === '開') {
        try {
          await LocalModel.freeOtherModels({ keep: 'iris' });
        } catch {
          /* 釋放失敗照樣試 */
        }
      }
      // 種子選「固定上一次」就沿用上次成功的種子，同一句提示詞能重現同一張
      const fixedSeed = (await getModelSetting('iris', 'seed', '隨機')) === '固定上一次';
      const lastSeed = Number(localStorage.getItem('iris.lastSeed') || '0');
      const req = fixedSeed && lastSeed > 0 ? { prompt: p, seed: lastSeed } : { prompt: p };
      const r = await LocalModel.irisGenerate(req);
      if (signal.aborted) throw makeAbortError();
      try {
        localStorage.setItem('iris.lastSeed', String(r.seed));
      } catch {
        // 記不了不影響生圖
      }
      pushNote(
        t('kit_local_image_done', { p, s: Math.round(r.ms / 1000), seed: r.seed }),
        ['data:image/png;base64,' + r.imageBase64],
      );
      setActionNote(t('took_sec', { n: String(Math.round(r.ms / 1000)) }) + ' · ' + t('gen_label'));
      setInput('');
      setToolMsg('');
      if ((await getModelSetting('iris', 'release', '關')) === '開') {
        try {
          await LocalModel.freeOtherModels({ keep: '' });
        } catch {
          /* 放不掉就算了 */
        }
      }
        },
        { signal, onWait: () => setToolMsg('等候地端引擎空出來…') },
      );
      if (signal.aborted) throw makeAbortError();
    } catch (e) {
      if (!isAbortError(e)) setToolErr(t('kit_local_image_fail') + (e instanceof Error ? e.message : String(e)));
    } finally {
      setToolBusy('');
    }
  }

  /** 文字指令「生圖」：有金鑰走雲端，沒有才走地端 */
  async function runGenerate(raw: string) {
    if (imageKey && imageKey.apiKey) return runGenerateCloud(raw);
    return runGenerateLocal(raw);
  }

  /**
   * 生影片（地端）：Wan 2.1 T2V 1.3B，片長與解析度照模型設定。
   * 一支要幾分鐘到幾十分鐘，進度由 videoProgress 事件推到工具列那一行。
   */
  async function runGenerateVideo(raw: string, quick = false) {
    // 快速測試不必先打字：帶一句預設的畫面，按了就有一組固定的對照條件
    const p = raw.trim() || (quick ? '一隻小狗在草地上跑' : '');
    if (!p) {
      setToolErr(t('gen_need_text'));
      return;
    }
    if (!needProLocal()) return;
    if (!isNative()) {
      setToolErr(t('tool_native_only'));
      return;
    }
    try {
      const models = await LocalModel.listModels();
      const m = models.models.find((x) => x.id === 'wan13b');
      if (!m || !m.downloaded) {
        setToolErr(t('video_need_model'));
        return;
      }
    } catch {
      setToolErr(t('video_need_model'));
      return;
    }
    // 生影片很吃記憶體：可用記憶體偏低時先提醒，避免跑到一半被系統收掉
    try {
      const d = await nativeDiagnose();
      if (d && d.availMemMb > 0 && d.availMemMb < 2200 && !quick) {
        pushNote(
          '目前可用記憶體約 ' + d.availMemMb + ' MB，生影片建議先關掉其他 App；長時間生成時也請到「地端模型 → 生成與錯誤紀錄」確認已允許背景執行。',
          [],
          [],
          '地端 · 生影片',
        );
      }
    } catch {
      /* 診斷拿不到不擋生成 */
    }
    const run = await wanRunConfig('wan13b');
    const backendChoice = run.backend;
    const threads = run.threads;
    const attn = run.attn;
    const env = run.env;
    const steps = quick ? 4 : await getModelNumber('wan13b', 'steps', 15);
    const height = quick ? 192 : await getModelNumber('wan13b', 'height', 360);
    // 832×480 是這支模型的原生尺寸；小尺寸維持大致相同的寬高比
    const width = quick
      ? 320
      : height >= 480
        ? 832
        : height === 384
          ? 640
          : height === 288
            ? 480
            : height >= 360
              ? 624
              : 320;
    // Wan 的 VAE 在時間軸壓 4 倍，幀數要是 4 的倍數加 1（33、65、97），
    // 換算跟圖片動畫同一套：秒數 × 16fps。
    const seconds = quick ? 0 : await getModelNumber('wan13b', 'seconds', 2);
    const frames = quick ? 17 : Math.min(121, 1 + 4 * Math.max(2, Math.round((seconds * 16) / 4)));
    setToolErr('');
    setToolBusy('video');
    videoGen('video');
    setToolMsg(
      quick
        ? '⚡ 快速測試：320×192、17 幀、4 步 · ' + backendLabel(backendChoice)
        : t('video_local_start') + ' · ' + backendLabel(backendChoice),
    );
    setToolMsgAt(Date.now());
    const runId = 'v_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6);
    activeVideoLogId = runId;
    lastVideoLogWrite = Date.now();
    await addVideoLog({
      id: runId,
      at: Date.now(),
      updatedAt: Date.now(),
      kind: quick ? '快速測試' : '生影片',
      backend: backendActualLabel(backendOf(backendChoice), backendChoice),
      size: width + '×' + height,
      frames,
      steps,
      ok: false,
      status: 'running',
      stage: '準備中',
      seconds: 0,
      message: '進行中…',
    });
    try {
      const r = await LocalModel.generateVideo({
        prompt: p,
        width,
        height,
        frames,
        fps: 16,
        steps,
        cfg: 6,
        backend: backendOf(backendChoice),
        threads,
        attn,
        env,
      });
      const src = Capacitor.convertFileSrc(r.path);
      await updateVideoLog(runId, {
        ok: true,
        status: 'done',
        backend: backendActualLabel(r.backend, backendChoice),
        stage: '',
        step: '',
        seconds: r.seconds,
        message: (r.message || '') + phaseText(r.phaseMs),
      });
      if (quick) {
        pushNote(
          '⚡ 快速測試完成（' + backendActualLabel(r.backend, backendChoice) + '）\n'
            + '320×192、17 幀、4 步，花了 ' + Math.round(r.seconds) + ' 秒。\n'
            + (r.message || '') + phaseText(r.phaseMs),
          [],
          [],
          'NPU 診斷',
          [src],
        );
      } else {
        pushNote(t('video_done', { p }), [], [], t('via_video') + ' · ' + t('video_local'), [src]);
      }
      setInput('');
      setToolMsg('');
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      let tail = '';
      try {
        const lg = await LocalModel.videoEngineLog({ maxBytes: 16384 });
        tail = (lg.text || '').split('\n').slice(-6).join('\n');
      } catch {
        tail = '';
      }
      const cancelled = /已取消/.test(msg);
      await updateVideoLog(runId, {
        ok: false,
        status: cancelled ? 'stopped' : 'failed',
        backend: backendLabel(backendChoice),
        stage: '',
        step: '',
        seconds: 0,
        message: cancelled ? '已停止生成' : msg,
        detail: tail,
      });
      if (cancelled) setToolErr('已停止生成');
      else setToolErr(t('video_fail') + msg);
    } finally {
      activeVideoLogId = null;
      activeVideoGen = null;
      setToolBusy('');
      setToolMsg('');
      setStopping(false);
      stoppingRef.current = false;
    }
  }

  /**
   * 後端對照：同一組小參數（320×192、17 幀、4 步）先用 CPU 跑一次，再用目前選的後端跑一次。
   * CPU 過了就代表模型與流程沒問題；接著掛掉的後端就是問題所在。
   * 後端在原生層閃退時 App 會直接被系統關掉，所以上面那輪的結果會先寫進對話，
   * 重開後「上次崩潰紀錄」會把引擎停在哪一段一起貼回來。
   */
  async function runBackendCompare() {
    if (!needProLocal()) return;
    if (!isNative()) {
      setToolErr(t('tool_native_only'));
      return;
    }
    try {
      const models = await LocalModel.listModels();
      const m = models.models.find((x) => x.id === 'wan13b');
      if (!m || !m.downloaded) {
        setToolErr(t('video_need_model'));
        return;
      }
    } catch {
      setToolErr(t('video_need_model'));
      return;
    }
    const prompt = input.trim() || '一隻小狗在草地上跑';
    const run = await wanRunConfig('wan13b');
    const backendChoice = run.backend;
    const threads = run.threads;
    const attn = run.attn;
    const env = run.env;
    // 預設只跑「選的後端」；要 CPU 基準時在地端模型頁把開關打開
    const compareCpu = (await getModelSetting('wan13b', 'compareCpu', '關')) === '開';
    const chosen = { label: backendLabel(backendChoice), backend: backendOf(backendChoice), env };
    const runs = compareCpu ? [{ label: 'CPU', backend: 'cpu', env: '' }, chosen] : [chosen];
    const n = runs.length;
    setToolErr('');
    setToolBusy('video');
    videoGen('video');
    setStopping(false);
    stoppingRef.current = false;
    pushNote(
      '開始後端對照：' + runs.map((r, i) => '第 ' + (i + 1) + '/' + n + ' 輪 · ' + r.label).join('、')
        + '\n每輪 320×192、17 幀、4 步；' + (compareCpu ? '兩輪都跑完才結束。' : '跑完這一輪就結束。')
        + '要中止按右上角的停止。',
      [],
      [],
      'NPU 診斷',
    );
    for (let i = 0; i < runs.length; i++) {
      const run = runs[i];
      compareRef.current = { i: i + 1, n, label: run.label };
      if (activeVideoGen) activeVideoGen.cmp = compareRef.current;
      // 每輪開始先留一則：換頁或重掛時，對話裡還看得到跑到哪一輪
      pushNote('▶ 第 ' + (i + 1) + '/' + n + ' 輪 · ' + run.label + '：開始（320×192、17 幀、4 步）', [], [], 'NPU 診斷');
      setToolMsg('第 ' + (i + 1) + '/' + n + ' 輪 · ' + run.label + '：讀取模型…');
      setToolMsgAt(Date.now());
      const cmpLogId = 'v_' + Date.now().toString(36) + '_' + Math.floor(Math.random() * 1e4).toString(36);
      await addVideoLog({
        id: cmpLogId,
        at: Date.now(),
        updatedAt: Date.now(),
        kind: '後端對照 · ' + run.label,
        backend: run.label,
        size: '320×192',
        frames: 17,
        steps: 4,
        ok: false,
        status: 'running',
        stage: '準備中',
        seconds: 0,
        message: '進行中…',
      });
      try {
        const r = await LocalModel.generateVideo({
          prompt,
          width: 320,
          height: 192,
          frames: 17,
          fps: 16,
          steps: 4,
          cfg: 6,
          backend: run.backend,
          threads,
          attn,
          env: run.env,
          // 對照要的是「這個後端本身」的結果，不能自動退回 CPU
          fallback: false,
        });
        pushNote(
          '✅ 第 ' + (i + 1) + '/' + n + ' 輪 · ' + run.label + '：完成，花了 ' + Math.round(r.seconds) + ' 秒。'
            + (r.message ? '\n' + r.message : ''),
          [],
          [],
          'NPU 診斷',
        );
        await updateVideoLog(cmpLogId, {
          updatedAt: Date.now(),
          ok: true,
          status: 'done',
          stage: '',
          seconds: r.seconds,
          message: (r.message || '') + phaseText(r.phaseMs),
        });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        pushNote('❌ 第 ' + (i + 1) + '/' + n + ' 輪 · ' + run.label + '：失敗 — ' + msg, [], [], 'NPU 診斷');
        await updateVideoLog(cmpLogId, {
          updatedAt: Date.now(),
          ok: false,
          status: 'failed',
          stage: '',
          message: msg,
        });
      }
    }
    compareRef.current = null;
    activeVideoGen = null;
    setToolErr('後端對照跑完了，結果在對話裡');
    setToolBusy('');
    setStopping(false);
    stoppingRef.current = false;
    setToolMsg('');
  }

  /** 圖片動畫：按「動畫」選一張圖（封面、照片），圖進附件預覽，打字按送出開始。 */
  async function onPickAnim(e: React.ChangeEvent<HTMLInputElement>) {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (!f) return;
    try {
      const url = await readImageDataUrl(f);
      // 就跟 📎 附圖一樣放在同一排，不多開視窗
      setPendingImages((prev) => [...prev, url]);
      setAnimMode(true);
      setToolErr('');
    } catch {
      setToolErr('這張圖片讀不進來，換一張試試');
    }
  }

  /**
   * 圖片動畫：Wan 2.1 VACE 1.3B，拿選好的圖當第一幀。
   * 你打的字就是畫面描述；動靜、尺寸、秒數、步數照地端模型頁那張卡的設定。
   */
  async function runAnimVideo(prompt: string, src: string) {
    if (!needProLocal()) return;
    if (!isNative()) {
      setToolErr('圖片動畫只在手機 App 裡跑，網頁版沒有地端引擎');
      return;
    }
    try {
      const models = await LocalModel.listModels();
      const m = models.models.find((x) => x.id === 'wanvace');
      if (!m || !m.downloaded) {
        pushNote(
          '還沒有下載「圖片動畫」模型。請到「地端模型 → 影片生成 → 圖片動畫 · VACE 1.3B」按「下載」\n'
            + '（這次約 1.5 GB，文字編碼器與 VAE 會沿用已下載的），下載完再回來選圖、打字送出。',
          [],
          [],
          '地端 · 圖片動畫',
        );
        setToolErr('還沒下載模型，下載位置已寫在對話裡');
        return;
      }
    } catch {
      setToolErr('查不到模型清單，稍後再試');
      return;
    }
    const motionRaw = await getModelSetting('wanvace', 'motion', '微動');
    const motion = motionRaw === '明顯動作' ? 'strong' : motionRaw === '微動＋推近' ? 'push' : 'subtle';
    const sizeRaw = (await getModelSetting('wanvace', 'size', '480×480')).replace('×', 'x');
    const seconds = await getModelNumber('wanvace', 'seconds', 2);
    const steps = await getModelNumber('wanvace', 'steps', 12);
    const run = await wanRunConfig('wanvace');
    const backendChoice = run.backend;
    const threads = run.threads;
    const attn = run.attn;
    const env = run.env;
    const [w, h] = sizeRaw.split('x').map((n) => Number(n));
    const b64 = src.includes(',') ? src.slice(src.indexOf(',') + 1) : src;
    setToolErr('');
    setToolBusy('anim');
    videoGen('anim');
    setToolMsg('圖片動畫：' + w + '×' + h + '、' + seconds + ' 秒 · ' + backendLabel(backendChoice) + '，讀取模型…');
    setToolMsgAt(Date.now());
    pushUser(prompt, [src]);
    const animFrames = Math.min(121, 1 + 4 * Math.max(2, Math.round((seconds * 16) / 4)));
    const animLogId = 'v_' + Date.now().toString(36) + '_' + Math.floor(Math.random() * 1e4).toString(36);
    await addVideoLog({
      id: animLogId,
      at: Date.now(),
      updatedAt: Date.now(),
      kind: '圖片動畫',
      backend: backendLabel(backendChoice),
      size: w + '×' + h,
      frames: animFrames,
      steps,
      ok: false,
      status: 'running',
      stage: '準備中',
      seconds: 0,
      message: '進行中…',
    });
    try {
      const r = await LocalModel.generateImageVideo({
        imageBase64: b64,
        prompt,
        width: w,
        height: h,
        seconds,
        steps,
        motion,
        // 後端與 NPU 設定跟生影片一樣，在地端模型頁那一張卡裡選。
        backend: backendOf(backendChoice),
        threads,
        attn,
        env,
      });
      const out = Capacitor.convertFileSrc(r.path);
      await updateVideoLog(animLogId, {
        updatedAt: Date.now(),
        backend: backendActualLabel(r.backend, backendChoice),
        ok: true,
        status: 'done',
        stage: '',
        seconds: r.seconds,
        message: (r.message || '') + phaseText(r.phaseMs),
      });
      pushNote('圖片動畫完成（' + (r.seconds > 0 ? r.seconds + ' 秒' : seconds + ' 秒') + '）', [], [], '地端 · 圖片動畫', [out]);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      let tail = '';
      try {
        const eLog = await LocalModel.videoEngineLog({ maxBytes: 16384 });
        tail = (eLog?.text || '').split('\n').filter(Boolean).slice(-6).join('\n');
      } catch { /* 取不到引擎日誌不影響錯誤回報 */ }
      const cancelled = /已取消/.test(msg);
      await updateVideoLog(animLogId, {
        updatedAt: Date.now(),
        backend: backendLabel(backendChoice),
        ok: false,
        status: cancelled ? 'stopped' : 'failed',
        stage: '',
        message: cancelled ? '已停止生成' : msg,
        detail: tail || undefined,
      });
      if (cancelled) setToolErr('已停止生成');
      else setToolErr('圖片動畫失敗：' + msg);
    } finally {
      activeVideoGen = null;
      setToolBusy('');
      setToolMsg('');
      setStopping(false);
      stoppingRef.current = false;
    }
  }

  /**
   * 圖片動畫的快速測試：已經選好圖、按 ⚡ 時走這條。
   * 320×192、17 幀（4 的倍數加 1）、4 步，幾十秒就知道 NPU 跑不跑得動 VACE。
   */
  async function runAnimQuick(src: string) {
    if (!needProLocal()) return;
    try {
      const models = await LocalModel.listModels();
      const m = models.models.find((x) => x.id === 'wanvace');
      if (!m || !m.downloaded) {
        setToolErr('還沒有下載「圖片動畫」模型，請到地端模型頁下載');
        return;
      }
    } catch {
      setToolErr('查不到模型清單，稍後再試');
      return;
    }
    const p = input.trim() || '畫面輕輕動起來';
    const run = await wanRunConfig('wanvace');
    const backendChoice = run.backend;
    const threads = run.threads;
    const attn = run.attn;
    const env = run.env;
    const b64 = src.includes(',') ? src.slice(src.indexOf(',') + 1) : src;
    setToolErr('');
    setToolBusy('anim');
    videoGen('anim');
    setToolMsg('⚡ 圖片動畫快速測試：320×192、17 幀、4 步 · ' + backendLabel(backendChoice));
    setToolMsgAt(Date.now());
    pushUser(p, [src]);
    const quickLogId = 'v_' + Date.now().toString(36) + '_' + Math.floor(Math.random() * 1e4).toString(36);
    await addVideoLog({
      id: quickLogId,
      at: Date.now(),
      updatedAt: Date.now(),
      kind: '圖片動畫快速測試',
      backend: backendLabel(backendChoice),
      size: '320×192',
      frames: 17,
      steps: 4,
      ok: false,
      status: 'running',
      stage: '準備中',
      seconds: 0,
      message: '進行中…',
    });
    try {
      const r = await LocalModel.generateImageVideo({
        imageBase64: b64,
        prompt: p,
        width: 320,
        height: 192,
        fps: 16,
        // 1 秒 × 16fps → 17 幀，符合 VAE 時間軸 4 倍壓縮的 4n+1
        seconds: 1,
        steps: 4,
        motion: 'subtle',
        loop: false,
        backend: backendOf(backendChoice),
        threads,
        attn,
        env,
      });
      const out = Capacitor.convertFileSrc(r.path);
      await updateVideoLog(quickLogId, {
        updatedAt: Date.now(),
        backend: backendActualLabel(r.backend, backendChoice),
        ok: true,
        status: 'done',
        stage: '',
        seconds: r.seconds,
        message: (r.message || '') + phaseText(r.phaseMs),
      });
      pushNote(
        '⚡ 圖片動畫快速測試完成（' + backendLabel(backendChoice) + '）：花了 ' + Math.round(r.seconds) + ' 秒。',
        [],
        [],
        'NPU 診斷',
        [out],
      );
      setPendingImages([]);
      setAnimMode(false);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      let tail = '';
      try {
        const eLog = await LocalModel.videoEngineLog({ maxBytes: 16384 });
        tail = (eLog?.text || '').split('\n').filter(Boolean).slice(-6).join('\n');
      } catch { /* 取不到引擎日誌不影響錯誤回報 */ }
      const cancelled = /已取消/.test(msg);
      await updateVideoLog(quickLogId, {
        updatedAt: Date.now(),
        backend: backendLabel(backendChoice),
        ok: false,
        status: cancelled ? 'stopped' : 'failed',
        stage: '',
        message: cancelled ? '已停止生成' : msg,
        detail: tail || undefined,
      });
      if (cancelled) setToolErr('已停止生成');
      else setToolErr('圖片動畫快速測試失敗：' + msg);
    } finally {
      activeVideoGen = null;
      setToolBusy('');
      setToolMsg('');
      setStopping(false);
      stoppingRef.current = false;
    }
  }

  /** 影片的「儲存／分享」：交給系統的分享面板，可以存到相簿或傳出去 */
  async function onShareVideo(url: string) {
    setToolErr('');
    try {
      await Share.share({ title: 'AI 影片', text: '', url, dialogTitle: t('download_video') });
    } catch {
      try {
        await Browser.open({ url });
      } catch {
        setToolErr(t('save_failed'));
      }
    }
  }

  /** 語音的「儲存／下載」：交給系統的分享面板，可以存成檔案或傳出去 */
  async function onShareAudio(uri: string) {
    setToolErr('');
    try {
      await shareAudio(uri, t('voice_label'));
    } catch {
      setToolErr(t('save_failed'));
    }
  }

  async function runImageSearch(raw: string) {
    const q = raw.trim();
    if (!q) {
      setToolErr(t('search_need_text'));
      return;
    }
    setToolErr('');
    setToolBusy('search');
    setHits([]);
    try {
      const r = await imageSearch(q, settings);
      setHits(r.slice(0, 9));
      setInput('');
      if (r.length === 0) setToolErr(t('no_image_found'));
    } catch (e) {
      setToolErr(e instanceof Error ? e.message : t('processing'));
    } finally {
      setToolBusy('');
    }
  }

  async function onCopy(text: string) {
    try {
      await copyText(text);
      setToolMsg(t('copied'));
      setTimeout(() => setToolMsg(''), 1500);
    } catch {
      setToolErr(t('copy_failed'));
    }
  }

  async function onDownload(url: string) {
    setToolErr('');
    try {
      const r = await saveImage(url);
      setToolMsg(r.where);
    } catch (e) {
      setToolErr(e instanceof Error ? e.message : t('save_failed'));
    }
  }

  return (
    <div className="chat-wrap">
      <div className="chat-top">
        {headOpen ? (
          <div className="chat-head grow">
            <select value={choice} onChange={(e) => setChoice(e.target.value)}>
              <option value="">{t('auto_pick')}</option>
              <option value="local">
                {t('local_gemma')}
                {localStat.ready ? '' : t('not_downloaded')}
              </option>
              {keys.filter((k) => !isCodingOnlyKey(k)).map((k) => (
                <option key={k.id} value={k.id}>
                  {k.label} · {k.model || t('no_model')}
                </option>
              ))}
            </select>
            <button className="ghost small" onClick={() => setHeadOpen(false)}>
              {t('collapse')}
            </button>
          </div>
        ) : (
          <button className="bar-collapsed grow" onClick={() => setHeadOpen(true)}>
            {choice === ''
              ? t('auto')
              : choice === 'local'
                ? t('local_gemma')
                : keys.find((k) => k.id === choice)?.label ?? ''}{' '}
            ⌄
          </button>
        )}
        {generating ? (
          <div className="row" style={{ alignItems: 'center', gap: 6 }}>
            <span className="tps">
              {genStageText ? genStageText + (genPct >= 0 ? ' ' + genPct + '%' : '') + ' · ' : ''}
              {t('elapsed_mmss', { t: fmtElapsed(genStartAt ? Date.now() - genStartAt : 0) })}
              {stopping ? ' · ' + t('stopping') : ''}
              {genStuck ? t('gen_stuck') : ''}
            </span>
            <button
              className="ghost small"
              disabled={stopping}
              onClick={() => {
                // 引擎要跑到下一步的開始才看得到取消；先讓畫面知道「收到了」
                stoppingRef.current = true;
                setStopping(true);
                void LocalModel.cancelVideo();
              }}
            >
              {stopping ? t('stopping') : t('stop')}
            </button>
          </div>
        ) : toolStartAt > 0 ? (
          <span className="tps">
            {busyText}
            {t('elapsed_mmss', { t: fmtElapsed(Date.now() - toolStartAt) })}
          </span>
        ) : (
          <span className="tps">{state.tps > 0 ? state.tps + ' tok/s' : actionNote}</span>
        )}
      </div>

      <div className="thread">
        {state.messages.length === 0 ? <div className="empty">{t('chat_empty')}</div> : null}

        {state.messages.map((m) => {
          const shown = m.tr?.[locale] || m.text;
          return (
          <div key={m.id} className={'msg ' + (m.role === 'user' ? 'user' : 'ai')}>
            {m.images.length > 0 ? (
              <div className="msg-images">
                {m.images.map((src, i) => (
                  <div className="msg-image" key={i}>
                    <img src={displaySrc(src)} alt="image" />
                    <button className="imgbtn" onClick={() => void onDownload(src)}>
                      {t('download_img')}
                    </button>
                  </div>
                ))}
              </div>
            ) : null}

            {(m.videos ?? []).length > 0 ? (
              <div className="msg-images">
                {(m.videos ?? []).map((src, i) => (
                  <div className="msg-image" key={i} style={{ maxWidth: '100%', width: '100%' }}>
                    <video
                      src={displaySrc(src)}
                      controls
                      playsInline
                      preload="metadata"
                      style={{ width: '100%', borderRadius: 8, background: '#000' }}
                    />
                    <button className="imgbtn" onClick={() => void onShareVideo(src)}>
                      {t('download_video')}
                    </button>
                  </div>
                ))}
              </div>
            ) : null}

            {(m.audios ?? []).length > 0 ? (
              <div className="msg-images">
                {(m.audios ?? []).map((src, i) => (
                  <div className="msg-image" key={i} style={{ maxWidth: '100%', width: '100%' }}>
                    <audio
                      controls
                      preload="metadata"
                      src={displaySrc(src)}
                      style={{ width: '100%' }}
                    />
                    <button className="imgbtn" onClick={() => void onShareAudio(src)}>
                      {t('download_audio')}
                    </button>
                  </div>
                ))}
              </div>
            ) : null}

            {m.via ? <div className="via">{m.via}</div> : null}
            {shown ? (
              m.role === 'assistant' ? (
                <div className="msg-text md">
                  <Markdown text={shown} />
                </div>
              ) : (
                <div className="msg-text">{shown}</div>
              )
            ) : null}

            {m.sources.length > 0 ? (
              <details className="sources">
                <summary>{t('network_sources', { n: m.sources.length })}</summary>
                {m.sources.map((s, i) => (
                  <button
                    key={i}
                    className="source"
                    onClick={() => void Browser.open({ url: s.url }).catch(() => undefined)}
                  >
                    {i + 1}. {s.title || s.url}
                    <span className="src-host">{s.source || ''}</span>
                  </button>
                ))}
              </details>
            ) : null}

            {m.role === 'assistant' ? (
              <div className="msg-actions">
                <button onClick={() => void onCopy(shown)}>{t('copy_msg')}</button>
                {isNative() && shown ? (
                  <button onClick={() => void speak(shown)}>
                    {speakingText === shown
                      ? speakPhase === 'playing'
                        ? `⏹ ${t('stop_speak')}`
                        : `⏳ ${t('tts_preparing')}`
                      : t('speak_msg')}
                  </button>
                ) : null}
                <button onClick={() => deleteMessage(m.id)}>{t('delete_msg')}</button>
              </div>
            ) : null}
          </div>
          );
        })}

        {llmMsg ? <div className="muted center">{llmMsg}</div> : null}
        {state.streaming ? (
          <div className="msg ai">
            <div className="via">{state.streamingVia}</div>
            <div className="msg-text md">
              <Markdown text={state.streaming} />
            </div>
          </div>
        ) : state.busy ? (
          <div className="msg ai muted">{state.stage || t('processing')}</div>
        ) : null}
        {state.error ? <div className="err">{state.error}</div> : null}
        {state.saveError ? <div className="err">{state.saveError}</div> : null}
        {toolMsg ? <div className="muted center">{toolMsg}</div> : null}
        {toolErr ? <div className="err">{toolErr}</div> : null}
        <div ref={bottomRef} />
      </div>

      {pendingImages.length > 0 ? (
        <div className="pending">
          {pendingImages.map((src, i) => (
            <div key={i} className="pending-item">
              <img src={displaySrc(src)} alt="pending" />
              <button
                onClick={() => {
                  const next = pendingImages.filter((_, j) => j !== i);
                  setPendingImages(next);
                  if (next.length === 0) setAnimMode(false);
                }}
              >
                ✕
              </button>
            </div>
          ))}
        </div>
      ) : null}

      <div className="composer">
        {appUpdate ? (
          <div className="card" style={{ marginBottom: 8 }}>
            <div className="row">
              <div className="grow">
                <div style={{ fontWeight: 600 }}>{t('update_available', { v: appUpdate.versionName })}</div>
                {apkMsg ? <div className="muted">{apkMsg}</div> : null}
              </div>
              {apkFail ? (
                <button
                  className="ghost small"
                  onClick={() => void Browser.open({ url: appUpdate.apkUrl }).catch(() => undefined)}
                >
                  {t('open_in_browser')}
                </button>
              ) : null}
              <button className="ghost small" disabled={apkBusy} onClick={() => setAppUpdate(null)}>
                {t('later')}
              </button>
              <button className="primary" disabled={apkBusy} onClick={() => void installUpdate()}>
                {apkBusy
                  ? t('update_downloading', { p: String(apkPct >= 0 ? apkPct : 0) })
                  : t('update_now')}
              </button>
            </div>
          </div>
        ) : null}
        {state.liveActive ? (
          <div className="row" style={{ marginBottom: 8, flexWrap: 'wrap' }}>
            <span className="badge ok">{t('live_listening')}</span>
            <button
              className={'ghost small' + (liveSpeak ? ' on' : '')}
              onClick={() => setLiveSpeak((v) => !v)}
            >
              {liveSpeak ? '🔊 ' : '🔈 '}
              {t('live_autospeak')}
            </button>
            <button className="ghost small" onClick={() => void saveTranscript()}>
              {t('live_save')}
            </button>
            <button className="danger small" onClick={stopListening}>
              {t('live_stop')}
            </button>
          </div>
        ) : null}
        {confirmClear ? (
          <div className="card confirm">
            <div>{t('clear_confirm')}</div>
            <div className="row" style={{ marginTop: 8 }}>
              <button
                className="danger"
                onClick={() => {
                  clearChat();
                  setConfirmClear(false);
                }}
              >
                {t('clear_all')}
              </button>
              <button className="ghost" onClick={() => setConfirmClear(false)}>
                {t('cancel')}
              </button>
            </div>
          </div>
        ) : null}

        {hits.length > 0 ? (
          <div className="card panel">
            <div className="row">
              <div className="grow" style={{ fontWeight: 600 }}>
                {t('pick_image')}
              </div>
              <button className="ghost small" onClick={() => setHits([])}>
                {t('collapse')}
              </button>
            </div>
            <div className="grid">
              {hits.slice(0, 9).map((h, i) => (
                <button key={i} className="thumb" onClick={() => setViewing(h)}>
                  <img src={h.thumb} alt={h.title} loading="lazy" />
                </button>
              ))}
            </div>
          </div>
        ) : null}

        {meetingOpen ? (
          <div style={{ marginBottom: 8 }}>
            <MeetingSummaryPanel />
          </div>
        ) : null}

        {toolsOpen ? (
          <div className={'tools' + chatToolsDrag.dragClass} {...chatToolsDrag.bind} onTouchStart={onBarTouchStart} onTouchEnd={onBarTouchEnd}>
            <button data-drag-id="attach" style={chatToolsDrag.styleFor('attach')} className="tool" aria-label={t('attach_image')} title={t('attach_image')} onClick={() => { setToolsOpen(false); fileRef.current?.click(); }}>
              <Icon name="attach" size={24} />
            </button>
            <button data-drag-id="live" style={chatToolsDrag.styleFor('live')}
              className={'tool' + (state.liveActive ? ' on' : '')}
              aria-label={state.liveActive ? t('live_stop') : t('via_listen')}
              title={state.liveActive ? t('live_stop') : t('via_listen')}
              onClick={() => (state.liveActive ? stopListening() : void startListening())}
            >
              <Icon name={state.liveActive ? 'stop' : 'bolt'} size={24} />
            </button>
            <button data-drag-id="meeting" style={chatToolsDrag.styleFor('meeting')}
              className={'tool' + (meetingOpen ? ' on' : '')}
              aria-label={t('summary_entry')}
              title={t('summary_entry')}
              onClick={() => setMeetingOpen((v) => !v)}
            >
              <Icon name="meeting" size={24} />
            </button>
            <button data-drag-id="speak" style={chatToolsDrag.styleFor('speak')}
              className={'tool' + (speakingText && speakingText === input.trim() ? ' on' : '')}
              aria-label={t('speak_input')}
              title={t('speak_input')}
              onClick={() => {
                const text = input.trim();
                if (!text) {
                  setToolErr(t('speak_need_text'));
                  return;
                }
                setToolErr('');
                void speak(text);
              }}
            >
              {speakingText && speakingText === input.trim() ? (
                <Icon name={speakPhase === 'playing' ? 'stop' : 'hourglass'} size={24} />
              ) : (
                <Icon name="speaker" size={24} />
              )}
            </button>
            <button data-drag-id="ocr" style={chatToolsDrag.styleFor('ocr')}
              className={'tool' + (ocrBusy ? ' on' : '')}
              aria-label={t('ocr_tool')}
              title={t('ocr_tool')}
              disabled={ocrBusy}
              onClick={() => { setToolsOpen(false); ocrRef.current?.click(); }}
            >
              <Icon name="ocr" size={24} />
            </button>
            <button data-drag-id="rag" style={chatToolsDrag.styleFor('rag')}
              className={'tool' + (toolBusy === 'rag' ? ' on' : '')}
              aria-label={t('rag_tool')}
              title={t('rag_tool')}
              disabled={toolBusy !== ''}
              onClick={() => { setToolsOpen(false); void askRecords(); }}
            >
              <Icon name="rag" size={24} />
            </button>
            <button data-drag-id="genCloud" style={chatToolsDrag.styleFor('genCloud')}
              className={'tool' + (toolBusy === 'gen-cloud' ? ' on' : '')}
              aria-label={t('gen_cloud')}
              title={t('gen_cloud')}
              disabled={toolBusy !== ''}
              onClick={() => { setToolsOpen(false); void runGenerateCloud(input); }}
            >
              <Icon name="genCloud" size={24} />
            </button>
            <button data-drag-id="genLocal" style={chatToolsDrag.styleFor('genLocal')}
              className={'tool' + (toolBusy === 'gen-local' ? ' on' : '')}
              aria-label={t('gen_local')}
              title={t('gen_local')}
              disabled={toolBusy !== ''}
              onClick={() => { setToolsOpen(false); void runGenerateLocal(input); }}
            >
              <Icon name="genLocal" size={24} />
            </button>
            {/* 生影片與圖片動畫還沒調好，只給開發者解鎖的帳號看到 */}
            {dev && VIDEO_GEN_ENABLED ? (
              <>
                <button data-drag-id="devVideo" style={chatToolsDrag.styleFor('devVideo')}
                  className={'tool' + (toolBusy === 'video' ? ' on' : '')}
                  aria-label={t('gen_video')}
                  title={t('gen_video') + ' · ' + t('eng_local')}
                  disabled={toolBusy !== ''}
                  onClick={() => void runGenerateVideo(input)}
                >
                  <Icon name="video" size={24} />
                </button>
                                                <button data-drag-id="devAnim" style={chatToolsDrag.styleFor('devAnim')}
                  className={'tool' + (animMode ? ' on' : '')}
                  aria-label="圖片動畫"
                  title="圖片動畫：選一張圖，打字描述畫面後按送出就開始"
                  disabled={toolBusy !== ''}
                  onClick={() => animRef.current?.click()}
                >
                  <Icon name="anim" size={24} />
                </button>
              </>
            ) : null}
            <button data-drag-id="upscale" style={chatToolsDrag.styleFor('upscale')}
              className={'tool' + (toolBusy === 'upscale' ? ' on' : '')}
              aria-label={t('up_tool')}
              title={t('up_tool')}
              disabled={toolBusy !== ''}
              onClick={() => { setToolsOpen(false); upRef.current?.click(); }}
            >
              <Icon name="upscale" size={24} />
            </button>
            <button data-drag-id="searchImage" style={chatToolsDrag.styleFor('searchImage')}
              className={'tool' + (toolBusy === 'search' ? ' on' : '')}
              aria-label={t('search_from_text')}
              title={t('search_from_text')}
              disabled={toolBusy !== ''}
              onClick={() => { setToolsOpen(false); void runImageSearch(input); }}
            >
              <Icon name="searchImage" size={24} />
            </button>
            <button data-drag-id="web" style={chatToolsDrag.styleFor('web')}
              className={'tool' + (useWeb ? ' on' : '')}
              aria-label={useWeb ? t('web_on') : t('web_off')}
              title={useWeb ? t('web_on') : t('web_off')}
              onClick={() => setUseWeb(!useWeb)}
            >
              <Icon name="globe" size={24} />
            </button>
            <button data-drag-id="trash" style={chatToolsDrag.styleFor('trash')}
              className="tool"
              aria-label={t('clear_chat')}
              title={t('clear_chat')}
              disabled={state.busy || state.messages.length === 0}
              onClick={() => { setToolsOpen(false); setConfirmClear(true); }}
            >
              <Icon name="trash" size={24} />
            </button>
          </div>
        ) : null}
        {!online ? (
          <div className="muted center" style={{ marginBottom: 4 }}>
            {t('offline_local')}
          </div>
        ) : null}
        <div className="composer-box">
          <textarea
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onFocus={() => setToolsOpen(false)}
            placeholder={animMode ? '打完描述按送出，開始做圖片動畫…' : t('ask_placeholder')}
            rows={1}
            style={{ resize: 'none', maxHeight: 120, overflowY: 'hidden' }}
          />
          <div className="composer-bar">
            <button
              className={'icon-btn' + (toolsOpen ? ' on' : '')}
              aria-label={t('tools_toggle')}
              title={t('tools_toggle')}
              onClick={() => setToolsOpen((v) => !v)}
            >
              <Icon name="plus" size={22} />
            </button>
            <div className="grow" />
            <button
              className={'icon-btn' + (listening ? ' mic-on' : '')}
              aria-label={listening ? t('ceo_mic_stop') : t('ceo_mic')}
              title={listening ? t('ceo_mic_stop') : micAvail ? t('ceo_mic') : t('ceo_mic_note')}
              onClick={() => void toggleMic()}
            >
              <Icon name="mic" size={22} />
            </button>
            {state.busy || ocrBusy || toolBusy === 'upscale' || toolBusy === 'translate' || toolBusy === 'gen-local' ? (
              <button
                className="icon-btn send-btn stop"
                aria-label={t('stop')}
                title={t('stop')}
                onClick={() => {
                  toolAbortRef.current?.abort();
                  if (state.busy) stopChat();
                }}
              >
                <Icon name="stop" size={20} />
              </button>
            ) : (
              <button className="icon-btn send-btn" aria-label={t('send')} title={t('send')} onClick={() => void send()}>
                <Icon name="send" size={21} />
              </button>
            )}
          </div>
        </div>
      </div>

      <input ref={fileRef} type="file" accept="image/*" multiple style={{ display: 'none' }} onChange={(e) => void onPickFile(e)} />
      <input ref={ocrRef} type="file" accept="image/*" style={{ display: 'none' }} onChange={(e) => void runOcr(e)} />
      <input ref={upRef} type="file" accept="image/*" style={{ display: 'none' }} onChange={(e) => void runUpscale(e)} />
      {VIDEO_GEN_ENABLED ? (
        <input ref={animRef} type="file" accept="image/*" style={{ display: 'none' }} onChange={(e) => void onPickAnim(e)} />
      ) : null}

      {viewing ? (
        <div className="lightbox" onClick={() => setViewing(null)}>
          <div className="lightbox-box" onClick={(e) => e.stopPropagation()}>
            <img src={viewing.full} alt={viewing.title} />
            <div className="row" style={{ marginTop: 10 }}>
              <button className="primary grow" onClick={() => void onDownload(viewing.full)}>
                {t('download_this')}
              </button>
              <button className="ghost" onClick={() => setViewing(null)}>
                {t('close')}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

import { useSyncExternalStore } from 'react';
import { Preferences } from '@capacitor/preferences';
import type { Brain } from './brains';
import { chat, type ChatMessage } from './llm';
import { isNative, LocalModel } from './native';
import { enrichHits, webSearch, type SearchHit } from './web';
import { looksLikeAction, parseToolJson, runTool, toolPrompt, toolSpecs } from './tools';
import type { AppSettings, KeyEntry } from './store';
import { replyLanguagePrompt, t } from './i18n';
import { offloadMediaList } from './mediaStore';
import { locatorForValue, registerArtifact, type ArtifactKind } from './artifactBus';
import { recordPerf } from './perf';
import { withEngineLock } from './engineMutex';
import { isAbortError, makeAbortError } from './appError';
import { cancelTaskRecord, failTaskRecord, startTaskRecord, succeedTaskRecord } from './taskMachine';
import { createStreamThrottle } from './streamThrottle';
import { formatMemoryPrompt } from './memoryProfile';
import { ARTIFACT_FORMAT_PROMPT } from './artifactCardCore';
import { scheduleMemoryExtraction } from './memoryExtract';
import { isPersistPaused } from './persistGuard';
import { backupCorruptValue } from './storageCore';
import { recordTombstone, recordTombstones } from './tombstoneCore';
import { makeId as makeUtilId, stripDataUrl } from './util';

export interface ChatMsg {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  /** dataURL 或 https 網址；使用者附的圖與 AI 生的圖都放這裡 */
  images: string[];
  /** 生成的影片網址（mp4）；舊訊息沒有這個欄位 */
  videos?: string[];
  /** 合成好的語音檔（聲音克隆、朗讀存檔）；舊訊息沒有這個欄位 */
  audios?: string[];
  sources: SearchHit[];
  at: number;
  failed?: boolean;
  /** 這則是用哪個能力跑的（例如「雲端 · Agnes」「地端 · 圖片分類」） */
  via?: string;
  /** 切換介面語系時翻好的版本：語系代碼 → 譯文（翻過就留著） */
  tr?: Record<string, string>;
}

export interface ChatState {
  messages: ChatMsg[];
  busy: boolean;
  stage: string;
  error: string;
  selectedKeyId: string;
  /** 正在串流回來的文字（還沒成為正式訊息） */
  streaming: string;
  /** 目前每秒幾個 token */
  tps: number;
  /** 這則由哪個大腦在回 */
  streamingVia: string;
  /** 即時聽翻譯正在聽 */
  liveActive: boolean;
  /** 對話紀錄寫進手機失敗時的訊息（空間不足等），空字串正常 */
  saveError: string;
}

const STORAGE = 'ai_company_chat_v1';
const MAX_STORED = 80;
const MAX_MESSAGES = 200;

let state: ChatState = {
  messages: [],
  busy: false,
  stage: '',
  error: '',
  selectedKeyId: '',
  streaming: '',
  tps: 0,
  streamingVia: '',
  liveActive: false,
  saveError: '',
};
const listeners = new Set<() => void>();
let abort: AbortController | null = null;
/** 地端對談這輪被使用者按停止：回來的結果要丟掉，不能補上訊息 */
let localStopped = false;

function emit(): void {
  for (const l of listeners) l();
}

function setState(patch: Partial<ChatState>): void {
  const next = { ...patch };
  if (next.messages && next.messages.length > MAX_MESSAGES) {
    next.messages = next.messages.slice(-MAX_MESSAGES);
  }
  state = { ...state, ...next };
  emit();
}

const set = setState;

function makeId(): string {
  return makeUtilId('m_');
}

/** 目前這一輪的 id：clear/stop/新一輪都會讓舊輪失效，舊結果不准蓋新畫面 */
let activeTurnId = 0;

export function subscribeChat(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export function getChatState(): ChatState {
  return state;
}

export function useChatState(): ChatState {
  return useSyncExternalStore(subscribeChat, getChatState, getChatState);
}

let persistChain: Promise<void> = Promise.resolve();
let persistQueued = false;
function persist(): Promise<void> {
  if (persistQueued) return persistChain; // 已排隊：執行時讀最新 state，自動合併
  persistQueued = true;
  persistChain = persistChain.then(async () => {
    persistQueued = false;
    if (isPersistPaused()) return;
    const write = async (messages: ChatMsg[]) => {
      await Preferences.set({ key: STORAGE, value: JSON.stringify(messages) });
    };
    try {
      await write(state.messages.slice(-MAX_STORED));
      if (state.saveError) set({ saveError: '' });
    } catch {
      try {
        await write(state.messages.slice(-20));
        set({ saveError: '對話紀錄太長，只存下最近 20 則。' });
      } catch {
        set({ saveError: '對話紀錄存不進去（手機空間可能不足），關掉 App 後這次的對話會不見。' });
      }
    }
  });
  return persistChain;
}

/** 把訊息裡的 dataURL 圖片／影片／語音搬到 App 資料夾，改存檔案網址，之後就不會愈存愈大 */
async function offloadMessageMedia(id: string): Promise<void> {
  const msg = state.messages.find((m) => m.id === id);
  if (!msg) return;
  const [img, vid, aud] = await Promise.all([
    offloadMediaList(msg.images, 'img'),
    offloadMediaList(msg.videos, 'video'),
    offloadMediaList(msg.audios, 'audio'),
  ]);
  if (!img.changed && !vid.changed && !aud.changed) return;
  set({
    messages: state.messages.map((m) =>
      m.id === id
        ? {
            ...m,
            images: img.list ?? m.images,
            videos: vid.list ?? m.videos,
            audios: aud.list ?? m.audios,
          }
        : m,
    ),
  });
  await persist();
}

/** 舊版存下來的 dataURL 媒體在背景慢慢搬出來，搬完重新存一次 */
async function migrateOldMedia(): Promise<void> {
  for (const m of [...state.messages]) {
    const hasData = [...m.images, ...(m.videos ?? []), ...(m.audios ?? [])].some(
      (u) => typeof u === 'string' && u.startsWith('data:'),
    );
    if (!hasData) continue;
    const [img, vid, aud] = await Promise.all([
      offloadMediaList(m.images, 'img'),
      offloadMediaList(m.videos, 'video'),
      offloadMediaList(m.audios, 'audio'),
    ]);
    if (!img.changed && !vid.changed && !aud.changed) continue;
    set({
      messages: state.messages.map((x) =>
        x.id === m.id
          ? { ...x, images: img.list ?? x.images, videos: vid.list ?? x.videos, audios: aud.list ?? x.audios }
          : x,
      ),
    });
  }
  await persist();
}

export async function hydrateChat(): Promise<void> {
  let raw: string | null = null;
  try {
    const { value } = await Preferences.get({ key: STORAGE });
    raw = value;
    if (!value) {
      set({ messages: [] });
      return;
    }
    const parsed = JSON.parse(value);
    if (!Array.isArray(parsed)) {
      backupCorruptValue(STORAGE, value);
      set({ messages: [] });
      return;
    }
    if (Array.isArray(parsed)) {
      // 舊版存的訊息沒有 videos、audios 欄位，讀回來時補空陣列；單筆壞掉只丟那一筆
      const clean: ChatMsg[] = [];
      for (const raw of parsed) {
        if (!raw || typeof raw !== 'object') continue;
        const m = raw as Partial<ChatMsg>;
        if (typeof m.id !== 'string' || typeof m.text !== 'string') continue;
        clean.push({
          ...m,
          id: m.id,
          role: m.role === 'user' ? 'user' : 'assistant',
          text: m.text,
          images: Array.isArray(m.images) ? m.images : [],
          videos: Array.isArray(m.videos) ? m.videos : [],
          audios: Array.isArray(m.audios) ? m.audios : [],
          sources: Array.isArray(m.sources) ? m.sources : [],
          at: typeof m.at === 'number' ? m.at : Date.now(),
        } as ChatMsg);
      }
      set({ messages: clean });
      void migrateOldMedia();
    }
  } catch {
    if (raw) backupCorruptValue(STORAGE, raw);
    set({ messages: [] });
  }
}

/** 同步還原後重新讀取（v0.50.89） */
export async function rehydrateChat(): Promise<void> {
  await hydrateChat();
}

/** 記下某一則訊息翻成某個語系的結果；之後切回這個語系直接顯示。 */
export function setMessageTranslation(id: string, lang: string, text: string): void {
  const messages = state.messages.map((m) =>
    m.id === id ? { ...m, tr: { ...(m.tr ?? {}), [lang]: text } } : m,
  );
  set({ messages });
  void persist();
}

export function setLiveActive(on: boolean): void {
  set({ liveActive: on });
}

/** 同一句在 10 秒內重複送達就當成同一次（模型安靜時會重唸上一句） */
let lastLiveText = '';
let lastLiveAt = 0;

/** 比對用：只留字和數字，標點、空白不同也算同一句 */
function liveKey(s: string): string {
  return s.replace(/[^\p{L}\p{N}]/gu, '');
}

/** 即時聽譯的每一句：直接把原文＋翻譯放進對話。 */
export function pushLiveLine(text: string, translation: string): void {
  const key = text.trim();
  if (!key) return;
  const now = Date.now();
  const k = liveKey(key);
  const lastKey = liveKey(lastLiveText);
  const last = state.messages[state.messages.length - 1];
  const lastHead = last && last.role === 'assistant' ? liveKey(last.text.split('\n')[0]) : '';
  // 跟最後一則一模一樣：不管是幾秒後重送，都不要再放一則
  if (lastHead !== '' && lastHead === k && now - lastLiveAt < 10000) return;
  // 引擎會先送半句、過一下再送修好的整句（「我想買」→「我想買一台手機」）。
  // 這種同一個開頭的續修，直接換掉上一則，不要變成兩句。
  const grown = lastKey !== '' && (k.startsWith(lastKey) || lastKey.startsWith(k));
  if (grown && now - lastLiveAt < 8000 && lastHead === lastKey) {
    lastLiveText = key;
    lastLiveAt = now;
    const rest = last.text.split('\n').slice(1);
    // 翻譯跟原文一樣（或沒有翻譯）就只顯示一行
    const tr = translation && liveKey(translation) !== k ? translation : '';
    const lines = tr ? [key, tr] : [key, ...rest];
    set({
      messages: state.messages.map((m) =>
        m.id === last.id ? { ...m, text: lines.join('\n') } : m,
      ),
    });
    void persist();
    return;
  }
  lastLiveText = key;
  lastLiveAt = now;
  const tr = translation && liveKey(translation) !== k ? translation : '';
  pushNote(tr ? key + '\n' + tr : key, [], [], tr ? t('via_listen') : t('via_dictate'));
  void persist();
}

export function clearChat(): void {
  activeTurnId += 1;
  abort?.abort();
  abort = null;
  recordTombstones(state.messages.map((m) => ({ kind: 'conversation' as const, id: m.id })));
  // 地端大腦也一起忘掉前文，不然清完畫面它還記得剛剛聊過什麼
  if (isNative()) void LocalModel.localChatReset().catch(() => undefined);
  set({ messages: [], busy: false, stage: '', error: '' });
  void persist();
}

export function deleteMessage(id: string): void {
  recordTombstone('conversation', id);
  set({ messages: state.messages.filter((m) => m.id !== id) });
  void persist();
}

export function stopChat(): void {
  activeTurnId += 1;
  abort?.abort();
  abort = null;
  localStopped = true;
  if (isNative()) void LocalModel.localChatCancel().catch(() => undefined);
  set({ busy: false, stage: '' });
}

/** 把一段文字送進手機的紀錄索引（沒下載模型時什麼都不做） */
const recentIndexed = new Map<string, number>();
function indexLine(text: string, source: string): void {
  const trimmed = text.trim();
  if (!isNative() || trimmed.length < 8) return;
  const key = source + ':' + trimmed.slice(0, 200);
  const now = Date.now();
  if (now - (recentIndexed.get(key) ?? 0) < 60_000) return; // 同內容一分鐘內不重複索引
  recentIndexed.set(key, now);
  while (recentIndexed.size > 100) {
    const oldest = recentIndexed.keys().next().value;
    if (oldest === undefined) break;
    recentIndexed.delete(oldest);
  }
  void LocalModel.ragAdd({ text: trimmed.slice(0, 4000), source }).catch(() => undefined);
}

/** 問手機裡的紀錄：找最相關的幾段（向量比對） */
export async function searchRecords(
  query: string,
  k = 5,
): Promise<{ text: string; source: string; ts: number; score: number }[]> {
  if (!isNative()) return [];
  const r = await LocalModel.ragSearch({ text: query, k });
  return r.hits ?? [];
}

/** 把使用者的話寫進對話串（工具類的請求用這支，結果再由 pushNote 放進來）。 */
export function pushUser(text: string, images: string[] = []): void {
  const msg: ChatMsg = {
    id: makeId(),
    role: 'user',
    text,
    images,
    videos: [],
    sources: [],
    at: Date.now(),
  };
  set({ messages: [...state.messages, msg] });
  void persist();
  void offloadMessageMedia(msg.id);
  indexLine(text, 'chat');
}

/** 工具（生圖、生影片、搜圖）的結果也寫進對話串，讓它跟一般對話一起留下來。 */
export function pushNote(
  text: string,
  images: string[] = [],
  sources: SearchHit[] = [],
  via = '',
  videos: string[] = [],
  audios: string[] = [],
): void {
  const msg: ChatMsg = {
    id: makeId(),
    role: 'assistant',
    text,
    images,
    videos,
    audios,
    sources,
    at: Date.now(),
    via: via || undefined,
  };
  set({ messages: [...state.messages, msg] });
  void persist();
  void offloadMessageMedia(msg.id);
  indexLine(text, 'chat');
  registerNoteMedia(msg);
}

/**
 * ArtifactBus 補登記（強化清理批次 2）：pushNote 帶的媒體若已是 http 網址或
 * 檔案網址（雲端生圖網址、生影片檔案、克隆語音檔…），offload 不會碰它，
 * 之前就沒進產物索引，這裡補上。dataURL 則 locatorForValue 回 null 跳過，
 * 等 offloadMessageMedia 落檔後由 mediaStore.persistDataUrl 登記，不存本體。
 */
function registerNoteMedia(msg: ChatMsg): void {
  try {
    const groups: Array<[ArtifactKind, string[]]> = [
      ['image', msg.images],
      ['video', msg.videos ?? []],
      ['audio', msg.audios ?? []],
    ];
    for (const [kind, list] of groups) {
      for (const value of list) {
        if (typeof value !== 'string') continue;
        const loc = locatorForValue(value);
        if (!loc) continue;
        registerArtifact({
          kind,
          source: 'chat',
          taskId: 'chat:' + msg.id,
          label: msg.via || msg.text.slice(0, 80),
          locatorType: loc.locatorType,
          locator: loc.locator,
          mime: loc.mime,
          sizeBytes: loc.sizeBytes,
        });
      }
    }
  } catch {
    /* 索引登記失敗不能影響對話 */
  }
}

export interface SendOptions {
  text: string;
  images?: string[];
  useWeb?: boolean;
  via?: string;
  /** 讓語言模型自己挑工具（去背、放大、翻譯、生圖、查網路…） */
  allowTools?: boolean;
  /** 生圖工具要用到哪些雲端金鑰 */
  keys?: KeyEntry[];
  /** 本機生圖、影片模型下載好了沒（沒好就不要讓模型叫它） */
  localImageReady?: boolean;
  videoReady?: boolean;
  /** 第一顆雲端失敗（未串流出字）時依序換的備援金鑰 */
  fallbackKeys?: KeyEntry[];
}

function buildSystem(settings: AppSettings, sources: SearchHit[], query = '', stockCard = ''): string {
  const parts: string[] = [];
  parts.push(replyLanguagePrompt());
  if (settings.systemPrompt.trim()) parts.push(settings.systemPrompt.trim());
  parts.push(
    '你在 AI智能公司的手機 App 裡回答問題。先給結論再說明，不要客套。' +
      '不確定的地方直接說不確定，不要編造數字或來源。' +
      '使用者如果明確要求換一種語言，照他的要求，之後再回到介面語言。',
  );
  parts.push(ARTIFACT_FORMAT_PROMPT);
  // 結構化長期記憶（v0.50.52）：與這句話相關者優先，字數預算 800
  try {
    const mem = formatMemoryPrompt(800, query);
    if (mem) parts.push(mem);
  } catch {
    /* 記憶讀取失敗不影響回答 */
  }
  if (stockCard) {
    parts.push('【股票數據卡】下面是剛從 FinMind 抓的台股數據（程式計算、附日期）。股票數字只能引用這張卡並標 [FinMind]；卡上沒有的數字明說資料不足，不要編造或用記憶補。\n\n' + stockCard);
  }
  if (sources.length > 0) {
    parts.push(
      '【網路查到的資料】下面這些是剛剛即時查到的內容，請把其中跟問題有關的部分整合進答案，' +
        '不要只照你自己的記憶回答；用到哪一筆就在那句話後面標（來源：標題）。' +
        '如果這些資料跟你的認知衝突，以資料為準並說明差異。\n\n' +
        sources
          .map((s, i) => '[' + (i + 1) + '] ' + s.title + '\n' + (s.snippet || '') + '\n' + s.url)
          .join('\n\n'),
    );
  }
  return parts.join('\n\n');
}

export async function sendMessage(brain: Brain | null, settings: AppSettings, opts: SendOptions): Promise<void> {
  const text = opts.text.trim();
  if (!text || state.busy) return;
  const turnId = ++activeTurnId;
  const isCurrent = () => turnId === activeTurnId;
  const set = (patch: Partial<ChatState>) => {
    if (isCurrent()) setState(patch);
  };
  const turnStartedAt = Date.now();
  // 串流渲染節流（強化階段 5）：約 50ms 合併一次，trailing flush 補畫最後一段；
  // finishTask 時 flush 後 cancel，保證結束／取消後不會有舊文字被畫回來。
  const streamThrottle = createStreamThrottle<{ text: string; tps: number; stage?: string }>((d) =>
    isCurrent() && setState(d.stage !== undefined ? { streaming: d.text, tps: d.tps, stage: d.stage } : { streaming: d.text, tps: d.tps }),
  );
  const images = opts.images ?? [];

  const userMsg: ChatMsg = {
    id: makeId(),
    role: 'user',
    text,
    images,
    videos: [],
    sources: [],
    at: Date.now(),
  };
  set({
    messages: [...state.messages, userMsg],
    busy: true,
    error: '',
    stage: t('stage_ready'),
    streaming: '',
    tps: 0,
    streamingVia: '',
  });
  await persist();
  void offloadMessageMedia(userMsg.id);
  indexLine(text, 'chat');

  // 取消訊號貫穿（強化階段 4）：地端與雲端共用同一個 AbortController，
  // stopChat 一按就 abort——等引擎鎖的會離開隊列、雲端呼叫會中止。
  abort = new AbortController();
  const signal = abort.signal;
  // 對談任務登記進 TaskMachine（取消與失敗分開；App 被殺會標 interrupted）
  const taskId = 'chat:' + userMsg.id;
  let taskDone = false;
  const finishTask = (outcome: 'succeeded' | 'failed' | 'cancelled', error?: unknown) => {
    if (taskDone) return;
    taskDone = true;
    streamThrottle.flush();
    streamThrottle.cancel();
    if (outcome === 'succeeded') succeedTaskRecord(taskId);
    else if (outcome === 'cancelled') cancelTaskRecord(taskId);
    else failTaskRecord(taskId, error ?? 'chat failed');
  };

  if (!brain) {
    startTaskRecord({ id: taskId, kind: 'chat', label: text });
    finishTask('failed', t('no_brain'));
    set({ busy: false, stage: '', error: t('no_brain') });
    return;
  }
  startTaskRecord({ id: taskId, kind: 'chat', label: text });

  if (brain.kind === 'local') {
    if (!isNative()) {
      const note: ChatMsg = {
        id: makeId(),
        role: 'assistant',
        text: t('local_web_note'),
        images: [],
        sources: [],
        at: Date.now(),
        via: t('local_gemma'),
      };
      set({ messages: [...state.messages, note], busy: false, stage: '' });
      finishTask('succeeded');
      await persist();
      return;
    }
    // 地端大腦只剩 E2B（E4B 在 0.26.0 拿掉了）；舊對話存下來的 model 也照 E2B 走
    localStopped = false;
    const modelId = 'gemma4e2b';
    const modelName = t('local_gemma');
    const via = modelName + (images.length > 0 ? ' 👁' : '');
    set({ stage: t('stage_local_prep'), streamingVia: via });

    // 地端大腦也能查網路：先抓資料，塞進系統提示，回覆下面照樣列來源。
    let rich: SearchHit[] = [];
    if (opts.useWeb && (typeof navigator === 'undefined' || navigator.onLine !== false)) {
      try {
        set({ stage: t('stage_web') });
        const hits = await webSearch(text, settings, 5);
        if (hits.length > 0) {
          set({ stage: t('stage_read') });
          rich = await enrichHits(hits, 900, 2);
        }
      } catch {
        rich = [];
      }
    }
    const sources: SearchHit[] = rich.map((h) => ({ ...h, snippet: h.snippet || '' }));

    /** 送出前才裁資料長度：8K 上下文給 900 字，退回 4K 時只給 600 字 */
    const localSystem = (snip: number): string => {
      const sys = buildSystem(
        settings,
        rich.map((h) => ({ ...h, snippet: (h.snippet || '').slice(0, snip) })),
        text,
      );
      const format =
        rich.length > 0
          ? '\n\n【回答格式】不要寫成一大段，照這個結構：\n' +
            '## 結論\n先用 2～4 句講結論。\n' +
            '## 依據\n列 3～6 點，每點 2～3 句，用到哪一筆就在句尾標（來源：[編號]）。\n' +
            '## 總結\n一句話收尾。'
          : '';
      return sys + format + (opts.allowTools ? '\n\n' + toolPrompt({ localImage: !!opts.localImageReady, video: !!opts.videoReady }) : '');
    };

    let handle: { remove: () => void } | null = null;
    try {
      handle = await LocalModel.addListener('llmToken', (d) => {
        streamThrottle.push({ text: d.text, tps: d.tps });
      });
    } catch {
      handle = null;
    }
    try {
      const ask = (snip: number, ctx: number) =>
        LocalModel.localChat({
          text,
          system: localSystem(snip),
          maxNumTokens: ctx,
          imageBase64: images.length > 0 ? stripDataUrl(images[0]) : '',
          modelId,
        });
      // 先試 8K 上下文（資料每篇 900 字）；這台手機的引擎撐不住就自動退回原本的 4K／600 字。
      // 整段走 engineMutex（強化階段 4）：與 CEO／對談工具共用同一把鎖，
      // 8K→4K 重試在同一把鎖內完成，不重新排隊；等鎖時按停止會離開隊列。
      const r = await withEngineLock(
        async () => {
          try {
            return await ask(900, 8192);
          } catch {
            if (localStopped || signal.aborted) throw makeAbortError();
            set({ stage: t('stage_local_prep') });
            return ask(600, 4096);
          }
        },
        { signal, onWait: () => set({ stage: '等候地端引擎空出來…' }) },
      );
      if (localStopped || signal.aborted) {
        finishTask('cancelled');
        set({ busy: false, stage: '', streaming: '', tps: 0 });
        return;
      }
      const tps = r.ms > 0 && r.tokens > 0 ? Math.round((r.tokens / (r.ms / 1000)) * 10) / 10 : 0;

      // 地端大腦如果要做事，會回一段 <tools>…</tools>，這裡接手執行
      if (opts.allowTools) {
        const call = parseToolJson(r.text);
        if (call) {
          set({ stage: t('stage_run') });
          const res = await runTool(call.name, call.args, {
            settings,
            keys: opts.keys ?? [],
            image: images[0] ?? null,
            online: typeof navigator === 'undefined' || navigator.onLine !== false,
            stage: (s) => set({ stage: s }),
            setLive: (on) => set({ liveActive: on }),
            signal,
          });
          if (isCurrent()) pushNote(res.text, res.images ?? [], res.sources ?? [], res.via, res.videos ?? []);
          finishTask(signal.aborted ? 'cancelled' : 'succeeded');
          set({ busy: false, stage: '', streaming: '', tps });
          await persist();
          return;
        }
      }
      const aiMsg: ChatMsg = {
        id: makeId(),
        role: 'assistant',
        text: r.text,
        images: [],
        sources,
        at: Date.now(),
        via:
          via +
          (r.backend ? ' · ' + r.backend : '') +
          (sources.length > 0 ? ' · web' : '') +
          ' · ' + (r.ms / 1000).toFixed(1) + 's' + (tps > 0 ? ' · ' + tps + ' tok/s' : ''),
      };
      set({ messages: [...state.messages, aiMsg], busy: false, stage: '', streaming: '', tps });
      finishTask('succeeded');
      recordPerf('AI 回覆', Date.now() - turnStartedAt, '地端');
      await persist();
      indexLine(r.text, 'chat');
      scheduleMemoryExtraction('chat', text, r.text);
    } catch (e) {
      if (localStopped || signal.aborted || isAbortError(e)) {
        finishTask('cancelled');
        set({ busy: false, stage: '', streaming: '', tps: 0 });
      } else {
        finishTask('failed', e);
        set({
          busy: false,
          stage: '',
          streaming: '',
          error: e instanceof Error ? e.message : t('local_no_reply'),
        });
      }
    } finally {
      handle?.remove();
    }
    return;
  }

  const entries: KeyEntry[] = [brain.key, ...(opts.fallbackKeys ?? [])]
    .filter((k, i, arr) => arr.findIndex((x) => x.id === k.id) === i)
    .slice(0, 3);
  for (let attemptIdx = 0; attemptIdx < entries.length; attemptIdx++) {
  const entry: KeyEntry = entries[attemptIdx];
  let streamedAny = false;
  try {
    let sources: SearchHit[] = [];
    // 台股問題自動抓 FinMind 數據卡（v0.50.78），偵測不到或抓失敗不擋回答
    let stockCard = '';
    try {
      const { stockCardForChat } = await import('./stockData');
      stockCard = await stockCardForChat(text, signal);
    } catch { stockCard = ''; }
    if (opts.useWeb) {
      set({ stage: t('stage_web') });
      const hits = await webSearch(text, settings, 5);
      if (hits.length > 0) {
        set({ stage: t('stage_read') });
        sources = await enrichHits(hits, 900, 3);
      }
    }

    const history: ChatMessage[] = state.messages
      .filter((m) => !m.failed)
      .slice(settings.routingPreference === 'quality' ? -12 : settings.routingPreference === 'balanced' ? -10 : -8)
      .map((m) => ({ role: m.role, content: m.text }));

    // 先讓模型挑工具（只在這句話像要動手時才花這一次呼叫）
    if (opts.allowTools && looksLikeAction(text, images.length > 0)) {
      set({ stage: t('stage_pick_tool'), streamingVia: (entry.label || entry.model) });
      try {
        const t = await chat(entry, history, {
          systemPrompt: buildSystem(settings, sources, text, stockCard),
          images,
          signal,
          maxTokens: 400,
          taskKind: 'chat',
          tools: toolSpecs({ localImage: !!opts.localImageReady, video: !!opts.videoReady }),
        });
        if (t.toolCalls && t.toolCalls.length > 0) {
          const ctx = {
            settings,
            keys: opts.keys ?? [],
            image: images[0] ?? null,
            online: typeof navigator === 'undefined' || navigator.onLine !== false,
            stage: (s: string) => set({ stage: s }),
            setLive: (on: boolean) => set({ liveActive: on }),
            signal,
          };
          for (const call of t.toolCalls.slice(0, 1)) {
            set({ stage: '執行 ' + call.name + '…' });
            const res = await runTool(call.name, call.args, ctx);
            if (isCurrent()) pushNote(res.text, res.images ?? [], res.sources ?? [], res.via, res.videos ?? []);
          }
          finishTask(signal.aborted ? 'cancelled' : 'succeeded');
          set({ busy: false, stage: '', streaming: '', tps: 0 });
          await persist();
          return;
        }
        if (t.text.trim()) {
          const aiMsg: ChatMsg = {
            id: makeId(),
            role: 'assistant',
            text: t.text,
            images: [],
            sources,
            at: Date.now(),
            via: opts.via || entry.label || entry.model,
          };
          set({ messages: [...state.messages, aiMsg], busy: false, stage: '', streaming: '', tps: t.tps ?? 0 });
          finishTask('succeeded');
          await persist();
          return;
        }
      } catch (e) {
        // 使用者按停止就不要再往下打一次模型；其他錯誤（不支援工具）照原本的路走
        if (signal.aborted || isAbortError(e)) throw e;
      }
    }

    set({ stage: t('stage_think'), streamingVia: opts.via || entry.label || entry.model });

    let firstDeltaAt = 0;
    const res = await chat(entry, history, {
      systemPrompt: buildSystem(settings, sources, text, stockCard),
      images,
      signal,
      taskKind: 'chat',
      reasoningEffort: settings.routingPreference === 'speed' ? 'low' : undefined,
      onDelta: (acc, tps) => {
        streamedAny = true;
        const now = Date.now();
        if (!firstDeltaAt) {
          firstDeltaAt = now;
          recordPerf('首次回覆', now - turnStartedAt, entry.label || entry.model);
        }
        streamThrottle.push({ text: acc, tps, stage: t('stage_reply') });
      },
    });

    const aiMsg: ChatMsg = {
      id: makeId(),
      role: 'assistant',
      text: res.text,
      images: [],
      videos: [],
      sources,
      at: Date.now(),
      via: (opts.via || entry.label || entry.model) + (res.tps ? ' (' + res.tps + ' tok/s)' : ''),
    };
    set({
      messages: [...state.messages, aiMsg],
      busy: false,
      stage: '',
      streaming: '',
      tps: res.tps ?? 0,
    });
    finishTask('succeeded');
    recordPerf('AI 回覆', Date.now() - turnStartedAt, entry.label || entry.model);
    await persist();
    indexLine(res.text, 'chat');
    scheduleMemoryExtraction('chat', text, res.text);
    if (isCurrent()) abort = null;
    return;
  } catch (e) {
    if (signal.aborted || isAbortError(e) || !isCurrent()) {
      finishTask('cancelled');
      set({ busy: false, stage: '', streaming: '' });
      if (isCurrent()) abort = null;
      return;
    }
    // 還沒串流出字就失敗：換下一顆備援金鑰（已出字不換，避免兩段答案拼在一起）
    if (!streamedAny && attemptIdx < entries.length - 1) {
      set({
        stage: (entry.label || entry.model) + ' 失敗，改用 ' + (entries[attemptIdx + 1].label || entries[attemptIdx + 1].model) + '…',
        streaming: '',
        tps: 0,
      });
      continue;
    }
    finishTask('failed', e);
    set({ busy: false, stage: '', streaming: '', error: e instanceof Error ? e.message : t('call_failed') });
    if (isCurrent()) abort = null;
    return;
  }
  }
}

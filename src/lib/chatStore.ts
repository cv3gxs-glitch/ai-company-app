import { useSyncExternalStore } from 'react';
import { Preferences } from '@capacitor/preferences';
import type { Brain } from './brains';
import { chat, type ChatMessage } from './llm';
import { isNative, LocalModel } from './native';
import { enrichHits, webSearch, type SearchHit } from './web';
import type { AppSettings, KeyEntry } from './store';

export interface ChatMsg {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  /** dataURL 或 https 網址；使用者附的圖與 AI 生的圖都放這裡 */
  images: string[];
  sources: SearchHit[];
  at: number;
  failed?: boolean;
  /** 這則是用哪個能力跑的（例如「雲端 · Agnes」「地端 · 圖片分類」） */
  via?: string;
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
}

const STORAGE = 'ai_company_chat_v1';
const MAX_STORED = 80;

let state: ChatState = {
  messages: [],
  busy: false,
  stage: '',
  error: '',
  selectedKeyId: '',
  streaming: '',
  tps: 0,
  streamingVia: '',
};
const listeners = new Set<() => void>();
let abort: AbortController | null = null;

function emit(): void {
  for (const l of listeners) l();
}

function set(patch: Partial<ChatState>): void {
  state = { ...state, ...patch };
  emit();
}

function makeId(): string {
  return 'm_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
}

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

async function persist(): Promise<void> {
  await Preferences.set({ key: STORAGE, value: JSON.stringify(state.messages.slice(-MAX_STORED)) });
}

export async function hydrateChat(): Promise<void> {
  const { value } = await Preferences.get({ key: STORAGE });
  if (!value) return;
  try {
    const parsed = JSON.parse(value);
    if (Array.isArray(parsed)) set({ messages: parsed as ChatMsg[] });
  } catch {
    // 壞掉就當沒有
  }
}

export function setSelectedKey(id: string): void {
  set({ selectedKeyId: id });
}

export function clearChat(): void {
  abort?.abort();
  abort = null;
  // 地端大腦也一起忘掉前文，不然清完畫面它還記得剛剛聊過什麼
  if (isNative()) void LocalModel.localChatReset().catch(() => undefined);
  set({ messages: [], busy: false, stage: '', error: '' });
  void persist();
}

export function deleteMessage(id: string): void {
  set({ messages: state.messages.filter((m) => m.id !== id) });
  void persist();
}

export function stopChat(): void {
  abort?.abort();
  abort = null;
  set({ busy: false, stage: '' });
}

/** 把使用者的話寫進對話串（工具類的請求用這支，結果再由 pushNote 放進來）。 */
export function pushUser(text: string, images: string[] = []): void {
  const msg: ChatMsg = {
    id: makeId(),
    role: 'user',
    text,
    images,
    sources: [],
    at: Date.now(),
  };
  set({ messages: [...state.messages, msg] });
  void persist();
}

/** 工具（生圖、搜圖）的結果也寫進對話串，讓它跟一般對話一起留下來。 */
export function pushNote(
  text: string,
  images: string[] = [],
  sources: SearchHit[] = [],
  via = '',
): void {
  const msg: ChatMsg = {
    id: makeId(),
    role: 'assistant',
    text,
    images,
    sources,
    at: Date.now(),
    via: via || undefined,
  };
  set({ messages: [...state.messages, msg] });
  void persist();
}

export interface SendOptions {
  text: string;
  images?: string[];
  useWeb?: boolean;
  via?: string;
}

/** 把 dataURL 的頭拿掉，原生端只要純 base64 */
function stripDataUrl(s: string): string {
  const i = s.indexOf(',');
  return i >= 0 ? s.slice(i + 1) : s;
}

function buildSystem(settings: AppSettings, sources: SearchHit[]): string {
  const parts: string[] = [];
  if (settings.systemPrompt.trim()) parts.push(settings.systemPrompt.trim());
  parts.push(
    '你在 AI智能公司的手機 App 裡回答問題。用繁體中文、台灣用語，先給結論再說明，不要客套。' +
      '不確定的地方直接說不確定，不要編造數字或來源。',
  );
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
  const images = opts.images ?? [];

  const userMsg: ChatMsg = {
    id: makeId(),
    role: 'user',
    text,
    images,
    sources: [],
    at: Date.now(),
  };
  set({
    messages: [...state.messages, userMsg],
    busy: true,
    error: '',
    stage: '準備中…',
    streaming: '',
    tps: 0,
    streamingVia: '',
  });
  await persist();

  if (!brain) {
    set({ busy: false, stage: '', error: '找不到可以用的大腦，先到「設定」加一組金鑰，或下載離線大腦。' });
    return;
  }

  if (brain.kind === 'local') {
    if (!isNative()) {
      const note: ChatMsg = {
        id: makeId(),
        role: 'assistant',
        text: '地端大腦要裝到手機才能跑（網頁預覽沒有原生層）。裝好之後，沒網路也能在這裡直接對話。',
        images: [],
        sources: [],
        at: Date.now(),
        via: '地端 · Gemma 4 E2B',
      };
      set({ messages: [...state.messages, note], busy: false, stage: '' });
      await persist();
      return;
    }
    const via = '地端 · Gemma 4 E2B' + (images.length > 0 ? '（看圖）' : '');
    set({ stage: '地端大腦準備中…', streamingVia: via });
    let handle: { remove: () => void } | null = null;
    try {
      handle = await LocalModel.addListener('llmToken', (d) => {
        set({ streaming: d.text, tps: d.tps });
      });
    } catch {
      handle = null;
    }
    try {
      const r = await LocalModel.localChat({
        text,
        system: buildSystem(settings, []),
        maxNumTokens: 4096,
        imageBase64: images.length > 0 ? stripDataUrl(images[0]) : '',
      });
      const tps = r.ms > 0 && r.tokens > 0 ? Math.round((r.tokens / (r.ms / 1000)) * 10) / 10 : 0;
      const aiMsg: ChatMsg = {
        id: makeId(),
        role: 'assistant',
        text: r.text,
        images: [],
        sources: [],
        at: Date.now(),
        via: via + '（' + (r.ms / 1000).toFixed(1) + ' 秒' + (tps > 0 ? ' · ' + tps + ' tok/s' : '') + '）',
      };
      set({ messages: [...state.messages, aiMsg], busy: false, stage: '', streaming: '', tps });
      await persist();
    } catch (e) {
      set({
        busy: false,
        stage: '',
        streaming: '',
        error: e instanceof Error ? e.message : '地端大腦沒有回應',
      });
    } finally {
      handle?.remove();
    }
    return;
  }

  const entry: KeyEntry = brain.key;
  abort = new AbortController();
  const signal = abort.signal;

  try {
    let sources: SearchHit[] = [];
    if (opts.useWeb) {
      set({ stage: '查網路…' });
      const hits = await webSearch(text, settings, 5);
      if (hits.length > 0) {
        set({ stage: '讀取網頁內容…' });
        sources = await enrichHits(hits, 900, 3);
      }
    }

    set({ stage: '思考中…', streamingVia: opts.via || '雲端 · ' + (entry.label || entry.model) });

    const history: ChatMessage[] = state.messages
      .filter((m) => !m.failed)
      .slice(-12)
      .map((m) => ({ role: m.role, content: m.text }));

    const res = await chat(entry, history, {
      systemPrompt: buildSystem(settings, sources),
      images,
      signal,
      onDelta: (acc, tps) => set({ streaming: acc, tps, stage: '回覆中…' }),
    });

    const aiMsg: ChatMsg = {
      id: makeId(),
      role: 'assistant',
      text: res.text,
      images: [],
      sources,
      at: Date.now(),
      via:
        opts.via ||
        '雲端 · ' +
          (entry.label || entry.model) +
          (res.tps ? '（' + res.tps + ' tok/s）' : ''),
    };
    set({
      messages: [...state.messages, aiMsg],
      busy: false,
      stage: '',
      streaming: '',
      tps: res.tps ?? 0,
    });
    await persist();
  } catch (e) {
    if (signal.aborted) {
      set({ busy: false, stage: '', streaming: '' });
      return;
    }
    set({ busy: false, stage: '', streaming: '', error: e instanceof Error ? e.message : '呼叫失敗' });
  } finally {
    abort = null;
  }
}

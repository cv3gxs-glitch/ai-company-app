import { useSyncExternalStore } from 'react';
import { Preferences } from '@capacitor/preferences';
import { chat, type ChatMessage } from './llm';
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
}

const STORAGE = 'ai_company_chat_v1';
const MAX_STORED = 80;

let state: ChatState = { messages: [], busy: false, stage: '', error: '', selectedKeyId: '' };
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
  /** auto＝照網路與設定決定；local／cloud 是這次明確指定 */
  mode?: 'auto' | 'local' | 'cloud';
  via?: string;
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

export async function sendMessage(entry: KeyEntry | null, settings: AppSettings, opts: SendOptions): Promise<void> {
  const text = opts.text.trim();
  if (!text || state.busy) return;
  if (!entry) {
    set({ error: '還沒設定可以用的模型，先到「設定」加一組模型與金鑰。' });
    return;
  }

  const userMsg: ChatMsg = {
    id: makeId(),
    role: 'user',
    text,
    images: opts.images ?? [],
    sources: [],
    at: Date.now(),
  };
  set({ messages: [...state.messages, userMsg], busy: true, error: '', stage: '準備中…' });
  await persist();

  const online = typeof navigator === 'undefined' ? true : navigator.onLine !== false;
  const mode = opts.mode && opts.mode !== 'auto' ? opts.mode : online ? 'cloud' : 'local';
  if (mode === 'local') {
    // 地端大腦在 0.8.0 接上；先明說，不要假裝回答
    const note: ChatMsg = {
      id: makeId(),
      role: 'assistant',
      text: online
        ? '這次指定用地端大腦，但地端大腦還沒接上（下一版會內建 Gemma 4 E2B）。要現在回答，請把「/離線」拿掉，或直接說「/雲端」。'
        : '目前沒有網路，而地端大腦還沒下載（下一版會內建 Gemma 4 E2B）。地端的去背、圖片分類、翻譯現在就能用。',
      images: [],
      sources: [],
      at: Date.now(),
      via: '地端 · 尚未接上',
    };
    set({ messages: [...state.messages, note], busy: false, stage: '' });
    await persist();
    return;
  }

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

    set({ stage: '思考中…' });

    const history: ChatMessage[] = state.messages
      .filter((m) => !m.failed)
      .slice(-12)
      .map((m) => ({ role: m.role, content: m.text }));

    const res = await chat(entry, history, {
      systemPrompt: buildSystem(settings, sources),
      images: opts.images,
      signal,
    });

    const aiMsg: ChatMsg = {
      id: makeId(),
      role: 'assistant',
      text: res.text,
      images: [],
      sources,
      at: Date.now(),
      via: opts.via || '雲端 · ' + (entry.label || '模型'),
    };
    set({ messages: [...state.messages, aiMsg], busy: false, stage: '' });
    await persist();
  } catch (e) {
    if (signal.aborted) {
      set({ busy: false, stage: '' });
      return;
    }
    set({ busy: false, stage: '', error: e instanceof Error ? e.message : '呼叫失敗' });
  } finally {
    abort = null;
  }
}

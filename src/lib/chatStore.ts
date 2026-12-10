import { useSyncExternalStore } from 'react';
import { Preferences } from '@capacitor/preferences';
import { chat, type ChatMessage } from './llm';
import { pickRelevant, loadFavorites } from './favorites';
import { webSearch, type SearchHit } from './web';
import type { AppSettings, KeyEntry } from './store';

export interface ChatMsg {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  /** dataURL 或 https 網址；使用者附的圖與 AI 生的圖都放這裡 */
  images: string[];
  sources: SearchHit[];
  citedTitles: string[];
  at: number;
  failed?: boolean;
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
  const slim = state.messages.slice(-MAX_STORED);
  await Preferences.set({ key: STORAGE, value: JSON.stringify(slim) });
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

/** 把外部工具（生圖、搜圖）得到的結果寫進對話串，让它跟一般對話一起留下來。 */
export function pushNote(text: string, images: string[] = [], sources: SearchHit[] = []): void {
  const msg: ChatMsg = {
    id: makeId(),
    role: 'assistant',
    text,
    images,
    sources,
    citedTitles: [],
    at: Date.now(),
  };
  set({ messages: [...state.messages, msg] });
  void persist();
}

export interface SendOptions {
  text: string;
  images?: string[];
  /** 這次要不要查網路（工具列按鈕或設定裡的預設） */
  useWeb?: boolean;
}

function buildSystem(settings: AppSettings, sources: SearchHit[], cited: { title: string; body: string }[]): string {
  const parts: string[] = [];
  if (settings.systemPrompt.trim()) parts.push(settings.systemPrompt.trim());
  parts.push(
    '你在 AI智能公司的手機 App 裡回答問題。用繁體中文、台灣用語，直接講重點，不要客套。' +
      '如果不確定就說不確定，不要自己編造數字或來源。',
  );
  if (cited.length > 0) {
    parts.push(
      '使用者收藏的資料如下，回答時優先採用；有引用就在句子後面標（收藏：標題）。\n\n' +
        cited.map((c, i) => '[' + (i + 1) + '] ' + c.title + '\n' + c.body.slice(0, 1200)).join('\n\n'),
    );
  }
  if (sources.length > 0) {
    parts.push(
      '以下是剛剛從網路上查到的資料，請整合進答案；用到哪一筆就在句子後面標（來源：標題）。\n\n' +
        sources
          .map((s, i) => '[' + (i + 1) + '] ' + s.title + '\n' + s.snippet + '\n' + s.url)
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
    citedTitles: [],
    at: Date.now(),
  };
  set({ messages: [...state.messages, userMsg], busy: true, error: '', stage: '準備中…' });
  await persist();

  abort = new AbortController();
  const signal = abort.signal;

  try {
    let sources: SearchHit[] = [];
    if (opts.useWeb) {
      set({ stage: '查網路…' });
      sources = await webSearch(text, settings);
    }

    const favorites = await loadFavorites();
    const relevant = pickRelevant(text, favorites, 2);

    set({ stage: '思考中…' });

    const history: ChatMessage[] = state.messages
      .filter((m) => !m.failed)
      .slice(-12)
      .map((m) => ({ role: m.role, content: m.text }));

    const res = await chat(entry, history, {
      systemPrompt: buildSystem(settings, sources, relevant.map((f) => ({ title: f.title, body: f.body }))),
      images: opts.images,
      signal,
    });

    const aiMsg: ChatMsg = {
      id: makeId(),
      role: 'assistant',
      text: res.text,
      images: [],
      sources,
      citedTitles: relevant.map((f) => f.title),
      at: Date.now(),
    };
    set({ messages: [...state.messages, aiMsg], busy: false, stage: '' });
    await persist();
  } catch (e) {
    if (signal.aborted) {
      set({ busy: false, stage: '' });
      return;
    }
    const message = e instanceof Error ? e.message : '呼叫失敗';
    set({ busy: false, stage: '', error: message });
  } finally {
    abort = null;
  }
}

/** 生圖：把結果直接寫回對話串（附下載鍵在畫面上）。 */
export async function appendGeneratedImage(url: string, prompt: string, via: string): Promise<void> {
  pushNote('這是我照「' + prompt + '」生的圖（' + via + '）。', [url]);
}

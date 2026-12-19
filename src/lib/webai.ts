import { registerPlugin, type PluginListenerHandle } from '@capacitor/core';

export type WebSite = 'chatgpt' | 'gemini';

export interface SiteInfo {
  id: WebSite;
  name: string;
  home: string;
}

export const SITES: SiteInfo[] = [
  { id: 'chatgpt', name: 'ChatGPT', home: 'chatgpt.com' },
  { id: 'gemini', name: 'Gemini', home: 'gemini.google.com' },
];

export interface ProgressEvent {
  requestId: string;
  site: WebSite;
  state: 'running' | 'sent' | 'done' | 'error';
  message?: string;
}

export interface ResultEvent {
  requestId: string;
  site: WebSite;
  text: string;
  /** 回答裡附的圖片網址（有的話） */
  images?: string[];
  /** 補充說明（例如生圖卻沒抓到圖時的原因） */
  note?: string;
  /** 圖片在網頁裡的原始網址（可拿來存原尺寸） */
  imageUrls?: string[];
}

export interface SiteState {
  url: string;
  ready: boolean;
  loggedIn: boolean;
  loginWall?: boolean;
}

/** 網站自己對話清單裡的一段（標題、網址） */
export interface HistoryItem {
  t: string;
  h: string;
}

export interface WebAIPlugin {
  prepare(options: { site: WebSite }): Promise<void>;
  show(options: { site: WebSite }): Promise<void>;
  hide(): Promise<void>;
  reset(options: { site: WebSite }): Promise<void>;
  logout(): Promise<void>;
  state(): Promise<{ sites: Record<string, SiteState> }>;
  setAttachment(options: {
    name: string;
    base64: string;
    mime?: string;
  }): Promise<{ ok: boolean; name?: string }>;
  clearAttachment(): Promise<void>;
  diagnose(options: { site: WebSite }): Promise<{ site: string; raw: string }>;
  /** 把網頁當下的畫面截成一張圖（卡片上的「帶回畫面」用） */
  snapshot(options: { site: WebSite }): Promise<{ dataUrl: string }>;
  /** 用原始網址把圖抓回手機（卡片上的「存原圖」用，原始尺寸） */
  saveRemote(options: { url: string; name?: string }): Promise<{ started: boolean }>;
  /** 存原尺寸：帶圖的網址，由原生端判斷要走直接下載或從頁面搬原檔 */
  savePage(options: { site: WebSite; url?: string; name?: string }): Promise<{ started: boolean }>;
  /** 讀這家網站自己的對話清單 */
  history(options: { site: WebSite }): Promise<{ site: string; items: HistoryItem[] }>;
  /** 切到某一段舊對話；之後送出的話會接著留在那段對話裡 */
  openConversation(options: { site: WebSite; url: string }): Promise<{ ok: boolean }>;
  ask(options: {
    text: string;
    requestId: string;
    only?: string;
    forceSingle?: boolean;
    image?: boolean;
    /** v0.50.96 背景模式：離屏 WebView＋前景服務，切 App／關螢幕繼續跑 */
    background?: boolean;
  }): Promise<{ started?: boolean; count?: number }>;
  addListener(
    eventName: 'progress',
    listener: (data: ProgressEvent) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'result',
    listener: (data: ResultEvent) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'ui',
    listener: (data: { closed?: boolean }) => void,
  ): Promise<PluginListenerHandle>;
}

export const WebAI = registerPlugin<WebAIPlugin>('WebAI');

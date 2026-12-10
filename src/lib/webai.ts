import { registerPlugin, type PluginListenerHandle } from '@capacitor/core';

export type WebSite = 'chatgpt' | 'gemini' | 'deepseek';

export interface SiteInfo {
  id: WebSite;
  name: string;
  home: string;
}

export const SITES: SiteInfo[] = [
  { id: 'chatgpt', name: 'ChatGPT', home: 'chatgpt.com' },
  { id: 'gemini', name: 'Gemini', home: 'gemini.google.com' },
  { id: 'deepseek', name: 'DeepSeek', home: 'chat.deepseek.com' },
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
}

export interface WebAIPlugin {
  prepare(options: { site: WebSite }): Promise<void>;
  show(options: { site: WebSite }): Promise<void>;
  hide(): Promise<void>;
  reset(options: { site: WebSite }): Promise<void>;
  ask(options: { text: string; requestId: string }): Promise<{ started?: boolean }>;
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

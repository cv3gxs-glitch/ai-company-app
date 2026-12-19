// 九語系：介面文字與 AI 回覆語言。中文原文當基準，其他語言查表；查不到就顯示中文。
import { useSyncExternalStore } from 'react';
import { Preferences } from '@capacitor/preferences';
import { zhHant } from './i18n/zh-Hant';
import { zhHans } from './i18n/zh-Hans';
import { en } from './i18n/en';
import { ja } from './i18n/ja';
import { ko } from './i18n/ko';
import { th } from './i18n/th';
import { vi } from './i18n/vi';
import { id } from './i18n/id';
import { zhHkOverrides } from './i18n/zh-HK';

export type Locale = 'zh-Hant' | 'zh-HK' | 'zh-Hans' | 'en' | 'ja' | 'ko' | 'th' | 'vi' | 'id';

export const LOCALES: Array<{ id: Locale; label: string; native: string }> = [
  { id: 'zh-Hant', label: '繁體中文', native: '繁體中文' },
  { id: 'zh-HK', label: '繁體中文（香港）', native: '繁體中文（香港）' },
  { id: 'zh-Hans', label: '简体中文', native: '简体中文' },
  { id: 'en', label: 'English', native: 'English' },
  { id: 'ja', label: '日本語', native: '日本語' },
  { id: 'ko', label: '한국어', native: '한국어' },
  { id: 'th', label: 'ไทย', native: 'ไทย' },
  { id: 'vi', label: 'Tiếng Việt', native: 'Tiếng Việt' },
  { id: 'id', label: 'Bahasa Indonesia', native: 'Bahasa Indonesia' },
];

/** 給 AI 看的語言名稱 */
const LANG_NAME: Record<Locale, string> = {
  'zh-Hant': 'Traditional Chinese (Taiwan wording)',
  'zh-HK': 'Traditional Chinese (Hong Kong wording)',
  'zh-Hans': 'Simplified Chinese',
  en: 'English',
  ja: 'Japanese',
  ko: 'Korean',
  th: 'Thai',
  vi: 'Vietnamese',
  id: 'Indonesian',
};

/** 即時聽譯與翻譯要翻成哪個語言（繁中與簡中分開，繁中才不會拿到簡體） */
export function translateTarget(l: Locale = current): string {
  if (l === 'zh-Hant' || l === 'zh-HK') return 'zh-Hant';
  if (l === 'zh-Hans') return 'zh-Hans';
  return l;
}

// 介面文字已由單一交錯表轉置成每語系一個模組（src/lib/i18n/*.ts），
// 這裡同步匯入組回查表，t() 行為與轉置前完全相同；之後要做懶載入再改這裡。
const TABLES: Record<Locale, Record<string, string>> = {
  'zh-Hant': zhHant,
  'zh-HK': zhHant,
  'zh-Hans': zhHans,
  en,
  ja,
  ko,
  th,
  vi,
  id,
};

const STORAGE = 'ai_company_locale_v1';

let current: Locale = 'zh-Hant';
const listeners = new Set<() => void>();

function detect(): Locale {
  const raw =
    (typeof navigator !== 'undefined' && (navigator.languages?.[0] || navigator.language)) || 'zh-Hant';
  const s = String(raw).toLowerCase();
  if (s.startsWith('zh')) {
    if (s.includes('hk') || s.includes('mo') || s.includes('hant-hk')) return 'zh-HK';
    if (s.includes('hant') || s.includes('tw')) return 'zh-Hant';
    if (s.includes('hans') || s.includes('cn') || s.includes('sg')) return 'zh-Hans';
    return 'zh-Hant';
  }
  if (s.startsWith('ja')) return 'ja';
  if (s.startsWith('ko')) return 'ko';
  if (s.startsWith('th')) return 'th';
  if (s.startsWith('vi')) return 'vi';
  if (s.startsWith('id') || s.startsWith('in')) return 'id';
  if (s.startsWith('en')) return 'en';
  return 'zh-Hant';
}

export async function initLocale(): Promise<void> {
  const { value } = await Preferences.get({ key: STORAGE });
  const saved = value as Locale | null;
  if (saved && LOCALES.some((l) => l.id === saved)) current = saved;
  else current = detect();
  if (typeof document !== 'undefined') document.documentElement.lang = current;
  listeners.forEach((l) => l());
}

export async function setLocale(l: Locale): Promise<void> {
  current = l;
  if (typeof document !== 'undefined') document.documentElement.lang = l;
  await Preferences.set({ key: STORAGE, value: l });
  listeners.forEach((fn) => fn());
}

export function getLocale(): Locale {
  return current;
}

export function useLocale(): Locale {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    getLocale,
    getLocale,
  );
}

export function t(key: string, vars?: Record<string, string | number>): string {
  let s: string;
  if (current === 'zh-HK' && Object.prototype.hasOwnProperty.call(zhHkOverrides, key)) {
    s = zhHkOverrides[key];
  } else {
    const table = TABLES[current];
    // 目前語系缺 key 時退回繁中原文，不要直接顯示 key 名
    s = Object.prototype.hasOwnProperty.call(table, key)
      ? table[key]
      : Object.prototype.hasOwnProperty.call(zhHant, key)
        ? zhHant[key]
        : key;
  }
  if (!vars) return s;
  return s.replace(/\{(\w+)\}/g, (_, k: string) => String(vars[k] ?? ''));
}

/** 給 AI 的語言指示：所有回覆都用介面語言 */
export function replyLanguagePrompt(): string {
  const name = LANG_NAME[current];
  return (
    'Reply language: always answer in ' +
    name +
    '. The interface language is ' +
    name +
    '; follow it unless the user explicitly asks for another language.'
  );
}

export function localeName(l: Locale = current): string {
  return LANG_NAME[l];
}

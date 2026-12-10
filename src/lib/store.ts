import { Preferences } from '@capacitor/preferences';

export interface KeyEntry {
  id: string;
  label: string;
  provider: 'agnes' | 'gemini' | 'groq' | 'nvidia' | 'custom';
  model: string;
  baseUrl: string;
  apiKey: string;
  createdAt: number;
}

export const PROVIDER_PRESETS: Record<
  Exclude<KeyEntry['provider'], 'custom'>,
  { name: string; baseUrl: string; model: string }
> = {
  agnes: { name: 'Agnes', baseUrl: 'https://api.agnes.ai/v1', model: 'agnes-3.0-flash' },
  gemini: {
    name: 'Gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    model: 'gemini-2.5-flash',
  },
  groq: { name: 'Groq', baseUrl: 'https://api.groq.com/openai/v1', model: 'llama-3.3-70b-versatile' },
  nvidia: { name: 'NVIDIA', baseUrl: 'https://integrate.api.nvidia.com/v1', model: 'nvidia/nemotron-3.5-lightning' },
};

const KEYS_STORAGE = 'ai_company_keys_v1';

function makeId(): string {
  return 'k_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
}

export async function loadKeys(): Promise<KeyEntry[]> {
  const { value } = await Preferences.get({ key: KEYS_STORAGE });
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? (parsed as KeyEntry[]) : [];
  } catch {
    return [];
  }
}

export async function saveKeys(keys: KeyEntry[]): Promise<void> {
  await Preferences.set({ key: KEYS_STORAGE, value: JSON.stringify(keys) });
}

export function newKeyEntry(provider: KeyEntry['provider']): KeyEntry {
  const preset = provider === 'custom' ? null : PROVIDER_PRESETS[provider];
  return {
    id: makeId(),
    label: preset ? preset.name : '自訂模型',
    provider,
    model: preset ? preset.model : '',
    baseUrl: preset ? preset.baseUrl : '',
    apiKey: '',
    createdAt: Date.now(),
  };
}

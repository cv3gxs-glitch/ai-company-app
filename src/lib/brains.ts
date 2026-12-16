import { keyVision, type AppSettings, type KeyEntry } from './store';
import type { LocalModelId } from './native';

/** 這次要交給誰回答 */
export type Brain =
  | { kind: 'local'; model?: LocalModelId }
  | { kind: 'cloud'; key: KeyEntry };

export interface PickOptions {
  keys: KeyEntry[];
  settings: AppSettings;
  online: boolean;
  /** 這句話有附圖，需要看圖能力 */
  needsImage: boolean;
  /** 'auto'、'local' 或 'key:<金鑰 id>' */
  manual: string;
}

export interface PickResult {
  brain: Brain | null;
  /** 為什麼挑這個（顯示給使用者看的一句話） */
  reason: string;
}

function orderedKeys(keys: KeyEntry[], settings: AppSettings): KeyEntry[] {
  const order = settings.brainOrder ?? [];
  const byId = new Map(keys.map((k) => [k.id, k]));
  const out: KeyEntry[] = [];
  for (const id of order) {
    const k = byId.get(id);
    if (k) {
      out.push(k);
      byId.delete(id);
    }
  }
  for (const k of keys) {
    if (byId.has(k.id)) out.push(k);
  }
  return out;
}

function usable(k: KeyEntry): boolean {
  return !!k.apiKey && !!k.baseUrl && !!k.model;
}

/**
 * 「自動」：沒網路一定走地端；有附圖先找能看圖的雲端，沒有才交給地端大腦；
 * 一般問題照設定的優先順序，第一個可用的就上。
 */
export function pickBrain(opts: PickOptions): PickResult {
  const { keys, settings, online, needsImage, manual } = opts;

  if (manual === 'local') {
    return { brain: { kind: 'local' }, reason: '你指定用地端大腦' };
  }
  if (manual.startsWith('key:')) {
    const key = keys.find((k) => k.id === manual.slice(4));
    if (key && usable(key)) {
      if (needsImage && !keyVision(key) && settings.imageLocalFallback) {
        return { brain: { kind: 'local' }, reason: key.label + ' 不看圖，改用地端大腦看' };
      }
      return { brain: { kind: 'cloud', key }, reason: '你指定用 ' + key.label };
    }
  }

  if (!online) {
    return { brain: { kind: 'local' }, reason: '目前沒有網路，改用地端大腦' };
  }

  const ordered = orderedKeys(keys, settings).filter(usable);

  if (needsImage) {
    const seeing = ordered.find((k) => keyVision(k));
    if (seeing) return { brain: { kind: 'cloud', key: seeing }, reason: seeing.label + ' 能看圖' };
    if (settings.imageLocalFallback) {
      return { brain: { kind: 'local' }, reason: '雲端模型都不看圖，交給地端大腦看' };
    }
    return { brain: null, reason: '目前的雲端模型都不支援看圖，請到設定打開「交給地端大腦」' };
  }

  if (ordered.length > 0) {
    return { brain: { kind: 'cloud', key: ordered[0] }, reason: '照優先順序用 ' + ordered[0].label };
  }
  return { brain: { kind: 'local' }, reason: '沒有可用的雲端金鑰，改用地端大腦' };
}

/**
 * 寫程式／修編譯時模型的適合度分數（越高越適合）。
 * 依供應商與模型名稱粗略估算，只用在「自動」挑 CEO 寫程式的模型：
 * 先看模型名稱（coding 強的型號加分），再看供應商；Agnes 一般對話夠用，寫程式排後面。
 */
export function codingScore(k: KeyEntry): number {
  const provider = (k.provider || '').toLowerCase();
  const model = (k.model || '').toLowerCase();
  let score = 0;
  if (/claude|anthropic/.test(model)) score += 95;
  else if (/gpt-5|gpt-4\.1|o3|o4|codex/.test(model)) score += 92;
  else if (/gemini.*(pro|2\.5|3)/.test(model)) score += 88;
  else if (/deepseek/.test(model)) score += 86;
  else if (/grok/.test(model)) score += 76;
  else if (/qwen|coder|code/.test(model)) score += 80;
  else if (/command/.test(model)) score += 34;
  else if (/nemotron|gpt-oss/.test(model)) score += 52;
  else if (/agnes/.test(model)) score += 42;
  switch (provider) {
    case 'anthropic':
      score = Math.max(score, 95);
      break;
    case 'openai':
      score = Math.max(score, 92);
      break;
    case 'gemini':
      score = Math.max(score, 86);
      break;
    case 'deepseek':
      score = Math.max(score, 86);
      break;
    case 'openrouter':
      score = Math.max(score, 84);
      break;
    case 'xai':
      score = Math.max(score, 76);
      break;
    case 'agnes':
      score = Math.max(score, 42);
      break;
    case 'groq':
      score = Math.max(score, 50);
      break;
    case 'nvidia':
      score = Math.max(score, 48);
      break;
    case 'cohere':
      score = Math.max(score, 34);
      break;
    case 'custom':
      score = Math.max(score, 60);
      break;
    default:
      break;
  }
  return score;
}

/** 設定頁的排序清單：地端大腦＋每個有金鑰的模型 */
export function brainList(keys: KeyEntry[], settings: AppSettings): Array<{ id: string; label: string }> {
  const ordered = orderedKeys(keys, settings).filter(usable);
  return [
    ...ordered.map((k) => ({ id: k.id, label: '雲端 · ' + (k.label || k.model) })),
    { id: 'local', label: '地端 · Gemma 4 E2B' },
  ];
}

import { isCodingOnlyKey, isNonTextKey, keyPurposes, keyVision, type AppSettings, type KeyEntry } from './store';
import { isRoutableKey, paidIsolatedMessage } from './paidModelCore';
import { modelStats, modelStatsKey } from './perf';
import { capabilityPriorForModel, rankCandidates } from './modelRouter';
import { healthRecordFor } from './failureLearningCore';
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
  /** 估計 prompt token 數：Groq 等 TPM 預算判斷用（大 prompt 跳過、短任務優先） */
  estimatedPromptTokens?: number;
}

export interface PickResult {
  brain: Brain | null;
  /** 為什麼挑這個（顯示給使用者看的一句話） */
  reason: string;
}

interface OrderedBrainItem {
  id: string;
  kind: 'cloud' | 'local';
  key?: KeyEntry;
}

function usable(k: KeyEntry): boolean {
  return isRoutableKey(k);
}

function inCooldown(k: KeyEntry): boolean {
  const until = modelStats(modelStatsKey(k.provider, k.model), k.label || k.model).cooldownUntil;
  return !!until && until > Date.now();
}

/** 照設定的大腦優先順序排：地端 'local' 也參與排序，不再固定塞在最後。 */
function orderedBrainItems(keys: KeyEntry[], settings: AppSettings, estimatedPromptTokens?: number): OrderedBrainItem[] {
  const order = settings.brainOrder ?? [];
  // 手動排序也照樣跳過付費隔離與非文字模型（v0.50.88 單一可路由規則）
  const available = keys.filter((k) => usable(k) && !isCodingOnlyKey(k) && !isNonTextKey(k));
  // 使用者沒手動排優先順序：交給統一 ModelRouter 依路由偏好評分
  // （速度／均衡／品質；手動排序存在時完全照手動順序，偏好不覆蓋）
  if (order.length === 0) {
    const ranked = rankCandidates(
      available.map((k, i) => ({
        id: `${k.provider || ''}:${k.model || ''}`,
        provider: k.provider,
        model: k.model,
        label: k.label,
        vision: keyVision(k),
        purposes: keyPurposes(k),
        reserve: k.roster === 'reserve',
        paidIsolated: !!k.paidIsolated,
        quarantine: !!k.quarantine || !!k.demoted || !!healthRecordFor(k.provider, k.model)?.demoted,
        healthScore: healthRecordFor(k.provider, k.model)?.score ?? null,
        capabilityScore: capabilityPriorForModel(k.provider, k.model),
        priority: i,
        stats: modelStats(modelStatsKey(k.provider, k.model), k.label || k.model),
      })),
      { kind: 'chat', estimatedPromptTokens },
      { preference: settings.routingPreference ?? 'balanced' },
    );
    const byId = new Map(available.map((k) => [`${k.provider || ''}:${k.model || ''}`, k]));
    const sorted = ranked
      .map((r) => byId.get(r.candidate.id))
      .filter((k): k is KeyEntry => !!k);
    // 同 provider+model 多把金鑰時 id 會重複，補回漏掉的，維持原相對順序
    for (const k of available) if (!sorted.includes(k)) sorted.push(k);
    available.length = 0;
    available.push(...sorted);
  }
  const byId = new Map(available.map((k) => [k.id, k]));
  const out: OrderedBrainItem[] = [];
  const seen = new Set<string>();
  let localAdded = false;
  for (const id of order) {
    if (id === 'local') {
      if (!localAdded) {
        out.push({ id: 'local', kind: 'local' });
        localAdded = true;
      }
      continue;
    }
    const k = byId.get(id);
    if (k && !seen.has(id)) {
      out.push({ id: k.id, kind: 'cloud', key: k });
      seen.add(id);
    }
  }
  for (const k of available) {
    if (!seen.has(k.id)) {
      out.push({ id: k.id, kind: 'cloud', key: k });
      seen.add(k.id);
    }
  }
  if (!localAdded) out.push({ id: 'local', kind: 'local' });
  // 冷卻中的雲端大腦排到最後（手動排序也跳過冷卻，v0.50.88）：
  // 前面有能用的就先用能用的，全部冷卻時仍保留在清單尾端當最後手段
  const ready = out.filter((it) => it.kind === 'local' || !it.key || !inCooldown(it.key));
  const cooled = out.filter((it) => it.kind === 'cloud' && it.key && inCooldown(it.key));
  return [...ready, ...cooled];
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
    // 手動指定到付費隔離模型：不試用、不偷換別顆，誠實說明（v0.50.88）
    if (key && key.paidIsolated) {
      return { brain: null, reason: paidIsolatedMessage(key) };
    }
    // 使用者手動指定覆蓋用途標籤：就算指定寫程式專用模型也照用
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

  const items = orderedBrainItems(keys, settings, opts.estimatedPromptTokens);

  if (needsImage) {
    const seeingItem = items.find((it) => it.kind === 'cloud' && it.key && keyVision(it.key));
    if (seeingItem?.key) {
      return { brain: { kind: 'cloud', key: seeingItem.key }, reason: seeingItem.key.label + ' 能看圖' };
    }
    if (settings.imageLocalFallback) {
      return { brain: { kind: 'local' }, reason: '雲端模型都不看圖，交給地端大腦看' };
    }
    return { brain: null, reason: '目前的雲端模型都不支援看圖，請到設定打開「交給地端大腦」' };
  }

  const first = items[0];
  if (first?.kind === 'cloud' && first.key) {
    return { brain: { kind: 'cloud', key: first.key }, reason: '照優先順序用 ' + first.key.label };
  }
  if (first?.kind === 'local') {
    return { brain: { kind: 'local' }, reason: '照優先順序用地端大腦' };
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
  else if (/north-mini-code/.test(model)) score += 92;
  else if (/qwen|coder|code/.test(model)) score += 80;
  else if (/command/.test(model)) score += 34;
  else if (/nemotron|gpt-oss/.test(model)) score += 52;
  else if (/agnes/.test(model)) score += 42;
  // provider 已 toLowerCase：'cohereCode' 執行期是 'coherecode'，switch 的 case 對不到，
  // 沒填模型名稱時在這裡補（預設模型 north-mini-code-1.0，寫程式強）
  if ((provider as string) === 'coherecode' && !/north-mini-code|command/.test(model)) {
    score = Math.max(score, 92);
  }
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
    case 'cohereCode':
      // Cohere 兩顆模型分開看 model id（v0.50.65）：north-mini-code-1.0 寫程式強，
      // command 家族（command-a-plus-05-2026 等）一般用途、寫程式弱；
      // 不因掛在 cohereCode 條目下就把 command 當寫程式專家。
      if (/north-mini-code/.test(model)) score = Math.max(score, 92);
      else if (/command/.test(model)) score = Math.max(score, 34);
      // provider 已 toLowerCase，執行期是 'coherecode'（型別仍是 ProviderId 聯集）
      else score = Math.max(score, (provider as string) === 'coherecode' ? 92 : 34);
      break;
    case 'custom':
      score = Math.max(score, 60);
      break;
    default:
      break;
  }
  return score;
}

/** 設定頁的排序清單：照實際的大腦優先順序顯示，地端也在其中可上下調整 */
export function brainList(keys: KeyEntry[], settings: AppSettings): Array<{ id: string; label: string }> {
  return orderedBrainItems(keys, settings).map((it) =>
    it.kind === 'local'
      ? { id: 'local', label: '地端 · Gemma 4 E2B' }
      : { id: it.id, label: '雲端 · ' + (it.key?.label || it.key?.model || '') },
  );
}

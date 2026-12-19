import { keyVision, type AppSettings, type KeyEntry } from './store';
import { isRoutableKey, paidIsolatedMessage } from './paidModelCore';
import { rankKeys, routableTextKeys } from './routeCandidate';
import type { LocalModelId } from './native';
import { isBrainOrderEligible } from './brainOrderCore';
import { loadVerifyStore } from './modelVerifyCore';
import { capabilityPriorForModel } from './modelRouter';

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

/** 照設定的大腦優先順序排：地端 'local' 也參與排序，不再固定塞在最後。
 * 雲端順序一律走 rankKeys（單一候選組裝）：手動排序照 brainOrder、
 * 沒手動排依路由偏好；eligible 在前，不合格（冷卻/超 TPM/備援/用途不符）
 * 排到地端之後當最後手段。 */
function orderedBrainItems(
  keys: KeyEntry[],
  settings: AppSettings,
  estimatedPromptTokens?: number,
  needsImage = false,
  forList = false,
): Array<OrderedBrainItem & { eligible: boolean }> {
  const order = settings.brainOrder ?? [];
  const available = routableTextKeys(keys);
  const ranked = rankKeys(
    available,
    { kind: 'chat', needsVision: needsImage, estimatedPromptTokens },
    order.length > 0
      ? { ordering: 'priority', brainOrder: order, prefiltered: true }
      : { preference: settings.routingPreference ?? 'balanced', prefiltered: true },
  );
  const eligibleById = new Map(ranked.map((x) => [x.key.id, x.ranked.eligible]));
  const sorted = forList ? available : ranked.map((x) => x.key);
  const byId = new Map(sorted.map((k) => [k.id, k]));
  const out: Array<OrderedBrainItem & { eligible: boolean }> = [];
  const seen = new Set<string>();
  let localAdded = false;
  const pushLocal = () => {
    if (!localAdded) {
      out.push({ id: 'local', kind: 'local', eligible: true });
      localAdded = true;
    }
  };
  for (const id of order) {
    if (id === 'local') {
      pushLocal();
      continue;
    }
    const k = byId.get(id);
    if (k && !seen.has(id)) {
      out.push({ id: k.id, kind: 'cloud', key: k, eligible: !!eligibleById.get(k.id) });
      seen.add(id);
    }
  }
  for (const k of sorted) {
    if (!seen.has(k.id)) {
      out.push({ id: k.id, kind: 'cloud', key: k, eligible: !!eligibleById.get(k.id) });
      seen.add(k.id);
    }
  }
  pushLocal();
  if (forList) return out;
  // 不合格雲端排到最後（地端位置不動）：前面有能用的先用能用的
  const ready = out.filter((it) => it.kind === 'local' || it.eligible);
  const rest = out.filter((it) => it.kind === 'cloud' && !it.eligible);
  return [...ready, ...rest];
}

/**
 * 聊天 fallback chain（v0.50.92）：第一顆失敗（還沒串流出字）自動換下一顆
 * eligible 雲端；手動指定只回那一顆（不偷換）、離線/地端只回地端。
 */
export function brainChain(opts: PickOptions): Brain[] {
  const { keys, settings, online, needsImage, manual } = opts;
  if (manual === 'local' || !online) return [{ kind: 'local' }];
  if (manual.startsWith('key:')) {
    const key = keys.find((k) => k.id === manual.slice(4));
    if (!key || key.paidIsolated || !usable(key)) return [];
    if (needsImage && !keyVision(key) && settings.imageLocalFallback) return [{ kind: 'local' }];
    return [{ kind: 'cloud', key }];
  }
  const items = orderedBrainItems(keys, settings, opts.estimatedPromptTokens, needsImage);
  const chain: Brain[] = [];
  for (const it of items) {
    if (it.kind === 'local') {
      // 地端在手動順序裡排前面就先用地端；排後面當雲端全失敗的最後手段
      chain.push({ kind: 'local' });
    } else if (it.key && it.eligible) {
      chain.push({ kind: 'cloud', key: it.key });
    }
  }
  return chain.length ? chain : [{ kind: 'local' }];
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

  const items = orderedBrainItems(keys, settings, opts.estimatedPromptTokens, needsImage);

  if (needsImage) {
    const seeingItem = items.find((it) => it.kind === 'cloud' && it.key && it.eligible && keyVision(it.key));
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
      // Cohere 兩顆模型分開看 model id：north-mini-code 寫程式強、command 弱
      if (/north-mini-code/.test(model)) score = Math.max(score, 92);
      else score = Math.max(score, 34);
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
export function brainList(
  keys: KeyEntry[],
  settings: AppSettings,
): Array<{ id: string; label: string; verified: boolean }> {
  // 清單跟著驗證結果走（v0.50.99）：只顯示已驗證免費的主力一般模型＋地端；
  // 翻譯/aya/vision/舊版/未驗證不再出現在「自動挑模型」清單裡。
  // 手動排序只決定合資格者先後，新驗證通過者依能力分排在後面。
  const byKey = loadVerifyStore().byKey;
  const order = settings.brainOrder ?? [];
  const eligible = keys
    .filter((k) => isBrainOrderEligible(k, byKey))
    .sort((a, b) => {
      const ia = order.indexOf(a.id);
      const ib = order.indexOf(b.id);
      if (ia >= 0 || ib >= 0) {
        if (ia < 0) return 1;
        if (ib < 0) return -1;
        return ia - ib;
      }
      return capabilityPriorForModel(b.provider, b.model) - capabilityPriorForModel(a.provider, a.model);
    });
  const out: Array<{ id: string; label: string; verified: boolean }> = eligible.map((k) => ({
    id: k.id,
    label: '雲端 · ' + (k.label || k.model || ''),
    verified: true,
  }));
  const localIdx = order.indexOf('local');
  const localItem = { id: 'local', label: '地端 · Gemma 4 E2B', verified: false };
  if (localIdx >= 0) {
    // 地端位置照手動排序裡它前面有幾顆合資格雲端
    const before = order.slice(0, localIdx).filter((id) => eligible.some((k) => k.id === id)).length;
    out.splice(Math.min(before, out.length), 0, localItem);
  } else {
    out.push(localItem);
  }
  return out;
}

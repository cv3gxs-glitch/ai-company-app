// 模型自動迭代純邏輯（v0.50.66）：清單解析/合併/晉升判定。
// 不 import 任何有副作用的模組，Node runtime test 可直接載入。
import { purposesForModel } from './modelRouter.ts';
import type { KeyEntry } from './store.ts';
import { canonicalProviderId, dedupeKeyEntries, normalizeEndpoint } from './keyDedupeCore.ts';
import { classifyDiscoveredModel } from './paidModelCore.ts';

export { canonicalProviderId, dedupeKeyEntries };

export interface DiscoveredModel {
  id: string;
  free?: boolean;
}

export const MAX_AUTO_PER_PROVIDER = 30; // 含備援庫；主力上限 6 由 eliteRosterCore 管
export const MISS_LIMIT = 3;

function keyVisionOf(k: KeyEntry): boolean {
  return typeof k.vision === 'boolean' ? k.vision : false;
}

// ---------------------------------------------------------------------------
// Provider 模型清單解析（各家格式不同）
// ---------------------------------------------------------------------------

/** 解析各 provider 的模型清單回應；認不得的格式回空陣列（呼叫端保留內建清單） */
export function parseModelList(provider: string, json: unknown): DiscoveredModel[] {
  if (!json || typeof json !== 'object') return [];
  const root = json as Record<string, unknown>;
  const out: DiscoveredModel[] = [];
  const push = (id: unknown, free?: boolean) => {
    if (typeof id !== 'string') return;
    const clean = id.trim().replace(/^models\//, '');
    if (clean) out.push(free === undefined ? { id: clean } : { id: clean, free });
  };
  // OpenAI 相容：{ data: [{ id, pricing? }] }（Groq/NVIDIA/OpenAI/DeepSeek/xAI/
  // OpenRouter/Anthropic/Gemini OpenAI 相容端點/Agnes/Cohere compatibility）
  if (Array.isArray(root.data)) {
    for (const item of root.data as Array<Record<string, unknown>>) {
      if (!item || typeof item !== 'object') continue;
      // Gemini 原生格式 { models: [...] } 在下面；這裡也容忍 name 欄位
      const pricing = item.pricing as Record<string, unknown> | undefined;
      const free =
        typeof item.id === 'string' && item.id.endsWith(':free')
          ? true
          : pricing
            ? Number(pricing.prompt ?? 1) === 0 && Number(pricing.completion ?? 1) === 0
            : undefined;
      push(item.id ?? item.name, free);
    }
  }
  // Gemini 原生：{ models: [{ name: 'models/gemini-...', supportedGenerationMethods }] }
  // Cohere 原生：{ models: [{ name, endpoints }] }
  if (Array.isArray(root.models)) {
    for (const item of root.models as Array<Record<string, unknown>>) {
      if (!item || typeof item !== 'object') continue;
      const methods = item.supportedGenerationMethods;
      if (Array.isArray(methods) && !methods.includes('generateContent')) continue;
      const endpoints = item.endpoints;
      if (Array.isArray(endpoints) && endpoints.length && !endpoints.includes('chat')) continue;
      push(item.name ?? item.id);
    }
  }
  // Cloudflare：{ result: [{ name: '@cf/...', task: { name } }] }
  if (Array.isArray(root.result)) {
    for (const item of root.result as Array<Record<string, unknown>>) {
      if (!item || typeof item !== 'object') continue;
      const task = item.task as Record<string, unknown> | undefined;
      if (task?.name && !/text generation/i.test(String(task.name))) continue;
      push(item.name ?? item.id);
    }
  }
  // 去重（保留 free 標記）
  const seen = new Map<string, DiscoveredModel>();
  for (const m of out) {
    const prev = seen.get(m.id);
    if (!prev || (m.free && !prev.free)) seen.set(m.id, m);
  }
  return [...seen.values()];
}

/** 模型清單端點：多數是 baseUrl + /models，少數要特例 */
export function modelsEndpoint(entry: KeyEntry): string {
  const base = (entry.baseUrl || '').replace(/\/+$/, '');
  if (!base) return '';
  if (entry.provider === 'cloudflare') {
    // baseUrl 是 .../accounts/<id>/ai/v1，清單在 .../ai/models/search
    return base.replace(/\/v1$/, '') + '/models/search?per_page=100';
  }
  if (entry.provider === 'cohere' || entry.provider === 'cohereCode') {
    // compatibility 端點的 /models 不一定有；原生 /v1/models 有 endpoints 標記
    try {
      return new URL(base).origin + '/v1/models?page_size=100';
    } catch {
      return base + '/models';
    }
  }
  return base + '/models';
}

export function modelsHeaders(entry: KeyEntry): Record<string, string> {
  if (entry.provider === 'anthropic') {
    return {
      'x-api-key': entry.apiKey,
      'anthropic-version': '2023-06-01',
      'anthropic-dangerous-direct-browser-access': 'true',
    };
  }
  return { Authorization: 'Bearer ' + entry.apiKey };
}

// ---------------------------------------------------------------------------
// 合併邏輯（純函式）
// ---------------------------------------------------------------------------

function hashId(text: string): string {
  let h = 0;
  for (let i = 0; i < text.length; i++) h = ((h << 5) - h + text.charCodeAt(i)) | 0;
  return Math.abs(h).toString(36);
}

/** 自動加入的挑選分數：免費、用途廣、名字像主力模型者優先 */
export function discoveredScore(provider: string, m: DiscoveredModel): number {
  const purposes = purposesForModel(provider, m.id);
  if (!purposes.length) return -Infinity; // 非文字模型不加
  let score = purposes.length * 10;
  if (m.free) score += 50;
  const id = m.id.toLowerCase();
  if (/flash|mini|lite|turbo|instant|haiku|small/.test(id)) score += 8;
  if (/pro|opus|sonnet|large|120b|235b|405b/.test(id)) score += 6;
  if (/preview|experimental|beta|alpha/.test(id)) score -= 15;
  if (/20\d\d[-_]?\d\d/.test(id)) score += 4; // 帶日期的新版次
  return score;
}

export interface MergeResult {
  keys: KeyEntry[];
  added: string[];
  removed: string[];
  demoted: string[];
  /** v0.50.83 新隔離的付費/未知價格模型（不試用、不路由） */
  paidIsolated: string[];
}

/**
 * 把一家 provider 的最新清單合併進 keys（純函式）。
 * source 是該 provider 的代表條目（共用金鑰/端點）；protectedIds
 * （釘選/手動排序/CEO 指定）永不移除或降權。
 */
export function mergeDiscovered(
  keys: KeyEntry[],
  source: KeyEntry,
  discovered: DiscoveredModel[],
  now: number,
  protectedIds: Set<string> = new Set(),
  preset?: { name: string; model: string },
): MergeResult {
  const added: string[] = [];
  const removed: string[] = [];
  const demoted: string[] = [];
  const paidIsolated: string[] = [];
  if (!discovered.length) return { keys, added, removed, demoted, paidIsolated };

  const provider = canonicalProviderId(source.provider);
  const discoveredIds = new Set(discovered.map((m) => m.id));
  // canonical provider＋端點相同視為同一家（cohere/cohereCode 合併同步一次）
  const sameProvider = (k: KeyEntry) =>
    canonicalProviderId(k.provider) === provider &&
    normalizeEndpoint(k.baseUrl) === normalizeEndpoint(source.baseUrl);
  const existingModels = new Set(keys.filter(sameProvider).map((k) => k.model));

  // 1) 既有條目：還在清單就更新 lastSeen/清 miss；autoManaged 不見了就降權計 miss
  let next: KeyEntry[] = [];
  for (const k of keys) {
    if (!sameProvider(k) || !k.model) {
      next.push(k);
      continue;
    }
    if (discoveredIds.has(k.model)) {
      const disc = discovered.find((m) => m.id === k.model);
      const verdict = classifyDiscoveredModel(provider, k.model, disc?.free);
      if (verdict.verdict !== 'free' && !k.paidIsolated) {
        if (k.manualModel || protectedIds.has(k.id)) {
          // 手動/釘選保留可用，只標警告
          next.push({ ...k, paidWarning: true, paidReason: verdict.reason });
        } else {
          paidIsolated.push(k.model);
          next.push({ ...k, paidIsolated: true, paidReason: verdict.reason, quarantine: false, lastSeenAt: now, missCount: 0 });
        }
        continue;
      }
      if (verdict.verdict === 'free' && k.paidIsolated && k.autoManaged) {
        // 後來變免費（價格歸零/加 :free）：解除隔離回隔離試用
        next.push({ ...k, paidIsolated: undefined, paidReason: undefined, quarantine: true, lastSeenAt: now, missCount: 0, demoted: false });
        continue;
      }
      next.push(
        k.autoManaged ? { ...k, lastSeenAt: now, missCount: 0, demoted: false } : k,
      );
      continue;
    }
    // 不在清單：只有 autoManaged 且未受保護才處理，手動/釘選一律保留
    if (!k.autoManaged || k.manualModel || protectedIds.has(k.id)) {
      next.push(k);
      continue;
    }
    const miss = (k.missCount ?? 0) + 1;
    if (miss >= MISS_LIMIT) {
      removed.push(k.model);
      continue;
    }
    demoted.push(k.model);
    next.push({ ...k, missCount: miss, demoted: true, quarantine: true });
  }

  // 2) 新模型：只有判定免費的才加入隔離試用；付費/未知價格直接隔離、不試用
  const presetModel = preset?.model ?? '';
  const fresh = discovered.filter((m) => !existingModels.has(m.id));
  const paidFresh = fresh.filter(
    (m) => classifyDiscoveredModel(provider, m.id, m.free).verdict !== 'free' && m.id !== presetModel,
  );
  const paidRoom = Math.max(0, 40 - next.filter((k) => sameProvider(k) && k.paidIsolated).length);
  for (const m of paidFresh.slice(0, paidRoom)) {
    if (!purposesForModel(provider, m.id).length) continue;
    const verdict = classifyDiscoveredModel(provider, m.id, m.free);
    const entry: KeyEntry = {
      id: 'auto_' + provider + '_' + hashId((provider === 'custom' ? source.baseUrl + ':' : '') + m.id),
      label: (preset?.name ?? source.label ?? provider) + ' · ' + m.id.split('/').pop(),
      provider: provider as KeyEntry['provider'],
      model: m.id,
      baseUrl: source.baseUrl,
      accountId: source.accountId || '',
      apiKey: source.apiKey,
      createdAt: now,
      vision: keyVisionOf(source),
      image: false,
      autoManaged: true,
      paidIsolated: true,
      paidReason: verdict.reason,
      discoveredAt: now,
      lastSeenAt: now,
      missCount: 0,
    };
    if (next.some((k) => k.id === entry.id)) continue;
    next = [...next, entry];
    paidIsolated.push(m.id);
  }
  const autoCount = next.filter((k) => sameProvider(k) && k.autoManaged && !k.paidIsolated).length;
  const room = Math.max(0, MAX_AUTO_PER_PROVIDER - autoCount);
  if (room > 0) {
    const candidates = fresh
      .filter((m) => classifyDiscoveredModel(provider, m.id, m.free).verdict === 'free' || m.id === presetModel)
      .map((m) => ({ m, score: discoveredScore(provider, m) + (m.id === presetModel ? 100 : 0) }))
      .filter((x) => x.score > -Infinity)
      .sort((a, b) => b.score - a.score)
      .slice(0, room);
    const presetName = preset?.name ?? source.label;
    for (const { m } of candidates) {
      const entry: KeyEntry = {
        id: 'auto_' + provider + '_' + hashId((provider === 'custom' ? source.baseUrl + ':' : '') + m.id),
        label: (presetName || provider) + ' · ' + m.id.split('/').pop(),
        provider: provider as KeyEntry['provider'],
        model: m.id,
        baseUrl: source.baseUrl,
        accountId: source.accountId || '',
        apiKey: source.apiKey,
        createdAt: now,
        vision: keyVisionOf(source),
        image: false,
        autoManaged: true,
        quarantine: true,
        discoveredAt: now,
        lastSeenAt: now,
        missCount: 0,
      };
      if (next.some((k) => k.id === entry.id)) continue;
      next = [...next, entry];
      added.push(m.id);
    }
  }
  const deduped = dedupeKeyEntries(next, protectedIds);
  return { keys: deduped.keys, added, removed, demoted, paidIsolated };
}

/** 隔離晉升判定：成功次數夠且成功率不差就解除隔離 */
export function shouldPromote(successCount: number, failureCount: number): boolean {
  const total = successCount + failureCount;
  return successCount >= 3 && total > 0 && successCount / total >= 0.6;
}


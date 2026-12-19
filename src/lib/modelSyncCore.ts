// 模型自動迭代純邏輯（v0.50.66）：清單解析/合併/晉升判定。
// 不 import 任何有副作用的模組，Node runtime test 可直接載入。
import { purposesForModel } from './modelRouter.ts';
import type { KeyEntry } from './store.ts';
import { canonicalProviderId, dedupeKeyEntries, entryGroupKey } from './keyDedupeCore.ts';
import { classifyDiscoveredModel } from './paidModelCore.ts';
import { intakeVerdict, specialistKindOf, MAX_SPECIALIST_PER_PROVIDER, type SkipReason } from './modelEligibilityCore.ts';

export { canonicalProviderId, dedupeKeyEntries };

export interface DiscoveredModel {
  id: string;
  free?: boolean;
}

export const MAX_AUTO_PER_PROVIDER = 12; // 主力≤6＋隱藏挑戰者≤6（v0.50.103，不再囤備援庫）
export const MISS_LIMIT = 3;

// ---------------------------------------------------------------------------
// Provider 模型清單解析（各家格式不同）
// ---------------------------------------------------------------------------

/** 解析各 provider 的模型清單回應；認不得的格式回空陣列（呼叫端保留內建清單） */
export function parseModelList(_provider: string, json: unknown): DiscoveredModel[] {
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
      // 價格資訊優先於 :free 標記（標了 free 但價格 >0 一樣付費隔離）
      let free: boolean | undefined;
      if (pricing && typeof pricing === 'object') {
        const vals = Object.values(pricing)
          .map((v) => Number(v))
          .filter((v) => Number.isFinite(v));
        if (vals.length) free = vals.every((v) => v === 0);
      }
      if (free === undefined && typeof item.id === 'string' && item.id.endsWith(':free')) free = true;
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

export interface ModelListPage {
  models: DiscoveredModel[];
  /** 清單可能被截斷（分頁未抓完）：呼叫端不可據此判定模型消失 */
  truncated: boolean;
  /** 下一頁游標（provider 原生欄位），沒有就 null */
  nextCursor: string | null;
}

/** 解析清單＋分頁資訊（OpenAI has_more/last_id、Cohere/Gemini next token、Cloudflare result_info） */
export function parseModelListPage(provider: string, json: unknown): ModelListPage {
  const models = parseModelList(provider, json);
  if (!json || typeof json !== 'object') return { models, truncated: true, nextCursor: null };
  const root = json as Record<string, unknown>;
  let nextCursor: string | null = null;
  let truncated = false;
  const token =
    root.next_page_token ?? root.nextPageToken ?? root.next_cursor ?? root.cursor;
  if (typeof token === 'string' && token) nextCursor = token;
  if (root.has_more === true) {
    truncated = true;
    const last = typeof root.last_id === 'string' ? root.last_id : models[models.length - 1]?.id;
    if (last) nextCursor = last;
  }
  const info = root.result_info as Record<string, unknown> | undefined;
  if (info && typeof info === 'object') {
    const page = Number(info.page ?? 1);
    const totalPages = Number(info.total_pages ?? 1);
    if (Number.isFinite(page) && Number.isFinite(totalPages) && page < totalPages) {
      truncated = true;
      nextCursor = String(page + 1);
    }
  }
  if (nextCursor) truncated = true;
  return { models, truncated, nextCursor };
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
  if (/opus|sonnet|large|120b|235b|405b/.test(id)) score += 6; // pro/ultra 推定付費，不加分
  if (/preview|experimental|beta|alpha/.test(id)) score -= 15;
  if (/20\d\d[-_]?\d\d/.test(id)) score += 4; // 帶日期的新版次
  return score;
}

export interface MergeResult {
  keys: KeyEntry[];
  added: string[];
  removed: string[];
  demoted: string[];
  /** 新隔離的付費模型（手動/釘選條目；自動條目直接移除不隔離） */
  paidIsolated: string[];
  /** v0.50.102 進口閘門略過（不加進清單、不存條目）：模型＋原因 */
  skipped: Array<{ model: string; reason: SkipReason; detail: string }>;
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
  opts: { truncated?: boolean; tombstonedModels?: Set<string> } = {},
): MergeResult {
  const added: string[] = [];
  const removed: string[] = [];
  const demoted: string[] = [];
  const paidIsolated: string[] = [];
  const skipped: MergeResult['skipped'] = [];
  if (!discovered.length) return { keys, added, removed, demoted, paidIsolated, skipped };

  const provider = canonicalProviderId(source.provider);
  const discoveredIds = new Set(discovered.map((m) => m.id));
  // 同一組（canonical provider＋端點＋金鑰 hash）才視為同一家：
  // 多帳號同 provider 不同金鑰各自同步、互不誤判消失
  const sourceGroup = entryGroupKey(source);
  const sameProvider = (k: KeyEntry) => entryGroupKey(k) === sourceGroup;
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
      if (verdict.verdict !== 'free') {
        // v0.50.102 進口閘門：自動加入的非免費條目直接移除（根本不該進清單）；
        // 手動/釘選保留＋付費隔離警告，不試用、不探測。
        if (k.autoManaged && !k.manualModel && !protectedIds.has(k.id)) {
          removed.push(k.model);
          skipped.push({ model: k.model, reason: verdict.verdict === 'paid' ? 'paid' : 'unknown-free', detail: verdict.reason });
          continue;
        }
        if (!k.paidIsolated) {
          paidIsolated.push(k.model);
          next.push({ ...k, paidIsolated: true, paidReason: verdict.reason, paidWarning: true, quarantine: false, lastSeenAt: now, missCount: 0 });
          continue;
        }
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
    // 清單被截斷（分頁未抓完）時不在清單不代表消失：不計 miss、不降權、不移除
    if (opts.truncated) {
      next.push(k);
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

  // 2) 新模型進口閘門（v0.50.102）：只加免費＋文字＋有用途槽位者；
  // 付費/未知/非文字/不相容一律略過（計原因、不存條目）。
  // 專家只進自己的用途池，每家每類上限 2 顆（既有＋新加合計）。
  const presetModel = preset?.model ?? '';
  const fresh = discovered.filter((m) => !existingModels.has(m.id));
  const specialistCount = new Map<string, number>();
  for (const k of next) {
    if (!sameProvider(k)) continue;
    const kind = specialistKindOf(purposesForModel(k.provider, k.model, k.vision));
    if (kind) specialistCount.set(kind, (specialistCount.get(kind) ?? 0) + 1);
  }
  const autoCount = next.filter((k) => sameProvider(k) && k.autoManaged && !k.paidIsolated).length;
  const room = Math.max(0, MAX_AUTO_PER_PROVIDER - autoCount);
  const scored = fresh
    .map((m) => ({ m, intake: intakeVerdict(provider, m.id, m.free), score: discoveredScore(provider, m) + (m.id === presetModel ? 100 : 0) }))
    .sort((a, b) => b.score - a.score);
  const candidates: typeof scored = [];
  for (const x of scored) {
    if (opts.tombstonedModels?.has(x.m.id)) {
      skipped.push({ model: x.m.id, reason: 'tombstone', detail: '墓碑未到期（先前實測不通過/推定付費），不重新加入' });
      continue;
    }
    if (!x.intake.add) {
      skipped.push({ model: x.m.id, reason: x.intake.reason as SkipReason, detail: x.intake.detail });
      continue;
    }
    if (x.intake.specialist) {
      const n = specialistCount.get(x.intake.specialist) ?? 0;
      if (n >= MAX_SPECIALIST_PER_PROVIDER) {
        skipped.push({ model: x.m.id, reason: 'specialist-cap', detail: '專家池已滿（每家每類 2 顆）' });
        continue;
      }
      specialistCount.set(x.intake.specialist, n + 1);
    }
    if (candidates.length >= room) {
      skipped.push({ model: x.m.id, reason: 'no-slot', detail: '超出每家自動加入上限' });
      continue;
    }
    candidates.push(x);
  }
  if (candidates.length) {
    const presetName = preset?.name ?? source.label;
    for (const { m } of candidates) {
      const entry: KeyEntry = {
        id: 'auto_' + provider + '_' + hashId(sourceGroup + ':' + m.id),
        label: (presetName || provider) + ' · ' + m.id.split('/').pop(),
        provider: provider as KeyEntry['provider'],
        model: m.id,
        baseUrl: source.baseUrl,
        accountId: source.accountId || '',
        apiKey: source.apiKey,
        createdAt: now,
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
  return { keys: deduped.keys, added, removed, demoted, paidIsolated, skipped };
}

/** 隔離晉升判定：成功次數夠且成功率不差就解除隔離 */
export function shouldPromote(successCount: number, failureCount: number): boolean {
  const total = successCount + failureCount;
  return successCount >= 3 && total > 0 && successCount / total >= 0.6;
}


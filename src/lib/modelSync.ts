// 模型自動迭代（v0.50.66）：CEO 自己維護模型清單，使用者只貼一次 API key。
// 定期（開 App 節流 12 小時／夜間整理／設定頁手動）向每家 provider 問
// 「你現在有哪些模型」，新模型自動加入（用途標籤推導＋隔離試用），
// 消失的自動降權、連續 3 次找不到才移除。手動指定／釘選／進階手填
// 的條目永不移除。provider 問不到就保留內建清單，不動任何條目。
// 純邏輯（parse/merge/晉升判定）與 fetch 分開，方便 runtime 測試。

import { recordDiag } from './diagnostics';
import { backupCorruptValue } from './storageCore';
import { applyEliteRoster, type RosterStats } from './eliteRosterCore';
import { healthRecordFor } from './failureLearningCore';
import { isPaymentErrorText, shouldIsolateFromHistory } from './paidModelCore';
import { listModelMemories, modelMemoryKey, recordModelSuccess } from './modelMemory';
import { PROVIDER_PRESETS, type KeyEntry, type ProviderId } from './store';
import {
  canonicalProviderId,
  dedupeKeyEntries,
  mergeDiscovered,
  modelsEndpoint,
  modelsHeaders,
  parseModelListPage,
  shouldPromote,
} from './modelSyncCore';
import { entryGroupKey } from './keyDedupeCore';
import { effectiveSimStatus, loadVerifyStore, verifyGateOf, verifyKeyOf } from './modelVerifyCore';
import { pruneIneligibleEntries, trimChallengerQueue } from './modelEligibilityCore';
import { activeTombstoneKeys, addTombstones } from './modelTombstoneCore';
import { providerVerifyIssues } from './modelVerify';

export {
  discoveredScore,
  mergeDiscovered,
  modelsEndpoint,
  modelsHeaders,
  parseModelList,
  parseModelListPage,
  shouldPromote,
  MAX_AUTO_PER_PROVIDER,
  MISS_LIMIT,
  type DiscoveredModel,
  type MergeResult,
} from './modelSyncCore';

export interface ModelSyncState {
  lastSyncAt: number;
  added: string[];
  removed: string[];
  demoted: string[];
  promoted: string[];
  paidIsolated: string[];
  errors: string[];
  /** v0.50.102 進口閘門略過計數（原因→顆數，不加進清單） */
  skippedCounts?: Record<string, number>;
  /** v0.50.103 每家供應商失敗原因（billing/prepay/429/金鑰），同步彙總顯示 */
  providerIssues?: string[];
}

const STATE_KEY = 'ai-company-model-sync-v1';
export const MODEL_SYNC_THROTTLE_MS = 12 * 60 * 60 * 1000;

export function loadModelSyncState(): ModelSyncState {
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(STATE_KEY);
    if (raw) {
      const p = JSON.parse(raw) as Partial<ModelSyncState>;
      return {
        lastSyncAt: typeof p.lastSyncAt === 'number' ? p.lastSyncAt : 0,
        added: Array.isArray(p.added) ? p.added : [],
        removed: Array.isArray(p.removed) ? p.removed : [],
        demoted: Array.isArray(p.demoted) ? p.demoted : [],
        paidIsolated: Array.isArray(p.paidIsolated) ? p.paidIsolated : [],
        promoted: Array.isArray(p.promoted) ? p.promoted : [],
        errors: Array.isArray(p.errors) ? p.errors : [],
        skippedCounts: p.skippedCounts && typeof p.skippedCounts === 'object' ? p.skippedCounts : {},
        providerIssues: Array.isArray(p.providerIssues) ? p.providerIssues : [],
      };
    }
  } catch {
    if (raw) backupCorruptValue(STATE_KEY, raw);
  }
  return { lastSyncAt: 0, added: [], removed: [], demoted: [], promoted: [], paidIsolated: [], errors: [], skippedCounts: {}, providerIssues: [] };
}

function saveModelSyncState(s: ModelSyncState): void {
  try {
    localStorage.setItem(STATE_KEY, JSON.stringify(s));
  } catch {
    /* 存不下就算了 */
  }
}

// ---------------------------------------------------------------------------
// 同步執行
// ---------------------------------------------------------------------------

export interface SyncOptions {
  force?: boolean;
  /** 受保護條目 id（manualModel＋ceoCodingModel 釘選，見 protectedIdsFor） */
  protectedIds?: Set<string>;
  fetchFn?: typeof fetch;
  now?: number;
  /** 順便探測幾顆隔離模型（小請求），成功累積晉升；0 不探測 */
  probeLimit?: number;
}

export interface SyncResult extends ModelSyncState {
  keys: KeyEntry[];
  changed: boolean;
  skipped: boolean;
}

async function rosterStats(keys: KeyEntry[]): Promise<Map<string, RosterStats>> {
  const map = new Map<string, RosterStats>();
  try {
    const mems = await listModelMemories();
    const byKey = new Map(mems.map((m) => [m.key, m]));
    for (const k of keys) {
      const mem = byKey.get(modelMemoryKey(k));
      const total = (mem?.successCount ?? 0) + (mem?.failureCount ?? 0);
      map.set(k.id, {
        successRate: total > 0 ? (mem!.successCount / total) : null,
        samples: total,
        avgLatencyMs: mem?.avgLatencyMs ?? null,
        healthScore: healthRecordFor(k.provider, k.model)?.score ?? null,
      });
    }
  } catch { /* 沒統計就照能力先驗挑 */ }
  return map;
}

/** 菁英名單驗證閘門（v0.50.99）：主力只給已驗證免費者，清單跟著驗證走 */
function rosterGateOpts() {
  const byKey = loadVerifyStore().byKey;
  return {
    gateOf: (k: KeyEntry) => verifyGateOf(byKey[verifyKeyOf(k.provider, k.model)]),
    simStatusOf: (k: KeyEntry) => effectiveSimStatus(byKey[verifyKeyOf(k.provider, k.model)]),
  };
}

/** 驗證發現的付費牆寫回條目（v0.50.99）：付費隔離計數誠實，含驗證發現者 */
function applyVerifyPaid(keys: KeyEntry[]): KeyEntry[] {
  const byKey = loadVerifyStore().byKey;
  return keys.map((k) =>
    !k.paidIsolated && byKey[verifyKeyOf(k.provider, k.model)]?.status === 'paid'
      ? { ...k, paidIsolated: true, paidReason: '實測驗證回付費牆', quarantine: false, roster: undefined, rosterReason: undefined }
      : k,
  );
}

/** 垃圾清理＋挑戰者佇列上限＋墓碑（v0.50.103）：不能用的刪除不再出現 */
function pruneAndTrim(keys: KeyEntry[], protectedIds: Set<string>, now: number): KeyEntry[] {
  const pruned = pruneIneligibleEntries(keys, protectedIds);
  const trimmed = trimChallengerQueue(pruned.keys, protectedIds, loadVerifyStore().byKey, now);
  const gone = [...pruned.removed, ...trimmed.removed];
  if (gone.length) {
    addTombstones(gone.map((r) => ({ provider: r.provider, model: r.model, reason: r.reason })), now);
  }
  return trimmed.keys;
}

let syncChain: Promise<unknown> = Promise.resolve();
export function syncModels(keys: KeyEntry[], opts: SyncOptions = {}): Promise<SyncResult> {
  // 同步 mutex（v0.50.92）：App 啟動/夜間/手動/偵察並發時排隊，不互相覆寫
  const run = syncChain.then(() => syncModelsInner(keys, opts));
  syncChain = run.catch(() => undefined);
  return run;
}
async function syncModelsInner(keys: KeyEntry[], opts: SyncOptions = {}): Promise<SyncResult> {
  const now = opts.now ?? Date.now();
  const prev = loadModelSyncState();
  if (!opts.force && prev.lastSyncAt && now - prev.lastSyncAt < MODEL_SYNC_THROTTLE_MS) {
    // 節流期間不抓清單，但菁英名單重分類照跑（冪等，啟動即精簡）
    const prunedKeys = pruneAndTrim(keys, opts.protectedIds ?? new Set(), now);
    const rostered = applyEliteRoster(applyVerifyPaid(prunedKeys), opts.protectedIds ?? new Set(), await rosterStats(prunedKeys), rosterGateOpts());
    return { ...prev, keys: rostered.keys, changed: JSON.stringify(rostered.keys) !== JSON.stringify(keys), skipped: true };
  }
  const fetchFn = opts.fetchFn ?? fetch;
  const protectedIds = opts.protectedIds ?? new Set<string>();
  let next = pruneAndTrim(dedupeKeyEntries(keys, protectedIds).keys, protectedIds, now);
  const skippedCounts: Record<string, number> = {};
  const added: string[] = [];
  const removed: string[] = [];
  const demoted: string[] = [];
  const promoted: string[] = [];
  const paidIsolated: string[] = [];
  const errors: string[] = [];

  // 每家 canonical provider＋端點＋金鑰只同步一次（cohere/cohereCode 同一家，
  // 用途標籤以 model id 判定，north-mini-code 仍 coding-only、command 一般）
  const sources = new Map<string, KeyEntry>();
  for (const k of next) {
    if (!k.apiKey || !k.baseUrl) continue;
    const groupKey = entryGroupKey(k);
    if (!sources.has(groupKey)) sources.set(groupKey, k);
  }
  let syncSucceeded = 0;
  for (const source of sources.values()) {
    try {
      const url = modelsEndpoint(source);
      if (!url) continue;
      // 分頁抓取（最多 5 頁）：抓不完標 truncated，merge 不據此判消失
      const discovered: Array<{ id: string; free?: boolean }> = [];
      const seenIds = new Set<string>();
      let truncated = false;
      let pageUrl = url;
      for (let page = 0; page < 5; page++) {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 15000);
        let res: Response;
        try {
          res = await fetchFn(pageUrl, { headers: modelsHeaders(source), signal: ctrl.signal });
        } finally {
          clearTimeout(timer);
        }
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const parsed = parseModelListPage(source.provider, await res.json());
        for (const m of parsed.models) {
          if (!seenIds.has(m.id)) {
            seenIds.add(m.id);
            discovered.push(m);
          }
        }
        if (!parsed.truncated || !parsed.nextCursor) break;
        if (page === 4) {
          truncated = true;
          break;
        }
        const sep = url.includes('?') ? '&' : '?';
        const param =
          source.provider === 'cloudflare'
            ? 'page='
            : /cohere/i.test(source.provider)
              ? 'page_token='
              : source.provider === 'gemini'
                ? 'pageToken='
                : 'after=';
        pageUrl = url + sep + param + encodeURIComponent(parsed.nextCursor);
      }
      if (!discovered.length) throw new Error('清單解析為空，保留內建清單');
      const canon = canonicalProviderId(source.provider);
      const preset =
        canon !== 'custom'
          ? PROVIDER_PRESETS[canon as Exclude<ProviderId, 'custom'>]
          : undefined;
      const tombKeys = activeTombstoneKeys(now);
      const tombstonedModels = new Set(
        [...tombKeys].filter((k) => k.startsWith(canon + ':')).map((k) => k.slice(canon.length + 1)),
      );
      const merged = mergeDiscovered(next, source, discovered, now, protectedIds, preset, { truncated, tombstonedModels });
      next = merged.keys;
      added.push(...merged.added.map((m) => canon + ':' + m));
      removed.push(...merged.removed.map((m) => canon + ':' + m));
      demoted.push(...merged.demoted.map((m) => canon + ':' + m));
      paidIsolated.push(...merged.paidIsolated.map((m) => canon + ':' + m));
      for (const sk of merged.skipped) skippedCounts[sk.reason] = (skippedCounts[sk.reason] ?? 0) + 1;
      addTombstones(
        merged.skipped
          .filter((sk) => sk.reason === 'paid' || sk.reason === 'incompatible')
          .map((sk) => ({ provider: canon, model: sk.model, reason: sk.detail })),
        now,
      );
      syncSucceeded += 1;
    } catch (e) {
      errors.push(source.provider + '：' + (e instanceof Error ? e.message : String(e)).slice(0, 80));
    }
  }

  // 一次性清理（每次同步順便跑，冪等）：從未成功且失敗是付費類的既有條目直接隔離；
  // 手動/釘選只標警告。付費隔離的永不探測。
  try {
    const mems0 = await listModelMemories();
    const byKey0 = new Map(mems0.map((m) => [m.key, m]));
    next = next.map((k) => {
      if (!k.model) return k;
      // 成功過＝實證免費可用，解除誤隔離（v0.50.102：429 限流曾誤判付費，
      // Groq gpt-oss-120b 健康分 100 卻被隔離就是這類）
      if (k.paidIsolated) {
        const memOk = byKey0.get(modelMemoryKey(k));
        if (memOk && memOk.successCount > 0) {
          return { ...k, paidIsolated: undefined, paidReason: undefined, paidWarning: undefined, quarantine: false };
        }
        return k;
      }
      const mem = byKey0.get(modelMemoryKey(k));
      if (!mem || !shouldIsolateFromHistory(mem)) return k;
      // 手動/釘選也一樣隔離（v0.50.88），不試用
      paidIsolated.push(k.provider + ':' + k.model);
      return { ...k, paidIsolated: true, paidReason: '曾回付費錯誤且從未成功', paidWarning: undefined, quarantine: false };
    });
  } catch { /* 記憶讀不到就不清理 */ }

  // 探測隔離試用模型（免費的才試）：小請求成功會寫進模型記憶，下面晉升判定就看得到
  const probeLimit = opts.probeLimit ?? 2;
  if (probeLimit > 0) {
    next = applyEliteRoster(applyVerifyPaid(next), protectedIds, await rosterStats(next), rosterGateOpts()).keys;
    // 備援庫隔離模型也要探測（低頻輪替），否則永遠晉升不了（死鎖）：
    // 主力隔離優先，備援隔離每顆至少間隔 7 天、依 lastProbeAt 最舊先探
    const quarantined = next
      .filter((k) => k.quarantine && !k.paidIsolated && k.autoManaged && k.apiKey && k.baseUrl)
      .filter((k) => k.roster !== 'reserve' || now - (k.lastProbeAt ?? 0) >= 7 * 86_400_000)
      .sort((a, b) =>
        Number(a.roster === 'reserve') - Number(b.roster === 'reserve') ||
        (a.lastProbeAt ?? 0) - (b.lastProbeAt ?? 0),
      );
    if (quarantined.length) {
      try {
        const { testKey } = await import('./llm');
        for (const k of quarantined.slice(0, probeLimit)) {
          next = next.map((x) => (x.id === k.id ? { ...x, lastProbeAt: now } : x));
          try {
            await testKey(k);
            await recordModelSuccess(k, { task: 'model-sync-probe' });
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            if (isPaymentErrorText(msg)) {
              // 探測撞付費牆：立刻永久隔離，之後不再試
              next = next.map((x) => x.id === k.id ? { ...x, paidIsolated: true, paidReason: '探測回付費錯誤', quarantine: false } : x);
              paidIsolated.push(k.provider + ':' + k.model);
            }
            /* 其他探測失敗就繼續隔離試用 */
          }
        }
      } catch {
        /* llm 載入失敗不擋同步 */
      }
    }
  }

  // 晉升：隔離中且成功累積夠了就解除
  try {
    const mems = await listModelMemories();
    const byKey = new Map(mems.map((m) => [m.key, m]));
    next = next.map((k) => {
      if (!k.quarantine || k.demoted || k.paidIsolated) return k;
      const mem = byKey.get(modelMemoryKey(k));
      if (mem && shouldPromote(mem.successCount, mem.failureCount)) {
        promoted.push(k.provider + ':' + k.model);
        return { ...k, quarantine: false };
      }
      return k;
    });
  } catch {
    /* 記憶讀不到就不晉升 */
  }

  next = pruneAndTrim(next, protectedIds, now);
  const roster = applyEliteRoster(applyVerifyPaid(next), protectedIds, await rosterStats(next), rosterGateOpts());
  next = roster.keys;
  // 全部來源都失敗時不更新 lastSyncAt，節流不擋下次重試
  const allFailed = sources.size > 0 && syncSucceeded === 0;
  const state: ModelSyncState = {
    lastSyncAt: allFailed ? prev.lastSyncAt : now,
    added, removed, demoted, promoted, paidIsolated, errors, skippedCounts,
    providerIssues: providerVerifyIssues(next),
  };
  saveModelSyncState(state);
  if (added.length || removed.length || demoted.length || promoted.length || paidIsolated.length || errors.length) {
    recordDiag({
      category: 'tool',
      source: 'model-sync',
      message:
        `模型自動迭代：新增 ${added.length}、移除 ${removed.length}、降權 ${demoted.length}、付費隔離 ${paidIsolated.length}、略過 ${Object.values(skippedCounts).reduce((a, b) => a + b, 0)}（${Object.entries(skippedCounts).map(([r, n]) => r + ' ' + n).join('、') || '無'}）、` +
        `晉升 ${promoted.length}、失敗 ${errors.length}；可用主力 ${roster.active}（隱藏挑戰者 ${roster.reserve}）` +
        (state.providerIssues?.length ? '；供應商問題 ' + state.providerIssues.join('；') : '') +
        (added.length ? '；新模型 ' + added.slice(0, 6).join('、') : '') +
        (removed.length ? '；移除 ' + removed.slice(0, 6).join('、') : ''),
      meta: { added: added.length, removed: removed.length, errors: errors.length },
    });
  }
  return { ...state, keys: next, changed: JSON.stringify(next) !== JSON.stringify(keys), skipped: false };
}

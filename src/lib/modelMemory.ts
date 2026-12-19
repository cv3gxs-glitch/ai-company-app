// CEO 的 AI 模型記憶：記住每個雲端模型的能力特性、實際遇到的限制與使用者／CEO 訂下的規定。
// 存在這台手機的 Preferences 裡，不上傳；每次模型呼叫與任務結果都會自動更新。

import { Preferences } from '@capacitor/preferences';
import { redactSecrets } from './diagnostics';
import { backupCorruptValue } from './storageCore';
import { diffFieldTombstones, fieldTombstoneId, recordTombstone, recordTombstones } from './tombstoneCore';
import { isPersistPaused } from './persistGuard';

export type ModelFailKind = 'too_large' | 'rate_limit' | 'auth' | 'empty' | 'context' | 'other';

export interface ModelMemory {
  /** 記憶鍵：provider::model（小寫），同一型號換金鑰仍共用 */
  key: string;
  provider: string;
  model: string;
  label: string;
  /** 觀察到的單次請求 token 上限（例如 Groq 免費方案 8000 TPM） */
  maxRequestTokens?: number;
  /** 最近一次被擋下時請求的 token 數 */
  lastRequestedTokens?: number;
  /** 模型特性：擅長的事（例如「寫程式」「長文」） */
  strengths: string[];
  /** 模型特性：不擅長或要注意的事（例如「寫程式」「看圖」） */
  weaknesses: string[];
  /** 使用者或 CEO 自己訂的規定，會直接注入 CEO 系統提示 */
  rules: string[];
  successCount: number;
  failureCount: number;
  /** 真的送到 GitHub Actions 編譯的結果（只算編譯，不算一般問答或 API 呼叫） */
  compileSuccessCount: number;
  compileFailureCount: number;
  lastCompileAt?: number;
  lastCompileResult?: 'success' | 'failed';
  lastCompileRepo?: string;
  /** 已計入過的編譯執行（避免接續或重試同一輪被重複計算） */
  compileRecordedRuns?: string[];
  tooLargeCount: number;
  rateLimitCount: number;
  authFailCount: number;
  emptyCount: number;
  totalTokens: number;
  lastTokens?: number;
  lastError?: string;
  lastErrorKind?: ModelFailKind;
  lastUsedAt?: number;
  lastSuccessAt?: number;
  lastFailAt?: number;
  /** 模型實際回應速度（只計成功的呼叫，用來讓輕量工作挑快的模型） */
  latencySamples?: number;
  avgLatencyMs?: number;
  lastLatencyMs?: number;
  updatedAt: number;
}

const STORAGE = 'ai_company_model_memory_v1';
const MAX_RULES = 20;
const MAX_TRAITS = 12;
const MAX_TEXT = 400;

let cache: Record<string, ModelMemory> | null = null;

export function modelMemoryKey(k: { provider?: string; model?: string; id?: string }): string {
  const p = String(k.provider || 'custom').toLowerCase().trim() || 'custom';
  const m = String(k.model || k.id || '').toLowerCase().trim() || 'unknown';
  return `${p}::${m}`;
}

export function modelIdentityOf(k: { provider?: string; model?: string; id?: string }): {
  key: string;
  provider: string;
  model: string;
} {
  return {
    key: modelMemoryKey(k),
    provider: String(k.provider || 'custom').toLowerCase(),
    model: String(k.model || k.id || ''),
  };
}

function clean(text: string): string {
  return redactSecrets(String(text || '').replace(/\s+/g, ' ').trim()).slice(0, MAX_TEXT);
}

/** 同步還原後清 cache，下次讀取以還原後儲存為準（v0.50.89） */
export function clearModelMemoryCache(): void {
  cache = null;
}

function cleanList(list: unknown, max: number): string[] {
  if (!Array.isArray(list)) return [];
  const out: string[] = [];
  for (const raw of list) {
    const s = clean(String(raw));
    if (s && !out.includes(s)) out.push(s);
    if (out.length >= max) break;
  }
  return out;
}

function normalize(key: string, raw: Partial<ModelMemory> | undefined): ModelMemory {
  const m = raw || {};
  const id = modelIdentityOf({
    provider: m.provider || key.split('::')[0] || 'custom',
    model: m.model || key.split('::').slice(1).join('::') || 'unknown',
  });
  return {
    key,
    provider: id.provider,
    model: id.model,
    label: clean(String(m.label || m.model || key)),
    maxRequestTokens:
      typeof m.maxRequestTokens === 'number' && m.maxRequestTokens > 0
        ? Math.round(m.maxRequestTokens)
        : undefined,
    lastRequestedTokens:
      typeof m.lastRequestedTokens === 'number' && m.lastRequestedTokens > 0
        ? Math.round(m.lastRequestedTokens)
        : undefined,
    strengths: cleanList(m.strengths, MAX_TRAITS),
    weaknesses: cleanList(m.weaknesses, MAX_TRAITS),
    rules: cleanList(m.rules, MAX_RULES),
    successCount: Number(m.successCount) || 0,
    failureCount: Number(m.failureCount) || 0,
    compileSuccessCount: Number(m.compileSuccessCount) || 0,
    compileFailureCount: Number(m.compileFailureCount) || 0,
    lastCompileAt: typeof m.lastCompileAt === 'number' ? m.lastCompileAt : undefined,
    lastCompileResult:
      m.lastCompileResult === 'success' || m.lastCompileResult === 'failed' ? m.lastCompileResult : undefined,
    lastCompileRepo: m.lastCompileRepo ? clean(m.lastCompileRepo) : undefined,
    compileRecordedRuns: Array.isArray(m.compileRecordedRuns)
      ? m.compileRecordedRuns.map((x) => clean(String(x))).filter(Boolean).slice(-40)
      : [],
    tooLargeCount: Number(m.tooLargeCount) || 0,
    rateLimitCount: Number(m.rateLimitCount) || 0,
    authFailCount: Number(m.authFailCount) || 0,
    emptyCount: Number(m.emptyCount) || 0,
    totalTokens: Number(m.totalTokens) || 0,
    lastTokens: typeof m.lastTokens === 'number' ? Math.round(m.lastTokens) : undefined,
    lastError: m.lastError ? clean(m.lastError) : undefined,
    lastErrorKind: m.lastErrorKind,
    lastUsedAt: typeof m.lastUsedAt === 'number' ? m.lastUsedAt : undefined,
    lastSuccessAt: typeof m.lastSuccessAt === 'number' ? m.lastSuccessAt : undefined,
    lastFailAt: typeof m.lastFailAt === 'number' ? m.lastFailAt : undefined,
    latencySamples: typeof m.latencySamples === 'number' ? Math.max(0, Math.round(m.latencySamples)) : 0,
    avgLatencyMs: typeof m.avgLatencyMs === 'number' && m.avgLatencyMs > 0 ? Math.round(m.avgLatencyMs) : undefined,
    lastLatencyMs: typeof m.lastLatencyMs === 'number' && m.lastLatencyMs > 0 ? Math.round(m.lastLatencyMs) : undefined,
    updatedAt: typeof m.updatedAt === 'number' ? m.updatedAt : Date.now(),
  };
}

async function loadAll(): Promise<Record<string, ModelMemory>> {
  if (cache) return cache;
  let raw: string | null = null;
  try {
    const { value } = await Preferences.get({ key: STORAGE });
    raw = value;
    if (value) {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const out: Record<string, ModelMemory> = {};
        for (const [k, v] of Object.entries(parsed)) {
          out[k] = normalize(k, v as Partial<ModelMemory>);
        }
        cache = out;
        return cache;
      }
      backupCorruptValue(STORAGE, value);
    }
  } catch {
    if (raw) backupCorruptValue(STORAGE, raw);
  }
  cache = {};
  return cache;
}

async function saveAll(all: Record<string, ModelMemory>): Promise<boolean> {
  const prev = cache;
  cache = all;
  try {
    if (prev) {
      for (const [key, oldMem] of Object.entries(prev)) {
        const nextMem = all[key];
        if (!nextMem) {
          recordTombstone('field', fieldTombstoneId(STORAGE, '', key));
          continue;
        }
        diffFieldTombstones(STORAGE, key + '.rules', oldMem.rules, nextMem.rules);
        diffFieldTombstones(STORAGE, key + '.strengths', oldMem.strengths, nextMem.strengths);
        diffFieldTombstones(STORAGE, key + '.weaknesses', oldMem.weaknesses, nextMem.weaknesses);
      }
    }
  } catch {
    /* 墓碑失敗不擋存檔 */
  }
  if (isPersistPaused()) return true;
  try {
    await Preferences.set({ key: STORAGE, value: JSON.stringify(all) });
    return true;
  } catch {
    return false;
  }
}

async function mutate(
  identity: { key: string; provider: string; model: string; label?: string },
  fn: (cur: ModelMemory) => ModelMemory,
): Promise<ModelMemory> {
  const all = { ...(await loadAll()) };
  const key = identity.key;
  const cur = all[key] || normalize(key, { provider: identity.provider, model: identity.model, label: identity.label });
  if (identity.label) cur.label = identity.label;
  const next = fn({ ...cur });
  next.key = key;
  next.provider = identity.provider;
  next.model = identity.model;
  if (identity.label) next.label = identity.label;
  next.updatedAt = Date.now();
  all[key] = next;
  await saveAll(all);
  return next;
}

export async function listModelMemories(): Promise<ModelMemory[]> {
  const all = await loadAll();
  return Object.values(all).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

export async function getModelMemory(
  k: { id?: string; provider?: string; model?: string; label?: string },
): Promise<ModelMemory | null> {
  const id = modelIdentityOf(k);
  const all = await loadAll();
  return all[id.key] || null;
}

export async function recordModelSuccess(
  k: { id?: string; provider?: string; model?: string; label?: string },
  info: { requestTokens?: number; responseTokens?: number; task?: string; durationMs?: number } = {},
): Promise<void> {
  const id = modelIdentityOf(k);
  await mutate({ ...id, label: k.label }, (cur) => {
    const resp = info.responseTokens || 0;
    const req = info.requestTokens || 0;
    const samples = Math.max(0, Math.round(cur.latencySamples || 0));
    const dur = info.durationMs && info.durationMs > 0 ? Math.round(info.durationMs) : 0;
    const nextAvg = dur
      ? Math.round(((cur.avgLatencyMs || 0) * samples + dur) / (samples + 1))
      : cur.avgLatencyMs;
    return {
      ...cur,
      successCount: cur.successCount + 1,
      totalTokens: cur.totalTokens + resp + req,
      lastTokens: resp || cur.lastTokens,
      lastUsedAt: Date.now(),
      lastSuccessAt: Date.now(),
      lastError: undefined,
      lastErrorKind: undefined,
      ...(dur
        ? { latencySamples: samples + 1, avgLatencyMs: nextAvg, lastLatencyMs: dur }
        : {}),
    };
  });
}

/** 編譯成功率的排序分數：平滑後 (成功+1)/(總次數+2)，避免只成功 1 次就壓過 9 勝 1 敗 */
export function modelCompileStats(mem?: ModelMemory | null): {
  success: number;
  failure: number;
  total: number;
  percent: number | null;
  rank: number;
} {
  const success = Math.max(0, Number(mem?.compileSuccessCount) || 0);
  const failure = Math.max(0, Number(mem?.compileFailureCount) || 0);
  const total = success + failure;
  return {
    success,
    failure,
    total,
    percent: total > 0 ? Math.round((success * 100) / total) : null,
    rank: (success + 1) / (total + 2),
  };
}

/** 記一筆真正的編譯結果；同一輪 GitHub Actions 用 runKey 去重 */
export async function recordModelCompileResult(
  k: { id?: string; provider?: string; model?: string; label?: string },
  outcome: 'success' | 'failed',
  info: { repo?: string; runKey?: string } = {},
): Promise<ModelMemory | null> {
  const id = modelIdentityOf(k);
  if (!k.model) return null;
  let saved: ModelMemory | null = null;
  await mutate({ ...id, label: k.label }, (cur) => {
    const runKey = clean(info.runKey || '');
    const recorded = (cur.compileRecordedRuns || []).slice();
    if (runKey && recorded.includes(runKey)) {
      saved = null;
      return cur;
    }
    if (runKey) recorded.push(runKey);
    const next: ModelMemory = {
      ...cur,
      compileSuccessCount: cur.compileSuccessCount + (outcome === 'success' ? 1 : 0),
      compileFailureCount: cur.compileFailureCount + (outcome === 'failed' ? 1 : 0),
      lastCompileAt: Date.now(),
      lastCompileResult: outcome,
      lastCompileRepo: info.repo ? clean(info.repo) : cur.lastCompileRepo,
      compileRecordedRuns: recorded.slice(-40),
    };
    saved = next;
    return next;
  });
  return saved;
}

export function parseTooLargeError(text: string): { limit?: number; requested?: number } | null {
  const msg = String(text || '');
  const hit =
    /\b413\b/.test(msg) ||
    /request too large|tokens per minute \(tpm\)|tpm limit|payload too large|request entity too large/i.test(msg);
  if (!hit) return null;
  const limitM = msg.match(/limit\s*\(?\s*(?:tokens per minute\s*\(tpm\)\s*\)?\s*:)?\s*([0-9][0-9,]*)/i);
  const reqM = msg.match(/requested\s*([0-9][0-9,]*)/i);
  const limit = limitM ? Number(limitM[1].replace(/,/g, '')) : undefined;
  const requested = reqM ? Number(reqM[1].replace(/,/g, '')) : undefined;
  return {
    limit: Number.isFinite(limit) && (limit as number) > 0 ? (limit as number) : undefined,
    requested: Number.isFinite(requested) && (requested as number) > 0 ? (requested as number) : undefined,
  };
}

export async function recordModelFailure(
  k: { id?: string; provider?: string; model?: string; label?: string },
  kind: ModelFailKind,
  info: { message?: string; limit?: number; requested?: number } = {},
): Promise<void> {
  const id = modelIdentityOf(k);
  await mutate({ ...id, label: k.label }, (cur) => ({
    ...cur,
    failureCount: cur.failureCount + 1,
    tooLargeCount: cur.tooLargeCount + (kind === 'too_large' ? 1 : 0),
    rateLimitCount: cur.rateLimitCount + (kind === 'rate_limit' ? 1 : 0),
    authFailCount: cur.authFailCount + (kind === 'auth' ? 1 : 0),
    emptyCount: cur.emptyCount + (kind === 'empty' ? 1 : 0),
    maxRequestTokens:
      kind === 'too_large' && info.limit && info.limit > 0
        ? // 觀察到的上限可能隨方案調整，取最近一次平台回報的值
          Math.round(info.limit)
        : cur.maxRequestTokens,
    lastRequestedTokens:
      kind === 'too_large' && info.requested && info.requested > 0
        ? Math.round(info.requested)
        : cur.lastRequestedTokens,
    lastError: info.message ? clean(info.message) : cur.lastError,
    lastErrorKind: kind,
    lastUsedAt: Date.now(),
    lastFailAt: Date.now(),
  }));
}

export async function setModelMaxRequestTokens(
  k: { id?: string; provider?: string; model?: string; label?: string },
  limit: number | null,
): Promise<ModelMemory> {
  const id = modelIdentityOf(k);
  return mutate({ ...id, label: k.label }, (cur) => ({
    ...cur,
    maxRequestTokens: limit && limit > 0 ? Math.round(limit) : undefined,
  }));
}

export async function addModelRule(
  k: { id?: string; provider?: string; model?: string; label?: string },
  rule: string,
): Promise<ModelMemory | null> {
  const text = clean(rule);
  if (!text) return null;
  const id = modelIdentityOf(k);
  return mutate({ ...id, label: k.label }, (cur) => {
    const rules = cur.rules.includes(text) ? cur.rules.slice() : [...cur.rules, text];
    while (rules.length > MAX_RULES) rules.shift();
    return { ...cur, rules };
  });
}

export async function removeModelRule(
  k: { id?: string; provider?: string; model?: string; label?: string },
  rule: string,
): Promise<ModelMemory> {
  const id = modelIdentityOf(k);
  const text = clean(rule);
  return mutate({ ...id, label: k.label }, (cur) => ({
    ...cur,
    rules: cur.rules.filter((r) => (text ? r !== text : false)),
  }));
}

export async function updateModelMemoryTraits(
  k: { id?: string; provider?: string; model?: string; label?: string },
  patch: {
    strengths?: string[];
    weaknesses?: string[];
    rules?: string[];
    maxRequestTokens?: number | null;
  },
): Promise<ModelMemory> {
  const id = modelIdentityOf(k);
  return mutate({ ...id, label: k.label }, (cur) => ({
    ...cur,
    strengths: patch.strengths ? cleanList(patch.strengths, MAX_TRAITS) : cur.strengths,
    weaknesses: patch.weaknesses ? cleanList(patch.weaknesses, MAX_TRAITS) : cur.weaknesses,
    rules: patch.rules ? cleanList(patch.rules, MAX_RULES) : cur.rules,
    maxRequestTokens:
      patch.maxRequestTokens === null
        ? undefined
        : patch.maxRequestTokens && patch.maxRequestTokens > 0
          ? Math.round(patch.maxRequestTokens)
          : cur.maxRequestTokens,
  }));
}

export async function resetModelMemories(key?: string): Promise<void> {
  if (!key) {
    const all = await loadAll();
    recordTombstones(
      Object.keys(all).map((k) => ({ kind: 'field' as const, id: fieldTombstoneId(STORAGE, '', k) })),
    );
    await saveAll({});
    return;
  }
  const all = { ...(await loadAll()) };
  delete all[key];
  await saveAll(all);
}

/** 讓 CEO 把「模型名稱／label」對到實際金鑰用的記憶鍵 */
export function findKeyForMemory<T extends { id?: string; label?: string; provider?: string; model?: string }>(
  keys: T[],
  query: string,
): T | null {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return null;
  return (
    keys.find((k) => String(k.id || '').toLowerCase() === q) ||
    keys.find((k) => String(k.label || '').toLowerCase() === q) ||
    keys.find((k) => String(k.model || '').toLowerCase() === q) ||
    keys.find((k) => modelMemoryKey(k) === q) ||
    keys.find((k) => String(k.label || '').toLowerCase().includes(q) || String(k.model || '').toLowerCase().includes(q)) ||
    null
  );
}

function fmtTokens(n: number): string {
  return Math.round(n).toLocaleString('en-US');
}

export function formatOneModelMemory(
  k: { id?: string; provider?: string; model?: string; label?: string },
  mem: ModelMemory | null,
): string {
  const id = modelIdentityOf(k);
  const label = k.label || k.model || id.model;
  const parts: string[] = [];
  if (mem?.strengths.length) parts.push('擅長：' + mem.strengths.join('、'));
  if (mem?.weaknesses.length) parts.push('較弱：' + mem.weaknesses.join('、'));
  if (mem?.maxRequestTokens) parts.push('已知單次請求上限約 ' + fmtTokens(mem.maxRequestTokens) + ' tokens');
  const cs = modelCompileStats(mem);
  if (cs.total > 0) {
    parts.push(
      `編譯成功 ${cs.success} 次、失敗 ${cs.failure} 次` +
        (cs.percent !== null ? `（成功率 ${cs.percent}%）` : ''),
    );
  } else {
    parts.push('編譯：尚無紀錄');
  }
  if (mem && (mem.successCount || mem.failureCount)) {
    const fails: string[] = [];
    if (mem.tooLargeCount) fails.push('內容過大 ' + mem.tooLargeCount);
    if (mem.rateLimitCount) fails.push('限流 ' + mem.rateLimitCount);
    if (mem.authFailCount) fails.push('金鑰錯誤 ' + mem.authFailCount);
    if (mem.emptyCount) fails.push('空回應 ' + mem.emptyCount);
    parts.push(
      `模型呼叫成功 ${mem.successCount} 次` +
        (mem.failureCount ? `、失敗 ${mem.failureCount} 次` + (fails.length ? '（' + fails.join('、') + '）' : '') : ''),
    );
  }
  if (mem?.lastError) parts.push('最近錯誤：' + mem.lastError.slice(0, 120));
  if (mem?.rules.length) parts.push('規定：' + mem.rules.join('；'));
  return `- ${label}（${id.provider}/${id.model}）：` + (parts.length ? parts.join('；') : '還沒有記憶');
}

/** 注入 CEO 系統提示：告訴它各模型特性、已知限制與自己訂的規定 */
export function formatModelMemoryPrompt(
  keys: Array<{ id?: string; provider?: string; model?: string; label?: string }>,
  memories: ModelMemory[],
): string {
  const byKey = new Map(memories.map((m) => [m.key, m]));
  const lines: string[] = [];
  for (const k of keys) {
    if (!k.model) continue;
    const id = modelIdentityOf(k);
    lines.push(formatOneModelMemory(k, byKey.get(id.key) || null));
  }
  const orphan = memories.filter((m) => !keys.some((k) => modelMemoryKey(k) === m.key));
  for (const m of orphan.slice(0, 10)) {
    lines.push(formatOneModelMemory({ provider: m.provider, model: m.model, label: m.label }, m));
  }
  return (
    '【AI 模型記憶】（CEO 自己累積的模型特性與規定，每次呼叫與任務結果會自動更新；有新發現可用 model_memory 工具寫回，之後的任務都會照著用）\n' +
    (lines.length ? lines.join('\n') : '（目前沒有可用的雲端模型記憶）') +
    '\n共通原則：模型單次請求內容超過記住的上限時不要硬送；指定模型塞不進去時要清楚告訴使用者需要多少、上限多少與建議；自動模式要依記憶挑當下放得下的模型並直接跳過塞不進去的，不要無謂重試。寫程式／修編譯時會優先看「編譯成功率」挑模型。'
  );
}

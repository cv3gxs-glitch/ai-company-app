// 統一任務狀態機（強化階段 4：TaskMachine）。
// 目的：所有長任務（CEO／對談／圓桌／編譯）共用同一份持久化狀態紀錄，
// App 被系統殺掉重開後，上一輪還在跑的任務會被標成 interrupted，
// 不會假裝還在跑；取消（cancelled）與失敗（failed）明確分開。
// 這一層只做紀錄與狀態轉移驗證，不改變既有流程與使用者看到的訊息；
// 寫入失敗一律吞掉，絕不影響主流程。紀錄只存在手機 localStorage，不上傳。

import { classifyError, type AppErrorCategory } from './appError';
import { recordDiag, redactSecrets } from './diagnostics';
import { backupCorruptValue } from './storageCore';

export type TaskKind = 'ceo' | 'chat' | 'roundtable' | 'build' | 'script' | 'email';

export type TaskState =
  | 'queued'
  | 'running'
  | 'waiting_user'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'interrupted';

export interface TaskRecord {
  id: string;
  kind: TaskKind;
  state: TaskState;
  /** 任務標題或目前階段（已遮蔽、截斷） */
  label: string;
  /** 目前步驟說明（已遮蔽、截斷） */
  step?: string;
  createdAt: number;
  updatedAt: number;
  startedAt?: number;
  finishedAt?: number;
  /** 同一任務被重跑／續跑的次數（第一次為 1） */
  runCount: number;
  /** 失敗時的錯誤分類（appError） */
  errorCategory?: AppErrorCategory;
  /** 失敗訊息（已遮蔽、截斷） */
  errorMessage?: string;
  /** 續跑所需的參照（例如 'ceo:<taskId>' 指向既有 checkpoint），不存內容本身 */
  resumeRef?: string;
  /** 難度分級（v0.50.62，CEO 任務）：simple/normal/hard */
  tier?: 'simple' | 'normal' | 'hard';
}

const STORE_KEY = 'ai-company-task-machine-v1';
const MAX_RECORDS = 100;
const MAX_LABEL = 120;
const MAX_ERROR = 300;
/** step 更新節流：同一任務 2 秒內最多寫一次，避免 log 頻繁時狂寫 localStorage */
const STEP_THROTTLE_MS = 2000;

const KINDS: TaskKind[] = ['ceo', 'chat', 'roundtable', 'build', 'script', 'email'];
const STATES: TaskState[] = [
  'queued',
  'running',
  'waiting_user',
  'succeeded',
  'failed',
  'cancelled',
  'interrupted',
];

/** 合法狀態轉移。終態（succeeded/failed/cancelled）只能回到 queued（重試）或 running（續跑）。 */
const TRANSITIONS: Record<TaskState, TaskState[]> = {
  queued: ['running', 'waiting_user', 'cancelled', 'failed'],
  running: ['running', 'waiting_user', 'succeeded', 'failed', 'cancelled', 'interrupted'],
  waiting_user: ['running', 'queued', 'cancelled', 'failed'],
  succeeded: ['queued', 'running'],
  failed: ['queued', 'running'],
  cancelled: ['queued', 'running'],
  interrupted: ['queued', 'running', 'cancelled'],
};

export function isValidTransition(from: TaskState, to: TaskState): boolean {
  return TRANSITIONS[from]?.includes(to) ?? false;
}

function clean(text: unknown, max: number): string {
  return redactSecrets(String(text ?? '')).slice(0, max);
}

function isRecord(x: unknown): x is TaskRecord {
  if (!x || typeof x !== 'object') return false;
  const r = x as Record<string, unknown>;
  return (
    typeof r.id === 'string' &&
    !!r.id &&
    KINDS.includes(r.kind as TaskKind) &&
    STATES.includes(r.state as TaskState)
  );
}

function load(): TaskRecord[] {
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(STORE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) {
      backupCorruptValue(STORE_KEY, raw);
      recordDiag({ category: 'parse', source: 'taskMachine.load', message: '任務紀錄格式不是陣列，已備份 _corrupt 後忽略' });
      return [];
    }
    return parsed.filter(isRecord).map((r) => ({
      ...r,
      label: clean(r.label, MAX_LABEL),
      runCount: typeof r.runCount === 'number' && r.runCount > 0 ? r.runCount : 1,
      createdAt: Number(r.createdAt) || Date.now(),
      updatedAt: Number(r.updatedAt) || Date.now(),
    }));
  } catch (e) {
    if (raw) backupCorruptValue(STORE_KEY, raw);
    recordDiag({
      category: 'parse',
      source: 'taskMachine.load',
      message: '任務紀錄讀取失敗，已忽略：' + (e instanceof Error ? e.message : String(e)),
    });
    return [];
  }
}

function save(records: TaskRecord[]): boolean {
  try {
    // prune：終態超過 30 天的紀錄清掉
    const cutoff = Date.now() - 30 * 86_400_000;
    let out = records.filter((r) =>
      !((r.state === 'succeeded' || r.state === 'failed' || r.state === 'cancelled') && r.updatedAt < cutoff));
    if (out.length > MAX_RECORDS) {
      // 超量時先丟最舊的終態紀錄，進行中的永遠保留
      const terminal = out
        .filter((r) => r.state === 'succeeded' || r.state === 'failed' || r.state === 'cancelled')
        .sort((a, b) => a.updatedAt - b.updatedAt);
      const drop = new Set<string>();
      for (const r of terminal) {
        if (out.length - drop.size <= MAX_RECORDS) break;
        drop.add(r.id);
      }
      out = out.filter((r) => !drop.has(r.id));
      if (out.length > MAX_RECORDS) out = out.slice(out.length - MAX_RECORDS);
    }
    localStorage.setItem(STORE_KEY, JSON.stringify(out));
    return true;
  } catch {
    return false;
  }
}

export function listTaskRecords(): TaskRecord[] {
  try {
    return load();
  } catch {
    return [];
  }
}

export function getTaskRecord(id: string): TaskRecord | null {
  return listTaskRecords().find((r) => r.id === id) || null;
}

export interface TaskRecordInput {
  id: string;
  kind: TaskKind;
  label?: string;
  step?: string;
  resumeRef?: string;
}

/** 建立一筆 queued 紀錄；已存在則回傳既有的（不覆蓋狀態）。 */
export function createTaskRecord(input: TaskRecordInput): TaskRecord | null {
  try {
    const records = load();
    const existing = records.find((r) => r.id === input.id);
    if (existing) return existing;
    const now = Date.now();
    const rec: TaskRecord = {
      id: input.id,
      kind: input.kind,
      state: 'queued',
      label: clean(input.label, MAX_LABEL),
      step: input.step ? clean(input.step, MAX_LABEL) : undefined,
      createdAt: now,
      updatedAt: now,
      runCount: 1,
      resumeRef: input.resumeRef,
    };
    records.push(rec);
    save(records);
    return rec;
  } catch {
    return null;
  }
}

export interface TaskTransitionPatch {
  label?: string;
  step?: string;
  error?: unknown;
  errorCategory?: AppErrorCategory;
  resumeRef?: string;
}

/**
 * 狀態轉移（驗證合法性）。不合法的轉移記一筆診斷並回傳 false，不拋錯。
 * 任務不存在時回傳 false（呼叫端應先 createTaskRecord 或用 startTaskRecord）。
 */
export function transitionTask(id: string, to: TaskState, patch: TaskTransitionPatch = {}): boolean {
  try {
    const records = load();
    const rec = records.find((r) => r.id === id);
    if (!rec) return false;
    if (!isValidTransition(rec.state, to)) {
      recordDiag({
        category: 'tool',
        source: 'taskMachine.transition',
        message: `不合法的任務狀態轉移 ${rec.state} -> ${to}`,
        meta: { taskId: id, kind: rec.kind },
      });
      return false;
    }
    const now = Date.now();
    const rerun = to === 'running' && rec.state !== 'running' && rec.state !== 'queued';
    rec.state = to;
    rec.updatedAt = now;
    if (patch.label !== undefined) rec.label = clean(patch.label, MAX_LABEL);
    if (patch.step !== undefined) rec.step = clean(patch.step, MAX_LABEL);
    if (patch.resumeRef !== undefined) rec.resumeRef = patch.resumeRef;
    if (to === 'running') {
      rec.startedAt = now;
      rec.finishedAt = undefined;
      rec.errorCategory = undefined;
      rec.errorMessage = undefined;
      if (rerun) rec.runCount += 1;
    }
    if (to === 'succeeded' || to === 'failed' || to === 'cancelled' || to === 'interrupted') {
      rec.finishedAt = now;
    }
    if (to === 'failed' || patch.error !== undefined) {
      const c = classifyError(patch.error ?? rec.errorMessage ?? 'unknown', patch.errorCategory);
      rec.errorCategory = c.category;
      rec.errorMessage = clean(c.message, MAX_ERROR);
    }
    if (to === 'cancelled') {
      rec.errorCategory = 'user_cancel';
      rec.errorMessage = undefined;
    }
    save(records);
    return true;
  } catch {
    return false;
  }
}

/** 任務開始跑：不存在就建立（queued）再轉 running；續跑／重試也走這裡。 */
export function startTaskRecord(input: TaskRecordInput): void {
  const existing = getTaskRecord(input.id);
  if (!existing) createTaskRecord(input);
  transitionTask(input.id, 'running', {
    label: input.label,
    step: input.step ?? input.label,
    resumeRef: input.resumeRef,
  });
}

/** 更新目前步驟（只在 running 時、且節流）。 */
const pendingSteps = new Map<string, string>();
let stepFlushTimer: ReturnType<typeof setTimeout> | null = null;
export function flushTaskSteps(): void {
  if (stepFlushTimer) { clearTimeout(stepFlushTimer); stepFlushTimer = null; }
  if (!pendingSteps.size) return;
  try {
    const records = load();
    let changed = false;
    for (const [id, step] of pendingSteps) {
      const rec = records.find((r) => r.id === id);
      if (rec && rec.state === 'running' && rec.step !== step) {
        rec.step = step; rec.updatedAt = Date.now(); changed = true;
      }
    }
    pendingSteps.clear();
    if (changed) save(records);
  } catch { pendingSteps.clear(); }
}
export function updateTaskStep(id: string, step: string): void {
  try {
    const records = load();
    const rec = records.find((r) => r.id === id);
    if (!rec || rec.state !== 'running') return;
    const now = Date.now();
    const cleaned = clean(step, MAX_LABEL);
    if (rec.step === cleaned && !pendingSteps.has(id)) return;
    if (now - rec.updatedAt < STEP_THROTTLE_MS) {
      // 節流內不丟棄：排 trailing flush，最後一步一定寫入
      pendingSteps.set(id, cleaned);
      if (!stepFlushTimer) stepFlushTimer = setTimeout(flushTaskSteps, STEP_THROTTLE_MS);
      return;
    }
    pendingSteps.delete(id);
    rec.step = cleaned;
    rec.updatedAt = now;
    save(records);
  } catch {
    /* ignore */
  }
}

/** 記錄難度分級（v0.50.62）；紀錄不存在或寫入失敗都不影響主流程 */
export function setTaskRecordTier(id: string, tier: 'simple' | 'normal' | 'hard'): void {
  try {
    const records = load();
    const rec = records.find((r) => r.id === id);
    if (!rec || rec.tier === tier) return;
    rec.tier = tier;
    rec.updatedAt = Date.now();
    save(records);
  } catch {
    /* ignore */
  }
}

export function succeedTaskRecord(id: string, step?: string): void {
  transitionTask(id, 'succeeded', { step });
}

export function failTaskRecord(id: string, error: unknown, step?: string): void {
  transitionTask(id, 'failed', { error, step });
}

/** 使用者取消：與失敗明確分開（errorCategory=user_cancel）。 */
export function cancelTaskRecord(id: string, step?: string): void {
  transitionTask(id, 'cancelled', { step });
}

export function waitUserTaskRecord(id: string, step?: string): void {
  transitionTask(id, 'waiting_user', { step });
}

export function interruptTaskRecord(id: string, step?: string): void {
  transitionTask(id, 'interrupted', { step });
}

let staleMarkedThisSession = false;

/**
 * App 啟動時呼叫一次：上一輪還停在 running 的任務代表 App 被殺掉或異常結束，
 * 標成 interrupted（不再假裝還在跑）。回傳被標記的紀錄，供 UI 提示續跑。
 * 同一 session 只執行一次；excludeIds 可排除本 session 正在跑的任務。
 */
export function markStaleRunningInterrupted(excludeIds: string[] = []): TaskRecord[] {
  if (staleMarkedThisSession) return [];
  staleMarkedThisSession = true;
  try {
    const records = load();
    const stale = records.filter((r) => r.state === 'running' && !excludeIds.includes(r.id));
    if (stale.length === 0) return [];
    const now = Date.now();
    for (const rec of stale) {
      rec.state = 'interrupted';
      rec.updatedAt = now;
      rec.finishedAt = now;
      rec.step = 'App 被關掉，任務中斷';
    }
    save(records);
    for (const rec of stale) {
      recordDiag({
        category: 'native',
        source: 'taskMachine.stale',
        message: `任務 ${rec.id}（${rec.kind}）上次執行中被中斷，已標記 interrupted`,
        meta: { taskId: rec.id, kind: rec.kind },
      });
    }
    return stale;
  } catch {
    return [];
  }
}

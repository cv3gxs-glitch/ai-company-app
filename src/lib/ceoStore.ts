import { useSyncExternalStore } from 'react';
import { Preferences } from '@capacitor/preferences';

/** CEO 分頁的對話訊息 */
export interface CeoMsg {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  images?: string[];
  audios?: string[];
  videos?: string[];
  at: number;
  /** note：系統進度提示、error：錯誤訊息 */
  kind?: 'text' | 'note' | 'error';
  taskId?: string;
}

export type CeoTaskStatus = 'planning' | 'waiting' | 'running' | 'success' | 'failed' | 'stopped';
export type CeoPlanStatus = 'draft' | 'waiting' | 'approved';
export type CeoTaskKind = 'app' | 'assistant';

export interface CeoPlanStep {
  id: string;
  title: string;
  detail?: string;
  status: 'pending' | 'doing' | 'done';
}

export interface CeoPlanOption {
  name: string;
  summary: string;
  pros?: string;
  cons?: string;
  recommended?: boolean;
}

export interface CeoPlan {
  goal: string;
  summary?: string;
  assumptions?: string[];
  options?: CeoPlanOption[];
  recommendation?: string;
  steps: CeoPlanStep[];
  files?: string[];
  openQuestions?: string[];
  verification?: string;
  createdAt: number;
  updatedAt: number;
}

export interface CeoLogEntry {
  at: number;
  kind: string;
  text: string;
}

export interface CeoCommitInfo {
  sha: string;
  message: string;
  url: string;
  files?: number;
  additions?: number;
  deletions?: number;
  at: number;
}

export interface CeoUsage {
  calls: number;
  tokens: number;
  chars: number;
}

export interface CeoTask {
  id: string;
  title: string;
  /** 使用者原始需求，重開 App 後續跑要用 */
  requirement: string;
  /** app：改 GitHub repo 編 APK；assistant：直接用 App 能力（畫圖、翻譯、查資料…） */
  kind: CeoTaskKind;
  repo: string;
  branch: string;
  status: CeoTaskStatus;
  phase: string;
  createdAt: number;
  updatedAt: number;
  /** 第幾次編譯（含修錯） */
  attempts: number;
  model?: string;
  commitSha?: string;
  commitUrl?: string;
  files?: string[];
  runId?: number;
  runUrl?: string;
  runNumber?: number;
  apkUrl?: string;
  apkName?: string;
  releaseUrl?: string;
  error?: string;
  summary?: string;
  /** 上次失敗特徵：同樣的錯一直出現時會換模型 */
  lastFingerprint?: string;
  elapsedMs?: number;
  // ---- 0.42.0 ----
  planStatus?: CeoPlanStatus;
  plan?: CeoPlan;
  logs?: CeoLogEntry[];
  usage?: CeoUsage;
  commits?: CeoCommitInfo[];
}

export interface CeoQueueItem {
  id: string;
  text: string;
  images?: string[];
  docsText?: string;
  at: number;
}

export interface CeoState {
  messages: CeoMsg[];
  tasks: CeoTask[];
  busy: boolean;
  stage: string;
  activeTaskId: string;
  /** 正在串流中的助理回覆文字（只給畫面即時顯示，不存檔） */
  streamingText: string;
  /** ''＝自動、'local'、或 'key:<金鑰 id>' */
  modelChoice: string;
  /** 上一個任務還在跑時，先排隊等它做完再處理的訊息 */
  queue: CeoQueueItem[];
}

export const CEO_REPO_KEY = 'ai_company_ceo_repo_v1';
export const CEO_TOKEN_KEY = 'ai_company_gh_token_v1';
export const CEO_LOGIN_KEY = 'ai_company_gh_login_v1';
export const CEO_VIS_KEY = 'ai_company_gh_vis_v1';

const CHAT_STORAGE = 'ai_company_ceo_chat_v1';
const TASKS_STORAGE = 'ai_company_ceo_tasks_v1';
const MODEL_STORAGE = 'ai_company_ceo_model_v1';
const QUEUE_STORAGE = 'ai_company_ceo_queue_v1';
const CHECKPOINT_STORAGE = 'ai_company_ceo_checkpoints_v1';
// 使用者要求：第一次啟動就預填好的目標 repo（可在「CEO 設定」更換）。
// Token 不再預填：先前誤填的是會過期的臨時 token，改成使用者自己貼個人 token 一次。
const DEFAULT_CEO_REPO = 'cv3gxs-glitch/ai-company-app';
// 舊版曾預填、實際是臨時 token 的開頭（ghs_）；更新後看到就自動清掉
const STALE_TEMP_TOKEN_PREFIX = 'ghs_';

const MAX_MESSAGES = 120;
const MAX_TASKS = 30;
const MAX_LOGS = 120;

let state: CeoState = {
  messages: [],
  tasks: [],
  busy: false,
  stage: '',
  activeTaskId: '',
  streamingText: '',
  modelChoice: '',
  queue: [],
};

const listeners = new Set<() => void>();

function emit(): void {
  for (const l of listeners) l();
}

function set(patch: Partial<CeoState>): void {
  state = { ...state, ...patch };
  emit();
}

export function subscribeCeo(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export function getCeoState(): CeoState {
  return state;
}

export function useCeoState(): CeoState {
  return useSyncExternalStore(subscribeCeo, getCeoState, getCeoState);
}

function makeId(prefix = 'c_'): string {
  return prefix + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
}

async function persistMessages(): Promise<void> {
  try {
    await Preferences.set({
      key: CHAT_STORAGE,
      value: JSON.stringify(state.messages.slice(-MAX_MESSAGES)),
    });
  } catch {
    /* 存不下就算了 */
  }
}

async function persistTasks(): Promise<void> {
  try {
    await Preferences.set({
      key: TASKS_STORAGE,
      value: JSON.stringify(state.tasks.slice(0, MAX_TASKS)),
    });
  } catch {
    /* 存不下就算了 */
  }
}

let hydrated = false;
let hydrating: Promise<void> | null = null;

export async function hydrateCeo(): Promise<void> {
  if (hydrated) return;
  if (hydrating) return hydrating;
  hydrating = hydrateCeoOnce().finally(() => {
    hydrating = null;
  });
  return hydrating;
}

async function hydrateCeoOnce(): Promise<void> {
  try {
    const [chat, tasks, model, queued] = await Promise.all([
      Preferences.get({ key: CHAT_STORAGE }),
      Preferences.get({ key: TASKS_STORAGE }),
      Preferences.get({ key: MODEL_STORAGE }),
      Preferences.get({ key: QUEUE_STORAGE }),
    ]);
    let queue: CeoQueueItem[] = [];
    if (queued.value) {
      try {
        const q = JSON.parse(queued.value);
        if (Array.isArray(q)) queue = q as CeoQueueItem[];
      } catch {
        queue = [];
      }
    }
    let messages: CeoMsg[] = [];
    let list: CeoTask[] = [];
    if (chat.value) {
      const parsed = JSON.parse(chat.value);
      if (Array.isArray(parsed)) messages = parsed as CeoMsg[];
    }
    if (tasks.value) {
      const parsed = JSON.parse(tasks.value);
      if (Array.isArray(parsed)) {
        // 上次 App 被系統關掉時還在跑的工作：標成中斷，使用者可以按繼續
        list = (parsed as CeoTask[]).map((t) => {
          const status = t.status as CeoTaskStatus;
          if (status === 'running') {
            return {
              ...t,
              status: 'stopped' as CeoTaskStatus,
              phase: '執行中斷',
              error: t.error || 'App 被關掉，進度已保留，可以按「繼續」。',
            };
          }
          if (status === 'planning') {
            return {
              ...t,
              status: 'stopped' as CeoTaskStatus,
              phase: '規劃中斷',
              error: t.error || 'App 被關掉，按「繼續」重新規劃。',
            };
          }
          return {
            ...t,
            kind: t.kind || (t.repo ? 'app' : 'assistant'),
            logs: t.logs || [],
            usage: t.usage || { calls: 0, tokens: 0, chars: 0 },
            commits: t.commits || [],
          };
        });
      }
    }
    try {
      const [tokPref, repoPref] = await Promise.all([
        Preferences.get({ key: CEO_TOKEN_KEY }),
        Preferences.get({ key: CEO_REPO_KEY }),
      ]);
      if (tokPref.value && tokPref.value.startsWith(STALE_TEMP_TOKEN_PREFIX)) {
        await Preferences.set({ key: CEO_TOKEN_KEY, value: '' });
        await Preferences.set({ key: CEO_LOGIN_KEY, value: '' });
      }
      if (!repoPref.value) {
        await Preferences.set({ key: CEO_REPO_KEY, value: DEFAULT_CEO_REPO });
      }
    } catch {
      /* 預填失敗不影響啟動 */
    }
    set({
      messages,
      tasks: list,
      modelChoice: model.value || '',
      busy: false,
      stage: '',
      activeTaskId: '',
      streamingText: '',
      queue,
    });
    hydrated = true;
  } catch {
    /* 壞掉就當沒有 */
  }
}

export function setCeoModelChoice(id: string): void {
  set({ modelChoice: id });
  void Preferences.set({ key: MODEL_STORAGE, value: id }).catch(() => undefined);
}

export function addCeoMessage(msg: Omit<CeoMsg, 'id' | 'at'> & { id?: string; at?: number }): CeoMsg {
  const full: CeoMsg = {
    id: msg.id || makeId('m_'),
    at: msg.at || Date.now(),
    ...msg,
  };
  const messages = [...state.messages, full].slice(-MAX_MESSAGES);
  set({ messages });
  void persistMessages();
  return full;
}

export function updateCeoMessage(id: string, patch: Partial<CeoMsg>): void {
  const messages = state.messages.map((m) => (m.id === id ? { ...m, ...patch } : m));
  set({ messages });
  void persistMessages();
}

export function deleteCeoMessage(id: string): void {
  set({ messages: state.messages.filter((m) => m.id !== id) });
  void persistMessages();
}

export function appendMessageText(id: string, extra: string): void {
  const messages = state.messages.map((m) =>
    m.id === id ? { ...m, text: m.text ? m.text + '\n' + extra : extra } : m,
  );
  set({ messages });
  void persistMessages();
}

export function upsertCeoTask(task: CeoTask): void {
  const exists = state.tasks.some((t) => t.id === task.id);
  const tasks = exists
    ? state.tasks.map((t) => (t.id === task.id ? { ...task, updatedAt: Date.now() } : t))
    : [{ ...task, updatedAt: Date.now() }, ...state.tasks];
  set({ tasks: tasks.slice(0, MAX_TASKS) });
  void persistTasks();
}

export function patchCeoTask(id: string, patch: Partial<CeoTask>): CeoTask | null {
  let found: CeoTask | null = null;
  const tasks = state.tasks.map((t) => {
    if (t.id !== id) return t;
    found = { ...t, ...patch, updatedAt: Date.now() };
    return found;
  });
  if (found) {
    set({ tasks });
    void persistTasks();
  }
  return found;
}

export function getCeoTask(id: string): CeoTask | null {
  return state.tasks.find((t) => t.id === id) || null;
}

export function findWaitingTask(): CeoTask | null {
  return state.tasks.find((t) => t.status === 'waiting' && t.plan) || null;
}

/** 記一行執行紀錄（時間軸），最多留 120 行 */
export function addCeoTaskLog(taskId: string, kind: string, text: string): void {
  const t = getCeoTask(taskId);
  if (!t) return;
  const entry: CeoLogEntry = { at: Date.now(), kind, text: text.replace(/\s+/g, ' ').trim().slice(0, 500) };
  const logs = [...(t.logs || []), entry].slice(-MAX_LOGS);
  patchCeoTask(taskId, { logs });
}

/** 累加模型呼叫次數與約略 tokens */
export function addCeoUsage(taskId: string, tokens: number, chars = 0): void {
  const t = getCeoTask(taskId);
  if (!t) return;
  const cur = t.usage || { calls: 0, tokens: 0, chars: 0 };
  patchCeoTask(taskId, {
    usage: {
      calls: cur.calls + 1,
      tokens: cur.tokens + Math.max(0, Math.round(tokens)),
      chars: cur.chars + Math.max(0, chars),
    },
  });
}

/** 更新某一個計畫步驟的狀態 */
export function setCeoPlanStep(taskId: string, stepId: string, status: 'pending' | 'doing' | 'done', note?: string): boolean {
  const t = getCeoTask(taskId);
  if (!t || !t.plan) return false;
  let found = false;
  const steps = t.plan.steps.map((s) => {
    if (s.id === stepId || s.title === stepId) {
      found = true;
      return { ...s, status, ...(note ? { detail: note } : {}) };
    }
    return s;
  });
  if (!found) return false;
  patchCeoTask(taskId, { plan: { ...t.plan, steps, updatedAt: Date.now() } });
  return true;
}

export function setCeoRuntime(patch: Partial<Pick<CeoState, 'busy' | 'stage' | 'activeTaskId'>>): void {
  set(patch);
}

export function setCeoStreaming(text: string): void {
  if (text === state.streamingText) return;
  set({ streamingText: text });
}

export function clearCeoStreaming(): void {
  if (state.streamingText) set({ streamingText: '' });
}

export function clearCeoChat(): void {
  if (state.busy) return;
  set({ messages: [], tasks: [], stage: '', activeTaskId: '', streamingText: '', queue: [] });
  void persistMessages();
  void persistTasks();
  void persistQueue();
}

// ---- 訊息佇列：任務還在跑時先排隊，做完自動接著處理 ----

async function persistQueue(): Promise<void> {
  try {
    await Preferences.set({ key: QUEUE_STORAGE, value: JSON.stringify(state.queue) });
  } catch {
    /* 存不下就算了 */
  }
}

export function enqueueCeoMessage(item: Omit<CeoQueueItem, 'id' | 'at'>): CeoQueueItem {
  const full: CeoQueueItem = {
    id: makeId('q_'),
    at: Date.now(),
    text: item.text,
    images: item.images,
    docsText: item.docsText,
  };
  set({ queue: [...state.queue, full] });
  void persistQueue();
  return full;
}

export function shiftCeoQueue(): CeoQueueItem | null {
  if (state.queue.length === 0) return null;
  const [first, ...rest] = state.queue;
  set({ queue: rest });
  void persistQueue();
  return first;
}

export function removeCeoQueued(id: string): void {
  set({ queue: state.queue.filter((q) => q.id !== id) });
  void persistQueue();
}

export function clearCeoQueue(): void {
  set({ queue: [] });
  void persistQueue();
}

// ---- 執行中斷點：暫存的檔案修改存起來，App 被關掉或停止後「繼續」不用從頭 ----

export interface CeoCheckpoint {
  stagedWrites: Record<string, string>;
  stagedDeletes: string[];
  filesTouched: string[];
  selfChecked: boolean;
  updatedAt: number;
}

export async function saveCeoCheckpoint(taskId: string, cp: Omit<CeoCheckpoint, 'updatedAt'>): Promise<void> {
  try {
    const { value } = await Preferences.get({ key: CHECKPOINT_STORAGE });
    let all: Record<string, CeoCheckpoint> = {};
    if (value) {
      try {
        const parsed = JSON.parse(value);
        if (parsed && typeof parsed === 'object') all = parsed as Record<string, CeoCheckpoint>;
      } catch {
        all = {};
      }
    }
    all[taskId] = { ...cp, updatedAt: Date.now() };
    // 只留最近 8 個任務的中斷點，避免儲存越來越大
    const keys = Object.keys(all).sort((a, b) => (all[a].updatedAt || 0) - (all[b].updatedAt || 0));
    while (keys.length > 8) delete all[keys.shift() as string];
    await Preferences.set({ key: CHECKPOINT_STORAGE, value: JSON.stringify(all) });
  } catch {
    /* 存不下就算了 */
  }
}

export async function loadCeoCheckpoint(taskId: string): Promise<CeoCheckpoint | null> {
  try {
    const { value } = await Preferences.get({ key: CHECKPOINT_STORAGE });
    if (!value) return null;
    const parsed = JSON.parse(value);
    if (parsed && typeof parsed === 'object' && parsed[taskId]) return parsed[taskId] as CeoCheckpoint;
  } catch {
    /* ignore */
  }
  return null;
}

export async function clearCeoCheckpoint(taskId: string): Promise<void> {
  try {
    const { value } = await Preferences.get({ key: CHECKPOINT_STORAGE });
    if (!value) return;
    const parsed = JSON.parse(value);
    if (parsed && typeof parsed === 'object' && parsed[taskId]) {
      delete parsed[taskId];
      await Preferences.set({ key: CHECKPOINT_STORAGE, value: JSON.stringify(parsed) });
    }
  } catch {
    /* ignore */
  }
}

export function deleteCeoTask(id: string): void {
  set({ tasks: state.tasks.filter((t) => t.id !== id) });
  void persistTasks();
}

// ---- 設定讀寫（repo、GitHub 連線沿用編譯機的 key） ----

export async function loadCeoRepo(): Promise<string> {
  const { value } = await Preferences.get({ key: CEO_REPO_KEY });
  if (value && value.trim()) return value;
  if (DEFAULT_CEO_REPO) {
    void Preferences.set({ key: CEO_REPO_KEY, value: DEFAULT_CEO_REPO }).catch(() => undefined);
  }
  return DEFAULT_CEO_REPO;
}

export async function saveCeoRepo(slug: string): Promise<void> {
  await Preferences.set({ key: CEO_REPO_KEY, value: slug.trim() });
}

export interface GhConn {
  token: string;
  login: string;
  visibility: 'public' | 'private';
}

export async function loadGhConn(): Promise<GhConn> {
  const [t, l, v] = await Promise.all([
    Preferences.get({ key: CEO_TOKEN_KEY }),
    Preferences.get({ key: CEO_LOGIN_KEY }),
    Preferences.get({ key: CEO_VIS_KEY }),
  ]);
  const token = t.value || '';
  if (token.startsWith(STALE_TEMP_TOKEN_PREFIX)) {
    try {
      await Preferences.set({ key: CEO_TOKEN_KEY, value: '' });
      await Preferences.set({ key: CEO_LOGIN_KEY, value: '' });
    } catch {
      /* 清不掉也照空值處理 */
    }
    return { token: '', login: '', visibility: v.value === 'public' ? 'public' : 'private' };
  }
  return {
    token,
    login: token ? l.value || '' : '',
    visibility: v.value === 'public' ? 'public' : 'private',
  };
}

export async function saveGhConn(conn: GhConn): Promise<void> {
  await Promise.all([
    Preferences.set({ key: CEO_TOKEN_KEY, value: conn.token }),
    Preferences.set({ key: CEO_LOGIN_KEY, value: conn.login }),
    Preferences.set({ key: CEO_VIS_KEY, value: conn.visibility }),
  ]);
}

import { useSyncExternalStore } from 'react';
import { Preferences } from '@capacitor/preferences';

/** CEO 分頁的對話訊息 */
export interface CeoMsg {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  images?: string[];
  at: number;
  /** note：系統進度提示、error：錯誤訊息 */
  kind?: 'text' | 'note' | 'error';
  taskId?: string;
}

export type CeoTaskStatus = 'running' | 'success' | 'failed' | 'stopped';

export interface CeoTask {
  id: string;
  title: string;
  /** 使用者原始需求，重開 App 後續跑要用 */
  requirement: string;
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
}

export interface CeoState {
  messages: CeoMsg[];
  tasks: CeoTask[];
  busy: boolean;
  stage: string;
  activeTaskId: string;
  /** ''＝自動、'local'、或 'key:<金鑰 id>' */
  modelChoice: string;
}

export const CEO_REPO_KEY = 'ai_company_ceo_repo_v1';
export const CEO_TOKEN_KEY = 'ai_company_gh_token_v1';
export const CEO_LOGIN_KEY = 'ai_company_gh_login_v1';
export const CEO_VIS_KEY = 'ai_company_gh_vis_v1';

const CHAT_STORAGE = 'ai_company_ceo_chat_v1';
const TASKS_STORAGE = 'ai_company_ceo_tasks_v1';
const MODEL_STORAGE = 'ai_company_ceo_model_v1';
const MAX_MESSAGES = 120;
const MAX_TASKS = 30;

let state: CeoState = {
  messages: [],
  tasks: [],
  busy: false,
  stage: '',
  activeTaskId: '',
  modelChoice: '',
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
    const [chat, tasks, model] = await Promise.all([
      Preferences.get({ key: CHAT_STORAGE }),
      Preferences.get({ key: TASKS_STORAGE }),
      Preferences.get({ key: MODEL_STORAGE }),
    ]);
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
        list = (parsed as CeoTask[]).map((t) =>
          t.status === 'running'
            ? { ...t, status: 'stopped' as CeoTaskStatus, phase: '執行中斷', error: t.error || 'App 被關掉，進度已保留，可以按「繼續」。' }
            : t,
        );
      }
    }
    set({
      messages,
      tasks: list,
      modelChoice: model.value || '',
      busy: false,
      stage: '',
      activeTaskId: '',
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

export function setCeoRuntime(patch: Partial<Pick<CeoState, 'busy' | 'stage' | 'activeTaskId'>>): void {
  set(patch);
}

export function clearCeoChat(): void {
  if (state.busy) return;
  set({ messages: [], tasks: [], stage: '', activeTaskId: '' });
  void persistMessages();
  void persistTasks();
}

export function deleteCeoTask(id: string): void {
  set({ tasks: state.tasks.filter((t) => t.id !== id) });
  void persistTasks();
}

// ---- 設定讀寫（repo、GitHub 連線沿用編譯機的 key） ----

export async function loadCeoRepo(): Promise<string> {
  const { value } = await Preferences.get({ key: CEO_REPO_KEY });
  return value || '';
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
  return {
    token: t.value || '',
    login: l.value || '',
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

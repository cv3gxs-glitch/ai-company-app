import { useSyncExternalStore } from 'react';
import { makeId } from './util';
import { Preferences } from '@capacitor/preferences';
import { offloadMediaList } from './mediaStore';
import { cancelTaskRecord, createTaskRecord, transitionTask } from './taskMachine';
import { mergeCheckpoint } from './ceoSafetyCore';
import { isPersistPaused } from './persistGuard';
import { backupCorruptValue } from './storageCore';
import { recordTombstone, recordTombstones } from './tombstoneCore';

/** CEO 分頁的對話訊息 */
export interface CeoMetaGroup {
  id: string;
  name: string;
  createdAt: number;
}

export interface CeoMsg {
  id: string;
  /** 屬於哪一個對話分組（舊資料沒有，hydration 時歸到第 1 組） */
  groupId?: string;
  role: 'user' | 'assistant';
  text: string;
  images?: string[];
  /** 當時附上的文件名稱（檔案內容不存進對話紀錄，只留名字讓使用者知道附過什麼） */
  docNames?: string[];
  audios?: string[];
  videos?: string[];
  at: number;
  /** note：系統進度提示、error：錯誤訊息 */
  kind?: 'text' | 'note' | 'error';
  taskId?: string;
  /** 跨模型驗證徽章（v0.50.81）：finish／計畫訊息的驗證狀態，文字尾端也附同一份徽章 */
  verification?: {
    status: 'pass' | 'issues-accepted' | 'unavailable';
    verifierLabel?: string;
    differentProvider?: boolean;
    notes: string[];
  };
  /** 自動存檔的報告產物（v0.50.86）：聊天裡畫報告卡（開啟／下載／分享） */
  report?: {
    title: string;
    fileName: string;
    uri?: string;
    location: string;
    ragSaved: boolean;
  };
}

export type CeoTaskStatus = 'planning' | 'waiting' | 'awaiting' | 'running' | 'success' | 'failed' | 'stopped';
export type CeoPlanStatus = 'draft' | 'waiting' | 'approved';
export type CeoTaskKind = 'app' | 'assistant';

export interface CeoRequirementCheck {
  requirement: string;
  changes: string;
  verification: string;
  passed: boolean;
}

export interface CeoVerification {
  at: number;
  requirements: CeoRequirementCheck[];
  notes?: string;
  files?: string[];
  buildAttempts?: number;
  artifacts?: string;
}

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
  /** 新 App 要新建的 repo 名稱（只有 owner，例如 ledger-app）；做新 App 時規劃必填 */
  newRepo?: string;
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
  /** 這次改動是哪個模型寫的（用來記編譯成功／失敗） */
  modelKey?: string;
  modelLabel?: string;
}

export interface CeoUsage {
  calls: number;
  tokens: number;
  chars: number;
}

export interface CeoTask {
  id: string;
  /** 屬於哪一個對話分組 */
  groupId?: string;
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
  /** 任務進行中自動或手動換過幾次模型 */
  modelSwitches?: number;
  /** 這個任務用過哪些模型（依上場順序） */
  modelsUsed?: string[];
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
  /** 同一個編譯錯誤連續出現幾次（第 3 次就停下來不再自動修） */
  sameErrorStreak?: number;
  /** 這個 App 任務最近一次編譯狀態：ok 成功、failed 失敗、billing 被額度擋住 */
  buildStatus?: 'ok' | 'failed' | 'billing';
  elapsedMs?: number;
  /** 執行中反問使用者：等你回答後接回同一輪 */
  pendingQuestion?: { question: string; askedAt: number } | null;
  /** ask_user 已問次數（v0.50.60：每任務上限 2 次） */
  askCount?: number;
  /** 難度分級（v0.50.62）：simple 直接做／normal 規劃執行／hard 完成前反思 */
  difficultyTier?: 'simple' | 'normal' | 'hard';
  /** 上下文壓縮快取（v0.50.62）：同一段 span 不重複壓縮，跨續跑保留最後一份 */
  contextSummary?: { spanKey: string; summary: string; at: number };
  /** 最近一次交付前驗收摘要 */
  verification?: CeoVerification;
  // ---- 0.42.0 ----
  planStatus?: CeoPlanStatus;
  plan?: CeoPlan;
  /** 這件工作開始前是否需要先給使用者確認計畫（一般助理任務不需要） */
  planNeeded?: boolean;
  /** 做全新的 App：要在使用者的 GitHub 帳號新建一個 repo，不是改既有 App */
  newApp?: boolean;
  /** 新 App 的新 repo 名稱（owner 不含，例如 ledger-app）；規劃產出後填入 */
  newRepoName?: string;
  /** 使用者附上的圖片（續跑、核准時要一起帶回去） */
  images?: string[];
  /** 使用者附上的文件內容與檔名（不進對話訊息，只留在任務上讓續跑用得到） */
  docsText?: string;
  docNames?: string[];
  logs?: CeoLogEntry[];
  usage?: CeoUsage;
  commits?: CeoCommitInfo[];
}

export interface CeoQueueItem {
  id: string;
  groupId?: string;
  text: string;
  images?: string[];
  docsText?: string;
  docNames?: string[];
  mode?: 'plan' | 'exec';
  at: number;
}

export interface CeoActivity {
  taskId: string;
  kind: string;
  text: string;
  at: number;
  seq: number;
}

export interface CeoState {
  /** 對話分組：每一組各自有訊息、任務與佇列 */
  groups: CeoMetaGroup[];
  activeGroupId: string;
  /** 有任務完成／失敗而使用者還沒打開 CEO 頁看的提示 */
  unread: boolean;
  messages: CeoMsg[];
  tasks: CeoTask[];
  busy: boolean;
  stage: string;
  activeTaskId: string;
  /** 執行中的即時動作句（只給畫面顯示，不寫進對話或手機儲存） */
  activity: CeoActivity | null;
  /** 正在串流中的助理回覆文字（只給畫面即時顯示，不存檔） */
  streamingText: string;
  /** ''＝自動、'local'、或 'key:<金鑰 id>' */
  modelChoice: string;
  /** 上一個任務還在跑時，先排隊等它做完再處理的訊息 */
  queue: CeoQueueItem[];
  /** 紀錄寫進手機失敗時的提示（空字串正常） */
  saveError: string;
  /** 舊資料讀完了沒（沒讀完前不要送出，不然會被空資料蓋掉） */
  hydrated: boolean;
}

export const CEO_REPO_KEY = 'ai_company_ceo_repo_v1';
export const CEO_TOKEN_KEY = 'ai_company_gh_token_v1';
export const CEO_LOGIN_KEY = 'ai_company_gh_login_v1';
export const CEO_VIS_KEY = 'ai_company_gh_vis_v1';
export const CEO_AUTO_PUBLIC_KEY = 'ai_company_gh_auto_public_v1';
export const CEO_AUTO_DOWNLOAD_KEY = 'ai_company_gh_auto_download_v1';

const CHAT_STORAGE = 'ai_company_ceo_chat_v1';
const TASKS_STORAGE = 'ai_company_ceo_tasks_v1';
const MODEL_STORAGE = 'ai_company_ceo_model_v1';
const AUTO_CURSOR_STORAGE = 'ai_company_ceo_auto_cursor_v1';
const PENDING_REPO_RESTORE_STORAGE = 'ai_company_ceo_pending_repo_restore_v1';
const MODEL_COOLDOWN_STORAGE = 'ai_company_ceo_model_cooldown_v1';
const QUEUE_STORAGE = 'ai_company_ceo_queue_v1';
const CHECKPOINT_STORAGE = 'ai_company_ceo_checkpoints_v1';
const GROUPS_STORAGE = 'ai_company_ceo_groups_v1';
const ACTIVE_GROUP_STORAGE = 'ai_company_ceo_active_group_v1';
const DEFAULT_GROUP: CeoMetaGroup = { id: 'g1', name: '1', createdAt: 0 };
// 以前預設把「改既有 App 的目標 repo」寫死成 AI智能公司 App，導致做新 App 時被拿去改既有 App；
// 現在沒有預設，這個舊預設值只在第一次升級時清掉一次（之後使用者自己選同一個 repo 不會再被清）。
const OLD_DEFAULT_CEO_REPO = 'cv3gxs-glitch/ai-company-app';
const REPO_MIGRATED_KEY = 'ai_company_ceo_repo_migrated_v1';
// 舊版曾預填、實際是臨時 token 的開頭（ghs_）；更新後看到就自動清掉
const STALE_TEMP_TOKEN_PREFIX = 'ghs_';

const MAX_MESSAGES = 120;
const MAX_TASKS = 30;
const MAX_LOGS = 120;

let state: CeoState = {
  groups: [DEFAULT_GROUP],
  activeGroupId: DEFAULT_GROUP.id,
  unread: false,
  messages: [],
  tasks: [],
  busy: false,
  stage: '',
  activeTaskId: '',
  activity: null,
  streamingText: '',
  modelChoice: '',
  queue: [],
  saveError: '',
  hydrated: false,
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

function trimMessages(list: CeoMsg[]): CeoMsg[] {
  const by: Record<string, CeoMsg[]> = {};
  const order: string[] = [];
  for (const m of list) {
    const g = m.groupId || state.activeGroupId || DEFAULT_GROUP.id;
    if (!by[g]) { by[g] = []; order.push(g); }
    by[g].push(m);
  }
  const kept: CeoMsg[] = [];
  for (const g of order) {
    const arr = by[g];
    for (const m of arr.slice(-MAX_MESSAGES)) kept.push(m);
  }
  kept.sort((a, b) => (a.at || 0) - (b.at || 0));
  return kept;
}

function trimTasks(list: CeoTask[]): CeoTask[] {
  const by: Record<string, CeoTask[]> = {};
  const order: string[] = [];
  for (const t of list) {
    const g = t.groupId || state.activeGroupId || DEFAULT_GROUP.id;
    if (!by[g]) { by[g] = []; order.push(g); }
    by[g].push(t);
  }
  const kept: CeoTask[] = [];
  for (const g of order) {
    for (const t of by[g].slice(0, MAX_TASKS)) kept.push(t);
  }
  return kept;
}

/**
 * 整理舊任務紀錄：簡單助理問答成功後不留卡；同一對話分組的建置任務只留一張，
 * 其他舊建置卡的 commit 紀錄合併到留下的那張，避免任務紀錄一直增加。
 */
function compactCeoTaskHistory(list: CeoTask[]): { list: CeoTask[]; dropped: string[]; changed: boolean } {
  const dropped: string[] = [];
  let changed = false;
  const lightweight = list.filter((t) => {
    if (t.kind === 'assistant' && t.status === 'success' && !t.plan && !t.commitSha) {
      dropped.push(t.id);
      changed = true;
      return false;
    }
    return true;
  });
  const byGroup = new Map<string, CeoTask[]>();
  for (const t of lightweight) {
    const g = t.groupId || state.activeGroupId || DEFAULT_GROUP.id;
    const arr = byGroup.get(g) || [];
    arr.push(t);
    byGroup.set(g, arr);
  }
  const keepIds = new Set<string>();
  for (const arr of byGroup.values()) {
    const apps = arr.filter((t) => t.kind === 'app');
    if (apps.length <= 1) {
      for (const t of apps) keepIds.add(t.id);
      continue;
    }
    const primary = apps.slice().sort((a, b) => {
      const aw = (a.status === 'waiting' && a.plan) || a.status === 'awaiting' ? 1 : 0;
      const bw = (b.status === 'waiting' && b.plan) || b.status === 'awaiting' ? 1 : 0;
      if (aw !== bw) return bw - aw;
      return (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0);
    })[0];
    const commits = new Map<string, CeoCommitInfo>();
    for (const t of apps) {
      for (const c of t.commits || []) commits.set(c.sha, c);
      if (t.id !== primary.id) {
        dropped.push(t.id);
        changed = true;
      }
    }
    primary.commits = Array.from(commits.values()).sort((a, b) => (a.at || 0) - (b.at || 0));
    keepIds.add(primary.id);
  }
  const out = lightweight.filter((t) => t.kind !== 'app' || keepIds.has(t.id));
  return { list: out, dropped, changed };
}


// persist 合併佇列（v0.50.92）：同一儲存鍵並發寫入排隊合併，執行時讀最新 state
const persistChains = new Map<string, Promise<void>>();
const persistQueued = new Set<string>();
function coalescePersist(key: string, run: () => Promise<void>): Promise<void> {
  if (persistQueued.has(key)) return persistChains.get(key) ?? Promise.resolve();
  persistQueued.add(key);
  const chain = (persistChains.get(key) ?? Promise.resolve()).then(async () => {
    persistQueued.delete(key);
    await run();
  });
  persistChains.set(key, chain.catch(() => undefined));
  return chain;
}

function persistMessages(): Promise<void> {
  return coalescePersist(CHAT_STORAGE, persistMessagesInner);
}
async function persistMessagesInner(): Promise<void> {
  if (isPersistPaused()) return;
  try {
    await Preferences.set({
      key: CHAT_STORAGE,
      value: JSON.stringify(state.messages),
    });
    if (state.saveError) set({ saveError: '' });
  } catch {
    // 太大或空間不足：只留每組最近幾則再試一次；還是不行就讓使用者知道
    try {
      const kept: CeoMsg[] = [];
      const seen: Record<string, number> = {};
      for (const m of [...state.messages].reverse()) {
        const g = m.groupId || state.activeGroupId || DEFAULT_GROUP.id;
        const n = (seen[g] || 0) + 1;
        if (n > 30) continue;
        seen[g] = n;
        kept.push(m);
      }
      kept.reverse();
      await Preferences.set({ key: CHAT_STORAGE, value: JSON.stringify(kept) });
      set({ saveError: 'CEO 對話紀錄太長，只存下每組最近 30 則。' });
    } catch {
      set({ saveError: 'CEO 對話紀錄存不進去（手機空間可能不足），關掉 App 後新訊息可能不見。' });
    }
  }
}

function persistTasks(): Promise<void> {
  return coalescePersist(TASKS_STORAGE, persistTasksInner);
}
async function persistTasksInner(): Promise<void> {
  if (isPersistPaused()) return;
  try {
    await Preferences.set({
      key: TASKS_STORAGE,
      value: JSON.stringify(state.tasks),
    });
  } catch {
    // 任務的紀錄與計畫比較大，存不進去時只留最近 10 件
    try {
      await Preferences.set({
        key: TASKS_STORAGE,
        value: JSON.stringify(state.tasks.slice(0, 10)),
      });
      set({ saveError: 'CEO 任務紀錄太多，只存下最近 10 件。' });
    } catch {
      set({ saveError: 'CEO 任務紀錄存不進去（手機空間可能不足）。' });
    }
  }
}

/** 訊息裡的 dataURL 媒體改存成 App 資料夾裡的檔案，免得對話紀錄愈存愈胖 */
async function offloadMessageMedia(id: string): Promise<void> {
  const msg = state.messages.find((m) => m.id === id);
  if (!msg) return;
  const [img, vid, aud] = await Promise.all([
    offloadMediaList(msg.images, 'img'),
    offloadMediaList(msg.videos, 'video'),
    offloadMediaList(msg.audios, 'audio'),
  ]);
  if (!img.changed && !vid.changed && !aud.changed) return;
  set({
    messages: state.messages.map((m) =>
      m.id === id
        ? {
            ...m,
            images: img.list ?? m.images,
            videos: vid.list ?? m.videos,
            audios: aud.list ?? m.audios,
          }
        : m,
    ),
  });
  void persistMessages().catch(() => undefined);
}

async function migrateOldMedia(): Promise<void> {
  let any = false;
  for (const m of [...state.messages]) {
    const all = [...(m.images || []), ...(m.videos || []), ...(m.audios || [])];
    if (!all.some((u) => typeof u === 'string' && u.startsWith('data:'))) continue;
    const [img, vid, aud] = await Promise.all([
      offloadMediaList(m.images, 'img'),
      offloadMediaList(m.videos, 'video'),
      offloadMediaList(m.audios, 'audio'),
    ]);
    if (!img.changed && !vid.changed && !aud.changed) continue;
    any = true;
    set({
      messages: state.messages.map((x) =>
        x.id === m.id
          ? { ...x, images: img.list ?? x.images, videos: vid.list ?? x.videos, audios: aud.list ?? x.audios }
          : x,
      ),
    });
  }
  if (any) await persistMessages();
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

/** 同步還原後重新讀取全部 CEO 狀態（保留執行中 runtime 欄位，v0.50.89） */
export async function rehydrateCeo(): Promise<void> {
  if (hydrating) await hydrating.catch(() => undefined);
  const runtime = {
    busy: state.busy,
    stage: state.stage,
    activeTaskId: state.activeTaskId,
    activity: state.activity,
    streamingText: state.streamingText,
    unread: state.unread,
  };
  hydrated = false;
  await hydrateCeo();
  if (runtime.busy) set(runtime);
}

async function hydrateCeoOnce(): Promise<void> {
  let loadError = '';
  try {
    const [chat, tasks, model, queued, groupsPref, activePref] = await Promise.all([
      Preferences.get({ key: CHAT_STORAGE }),
      Preferences.get({ key: TASKS_STORAGE }),
      Preferences.get({ key: MODEL_STORAGE }),
      Preferences.get({ key: QUEUE_STORAGE }),
      Preferences.get({ key: GROUPS_STORAGE }),
      Preferences.get({ key: ACTIVE_GROUP_STORAGE }),
    ]);
    let groups: CeoMetaGroup[] = [];
    if (groupsPref.value) {
      try {
        const g = JSON.parse(groupsPref.value);
        if (Array.isArray(g)) {
          groups = (g as CeoMetaGroup[])
            .filter((x) => x && typeof x.id === 'string' && x.id)
            .map((x) => ({ id: x.id, name: String(x.name || '1'), createdAt: Number(x.createdAt) || 0 }));
        } else {
          backupCorruptValue(GROUPS_STORAGE, groupsPref.value);
        }
      } catch {
        backupCorruptValue(GROUPS_STORAGE, groupsPref.value);
        groups = [];
      }
    }
    if (!groups.length) groups = [{ ...DEFAULT_GROUP, createdAt: Date.now() }];
    let activeGroupId = activePref.value && groups.some((g) => g.id === activePref.value)
      ? activePref.value
      : groups[0].id;
    let queue: CeoQueueItem[] = [];
    if (queued.value) {
      try {
        const q = JSON.parse(queued.value);
        if (Array.isArray(q)) queue = (q as CeoQueueItem[]).filter((x) => x && typeof x.text === 'string').map((x) => ({ ...x, groupId: x.groupId || groups[0].id, mode: x.mode === 'exec' ? 'exec' as const : x.mode === 'plan' ? 'plan' as const : undefined }));
        else backupCorruptValue(QUEUE_STORAGE, queued.value);
      } catch {
        backupCorruptValue(QUEUE_STORAGE, queued.value);
        queue = [];
      }
    }
    let messages: CeoMsg[] = [];
    let list: CeoTask[] = [];
    if (chat.value) {
      try {
        const parsed = JSON.parse(chat.value);
        if (Array.isArray(parsed)) {
          for (const raw of parsed as CeoMsg[]) {
            if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || typeof raw.text !== 'string') continue;
            messages.push({
              ...raw,
              role: raw.role === 'user' ? 'user' : 'assistant',
              images: Array.isArray(raw.images) ? raw.images : undefined,
              videos: Array.isArray(raw.videos) ? raw.videos : undefined,
              audios: Array.isArray(raw.audios) ? raw.audios : undefined,
              docNames: Array.isArray(raw.docNames) ? raw.docNames : undefined,
              at: Number(raw.at) || Date.now(),
              groupId: raw.groupId && groups.some((g) => g.id === raw.groupId) ? raw.groupId : groups[0].id,
            });
          }
        }
      } catch {
        // 這份壞了：先備一份原始字串，再把看起來完好的每一則救回來，不要整份丟掉
        loadError = '舊的 CEO 對話紀錄格式有問題，已保留備份，可用的訊息會照常顯示。';
        try {
          backupCorruptValue(CHAT_STORAGE, chat.value);
          await Preferences.set({ key: CHAT_STORAGE + '_bak', value: chat.value.slice(0, 200000) });
        } catch {
          /* 備份也存不下就算了 */
        }
      }
    }
    if (tasks.value) {
      try {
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
            groupId: t.groupId && groups.some((g) => g.id === t.groupId) ? t.groupId : groups[0].id,
            kind: t.kind || (t.repo ? 'app' : 'assistant'),
            logs: t.logs || [],
            usage: t.usage || { calls: 0, tokens: 0, chars: 0 },
            commits: t.commits || [],
          };
        });
        }
      } catch {
        try {
          backupCorruptValue(TASKS_STORAGE, tasks.value);
          await Preferences.set({ key: TASKS_STORAGE + '_bak', value: tasks.value.slice(0, 200000) });
        } catch {
          /* 備份也存不下就算了 */
        }
        loadError = (loadError ? loadError + ' ' : '') + '舊的任務紀錄讀取失敗，已保留備份，重新送出即可。';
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
      if (repoPref.value && repoPref.value.trim() === OLD_DEFAULT_CEO_REPO) {
        const mig = await Preferences.get({ key: REPO_MIGRATED_KEY });
        if (!mig.value) {
          await Preferences.set({ key: CEO_REPO_KEY, value: '' });
          await Preferences.set({ key: REPO_MIGRATED_KEY, value: '1' });
        }
      }
    } catch {
      /* 預填失敗不影響啟動 */
    }
    // 舊版沒有分組：把沒有 groupId 的任務也歸到第一組
    const fixedTasks = list.map((t) => ({
      ...t,
      groupId: t.groupId && groups.some((g) => g.id === t.groupId) ? t.groupId : groups[0].id,
    }));
    const compacted = compactCeoTaskHistory(fixedTasks);
    const rawModel = model.value || '';
    const normalizedModel = rawModel === 'local' ? '' : rawModel;
    if (rawModel !== normalizedModel) {
      void Preferences.set({ key: MODEL_STORAGE, value: normalizedModel }).catch(() => undefined).catch(() => undefined);
    }
    set({
      groups,
      activeGroupId,
      unread: false,
      messages,
      tasks: compacted.list,
      modelChoice: normalizedModel,
      busy: false,
      stage: '',
      activeTaskId: '',
      activity: null,
      streamingText: '',
      queue: queue.map((q) => ({ ...q, groupId: q.groupId || groups[0].id })),
      hydrated: true,
      saveError: loadError,
    });
    hydrated = true;
    if (compacted.changed) {
      void persistTasks().catch(() => undefined);
      for (const id of compacted.dropped) void clearCeoCheckpoint(id).catch(() => undefined);
    }
    void migrateOldMedia().catch(() => undefined);
  } catch {
    /* 整個讀不到：仍然要讓畫面能送出訊息，不要卡在沒 hydrate 的狀態 */
    set({ hydrated: true });
    hydrated = true;
  }
}

export function setCeoModelChoice(id: string): void {
  const next = id === 'local' ? '' : id;
  set({ modelChoice: next });
  void Preferences.set({ key: MODEL_STORAGE, value: next }).catch(() => undefined).catch(() => undefined);
}

/** 自動輪替：下一件任務要從哪一顆金鑰開始 */
export async function loadCeoAutoCursor(): Promise<string> {
  try {
    const { value } = await Preferences.get({ key: AUTO_CURSOR_STORAGE });
    return value || '';
  } catch {
    return '';
  }
}

export async function saveCeoAutoCursor(keyId: string): Promise<void> {
  try {
    await Preferences.set({ key: AUTO_CURSOR_STORAGE, value: keyId || '' });
  } catch {
    /* 記不住游標不影響執行 */
  }
}

export async function resetCeoAutoCursor(): Promise<void> {
  try {
    await Preferences.set({ key: AUTO_CURSOR_STORAGE, value: '' });
  } catch {
    /* ignore */
  }
}

/** 編譯時暫時改成公開、但還沒確認改回私有的 repo（放手機端，App 被關掉後仍可補救） */
export interface PendingRepoRestore {
  owner: string;
  repo: string;
  since: number;
  lastError?: string;
  /** 原本就是私有才需要還原；原本公開的 repo 絕不被改成私有 */
  wasPrivate: boolean;
}

export async function loadPendingRepoRestores(): Promise<PendingRepoRestore[]> {
  try {
    const { value } = await Preferences.get({ key: PENDING_REPO_RESTORE_STORAGE });
    if (!value) return [];
    const parsed = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((x) => x && typeof x.owner === 'string' && typeof x.repo === 'string')
      .map((x) => ({
        owner: String(x.owner),
        repo: String(x.repo),
        since: Number(x.since) || Date.now(),
        lastError: x.lastError ? String(x.lastError) : undefined,
        wasPrivate: x.wasPrivate !== false,
      }));
  } catch {
    return [];
  }
}

async function savePendingRepoRestores(list: PendingRepoRestore[]): Promise<void> {
  try {
    await Preferences.set({ key: PENDING_REPO_RESTORE_STORAGE, value: JSON.stringify(list) });
  } catch {
    /* 存不起來仍由本次任務的 finally 嘗試還原 */
  }
}

export async function addPendingRepoRestore(owner: string, repo: string, wasPrivate = true): Promise<void> {
  if (!wasPrivate) return; // 原本公開：不登記還原，絕不改成私有
  if (!owner || !repo) return;
  const list = await loadPendingRepoRestores();
  if (list.some((x) => x.owner === owner && x.repo === repo)) return;
  list.push({ owner, repo, since: Date.now(), wasPrivate: true });
  await savePendingRepoRestores(list);
}

export async function removePendingRepoRestore(owner: string, repo: string): Promise<void> {
  const list = await loadPendingRepoRestores();
  const next = list.filter((x) => !(x.owner === owner && x.repo === repo));
  if (next.length !== list.length) await savePendingRepoRestores(next);
}

export async function updatePendingRepoRestoreError(owner: string, repo: string, error: string): Promise<void> {
  const list = await loadPendingRepoRestores();
  const next = list.map((x) =>
    x.owner === owner && x.repo === repo ? { ...x, lastError: error.slice(0, 300) } : x,
  );
  await savePendingRepoRestores(next);
}

/** 金鑰暫時冷卻表：keyId → 到期毫秒（金鑰錯誤、被限流或額度用完時跳過一段時間） */
export async function loadCeoModelCooldown(): Promise<Record<string, number>> {
  try {
    const { value } = await Preferences.get({ key: MODEL_COOLDOWN_STORAGE });
    if (!value) return {};
    const parsed = JSON.parse(value);
    if (!parsed || typeof parsed !== 'object') return {};
    const out: Record<string, number> = {};
    for (const [id, until] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof until === 'number' && Number.isFinite(until)) out[id] = until;
    }
    return out;
  } catch {
    return {};
  }
}

export async function saveCeoModelCooldown(map: Record<string, number>): Promise<void> {
  try {
    await Preferences.set({ key: MODEL_COOLDOWN_STORAGE, value: JSON.stringify(map) });
  } catch {
    /* 冷卻表存不起來只影響下次開 App 的輪替順序 */
  }
}

/** 佇列在背景替某一組執行時的組別（不改動使用者畫面正在看的組） */
let runGroup = '';
export function setCeoRunGroup(id: string): void {
  runGroup = id || '';
}
export function getCeoRunGroup(): string {
  return runGroup;
}

export function addCeoMessage(msg: Omit<CeoMsg, 'id' | 'at'> & { id?: string; at?: number }): CeoMsg {
  let gid = msg.groupId;
  if (!gid) {
    // 任務的訊息跟著那件任務的組別走；使用者自己打的訊息一律進目前打開的這一組，
    // 不在背景替別組跑佇列時也不污染那一組。
    if (msg.taskId) {
      const t = state.tasks.find((x) => x.id === msg.taskId);
      gid = t?.groupId;
    }
    gid = gid || runGroup || state.activeGroupId || state.groups[0]?.id || DEFAULT_GROUP.id;
  }
  const full: CeoMsg = {
    id: msg.id || makeId('m_'),
    at: msg.at || Date.now(),
    ...msg,
    groupId: gid,
  };
  const messages = trimMessages([...state.messages, full]);
  set({ messages });
  void persistMessages().catch(() => undefined);
  void offloadMessageMedia(full.id).catch(() => undefined);
  return full;
}

export function deleteCeoMessage(id: string): void {
  recordTombstone('ceo-conversation', id);
  set({ messages: state.messages.filter((m) => m.id !== id) });
  void persistMessages().catch(() => undefined);
}

export function upsertCeoTask(task: CeoTask): void {
  const existsTask = state.tasks.find((t) => t.id === task.id);
  const resolved: CeoTask = {
    ...task,
    groupId: task.groupId || existsTask?.groupId || runGroup || state.activeGroupId || state.groups[0]?.id || DEFAULT_GROUP.id,
  };
  const tasks = existsTask
    ? state.tasks.map((t) => (t.id === task.id ? { ...resolved, updatedAt: Date.now() } : t))
    : [{ ...resolved, updatedAt: Date.now() }, ...state.tasks];
  set({ tasks: trimTasks(tasks) });
  void persistTasks().catch(() => undefined);
}

export function patchCeoTask(id: string, patch: Partial<CeoTask>): CeoTask | null {
  const prev = state.tasks.find((t) => t.id === id);
  if (!prev) return null;
  const found: CeoTask = { ...prev, ...patch, updatedAt: Date.now() };
  const becameFinal =
    !!patch.status &&
    patch.status !== prev.status &&
    (patch.status === 'success' || patch.status === 'failed' || patch.status === 'stopped');
  const tasks = state.tasks.map((t) => (t.id === id ? found : t));
  const simpleAssistantSuccess =
    found.kind === 'assistant' && found.status === 'success' && !found.plan && !found.commitSha;
  set({ tasks, unread: becameFinal && !simpleAssistantSuccess ? true : state.unread });
  void persistTasks().catch(() => undefined);
  return found;
}

export function getCeoTask(id: string): CeoTask | null {
  return state.tasks.find((t) => t.id === id) || null;
}

export function findWaitingTask(groupId?: string): CeoTask | null {
  const gid = groupId || runGroup || state.activeGroupId;
  return state.tasks.find((t) => t.status === 'waiting' && t.plan && (!gid || !t.groupId || t.groupId === gid)) || null;
}

export function findAskingTask(groupId?: string): CeoTask | null {
  const gid = groupId || runGroup || state.activeGroupId;
  return state.tasks.find((t) => t.status === 'awaiting' && !!t.pendingQuestion && (!gid || !t.groupId || t.groupId === gid)) || null;
}

/** 記一行執行紀錄（時間軸），最多留 120 行 */
export function addCeoTaskLog(taskId: string, kind: string, text: string): void {
  const t = getCeoTask(taskId);
  if (!t) return;
  const entry: CeoLogEntry = { at: Date.now(), kind, text: text.replace(/\s+/g, ' ').trim().slice(0, 500) };
  const logs = [...(t.logs || []), entry].slice(-MAX_LOGS);
  patchCeoTask(taskId, { logs });
  setCeoActivity({ taskId, kind, text: entry.text });
}

let activitySeq = 0;

/** 更新「思考中」旁邊那一行動作句；只存在記憶體，不存檔 */
export function setCeoActivity(input: { taskId: string; kind: string; text: string }): void {
  const text = input.text.replace(/\s+/g, ' ').trim().slice(0, 240);
  if (!text) return;
  const cur = state.activity;
  if (cur && cur.taskId === input.taskId && cur.text === text) return;
  state = {
    ...state,
    activity: { taskId: input.taskId, kind: input.kind, text, at: Date.now(), seq: ++activitySeq },
  };
  emit();
}

export function clearCeoActivity(): void {
  if (state.activity) set({ activity: null });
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
  const gid = state.activeGroupId;
  recordTombstones([
    ...state.messages.filter((m) => m.groupId === gid).map((m) => ({ kind: 'ceo-conversation' as const, id: m.id })),
    ...state.tasks.filter((t) => t.groupId === gid).map((t) => ({ kind: 'ceo-task' as const, id: t.id })),
  ]);
  const gone = state.tasks.filter((t) => t.groupId === gid).map((t) => t.id);
  for (const id of gone) void clearCeoCheckpoint(id).catch(() => undefined);
  for (const q of state.queue.filter((q) => q.groupId === gid)) cancelTaskRecord(ceoQueueTaskId(q.id), '已取消排隊');
  set({
    messages: state.messages.filter((m) => m.groupId !== gid),
    tasks: state.tasks.filter((t) => t.groupId !== gid),
    queue: state.queue.filter((q) => q.groupId !== gid),
    stage: '',
    activeTaskId: '',
    activity: null,
    streamingText: '',
  });
  void persistMessages().catch(() => undefined);
  void persistTasks().catch(() => undefined);
  void persistQueue().catch(() => undefined);
}

// ---- 對話分組 ----

function persistGroups(): Promise<void> {
  return coalescePersist(GROUPS_STORAGE, persistGroupsInner);
}
async function persistGroupsInner(): Promise<void> {
  if (isPersistPaused()) return;
  try {
    await Promise.all([
      Preferences.set({ key: GROUPS_STORAGE, value: JSON.stringify(state.groups) }),
      Preferences.set({ key: ACTIVE_GROUP_STORAGE, value: state.activeGroupId }),
    ]);
  } catch {
    /* 存不下就算了 */
  }
}

export function setActiveCeoGroup(id: string): void {
  if (!state.groups.some((g) => g.id === id) || state.activeGroupId === id) return;
  set({ activeGroupId: id });
  void persistGroups().catch(() => undefined);
}

export function addCeoGroup(): CeoMetaGroup {
  const used = new Set(state.groups.map((g) => g.name));
  let n = state.groups.length + 1;
  while (used.has(String(n))) n++;
  const g: CeoMetaGroup = { id: makeId('g_'), name: String(n), createdAt: Date.now() };
  set({ groups: [...state.groups, g], activeGroupId: g.id });
  void persistGroups().catch(() => undefined);
  return g;
}

/** 幫某一組改名（空字串或全空白不改）。 */
export function renameCeoGroup(id: string, name: string): boolean {
  const nm = name.trim().slice(0, 16);
  if (!nm) return false;
  if (!state.groups.some((g) => g.id === id)) return false;
  if (state.groups.find((g) => g.id === id)?.name === nm) return true;
  set({ groups: state.groups.map((g) => (g.id === id ? { ...g, name: nm } : g)) });
  void persistGroups().catch(() => undefined);
  return true;
}

/** 刪除整組（含該組訊息、任務、佇列）；最後一組不能刪。 */
export function deleteCeoGroup(id: string): boolean {
  if (state.groups.length <= 1) return false;
  if (state.busy && state.tasks.some((t) => t.groupId === id && (t.status === 'running' || t.status === 'planning' || t.id === state.activeTaskId))) return false;
  const groups = state.groups.filter((g) => g.id !== id);
  if (groups.length === state.groups.length) return false;
  recordTombstones([
    { kind: 'ceo-group' as const, id },
    ...state.messages.filter((m) => m.groupId === id).map((m) => ({ kind: 'ceo-conversation' as const, id: m.id })),
    ...state.tasks.filter((t) => t.groupId === id).map((t) => ({ kind: 'ceo-task' as const, id: t.id })),
  ]);
  const gone = state.tasks.filter((t) => t.groupId === id).map((t) => t.id);
  for (const tid of gone) void clearCeoCheckpoint(tid).catch(() => undefined);
  for (const q of state.queue.filter((q) => q.groupId === id)) cancelTaskRecord(ceoQueueTaskId(q.id), '已取消排隊');
  const activeGroupId = state.activeGroupId === id ? groups[0].id : state.activeGroupId;
  set({
    groups,
    activeGroupId,
    messages: state.messages.filter((m) => m.groupId !== id),
    tasks: state.tasks.filter((t) => t.groupId !== id),
    queue: state.queue.filter((q) => q.groupId !== id),
  });
  void persistGroups().catch(() => undefined);
  void persistMessages().catch(() => undefined);
  void persistTasks().catch(() => undefined);
  void persistQueue().catch(() => undefined);
  return true;
}

/** 打開 CEO 頁時把完成／失敗未讀提示清掉。 */
export function markCeoSeen(): void {
  if (state.unread) set({ unread: false });
}

/** 這一組的訊息與任務（畫面用）。 */
export function groupOf(stateNow: CeoState, groupId?: string): { messages: CeoMsg[]; tasks: CeoTask[]; index: number } {
  const gid = groupId || stateNow.activeGroupId;
  const index = Math.max(0, stateNow.groups.findIndex((g) => g.id === gid));
  return {
    messages: stateNow.messages.filter((m) => (m.groupId || stateNow.groups[0]?.id) === gid),
    tasks: stateNow.tasks.filter((t) => (t.groupId || stateNow.groups[0]?.id) === gid),
    index,
  };
}

// ---- 訊息佇列：任務還在跑時先排隊，做完自動接著處理 ----

function persistQueue(): Promise<void> {
  return coalescePersist(QUEUE_STORAGE, persistQueueInner);
}
async function persistQueueInner(): Promise<void> {
  if (isPersistPaused()) return;
  try {
    await Preferences.set({ key: QUEUE_STORAGE, value: JSON.stringify(state.queue) });
  } catch {
    /* 存不下就算了 */
  }
}

/** TaskMachine 佇列紀錄 id（與 CEO 任務本身的紀錄分開） */
export function ceoQueueTaskId(queueId: string): string {
  return 'ceo-queue:' + queueId;
}

function registerQueued(item: CeoQueueItem): void {
  createTaskRecord({
    id: ceoQueueTaskId(item.id),
    kind: 'ceo',
    label: item.text,
    step: '排隊中',
    resumeRef: ceoQueueTaskId(item.id),
  });
}

export function enqueueCeoMessage(item: Omit<CeoQueueItem, 'id' | 'at'> & { groupId?: string }): CeoQueueItem {
  const full: CeoQueueItem = {
    id: makeId('q_'),
    groupId: item.groupId || state.activeGroupId,
    at: Date.now(),
    text: item.text,
    images: item.images,
    docsText: item.docsText,
    docNames: item.docNames,
    mode: item.mode,
  };
  set({ queue: [...state.queue, full] });
  void persistQueue().catch(() => undefined);
  // TaskMachine：排隊訊息登記 queued，輪到它或被取消時再轉移（行為不變）
  registerQueued(full);
  return full;
}

export function shiftCeoQueue(): CeoQueueItem | null {
  if (state.queue.length === 0) return null;
  const [first, ...rest] = state.queue;
  set({ queue: rest });
  void persistQueue().catch(() => undefined);
  // TaskMachine：出列開始處理（舊佇列沒有紀錄時先補建 queued 再轉 running）
  registerQueued(first);
  transitionTask(ceoQueueTaskId(first.id), 'running', { step: '開始處理' });
  return first;
}

export function removeCeoQueued(id: string): void {
  set({ queue: state.queue.filter((q) => q.id !== id) });
  void persistQueue().catch(() => undefined);
  cancelTaskRecord(ceoQueueTaskId(id), '已取消排隊');
}

/** 清除佇列：有給 groupId 只清那一組，沒給才全部清空。 */
export function clearCeoQueue(groupId?: string): void {
  const removed = groupId ? state.queue.filter((q) => q.groupId === groupId) : state.queue;
  set({ queue: groupId ? state.queue.filter((q) => q.groupId !== groupId) : [] });
  void persistQueue().catch(() => undefined);
  for (const q of removed) cancelTaskRecord(ceoQueueTaskId(q.id), '已取消排隊');
}

// ---- 執行中斷點：暫存的檔案修改存起來，App 被關掉或停止後「繼續」不用從頭 ----

export interface CeoCheckpointMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface CeoCheckpoint {
  stagedWrites: Record<string, string>;
  stagedDeletes: string[];
  filesTouched: string[];
  selfChecked: boolean;
  /** 執行中提問暫停時保存的對話與狀態，回答後接續 */
  messages?: CeoCheckpointMessage[];
  mode?: 'plan' | 'exec' | 'assistant';
  state?: {
    buildState?: 'none' | 'ok' | 'failed' | 'billing';
    lastFingerprint?: string;
    nudgeCount?: number;
    savedSummary?: string;
    iterations?: number;
    consecutiveNoOp?: number;
    activeModelKey?: string;
    activeModelLabel?: string;
    activeModelKeyId?: string;
    modelDirty?: boolean;
  };
  /** 身分（v0.50.88）：這份暫存基於哪個 repo 的哪個 commit；還原前驗證 */
  repo?: string;
  baseHeadSha?: string;
  fingerprint?: string;
  /** 呼叫端宣告 staged 是完整快照（合併時允許縮小）；存檔後不保留此旗標 */
  stagedSnapshot?: boolean;
  updatedAt: number;
}

/** checkpoint 讀寫序列化（v0.50.88）：所有 save/load/clear 排隊執行，
 *  不再 read-modify-write 競態互相覆蓋 */
let checkpointQueue: Promise<unknown> = Promise.resolve();
function withCheckpointLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = checkpointQueue.then(fn, fn);
  checkpointQueue = run.catch(() => undefined);
  return run;
}

async function readAllCheckpoints(): Promise<Record<string, CeoCheckpoint>> {
  const { value } = await Preferences.get({ key: CHECKPOINT_STORAGE });
  if (!value) return {};
  try {
    const parsed = JSON.parse(value);
    if (parsed && typeof parsed === 'object') return parsed as Record<string, CeoCheckpoint>;
  } catch {
    /* 損壞就當空的 */
  }
  return {};
}

export async function saveCeoCheckpoint(taskId: string, cp: Omit<CeoCheckpoint, 'updatedAt'>): Promise<void> {
  await withCheckpointLock(async () => {
    try {
      const all = await readAllCheckpoints();
      // 合併而非覆蓋（v0.50.88）：沒帶的欄位（對話/狀態/身分）保留舊的
      const merged = mergeCheckpoint(all[taskId] ?? null, cp as CeoCheckpoint);
      all[taskId] = { ...merged, updatedAt: Date.now() };
      // 只留最近 8 個任務的中斷點，避免儲存越來越大
      const keys = Object.keys(all).sort((a, b) => (all[a].updatedAt || 0) - (all[b].updatedAt || 0));
      while (keys.length > 8) delete all[keys.shift() as string];
      await Preferences.set({ key: CHECKPOINT_STORAGE, value: JSON.stringify(all) });
    } catch {
      /* 存不下就算了 */
    }
  });
}

export async function loadCeoCheckpoint(taskId: string): Promise<CeoCheckpoint | null> {
  return withCheckpointLock(async () => {
    try {
      const all = await readAllCheckpoints();
      return all[taskId] ?? null;
    } catch {
      return null;
    }
  });
}

export async function clearCeoCheckpoint(taskId: string): Promise<void> {
  await withCheckpointLock(async () => {
    try {
      const all = await readAllCheckpoints();
      if (all[taskId]) {
        delete all[taskId];
        await Preferences.set({ key: CHECKPOINT_STORAGE, value: JSON.stringify(all) });
      }
    } catch {
      /* ignore */
    }
  });
}

export function deleteCeoTask(id: string): void {
  if (state.busy && state.activeTaskId === id) return;
  set({ tasks: state.tasks.filter((t) => t.id !== id) });
  void persistTasks().catch(() => undefined);
  void clearCeoCheckpoint(id).catch(() => undefined);
}

/** 任務剛跑完（還在 busy 收尾中）時直接移除紀錄卡，例如成功的簡單問答 */
export function discardCeoTask(id: string): void {
  const next = state.tasks.filter((t) => t.id !== id);
  if (next.length === state.tasks.length) return;
  set({ tasks: next });
  void persistTasks().catch(() => undefined);
  void clearCeoCheckpoint(id).catch(() => undefined);
}

// ---- 設定讀寫（repo、GitHub 連線沿用編譯機的 key） ----

export async function loadCeoRepo(): Promise<string> {
  const { value } = await Preferences.get({ key: CEO_REPO_KEY });
  return value && value.trim() ? value.trim() : '';
}

export async function saveCeoRepo(slug: string): Promise<void> {
  await Preferences.set({ key: CEO_REPO_KEY, value: slug.trim() });
}

export interface GhConn {
  token: string;
  login: string;
  visibility: 'public' | 'private';
  /** 編譯時自動把私有 repo 改公開，編完改回私有 */
  autoPublicOnBuild?: boolean;
  /** 編譯完成自動下載 APK 到手機（預設開） */
  autoDownloadApk?: boolean;
}

export async function loadGhConn(): Promise<GhConn> {
  const [t, l, v, ap, ad] = await Promise.all([
    Preferences.get({ key: CEO_TOKEN_KEY }),
    Preferences.get({ key: CEO_LOGIN_KEY }),
    Preferences.get({ key: CEO_VIS_KEY }),
    Preferences.get({ key: CEO_AUTO_PUBLIC_KEY }),
    Preferences.get({ key: CEO_AUTO_DOWNLOAD_KEY }),
  ]);
  const token = t.value || '';
  const autoPublicOnBuild = ap.value === '1';
  const autoDownloadApk = ad.value !== '0';
  if (token.startsWith(STALE_TEMP_TOKEN_PREFIX)) {
    try {
      await Preferences.set({ key: CEO_TOKEN_KEY, value: '' });
      await Preferences.set({ key: CEO_LOGIN_KEY, value: '' });
    } catch {
      /* 清不掉也照空值處理 */
    }
    return { token: '', login: '', visibility: v.value === 'public' ? 'public' : 'private', autoPublicOnBuild, autoDownloadApk };
  }
  return {
    token,
    login: token ? l.value || '' : '',
    visibility: v.value === 'public' ? 'public' : 'private',
    autoPublicOnBuild,
    autoDownloadApk,
  };
}

export async function saveGhConn(conn: GhConn): Promise<void> {
  const tasks: Promise<void>[] = [
    Preferences.set({ key: CEO_TOKEN_KEY, value: conn.token }).then(() => undefined),
    Preferences.set({ key: CEO_LOGIN_KEY, value: conn.login }).then(() => undefined),
    Preferences.set({ key: CEO_VIS_KEY, value: conn.visibility }).then(() => undefined),
  ];
  if (conn.autoPublicOnBuild !== undefined) {
    tasks.push(
      Preferences.set({ key: CEO_AUTO_PUBLIC_KEY, value: conn.autoPublicOnBuild ? '1' : '0' }).then(() => undefined),
    );
  }
  if (conn.autoDownloadApk !== undefined) {
    tasks.push(
      Preferences.set({ key: CEO_AUTO_DOWNLOAD_KEY, value: conn.autoDownloadApk === false ? '0' : '1' }).then(() => undefined),
    );
  }
  await Promise.all(tasks);
}

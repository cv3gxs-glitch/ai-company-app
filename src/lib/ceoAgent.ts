// CEO 代理人（0.42.0）：先規劃等使用者按「開始做」→ 執行（寫程式推 GitHub 編譯修錯，或直接用 App 全能力完成）
// 支援專案記憶、程式碼工具、產物串接、用量與執行紀錄、停止取消編譯、還原到上次穩定版。

import { PLANNING_ANGLES } from './roundtableLensCore';
import { chat, pumpLlmTimers, type ChatMessage } from './llm';
import { codingScore } from './brains';
import {
  classifyWithMemories,
  filterBrains,
  nextIndexWithinTier,
  rotateWithinTier,
  type BrainTierVerdict,
} from './brainTierCore';
import { unzipSync } from 'fflate';
import { isCodingOnlyKey, isNonTextKey, type AppSettings, type KeyEntry } from './store';
import { modelStats, modelStatsKey, recordPerf } from './perf';
import { capabilityPriorForModel, diversifyRanked, estimatePromptTokens, softCapTokens, tpmBudgetFor } from './modelRouter';
import { rankKeys, toRouteCandidate } from './routeCandidate';
import { recordDiag, recordError } from './diagnostics';
import { formatMemoryPrompt } from './memoryProfile';
import { formatSkillsPrompt } from './skillStore';
import { formatGoalsPrompt } from './goalStore';
import { scheduleMemoryExtraction } from './memoryExtract';
import { loadKeys, loadSettings, saveKeys } from './store';
import { isPaymentErrorText, isRoutableKey, paidIsolatedMessage, routableKeys } from './paidModelCore';
import {
  appendReadFailureAction,
  artifactEntryViolation,
  artifactSizeViolation,
  commitConflicts,
  deleteStagedDecision,
  knownBuildWorkflow,
  matchBuildRun,
  validateCheckpointIdentity,
} from './ceoSafetyCore';
import { classifyBuildError, compileErrorDigest, extractErrorLog } from './buildLog';
import { isAbortError, makeAbortError } from './appError';
import {
  cancelTaskRecord,
  createTaskRecord,
  failTaskRecord,
  getTaskRecord,
  interruptTaskRecord,
  markStaleRunningInterrupted,
  setTaskRecordTier,
  startTaskRecord,
  succeedTaskRecord,
  updateTaskStep,
  waitUserTaskRecord,
} from './taskMachine';
import {
  PARALLEL_READONLY_TOOL_NAMES,
  PLAN_ALLOWED_TOOL_NAMES,
  PLAN_BLOCKED_WRITE_TOOL_NAMES,
  TOOL_INTENT_LABELS,
  getToolDef,
  isToolLoaded,
  selectToolGroups,
  toolActionLabel,
  toolIntentGroups,
  type ToolIntentGroup,
} from './toolRegistry';
import { isNative, LocalModel } from './native';
import {
  GhConflictError,
  GhHttpError,
  cancelWorkflowRun,
  dispatchWorkflowInputs,
  ensureRepo,
  ensureInitialCommit,
  getArtifactZip,
  getBranchHead,
  getCommitDetail,
  getJobLogs,
  getLogin,
  getReleaseByTag,
  repoExists,
  getRepo,
  setRepoVisibility,
  getRepoFile,
  getRepoTree,
  getRunJobs,
  latestRelease,
  listRunArtifacts,
  listRuns,
  listMyRepos,
  pushChanges,
  revertToTree,
  searchCode,
  workflowFilesIn,
  type GhCommitDetail,
  type GhJob,
  type GhRelease,
  type GhRepo,
  type GhRun,
  type GhTreeEntry,
} from './githubBuild';
import { singleFileProject, workflowYml } from './androidTemplate';
import {
  stopLiveTranslate,
  runCeoTool,
  type CeoArtifact,
  type CeoToolCtx,
  type CeoToolResult,
} from './ceoTools';
import { formatCapabilitySnapshot, snapshotCapabilities } from './ceoCapabilities';
import { addRepoHistory, addRepoNote, formatProjectMap, formatRepoMemory, getRepoMemory, rememberRepoSummary, updateRepoProjectMap, type ProjectMap } from './ceoMemory';
import {
  formatModelMemoryPrompt,
  listModelMemories,
  modelCompileStats,
  modelMemoryKey,
  parseTooLargeError,
  recordModelCompileResult,
  recordModelFailure,
  recordModelSuccess,
  type ModelMemory,
} from './modelMemory';
import {
  addCeoMessage,
  addCeoTaskLog,
  addCeoUsage,
  clearCeoActivity,
  clearCeoCheckpoint,
  discardCeoTask,
  clearCeoStreaming,
  enqueueCeoMessage,
  findAskingTask,
  findWaitingTask,
  loadCeoCheckpoint,
  saveCeoCheckpoint,
  loadCeoAutoCursor,
  saveCeoAutoCursor,
  loadPendingRepoRestores,
  addPendingRepoRestore,
  removePendingRepoRestore,
  updatePendingRepoRestoreError,
  loadCeoModelCooldown,
  saveCeoModelCooldown,
  shiftCeoQueue,
  getCeoState,
  getCeoTask,
  hydrateCeo,
  loadCeoRepo,
  loadGhConn,
  saveCeoRepo,
  patchCeoTask,
  setCeoPlanStep,
  getCeoRunGroup,
  setCeoRunGroup,
  setCeoActivity,
  setCeoRuntime,
  setCeoStreaming,
  upsertCeoTask,
  type CeoCommitInfo,
  type CeoCheckpoint,
  type CeoRequirementCheck,
  type CeoVerification,
  type CeoPlan,
  type CeoTask,
  type CeoTaskKind,
} from './ceoStore';
import {
  cleanIncoming,
  extractExplicitRepo,
  extractRepoTarget,
  isAppIntent,
  isNewAppIntent,
  looksLikeRepoAction,
  needsPlanForAssistant,
  parseCeoResponse,
  sanitizeRepoName,
  visibleStreamText,
} from './ceoParse';
export type { CeoAction } from './ceoParse';
import {
  assistantStartPrompt,
  buildSystemPrompt,
  initialExecPrompt,
  initialPlanPrompt,
  normalizePlan,
  planMessageText,
  planToText,
} from './ceoPrompt';
import { createStreamThrottle, type StreamThrottle } from './streamThrottle';
import {
  COMPRESS_MAX_PER_RUN,
  COMPRESS_TIMEOUT_MS,
  DIFFICULTY_LABELS,
  ROUNDTABLE_MAX_PANEL,
  ROUNDTABLE_TIMEOUT_MS,
  actionFingerprint,
  applyCompression,
  askUserRejectedLine,
  buildCompressionInput,
  buildTaskStateBlock,
  canAskUser,
  classifyDifficulty,
  classifyIntentByRules,
  compileErrorFingerprint,
  compressionSystemPrompt,
  decideFinishCheck,
  finishBounceLine,
  finishCheckGate,
  finishIncompleteNote,
  formatRoundtableCritique,
  isLargeEdit,
  maybeToolFailureText,
  nextRepeat,
  parseFinishCheck,
  planHistoryCompression,
  reflectionSystemPrompt,
  repeatWarning,
  roundtableCritiqueSystemPrompt,
  shouldRunPlanningRoundtable,
  stripTaskStateBlock,
  toolFailureLine,
  validateCompressionSummary,
  withToolFailureFeedback,
  type CeoIntentMode,
  type DifficultyTier,
  type RepeatState,
} from './ceoGuards';
import {
  VERIFIER_MAX_ATTEMPTS,
  VERIFIER_TIMEOUT_MS,
  blockingIssues,
  buildVerifierInput,
  decideVerifier,
  formatIssueLine,
  formatVerificationBadge,
  parseVerifierVerdict,
  rankVerifierCandidates,
  verifierBounceLine,
  verifierGate,
  verifierSystemPrompt,
  type ImportantKind,
  type VerificationBadge,
} from './verifierCore';
import {
  ensureSourceAppendix,
  extractSources,
  formatSourcesForVerifier,
  isResearchRequirement,
  markUnsupportedClaims,
  reportTitleOf,
  shouldSaveReport,
  type ResearchSource,
} from './reportArtifactCore';
import { saveReportArtifact } from './reportStore';
import {
  evidenceAppendixLines,
  extractToolEvidence,
  filterFalseVerifierIssues,
  formatEvidenceForVerifier,
  type ToolEvidence,
} from './evidenceCore';

// 取消錯誤已一般化到 appError（強化階段 4）：共用 '__APP_ABORT__'，
// 舊 '__CEO_ABORT__' 仍被 isAbortError 認得，CEO 行為不變。
function abortError(): Error {
  return makeAbortError();
}

function isAbort(e: unknown): boolean {
  return isAbortError(e);
}

function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError();
}

interface BgWaiter {
  timer: number;
  due: number;
  done: () => void;
}
const bgWaiters = new Set<BgWaiter>();
let bgPumpCount = 0;
let lastBgHeartbeatLogAt = 0;
let bgVisibilityHooked = false;

function pumpBgWaiters(): void {
  const now = Date.now();
  for (const w of Array.from(bgWaiters)) {
    if (now >= w.due) {
      bgWaiters.delete(w);
      w.done();
    }
  }
}

/** 背景心跳醒來或回到前景時，讓等待與模型請求的逾時計時都往前檢查一次 */
function pumpAllTimers(): void {
  pumpBgWaiters();
  pumpLlmTimers();
}

/** 原生前景服務每秒呼叫一次，讓背景時的等待計時不靠被系統節流的 setTimeout */
function installCeoBgPump(): void {
  if (typeof window === 'undefined') return;
  const w = window as unknown as { __ceoBgPump?: () => void; __ceoStopFromNotification?: () => void };
  // 通知列「停止」按鈕（v0.50.84）：原生服務呼叫這支，等同在 App 內按停止
  w.__ceoStopFromNotification = () => stopCeo();
  if (!bgVisibilityHooked && typeof document !== 'undefined') {
    bgVisibilityHooked = true;
    document.addEventListener('visibilitychange', () => {
      // 背景時模型串流可能被系統暫停，回到前景先檢查逾時，讓卡住的請求能中止重試
      pumpAllTimers();
      // 切到背景的當下再確認一次前景服務還活著（v0.50.84，避免服務被系統收掉沒人重啟）
      if (document.visibilityState === 'hidden' && activeCtx && isNative()) {
        void LocalModel.ceoKeepAlive({
          title: 'CEO 工作中：' + activeCtx.task.title,
          text: activeCtx.task.phase || '背景執行中',
        }).catch(() => undefined);
      }
    });
  }
  if (w.__ceoBgPump) return;
  w.__ceoBgPump = () => {
    bgPumpCount += 1;
    pumpAllTimers();
    if (activeCtx) {
      const now = Date.now();
      if (document.visibilityState === 'hidden' && now - lastBgHeartbeatLogAt >= 60000) {
        lastBgHeartbeatLogAt = now;
        logTask(activeCtx.task.id, 'bg', `背景執行心跳正常（已收到 ${bgPumpCount} 次喚醒）`);
        if (isNative()) {
          void LocalModel.ceoKeepAlive({
            title: 'CEO 工作中：' + activeCtx.task.title,
            text: activeCtx.task.phase || '背景執行中',
          }).catch(() => undefined);
        }
      }
    }
  };
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    let settled = false;
    let timer = 0;
    let waiter: BgWaiter | null = null;
    let onAbort: () => void = () => undefined;
    const cleanup = () => {
      if (waiter) bgWaiters.delete(waiter);
      if (timer) window.clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const finish = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(abortError());
    };
    timer = window.setTimeout(finish, ms);
    waiter = { timer, due: Date.now() + ms, done: finish };
    bgWaiters.add(waiter);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

let currentAbort: AbortController | null = null;
/** 本輪 beginRun 的任務 id，供 finishRun 對應 TaskMachine 收尾 */
let currentRunTaskId = '';
let activeCtx: RunCtx | null = null;
let lastRunInput: CeoRunInput | null = null;
let pumping = false;
/** 使用者按了停止：做完後的收尾不要再自動開跑排隊的訊息 */
let stoppedByUser = false;
/** 一次只准一個入口（送出／核准／改計畫／續跑／重試）真的開始跑，避免連按兩下並行 */
let runLock = 0;
let runLockAt = 0;
let runLockOwner = '';

export function stopCeo(): void {
  stoppedByUser = true;
  currentAbort?.abort();
  if (isNative()) {
    void LocalModel.cancelVideo().catch(() => undefined).catch(() => undefined);
    void LocalModel.ceoStopKeepAlive().catch(() => undefined).catch(() => undefined);
  }
}

/** 使用者明確取消（不是暫停）的任務：結束時清掉 checkpoint，不留暫存 */
let cancelRequestedTaskId = '';

function logTask(taskId: string, kind: string, text: string): void {
  try {
    // TaskMachine：同步目前步驟（只在 running 時、內部節流，不影響流程）
    updateTaskStep(taskId, text);
    addCeoTaskLog(taskId, kind, text);
    setCeoActivity({ taskId, kind, text });
  } catch {
    /* 紀錄失敗不影響流程 */
  }
}


/** 重複動作偵測（v0.50.60）：逐一餵入本輪動作指紋，連續 3 次相同回傳警告
 *  （呼叫端注入下一輪訊息並強制換模型）；介入後重置計數，避免每輪都警告。 */
function noteActionRepeat(
  ctx: RunCtx,
  actions: Array<{ tool: string; args?: Record<string, unknown> }>,
): string | null {
  let warning: string | null = null;
  for (const a of actions) {
    const fp = actionFingerprint(a.tool, a.args || {});
    const { state, repeated } = nextRepeat(ctx.repeat, fp);
    ctx.repeat = state;
    if (repeated) {
      warning = repeatWarning(a.tool, state.streak);
      recordDiag({
        category: 'tool',
        source: 'ceo.repeat-action',
        message: `連續 ${state.streak} 次相同參數呼叫 ${a.tool}，注入警告並強制換模型`,
        meta: { tool: a.tool, streak: state.streak, fingerprint: fp },
      });
      logTask(ctx.task.id, 'retry', `重複動作偵測：連續 ${state.streak} 次相同參數呼叫 ${a.tool}，下一輪強制換模型`);
      ctx.repeat = null;
    }
  }
  return warning;
}

/**
 * 未載入工具擴組（v0.50.61）：模型呼叫了已知但未載入意圖組的工具時不硬失敗，
 * 把該組加入載入清單、重建系統提示，回傳請模型下一輪照格式重試的訊息。
 * 已載入（或 core）回 null，照常執行。
 */
function expandToolGroupIfNeeded(ctx: RunCtx, name: string): string | null {
  if (!getToolDef(name) || isToolLoaded(name, ctx.toolGroups)) return null;
  const group = toolIntentGroups(name).find((g) => g !== 'core') || 'system';
  ctx.toolGroups = [...ctx.toolGroups, group];
  ctx.systemPrompt = buildSystemPrompt(ctx);
  recordDiag({
    category: 'tool',
    source: 'ceo.tool-group.expand',
    message: `模型呼叫未載入工具 ${name}，自動載入「${TOOL_INTENT_LABELS[group]}」組並請其重試`,
    meta: { tool: name, group, loaded: ctx.toolGroups.join(',') },
  });
  logTask(ctx.task.id, 'tool', `自動載入「${TOOL_INTENT_LABELS[group]}」工具組（模型要用 ${name}）`);
  return (
    `${name}：這個工具屬於「${TOOL_INTENT_LABELS[group]}」組，剛才系統提示還沒載入它的說明，所以這次沒有執行（不是失敗）。` +
    `系統已把該組完整說明載入，請下一輪照正確參數格式重新呼叫 ${name}。`
  );
}

/** 真正不認得的工具：不硬失敗，告訴模型目前載入與可自動載入的組 */
function unknownToolLine(ctx: RunCtx, name: string): string {
  const loaded = ['core', ...ctx.toolGroups].map((g) => TOOL_INTENT_LABELS[g as ToolIntentGroup]).join('、');
  return (
    `${name}：沒有這個工具。目前已載入的工具組：${loaded}；` +
    '其他組的工具名稱列在系統提示的【尚未載入的工具組】索引，照名稱呼叫就會自動載入該組說明。' +
    '請改用清單裡存在的工具名稱，不要自創工具名。'
  );
}

/** 記錄本輪動作與卡點，供任務狀態注入與 finish 自檢使用 */
function noteRoundActions(
  ctx: RunCtx,
  actions: Array<{ tool: string; args?: Record<string, unknown> }>,
  resultLines: string[],
): void {
  for (const a of actions) {
    const path = typeof a.args?.path === 'string' ? ' ' + a.args.path : '';
    ctx.recentActions.push(a.tool + path);
  }
  if (ctx.recentActions.length > 24) ctx.recentActions = ctx.recentActions.slice(-24);
  ctx.totalActions += actions.length;
  const failures = resultLines.filter((l) => /失敗：|被擋下/.test(l));
  ctx.lastBlocker = failures.length ? failures[failures.length - 1].split('\n')[0].slice(0, 160) : '';
}

/**
 * 任務狀態區塊（v0.50.61）：附在每輪給模型的訊息尾端。
 * 先剝掉歷史訊息裡舊的狀態區塊，只保留最新一份，避免重複膨脹。
 */
function taskStateSuffix(ctx: RunCtx): string {
  for (const m of ctx.messages) {
    if (m.role === 'user' && typeof m.content === 'string') m.content = stripTaskStateBlock(m.content);
  }
  const plan = getCeoTask(ctx.task.id)?.plan || ctx.task.plan;
  return (
    '\n\n' +
    buildTaskStateBlock({
      steps: plan?.steps,
      recentActions: ctx.recentActions,
      blocker: ctx.lastBlocker,
      tier: DIFFICULTY_LABELS[ctx.tier],
    })
  );
}


type FinishCheckOutcome = {
  decision: 'accept' | 'bounce';
  summary: string;
  bounceLine?: string;
  verification?: VerificationBadge;
};

/**
 * 跨模型驗證（v0.50.81 驗證分離）：重要產出（報告／計畫／長答覆／hard）
 * 交給與作者不同供應商的模型照 checklist 驗證，取代原本的 finish 自檢／
 * 反思（同一個檢查點、共用 ctx.finishBounces 退回計數，上限 2，不雙重檢查）。
 * 驗證模型經 ModelRouter 能力排序＋排除作者供應商挑選（排不到才退同供應商
 * 不同模型）；輸入智慧截斷封頂；驗證不可用／逾時／解析失敗一律 fail-open
 * 照常交付，只在診斷與徽章註明，不擋使用者。
 */

/** 研究來源蒐集（v0.50.86）：從任務對話的工具結果抽 URL，供驗證與來源附錄共用 */
function collectResearchSources(ctx: RunCtx, output: string): ResearchSource[] {
  const texts: string[] = [];
  for (const m of ctx.messages) {
    if (typeof m.content === 'string') texts.push(m.content);
  }
  texts.push(output);
  return extractSources(texts);
}

/**
 * 工具硬證據蒐集（v0.50.104）：只認工具結果與系統注入（【工具結果】／
 * 【編譯成功…】），不認模型自己的產出——FinMind 卡、圓桌 FM 事實、編譯
 * 成功、檔案存檔本身就是證明，驗證與來源附錄共用，不需要 URL。
 */
function collectToolEvidence(ctx: RunCtx): ToolEvidence[] {
  const texts: string[] = [];
  for (const m of ctx.messages) {
    if (m.role !== 'user' || typeof m.content !== 'string') continue;
    if (m.content.includes('【工具結果】') || m.content.includes('【編譯成功')) {
      texts.push(m.content);
    }
  }
  return extractToolEvidence(texts);
}

export interface FinalizedOutput {
  text: string;
  report?: { title: string; fileName: string; uri?: string; location: string; ragSaved: boolean };
}

/**
 * 報告自動存檔（v0.50.86）：長報告／研究產出交付前自動寫 Markdown 檔、
 * 加入紀錄 RAG、登記產物索引，聊天附報告卡與位置說明。
 * 永遠不問使用者要存哪；存檔失敗也明說，不假裝。
 */
async function finalizeAssistantOutput(ctx: RunCtx, text: string): Promise<FinalizedOutput> {
  if (ctx.kind === 'app' || !shouldSaveReport(ctx.task.requirement, text)) return { text };
  const title = reportTitleOf(ctx.task.requirement, text);
  try {
    const saved = await saveReportArtifact({ title, markdown: text, taskId: ctx.task.id });
    logTask(ctx.task.id, 'check', '報告已自動存檔：' + saved.location);
    return {
      text:
        text +
        '\n\n📄 報告已自動存檔：「' + title + '」— ' + saved.location +
        '。下方報告卡可開啟／下載／分享，之後在紀錄頁或用搜尋也找得回來。',
      report: {
        title: saved.title,
        fileName: saved.fileName,
        uri: saved.uri,
        location: saved.location,
        ragSaved: saved.ragSaved,
      },
    };
  } catch (e) {
    recordDiag({
      category: 'unknown',
      source: 'ceo.report-autosave',
      message: '報告自動存檔失敗：' + (e instanceof Error ? e.message : String(e)),
    });
    return { text: text + '\n\n⚠ 報告自動存檔失敗，內容只在這則訊息裡，可用複製保存。' };
  }
}

async function runCrossModelVerification(
  ctx: RunCtx,
  output: string,
  opts: { isPlan?: boolean; important?: ImportantKind },
): Promise<FinishCheckOutcome> {
  const taskId = ctx.task.id;
  const authorKey = ctx.keys.find((k) => k.id === ctx.activeModelKeyId);
  const authorProvider = (authorKey?.provider || '').toLowerCase();
  const plan = getCeoTask(taskId)?.plan || ctx.task.plan;
  const input = buildVerifierInput({
    requirement: ctx.task.requirement,
    output,
    planSteps: opts.isPlan ? undefined : plan?.steps?.map((st) => st.title + '（' + st.status + '）'),
    actions: ctx.recentActions,
    sources: [
      formatSourcesForVerifier(collectResearchSources(ctx, output)),
      formatEvidenceForVerifier(collectToolEvidence(ctx)),
    ]
      .filter(Boolean)
      .join('\n\n'),
    outputLabel: opts.isPlan ? '助理提出的計畫' : '助理的完成總結／答覆',
  });
  const failOpen = (reason: string): FinishCheckOutcome => {
    const badge: VerificationBadge = { status: 'unavailable', notes: [] };
    recordDiag({
      category: 'tool',
      source: 'ceo.verifier',
      message: '跨模型驗證未完成，照常交付（fail-open）：' + reason,
      meta: { bounces: ctx.finishBounces, tier: ctx.tier, important: opts.important || '', isPlan: !!opts.isPlan },
    });
    logTask(taskId, 'retry', '跨模型驗證未完成（' + reason.slice(0, 80) + '），照常交付');
    return { decision: 'accept', summary: output + formatVerificationBadge(badge), verification: badge };
  };
  let attemptKeys: KeyEntry[] = [];
  try {
    const usable = usableKeys(ctx.keys).filter((k) => !isNonTextKey(k) && !isCodingOnlyKey(k));
    let memories: Record<string, ModelMemory> = {};
    try {
      memories = memoryMapOf(await listModelMemories());
    } catch {
      memories = {};
    }
    const cooldowns = await currentCooldowns();
    const order = ctx.settings.brainOrder ?? [];
    const ranked = rankVerifierCandidates(
      usable.map((k, i) =>
        toRouteCandidate(k, {
          priority: order.indexOf(k.id) < 0 ? 1000 + i : order.indexOf(k.id),
          capabilityScore:
            capabilityPriorForModel(k.provider, k.model) +
            memoryRankAdjust(memories[modelMemoryKey(k)], false),
          cooldownUntil: cooldowns[k.id] || null,
        }),
      ),
      { provider: authorKey?.provider, id: ctx.activeModelKeyId || authorKey?.id },
      { estimatedPromptTokens: estimatePromptTokens(input, verifierSystemPrompt()) },
    );
    const byId = new Map(usable.map((k) => [k.id, k]));
    attemptKeys = ranked
      .map((r) => byId.get(r.candidate.id))
      .filter((k): k is KeyEntry => !!k)
      .slice(0, VERIFIER_MAX_ATTEMPTS);
  } catch (e) {
    if (isAbort(e) || ctx.signal.aborted) throw abortError();
    return failOpen('挑選驗證模型失敗：' + (e instanceof Error ? e.message : String(e)));
  }
  if (!attemptKeys.length) return failOpen('沒有可用的驗證模型（只有作者本人或無雲端金鑰）');
  stageOf(ctx, '跨模型驗證中…');
  let lastError = '';
  for (const key of attemptKeys) {
    checkAbort(ctx.signal);
    const label = keyLabelOf(key);
    const differentProvider = authorProvider
      ? (key.provider || '').toLowerCase() !== authorProvider
      : undefined;
    try {
      const res = await callModelWithTimeout(ctx.signal, VERIFIER_TIMEOUT_MS, (signal) =>
        callModel([{ role: 'user', content: input }], verifierSystemPrompt(), {
          keys: ctx.keys,
          settings: ctx.settings,
          choice: 'key:' + key.id,
          signal,
          maxTokens: 800,
          purpose: 'general',
        }),
      );
      ctx.callsThisRun += 1;
      ctx.tokensThisRun += res.tokens;
      const rawVerdict = parseVerifierVerdict(res.text);
      // 程式過濾誤判（v0.50.104）：數字在 FinMind 證據卡上、或拿不同指標
      // （股價 vs MA20/MA60）互比判矛盾的，不退回、不註記
      const verdict = rawVerdict
        ? (() => {
            const { kept, dropped } = filterFalseVerifierIssues(
              rawVerdict.issues,
              collectToolEvidence(ctx),
            );
            if (dropped.length) {
              recordDiag({
                category: 'tool',
                source: 'ceo.verifier',
                message:
                  '驗證誤判已由硬證據過濾 ' + dropped.length + ' 項：' +
                  dropped.map(formatIssueLine).join('；'),
                meta: { verifier: label, dropped: dropped.length },
              });
            }
            return { verdict: kept.length ? ('issues' as const) : ('pass' as const), issues: kept };
          })()
        : null;
      if (!verdict) {
        lastError = label + ' 回覆無法解析';
        recordDiag({
          category: 'parse',
          source: 'ceo.verifier',
          message: '跨模型驗證回覆無法解析，換下一顆或照常交付',
          meta: { verifier: label, bounces: ctx.finishBounces, tier: ctx.tier, important: opts.important || '' },
        });
        continue;
      }
      const blocking = blockingIssues(verdict);
      const lowNotes = verdict.issues.filter((i) => i.severity === 'low').map(formatIssueLine);
      const decision = decideVerifier(ctx.finishBounces, verdict);
      if (decision === 'bounce') {
        ctx.finishBounces += 1;
        recordDiag({
          category: 'tool',
          source: 'ceo.verifier',
          message:
            '跨模型驗證未通過（' + label + (differentProvider ? '，不同供應商' : '，同供應商') +
            '），第 ' + ctx.finishBounces + ' 次退回：' + blocking.map(formatIssueLine).join('；'),
          meta: { verifier: label, differentProvider: !!differentProvider, bounces: ctx.finishBounces, issues: verdict.issues.length, tier: ctx.tier, important: opts.important || '' },
        });
        logTask(taskId, 'retry', '跨模型驗證未通過（第 ' + ctx.finishBounces + ' 次退回）：' + blocking.map((i) => i.detail).join('；').slice(0, 160));
        return {
          decision: 'bounce',
          summary: output,
          bounceLine: verifierBounceLine(blocking, ctx.finishBounces, !!opts.isPlan),
        };
      }
      const badge: VerificationBadge = {
        status: decision === 'accept-with-note' ? 'issues-accepted' : 'pass',
        verifierLabel: label,
        differentProvider,
        notes: decision === 'accept-with-note' ? verdict.issues.map(formatIssueLine) : lowNotes,
      };
      recordDiag({
        category: 'tool',
        source: 'ceo.verifier',
        message:
          decision === 'accept-with-note'
            ? '跨模型驗證退回達上限，接受並註明（' + label + '）：' + blocking.map(formatIssueLine).join('；')
            : '跨模型驗證通過（' + label + (differentProvider ? '，不同供應商' : '，同供應商') + '）' +
              (lowNotes.length ? '，低嚴重度提醒 ' + lowNotes.length + ' 項' : ''),
        meta: { verifier: label, differentProvider: !!differentProvider, bounces: ctx.finishBounces, issues: verdict.issues.length, tier: ctx.tier, important: opts.important || '' },
      });
      logTask(
        taskId,
        'check',
        decision === 'accept-with-note'
          ? '跨模型驗證仍有問題（達退回上限），照常交付並註明'
          : '跨模型驗證通過（驗證：' + label + (differentProvider ? '，與作者不同供應商' : '') + '）',
      );
      // 退回達上限仍有無依據宣稱：就地標記 ⚠【未經證實】，不靜默交付（v0.50.86）
      const delivered =
        decision === 'accept-with-note'
          ? markUnsupportedClaims(
              output,
              blocking.filter((i) => i.category === 'unsupported_claims' || i.category === 'numbers_dates'),
            )
          : output;
      return { decision: 'accept', summary: delivered + formatVerificationBadge(badge), verification: badge };
    } catch (e) {
      if (isAbort(e) || ctx.signal.aborted) throw abortError();
      lastError = label + ' 呼叫失敗：' + (e instanceof Error ? e.message : String(e));
      recordDiag({
        category: 'tool',
        source: 'ceo.verifier',
        message: '跨模型驗證呼叫失敗，換下一顆或照常交付：' + lastError,
        meta: { verifier: label, bounces: ctx.finishBounces, tier: ctx.tier, important: opts.important || '' },
      });
    }
  }
  return failOpen(lastError || '驗證模型不可用');
}

/**
 * finish 檢查（v0.50.61 自檢＋v0.50.62 難度分級反思，共用同一個檢查點
 * 與退回計數，不重複檢查兩次）：hard 任務用反思 prompt 嚴格批評成果 vs
 * 原始需求（助理與 App 都做）；normal 維持既有行為（助理自檢、trivial
 * 跳過）；simple 直接接受（動作異常多才升級自檢）。未完成退回迴圈
 * （上限 2 次，達上限接受但註明）；檢查本身失敗一律接受 finish。
 */
async function runFinishSelfCheck(
  ctx: RunCtx,
  summary: string,
): Promise<FinishCheckOutcome> {
  const taskId = ctx.task.id;
  // v0.50.81 驗證分離：重要產出（hard／報告／計畫型任務／長答覆）改由不同
  // 供應商模型驗證，取代下面的自檢／反思（同一檢查點、共用退回計數）；
  // 一般任務維持輕量自檢、simple 跳過，設定關閉時回到原本行為。
  const vGate = verifierGate({
    enabled: ctx.settings.ceoVerifierEnabled !== false,
    tier: ctx.tier,
    kind: ctx.kind,
    requirement: ctx.task.requirement,
    output: summary,
    planNeeded: !!ctx.task.planNeeded,
  });
  if (vGate.mode === 'verify') {
    // 研究報告先補來源附錄再驗證，驗證者看得到附錄與研究來源（v0.50.86）
    const withSources =
      ctx.kind !== 'app' && isResearchRequirement(ctx.task.requirement)
        ? ensureSourceAppendix(
            summary,
            collectResearchSources(ctx, summary),
            evidenceAppendixLines(collectToolEvidence(ctx)),
          )
        : summary;
    return runCrossModelVerification(ctx, withSources, { important: vGate.important });
  }
  const gate = finishCheckGate({
    tier: ctx.tier,
    kind: ctx.kind,
    requirement: ctx.task.requirement,
    actionCount: ctx.totalActions,
  });
  if (!gate.run) {
    recordDiag({
      category: 'tool',
      source: 'ceo.finish-check',
      message: `finish 檢查跳過（${gate.reason}）`,
      meta: { skipped: gate.reason, actions: ctx.totalActions, tier: ctx.tier },
    });
    return { decision: 'accept', summary };
  }
  const checkLabel = gate.mode === 'reflection' ? '完成前反思' : 'finish 自檢';
  try {
    const plan = getCeoTask(taskId)?.plan || ctx.task.plan;
    const system =
      gate.mode === 'reflection'
        ? reflectionSystemPrompt()
        : '你是完成度檢查員。把使用者的原始需求逐項拆開，對照助理的總結與已完成動作，判斷每一項是否真的完成並有交代。' +
          '只回傳一個 JSON，不要有其他文字或 code fence：{"complete":true或false,"missing":["未完成或沒交代的項目"]}。' +
          '總結有逐項交代、或項目明顯已由工具完成，就算完成；不要吹毛求疵，不要要求總結以外的格式。';
    const user =
      '【原始需求】\n' + ctx.task.requirement.slice(0, 3000) +
      (plan?.steps?.length ? '\n\n【計畫步驟】\n' + plan.steps.map((st) => `- ${st.title}（${st.status}）`).join('\n') : '') +
      '\n\n【已完成動作】\n' + (ctx.recentActions.join('、') || '（無工具動作，直接回覆）') +
      '\n\n【助理的 finish 總結】\n' + summary.slice(0, 4000);
    const res = await callModel([{ role: 'user', content: user }], system, {
      keys: ctx.keys,
      settings: ctx.settings,
      choice: 'auto',
      signal: ctx.signal,
      maxTokens: 600,
      purpose: 'light',
    });
    ctx.callsThisRun += 1;
    ctx.tokensThisRun += res.tokens;
    const check = parseFinishCheck(res.text);
    if (!check) {
      recordDiag({
        category: 'parse',
        source: 'ceo.finish-check',
        message: checkLabel + '回覆無法解析，照常接受 finish',
        meta: { bounces: ctx.finishBounces, tier: ctx.tier, mode: gate.mode },
      });
      return { decision: 'accept', summary };
    }
    const decision = decideFinishCheck(ctx.finishBounces, check);
    if (decision === 'bounce') {
      ctx.finishBounces += 1;
      recordDiag({
        category: 'tool',
        source: 'ceo.finish-check',
        message: `${checkLabel}未通過，第 ${ctx.finishBounces} 次退回補做：${check.missing.join('；')}`,
        meta: { bounces: ctx.finishBounces, missing: check.missing.length, tier: ctx.tier, mode: gate.mode },
      });
      logTask(taskId, 'retry', `${checkLabel}未通過（第 ${ctx.finishBounces} 次退回）：${check.missing.join('；').slice(0, 160)}`);
      return { decision: 'bounce', summary, bounceLine: finishBounceLine(check.missing, ctx.finishBounces) };
    }
    if (decision === 'accept-with-note') {
      recordDiag({
        category: 'tool',
        source: 'ceo.finish-check',
        message: `${checkLabel}退回達上限，接受並註明未完成：${check.missing.join('；')}`,
        meta: { bounces: ctx.finishBounces, missing: check.missing.length, tier: ctx.tier, mode: gate.mode },
      });
      logTask(taskId, 'retry', checkLabel + '退回達上限，接受 finish 並在總結註明未完成項目');
      return { decision: 'accept', summary: summary + finishIncompleteNote(check.missing) };
    }
    recordDiag({
      category: 'tool',
      source: 'ceo.finish-check',
      message: checkLabel + '通過',
      meta: { bounces: ctx.finishBounces, tier: ctx.tier, mode: gate.mode },
    });
    return { decision: 'accept', summary };
  } catch (e) {
    if (isAbort(e) || ctx.signal.aborted) throw abortError();
    recordDiag({
      category: 'tool',
      source: 'ceo.finish-check',
      message: checkLabel + '呼叫失敗，照常接受 finish：' + (e instanceof Error ? e.message : String(e)),
      meta: { bounces: ctx.finishBounces, tier: ctx.tier, mode: gate.mode },
    });
    return { decision: 'accept', summary };
  }
}

/**
 * 帶逾時的模型呼叫（v0.50.62 壓縮／圓桌用）：逾時就 abort 底層請求並拋錯，
 * 呼叫端退回原本流程，不讓輔助呼叫拖住主任務。父 signal 中止照樣傳下去。
 */
async function callModelWithTimeout<T>(
  parentSignal: AbortSignal | undefined,
  timeoutMs: number,
  fn: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  if (parentSignal) {
    if (parentSignal.aborted) controller.abort();
    else parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }
  let timer = 0;
  try {
    return await Promise.race([
      fn(controller.signal),
      new Promise<never>((_resolve, reject) => {
        timer = window.setTimeout(() => {
          controller.abort();
          reject(new Error('輔助模型呼叫逾時（' + Math.round(timeoutMs / 1000) + ' 秒）'));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) window.clearTimeout(timer);
    if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort);
  }
}

/**
 * 送給模型前的訊息準備（v0.50.62 上下文壓縮）：歷史超過上限時，先用
 * 輕量模型把舊輪次壓成結構化摘要取代截斷丟棄；同一段 span 用 per-task
 * 快取（ctx.compressCache＋任務上持久化的最後一份）不重壓；壓縮失敗／
 * 逾時／摘要不合格／預算用完，一律退回既有 trimHistory 截斷。
 * 不改動 ctx.messages 本身（與 trimHistory 相同，只產生送出用的檢視）。
 */
async function prepareModelMessages(ctx: RunCtx): Promise<ChatMessage[]> {
  const plan = planHistoryCompression(ctx.messages);
  if (!plan) return trimHistory(ctx.messages);
  const cached = ctx.compressCache.get(plan.spanKey);
  if (cached) return trimHistory(applyCompression(ctx.messages, plan, cached));
  if (ctx.compressFailed.has(plan.spanKey) || ctx.compressionsThisRun >= COMPRESS_MAX_PER_RUN) {
    return trimHistory(ctx.messages);
  }
  try {
    logTask(ctx.task.id, 'model', `上下文壓縮中：舊輪次 ${plan.spanIndices.length} 則（約 ${Math.round(plan.spanChars / 1000)}k 字）壓成結構化摘要…`);
    const res = await callModelWithTimeout(ctx.signal, COMPRESS_TIMEOUT_MS, (signal) =>
      callModel(
        [{ role: 'user', content: '【原始需求（供對照，不要重述）】\n' + ctx.task.requirement.slice(0, 1500) + '\n\n【要壓縮的舊輪次】\n' + buildCompressionInput(ctx.messages, plan) }],
        compressionSystemPrompt(),
        { keys: ctx.keys, settings: ctx.settings, choice: 'auto', signal, maxTokens: 1200, purpose: 'light' },
      ),
    );
    ctx.callsThisRun += 1;
    ctx.tokensThisRun += res.tokens;
    const summary = validateCompressionSummary(res.text);
    if (!summary) throw new Error('壓縮摘要不合格（太短或缺小節）');
    ctx.compressCache.set(plan.spanKey, summary);
    ctx.compressionsThisRun += 1;
    patchCeoTask(ctx.task.id, {
      contextSummary: { spanKey: plan.spanKey, summary, at: Date.now() },
    });
    recordDiag({
      category: 'tool',
      source: 'ceo.context-compress',
      message: `上下文壓縮完成：${plan.spanIndices.length} 則舊輪次（${plan.spanChars} 字）→ 摘要 ${summary.length} 字（${res.label}）`,
      meta: { spanMsgs: plan.spanIndices.length, spanChars: plan.spanChars, summaryChars: summary.length, compressions: ctx.compressionsThisRun, tier: ctx.tier },
    });
    logTask(ctx.task.id, 'model', `上下文壓縮完成：舊輪次壓成 ${summary.length} 字摘要（決策／已嘗試／產物／卡點／計畫狀態），最近輪次保留原文`);
    return trimHistory(applyCompression(ctx.messages, plan, summary));
  } catch (e) {
    if (isAbort(e) || ctx.signal.aborted) throw abortError();
    ctx.compressFailed.add(plan.spanKey);
    recordDiag({
      category: 'tool',
      source: 'ceo.context-compress',
      message: '上下文壓縮失敗，退回既有截斷：' + (e instanceof Error ? e.message : String(e)),
      meta: { spanMsgs: plan.spanIndices.length, spanChars: plan.spanChars, tier: ctx.tier },
    });
    logTask(ctx.task.id, 'model', '上下文壓縮失敗，這輪先用原本的截斷方式繼續');
    return trimHistory(ctx.messages);
  }
}

/**
 * 規劃圓桌（v0.50.62）：重大任務（new_app／大型修改）在 propose_plan 前，
 * 用既有 ModelRouter 多樣性排序挑 2–3 顆不同供應商的輕量模型並行批評
 * 盲點／風險，批評文字餵進規劃 prompt。設定可關（預設開）；逾時／失敗
 * 一律回空字串照常規劃。結果與跳過原因都記診斷。
 */
async function maybePlanningRoundtable(ctx: RunCtx, intentMode: CeoIntentMode): Promise<string> {
  const taskId = ctx.task.id;
  const usable = usableKeys(ctx.keys).filter((k) => !isCodingOnlyKey(k));
  const gate = shouldRunPlanningRoundtable({
    intentMode,
    requirement: ctx.task.requirement,
    enabled: ctx.settings.ceoPlanningRoundtable !== false,
    usableModelCount: usable.length,
  });
  const major = intentMode === 'new_app' || (intentMode === 'edit_app' && isLargeEdit(ctx.task.requirement));
  if (!gate.run) {
    if (major) {
      recordDiag({
        category: 'tool',
        source: 'ceo.planning-roundtable',
        message: '規劃圓桌跳過：' + gate.reason,
        meta: { intent: intentMode, tier: ctx.tier },
      });
      logTask(taskId, 'plan', '規劃圓桌跳過：' + gate.reason);
    }
    return '';
  }
  try {
    stageOf(ctx, '規劃圓桌批評中…');
    let memories: Record<string, ModelMemory> = {};
    try {
      memories = memoryMapOf(await listModelMemories());
    } catch {
      memories = {};
    }
    // 既有圓桌 infra：輕量排序＋供應商多樣性重排，挑前 2–3 顆不同模型
    const ordered = autoOrderedKeys(ctx.keys, ctx.settings, 'light', memories);
    const ranked = rankKeys(
      ordered,
      { kind: 'roundtable', estimatedPromptTokens: estimatePromptTokens(ctx.task.requirement.slice(0, 3000)), reservedOutputTokens: 500 },
      { ordering: 'priority', prefiltered: true },
    ).filter((x) => x.ranked.eligible);
    const byId = new Map(ordered.map((k) => [k.id, k]));
    const panel = diversifyRanked(ranked.map((x) => x.ranked))
      .map((r) => byId.get(r.candidate.id))
      .filter((k): k is KeyEntry => !!k)
      .slice(0, ROUNDTABLE_MAX_PANEL);
    if (panel.length < 2) return '';
    const context =
      (ctx.task.newApp
        ? '這是全新的 App（新 repo 從零建立）。'
        : '這是修改既有 App（repo：' + ctx.owner + '/' + ctx.repo + '）。') +
      (ctx.treePaths.size ? '\n目前檔案（節錄）：' + Array.from(ctx.treePaths).sort().slice(0, 60).join('、').slice(0, 1500) : '');
    const user = '【使用者需求】\n' + ctx.task.requirement.slice(0, 3000) + '\n\n' + context;
    logTask(taskId, 'plan', `規劃圓桌：${gate.reason}，先讓 ${panel.map((k) => keyLabelOf(k)).join('、')} 批評盲點與風險`);
    const settled = await Promise.allSettled(
      panel.map((k, angleIdx) =>
        callModelWithTimeout(ctx.signal, ROUNDTABLE_TIMEOUT_MS, (signal) =>
          callModel([{ role: 'user', content: user }], roundtableCritiqueSystemPrompt(angleIdx), {
            keys: ctx.keys,
            settings: ctx.settings,
            choice: 'key:' + k.id,
            signal,
            maxTokens: 500,
            purpose: 'light',
          }),
        ).then((res) => ({
          label: (res.label || keyLabelOf(k)) + '・' + PLANNING_ANGLES[angleIdx % PLANNING_ANGLES.length].name,
          text: res.text,
          tokens: res.tokens,
        })),
      ),
    );
    if (ctx.signal.aborted) throw abortError();
    const entries: Array<{ label: string; text: string }> = [];
    let failures = 0;
    for (const r of settled) {
      if (r.status === 'fulfilled' && r.value.text.trim()) {
        entries.push({ label: r.value.label, text: r.value.text });
        ctx.callsThisRun += 1;
        ctx.tokensThisRun += r.value.tokens;
      } else {
        failures += 1;
      }
    }
    const critique = formatRoundtableCritique(entries);
    recordDiag({
      category: 'tool',
      source: 'ceo.planning-roundtable',
      message: critique
        ? `規劃圓桌完成：${entries.length} 顆模型批評（失敗 ${failures}），批評 ${critique.length} 字餵進規劃 prompt`
        : `規劃圓桌沒有可用批評（成功 ${entries.length}、失敗 ${failures}），照常規劃`,
      meta: { intent: intentMode, panel: panel.length, ok: entries.length, failed: failures, tier: ctx.tier },
    });
    if (critique) logTask(taskId, 'plan', `規劃圓桌完成：${entries.length} 顆模型的盲點批評已餵進規劃`);
    else logTask(taskId, 'plan', '規劃圓桌沒有可用批評，照常規劃');
    return critique;
  } catch (e) {
    if (isAbort(e) || ctx.signal.aborted) throw abortError();
    recordDiag({
      category: 'tool',
      source: 'ceo.planning-roundtable',
      message: '規劃圓桌失敗，照常規劃：' + (e instanceof Error ? e.message : String(e)),
      meta: { intent: intentMode, tier: ctx.tier },
    });
    logTask(taskId, 'plan', '規劃圓桌失敗，照常規劃');
    return '';
  }
}

/** 用快速便宜的模型判斷這則訊息要交給哪一種流程；失敗或信心不足回 null 用關鍵字規則 */
async function classifyCeoIntent(
  text: string,
  keys: KeyEntry[],
  settings: AppSettings,
  savedRepo: string,
  mode: 'plan' | 'exec' = 'plan',
  context = '',
): Promise<{ mode: CeoIntentMode; confidence: number; reason: string } | null> {
  if (!text.trim()) return null;
  // v0.50.60：關鍵字規則優先（承接短句/明確 repo/純聊天/明確 App…），
  // 明顯案例不打輕量模型；只有模糊案例才往下呼叫分類器。
  const rule = classifyIntentByRules(text, { savedRepo, mode, recentContext: context });
  if (rule) return rule;
  if (usableKeys(keys).length === 0) return null;
  const intentStartedAt = Date.now();
  const system =
    '你是任務分流器。依使用者最新的這則訊息，判斷它屬於哪一類，只回傳一個 JSON，不要有其他文字或 code fence：\n' +
    '{"mode":"new_app|edit_app|assistant_plan|assistant","confidence":0到1的小數,"reason":"20字內原因"}\n' +
    '- new_app：要從零做一個全新的 App／網站／工具／遊戲（要新建專案寫程式、最後可能產生 APK）。\n' +
    '- edit_app：要修改或修好已經存在的 App／專案程式（目前選定的 repo：' +
    (savedRepo || '尚未選定') +
    '）。\n' +
    '- assistant_plan：不是做 App，但任務重大、步驟多、會產出完整報告／簡報／影片／研究，需要先規劃再開工。\n' +
    '- assistant：一般問答、查資料、用 App 內工具做小事、討論想法，不需要先規劃。\n' +
    '注意：只是在問問題、聊天、請你解釋時選 assistant；明確要你動手做或改才選其他類。不確定時 confidence 給低於 0.6。\n' +
    (mode === 'exec'
      ? '目前使用者選的是「執行」模式：要直接動手做，不是只回答概念或方法。只要訊息是在問怎麼修改／修好／固定目前選定 repo 的 App（包含承接前文的簽名、APK、Gradle、workflow、版本等），即使句子是「要怎麼做…」也要選 edit_app；只有跟目前 App／repo 無關的聊天或一般知識問答才選 assistant。\n'
      : '目前使用者選的是「規劃」模式：先提出計畫，不會直接改檔案。\n') +
    (context ? '最近的對話（供判斷前文，可能只有片段）：\n' + context.slice(0, 2000) + '\n' : '');
  try {
    const res = await callModel([{ role: 'user', content: text.slice(0, 2000) }], system, {
      keys,
      settings,
      choice: 'auto',
      maxTokens: 400,
      purpose: 'light',
      signal: AbortSignal.timeout(20000),
    });
    recordPerf('意圖判斷', Date.now() - intentStartedAt);
    const raw = (res.text || '').trim();
    const m = /\{[\s\S]*\}/.exec(raw);
    if (!m) return null;
    const data = JSON.parse(m[0]) as { mode?: string; confidence?: number; reason?: string };
    const mode = data.mode as CeoIntentMode;
    if (!['new_app', 'edit_app', 'assistant_plan', 'assistant'].includes(mode)) return null;
    const conf = typeof data.confidence === 'number' && isFinite(data.confidence) ? data.confidence : 0;
    return {
      mode,
      confidence: Math.max(0, Math.min(1, conf)),
      reason: String(data.reason || '').slice(0, 60),
    };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// 模型呼叫（自動換模型、失敗重試、maxTokens 自動降）
// ---------------------------------------------------------------------------

function usableKeys(keys: KeyEntry[]): KeyEntry[] {
  // 單一可路由規則（v0.50.88）：付費隔離永遠不自動使用，手動指定也不例外
  return routableKeys(keys);
}

/** CEO 只用雲端模型：地端選項與已刪除／未填好的金鑰一律回到自動模式 */
function effectiveChoice(choice: string, keys: KeyEntry[]): string {
  if (!choice || choice === 'local') return '';
  if (choice.startsWith('key:')) {
    const id = choice.slice(4);
    return keys.some((k) => k.id === id && !!k.apiKey && !!k.baseUrl && !!k.model) ? choice : '';
  }
  return '';
}

function lockedChoiceKeyId(choice: string): string {
  return choice.startsWith('key:') ? choice.slice(4) : '';
}

function keyLabelOf(k: KeyEntry): string {
  return k.label || k.model || k.provider || '';
}

/** 模型要拿來做哪一類工作：分流挑選用 */
type ModelPurpose = 'coding' | 'planning' | 'light' | 'general';

/** 模型記憶對排序的微調：寫程式只看特性加分／扣分；一般任務才看呼叫成功失敗 */
function memoryRankAdjust(mem: ModelMemory | undefined, coding: boolean): number {
  if (!mem) return 0;
  let adj = 0;
  if (coding) {
    if (mem.strengths.some((s) => /程式|coding|code|編譯|修錯/i.test(s))) adj += 6;
    if (mem.weaknesses.some((s) => /程式|coding|code|編譯|修錯/i.test(s))) adj -= 6;
    return adj;
  }
  if (mem.failureCount > 0) adj -= Math.min(4, mem.failureCount * 0.25);
  if (mem.successCount > 0) adj += Math.min(1.5, mem.successCount * 0.05);
  return adj;
}

/** 靜態的快慢估計（沒量到實際回應時間時用）：越小越快 */
function staticLightScore(k: KeyEntry): number {
  const provider = (k.provider || '').toLowerCase();
  const model = (k.model || '').toLowerCase();
  let score = 60;
  if (/flash-lite|mini|lite|nano|haiku|small|instant|turbo/i.test(model)) score -= 25;
  if (/flash/.test(model)) score -= 15;
  if (provider === 'groq') score -= 20;
  if (provider === 'agnes') score -= 12;
  if (provider === 'gemini') score -= 8;
  if (/reasoning|thinking|pro\b|opus|sonnet|large|120b|235b/i.test(model)) score += 25;
  return score;
}

/** 自動挑模型的順序（統一 ModelRouter 評分，強化階段 2）：
 * 寫程式看實際編譯成功率→指定偏好→寫程式能力；規劃看指定偏好→能力；
 * 一般任務照手動優先順序＋記憶微調；輕量工作挑實測/靜態估計最快的。 */
/**
 * 大腦分層（v0.50.95）：general（CEO 主迴圈）與 planning（規劃）只用大腦，
 * 工人（專家/小模型/健康或歷史太差）只做 light 等子任務。
 * coding 維持既有編譯成功率路由（寫程式專家本來就是那條線的主力）。
 * 手動釘選（brainPinnedIds）與規劃釘選（ceoCodingModel）算大腦；
 * 使用者手動指定（locked choice）在 orderedCandidates 直接覆蓋，不走這裡。
 */
export function brainVerdictsFor(
  keys: KeyEntry[],
  settings: AppSettings,
  memories: Record<string, ModelMemory> = {},
): Map<string, BrainTierVerdict> {
  const pinned = new Set(settings.brainPinnedIds ?? []);
  if ((settings.ceoCodingModel || '').startsWith('key:')) pinned.add(settings.ceoCodingModel.slice(4));
  return classifyWithMemories(keys, pinned, Object.values(memories));
}

function autoOrderedKeys(
  keys: KeyEntry[],
  settings: AppSettings,
  purpose: ModelPurpose,
  memories: Record<string, ModelMemory> = {},
  budgetOpts: { estimatedPromptTokens?: number; reservedOutputTokens?: number } = {},
): KeyEntry[] {
  // 用途標籤：非文字模型永遠不進；寫程式專用只進 coding（其餘標籤不符者由 router 排備援）
  let usable = usableKeys(keys).filter(
    (k) => !isNonTextKey(k) && (purpose === 'coding' || !isCodingOnlyKey(k)),
  );
  // 大腦分層：主迴圈/規劃只留大腦（備援庫大腦仍在清單尾端，菁英名單 fallback 不變）
  if (purpose === 'general' || purpose === 'planning') {
    usable = filterBrains(usable, brainVerdictsFor(usable, settings, memories));
  }
  const order = settings.brainOrder ?? [];
  const idx = (k: KeyEntry) => {
    const i = order.indexOf(k.id);
    return i < 0 ? 1000 : i;
  };
  const memOf = (k: KeyEntry) => memories[modelMemoryKey(k)];
  const prefId =
    purpose === 'coding' || purpose === 'planning'
      ? (settings.ceoCodingModel || '').startsWith('key:')
        ? settings.ceoCodingModel.slice(4)
        : ''
      : '';
  const ranked = rankKeys(
    usable,
    { kind: purpose, estimatedPromptTokens: budgetOpts.estimatedPromptTokens, reservedOutputTokens: budgetOpts.reservedOutputTokens },
    {
      prefiltered: true,
      brainOrder: order,
      pinnedId: prefId || undefined,
      capabilityScoreOf: (k) =>
        purpose === 'general'
          ? capabilityPriorForModel(k.provider, k.model) + memoryRankAdjust(memOf(k), false)
          : codingScore(k) + memoryRankAdjust(memOf(k), true),
      compileRankOf: (k) => (purpose === 'coding' ? modelCompileStats(memOf(k)).rank : undefined),
      fallbackLatencyOf: (k) => 5000 + idx(k) * 120 + staticLightScore(k) * 50,
      statsOf: (k) => {
        const mem = memOf(k);
        const stats = modelStats(modelStatsKey(k.provider, k.model), k.label || k.model);
        return {
          samples: purpose === 'light' ? mem?.latencySamples || 0 : stats.samples,
          avgLatencyMs: purpose === 'light' ? mem?.avgLatencyMs ?? null : stats.avgLatencyMs,
          successRate: stats.successRate,
          cooldownUntil: null,
        };
      },
      ...(purpose === 'light'
        ? { ordering: 'latency' as const, exactLatency: true }
        : purpose === 'general'
          ? order.length > 0
            ? { ordering: 'priority' as const }
            : { preference: settings.routingPreference ?? 'balanced' }
          : { ordering: 'capability' as const }),
    },
  );
  const list = ranked.map((x) => x.key);
  // 釘選的免費寫程式模型排第一（付費釘選已被 usable 擋下，initTaskModelOffset 會誠實說明）
  if (prefId) {
    const i = list.findIndex((k) => k.id === prefId);
    if (i > 0) list.unshift(list.splice(i, 1)[0]);
  }
  return list;
}

function memoryMapOf(list: ModelMemory[]): Record<string, ModelMemory> {
  const map: Record<string, ModelMemory> = {};
  for (const m of list) map[m.key] = m;
  return map;
}

let cachedCooldowns: Record<string, number> = {};
let cooldownsLoadedOnce = false;

async function currentCooldowns(): Promise<Record<string, number>> {
  if (!cooldownsLoadedOnce) {
    cachedCooldowns = await loadCeoModelCooldown();
    cooldownsLoadedOnce = true;
  }
  const now = Date.now();
  let changed = false;
  for (const id of Object.keys(cachedCooldowns)) {
    if (cachedCooldowns[id] <= now) {
      delete cachedCooldowns[id];
      changed = true;
    }
  }
  if (changed) void saveCeoModelCooldown(cachedCooldowns).catch(() => undefined);
  return cachedCooldowns;
}

async function markKeyCooldown(keyId: string, ms: number): Promise<void> {
  if (!keyId) return;
  await currentCooldowns();
  cachedCooldowns[keyId] = Date.now() + ms;
  await saveCeoModelCooldown(cachedCooldowns);
}

/** v0.50.83 執行期撞付費牆：立刻永久隔離並持久化，之後永不自動路由/重試 */
async function isolatePaidKey(key: KeyEntry, reason: string): Promise<void> {
  try {
    const all = await loadKeys();
    let changed = false;
    const next = all.map((k) => {
      if (k.id !== key.id || k.paidIsolated) return k;
      changed = true;
      return { ...k, paidIsolated: true, paidReason: reason, paidWarning: undefined, quarantine: false };
    });
    if (changed) await saveKeys(next, { mergeBase: all });
  } catch { /* 持久化失敗不擋任務；本次已用 deadKeys 排除 */ }
}

function orderedCandidates(
  keys: KeyEntry[],
  settings: AppSettings,
  choice: string,
  needVision: boolean,
  offset: number,
  purpose: ModelPurpose = 'general',
  cooldowns: Record<string, number> = {},
  memories: Record<string, ModelMemory> = {},
  budgetOpts: { estimatedPromptTokens?: number; reservedOutputTokens?: number } = {},
): KeyEntry[] {
  const lockedId = lockedChoiceKeyId(choice);
  if (lockedId) {
    // 使用者手動指定就只用那一顆：覆蓋用途標籤與 TPM 預算，不排序、不輪替。
    // 但付費隔離不試用（v0.50.88）：指定到付費模型回空清單，由 callModel 誠實說明。
    const only = keys.find((k) => k.id === lockedId && isRoutableKey(k));
    if (only) return [only];
    if (keys.some((k) => k.id === lockedId && k.paidIsolated)) return [];
  }
  let list = autoOrderedKeys(keys, settings, purpose, memories, budgetOpts);
  // 大腦黏性：offset 只在這份清單內輪替（general/planning 清單已是大腦限定），
  // 不會因為輪替轉到工人身上
  if (offset !== 0) list = rotateWithinTier(list, offset);
  // 看圖優先＋冷卻避開交給統一 ModelRouter 判定；fallback 語意不變：
  // 不看圖的仍保留在後面備援；有未冷卻者就剔除冷卻中，全部冷卻則全保留。
  const ranked = rankKeys(
    list,
    { kind: purpose, needsVision: needVision, estimatedPromptTokens: budgetOpts.estimatedPromptTokens, reservedOutputTokens: budgetOpts.reservedOutputTokens },
    { ordering: 'priority', prefiltered: true, cooldowns },
  );
  const ordered = ranked
    .slice()
    .sort(
      (a, b) =>
        Number(b.ranked.eligible) - Number(a.ranked.eligible) ||
        Number(a.ranked.visionMismatch) - Number(b.ranked.visionMismatch) ||
        (a.ranked.candidate.priority ?? 0) - (b.ranked.candidate.priority ?? 0),
    )
    .map((x) => ({ key: x.key, inCooldown: x.ranked.inCooldown }));
  const available = ordered.filter((o) => !o.inCooldown);
  return (available.length > 0 ? available : ordered).map((o) => o.key);
}

function errCodeOf(e: unknown): string {
  return String((e as { code?: string })?.code || '');
}

function errStatusOf(e: unknown): number {
  const s = (e as { status?: number })?.status;
  return typeof s === 'number' ? s : 0;
}

function errRetryAfterOf(e: unknown): number {
  const v = (e as { retryAfterMs?: number })?.retryAfterMs;
  return typeof v === 'number' && v > 0 ? v : 0;
}

function isRateLimitText(msg: string): boolean {
  return /429|rate.?limit|quota|too many requests|額度|限流|繁忙/i.test(msg);
}

function isAuthErrorText(msg: string): boolean {
  return /401|403|invalid.{0,12}key|unauthorized|api key|not found|404|不存在|沒有權限/i.test(msg);
}

async function initTaskModelOffset(
  taskId: string,
  keys: KeyEntry[],
  settings: AppSettings,
  choice: string,
  purpose: ModelPurpose,
): Promise<number> {
  const coding = purpose === 'coding';
  const lockedId = lockedChoiceKeyId(choice);
  if (lockedId) {
    const k = usableKeys(keys).find((x) => x.id === lockedId);
    if (k) {
      logTask(
        taskId,
        'model',
        `指定模型：${keyLabelOf(k)}（只用這一顆，失敗時不會自動換成其他模型${isCodingOnlyKey(k) && !coding ? '；它是寫程式專用模型，你手動指定所以照用' : ''}）`,
      );
      return 0;
    }
    {
      const named = keys.find((x) => x.id === lockedId);
      logTask(
        taskId,
        'model',
        named?.paidIsolated
          ? paidIsolatedMessage(named)
          : '指定的模型金鑰尚未填好（API Key、端點或模型名稱缺漏）',
      );
    }
  }
  let memories: Record<string, ModelMemory> = {};
  try {
    memories = memoryMapOf(await listModelMemories());
  } catch {
    memories = {};
  }
  // 釘選到付費隔離模型：不試用（batch1 規則），誠實說明並改用免費模型
  if ((purpose === 'coding' || purpose === 'planning') && (settings.ceoCodingModel || '').startsWith('key:')) {
    const pinned = keys.find((k) => k.id === settings.ceoCodingModel.slice(4));
    if (pinned?.paidIsolated) {
      logTask(taskId, 'model', paidIsolatedMessage(pinned) + ' 本次改用免費模型。');
    }
  }
  // 先記住排序起點（memory 會影響排序），之後 callModel 也照同一份記憶排
  const list = autoOrderedKeys(keys, settings, purpose, memories);
  if (list.length === 0) {
    // 大腦分層：有工人但沒有大腦時誠實說明，主迴圈改走網頁版 AI 大腦備援，
    // 不偷偷拿弱模型當大腦（callModel 執行，trigger=api_down）
    if (purpose === 'general' || purpose === 'planning') {
      const workers = usableKeys(keys).filter((k) => !isNonTextKey(k) && !isCodingOnlyKey(k));
      if (workers.length > 0) {
        logTask(
          taskId,
          'model',
          `大腦分層：目前 ${workers.length} 顆可用模型都是工人級（專家/小模型或分數未達門檻），沒有大腦可用；` +
            '主迴圈將改問網頁版 ChatGPT/Gemini 當大腦備援，不拿弱模型硬撐。到設定「大腦分層」可手動釘選一顆當大腦。',
        );
      }
    }
    return 0;
  }
  const pref = coding && (settings.ceoCodingModel || '').startsWith('key:') ? settings.ceoCodingModel.slice(4) : '';
  // 寫程式自動模式：每次都從編譯成功率最高的開始，不讓上次輪到的游標把較差的模型帶到前面
  let idx = -1;
  if (!coding) {
    idx = pref ? list.findIndex((k) => k.id === pref) : -1;
    if (idx < 0) {
      const saved = await loadCeoAutoCursor();
      idx = list.findIndex((k) => k.id === saved);
    }
  }
  if (idx < 0) idx = 0;
  await saveCeoAutoCursor(list[(idx + 1) % list.length].id);
  const mem = memories[modelMemoryKey(list[idx])];
  const stat = modelCompileStats(mem);
  const statsNote =
    stat.total > 0
      ? `編譯成功 ${stat.success}、失敗 ${stat.failure}${stat.percent !== null ? `，成功率 ${stat.percent}%` : ''}`
      : '尚無編譯紀錄，依寫程式能力排序';
  const note = mem?.maxRequestTokens ? `（記憶：單次上限約 ${mem.maxRequestTokens.toLocaleString()} tokens）` : '';
  logTask(
    taskId,
    'model',
    `自動挑模型：這件任務從「${keyLabelOf(list[idx])}」${note} 開始（${statsNote}；共 ${list.length} 顆${purpose === 'general' || purpose === 'planning' ? '大腦，輪替只在大腦之間' : '可用模型'}）`,
  );
  return idx;
}

/** 自動模式換下一顆模型（指定模型時不動）；照最新成功率排序，避開剛失敗的模型 */
async function advanceAutoModel(ctx: RunCtx, reason: string): Promise<void> {
  if (lockedChoiceKeyId(ctx.choice)) return;
  let memories: Record<string, ModelMemory> = {};
  try {
    memories = memoryMapOf(await listModelMemories());
  } catch {
    memories = {};
  }
  const list = autoOrderedKeys(ctx.keys, ctx.settings, ctx.kind === 'app' ? 'coding' : 'general', memories);
  if (list.length === 0) return;
  if (list.length === 1) {
    logTask(ctx.task.id, 'model', `${reason}（目前只有一顆可用模型「${keyLabelOf(list[0])}」，繼續使用它）`);
    return;
  }
  const prevId = ctx.activeModelKeyId || '';
  // 大腦黏性：只在同一份清單（general=大腦限定）內前進，不跳去工人
  const nextIdx = nextIndexWithinTier(list, prevId, ctx.modelOffset);
  ctx.modelOffset = nextIdx;
  const next = list[nextIdx];
  await saveCeoAutoCursor(list[(nextIdx + 1) % list.length].id);
  const stat = modelCompileStats(memories[modelMemoryKey(next)]);
  const statNote =
    stat.total > 0
      ? `（編譯成功 ${stat.success}、失敗 ${stat.failure}${stat.percent !== null ? `，成功率 ${stat.percent}%` : ''}）`
      : '（尚無編譯紀錄）';
  logTask(
    ctx.task.id,
    'model',
    `${reason}→ 下一輪改用「${keyLabelOf(next)}」${statNote}（上一顆：${ctx.task.model || '未知'}）`,
  );
}

function estimateTokens(messages: ChatMessage[], systemPrompt: string, out: string): number {
  let chars = systemPrompt.length + out.length;
  for (const m of messages) {
    chars += typeof m.content === 'string' ? m.content.length : 0;
  }
  // 中英混合估算：約 3 字元 1 token
  return Math.round(chars / 3);
}

/** 內容超過模型記住的上限時，把舊訊息與超長訊息精簡到上限內（保留最後幾則） */
function shrinkMessagesForLimit(
  messages: ChatMessage[],
  systemPrompt: string,
  limit: number,
): ChatMessage[] | null {
  if (!limit || limit <= 0) return null;
  const budgetChars = Math.floor(limit * 3 * 0.88) - systemPrompt.length - 120;
  if (budgetChars < 400) return null;
  let total = 0;
  const kept: ChatMessage[] = [];
  for (let i = messages.length - 1; i >= 0 && kept.length < 16; i--) {
    const m = messages[i];
    const content = typeof m.content === 'string' ? m.content : '';
    if (!content) continue;
    const remain = budgetChars - total;
    if (remain < 80) break;
    const cap = Math.min(content.length, Math.max(600, remain));
    let text = content;
    if (content.length > cap) {
      const head = Math.floor(cap * 0.55);
      const tail = Math.max(120, cap - head - 20);
      text = content.slice(0, head) + '\n…（為了塞進模型單次上限，內容已精簡）…\n' + content.slice(content.length - tail);
    }
    kept.unshift({ role: m.role, content: text });
    total += text.length;
  }
  if (!kept.length) return null;
  if (kept[kept.length - 1].role !== 'user' && kept.length < messages.length) {
    // 至少保留最後一則的內容；上面已反向收錄，通常最後一則就是 user
  }
  return kept;
}


/**
 * 模型呼叫入口（v0.50.95 大腦分層）：
 * general/planning（CEO 主迴圈/規劃）自動模式只用大腦；沒有大腦可用
 * （全是工人、或大腦全失敗/冷卻）時改問網頁版 ChatGPT/Gemini 當大腦
 * （ask_web_ai trigger=api_down），不拿弱模型硬撐，並誠實記錄。
 * 手動指定（locked）、coding、light 子任務不走網頁備援，行為不變。
 */
async function callModel(
  messages: ChatMessage[],
  systemPrompt: string,
  opts: Parameters<typeof callModelInner>[2],
): Promise<{ text: string; label: string; tokens: number; keyId?: string }> {
  const purpose: ModelPurpose = opts.purpose || (opts.coding ? 'coding' : 'general');
  const brainPurpose = purpose === 'general' || purpose === 'planning';
  if (!brainPurpose || lockedChoiceKeyId(opts.choice)) {
    return callModelInner(messages, systemPrompt, opts);
  }
  // 先確認有沒有大腦：沒有就直接走網頁備援，不先燒一輪工人呼叫
  let memories: Record<string, ModelMemory> = {};
  try {
    memories = memoryMapOf(await listModelMemories());
  } catch {
    memories = {};
  }
  const brains = autoOrderedKeys(opts.keys, opts.settings, purpose, memories);
  if (brains.length > 0) {
    try {
      return await callModelInner(messages, systemPrompt, opts);
    } catch (e) {
      if (isAbort(e) || opts.signal?.aborted) throw e;
      const msg = e instanceof Error ? e.message : String(e);
      opts.onInfo?.(
        `大腦模型全數失敗（${msg.slice(0, 160)}），改問網頁版 AI 當大腦備援，不降級用工人模型`,
      );
      return webBrainFallback(messages, systemPrompt, opts, '大腦 API 模型全數失敗/額度用完');
    }
  }
  const workers = usableKeys(opts.keys).filter((k) => !isNonTextKey(k) && !isCodingOnlyKey(k));
  if (workers.length === 0) {
    // 連工人也沒有：維持原本「沒有可用金鑰」的誠實錯誤，不假裝網頁版能取代設定
    return callModelInner(messages, systemPrompt, opts);
  }
  opts.onInfo?.(
    `大腦分層：${workers.length} 顆可用模型都是工人級，沒有大腦可用；改問網頁版 AI 當大腦備援，不拿弱模型硬撐`,
  );
  return webBrainFallback(messages, systemPrompt, opts, '沒有大腦級 API 模型可用（只有工人模型）');
}

/** 無大腦時問網頁版 AI（api_down 硬觸發）：失敗就誠實報錯，絕不退回工人模型 */
async function webBrainFallback(
  messages: ChatMessage[],
  systemPrompt: string,
  opts: Parameters<typeof callModelInner>[2],
  why: string,
): Promise<{ text: string; label: string; tokens: number; keyId?: string }> {
  // 組自包含 prompt：系統提示優先完整保留（工具格式在裡面），對話取最近的塞滿預算
  const BUDGET = 30000;
  const sys = systemPrompt.length > 22000
    ? systemPrompt.slice(0, 16000) + '\n…（系統提示中段省略）…\n' + systemPrompt.slice(systemPrompt.length - 6000)
    : systemPrompt;
  const lines: string[] = [];
  let used = sys.length;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    const content = typeof m.content === 'string' ? m.content : '';
    if (!content) continue;
    const line = (m.role === 'user' ? '【使用者/系統回報】\n' : '【你上一輪的回覆】\n') + content;
    if (used + line.length > BUDGET && lines.length > 0) break;
    lines.unshift(line.slice(0, Math.max(0, BUDGET - used)));
    used += line.length;
  }
  const prompt =
    '你是這個 App 裡 CEO 代理人的大腦（API 大腦模型暫時不可用，由你代班）。' +
    '請嚴格照下面系統提示的角色、工具格式與輸出格式回覆，只輸出系統提示要求的那一則回覆，不要解釋你是網頁版 AI。\n\n' +
    '【系統提示】\n' + sys + '\n\n【對話】\n' + lines.join('\n\n');
  const { askWebAi } = await import('./webAiAsk');
  const r = await askWebAi({
    site: 'auto',
    prompt,
    reason: why + '，需要網頁版 AI 當 CEO 大腦備援',
    trigger: 'api_down',
    difficulty: 'hard',
    apiHealth: 0,
    preference: opts.settings.routingPreference ?? 'balanced',
    enabled: opts.settings.ceoWebAiEnabled !== false,
    taskId: opts.taskId,
    signal: opts.signal,
    stage: (text) => opts.onInfo?.(text),
    raw: true,
  });
  if (opts.signal?.aborted) throw abortError();
  if (r.handoff) {
    throw new Error(
      '沒有大腦級 API 模型可用，網頁版 AI 大腦備援需要你先登入：' + r.handoff.question +
        '\n登入後再送一次，或到設定「大腦分層」手動釘選一顆模型當大腦。',
    );
  }
  if (!r.decision.invoke || !r.text.trim() || /^(系統評估後決定不調用|網頁版 .*沒有成功回答|本任務已調用|prompt 含大量|網頁版 AI 只能在)/.test(r.text.trim())) {
    throw new Error(
      '沒有大腦級 API 模型可用，網頁版 AI 大腦備援也沒成功：' + r.text.trim().slice(0, 300) +
        '\n沒有降級用工人模型硬撐。到設定「大腦分層」可手動釘選一顆當大腦，或等大腦模型額度恢復。',
    );
  }
  const label = '網頁版 AI（大腦備援）';
  opts.onInfo?.(`網頁版 AI 大腦備援回覆完成（${why}）`);
  recordDiag({
    category: 'tool',
    source: 'ceo.brain-tier',
    message: '無大腦可用，網頁版 AI 大腦備援完成：' + why,
    meta: { trigger: 'api_down', promptChars: prompt.length, replyChars: r.text.length },
  });
  return { text: r.text, label, tokens: estimateTokens(messages, systemPrompt, r.text) };
}

async function callModelInner(
  messages: ChatMessage[],
  systemPrompt: string,
  opts: {
    keys: KeyEntry[];
    settings: AppSettings;
    choice: string;
    signal?: AbortSignal;
    maxTokens?: number;
    images?: string[];
    modelOffset?: number;
    /** 寫程式／修編譯任務：自動挑模型時優先選寫程式能力較強的金鑰 */
    coding?: boolean;
    /** 這次呼叫的用途：分流挑選模型用（沒給時 coding 為程式、其餘一般） */
    purpose?: ModelPurpose;
    /** 這一次呼叫要求的思考程度（同一錯誤重複時用來讓 Cohere 寫程式開思考試一次） */
    reasoningEffort?: 'low' | 'medium' | 'high';
    /** 串流回呼：只傳給畫面看得到的文字（工具指令已濾掉） */
    onDelta?: (text: string) => void;
    /** 自動模式某顆模型失敗、準備換下一顆時回報（讓執行紀錄看得到原因） */
    onAttemptFailure?: (text: string) => void;
    /** 模型記憶相關提示（指定模型時精簡上下文、套用記憶等） */
    onInfo?: (text: string) => void;
    /** 任務 id：無大腦時網頁版備援的每任務上限計數用 */
    taskId?: string;
  },
): Promise<{ text: string; label: string; tokens: number; keyId?: string }> {
  const cooldowns = await currentCooldowns();
  let memoryByKey = new Map<string, ModelMemory>();
  try {
    const memories = await listModelMemories();
    memoryByKey = new Map(memories.map((m) => [m.key, m]));
  } catch {
    memoryByKey = new Map();
  }
  const memoryRecord = memoryMapOf(Array.from(memoryByKey.values()));
  const lockedId = lockedChoiceKeyId(opts.choice);
  const purpose: ModelPurpose = opts.purpose || (opts.coding ? 'coding' : 'general');
  const estimatedPromptTokens = estimatePromptTokens(messages, systemPrompt, opts.images?.length ?? 0);
  const candidates = orderedCandidates(
    opts.keys,
    opts.settings,
    opts.choice,
    (opts.images?.length ?? 0) > 0,
    opts.modelOffset ?? 0,
    purpose,
    cooldowns,
    memoryRecord,
    { estimatedPromptTokens, reservedOutputTokens: Math.min(opts.maxTokens ?? 1024, 2048) },
  );
  if (candidates.length === 0) {
    if (lockedId) {
      const named = opts.keys.find((k) => k.id === lockedId);
      if (named?.paidIsolated) throw new Error(paidIsolatedMessage(named));
      throw new Error(
        `你指定的模型「${named ? keyLabelOf(named) : lockedId}」金鑰尚未填好（API Key、端點、模型名稱都要有），` +
          '請到「設定」補齊或到 CEO 模型選單改選其他模型。',
      );
    }
    throw new Error('目前沒有可用的雲端模型金鑰，請先到「設定」新增一把金鑰（CEO 只使用雲端模型；一般對話可到對話頁使用地端模型）。');
  }

  const streamOpts = (maxTokens: number, reasoningEffort?: 'low' | 'medium' | 'high', label = '') => ({
    systemPrompt,
    images: opts.images,
    maxTokens,
    reasoningEffort,
    signal: opts.signal,
    // 大腦呼叫（general/planning）45 秒沒新內容就中止換下一顆（v0.50.98），
    // 不再等滿 2 分鐘；逾時會記延遲懲罰＋驗證降備援
    inactivityMs: purpose === 'general' || purpose === 'planning' ? 45000 : undefined,
    onDelta: opts.onDelta
      ? (fullText: string) => {
          const visible = visibleStreamText(fullText);
          if (visible) opts.onDelta?.(visible);
        }
      : undefined,
    onWaitSeconds:
      label && opts.onInfo
        ? (sec: number) => opts.onInfo?.(`「${label}」已 ${sec} 秒沒有新內容，${purpose === 'general' || purpose === 'planning' ? '45 秒沒進展會中止換下一顆大腦' : '最長 2 分鐘沒進展會中止這次呼叫'}`)
        : undefined,
  });

  const single = candidates.length === 1;
  const strict = !!lockedId || single;
  if (strict) {
    const key = candidates[0];
    const label = keyLabelOf(key);
    const who = lockedId ? `指定的模型「${label}」` : `目前唯一的雲端模型「${label}」`;
    const mem = memoryByKey.get(modelMemoryKey(key));
    const knownLimit = mem?.maxRequestTokens || 0;
    let msgs = messages;
    let compacted = false;
    let maxTokens = opts.maxTokens ?? 8192;
    let reasoningEffort = opts.reasoningEffort;
    let rateRetries = 0;
    let emptyRetries = 0;
    let netRetries = 0;
    // TPM 預算（Groq 8000/分鐘）：指定/唯一模型不換人，但先精簡上下文塞進軟上限
    const tpmBudget = tpmBudgetFor(key.provider, key.baseUrl);
    if (tpmBudget && estimatedPromptTokens > softCapTokens(tpmBudget) - 1024) {
      const shrunk = shrinkMessagesForLimit(msgs, systemPrompt, softCapTokens(tpmBudget) - 1024);
      if (shrunk) {
        msgs = shrunk;
        compacted = true;
        opts.onInfo?.(
          `「${label}」每分鐘上限 ${tpmBudget.tpm} tokens（輸入＋輸出），這次估計 ${estimatedPromptTokens.toLocaleString()}，已先精簡上下文再送`,
        );
      }
    }
    // 先用記憶裡的上限檢查：放不下就先精簡上下文，不硬送出去撞 413
    if (knownLimit) {
      const estIn = estimateTokens(msgs, systemPrompt, '');
      if (estIn > knownLimit * 0.95) {
        const shrunk = shrinkMessagesForLimit(msgs, systemPrompt, knownLimit);
        if (shrunk) {
          msgs = shrunk;
          compacted = true;
          opts.onInfo?.(
            `「${label}」記憶中的單次上限約 ${knownLimit.toLocaleString()} tokens，這次內容約 ${estIn.toLocaleString()}，已先精簡上下文再送`,
          );
        }
      }
    }
    let announcedWait = false;
    for (;;) {
      checkAbort(opts.signal);
      try {
        if (!announcedWait) {
          announcedWait = true;
          opts.onInfo?.(`正在等「${label}」回覆…`);
        }
        const startedAt = Date.now();
        const res = await chat(key, msgs, streamOpts(maxTokens, reasoningEffort, label));
        if (res.text && res.text.trim()) {
          const outTokens = estimateTokens(msgs, systemPrompt, res.text);
          await recordModelSuccess(key, {
            requestTokens: estimateTokens(msgs, systemPrompt, ''),
            responseTokens: outTokens,
            task: opts.coding ? 'coding' : 'general',
            durationMs: Date.now() - startedAt,
          });
          return {
            text: res.text,
            label,
            tokens: outTokens,
            keyId: key.id,
          };
        }
        if (emptyRetries < 1) {
          emptyRetries += 1;
          maxTokens = Math.max(maxTokens, 32768);
          continue;
        }
        await recordModelFailure(key, 'empty', { message: `${who} 沒有回傳內容` });
        throw new Error(`${who} 沒有回傳內容`);
      } catch (e) {
        recordError('ceo.model', e);
        if (isAbort(e) || opts.signal?.aborted) throw abortError();
        if (e instanceof Error && /^指定的模型|^目前唯一的雲端模型/.test(e.message)) throw e;
        const raw = e instanceof Error ? e.message : String(e);
        const msg = raw.replace(/\s+/g, ' ');
        const too = parseTooLargeError(raw) || (errStatusOf(e) === 413 ? {} : null);
        if (too) {
          const limit = too.limit || knownLimit || 0;
          const requested = too.requested || estimateTokens(msgs, systemPrompt, '');
          await recordModelFailure(key, 'too_large', {
            message: msg,
            limit: too.limit,
            requested: too.requested,
          });
          if (!compacted) {
            const target = limit || Math.floor(requested * 0.65);
            const shrunk = target ? shrinkMessagesForLimit(msgs, systemPrompt, target) : null;
            if (shrunk) {
              msgs = shrunk;
              compacted = true;
              opts.onInfo?.(
                `「${label}」這次請求約 ${requested.toLocaleString()} tokens 超過上限 ${limit ? limit.toLocaleString() : '未知'}，已精簡上下文再送一次`,
              );
              continue;
            }
          }
          const limitText = limit ? `上限 ${limit.toLocaleString()} tokens/分鐘` : '超過這顆模型的單次上限';
          throw new Error(
            `${who} 這次請求太大塞不進去：約 ${requested.toLocaleString()} tokens，${limitText}，沒有改用其他模型。\n` +
              '建議：把需求或附上的內容縮短再試，或到 CEO 模型選單改用「自動」讓其他模型接手。\n' +
              msg,
          );
        }
        if (errCodeOf(e) === 'reasoning_empty' || /推理模型|reasoning_empty|finish_reason=length/i.test(raw)) {
          if (emptyRetries < 2) {
            emptyRetries += 1;
            // 第一次重試就把思考關掉（Cohere 對應 reasoning_effort: none），
            // 不要先再燒一次 32768 token 的思考還沒答案
            reasoningEffort = 'low';
            maxTokens = Math.max(maxTokens, emptyRetries === 1 ? 16384 : 32768);
            continue;
          }
          await recordModelFailure(key, 'empty', { message: msg });
        }
        if (isPaymentErrorText(msg, errStatusOf(e))) {
          await recordModelFailure(key, 'auth', { message: msg });
          await isolatePaidKey(key, '執行期回付費錯誤');
          throw new Error(`${who} 是付費模型（${msg.slice(0, 160)}），已直接隔離、不再試用。請改用「自動」讓免費模型接手。`);
        }
        if (isRateLimitText(msg) || errStatusOf(e) === 429) {
          if (rateRetries < 2) {
            rateRetries += 1;
            const waitMs = Math.min(Math.max(errRetryAfterOf(e) || 15000, 3000), 60000);
            await sleep(waitMs, opts.signal);
            continue;
          }
          await recordModelFailure(key, 'rate_limit', { message: msg });
          throw new Error(`${who} 目前被限流或額度用完，沒有改用其他模型：\n${msg}`);
        }
        if (isAuthErrorText(msg) || errStatusOf(e) === 401 || errStatusOf(e) === 403) {
          await recordModelFailure(key, 'auth', { message: msg });
          throw new Error(`${who} 金鑰或權限有問題，沒有改用其他模型：\n${msg}`);
        }
        if (errStatusOf(e) === 400) {
          throw new Error(`${who} 拒絕這次請求，沒有改用其他模型：\n${msg}`);
        }
        if (netRetries < 1 && /timeout|逾時|network|fetch|failed to fetch|50\d|502|503|504/i.test(msg)) {
          netRetries += 1;
          opts.onInfo?.(`「${label}」的回應中斷（${msg.slice(0, 100)}），3 秒後自動重試一次`);
          await sleep(3000, opts.signal);
          continue;
        }
        await recordModelFailure(key, 'other', { message: msg });
        throw new Error(`${who} 呼叫失敗，沒有改用其他模型：\n${msg}`);
      }
    }
  }

  // 自動模式：依序試所有可用模型；某顆失敗就記錄原因、標記冷卻並換下一顆
  const baseTokens = opts.maxTokens ?? 8192;
  const tokenSteps = Array.from(new Set([baseTokens, 4096, 2048])).filter((n) => n > 0);
  const errors: string[] = [];
  const errSeen = new Set<string>();
  const pushErr = (line: string) => {
    const k = line.slice(0, 120);
    if (errSeen.has(k)) return;
    errSeen.add(k);
    errors.push(line);
  };
  // 這把金鑰這一輪不要再試（金鑰錯誤、額度用完、被限流、這次內容塞不進去）
  const deadKeys = new Set<string>();
  const oversizeKeys = new Set<string>();
  // v0.50.84 換模黏性：單次呼叫最多試 6 顆，避免一路換下去燒 token（曾換 14 次）
  let triedKeyCount = 0;
  const MAX_TRIED_KEYS = 6;
  const hasFresh = candidates.some((k) => !((cooldowns[k.id] || 0) > Date.now()));

  for (let round = 0; round < 3; round++) {
    checkAbort(opts.signal);
    let triedAny = false;
    for (const key of candidates) {
      checkAbort(opts.signal);
      const label = keyLabelOf(key);
      const keyId = key.id || label;
      if (deadKeys.has(keyId) || oversizeKeys.has(keyId)) continue;
      if (hasFresh && (cooldowns[keyId] || 0) > Date.now()) continue;
      const mem = memoryByKey.get(modelMemoryKey(key));
      const knownLimit = mem?.maxRequestTokens || 0;
      let msgs = messages;
      let localCompacted = false;
      if (knownLimit) {
        const estIn = estimateTokens(msgs, systemPrompt, '');
        if (estIn > knownLimit * 0.95) {
          const shrunk = shrinkMessagesForLimit(msgs, systemPrompt, knownLimit);
          if (shrunk) {
            msgs = shrunk;
            localCompacted = true;
            opts.onInfo?.(
              `「${label}」記憶中的單次上限約 ${knownLimit.toLocaleString()} tokens，這次內容約 ${estIn.toLocaleString()}，已精簡上下文再送`,
            );
          } else {
            pushErr(`${label}：內容約 ${estIn.toLocaleString()} tokens，超過記住的單次上限 ${knownLimit.toLocaleString()}，跳過`);
            opts.onAttemptFailure?.(
              `「${label}」內容超過記住的單次上限 ${knownLimit.toLocaleString()} tokens，直接跳過、不暫停它`,
            );
            oversizeKeys.add(keyId);
            continue;
          }
        }
      }
      if (triedKeyCount >= MAX_TRIED_KEYS) {
        pushErr(`已試 ${MAX_TRIED_KEYS} 顆模型仍失敗，停止換模避免燒額度`);
        break;
      }
      triedKeyCount += 1;
      triedAny = true;
      let reasoningRetried = 0;
      let transientRetried = false;
      opts.onInfo?.(`正在等「${label}」回覆…`);
      for (let ti = 0; ti < tokenSteps.length; ti++) {
        const maxTokens = tokenSteps[ti];
        try {
          const startedAt = Date.now();
          const res = await chat(key, msgs, streamOpts(maxTokens, opts.reasoningEffort, label));
          if (res.text && res.text.trim()) {
            const outTokens = estimateTokens(msgs, systemPrompt, res.text);
            await recordModelSuccess(key, {
              requestTokens: estimateTokens(msgs, systemPrompt, ''),
              responseTokens: outTokens,
              task: opts.coding ? 'coding' : 'general',
              durationMs: Date.now() - startedAt,
            });
            return {
              text: res.text,
              label,
              tokens: outTokens,
              keyId: key.id,
            };
          }
          if (!transientRetried) {
            transientRetried = true;
            opts.onAttemptFailure?.(`「${label}」沒有回傳內容，同顆再試一次（黏性，不立刻換模）`);
            await sleep(2000, opts.signal);
            ti -= 1;
            continue;
          }
          pushErr(label + '：沒有回傳內容（模型可能把 token 花在思考）');
          opts.onAttemptFailure?.(`「${label}」沒有回傳內容，改試下一顆模型`);
          break;
        } catch (e) {
          recordError('ceo.model', e);
          if (isAbort(e) || opts.signal?.aborted) throw abortError();
          const raw = e instanceof Error ? e.message : String(e);
          const msg = raw.replace(/\s+/g, ' ');
          pushErr(label + '：' + msg.slice(0, 400));
          const too = parseTooLargeError(raw) || (errStatusOf(e) === 413 ? {} : null);
          if (too) {
            const limit = too.limit || knownLimit || 0;
            const requested = too.requested || estimateTokens(msgs, systemPrompt, '');
            await recordModelFailure(key, 'too_large', {
              message: msg,
              limit: too.limit,
              requested: too.requested,
            });
            oversizeKeys.add(keyId);
            opts.onAttemptFailure?.(
              `「${label}」這次請求約 ${requested.toLocaleString()} tokens，超過${limit ? '上限 ' + limit.toLocaleString() + ' tokens/分鐘' : '單次上限'}，直接跳過換下一顆（已記住這個上限，不會暫停它）`,
            );
            break;
          }
          if (errCodeOf(e) === 'reasoning_empty' || /推理模型|reasoning_empty|finish_reason=length/i.test(raw)) {
            if (reasoningRetried < 1) {
              reasoningRetried += 1;
              try {
                const retryStartedAt = Date.now();
                const res2 = await chat(key, msgs, streamOpts(Math.max(maxTokens, 32768), 'low', label));
                if (res2.text && res2.text.trim()) {
                  const outTokens = estimateTokens(msgs, systemPrompt, res2.text);
                  await recordModelSuccess(key, {
                    requestTokens: estimateTokens(msgs, systemPrompt, ''),
                    responseTokens: outTokens,
                    task: opts.coding ? 'coding' : 'general',
                    durationMs: Date.now() - retryStartedAt,
                  });
                  return {
                    text: res2.text,
                    label,
                    tokens: outTokens,
                    keyId: key.id,
                  };
                }
              } catch (e2) {
                if (isAbort(e2) || opts.signal?.aborted) throw abortError();
              }
            }
            await recordModelFailure(key, 'empty', { message: msg });
            opts.onAttemptFailure?.(`「${label}」推理用完 token 還沒產生正式回答，改試下一顆模型`);
            break;
          }
          const status = errStatusOf(e);
          if (isPaymentErrorText(msg, status)) {
            await recordModelFailure(key, 'auth', { message: msg });
            await isolatePaidKey(key, '執行期回付費錯誤');
            deadKeys.add(keyId);
            opts.onAttemptFailure?.(`「${label}」是付費模型，已直接隔離不再試用：${msg.slice(0, 160)}`);
            break;
          }
          if (isAuthErrorText(msg) || status === 401 || status === 403) {
            await recordModelFailure(key, 'auth', { message: msg });
            await markKeyCooldown(keyId, 60 * 60 * 1000);
            deadKeys.add(keyId);
            opts.onAttemptFailure?.(`「${label}」金鑰或權限有問題，暫停使用 60 分鐘：${msg.slice(0, 160)}`);
            break;
          }
          if (isRateLimitText(msg) || status === 429) {
            await recordModelFailure(key, 'rate_limit', { message: msg });
            const retryAfter = errRetryAfterOf(e);
            const coolMs = retryAfter > 0 ? Math.min(Math.max(retryAfter, 3000), 60 * 60 * 1000) : 15 * 60 * 1000;
            await markKeyCooldown(keyId, coolMs);
            deadKeys.add(keyId);
            opts.onAttemptFailure?.(`「${label}」被限流或額度用完，暫停使用 ${Math.round(coolMs / 1000)} 秒${retryAfter > 0 ? '（照 retry-after）' : ''}：${msg.slice(0, 160)}`);
            break;
          }
          if (/context length|context_length|too large|exceeds.{0,20}context|prompt is too long|請求.{0,4}過長/i.test(msg)) {
            if (/max_tokens|max_completion_tokens|maximum.{0,20}tokens|maximum context/i.test(msg) && ti < tokenSteps.length - 1) continue;
            await recordModelFailure(key, 'context', { message: msg });
            opts.onAttemptFailure?.(`「${label}」內容太長塞不進去，改試下一顆模型：${msg.slice(0, 160)}`);
            break;
          }
          if (/max_tokens|max_completion_tokens|maximum/i.test(msg) && ti < tokenSteps.length - 1) continue;
          if (!transientRetried && /timeout|逾時|network|fetch|failed to fetch|50\d|502|503|504|overloaded|temporarily/i.test(msg)) {
            transientRetried = true;
            opts.onAttemptFailure?.(`「${label}」暫時性失敗（${msg.slice(0, 100)}），3 秒後同顆再試一次`);
            await sleep(3000, opts.signal);
            ti -= 1;
            continue;
          }
          await recordModelFailure(key, 'other', { message: msg });
          opts.onAttemptFailure?.(`「${label}」失敗，改試下一顆模型：${msg.slice(0, 160)}`);
          break;
        }
      }
      if (localCompacted) {
        // 精簡只在這次呼叫生效，下一個模型照原本完整內容再判斷
      }
    }
    if (!triedAny) break;
    if (round < 2) {
      try {
        await sleep(5000, opts.signal);
      } catch (e) {
        throw isAbort(e) ? abortError() : e;
      }
    }
  }
  const detail = errors.slice(0, 8).join('\n');
  throw new Error('所有模型都打不通：\n' + detail);
}

function trimHistory(msgs: ChatMessage[], maxChars = 110000): ChatMessage[] {
  let total = msgs.reduce((n, m) => n + (typeof m.content === 'string' ? m.content.length : 0), 0);
  if (total <= maxChars) return msgs;
  const out = msgs.slice();
  for (let i = 1; i < out.length - 3 && total > maxChars; i++) {
    const c = out[i].content;
    if (typeof c !== 'string' || c.length < 2000) continue;
    const keep = 600;
    const cut = c.length - keep;
    out[i] = {
      role: out[i].role,
      content: c.slice(0, 1200) + '\n…（中間省略）…\n' + c.slice(c.length - keep),
    };
    total -= cut - 1200;
  }
  return out;
}

/** 讓串流更新不要太密集，畫面才不會一直重排 */
function createStreamUpdater(): StreamThrottle<string> {
  // 約 50ms 合併一次；一次長 24 字以上立刻畫（與原本節奏相同），
  // 但間隔內的最後一段會由 trailing flush 補畫，不再漏掉。
  return createStreamThrottle<string>((text) => setCeoStreaming(text), 50, (prev, next) =>
    prev !== undefined && next.length >= prev.length + 24,
  );
}

/** 目前跑任務所屬的分組：分組之間各談各的，不把別組的內容帶進來 */
function historyGroupId(): string {
  const runGid = getCeoRunGroup();
  if (runGid) return runGid;
  const st = getCeoState();
  if (st.busy && st.activeTaskId) {
    const t = st.tasks.find((x) => x.id === st.activeTaskId);
    if (t?.groupId) return t.groupId;
  }
  return st.activeGroupId || st.groups[0]?.id || '';
}

/** 同一段對話前面的往來內容：重開 App 也接得上，CEO 不會忘記剛才談過什麼 */
function conversationHistory(limit = 40, maxChars = 48000): ChatMessage[] {
  const gid = historyGroupId();
  const all = getCeoState().messages.filter((m) => !gid || !m.groupId || m.groupId === gid);
  const out: ChatMessage[] = [];
  for (let i = all.length - 1; i >= 0 && out.length < limit; i--) {
    const m = all[i];
    if (m.kind === 'error' || m.kind === 'note') continue;
    const text = (m.text || '').trim();
    if (!text) continue;
    out.unshift({ role: m.role === 'user' ? 'user' : 'assistant', content: text.slice(0, 8000) });
  }
  let total = out.reduce((n, m) => n + (typeof m.content === 'string' ? m.content.length : 0), 0);
  while (out.length > 2 && total > maxChars) {
    const first = out[0];
    if (typeof first.content === 'string') total -= first.content.length;
    out.shift();
  }
  return out;
}

/** 比最近 40 則更早的對話，用精簡摘要帶進系統提示，不佔用太多上下文又能接上前文 */
function earlierDigest(limit = 40): string {
  const gid = historyGroupId();
  const all = getCeoState().messages.filter((m) => !gid || !m.groupId || m.groupId === gid);
  const usable = all.filter((m) => m.kind !== 'error' && m.kind !== 'note' && (m.text || '').trim());
  const older = usable.slice(0, Math.max(0, usable.length - limit));
  if (older.length === 0) return '';
  const lines = older.map((m) => {
    const text = (m.text || '').replace(/\s+/g, ' ').trim();
    return (m.role === 'user' ? '使用者：' : '助理：') + text.slice(0, m.role === 'user' ? 120 : 200);
  });
  const joined = lines.join('\n');
  return joined.length > 4000 ? '…' + joined.slice(joined.length - 4000) : joined;
}

function prependHistory(ctx: RunCtx, history: ChatMessage[]): void {
  if (history.length > 0) ctx.messages.push(...history);
}

// ---------------------------------------------------------------------------
// 計畫整理
// ---------------------------------------------------------------------------


// ---------------------------------------------------------------------------
// 任務與執行環境
// ---------------------------------------------------------------------------

interface StagedFile {
  content: string;
}

interface RunCtx {
  task: CeoTask;
  kind: CeoTaskKind;
  mode: 'plan' | 'exec' | 'assistant';
  token: string;
  login: string;
  keys: KeyEntry[];
  settings: AppSettings;
  choice: string;
  images: string[];
  docsText: string;
  signal: AbortSignal;
  owner: string;
  repo: string;
  branch: string;
  repoInfo: GhRepo | null;
  tree: GhTreeEntry[];
  treePaths: Set<string>;
  /** 開始工作時遠端 base 就有的檔案（delete 判定用，不隨暫存變動） */
  basePaths: Set<string>;
  /** base 每個檔案的 blob sha（commit 遠端衝突逐檔比對用） */
  baseShas: Record<string, string>;
  headSha: string;
  /** 暫存修改所基於的遠端 commit（checkpoint 身分） */
  baseHeadSha: string;
  stagedWrites: Record<string, StagedFile>;
  stagedDeletes: Set<string>;
  filesTouched: Set<string>;
  messages: ChatMessage[];
  systemPrompt: string;
  modelOffset: number;
  lastFingerprint: string;
  toolCtx: CeoToolCtx;
  seeded: string[];
  lastNotifyAt: number;
  activeRunId: number | null;
  capText: string;
  memoryText: string;
  /** CEO 自己累積的 AI 模型特性、上限與規定 */
  modelMemoryText: string;
  /** 結構化長期記憶（memoryProfile） */
  profileMemoryText: string;
  /** 已學會的技能清單（skillStore） */
  skillsText: string;
  /** 進行中的長期目標（goalStore，v0.50.56） */
  goalsText: string;
  /** 更早對話的精簡摘要 */
  chatDigest: string;
  /** 這一輪檔案改動後有沒有做過 self_check */
  selfCheckDone: boolean;
  /** 交付前驗收：需求對照與檢查結果 */
  verification?: CeoVerification;
  /** 有沒有實際改過檔案（用來決定 commit 前要不要擋自我檢查） */
  modelDirty: boolean;
  /** 編譯時自動改公開：這次任務是否已嘗試過、是否真的改成公開（每輪編譯結束都要改回私有） */
  autoPublicTried?: boolean;
  autoPublicApplied?: boolean;
  /** 這次 commit 是哪個模型寫的（用來記編譯成功／失敗） */
  activeModelKey?: string;
  activeModelLabel?: string;
  activeModelKeyId?: string;
  /** 這個 App 任務目前的編譯狀態：none 還沒編過／有新提交待編、ok 成功、failed 失敗、billing 被額度擋住 */
  buildState: 'none' | 'ok' | 'failed' | 'billing';
  /** 編譯失敗後模型只回文字、沒修檔時，連續催促的次數（最多 2 次） */
  nudgeCount: number;
  /** 這一次執行已經呼叫模型幾次、累計約多少 tokens（到上限先停下來） */
  callsThisRun: number;
  tokensThisRun: number;
  /** 同一個錯誤第二次出現時，下一次呼叫先開啟思考試一次 */
  forceThinkOnce: boolean;
  /** 重複動作偵測（v0.50.60）：上一個動作指紋與連續次數 */
  repeat: RepeatState | null;
  /** 意圖分組載入的工具組（v0.50.61，core 永遠載入；呼叫未載入工具時自動擴組） */
  toolGroups: ToolIntentGroup[];
  /** 最近完成動作（任務狀態注入用，上限 24 筆） */
  recentActions: string[];
  /** 本次執行累計動作數（finish 自檢 trivial 判斷用） */
  totalActions: number;
  /** 目前卡點／最近一次工具錯誤（任務狀態注入用） */
  lastBlocker: string;
  /** finish 自檢已退回次數（v0.50.61，上限 2；v0.50.62 反思共用同一計數） */
  finishBounces: number;
  /** 難度分級（v0.50.62）：simple 直接做／normal 規劃執行／hard 完成前反思 */
  tier: DifficultyTier;
  /** 上下文壓縮快取（v0.50.62）：spanKey → 結構化摘要，同一段不重複壓 */
  compressCache: Map<string, string>;
  /** 壓縮失敗過的 spanKey：同一段不再重試，等 span 變大換新 key */
  compressFailed: Set<string>;
  /** 本輪執行已壓縮次數（預算上限 COMPRESS_MAX_PER_RUN） */
  compressionsThisRun: number;
  /** App 編譯成功路徑的反思是否已做過（只做一次，避免反思迴圈） */
  reflectionBuildDone: boolean;
}

/** 任務的難度分級：優先用任務上已記錄的（續跑／核准不重新分級），沒有才依需求推斷 */
function tierOfTask(task: CeoTask, kind: CeoTaskKind): DifficultyTier {
  if (task.difficultyTier) return task.difficultyTier;
  const intentMode: CeoIntentMode =
    kind === 'app' ? (task.newApp ? 'new_app' : 'edit_app') : task.planNeeded ? 'assistant_plan' : 'assistant';
  return classifyDifficulty({ intentMode, requirement: task.requirement }).tier;
}

/** 從任務上持久化的壓縮摘要種子快取（跨續跑同一段 span 不重壓） */
function seedCompressCache(task: CeoTask): Map<string, string> {
  const cache = new Map<string, string>();
  if (task.contextSummary?.spanKey && task.contextSummary.summary) {
    cache.set(task.contextSummary.spanKey, task.contextSummary.summary);
  }
  return cache;
}

function makeTask(requirement: string, repo: string, kind: CeoTaskKind): CeoTask {
  return {
    id: 't_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36),
    title: cleanIncoming(requirement),
    requirement,
    kind,
    repo,
    branch: '',
    status: 'running',
    phase: '準備中',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    attempts: 0,
    logs: [],
    usage: { calls: 0, tokens: 0, chars: 0 },
    commits: [],
  };
}

function currentTaskGroupId(): string {
  return getCeoRunGroup() || getCeoState().activeGroupId || getCeoState().groups[0]?.id || 'g1';
}

/** 同一組的建置任務只留一張卡：找目前那張用來原地更新 */
function findReusableAppTask(groupId: string): CeoTask | null {
  const gid = groupId || currentTaskGroupId();
  const apps = getCeoState().tasks.filter(
    (t) => t.kind === 'app' && (t.groupId || getCeoState().groups[0]?.id || 'g1') === gid,
  );
  if (!apps.length) return null;
  return apps.slice().sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0))[0];
}

/** 新的建置需求：沿用同組既有建置卡的 id，卡片原地更新；不同 repo 不沿用舊 commit 清單 */
function prepareAppTask(requirement: string, repo: string, newApp: boolean): CeoTask {
  const gid = currentTaskGroupId();
  const base = makeTask(requirement, repo, 'app');
  base.groupId = gid;
  if (newApp) base.newApp = true;
  const prev = findReusableAppTask(gid);
  if (!prev) return base;
  const sameRepo = !!prev.repo && !!repo && prev.repo === repo;
  return {
    ...base,
    id: prev.id,
    groupId: prev.groupId || gid,
    createdAt: prev.createdAt || base.createdAt,
    commits: sameRepo ? (prev.commits || []).slice() : [],
  };
}

/** 把同組其他舊建置卡收掉，commit 紀錄併進目前這張卡 */
function absorbOtherAppTasksInto(taskId: string, groupId: string | undefined, baseCommits: CeoCommitInfo[]): CeoCommitInfo[] {
  const gid = groupId || currentTaskGroupId();
  const map = new Map<string, CeoCommitInfo>();
  for (const c of baseCommits) map.set(c.sha, c);
  for (const t of getCeoState().tasks) {
    if (t.id === taskId || t.kind !== 'app') continue;
    if ((t.groupId || getCeoState().groups[0]?.id || 'g1') !== gid) continue;
    for (const c of t.commits || []) map.set(c.sha, c);
    discardCeoTask(t.id);
  }
  return Array.from(map.values()).sort((a, b) => (a.at || 0) - (b.at || 0));
}

/** 簡單助理問答成功後不留紀錄卡（對話訊息仍在）；失敗或需要確認的才保留卡片 */
function dropFinishedAssistantCard(taskId: string): void {
  const t = getCeoTask(taskId);
  if (!t) return;
  if (t.kind === 'assistant' && t.status === 'success' && !t.plan && !t.commitSha) {
    discardCeoTask(taskId);
  }
}

function stageOf(ctx: RunCtx, text: string): void {
  setCeoRuntime({ stage: text });
  setCeoActivity({ taskId: ctx.task.id, kind: 'stage', text });
  patchCeoTask(ctx.task.id, { phase: text });
  ctx.task = { ...ctx.task, phase: text };
  if (isNative()) {
    const now = Date.now();
    if (now - ctx.lastNotifyAt > 1500) {
      ctx.lastNotifyAt = now;
      void LocalModel.ceoKeepAlive({ title: 'CEO 工作中：' + ctx.task.title, text }).catch(() => undefined).catch(() => undefined);
    }
  }
}


async function prepareContextText(
  keys: KeyEntry[],
  settings: AppSettings,
  repo: string,
  kind: CeoTaskKind,
  query = '',
): Promise<{ capText: string; memoryText: string; modelMemoryText: string; profileMemoryText: string; skillsText: string; goalsText: string }> {
  let capText = '';
  try {
    const snap = await snapshotCapabilities(keys, settings);
    capText = formatCapabilitySnapshot(snap);
  } catch {
    capText = '';
  }
  let memoryText = '（沒有記憶）';
  try {
    const mem = await getRepoMemory(kind === 'app' ? repo : '_assistant');
    memoryText = formatRepoMemory(mem);
  } catch {
    memoryText = '（沒有記憶）';
  }
  let modelMemoryText = '';
  try {
    const memories = await listModelMemories();
    modelMemoryText = formatModelMemoryPrompt(usableKeys(keys), memories);
  } catch {
    modelMemoryText = '';
  }
  // 結構化長期記憶（v0.50.52）：與本次需求相關者優先，字數預算 1200
  let profileMemoryText = '';
  try {
    profileMemoryText = formatMemoryPrompt(1200, query);
  } catch {
    profileMemoryText = '';
  }
  // 已學會的技能（v0.50.54）：名稱＋說明而已，字數預算 800，相關者優先
  let skillsText = '';
  try {
    skillsText = formatSkillsPrompt(800, query);
  } catch {
    skillsText = '';
  }
  // 進行中的長期目標（v0.50.56）：字數預算 600，只注入 active
  let goalsText = '';
  try {
    goalsText = formatGoalsPrompt(600);
  } catch {
    goalsText = '';
  }
  return { capText, memoryText, modelMemoryText, profileMemoryText, skillsText, goalsText };
}

function makeToolCtx(
  task: CeoTask,
  keys: KeyEntry[],
  settings: AppSettings,
  images: string[],
  docsText: string,
  signal: AbortSignal,
  artifacts: CeoArtifact[],
  rememberLabel: string,
): CeoToolCtx {
  let ctxRef: RunCtx | null = null;
  const toolCtx: CeoToolCtx = {
    settings,
    keys,
    images,
    docsText,
    online: typeof navigator === 'undefined' ? true : navigator.onLine !== false,
    signal,
    stage: (s: string) => {
      setCeoRuntime({ stage: s });
      if (ctxRef) stageOf(ctxRef, s);
    },
    artifacts,
    taskId: task.id,
    remember: async (note: string, kind: 'note' | 'convention') => {
      await addRepoNote(rememberLabel, note, kind);
    },
    onLiveLine: (line: string) => {
      addCeoMessage({ role: 'assistant', text: '🎧 ' + line, kind: 'note', taskId: task.id });
    },
  };
  void ctxRef;
  return toolCtx;
}

async function initRepoCtx(
  task: CeoTask,
  token: string,
  login: string,
  keys: KeyEntry[],
  settings: AppSettings,
  choice: string,
  images: string[],
  docsText: string,
  signal: AbortSignal,
): Promise<RunCtx> {
  let owner = '';
  let repo = '';
  let repoInfo: GhRepo;
  let branch = 'main';
  let tree: GhTreeEntry[] = [];
  let headSha = '';
  if (task.newApp) {
    // 全新的 App：規劃階段先不建 repo（按開始做才建），這裡只用帳號與暫定的名稱起新專案模板
    owner = (login || task.repo.split('/')[0] || '').trim();
    repo = task.newRepoName || 'new-app';
    if (!owner) throw new Error('讀不到你的 GitHub 登入帳號。請到「設定」分頁的 GitHub 區塊按「驗證」後再試。');
    repoInfo = { id: 0, full_name: `${owner}/${repo}`, default_branch: 'main', private: true };
    branch = 'main';
    // 規劃時 repo 還不存在（404 就當空的）；核准後已建立、或續跑時就照既有 repo 讀
    try {
      const info = await getRepo(token, owner, repo);
      repoInfo = info;
      branch = info.default_branch || 'main';
      try {
        tree = await getRepoTree(token, owner, repo, branch);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (!/empty|409/i.test(msg)) throw e;
      }
      try {
        headSha = await getBranchHead(token, owner, repo, branch);
      } catch {
        headSha = '';
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (!/404|not found/i.test(msg)) throw e;
    }
  } else {
    [owner, repo] = task.repo.split('/');
    if (!owner || !repo) throw new Error('repo 格式要是 owner/repo。');
    try {
      repoInfo = await getRepo(token, owner, repo);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (/404|not found/i.test(msg)) {
        const own = owner.toLowerCase() === (login || '').toLowerCase();
        if (own && login) {
          try {
            await ensureRepo(token, repo, true);
            logTask(task.id, 'repo', `目標 repo 不存在，已自動建立私有的 ${task.repo}`);
            repoInfo = await getRepo(token, owner, repo);
          } catch (e2) {
            const m2 = e2 instanceof Error ? e2.message : String(e2);
            throw new Error(`找不到 repo「${task.repo}」，自動建立也失敗：${m2}`);
          }
        } else {
          throw new Error(
            `找不到 repo「${task.repo}」（或 token 沒有權限）。只能自動建立你自己帳號（${login || '登入帳號'}）底下的 repo，` +
              '請確認名稱正確，且 token 有 Contents、Actions、Workflows 的讀寫權限。',
          );
        }
      } else {
        throw e;
      }
    }
    branch = repoInfo.default_branch || 'main';
    try {
      tree = await getRepoTree(token, owner, repo, branch);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (/empty|409/i.test(msg)) tree = [];
      else throw e;
    }
    try {
      headSha = await getBranchHead(token, owner, repo, branch);
    } catch {
      headSha = '';
    }
  }

  const treePaths = new Set<string>();
  const basePaths = new Set<string>();
  const baseShas: Record<string, string> = {};
  for (const e of tree) {
    if (e.type === 'blob') {
      treePaths.add(e.path);
      basePaths.add(e.path);
      if (e.sha) baseShas[e.path] = e.sha;
    }
  }
  let baseHeadSha = headSha;

  const stagedWrites: Record<string, StagedFile> = {};
  const stagedDeletes = new Set<string>();
  const filesTouched = new Set<string>();
  const seeded: string[] = [];

  const hasGradle = tree.some((e) => /(^|\/)settings\.gradle(\.kts)?$/.test(e.path));
  const workflows = workflowFilesIn(tree);
  const base = singleFileProject({ name: repo, lang: 'kotlin' });
  const fixBranch = (yml: string) => yml.replace(/branches:\s*\[main\]/, `branches: [${branch}]`);
  if (!hasGradle) {
    for (const [path, content] of Object.entries(base)) {
      if (!treePaths.has(path)) {
        const fixed = path.endsWith('build.yml') ? fixBranch(content) : content;
        stagedWrites[path] = { content: fixed };
        treePaths.add(path);
        filesTouched.add(path);
        seeded.push(path);
      }
    }
  } else if (workflows.length === 0) {
    const path = '.github/workflows/build.yml';
    if (!treePaths.has(path)) {
      stagedWrites[path] = { content: fixBranch(workflowYml()) };
      treePaths.add(path);
      filesTouched.add(path);
      seeded.push(path);
    }
  }

  const memKey = task.newApp && !task.repo ? '_newapp:' + task.id : task.repo;
  const { capText, memoryText, modelMemoryText, profileMemoryText, skillsText, goalsText } = await prepareContextText(keys, settings, memKey, 'app', task.requirement);
  const artifacts: CeoArtifact[] = [];
  const toolCtx = makeToolCtx(task, keys, settings, images, docsText, signal, artifacts, memKey);

  // 上次執行被關掉或停下時暫存的修改：只要有中斷點就接回來（不再限定 planStatus，舊版任務也能續跑）
  let restoredSelfCheck = false;
  try {
    const cp = await loadCeoCheckpoint(task.id);
    const identity = cp ? validateCheckpointIdentity(cp, owner + '/' + repo) : null;
    if (cp && identity && !identity.ok) {
      // 身分對不上（串到別的 repo/內容損壞）：丟棄，絕不把別人的暫存套上來
      logTask(task.id, 'file', '上次暫存修改身分驗證失敗（' + (identity.reason || '') + '），已丟棄不套用');
      await clearCeoCheckpoint(task.id);
    } else if (cp) {
      if (cp.baseHeadSha && headSha && cp.baseHeadSha !== headSha) {
        // 遠端在中斷期間被改過：暫存照接回，但 commit 時逐檔衝突檢查把關；
        // base 改用 checkpoint 當時的樹，才能比出遠端動了哪些檔
        logTask(task.id, 'file', '遠端在中斷期間有新 commit，暫存修改照接回；commit 前會逐檔檢查衝突');
        baseHeadSha = cp.baseHeadSha;
        try {
          const baseTree = await getRepoTree(token, owner, repo, cp.baseHeadSha);
          for (const k of Object.keys(baseShas)) delete baseShas[k];
          basePaths.clear();
          for (const e of baseTree) {
            if (e.type === 'blob') {
              basePaths.add(e.path);
              if (e.sha) baseShas[e.path] = e.sha;
            }
          }
        } catch {
          /* base 樹讀不到就用目前樹，commit 衝突檢查仍以 head 變化為準 */
        }
      } else if (cp.baseHeadSha) {
        baseHeadSha = cp.baseHeadSha;
      }
      for (const [p, content] of Object.entries(cp.stagedWrites || {})) {
        stagedWrites[p] = { content };
        treePaths.add(p);
        filesTouched.add(p);
      }
      for (const p of cp.stagedDeletes || []) {
        treePaths.delete(p);
        stagedDeletes.add(p);
        filesTouched.add(p);
      }
      for (const p of cp.filesTouched || []) filesTouched.add(p);
      restoredSelfCheck = !!cp.selfChecked;
      if (Object.keys(cp.stagedWrites || {}).length || (cp.stagedDeletes || []).length) {
        logTask(task.id, 'file', `已接回上次暫存的 ${Object.keys(cp.stagedWrites || {}).length + (cp.stagedDeletes || []).length} 個檔案修改`);
      }
    }
  } catch {
    /* 讀不到中斷點就當沒有 */
  }

  const initialModelOffset = await initTaskModelOffset(task.id, keys, settings, choice, 'coding');
  const ctx: RunCtx = {
    task: { ...task, branch },
    kind: 'app',
    mode: 'plan',
    token,
    login,
    keys,
    settings,
    choice,
    images,
    docsText,
    signal,
    owner,
    repo,
    branch,
    repoInfo,
    tree,
    treePaths,
    basePaths,
    baseShas,
    headSha,
    baseHeadSha,
    stagedWrites,
    stagedDeletes,
    filesTouched,
    messages: [],
    systemPrompt: '',
    modelOffset: initialModelOffset,
    lastFingerprint: task.lastFingerprint || '',
    toolCtx,
    seeded,
    lastNotifyAt: 0,
    activeRunId: null,
    capText,
    memoryText,
    modelMemoryText,
    profileMemoryText,
    skillsText,
    goalsText,
    chatDigest: earlierDigest(),
    selfCheckDone: restoredSelfCheck,
    verification: task.verification,
    modelDirty: restoredSelfCheck || Object.keys(stagedWrites).some((p) => !seeded.includes(p)),
    buildState: task.buildStatus || 'none',
    nudgeCount: 0,
    callsThisRun: 0,
    tokensThisRun: 0,
    forceThinkOnce: false,
    repeat: null,
    toolGroups: selectToolGroups({ kind: 'app', requirement: task.requirement }),
    recentActions: [],
    totalActions: 0,
    lastBlocker: '',
    finishBounces: 0,
    tier: tierOfTask(task, 'app'),
    compressCache: seedCompressCache(task),
    compressFailed: new Set(),
    compressionsThisRun: 0,
    reflectionBuildDone: false,
  };
  // 讓工具內的進度更新直接反映到這個任務
  ctx.toolCtx.stage = (s: string) => stageOf(ctx, s);
  // 平行子代理（v0.50.80）：用量計入任務護欄、派工前預檢、規劃階段禁腳本子任務
  ctx.toolCtx.onUsage = (calls: number, tokens: number) => {
    ctx.callsThisRun += calls;
    ctx.tokensThisRun += tokens;
  };
  ctx.toolCtx.usageSnapshot = () => ({
    calls: ctx.callsThisRun,
    tokens: ctx.tokensThisRun,
    maxCalls: MAX_CALLS_PER_RUN,
    maxTokens: MAX_TOKENS_PER_RUN,
  });
  ctx.toolCtx.ceoMode = () => ctx.mode;
  if (task.lastFingerprint) ctx.lastFingerprint = task.lastFingerprint;
  const codingPool = usableKeys(keys);
  if (codingPool.length > 0 && codingPool.every((k) => (k.provider || '').toLowerCase() === 'agnes')) {
    logTask(
      task.id,
      'model',
      '目前只有 Agnes 可用：Agnes 一般對話夠用，但寫 Android 程式與修編譯錯誤較容易卡住，建議到「設定」新增一顆較會寫程式的模型（例如 Claude、GPT、Gemini 或 DeepSeek），CEO 會自動優先使用它。',
    );
  }
  return ctx;
}

async function initAssistantCtx(
  task: CeoTask,
  keys: KeyEntry[],
  settings: AppSettings,
  choice: string,
  images: string[],
  docsText: string,
  signal: AbortSignal,
): Promise<RunCtx> {
  const repo = task.repo || '';
  const { capText, memoryText, modelMemoryText, profileMemoryText, skillsText, goalsText } = await prepareContextText(keys, settings, repo, 'assistant', task.requirement);
  const artifacts: CeoArtifact[] = [];
  const toolCtx = makeToolCtx(task, keys, settings, images, docsText, signal, artifacts, '_assistant');
  const initialModelOffset = await initTaskModelOffset(task.id, keys, settings, choice, 'general');
  const ctx: RunCtx = {
    task: { ...task },
    kind: 'assistant',
    mode: 'assistant',
    token: '',
    login: '',
    keys,
    settings,
    choice,
    images,
    docsText,
    signal,
    owner: '',
    repo: '',
    branch: '',
    repoInfo: null,
    tree: [],
    treePaths: new Set(),
    basePaths: new Set(),
    baseShas: {},
    headSha: '',
    baseHeadSha: '',
    stagedWrites: {},
    stagedDeletes: new Set(),
    filesTouched: new Set(),
    messages: [],
    systemPrompt: '',
    modelOffset: initialModelOffset,
    lastFingerprint: '',
    toolCtx,
    seeded: [],
    lastNotifyAt: 0,
    activeRunId: null,
    capText,
    memoryText,
    modelMemoryText,
    profileMemoryText,
    skillsText,
    goalsText,
    chatDigest: earlierDigest(),
    selfCheckDone: false,
    verification: task.verification,
    modelDirty: false,
    buildState: 'none',
    nudgeCount: 0,
    callsThisRun: 0,
    tokensThisRun: 0,
    forceThinkOnce: false,
    repeat: null,
    toolGroups: selectToolGroups({ kind: 'assistant', requirement: task.requirement }),
    recentActions: [],
    totalActions: 0,
    lastBlocker: '',
    finishBounces: 0,
    tier: tierOfTask(task, 'assistant'),
    compressCache: seedCompressCache(task),
    compressFailed: new Set(),
    compressionsThisRun: 0,
    reflectionBuildDone: false,
  };
  ctx.toolCtx.stage = (s: string) => stageOf(ctx, s);
  // 平行子代理（v0.50.80）：用量計入任務護欄、派工前預檢、規劃階段禁腳本子任務
  ctx.toolCtx.onUsage = (calls: number, tokens: number) => {
    ctx.callsThisRun += calls;
    ctx.tokensThisRun += tokens;
  };
  ctx.toolCtx.usageSnapshot = () => ({
    calls: ctx.callsThisRun,
    tokens: ctx.tokensThisRun,
    maxCalls: MAX_CALLS_PER_RUN,
    maxTokens: MAX_TOKENS_PER_RUN,
  });
  ctx.toolCtx.ceoMode = () => ctx.mode;
  return ctx;
}

function normalizePath(p: string): string {
  let path = p.trim().replace(/\\/g, '/');
  while (path.startsWith('./')) path = path.slice(2);
  path = path.replace(/^\/+/, '');
  if (!path || path.includes('..')) throw new Error('檔案路徑不對：' + p);
  return path;
}

function listFilesText(ctx: RunCtx, prefix: string): string {
  const pre = prefix.trim().replace(/^\/+/, '').replace(/\/+$/, '');
  const paths = Array.from(ctx.treePaths)
    .filter((p) => !ctx.stagedDeletes.has(p))
    .filter((p) => (pre ? p === pre || p.startsWith(pre + '/') : true))
    .sort();
  if (paths.length === 0) return '（沒有符合的檔案）';
  const shown = paths.slice(0, 400);
  return (shown.join('\n') + (paths.length > shown.length ? `\n…還有 ${paths.length - shown.length} 個檔案` : '')).slice(
    0,
    8000,
  );
}

async function readFileText(ctx: RunCtx, rawPath: string): Promise<string> {
  const path = normalizePath(rawPath);
  if (ctx.stagedWrites[path]) {
    return ctx.stagedWrites[path].content.slice(0, 26000);
  }
  if (!ctx.treePaths.has(path)) return '（檔案不存在）';
  try {
    const content = await getRepoFile(ctx.token, ctx.owner, ctx.repo, path, ctx.branch);
    return content.slice(0, 26000) + (content.length > 26000 ? '\n…（內容太長，後面省略）' : '');
  } catch (e) {
    return '讀取失敗：' + (e instanceof Error ? e.message : String(e));
  }
}

async function fileFullContent(ctx: RunCtx, path: string): Promise<string> {
  if (ctx.stagedWrites[path]) return ctx.stagedWrites[path].content;
  if (!ctx.treePaths.has(path)) throw new Error('檔案不存在：' + path);
  return await getRepoFile(ctx.token, ctx.owner, ctx.repo, path, ctx.branch);
}

async function searchCodeTool(ctx: RunCtx, args: Record<string, unknown>): Promise<string> {
  const query = String(args.query ?? args.q ?? '').trim();
  if (!query) return '缺少 query。';
  const prefix = String(args.path ?? '').trim().replace(/^\/+/, '');
  const out: string[] = [];
  const ql = query.toLowerCase();
  // 先搜暫存中的修改
  for (const [p, f] of Object.entries(ctx.stagedWrites)) {
    if (prefix && !p.startsWith(prefix)) continue;
    const lines = f.content.split('\n');
    let hits = 0;
    for (let i = 0; i < lines.length && hits < 8; i++) {
      if (lines[i].toLowerCase().includes(ql)) {
        out.push('（暫存）' + p + ':' + (i + 1) + ': ' + lines[i].trim().slice(0, 180));
        hits++;
      }
    }
  }
  if (ctx.kind === 'app' && ctx.token) {
    try {
      const items = await searchCode(ctx.token, ctx.owner, ctx.repo, query, 15);
      for (const it of items) {
        if (prefix && !it.path.startsWith(prefix)) continue;
        const frags = (it.text_matches || [])
          .map((m) => (m.fragment || '').replace(/\s+/g, ' ').trim().slice(0, 160))
          .filter(Boolean)
          .slice(0, 2);
        out.push(it.path + (frags.length ? '\n  ' + frags.join('\n  ') : ''));
      }
    } catch (e) {
      out.push('（GitHub 搜尋失敗：' + (e instanceof Error ? e.message : String(e)).slice(0, 160) + '）');
    }
  }
  if (out.length === 0) return '（找不到含「' + query + '」的程式碼）';
  return out.slice(0, 40).join('\n').slice(0, 6000);
}

function recordCommitInfo(
  ctx: RunCtx,
  sha: string,
  message: string,
  url: string,
  detail: GhCommitDetail | null,
  changedCount: number,
): void {
  const taskNow = getCeoTask(ctx.task.id) || ctx.task;
  const info: CeoCommitInfo = {
    sha,
    message: message.slice(0, 200),
    url,
    files: detail?.files?.length ?? changedCount,
    additions: detail?.stats?.additions,
    deletions: detail?.stats?.deletions,
    at: Date.now(),
    modelKey: ctx.activeModelKey,
    modelLabel: ctx.activeModelLabel || ctx.task.model || undefined,
  };
  const commits = [...(taskNow.commits || []), info].slice(-30);
  patchCeoTask(ctx.task.id, { commits });
}

function persistCheckpoint(ctx: RunCtx): void {
  if (ctx.kind !== 'app') return;
  const writes: Record<string, string> = {};
  for (const [path, f] of Object.entries(ctx.stagedWrites)) writes[path] = f.content;
  void saveCeoCheckpoint(ctx.task.id, {
    stagedWrites: writes,
    stagedDeletes: Array.from(ctx.stagedDeletes),
    filesTouched: Array.from(ctx.filesTouched),
    selfChecked: ctx.selfCheckDone,
    repo: ctx.owner && ctx.repo ? ctx.owner + '/' + ctx.repo : undefined,
    baseHeadSha: ctx.baseHeadSha || undefined,
    stagedSnapshot: true,
  });
}

/** 執行中提問暫停：把暫存修改、對話與狀態一起存起來，回答後從原地接續 */
async function savePauseCheckpoint(
  ctx: RunCtx,
  extra: {
    savedSummary?: string;
    iterations?: number;
    consecutiveNoOp?: number;
  } = {},
): Promise<void> {
  const writes: Record<string, string> = {};
  for (const [path, f] of Object.entries(ctx.stagedWrites)) writes[path] = f.content;
  const recent: Array<{ role: 'user' | 'assistant'; content: string }> = [];
  for (const m of ctx.messages.slice(-60)) {
    const c = typeof m.content === 'string' ? m.content : '';
    if (!c) continue;
    recent.push({ role: m.role === 'assistant' ? 'assistant' : 'user', content: c.slice(0, 12000) });
  }
  await saveCeoCheckpoint(ctx.task.id, {
    stagedWrites: writes,
    stagedDeletes: Array.from(ctx.stagedDeletes),
    filesTouched: Array.from(ctx.filesTouched),
    selfChecked: ctx.selfCheckDone,
    repo: ctx.owner && ctx.repo ? ctx.owner + '/' + ctx.repo : undefined,
    baseHeadSha: ctx.baseHeadSha || undefined,
    stagedSnapshot: true,
    messages: recent,
    mode: ctx.mode,
    state: {
      buildState: ctx.buildState,
      lastFingerprint: ctx.lastFingerprint,
      nudgeCount: ctx.nudgeCount,
      savedSummary: extra.savedSummary || '',
      iterations: extra.iterations || 0,
      consecutiveNoOp: extra.consecutiveNoOp || 0,
      activeModelKey: ctx.activeModelKey,
      activeModelLabel: ctx.activeModelLabel,
      activeModelKeyId: ctx.activeModelKeyId,
      modelDirty: ctx.modelDirty,
    },
  });
}

/** 回答問題續跑時，把上次的對話與狀態放回新的執行環境 */
function restorePauseState(ctx: RunCtx, cp: CeoCheckpoint | null): void {
  if (!cp) return;
  if (Array.isArray(cp.messages) && cp.messages.length) {
    ctx.messages = cp.messages.map((m) => ({ role: m.role, content: m.content }));
  }
  if (cp.mode === 'plan' || cp.mode === 'exec' || cp.mode === 'assistant') ctx.mode = cp.mode;
  const st = cp.state;
  if (!st) return;
  if (st.buildState) ctx.buildState = st.buildState;
  if (st.lastFingerprint !== undefined) ctx.lastFingerprint = st.lastFingerprint;
  if (st.nudgeCount !== undefined) ctx.nudgeCount = st.nudgeCount;
  if (st.modelDirty !== undefined) ctx.modelDirty = st.modelDirty;
  if (st.activeModelKey !== undefined) ctx.activeModelKey = st.activeModelKey;
  if (st.activeModelLabel !== undefined) ctx.activeModelLabel = st.activeModelLabel;
  if (st.activeModelKeyId !== undefined) ctx.activeModelKeyId = st.activeModelKeyId;
}

/** 任務結束時記一筆歷史到專案記憶（自動，不必靠模型記得呼叫 remember） */
async function recordTaskHistory(repo: string, title: string, summary: string, status: '成功' | '失敗', extra?: string): Promise<void> {
  try {
    const d = new Date();
    const date = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    const line =
      date +
      ' 「' +
      title.replace(/\s+/g, ' ').slice(0, 60) +
      '」' +
      status +
      (summary ? '：' + summary.replace(/\s+/g, ' ').slice(0, 240) : '') +
      (extra ? '（' + extra + '）' : '');
    await addRepoHistory(repo, line);
  } catch {
    /* ignore */
  }
}

/** 成功編譯後，用輕量快速的模型把這個專案的結構整理成專案地圖，下次任務不用重讀全部 */
async function refreshRepoProjectMap(ctx: RunCtx, sha?: string): Promise<void> {
  if (ctx.kind !== 'app' || !ctx.owner || !ctx.repo) return;
  if (usableKeys(ctx.keys).length === 0) return;
  const repo = `${ctx.owner}/${ctx.repo}`;
  try {
    const prev = await getRepoMemory(repo);
    const oldMap = formatProjectMap(prev?.projectMap, 2200) || '（尚無）';
    const fileList = Array.from(ctx.treePaths)
      .filter((p) => !ctx.stagedDeletes.has(p))
      .sort()
      .slice(0, 120)
      .join('\n');
    const planText = ctx.task.plan
      ? [ctx.task.plan.goal, ...(ctx.task.plan.steps || []).map((s) => s.title || s.detail || '')].filter(Boolean).join('\n').slice(0, 1200)
      : '';
    const system =
      '你是專案文件維護員。請根據現有專案地圖與這次任務的資訊，更新這個 App 的「專案地圖」。\n' +
      '只回傳一個 JSON，不要其他文字或 code fence，格式：\n' +
      '{"overview":"一兩句這個 App 做什麼","stack":["技術與版本"],"screens":["畫面或入口：用途"],"files":["路徑：用途"],"flows":["資料或互動流程"],"pitfalls":["限制或地雷"],"verify":["怎麼驗證"]}\n' +
      '每個陣列最多 8 條、每條短句、不要重複、不要寫這次任務的流水帳；只保留仍然正確的重要資訊，舊的若已不對就改掉。' +
      '沒有把握的欄位可以省略，但 overview 盡量保留/更新。';
    const user =
      `【現有專案地圖】\n${oldMap}\n\n` +
      `【這次任務】\n${ctx.task.title}\n${planText}\n` +
      (ctx.task.summary ? `成果：${ctx.task.summary.slice(0, 500)}\n` : '') +
      (ctx.filesTouched.size ? `這次動到的檔案：${Array.from(ctx.filesTouched).slice(0, 20).join('、')}\n` : '') +
      `\n【目前檔案清單】\n${fileList || '（空）'}`;
    const res = await callModel([{ role: 'user', content: user.slice(0, 12000) }], system, {
      keys: ctx.keys,
      settings: ctx.settings,
      choice: 'auto',
      maxTokens: 1600,
      purpose: 'light',
      signal: ctx.signal,
    });
    const raw = (res.text || '').trim();
    const m = /\{[\s\S]*\}/.exec(raw);
    if (!m) return;
    const parsed = JSON.parse(m[0]) as Partial<ProjectMap>;
    const updated = await updateRepoProjectMap(repo, parsed, sha || ctx.headSha || undefined);
    if (updated) {
      logTask(ctx.task.id, 'memory', `專案地圖已自動更新（${keyLabelOf(Array.from(usableKeys(ctx.keys)).find((k) => k.id === res.keyId) || usableKeys(ctx.keys)[0])}）`);
    }
  } catch {
    /* 地圖更新失敗不影響任務結果 */
  }
}

const MAX_BUILD_ATTEMPTS = 10;
/** 一次執行最多呼叫模型幾次、累計約多少 tokens；到頂先停下來免得一直消耗額度 */
const MAX_CALLS_PER_RUN = 40;
const MAX_TOKENS_PER_RUN = 2_000_000;

/** 改回私有：多次重試並確認真的變回私有；成功才清掉手機端的待還原紀錄 */
async function restoreRepoToPrivate(
  token: string,
  owner: string,
  repo: string,
): Promise<{ ok: boolean; error?: string }> {
  let lastErr = '';
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const r = await setRepoVisibility(token, owner, repo, true);
      if (r && r.private === true) {
        await removePendingRepoRestore(owner, repo);
        return { ok: true };
      }
      lastErr = 'GitHub 回應的 repo 狀態不是私有';
    } catch (e) {
      lastErr = e instanceof Error ? e.message : String(e);
    }
    if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, attempt * 1200));
  }
  try {
    const info = await getRepo(token, owner, repo);
    if (info.private === true) {
      await removePendingRepoRestore(owner, repo);
      return { ok: true };
    }
  } catch {
    /* 查不到就保留待還原紀錄，下次再試 */
  }
  const msg = lastErr || '改回私有失敗';
  await updatePendingRepoRestoreError(owner, repo, msg);
  return { ok: false, error: msg };
}

/** 設定有開「編譯時自動切公開」：推程式前若 repo 是私有就先改公開，這一輪編譯結束再改回私有。 */
async function ensureRepoPublicForBuild(ctx: RunCtx): Promise<void> {
  if (ctx.autoPublicTried) return;
  ctx.autoPublicTried = true;
  const conn = await loadGhConn();
  if (!conn.autoPublicOnBuild) return;
  if (!ctx.token || !ctx.owner || !ctx.repo) return;
  const pendingList = await loadPendingRepoRestores();
  const alreadyPending = pendingList.some((x) => x.owner === ctx.owner && x.repo === ctx.repo);
  const info = await getRepo(ctx.token, ctx.owner, ctx.repo);
  if (!info.private) {
    // wasPrivate 旗標：只有先前已登記待還原（原本私有、被我們切公開）才還原；
    // 原本就公開的 repo 絕不改成私有
    ctx.autoPublicApplied = alreadyPending;
    logTask(ctx.task.id, 'repo', alreadyPending
      ? `${ctx.owner}/${ctx.repo} 是先前切公開的私有 repo，這次編譯結束會改回私有`
      : `${ctx.owner}/${ctx.repo} 本來就是公開的，編譯後維持公開不還原`);
    return;
  }
  await addPendingRepoRestore(ctx.owner, ctx.repo);
  try {
    await setRepoVisibility(ctx.token, ctx.owner, ctx.repo, false);
  } catch (e) {
    const raw = e instanceof Error ? e.message : String(e);
    let actuallyPublic = false;
    try {
      const again = await getRepo(ctx.token, ctx.owner, ctx.repo);
      actuallyPublic = !again.private;
    } catch {
      actuallyPublic = false;
    }
    if (!actuallyPublic) {
      await removePendingRepoRestore(ctx.owner, ctx.repo);
      throw new Error(
        '設定開啟了「編譯時自動改公開」，但沒辦法把 ' +
          ctx.owner +
          '/' +
          ctx.repo +
          ' 改成公開：' +
          raw +
          '（token 需要 Administration 讀寫權限；不想自動切換請到「設定 → GitHub」分頁把它關掉）',
      );
    }
  }
  ctx.autoPublicApplied = true;
  logTask(ctx.task.id, 'repo', `依設定暫時把 ${ctx.owner}/${ctx.repo} 改成公開，編譯完成後會改回私有`);
}

async function restoreRepoVisibility(ctx: RunCtx): Promise<void> {
  const applied = !!ctx.autoPublicApplied;
  ctx.autoPublicApplied = false;
  if (!ctx.token || !ctx.owner || !ctx.repo) return;
  const conn = await loadGhConn();
  if (!conn.autoPublicOnBuild && !applied) return;
  // 不只依賴記憶體旗標：實際查一次 repo，現在是公開的就改回私有
  const pending = await loadPendingRepoRestores().catch(() => []);
  const wasPrivate = pending.some((x) => x.owner === ctx.owner && x.repo === ctx.repo && x.wasPrivate);
  let needRestore = applied && wasPrivate;
  try {
    const info = await getRepo(ctx.token, ctx.owner, ctx.repo);
    needRestore = !info.private && wasPrivate;
    if (!needRestore) {
      await removePendingRepoRestore(ctx.owner, ctx.repo);
      return;
    }
  } catch {
    if (!needRestore) return;
  }
  const r = await restoreRepoToPrivate(ctx.token, ctx.owner, ctx.repo);
  if (r.ok) {
    logTask(ctx.task.id, 'repo', `已把 ${ctx.owner}/${ctx.repo} 改回私有`);
  } else {
    logTask(
      ctx.task.id,
      'error',
      `改回私有失敗（已留在待還原清單，下次開 App 會自動再試）：${r.error || ''}`,
    );
  }
}

/** App 啟動時補救上次中斷沒改回私有的 repo */
export async function recoverPendingRepoRestores(): Promise<void> {
  let pending: Array<{ owner: string; repo: string }> = [];
  try {
    pending = await loadPendingRepoRestores();
  } catch {
    return;
  }
  if (pending.length === 0) return;
  const conn = await loadGhConn();
  if (!conn.token) return;
  for (const item of pending) {
    const r = await restoreRepoToPrivate(conn.token, item.owner, item.repo);
    if (r.ok) {
      addCeoMessage({
        role: 'assistant',
        text: `已把上次編譯時暫時公開的 ${item.owner}/${item.repo} 改回私有。`,
        kind: 'note',
      });
    } else {
      addCeoMessage({
        role: 'assistant',
        text: `上次編譯時暫時公開的 ${item.owner}/${item.repo} 還沒改回私有：${r.error || '網路或權限問題'}。下次開 App 會自動再試；若一直失敗，請確認「設定 → GitHub」分頁的 token 有 Administration 讀寫權限。`,
        kind: 'error',
      });
    }
  }
}

async function commitStaged(ctx: RunCtx, message: string): Promise<{ ok: boolean; text: string; sha?: string }> {
  const writes: Record<string, string> = {};
  for (const [path, f] of Object.entries(ctx.stagedWrites)) writes[path] = f.content;
  const deletes = Array.from(ctx.stagedDeletes);
  if (Object.keys(writes).length === 0 && deletes.length === 0) {
    return { ok: false, text: '目前沒有暫存的變更可以提交（先用 write_file 或 edit_file 改檔案）。' };
  }
  if (ctx.modelDirty && !ctx.selfCheckDone) {
    logTask(ctx.task.id, 'file', 'commit 被擋下：還沒做 self_check');
    return {
      ok: false,
      text:
        'commit 被擋下：改完檔案後要先呼叫 self_check 做自我檢查，才能 commit。' +
        '請照步驟逐項確認（語法與括號完整、import／符號都有定義、參照的 ID 與字串存在、沒有截斷或省略、照需求逐項對過），' +
        '把檢查結果放進 items，並附上 requirements（每項需要的功能與是否通過）再呼叫 self_check，全部通過後再 commit。',
    };
  }
  const reqs = ctx.task.verification?.requirements || [];
  if (ctx.kind === 'app' && (reqs.length === 0 || reqs.some((r) => !r.passed))) {
    ctx.selfCheckDone = false;
    logTask(ctx.task.id, 'file', 'commit 被擋下：需求對照還沒全部通過');
    return {
      ok: false,
      text:
        'commit 被擋下：self_check 要附上「需求對照」（requirements），逐條寫出使用者要的每一項、做了什麼修改、怎麼確認的，' +
        '並確認每一項 passed 都是 true 才能 commit。請先修正還沒通過的項目，再重新呼叫 self_check。',
    };
  }
  const msg = message.trim() || '更新程式';
  try {
    await ensureRepoPublicForBuild(ctx);
    if (!ctx.headSha) {
      const seeded = await ensureInitialCommit(ctx.token, ctx.owner, ctx.repo, ctx.branch);
      if (seeded) logTask(ctx.task.id, 'repo', `空 repo 已補上初始 commit（${ctx.owner}/${ctx.repo}）`);
    }
    // 推送前檢查遠端 head 是否在工作期間被改過（v0.50.88）：
    // 逐檔比對暫存路徑的 base/remote blob sha，動到同一檔就中止並回報，
    // 絕不直接採用遠端 head 當基礎把別人的改動蓋掉；沒重疊才安全接上新 head。
    try {
      const remoteHead = await getBranchHead(ctx.token, ctx.owner, ctx.repo, ctx.branch);
      if (remoteHead && ctx.baseHeadSha && remoteHead !== ctx.baseHeadSha) {
        const remoteTree = await getRepoTree(ctx.token, ctx.owner, ctx.repo, remoteHead);
        const remoteShas: Record<string, string> = {};
        for (const e of remoteTree) if (e.type === 'blob' && e.sha) remoteShas[e.path] = e.sha;
        const stagedPaths = [...new Set([...Object.keys(writes), ...deletes])];
        const conflicts = commitConflicts(stagedPaths, ctx.baseShas, remoteShas);
        if (conflicts.length) {
          logTask(ctx.task.id, 'repo', '遠端衝突，commit 中止：' + conflicts.join('、'));
          return {
            ok: false,
            text:
              'commit 中止：遠端在你工作期間被更新（' + remoteHead.slice(0, 7) + '），' +
              '而且動到了你也要改的檔案：' + conflicts.join('、') + '。' +
              '暫存修改都還留著，沒有推上去。請先 read_file 讀這些檔案的最新內容，' +
              '把你的修改重新套到最新版上（edit_file），再 self_check 後 commit。',
          };
        }
        logTask(ctx.task.id, 'repo', `遠端有新 commit ${remoteHead.slice(0, 7)}，與暫存檔案無重疊，接上最新版本推送`);
        ctx.headSha = remoteHead;
        ctx.baseHeadSha = remoteHead;
        ctx.tree = remoteTree;
        ctx.baseShas = remoteShas;
        ctx.basePaths = new Set(Object.keys(remoteShas));
        ctx.treePaths = new Set([
          ...Object.keys(remoteShas).filter((path) => !ctx.stagedDeletes.has(path)),
          ...Object.keys(ctx.stagedWrites),
        ]);
      } else if (remoteHead && !ctx.baseHeadSha) {
        ctx.headSha = remoteHead;
        ctx.baseHeadSha = remoteHead;
      }
    } catch (e) {
      // 衝突檢查本身失敗（讀不到遠端）就中止，不要盲推
      return {
        ok: false,
        text: 'commit 中止：推送前讀不到遠端最新狀態，無法確認沒有衝突（' +
          (e instanceof Error ? e.message : String(e)) + '）。暫存修改都還留著，稍後再 commit。',
      };
    }
    const r = await pushChanges(
      ctx.token,
      ctx.owner,
      ctx.repo,
      ctx.branch,
      writes,
      deletes,
      msg,
      ctx.headSha || undefined,
    );
    ctx.headSha = r.commit;
    ctx.baseHeadSha = r.commit;
    for (const path of Object.keys(writes)) ctx.basePaths.add(path);
    for (const path of deletes) {
      ctx.basePaths.delete(path);
      delete ctx.baseShas[path];
    }
    const changed = [...new Set([...Object.keys(writes), ...deletes])];
    for (const p of Object.keys(writes)) ctx.filesTouched.add(p);
    for (const p of deletes) ctx.filesTouched.add(p);
    ctx.stagedWrites = {};
    ctx.stagedDeletes.clear();
    ctx.modelDirty = false;
    ctx.selfCheckDone = false;
    ctx.buildState = 'none';
    ctx.nudgeCount = 0;
    void clearCeoCheckpoint(ctx.task.id).catch(() => undefined);
    const commitUrl = `https://github.com/${ctx.owner}/${ctx.repo}/commit/${r.commit}`;
    let detail: GhCommitDetail | null = null;
    try {
      detail = await getCommitDetail(ctx.token, ctx.owner, ctx.repo, r.commit);
    } catch {
      detail = null;
    }
    recordCommitInfo(ctx, r.commit, msg, commitUrl, detail, changed.length);
    logTask(
      ctx.task.id,
      'commit',
      `推上 GitHub：${r.commit.slice(0, 7)}「${msg}」` +
        (detail?.stats ? `（+${detail.stats.additions} −${detail.stats.deletions} 行，${detail.files?.length ?? changed.length} 檔）` : `（${changed.length} 檔）`),
    );
    stageOf(ctx, '已推上 GitHub，等待編譯開始…');
    patchCeoTask(ctx.task.id, {
      commitSha: r.commit,
      commitUrl,
      files: Array.from(ctx.filesTouched),
      lastFingerprint: ctx.lastFingerprint || undefined,
      buildStatus: undefined,
    });
    ctx.task = { ...ctx.task, commitSha: r.commit, commitUrl };
    return {
      ok: true,
      sha: r.commit,
      text: `已提交並推上 ${ctx.branch}：commit ${r.commit.slice(0, 7)}（${changed.length} 個檔案：${changed
        .slice(0, 12)
        .join(', ')}${changed.length > 12 ? '…' : ''}）`,
    };
  } catch (e) {
    // commit 沒成功就不用等編譯，馬上把剛才暫時公開的 repo 改回私有
    await restoreRepoVisibility(ctx);
    ctx.autoPublicTried = false;
    if (e instanceof GhConflictError) {
      try {
        ctx.headSha = await getBranchHead(ctx.token, ctx.owner, ctx.repo, ctx.branch);
      } catch {
        /* ignore */
      }
      return { ok: false, text: '推不上去：' + e.message + '（請重新 list_files / read_file 確認最新內容後再 commit）' };
    }
    return { ok: false, text: '推上 GitHub 失敗：' + (e instanceof Error ? e.message : String(e)) };
  }
}

/** 這個任務目前是不是在用 Cohere 寫程式（north-mini-code） */
function isCohereCodeActive(ctx: RunCtx): boolean {
  // 以 model id 為準（v0.50.65）：north-mini-code-1.0 才是寫程式專家；
  // command 家族就算掛在 cohereCode 條目下也是一般模型，不套寫程式思考開關
  const isCohereKey = (k: KeyEntry | undefined) =>
    !!k &&
    (/north-mini-code/i.test(k.model || '') ||
      (k.provider === 'cohereCode' && !/command/i.test(k.model || '')));
  const lockedId = lockedChoiceKeyId(ctx.choice);
  if (lockedId && isCohereKey(ctx.keys.find((x) => x.id === lockedId))) return true;
  if (ctx.activeModelKeyId && isCohereKey(ctx.keys.find((x) => x.id === ctx.activeModelKeyId))) return true;
  if (/north-mini-code|Cohere 寫程式/i.test(ctx.task.model || '')) return true;
  return false;
}

interface BuildOutcome {
  success: boolean;
  run?: GhRun;
  log?: string;
  prompt?: string;
  error?: string;
  sameError?: boolean;
  /** 同一個錯誤修不好，任務已經標成停止，不用再跑下一輪 */
  stopTask?: boolean;
  /** 編譯成功後的檢查摘要（工作了幾個、步驟幾個成功） */
  summaryLine?: string;
  /** 編譯成功且有產物時，要 CEO 先看過產物再收尾的提示 */
  checkPrompt?: string;
  /** GitHub 付款／額度／儲存額度擋住，不是程式錯誤，不要自動修錯 */
  billingBlocked?: boolean;
}

const BILLING_BLOCK_RE =
  /(payments? (?:have |has )?failed|spending limit|included minutes|free minutes|usage limit|billing|not been started because|Artifact storage quota|storage quota has been hit|Actions minutes)/i;

function isBillingBlockedText(text: string): boolean {
  return classifyBuildError(text || '') === 'billing' || BILLING_BLOCK_RE.test(text || '');
}

async function findRunForCommit(
  ctx: RunCtx,
  commitSha: string,
  pushedAt: number,
): Promise<GhRun | null> {
  void pushedAt;
  // 已知 build workflow 的路徑集合（tree＋暫存中的 workflow 檔）
  const workflowPaths = [
    ...new Set([
      ...workflowFilesIn(ctx.tree),
      ...Array.from(ctx.treePaths).filter((path) => /^\.github\/workflows\/[^/]+\.ya?ml$/i.test(path)),
      ...Object.keys(ctx.stagedWrites).filter((path) => /^\.github\/workflows\/[^/]+\.ya?ml$/i.test(path)),
    ]),
  ];
  const buildPath = knownBuildWorkflow(workflowPaths);
  const match = (runs: GhRun[]): GhRun | null =>
    matchBuildRun(runs, { branch: ctx.branch, headSha: commitSha, workflowPaths });
  let run = match(await listRuns(ctx.token, ctx.owner, ctx.repo, ctx.branch, 20));
  if (run) return run;
  for (let i = 0; i < 3; i++) {
    await sleep(5000, ctx.signal);
    run = match(await listRuns(ctx.token, ctx.owner, ctx.repo, ctx.branch, 20));
    if (run) return run;
  }
  // push 沒觸發編譯：只手動觸發已知 build workflow 一支（v0.50.88），
  // 不再把 repo 裡所有 workflow 全部 dispatch；失敗要回報原因。
  if (!buildPath) {
    logTask(
      ctx.task.id,
      'error',
      '找不到已知的 build workflow（.github/workflows/build.yml 或唯一一支 workflow），沒有自動觸發任何 workflow',
    );
    return null;
  }
  const dispatched = await dispatchWorkflowInputs(ctx.token, ctx.owner, ctx.repo, buildPath, ctx.branch);
  if (!dispatched.ok) {
    logTask(
      ctx.task.id,
      'error',
      `手動觸發 build workflow ${buildPath} 失敗：${dispatched.error || '未知錯誤'}（workflow 要宣告 workflow_dispatch，token 要有 Actions/Workflows 寫入權限）`,
    );
    return null;
  }
  logTask(ctx.task.id, 'repo', `push 未觸發編譯，已手動觸發 ${buildPath}`);
  for (let i = 0; i < 18; i++) {
    await sleep(5000, ctx.signal);
    run = match(await listRuns(ctx.token, ctx.owner, ctx.repo, ctx.branch, 20));
    if (run) return run;
  }
  return null;
}

async function collectFailureLog(ctx: RunCtx, run: GhRun): Promise<{ log: string; steps: string }> {
  let jobs: GhJob[] = [];
  try {
    jobs = await getRunJobs(ctx.token, ctx.owner, ctx.repo, run.id);
  } catch {
    jobs = [];
  }
  const failed = jobs.filter(
    (j) =>
      j.conclusion === 'failure' ||
      j.conclusion === 'timed_out' ||
      j.conclusion === 'cancelled' ||
      j.conclusion === 'startup_failure',
  );
  const targets = failed.length > 0 ? failed.slice(0, 2) : jobs.slice(0, 1);
  let log = '';
  const steps: string[] = [];
  for (const job of targets) {
    const badSteps = (job.steps || [])
      .filter((s) => s.conclusion && s.conclusion !== 'success' && s.conclusion !== 'skipped')
      .map((s) => s.name + '（' + s.conclusion + '）');
    if (badSteps.length) steps.push(job.name + '：' + badSteps.join('、'));
    try {
      const text = await getJobLogs(ctx.token, ctx.owner, ctx.repo, job.id);
      log += '\n// job ' + job.name + '\n' + text;
    } catch (e) {
      log += '\n（抓 job ' + job.name + ' 的 log 失敗：' + (e instanceof Error ? e.message : String(e)) + '）';
    }
  }
  return { log: extractErrorLog(log), steps: steps.join('；') };
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

const ARTIFACT_IMAGE_RE = /\.(png|jpe?g|webp|gif)$/i;
const ARTIFACT_TEXT_RE = /\.(log|txt|json|md|csv|ya?ml)$/i;

function artifactImageMime(name: string): string {
  const n = name.toLowerCase();
  if (n.endsWith('.png')) return 'image/png';
  if (n.endsWith('.webp')) return 'image/webp';
  if (n.endsWith('.gif')) return 'image/gif';
  return 'image/jpeg';
}

/** 找指定的 run（不填就找最近一次；可跨分支） */
async function findRunForTools(ctx: RunCtx, runIdArg: unknown): Promise<GhRun | null> {
  const runs = await listRuns(ctx.token, ctx.owner, ctx.repo, undefined, 20);
  const id = Number(runIdArg);
  if (Number.isFinite(id) && id > 0) {
    const hit = runs.find((r) => r.id === id);
    if (hit) return hit;
    // 前 20 筆找不到：直接查這筆 run？listRuns 只列最近，先從所有 workflow run 清單再找一次
    const branchRuns = await listRuns(ctx.token, ctx.owner, ctx.repo, ctx.branch, 50);
    const hit2 = branchRuns.find((r) => r.id === id);
    return hit2 || null;
  }
  return runs[0] || null;
}

function jobStepsText(job: GhJob): string[] {
  const lines: string[] = [];
  lines.push(`工作「${job.name}」：${job.status}${job.conclusion ? '（' + job.conclusion + '）' : ''}`);
  for (const s of (job.steps || []).slice(0, 40)) {
    lines.push(`  ${s.number}. ${s.name} → ${s.conclusion || s.status}`);
  }
  return lines;
}

async function waitForRunCompletion(ctx: RunCtx, run: GhRun, attemptNo: number): Promise<BuildOutcome> {
  let current = run;
  const started = Date.now();
  ctx.activeRunId = run.id;
  patchCeoTask(ctx.task.id, {
    runId: run.id,
    runUrl: run.html_url,
    runNumber: run.run_number,
  });
  ctx.task = { ...ctx.task, runId: run.id, runUrl: run.html_url, runNumber: run.run_number };
  logTask(ctx.task.id, 'build', `第 ${attemptNo} 次編譯開始（${run.html_url}）`);

  let pollFails = 0;
  for (;;) {
    checkAbort(ctx.signal);
    if (current.status === 'completed') break;
    const elapsed = Math.floor((Date.now() - started) / 1000);
    if (Date.now() - started > 30 * 60 * 1000) {
      ctx.activeRunId = null;
      throw new Error(`等 GitHub Actions 編譯超過 30 分鐘還沒有結果（${current.html_url}），先停下來。可以點進去看是不是卡住了，好了再按「繼續」。`);
    }
    stageOf(ctx, `GitHub 編譯中（第 ${attemptNo} 次，已等 ${Math.floor(elapsed / 60)} 分 ${elapsed % 60} 秒）…`);
    // 前面先密一點看，超過半分鐘後放慢，減少不必要的 GitHub 查詢
    const waitMs =
      ctx.settings.routingPreference === 'quality'
        ? 15000
        : ctx.settings.routingPreference === 'balanced'
          ? elapsed < 30
            ? 8000
            : 12000
          : elapsed < 30
            ? 5000
            : 12000;
    await sleep(waitMs, ctx.signal);
    checkAbort(ctx.signal);
    try {
      const runs = await listRuns(ctx.token, ctx.owner, ctx.repo, ctx.branch, 10);
      const found = runs.find((r) => r.id === current.id);
      if (found) current = found;
      pollFails = 0;
    } catch (e) {
      // 網路暫時失敗，下一輪再查；連續失敗太多就停下來，不要永遠卡著
      pollFails += 1;
      if (pollFails >= 8) {
        ctx.activeRunId = null;
        throw new Error('連續查不到 GitHub Actions 的編譯狀態（' + (e instanceof Error ? e.message : String(e)) + '），先停下來。網路恢復後按「繼續」即可。');
      }
    }
  }

  ctx.activeRunId = null;
  recordPerf('GitHub 編譯', Date.now() - started, `第 ${attemptNo} 次`);
  patchCeoTask(ctx.task.id, {
    runId: current.id,
    runUrl: current.html_url,
    runNumber: current.run_number,
  });
  ctx.task = { ...ctx.task, runId: current.id, runUrl: current.html_url, runNumber: current.run_number };

  if (current.conclusion === 'success') {
    await recordCompileOutcome(ctx, { success: true, run: current }, current.head_sha || ctx.headSha);
    let release: GhRelease | null = null;
    const wantTag = `build-${current.run_number}`;
    for (let i = 0; i < 8 && !release; i++) {
      try {
        const found = await getReleaseByTag(ctx.token, ctx.owner, ctx.repo, wantTag);
        if (found && found.tag_name === wantTag) release = found;
      } catch {
        release = null;
      }
      if (!release) {
        // 舊版會直接抓「最新一筆 Release」，常常抓到上一版的 APK；只接受這次編譯對應的 tag
        try {
          const latest = await latestRelease(ctx.token, ctx.owner, ctx.repo);
          if (latest && latest.tag_name === wantTag) release = latest;
        } catch {
          /* 下一輪再試 */
        }
      }
      if (release && Array.isArray(release.assets) && release.assets.length > 0) break;
      release = null;
      await sleep(4000, ctx.signal);
    }
    const asset = release?.assets?.find((a) => /\.apk$/i.test(a.name)) || release?.assets?.[0];
    if (!release || !asset) {
      const msg =
        `【編譯成功，但找不到 APK】GitHub Actions 第 ${current.run_number} 次編譯成功了（${current.html_url}），` +
        `但 Release 裡找不到這次對應的 ${wantTag} 或裡面的 .apk 檔（不會拿舊版本的 APK 充數）。請檢查 repo 的 workflow，確認最後有把 build/outputs/apk 的 APK 上傳成 Release（` +
        '可參考標準 workflow：用 softprops/action-gh-release 或 gh release create "build-${GITHUB_RUN_NUMBER}"）。' +
        '修好 workflow 後再 commit 一次，讓它重新編譯並建立 Release。';
      logTask(ctx.task.id, 'error', `第 ${attemptNo} 次編譯成功但 Release 沒有 APK`);
      ctx.buildState = 'failed';
      patchCeoTask(ctx.task.id, { buildStatus: 'failed' });
      return { success: false, run: current, log: '', prompt: msg };
    }
    patchCeoTask(ctx.task.id, {
      apkUrl: asset.browser_download_url,
      apkName: asset.name,
      releaseUrl: release.html_url,
      runUrl: current.html_url,
      runNumber: current.run_number,
      error: undefined,
    });
    ctx.task = {
      ...ctx.task,
      apkUrl: asset.browser_download_url,
      apkName: asset.name,
      releaseUrl: release.html_url,
      runUrl: current.html_url,
      runNumber: current.run_number,
    };
    logTask(ctx.task.id, 'build', `第 ${attemptNo} 次編譯成功：${release.html_url}`);
    // 編譯成功後也看一次現場：工作了哪些、步驟成功了幾個、有沒有上傳產物
    let summaryLine = '';
    let checkPrompt = '';
    try {
      const jobs = await getRunJobs(ctx.token, ctx.owner, ctx.repo, current.id);
      let stepsDone = 0;
      let stepsTotal = 0;
      for (const j of jobs) {
        for (const s of j.steps || []) {
          if (s.conclusion === 'skipped') continue;
          stepsTotal += 1;
          if (s.conclusion === 'success') stepsDone += 1;
        }
      }
      summaryLine =
        `編譯工作：` +
        (jobs.map((j) => `${j.name}（${j.conclusion || j.status}）`).join('、') || '（查不到工作') +
        `；步驟 ${stepsDone}/${stepsTotal} 成功`;
      logTask(ctx.task.id, 'build', '編譯後檢查：' + summaryLine);
    } catch {
      summaryLine = '';
    }
    try {
      const arts = await listRunArtifacts(ctx.token, ctx.owner, ctx.repo, current.id);
      if (arts.length > 0) {
        const list = arts.map((a) => `${a.name}（id ${a.id}，${(a.size_in_bytes / 1048576).toFixed(1)} MB）`).join('、');
        logTask(ctx.task.id, 'build', `這次編譯有 ${arts.length} 個產物：` + arts.map((a) => a.name).join('、'));
        checkPrompt =
          `【編譯成功：第 ${current.run_number} 次，有產物要檢查】\n` +
          `產物：${list}\n` +
          '請先用 view_artifact 打開其中跟這次改動有關的結果（圖片再加 ask_model 帶 from_artifact 看圖），確認功能真的正常或找出問題。' +
          '發現問題就直接 edit_file／write_file 修正後 commit；沒問題就用 finish 總結給使用者，並寫明你檢查了哪個產物、看到什麼。';
      }
    } catch {
      /* 列不出產物就只回報編譯成功 */
    }
    ctx.buildState = 'ok';
    patchCeoTask(ctx.task.id, { buildStatus: 'ok', sameErrorStreak: undefined });
    ctx.task = { ...ctx.task, sameErrorStreak: undefined };
    return { success: true, run: current, summaryLine, checkPrompt };
  }

  stageOf(ctx, '編譯失敗，下載錯誤紀錄…');
  logTask(ctx.task.id, 'build', `第 ${attemptNo} 次編譯失敗（${current.conclusion || 'failed'}），下載錯誤紀錄`);
  const { log, steps } = await collectFailureLog(ctx, current);
  if (isBillingBlockedText(log) || isBillingBlockedText(steps) || current.conclusion === 'startup_failure') {
    logTask(ctx.task.id, 'error', '編譯被 GitHub 帳號額度／付款設定擋住，停止自動修錯');
    ctx.buildState = 'billing';
    patchCeoTask(ctx.task.id, { buildStatus: 'billing' });
    return {
      success: false,
      run: current,
      log,
      billingBlocked: true,
      error: 'GitHub Actions 被帳號的付款／花費上限或免費分鐘數擋住，不是程式有錯。',
    };
  }
  const fp = compileErrorFingerprint(log); // v0.50.60：正規化錯誤文字指紋（去路徑/行號）
  // 先把這次失敗記到模型名下，下面換模型時才會照最新成功率排序
  await recordCompileOutcome(ctx, { success: false, run: current }, current.head_sha || ctx.headSha);
  const sameError = !!ctx.lastFingerprint && ctx.lastFingerprint === fp;
  const prevModel = ctx.task.model || '';
  const modelIsLocked = !!lockedChoiceKeyId(ctx.choice);
  const prevStreak = sameError ? ctx.task.sameErrorStreak || 1 : 0;
  const streak = sameError ? prevStreak + 1 : 1;
  ctx.lastFingerprint = fp;
  if (sameError) {
    recordDiag({
      category: 'tool',
      source: 'ceo.compile.repeat',
      message: `同一編譯錯誤指紋連續出現 ${streak} 次，強制換修法${modelIsLocked ? '（指定模型不換模）' : '並換模型'}`,
      meta: { streak, fingerprint: fp },
    });
  }
  patchCeoTask(ctx.task.id, { sameErrorStreak: streak });
  ctx.task = { ...ctx.task, sameErrorStreak: streak };
  if (streak >= 3) {
    const digest = compileErrorDigest(log);
    const errText =
      `同一個編譯錯誤已經連續出現 ${streak} 次（第 ${attemptNo} 次編譯），先停下來不再自動重試。` +
      '可以看下面的錯誤後按「重試」或「換模型重試」，也可以換一顆更適合寫程式的模型。' +
      (digest.length ? '\n\n【編譯錯誤】\n' + digest.slice(0, 8).join('\n') : '');
    patchCeoTask(ctx.task.id, {
      status: 'failed',
      phase: '同一個錯誤修不好，先停下來',
      summary: errText.slice(0, 300),
      error: errText.slice(0, 1600),
      lastFingerprint: fp,
      elapsedMs: Date.now() - ctx.task.createdAt,
    });
    logTask(ctx.task.id, 'error', `同一個編譯錯誤連續出現 ${streak} 次，停止自動修錯`);
    addCeoMessage({
      role: 'assistant',
      text: `❌ 「${ctx.task.title}」${errText}`,
      kind: 'error',
      taskId: ctx.task.id,
    });
    await recordTaskHistory(
      ctx.task.repo || '_assistant',
      ctx.task.title,
      '同一個編譯錯誤連續出現，停止自動修錯',
      '失敗',
      ctx.task.commitSha ? 'commit ' + ctx.task.commitSha.slice(0, 7) : undefined,
    );
    void notifyDone('CEO 任務停止', '同一個編譯錯誤修不好，先停下來了。').catch(() => undefined);
    return { success: false, run: current, log, prompt: '', sameError, stopTask: true };
  }
  if (sameError && streak === 2 && isCohereCodeActive(ctx)) {
    ctx.forceThinkOnce = true;
    logTask(ctx.task.id, 'model', '同一個錯誤第二次出現：下一次呼叫「Cohere 寫程式」先開啟思考（high）試一次');
  }
  if (modelIsLocked) {
    if (sameError) {
      logTask(
        ctx.task.id,
        'retry',
        `同一個錯誤再次出現，下一輪請換一個完全不同的修法（你指定模型，系統不自動換模；上一顆：${prevModel || '未知'}）`,
      );
    }
  } else {
    await advanceAutoModel(
      ctx,
      sameError ? '同一個錯誤再次出現（上一顆模型同樣的錯）' : '編譯失敗要自動修錯',
    );
  }
  ctx.buildState = 'failed';
  const number = ctx.task.attempts;
  const digest = compileErrorDigest(log);
  patchCeoTask(ctx.task.id, {
    lastFingerprint: fp,
    buildStatus: 'failed',
    error: `第 ${number} 次編譯失敗：${digest.slice(0, 3).join('；') || log.split('\n').filter((l) => l.trim()).slice(-1)[0] || '請看執行紀錄'}`.slice(0, 500),
  });
  const digestText = digest.length
    ? `【編譯錯誤清單（去重後全部 ${digest.length} 條，請每一條都修）】\n${digest.join('\n').slice(0, 14000)}\n\n`
    : '';
  const prompt =
    `【第 ${number} 次編譯失敗】GitHub Actions：${current.html_url}\n` +
    (steps ? `失敗的工作／步驟：${steps}\n` : '') +
    `【最新 commit】${ctx.headSha}\n` +
    digestText +
    `【錯誤紀錄摘錄】\n${log || '（沒有 log）'}\n\n` +
    '請照上面的錯誤清單，一次把每一條錯誤都修好（不要只修最後一條），再用 edit_file 或 write_file 修正，然後 commit 推上去。不要只講計畫。\n' +
    '修錯規矩：\n' +
    '1. 改任何檔案前先用 read_file 讀要改的檔案全文（至少看過前後相關段落），確認目前的內容再改。\n' +
    '2. 同一個頂層宣告（fun、val、class、data class、object）在整個專案只能出現一次；補回之前刪掉的內容前，先查其他檔案是否已經有同樣的宣告（例如 list_files＋read_file 或 search_code）。\n' +
    '3. 補上 import 時確認套件名稱正確（Compose 的 collectAsState 在 androidx.compose.runtime；Dialog 在 androidx.compose.ui.window；clip 在 androidx.compose.ui.draw）。\n' +
    '4. 改完後用 self_check 逐項檢查，把每一條編譯錯誤對應的修正列進去。\n' +
    '5. 同一個錯誤連續兩輪都修不好時，不要沿著前一次的補丁再補；先重新讀完整個失敗檔案，確認 import、函式簽名與 Compose API 的用法，再換一個完全不同的修法。\n' +
    '6. 看到 Unresolved reference: X（函式、畫面、顏色常數或變數）或 None of the following functions 時，先用 search_code／list_files／read_file 查 X 在專案裡是否已經有定義：有就改用現有的名稱或簽名呼叫；沒有就補上完整的定義（例如 @Composable fun X(...) { ... } 或 val X = Color(...)）放在合適的檔案，不能只改呼叫端就送上。\n' +
    '7. 不能為了修一個錯誤而引入另一個還沒定義的新符號（例如把 Red 改成 Blue、呼叫 HomeScreen 卻沒有定義它）；每次寫入前確認你用到的每個函式與顏色都在專案裡找得到。\n' +
    '8. 錯誤清單裡所有條目都要對應到具體修正；不要只修 collectAsState／import／lambda 參數這類其中一種，就忽略 Unresolved reference 或缺定義的問題。' +
    (sameError
      ? `\n注意：這個錯誤跟上一輪一模一樣。上一輪是「${prevModel || '前一顆模型'}」修的，它試過的修法沒有解決問題。` +
        (!modelIsLocked
          ? '系統這一輪會自動換另一顆模型接手；請不要照抄上一輪的改法，先列出還缺的符號與定義，重新讀完整個檔案，換一個完全不同的修法（例如補上缺少的函式或顏色常數、改用現有函式、補上缺少的 dependency、改 workflow）。'
          : '請不要照抄上一輪的改法，先列出還缺的符號與定義，重新讀完整個檔案，換一個完全不同的修法（例如補上缺少的函式或顏色常數、改用現有函式、補上缺少的 dependency、改 workflow）。')
      : '');
  return { success: false, run: current, log, prompt, sameError };
}

async function buildAndWait(ctx: RunCtx, commitSha: string): Promise<BuildOutcome> {
  const pushedAt = Date.now();
  const attemptNo = ctx.task.attempts + 1;
  patchCeoTask(ctx.task.id, { attempts: attemptNo, phase: '等待 GitHub Actions 開始' });
  ctx.task = { ...ctx.task, attempts: attemptNo };
  stageOf(ctx, `等待 GitHub Actions 開始（第 ${attemptNo} 次）…`);
  logTask(ctx.task.id, 'build', `等待 GitHub Actions 開始（第 ${attemptNo} 次，commit ${commitSha.slice(0, 7)}）`);
  const run = await findRunForCommit(ctx, commitSha, pushedAt);
  if (!run) {
    const wfs = Array.from(ctx.treePaths).filter((p) => /^\.github\/workflows\/[^/]+\.(ya?ml)$/i.test(p));
    const prompt =
      `【推上 GitHub 後一直沒有開始編譯】commit：${commitSha}\n` +
      `repo 裡的 workflow 檔：${wfs.length ? wfs.join(', ') : '（沒有任何 .github/workflows/*.yml）'}\n` +
      '請檢查並新增／修正 .github/workflows/build.yml：要能在 push 到這個分支或手動 workflow_dispatch 時執行，' +
      '用 Java 17（或 21）＋ gradle 編譯 Android 專案，並把產出的 APK 發成 Release（例如 gh release create "build-${GITHUB_RUN_NUMBER}" <apk>）。' +
      '寫好後再用 commit 推上去。';
    const fp = 'no-workflow-run';
    const sameError = ctx.lastFingerprint === fp;
    ctx.lastFingerprint = fp;
    if (!lockedChoiceKeyId(ctx.choice)) {
      await advanceAutoModel(ctx, sameError ? '同一個錯誤再次出現' : '推上去後沒有開始編譯');
    } else if (sameError) {
      logTask(ctx.task.id, 'retry', '同一個錯誤再次出現，維持你指定的模型換修法');
    }
    ctx.buildState = 'failed';
    patchCeoTask(ctx.task.id, { lastFingerprint: fp, buildStatus: 'failed' });
    logTask(ctx.task.id, 'error', '推上 GitHub 後沒有開始編譯');
    return { success: false, prompt, log: '', sameError };
  }
  return await waitForRunCompletion(ctx, run, attemptNo);
}

function finalMessage(task: CeoTask, summary: string): string {
  const lines: string[] = [];
  lines.push(`✅ 「${task.title}」做好了`);
  if (summary.trim()) lines.push('', summary.trim());
  lines.push('');
  if (task.files && task.files.length > 0) {
    lines.push(
      `這次動到的檔案（${task.files.length}）：` +
        task.files.slice(0, 12).join('、') +
        (task.files.length > 12 ? '…' : ''),
    );
  }
  if (task.commitUrl) lines.push('Commit：' + task.commitUrl);
  if (task.runUrl) lines.push('GitHub Actions：' + task.runUrl);
  lines.push(`總共編譯 ${task.attempts} 次` + (task.attempts > 1 ? `（自動修錯 ${task.attempts - 1} 輪）` : ''));
  lines.push('', 'APK 在下面的卡片，按「下載並安裝」就可以裝到手機上。還要改哪裡嗎？');
  return lines.join('\n');
}

function postToolAttachments(result: CeoToolResult, label: string, taskId: string): void {
  const has = (result.images?.length || 0) + (result.audios?.length || 0) + (result.videos?.length || 0) > 0;
  if (!has) return;
  addCeoMessage({
    role: 'assistant',
    text: label,
    images: result.images?.length ? result.images : undefined,
    audios: result.audios?.length ? result.audios : undefined,
    videos: result.videos?.length ? result.videos : undefined,
    taskId,
  });
}

// ---------------------------------------------------------------------------
// 規劃迴圈（核准前只能讀、查資料、remember、propose_plan、ask_user）
// ---------------------------------------------------------------------------

// 以下三組清單都由 toolRegistry 的旗標衍生（強化階段 3）
const PLAN_ALLOWED_TOOLS = PLAN_ALLOWED_TOOL_NAMES;
const PLAN_BLOCKED_WRITE = PLAN_BLOCKED_WRITE_TOOL_NAMES;
/** 沒有副作用、可以並行跑的工具 */
const PARALLEL_READONLY_TOOLS = PARALLEL_READONLY_TOOL_NAMES;

async function recordModelResult(
  ctx: RunCtx,
  taskId: string,
  res: { label: string; tokens: number; keyId?: string },
): Promise<void> {
  const prevLabel = ctx.task.model || '';
  const activeKey = res.keyId
    ? ctx.keys.find((k) => k.id === res.keyId)
    : ctx.keys.find((k) => keyLabelOf(k) === res.label);
  if (activeKey) {
    ctx.activeModelKeyId = activeKey.id;
    ctx.activeModelKey = modelMemoryKey(activeKey);
    ctx.activeModelLabel = keyLabelOf(activeKey);
  } else {
    ctx.activeModelKeyId = '';
    ctx.activeModelLabel = res.label;
  }
  if (!lockedChoiceKeyId(ctx.choice)) {
    let memories: Record<string, ModelMemory> = {};
    try {
      memories = memoryMapOf(await listModelMemories());
    } catch {
      memories = {};
    }
    const list = autoOrderedKeys(ctx.keys, ctx.settings, ctx.kind === 'app' ? 'coding' : 'general', memories);
    const idx = res.keyId
      ? list.findIndex((k) => k.id === res.keyId)
      : list.findIndex((k) => keyLabelOf(k) === res.label);
    if (idx >= 0) {
      ctx.modelOffset = idx;
      void saveCeoAutoCursor(list[(idx + 1) % list.length].id).catch(() => undefined);
    }
  }
  const used = Array.from(new Set([...(ctx.task.modelsUsed || []), res.label]));
  if (!prevLabel || prevLabel !== res.label) {
    const nextSwitches = prevLabel ? (ctx.task.modelSwitches || 0) + 1 : ctx.task.modelSwitches || 0;
    ctx.task = { ...ctx.task, model: res.label, modelSwitches: nextSwitches, modelsUsed: used };
    patchCeoTask(taskId, { model: res.label, modelSwitches: nextSwitches, modelsUsed: used });
    if (prevLabel) logTask(taskId, 'model', `已切換模型：${prevLabel} → ${res.label}`);
  } else if ((ctx.task.modelsUsed || []).length !== used.length) {
    ctx.task = { ...ctx.task, modelsUsed: used };
    patchCeoTask(taskId, { modelsUsed: used });
  }
}

/** 把這次 GitHub Actions 的編譯結果記到負責的模型名下（同一輪用 run id 去重） */
async function recordCompileOutcome(ctx: RunCtx, outcome: BuildOutcome, sha: string): Promise<void> {
  const run = outcome.run;
  if (!run || !ctx.owner || !ctx.repo) return;
  const conclusion = run.conclusion || '';
  let result: 'success' | 'failed' | null = null;
  if (outcome.success || conclusion === 'success') {
    result = 'success';
  } else if (conclusion === 'failure' || conclusion === 'timed_out') {
    // GitHub 額度／付款擋住不是模型程式的問題，不算模型失敗
    if (outcome.billingBlocked) return;
    result = 'failed';
  }
  if (!result) return;
  const commit = (ctx.task.commits || []).find((c) => c.sha === sha);
  let identity: { id?: string; provider?: string; model?: string; label?: string } | null = null;
  const modelKey = commit?.modelKey || ctx.activeModelKey || '';
  const label = commit?.modelLabel || ctx.activeModelLabel || '';
  if (modelKey && modelKey.includes('::')) {
    const at = modelKey.indexOf('::');
    identity = {
      provider: modelKey.slice(0, at),
      model: modelKey.slice(at + 2),
      label: label || modelKey.slice(at + 2),
    };
  }
  if (!identity && label && ctx.activeModelKeyId) {
    const hit = ctx.keys.find((k) => keyLabelOf(k) === label);
    if (hit) identity = { ...hit, label: keyLabelOf(hit) };
  }
  if (!identity) return;
  const updated = await recordModelCompileResult(identity, result, {
    repo: `${ctx.owner}/${ctx.repo}`,
    runKey: `${ctx.owner}/${ctx.repo}#${run.id}`,
  });
  if (updated) {
    const stat = modelCompileStats(updated);
    logTask(
      ctx.task.id,
      'model',
      `編譯${result === 'success' ? '成功' : '失敗'}已記到「${updated.label}」：累計成功 ${stat.success} 次、失敗 ${stat.failure} 次` +
        (stat.percent !== null ? `（成功率 ${stat.percent}%）` : ''),
    );
  }
}

// ---------------------------------------------------------------------------
// owner='agent' 工具 handler map（強化階段 3）：dispatch 以 toolRegistry 的
// 工具名為 key，handler 仍定義在 ceoAgent 內、以閉包引用同一份 ctx 與任務
// 狀態（resultLines／committedSha／finishSummary／askedQuestion 經 env 傳遞，
// 每輪迴圈建立 env，迴圈後同步回區域變數）。handler 內容與舊 if-chain 逐段
// 相同：原本的 continue 改成 return；propose_plan 在規劃迴圈原本是 break
// （停止處理後續動作），改成回傳 'break' 由迴圈執行。未知工具與 owner='tools'
// 的工具不在 map 裡，照舊落到並行唯讀批次／runCeoTool。
// ---------------------------------------------------------------------------

interface AgentToolEnv {
  ctx: RunCtx;
  taskId: string;
  resultLines: string[];
  committedSha: string | null;
  finishSummary: string | null;
  askedQuestion: string;
}

type AgentToolHandler = (name: string, args: Record<string, unknown>) => Promise<void>;

/** 執行迴圈的 agent 工具 handler map，涵蓋 registry 裡全部 owner='agent' 工具 */
function createAgentToolHandlers(env: AgentToolEnv): Record<string, AgentToolHandler> {
  const ctx = env.ctx;
  const taskId = env.taskId;
  /** 檔案類工具只有做 App 的任務能用（與舊迴圈守衛訊息相同） */
  const fileGuard = (name: string): boolean => {
    if (ctx.kind === 'app') return false;
    env.resultLines.push(name + '：助理模式沒有在改 GitHub repo，不能操作檔案。');
    return true;
  };
  const handleGithubTool: AgentToolHandler = async (name, args) => {
    const resultLines = env.resultLines;
    try {
      const conn = await loadGhConn();
      const token = ctx.token || conn.token;
      if (name === 'github_status') {
        let login = conn.login || ctx.owner || '';
        if (token && !login) {
          try {
            login = (await getLogin(token)).login;
          } catch {
            login = '';
          }
        }
        const saved = await loadCeoRepo();
        resultLines.push(
          'github_status：\n' +
            `GitHub token：${token ? '已設定' : '尚未設定（要請使用者到「設定 → GitHub」分頁貼一次 Personal Access Token）'}\n` +
            `登入帳號：${login || '（未知）'}\n` +
            `目前預設修改的 repo：${saved || '（尚未選定）'}` +
            (ctx.kind === 'app' && ctx.repo ? `\n這個任務的 repo：${ctx.owner}/${ctx.repo}` : ''),
        );
        return;
      }
      if (!token) {
        resultLines.push(name + '：還沒有 GitHub token，請使用者到「設定 → GitHub」分頁貼上 Personal Access Token。');
        return;
      }
      if (name === 'github_list_repos') {
        const rows = await listMyRepos(token);
        const limit = Math.min(Math.max(Number(args.limit) || 30, 1), 100);
        const list = rows.slice(0, limit).map((r) => `${r.full_name}（${r.private ? '私有' : '公開'}·${r.updated_at.slice(0, 10)}）`);
        resultLines.push('github_list_repos：\n' + (list.join('\n') || '（沒有任何 repo）') + (rows.length > limit ? `\n…共 ${rows.length} 個` : ''));
        logTask(taskId, 'tool', '列出 GitHub repo');
        return;
      }
      if (name === 'github_create_repo') {
        const slug = sanitizeRepoName(args.name);
        if (!slug) {
          resultLines.push('github_create_repo：缺少有效的 repo 名稱（只能用小寫英文字母、數字與連字號）。');
          return;
        }
        const user = await getLogin(token);
        const exists = await repoExists(token, user.login, slug);
        if (exists) {
          resultLines.push(`github_create_repo：已經有 ${user.login}/${slug}，不會覆蓋；請換新名稱或改用 github_set_repo 選它。`);
          return;
        }
        const isPrivate = args.private !== false;
        await ensureRepo(token, slug, isPrivate);
        const full = `${user.login}/${slug}`;
        await saveCeoRepo(full);
        if (ctx.kind === 'assistant') {
          ctx.task = { ...ctx.task, repo: full };
          patchCeoTask(taskId, { repo: full });
        }
        resultLines.push(`github_create_repo：已建立 ${full}（${isPrivate ? '私有' : '公開'}），並設為目前預設修改的 repo。`);
        logTask(taskId, 'tool', '建立 GitHub repo：' + full);
        return;
      }
      if (name === 'github_set_repo') {
        const repo = String(args.repo ?? '').trim().replace(/\.git$/i, '');
        if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
          resultLines.push('github_set_repo：格式要是 owner/repo。');
          return;
        }
        const [own, rep] = repo.split('/');
        const okRepo = await repoExists(token, own, rep);
        if (!okRepo) {
          resultLines.push(`github_set_repo：找不到 ${repo}，請用 github_list_repos 查正確名稱，或用 github_create_repo 建立。`);
          return;
        }
        await saveCeoRepo(repo);
        // 同步更新目前 ctx（不只預設值）：之後的讀寫/編譯都指向新 repo，暫存清掉避免跨 repo 污染
        ctx.owner = own; ctx.repo = rep; ctx.branch = ''; ctx.repoInfo = null;
        ctx.tree = []; ctx.treePaths = new Set(); ctx.basePaths = new Set(); ctx.baseShas = {};
        ctx.headSha = ''; ctx.baseHeadSha = ''; ctx.stagedWrites = {}; ctx.stagedDeletes = new Set();
        ctx.task = { ...ctx.task, repo };
        patchCeoTask(taskId, { repo });
        resultLines.push(`github_set_repo：已把 ${repo} 設為目前預設修改的 repo，本輪後續操作也改指向它（暫存已清）。`);
        logTask(taskId, 'tool', '設定 GitHub repo：' + repo);
        return;
      }
    } catch (e) {
      resultLines.push(name + ' 失敗：' + (e instanceof Error ? e.message : String(e)));
      return;
    }
  };
  const handleBuildTool: AgentToolHandler = async (name, args) => {
    const resultLines = env.resultLines;
    if (ctx.kind !== 'app' || !ctx.token) {
      resultLines.push(name + '：只有做 App 的工作可以用（需要 GitHub repo）。');
      return;
    }
    try {
      if (name === 'check_run') {
        const run = await findRunForTools(ctx, args.run_id);
        if (!run) {
          resultLines.push('check_run：找不到編譯紀錄。');
        } else {
          const jobs = await getRunJobs(ctx.token, ctx.owner, ctx.repo, run.id);
          const lines = [
            `第 ${run.run_number} 次編譯：${run.status}${run.conclusion ? '（' + run.conclusion + '）' : ''}｜分支 ${run.head_branch || ''}｜commit ${(run.head_sha || '').slice(0, 7)}`,
            run.html_url,
          ];
          for (const j of jobs) lines.push(...jobStepsText(j));
          if (args.include_log === true && run.status === 'completed') {
            const target = jobs.find((j) => j.conclusion && j.conclusion !== 'success' && j.conclusion !== 'skipped') || jobs[0];
            if (target) {
              try {
                const raw = (await getJobLogs(ctx.token, ctx.owner, ctx.repo, target.id)).replace(/\x1b\[[0-9;]*m/g, '');
                lines.push('', '--- 工作「' + target.name + '」紀錄摘錄 ---', extractErrorLog(raw).slice(-4000));
              } catch (e) {
                lines.push('（讀紀錄失敗：' + (e instanceof Error ? e.message : String(e)) + '）');
              }
            }
          }
          resultLines.push('check_run：\n' + lines.join('\n'));
          logTask(taskId, 'tool', `查看第 ${run.run_number} 次編譯狀態`);
        }
        return;
      }
      if (name === 'read_run_log') {
        const run = await findRunForTools(ctx, args.run_id);
        if (!run) {
          resultLines.push('read_run_log：找不到編譯紀錄。');
        } else {
          const jobs = await getRunJobs(ctx.token, ctx.owner, ctx.repo, run.id);
          const want = String(args.job ?? '').trim();
          const target =
            (want ? jobs.find((j) => j.name.toLowerCase().includes(want.toLowerCase())) : undefined) ||
            jobs.find((j) => j.conclusion && j.conclusion !== 'success' && j.conclusion !== 'skipped') ||
            jobs[0];
          if (!target) {
            resultLines.push('read_run_log：這次編譯沒有可讀的工作。');
          } else {
            let raw = await getJobLogs(ctx.token, ctx.owner, ctx.repo, target.id);
            raw = raw.replace(/\x1b\[[0-9;]*m/g, '');
            const maxChars = Math.max(1000, Math.min(20000, Number(args.max_chars) || 6000));
            const focus = String(args.focus ?? '').trim();
            let body = '';
            if (focus) {
              body = raw
                .split('\n')
                .filter((l) => l.includes(focus))
                .slice(-150)
                .join('\n');
            }
            if (!body.trim()) body = extractErrorLog(raw);
            resultLines.push(
              `read_run_log：第 ${run.run_number} 次編譯的工作「${target.name}」（${target.conclusion || target.status}）\n` +
                body.slice(-maxChars),
            );
            logTask(taskId, 'tool', `讀第 ${run.run_number} 次編譯的紀錄：${target.name}`);
          }
        }
        return;
      }
      if (name === 'list_artifacts') {
        const run = await findRunForTools(ctx, args.run_id);
        if (!run) {
          resultLines.push('list_artifacts：找不到編譯紀錄。');
        } else {
          const arts = await listRunArtifacts(ctx.token, ctx.owner, ctx.repo, run.id);
          if (arts.length === 0) {
            resultLines.push(`list_artifacts：第 ${run.run_number} 次編譯沒有上傳產物。`);
          } else {
            const lines = arts.map(
              (a) =>
                `- ${a.name}（id ${a.id}，${(a.size_in_bytes / 1048576).toFixed(1)} MB，${a.expired ? '已過期' : '可用'}）`,
            );
            resultLines.push(`list_artifacts：第 ${run.run_number} 次編譯的產物（${arts.length}）\n` + lines.join('\n'));
          }
        }
        return;
      }
      if (name === 'view_artifact') {
        const run = await findRunForTools(ctx, args.run_id);
        if (!run) {
          resultLines.push('view_artifact：找不到編譯紀錄。');
          return;
        }
        const arts = await listRunArtifacts(ctx.token, ctx.owner, ctx.repo, run.id);
        if (arts.length === 0) {
          resultLines.push('view_artifact：這次編譯沒有上傳產物。');
          return;
        }
        const wantId = Number(args.artifact_id);
        const wantName = String(args.artifact_name ?? args.name ?? '').trim().toLowerCase();
        const art = (Number.isFinite(wantId) && wantId > 0 ? arts.find((a) => a.id === wantId) : undefined) ||
          (wantName ? arts.find((a) => a.name.toLowerCase().includes(wantName)) : undefined) ||
          arts[0];
        if (!art) {
          resultLines.push('view_artifact：找不到符合的產物，這次有：' + arts.map((a) => a.name + '（id ' + a.id + '）').join('、'));
          return;
        }
        if (art.expired) {
          resultLines.push('view_artifact：產物「' + art.name + '」已過期，無法下載。');
          return;
        }
        // 大小上限（v0.50.88）：產物 bytes／檔案數／單檔／解壓總量都查，防 zip bomb
        const sizeViolation = artifactSizeViolation(art.size_in_bytes || 0);
        if (sizeViolation) {
          resultLines.push('view_artifact：' + sizeViolation + '。');
          return;
        }
        const zip = await getArtifactZip(ctx.token, ctx.owner, ctx.repo, art.id);
        const zipViolation = artifactSizeViolation(0, zip.length);
        if (zipViolation) {
          resultLines.push('view_artifact：' + zipViolation + '。');
          return;
        }
        const seen = { entries: 0, totalBytes: 0 };
        let entryViolation: string | null = null;
        const files = unzipSync(zip, {
          filter: (file) => {
            if (file.name.endsWith('/')) return false;
            const violation = artifactEntryViolation(
              { name: file.name, originalSize: file.originalSize },
              seen,
            );
            if (violation) {
              if (!entryViolation) entryViolation = violation;
              return false; // 超限的檔不解壓，記憶體有界
            }
            seen.entries += 1;
            seen.totalBytes += file.originalSize;
            return true;
          },
        });
        if (entryViolation) {
          resultLines.push('view_artifact：' + entryViolation + '。');
          return;
        }
        const allNames = Object.keys(files).filter((n) => !n.endsWith('/'));
        const pat = String(args.path ?? '').trim().toLowerCase();
        const wanted = pat ? allNames.filter((n) => n.toLowerCase().includes(pat)) : allNames;
        const out: string[] = [
          `view_artifact：${art.name}（共 ${allNames.length} 個檔` + (pat ? `，符合「${pat}」的 ${wanted.length} 個` : '') + '）',
        ];
        if (wanted.length === 0) {
          out.push('檔案清單：' + allNames.slice(0, 40).join('、'));
        }
        const dec = new TextDecoder();
        let textBudget = 5000;
        let textShown = 0;
        for (const n of wanted.filter((x) => ARTIFACT_TEXT_RE.test(x)).slice(0, 4)) {
          if (textBudget <= 0) break;
          const txt = dec.decode(files[n]).slice(0, Math.min(textBudget, 3000));
          textBudget -= txt.length;
          textShown += 1;
          out.push(`\n--- ${n} ---\n${txt}`);
        }
        const imgs = wanted.filter((x) => ARTIFACT_IMAGE_RE.test(x));
        if (imgs.length > 0) {
          const maxImages = Math.max(1, Math.min(6, Number(args.max_images) || 3));
          // 很多張（例如逐幀畫面）時平均挑，看得到前中後
          const picks: string[] = [];
          if (imgs.length <= maxImages) picks.push(...imgs);
          else {
            for (let i = 0; i < maxImages; i++) {
              picks.push(imgs[Math.round((i * (imgs.length - 1)) / Math.max(1, maxImages - 1))]);
            }
          }
          for (const n of picks) {
            const bytes = files[n];
            if (bytes.length > 3 * 1024 * 1024) {
              out.push(`（跳過 ${n}：${(bytes.length / 1048576).toFixed(1)} MB 太大）`);
              continue;
            }
            const dataUrl = `data:${artifactImageMime(n)};base64,` + bytesToBase64(bytes);
            const artId = 'art_' + (ctx.toolCtx.artifacts.length + 1);
            ctx.toolCtx.artifacts.push({
              id: artId,
              kind: 'image',
              value: dataUrl,
              label: `${art.name}：${n}`.slice(0, 80),
            });
            out.push(
              `[產物 ${artId} · 圖片：${art.name}/${n}（${Math.round(bytes.length / 1024)} KB）｜用 ask_model 帶 from_artifact:"${artId}" 讓看圖模型分析這張圖]`,
            );
          }
        }
        if (textShown === 0 && imgs.length === 0) {
          out.push('檔案清單：' + allNames.slice(0, 40).join('、'));
        }
        resultLines.push(out.join('\n'));
        logTask(taskId, 'tool', `檢視產物 ${art.name} 裡 ${wanted.length} 個檔`);
        return;
      }
      if (name === 'start_workflow') {
        const file = String(args.file ?? args.workflow ?? '').trim();
        if (!file) {
          resultLines.push('start_workflow：缺少 file（例如 .github/workflows/probe.yml 或 probe.yml）。');
        } else {
          const branch = String(args.branch ?? ctx.branch ?? 'main').trim() || 'main';
          const inputs =
            args.inputs && typeof args.inputs === 'object'
              ? Object.fromEntries(Object.entries(args.inputs as Record<string, unknown>).map(([k, v]) => [k, String(v)]))
              : undefined;
          const r = await dispatchWorkflowInputs(ctx.token, ctx.owner, ctx.repo, file, branch, inputs);
          if (r.ok) {
            resultLines.push(
              `start_workflow：已觸發 ${file}（分支 ${branch}）。等幾秒後用 check_run 看最新一次編譯的狀態與結果。`,
            );
            logTask(taskId, 'tool', `觸發 workflow ${file}`);
          } else {
            resultLines.push(
              `start_workflow 失敗：${r.error || '未知錯誤'}（workflow 檔要宣告 workflow_dispatch，token 要有 Actions 與 Workflows 的寫入權限）`,
            );
          }
        }
        return;
      }
    } catch (e) {
      if (isAbort(e) || ctx.signal.aborted) throw abortError();
      resultLines.push(name + ' 失敗：' + (e instanceof Error ? e.message : String(e)));
      logTask(taskId, 'error', name + ' 失敗：' + (e instanceof Error ? e.message : String(e)).slice(0, 150));
      return;
    }
  };
  return {
    github_status: handleGithubTool,
    github_list_repos: handleGithubTool,
    github_create_repo: handleGithubTool,
    github_set_repo: handleGithubTool,
    check_run: handleBuildTool,
    read_run_log: handleBuildTool,
    list_artifacts: handleBuildTool,
    view_artifact: handleBuildTool,
    start_workflow: handleBuildTool,
    list_files: async (name, args) => {
      const resultLines = env.resultLines;
      if (fileGuard(name)) return;
      const prefix = String(args.path ?? '');
      resultLines.push('list_files' + (prefix ? ' ' + prefix : '') + ':\n' + listFilesText(ctx, prefix));
      return;
    },
    read_file: async (name, args) => {
      const resultLines = env.resultLines;
      if (fileGuard(name)) return;
      const path = String(args.path ?? '');
      const text = await readFileText(ctx, path);
      resultLines.push('read_file ' + path + ':\n' + text);
      return;
    },
    search_code: async (_name, args) => {
      const resultLines = env.resultLines;
      const text = await searchCodeTool(ctx, args);
      resultLines.push('search_code：\n' + text);
      logTask(taskId, 'tool', 'search_code：' + String(args.query ?? '').slice(0, 60));
      return;
    },
    write_file: async (name, args) => {
      const resultLines = env.resultLines;
      if (fileGuard(name)) return;
      try {
        const path = normalizePath(String(args.path ?? ''));
        const content = typeof args.content === 'string' ? args.content : String(args.content ?? '');
        ctx.stagedWrites[path] = { content };
        ctx.stagedDeletes.delete(path);
        ctx.treePaths.add(path);
        ctx.filesTouched.add(path);
        ctx.modelDirty = true;
        ctx.selfCheckDone = false;
        persistCheckpoint(ctx);
        resultLines.push(`write_file ${path}：已寫入暫存（${content.length} 字元）`);
        logTask(taskId, 'file', `寫入 ${path}（${content.length} 字元）`);
      } catch (e) {
        resultLines.push('write_file 失敗：' + (e instanceof Error ? e.message : String(e)));
      }
      return;
    },
    append_file: async (name, args) => {
      const resultLines = env.resultLines;
      if (fileGuard(name)) return;
      try {
        const path = normalizePath(String(args.path ?? ''));
        const extra = typeof args.content === 'string' ? args.content : String(args.content ?? '');
        if (!extra) {
          resultLines.push('append_file ' + path + ' 失敗：沒有 content');
          return;
        }
        let current = '';
        if (ctx.stagedWrites[path]) current = ctx.stagedWrites[path].content;
        else if (ctx.treePaths.has(path) || ctx.basePaths.has(path)) {
          try {
            current = await getRepoFile(ctx.token, ctx.owner, ctx.repo, path, ctx.branch);
          } catch (e) {
            // 讀不到既有檔就中止（v0.50.88）：只有 404 才是新檔；
            // 其他錯誤當空檔追加會把原檔覆蓋掉，絕不能這樣做
            const status = e instanceof GhHttpError ? e.status : undefined;
            if (appendReadFailureAction(status) === 'abort') {
              resultLines.push(
                'append_file ' + path + ' 中止：讀取既有檔案失敗（' +
                  (e instanceof Error ? e.message : String(e)) +
                  '），為避免覆蓋原檔沒有追加。請先 read_file 確認檔案狀態後再試。',
              );
              return;
            }
            current = '';
          }
        }
        const next = current + extra;
        ctx.stagedWrites[path] = { content: next };
        ctx.stagedDeletes.delete(path);
        ctx.treePaths.add(path);
        ctx.filesTouched.add(path);
        ctx.modelDirty = true;
        ctx.selfCheckDone = false;
        persistCheckpoint(ctx);
        resultLines.push(`append_file ${path}：已追加 ${extra.length} 字元（目前共 ${next.length} 字元）`);
        logTask(taskId, 'file', `追加 ${path}（+${extra.length} 字元）`);
      } catch (e) {
        resultLines.push('append_file 失敗：' + (e instanceof Error ? e.message : String(e)));
      }
      return;
    },
    edit_file: async (name, args) => {
      const resultLines = env.resultLines;
      if (fileGuard(name)) return;
      try {
        const path = normalizePath(String(args.path ?? ''));
        const edits = Array.isArray(args.edits) ? (args.edits as Array<Record<string, unknown>>) : [];
        if (edits.length === 0) {
          resultLines.push('edit_file 失敗：缺少 edits 陣列');
          return;
        }
        let content = await fileFullContent(ctx, path);
        let applied = 0;
        for (let i = 0; i < edits.length; i++) {
          const ed = edits[i] || {};
          const oldText = typeof ed.old_text === 'string' ? ed.old_text : '';
          const newText = typeof ed.new_text === 'string' ? ed.new_text : '';
          if (!oldText) throw new Error(`第 ${i + 1} 個修改缺少 old_text`);
          const count = content.split(oldText).length - 1;
          if (count === 0) throw new Error(`第 ${i + 1} 個修改找不到 old_text：「${oldText.slice(0, 60)}」`);
          if (count > 1 && !ed.replace_all) {
            throw new Error(
              `第 ${i + 1} 個修改的 old_text 出現 ${count} 次不唯一，請多帶前後文或設 replace_all:true`,
            );
          }
          content = ed.replace_all ? content.split(oldText).join(newText) : content.replace(oldText, () => newText);
          applied += 1;
        }
        ctx.stagedWrites[path] = { content };
        ctx.stagedDeletes.delete(path);
        ctx.treePaths.add(path);
        ctx.filesTouched.add(path);
        ctx.modelDirty = true;
        ctx.selfCheckDone = false;
        persistCheckpoint(ctx);
        resultLines.push(`edit_file ${path}：套用 ${applied} 處修改（目前 ${content.length} 字元）`);
        logTask(taskId, 'file', `局部修改 ${path}（${applied} 處）`);
      } catch (e) {
        resultLines.push('edit_file 失敗：' + (e instanceof Error ? e.message : String(e)));
      }
      return;
    },
    delete_file: async (name, args) => {
      const resultLines = env.resultLines;
      if (fileGuard(name)) return;
      try {
        const path = normalizePath(String(args.path ?? ''));
        const decision = deleteStagedDecision({
          hasStagedWrite: !!ctx.stagedWrites[path],
          inBase: ctx.basePaths.has(path),
          inTree: ctx.treePaths.has(path),
        });
        if (decision === 'missing') {
          resultLines.push('delete_file ' + path + '：檔案不存在');
        } else if (decision === 'remove-staged') {
          delete ctx.stagedWrites[path];
          ctx.treePaths.delete(path);
          ctx.modelDirty = true;
          ctx.selfCheckDone = false;
          persistCheckpoint(ctx);
          resultLines.push('delete_file ' + path + '：已移除暫存的新檔案（還沒推上 GitHub）');
        } else {
          // base 既有檔（就算有暫存編輯）要真的排入刪除，commit 時刪掉 GitHub 上的檔
          delete ctx.stagedWrites[path];
          ctx.treePaths.delete(path);
          ctx.stagedDeletes.add(path);
          ctx.filesTouched.add(path);
          ctx.modelDirty = true;
          ctx.selfCheckDone = false;
          persistCheckpoint(ctx);
          resultLines.push('delete_file ' + path + '：已排入刪除');
        }
        logTask(taskId, 'file', `刪除 ${path}`);
      } catch (e) {
        resultLines.push('delete_file 失敗：' + (e instanceof Error ? e.message : String(e)));
      }
      return;
    },
    self_check: async (_name, args) => {
      const resultLines = env.resultLines;
      const rawItems = Array.isArray(args.items) ? args.items : Array.isArray(args.checks) ? args.checks : [];
      const notes = String(args.notes ?? '').trim();
      const checks: string[] = [];
      let failed = 0;
      rawItems.forEach((it, i) => {
        if (typeof it === 'string') {
          checks.push(i + 1 + '. ' + it);
          return;
        }
        if (it && typeof it === 'object') {
          const r = it as Record<string, unknown>;
          const check = String(r.check ?? r.item ?? r.title ?? r.name ?? '').trim();
          const result = String(r.result ?? r.detail ?? r.ok ?? '').trim();
          const bad =
            r.ok === false ||
            r.pass === false ||
            /失敗|未通過|不通過|沒有通過|錯誤|FAIL/i.test(result);
          if (bad) failed += 1;
          checks.push(i + 1 + '. ' + check + (result ? ' → ' + result : '') + (bad ? '（未通過）' : ''));
        }
      });
      const rawReqs = Array.isArray(args.requirements) ? args.requirements : [];
      const reqChecks: CeoRequirementCheck[] = [];
      let reqFailed = 0;
      rawReqs.forEach((it) => {
        if (typeof it === 'string') {
          const reqText = it.trim();
          if (reqText) {
            reqChecks.push({ requirement: reqText, changes: '', verification: '', passed: false });
            reqFailed += 1;
          }
          return;
        }
        if (it && typeof it === 'object') {
          const r = it as Record<string, unknown>;
          const reqText = String(r.requirement ?? r.need ?? r.item ?? r.feature ?? r.title ?? '').trim();
          if (!reqText) return;
          const changes = String(r.changes ?? r.change ?? r.changed ?? r.implementation ?? '').trim();
          const verification = String(r.verification ?? r.verify ?? r.evidence ?? r.check ?? '').trim();
          const pv = r.passed ?? r.pass ?? r.ok;
          const passed = pv === true || /^(true|通過|已完成|完成|pass|passed|ok|是)$/i.test(String(pv ?? '').trim());
          if (!passed) reqFailed += 1;
          reqChecks.push({ requirement: reqText, changes, verification, passed });
        }
      });
      if (ctx.kind === 'app' && reqChecks.length === 0) {
        failed += 1;
        checks.push(
          '需求對照：self_check 缺少 requirements。請逐條列出使用者的每一個需求，每項包含 requirement、changes、verification、passed（全部 true 才能 commit）。',
        );
      }
      failed += reqFailed;
      if (failed > 0) {
        ctx.selfCheckDone = false;
        ctx.verification = undefined;
        ctx.task = { ...ctx.task, verification: undefined };
        patchCeoTask(taskId, { verification: undefined });
        logTask(taskId, 'check', `自我檢查有 ${failed} 項未通過：` + checks.join('；').slice(0, 200));
        const reqLines = reqChecks.map(
          (r, i) =>
            `${i + 1}. ${r.passed ? '通過' : '未通過'}：${r.requirement}` +
            (r.changes ? `｜修改：${r.changes}` : '') +
            (r.verification ? `｜驗證：${r.verification}` : ''),
        );
        resultLines.push(
          'self_check：有 ' +
            failed +
            ' 項未通過，還不能 commit。請先把這些問題修好（edit_file／write_file），修正後再重新呼叫 self_check。\n' +
            checks.join('\n').slice(0, 1800) +
            (reqLines.length ? '\n需求對照：\n' + reqLines.join('\n').slice(0, 1800) : ''),
        );
      } else {
        ctx.selfCheckDone = true;
        const verification: CeoVerification = {
          at: Date.now(),
          requirements: reqChecks,
          notes: notes || undefined,
          files: Array.from(ctx.filesTouched),
          buildAttempts: ctx.task.attempts || 0,
        };
        ctx.verification = verification;
        ctx.task = { ...ctx.task, verification };
        patchCeoTask(taskId, { verification });
        persistCheckpoint(ctx);
        logTask(
          taskId,
          'check',
          `自我檢查完成（${checks.length} 項${reqChecks.length ? `、需求對照 ${reqChecks.length} 項全數通過` : ''}）` +
            (notes ? '：' + notes.slice(0, 100) : ''),
        );
        resultLines.push(
          'self_check：已記下這次檢查（' +
            checks.length +
            ' 項）' +
            (reqChecks.length ? '，需求對照 ' + reqChecks.length + ' 項全部通過' : '') +
            (checks.length ? '\n' + checks.join('\n').slice(0, 1600) : '') +
            (notes ? '\n發現與修正：' + notes.slice(0, 800) : '') +
            '\n現在可以呼叫 commit 了。',
        );
      }
      return;
    },
    commit: async (name, args) => {
      const resultLines = env.resultLines;
      if (fileGuard(name)) return;
      const message = String(args.message ?? '').trim() || '依需求更新程式';
      const r = await commitStaged(ctx, message);
      resultLines.push('commit：' + r.text);
      if (r.ok && r.sha) env.committedSha = r.sha;
      return;
    },
    plan_step: async (_name, args) => {
      const resultLines = env.resultLines;
      const id = String(args.id ?? args.step ?? args.title ?? '').trim();
      const rawStatus = String(args.status ?? '').trim();
      const status = rawStatus === 'done' || rawStatus === 'pending' || rawStatus === 'doing' ? rawStatus : 'doing';
      if (!id) {
        resultLines.push('plan_step：缺少 id（步驟編號或標題）');
      } else {
        const ok = setCeoPlanStep(taskId, id, status, args.note ? String(args.note) : undefined);
        const latest = getCeoTask(taskId);
        if (latest?.plan) ctx.task = { ...ctx.task, plan: latest.plan };
        resultLines.push(ok ? `plan_step：步驟「${id}」→ ${status}` : `plan_step：找不到步驟「${id}」`);
        if (ok) logTask(taskId, 'plan', `步驟「${id}」→ ${status}${args.note ? '：' + String(args.note).slice(0, 100) : ''}`);
      }
      return;
    },
    propose_plan: async (_name, _args) => {
      const resultLines = env.resultLines;
      resultLines.push('propose_plan：計畫已經核准了，不用再提計畫，請直接執行。');
      return;
    },
    finish: async (_name, args) => {
      const resultLines = env.resultLines;
      if (appBuildUnresolved(ctx)) {
        resultLines.push(
          'finish 被擋下：目前編譯還沒成功（或改過的檔案還沒推上去編譯），不能現在結束。' +
            '請直接用 edit_file／write_file 修好編譯錯誤，commit 推上去等 GitHub Actions 編譯成功，再呼叫 finish。',
        );
        logTask(taskId, 'retry', 'finish 被擋下：編譯尚未成功');
        return;
      }
      if (
        ctx.kind === 'app' &&
        (ctx.modelDirty || Object.keys(ctx.stagedWrites).length > 0 || ctx.stagedDeletes.size > 0)
      ) {
        resultLines.push(
          'finish 被擋下：還有改過但沒 commit 的檔案（或暫存修改還沒推上 GitHub）。' +
            '請先呼叫 self_check 確認全部通過，再呼叫 commit 推上去，等編譯成功後才能 finish。',
        );
        logTask(taskId, 'retry', 'finish 被擋下：還有未提交的修改');
        return;
      }
      env.finishSummary = String(args.summary ?? '').trim() || '完成了。';
      return;
    },
    ask_user: async (_name, args) => {
      const resultLines = env.resultLines;
      const q = String(args.question ?? '').trim();
      if (!q) {
        resultLines.push(toolFailureLine('ask_user', '缺少 question'));
        return;
      }
      // v0.50.60：ask_user 每任務最多 2 次，超過改請模型合理假設並在總結註明
      const asked = getCeoTask(taskId)?.askCount ?? ctx.task.askCount ?? 0;
      if (!canAskUser(asked)) {
        resultLines.push(askUserRejectedLine(asked));
        logTask(taskId, 'retry', `ask_user 已達上限（${asked} 次），擋下並請模型合理假設繼續`);
        return;
      }
      ctx.task = { ...ctx.task, askCount: asked + 1 };
      patchCeoTask(taskId, { askCount: asked + 1 });
      addCeoMessage({ role: 'assistant', text: q, kind: 'text', taskId });
      env.askedQuestion = q;
      return;
    },
  };
}

interface PlanningToolEnv {
  ctx: RunCtx;
  taskId: string;
  resultLines: string[];
  isRevision: boolean;
  proposed: CeoPlan | null;
  askedQuestion: string;
}

type PlanningToolHandler = (
  name: string,
  args: Record<string, unknown>,
) => Promise<'break' | void>;

/** 規劃迴圈的 agent 工具 handler map（其餘工具照舊走 remember／唯讀批次／擋下訊息） */
function createPlanningToolHandlers(env: PlanningToolEnv): Record<string, PlanningToolHandler> {
  const ctx = env.ctx;
  const taskId = env.taskId;
  const isRevision = env.isRevision;
  return {
    list_files: async (_name, args) => {
      const resultLines = env.resultLines;
      const prefix = String(args.path ?? '');
      resultLines.push('list_files' + (prefix ? ' ' + prefix : '') + ':\n' + listFilesText(ctx, prefix));
      return;
    },
    read_file: async (_name, args) => {
      const resultLines = env.resultLines;
      const path = String(args.path ?? '');
      const text = await readFileText(ctx, path);
      resultLines.push('read_file ' + path + ':\n' + text);
      return;
    },
    search_code: async (_name, args) => {
      const resultLines = env.resultLines;
      resultLines.push('search_code：\n' + (await searchCodeTool(ctx, args)));
      return;
    },
    propose_plan: async (_name, args) => {
      const resultLines = env.resultLines;
      const plan = normalizePlan(args, ctx.task.requirement);
      if (ctx.task.newApp) {
        let slug = plan.newRepo || '';
        if (!slug) slug = 'new-app-' + taskId.slice(-4).toLowerCase().replace(/[^a-z0-9]/g, '0');
        let exists = false;
        try {
          exists = await repoExists(ctx.token, ctx.owner, slug);
        } catch {
          exists = false;
        }
        if (exists) {
          resultLines.push(
            `propose_plan 被擋下：GitHub 上已經有 repo「${ctx.owner}/${slug}」。這是新 App，請換一個還沒用過的新名稱` +
              '（propose_plan 的 newRepo 換成別的小寫英文名稱，例如加 -app），再呼叫 propose_plan；若使用者有指定名稱就用他的。',
          );
          return;
        }
        plan.newRepo = slug;
        ctx.repo = slug;
      }
      const taskNow = getCeoTask(taskId) || ctx.task;
      const fullPlan: CeoPlan = { ...plan, createdAt: taskNow.plan?.createdAt || plan.createdAt, updatedAt: Date.now() };
      // v0.50.81 驗證分離：計畫是重要產出，提出前先由不同供應商模型照
      // checklist 對照原始需求驗證；有實質問題退回修正（與 finish 自檢共用
      // 退回計數上限 2），驗證不可用 fail-open 照常提出並在訊息附徽章。
      let planVerification: VerificationBadge | undefined;
      let planBadgeText = '';
      if (ctx.settings.ceoVerifierEnabled !== false) {
        const planText = planToText(fullPlan);
        const check = await runCrossModelVerification(ctx, planText, { isPlan: true, important: 'plan' });
        if (check.decision === 'bounce') {
          resultLines.push(check.bounceLine || '跨模型驗證未通過，請修正計畫後重新提出。');
          return;
        }
        planVerification = check.verification;
        planBadgeText = check.summary.slice(planText.length);
      }
      const assistantNewRepo = ctx.kind === 'assistant' && !!plan.newRepo;
      const repoFull = ctx.task.newApp && plan.newRepo ? `${ctx.owner}/${plan.newRepo}` : ctx.task.repo;
      ctx.task = {
        ...ctx.task,
        plan: fullPlan,
        planStatus: 'waiting',
        repo: repoFull,
        ...(ctx.task.newApp || assistantNewRepo ? { newRepoName: plan.newRepo, newApp: true } : {}),
      };
      patchCeoTask(taskId, {
        plan: fullPlan,
        planStatus: 'waiting',
        status: 'waiting',
        phase: '計畫等你確認',
        summary: fullPlan.goal,
        error: undefined,
        repo: repoFull,
        ...(ctx.task.newApp || assistantNewRepo ? { newRepoName: plan.newRepo, newApp: true } : {}),
      });
      logTask(taskId, 'plan', (isRevision ? '已更新計畫：' : '已提出計畫：') + fullPlan.goal);
      addCeoMessage({
        role: 'assistant',
        text: planMessageText(fullPlan) + planBadgeText,
        kind: 'text',
        taskId,
        verification: planVerification,
      });
      env.proposed = fullPlan;
      return 'break';
    },
    ask_user: async (_name, args) => {
      const resultLines = env.resultLines;
      const q = String(args.question ?? '').trim();
      if (!q) {
        resultLines.push(toolFailureLine('ask_user', '缺少 question'));
        return;
      }
      // v0.50.60：ask_user 每任務最多 2 次，超過改請模型合理假設並在總結註明
      const asked = getCeoTask(taskId)?.askCount ?? ctx.task.askCount ?? 0;
      if (!canAskUser(asked)) {
        resultLines.push(askUserRejectedLine(asked));
        logTask(taskId, 'retry', `ask_user 已達上限（${asked} 次），擋下並請模型合理假設繼續`);
        return;
      }
      ctx.task = { ...ctx.task, askCount: asked + 1 };
      patchCeoTask(taskId, { askCount: asked + 1 });
      addCeoMessage({ role: 'assistant', text: q, kind: 'text', taskId });
      env.askedQuestion = q;
      return;
    },
  };
}

async function executePlanning(
  ctx: RunCtx,
  startPrompt: string,
  isRevision: boolean,
  resumeCp?: CeoCheckpoint | null,
): Promise<void> {
  const taskId = ctx.task.id;
  if (startPrompt) ctx.messages.push({ role: 'user', content: startPrompt });
  let iterations = resumeCp?.state?.iterations || 0;

  for (;;) {
    checkAbort(ctx.signal);
    iterations += 1;
    if (iterations > 60) {
      throw new Error('規劃步驟太多了，先停下來。請把需求再講具體一點。');
    }
    stageOf(ctx, isRevision ? '修改計畫中…' : '規劃中…');
    const trimmed = await prepareModelMessages(ctx);
    setCeoStreaming('');
    const stream = createStreamUpdater();
    let res: Awaited<ReturnType<typeof callModel>>;
    try {
      res = await callModel(trimmed, ctx.systemPrompt, {
        keys: ctx.keys,
        settings: ctx.settings,
        choice: ctx.choice,
        signal: ctx.signal,
        maxTokens: 8192,
        images: ctx.images.length ? ctx.images : undefined,
        modelOffset: ctx.modelOffset,
        coding: ctx.kind === 'app',
        purpose: ctx.kind === 'app' ? 'planning' : 'general',
        taskId,
        onDelta: stream.push,
        onAttemptFailure: (line) => logTask(taskId, 'model', '自動換模：' + line),
        onInfo: (line) => logTask(taskId, 'model', line),
      });
    } finally {
      // 取消待畫的 trailing 更新，避免 clearCeoStreaming 後舊文字被畫回來
      stream.cancel();
    }
    clearCeoStreaming();
    addCeoUsage(taskId, res.tokens, res.text.length);
    logTask(taskId, 'model', `規劃模型回應（${res.label}，約 ${res.tokens} tokens）`);
    await recordModelResult(ctx, taskId, res);
    checkAbort(ctx.signal);

    const parsed = parseCeoResponse(res.text);
    if (parsed.invalid) {
      ctx.messages.push({ role: 'assistant', content: res.text.slice(0, 20000) });
      ctx.messages.push({
        role: 'user',
        content:
          '你的 <ceo> 區塊 JSON 解析失敗：' +
          parsed.invalid +
          '。請重新輸出合法的 JSON（字串裡的換行一定要寫成 \\n，不要有結尾逗號），不要加 code fence。',
      });
      continue;
    }

    if (parsed.actions.length === 0) {
      const prose = parsed.prose || res.text;
      addCeoMessage({ role: 'assistant', text: prose, kind: 'text', taskId });
      patchCeoTask(taskId, { status: 'stopped', phase: '等你回覆', summary: prose.slice(0, 500) });
      logTask(taskId, 'plan', '規劃時先回覆使用者（等你補充）');
      return;
    }

    const resultLines: string[] = [];
    let proposed: CeoPlan | null = null;
    let askedQuestion = '';
    const planningEnv: PlanningToolEnv = {
      ctx,
      taskId,
      resultLines,
      isRevision,
      proposed,
      askedQuestion,
    };
    const planningHandlers = createPlanningToolHandlers(planningEnv);

    for (let ai = 0; ai < parsed.actions.length; ai++) {
      const action = parsed.actions[ai];
      checkAbort(ctx.signal);
      const name = action.tool;
      const args = action.args || {};
      stageOf(ctx, toolActionLabel(name, args));
      if (PLAN_BLOCKED_WRITE.has(name)) {
        resultLines.push(`${name}：規劃階段還不能寫檔或 commit，請先用 propose_plan 提出計畫等使用者核准。`);
        continue;
      }
      if (!getToolDef(name)) {
        resultLines.push(unknownToolLine(ctx, name));
        continue;
      }
      // v0.50.61：規劃階段能用的工具若未載入意圖組，先擴組請模型重試，不硬失敗
      if (PLAN_ALLOWED_TOOLS.has(name) || planningHandlers[name] || name === 'remember') {
        const expandLine = expandToolGroupIfNeeded(ctx, name);
        if (expandLine) {
          resultLines.push(expandLine);
          continue;
        }
      }
      const planningHandler = planningHandlers[name];
      if (planningHandler) {
        const flow = await planningHandler(name, args);
        if (flow === 'break') break;
        continue;
      }
      if (name === 'remember') {
        const note = String(args.note ?? args.text ?? '').trim();
        if (note && ctx.toolCtx.remember) {
          await ctx.toolCtx.remember(note, args.kind === 'convention' ? 'convention' : 'note');
          resultLines.push('remember：已記進專案記憶。');
          logTask(taskId, 'memory', '記下：' + note.slice(0, 80));
        } else {
          resultLines.push('remember：缺少 note。');
        }
        continue;
      }
      if (PLAN_ALLOWED_TOOLS.has(name)) {
        // 連續的唯讀工具並行查，結果照原順序放回
        const batch: Array<{ tool: string; args: Record<string, unknown> }> = [{ tool: name, args }];
        if (PARALLEL_READONLY_TOOLS.has(name)) {
          let j = ai + 1;
          while (
            j < parsed.actions.length &&
            PARALLEL_READONLY_TOOLS.has(parsed.actions[j].tool) &&
            isToolLoaded(parsed.actions[j].tool, ctx.toolGroups)
          ) {
            batch.push({ tool: parsed.actions[j].tool, args: parsed.actions[j].args || {} });
            j++;
          }
          ai = j - 1;
        }
        try {
          stageOf(ctx, '查資料：' + batch.map((b) => b.tool).join('、'));
          const results = await Promise.all(
            batch.map(async (b) => {
              try {
                const tr = await runCeoTool(b.tool, b.args, ctx.toolCtx);
                return b.tool + '：\n' + maybeToolFailureText(b.tool, tr.text).slice(0, 12000);
              } catch (e) {
                if (isAbort(e) || ctx.signal.aborted) throw abortError();
                return b.tool + ' 失敗：' + (e instanceof Error ? e.message : String(e));
              }
            }),
          );
          checkAbort(ctx.signal);
          resultLines.push(...results);
        } catch (e) {
          if (isAbort(e) || ctx.signal.aborted) throw abortError();
          resultLines.push(...batch.map((b) => b.tool + ' 失敗：' + (e instanceof Error ? e.message : String(e))));
        }
        continue;
      }
      resultLines.push(`${name}：規劃階段不能用這個工具，請先提出計畫，核准後再執行。`);
    }

    proposed = planningEnv.proposed;
    askedQuestion = planningEnv.askedQuestion;
    const repeatWarn = noteActionRepeat(ctx, parsed.actions);
    ctx.messages.push({ role: 'assistant', content: res.text.slice(0, 20000) });
    if (proposed) return;
    if (askedQuestion) {
      await savePauseCheckpoint(ctx, { iterations });
      patchCeoTask(taskId, {
        status: 'awaiting',
        phase: '等你回答',
        summary: askedQuestion.slice(0, 500),
        pendingQuestion: { question: askedQuestion, askedAt: Date.now() },
      });
      logTask(taskId, 'plan', '規劃前提問，等你回答後會接續規劃');
      void notifyDone('CEO 有問題要問你', askedQuestion.slice(0, 160)).catch(() => undefined);
      return;
    }
    if (repeatWarn) {
      resultLines.push(repeatWarn);
      if (!lockedChoiceKeyId(ctx.choice)) await advanceAutoModel(ctx, '重複動作偵測觸發，');
    }
    resultLines.push('請繼續規劃：需要再看資料就用唯讀工具；準備好就呼叫 propose_plan 提出完整計畫。');
    if (parsed.prose && parsed.prose.trim()) {
      addCeoMessage({ role: 'assistant', text: parsed.prose.trim().slice(0, 500), kind: 'note', taskId });
    }
    noteRoundActions(ctx, parsed.actions, resultLines);
    ctx.messages.push({
      role: 'user',
      content: '【工具結果】\n' + withToolFailureFeedback(resultLines).join('\n\n') + taskStateSuffix(ctx),
    });
  }
}

// ---------------------------------------------------------------------------
// 執行迴圈（app 與 assistant 共用）
// ---------------------------------------------------------------------------

/** App 任務目前是否還有「沒修好的編譯」：失敗、被額度擋住，或改過檔還沒編出成功結果 */
function appBuildUnresolved(ctx: RunCtx): boolean {
  if (ctx.kind !== 'app') return false;
  // App 任務只有在編譯成功後才算解決；剛接手、還沒編過（none）也算未解決，避免模型只回文字就被標完成
  return ctx.buildState !== 'ok';
}

async function executeTask(
  ctx: RunCtx,
  startPrompt: string,
  imagesFirst: boolean,
  resumeCp?: CeoCheckpoint | null,
): Promise<void> {
  const taskId = ctx.task.id;
  if (startPrompt) ctx.messages.push({ role: 'user', content: startPrompt });
  void imagesFirst;

  let savedSummary = resumeCp?.state?.savedSummary || '';
  let consecutiveNoOp = resumeCp?.state?.consecutiveNoOp || 0;
  let iterations = resumeCp?.state?.iterations || 0;

  try {
  for (;;) {
    checkAbort(ctx.signal);
    iterations += 1;
    if (iterations > 200 || ctx.totalActions > 300) {
      throw new Error('這輪執行的動作次數太多了（' + ctx.totalActions + ' 個動作），先停下來。請再送一次「繼續」或把需求拆小一點。');
    }
    if (ctx.callsThisRun >= MAX_CALLS_PER_RUN || ctx.tokensThisRun >= MAX_TOKENS_PER_RUN) {
      const limitMsg =
        `這個任務這次已經自動呼叫模型 ${ctx.callsThisRun} 次（約 ${(ctx.tokensThisRun / 1_000_000).toFixed(1)}M tokens）還沒完成，先停下來免得一直消耗額度。` +
        '可以按「重試」或「換模型重試」接著做，或把需求拆成小一點再送。';
      patchCeoTask(taskId, {
        status: 'failed',
        phase: '用量到上限，先停下來',
        summary: limitMsg.slice(0, 500),
        error: limitMsg,
        elapsedMs: Date.now() - ctx.task.createdAt,
      });
      addCeoMessage({ role: 'assistant', text: '⏸ ' + limitMsg, kind: 'error', taskId });
      logTask(taskId, 'error', `模型呼叫已達上限（${ctx.callsThisRun} 次／約 ${Math.round(ctx.tokensThisRun / 1000)}k tokens），先停下來`);
      await recordTaskHistory(
        ctx.kind === 'app' && ctx.task.repo ? ctx.task.repo : '_assistant',
        ctx.task.title,
        '用量到上限停止',
        '失敗',
      );
      void notifyDone('CEO 任務暫停', '模型呼叫次數到上限，先停下來了。').catch(() => undefined);
      return;
    }
    stageOf(ctx, '思考中…');
    const trimmed = await prepareModelMessages(ctx);
    setCeoStreaming('');
    const thinkOnce = ctx.forceThinkOnce;
    ctx.forceThinkOnce = false;
    const stream = createStreamUpdater();
    let res: Awaited<ReturnType<typeof callModel>>;
    try {
      res = await callModel(trimmed, ctx.systemPrompt, {
        keys: ctx.keys,
        settings: ctx.settings,
        choice: ctx.choice,
        signal: ctx.signal,
        maxTokens: 8192,
        images: ctx.images.length ? ctx.images : undefined,
        modelOffset: ctx.modelOffset,
        coding: ctx.kind === 'app',
        purpose: ctx.kind === 'app' ? 'coding' : 'general',
        taskId,
        reasoningEffort: thinkOnce ? 'high' : undefined,
        onDelta: stream.push,
        onAttemptFailure: (line) => logTask(taskId, 'model', '自動換模：' + line),
        onInfo: (line) => logTask(taskId, 'model', line),
      });
    } finally {
      // 取消待畫的 trailing 更新，避免 clearCeoStreaming 後舊文字被畫回來
      stream.cancel();
    }
    clearCeoStreaming();
    ctx.callsThisRun += 1;
    ctx.tokensThisRun += res.tokens;
    addCeoUsage(taskId, res.tokens, res.text.length);
    await recordModelResult(ctx, taskId, res);
    checkAbort(ctx.signal);

    const parsed = parseCeoResponse(res.text);
    if (parsed.invalid) {
      ctx.messages.push({ role: 'assistant', content: res.text.slice(0, 20000) });
      ctx.messages.push({
        role: 'user',
        content:
          '你的 <ceo> 區塊 JSON 解析失敗：' +
          parsed.invalid +
          '。請重新輸出合法的 JSON（字串裡的換行一定要寫成 \\n，不要有結尾逗號），不要加 code fence。',
      });
      continue;
    }

    if (parsed.actions.length === 0) {
      let prose = parsed.prose || res.text;
      // App 任務：編譯還沒成功時，模型只回文字不算完成。先自動催修並換下一顆模型，兩次都不動才標失敗。
      if (appBuildUnresolved(ctx)) {
        const errLine = (getCeoTask(taskId)?.error || ctx.task.error || '').trim();
        ctx.messages.push({ role: 'assistant', content: res.text.slice(0, 20000) });
        if (ctx.nudgeCount >= 2) {
          const failNote = '模型連續兩次只回覆文字、沒有繼續修改程式，已停止自動修錯。可按「重試」或「換模型重試」。';
          patchCeoTask(taskId, {
            status: 'failed',
            phase: '編譯未成功',
            summary: prose.slice(0, 300),
            error: (errLine ? errLine + '\n' : '') + failNote,
            elapsedMs: Date.now() - ctx.task.createdAt,
          });
          addCeoMessage({
            role: 'assistant',
            text:
              `❌ 「${ctx.task.title}」的編譯還沒成功，接手修錯的模型（${ctx.task.model || '目前模型'}）只回覆文字、沒有實際改檔，已經停下來。\n` +
              '請按任務卡上的「重試」或「換模型重試」，換一顆模型從目前進度接著修。',
            kind: 'error',
            taskId,
          });
          logTask(taskId, 'error', '編譯未成功，模型只回文字沒有修檔，停止');
          await recordTaskHistory(
            ctx.task.repo || '_assistant',
            ctx.task.title,
            '編譯未成功（模型只回文字沒有修檔）',
            '失敗',
            ctx.task.commitSha ? 'commit ' + ctx.task.commitSha.slice(0, 7) : undefined,
          );
          void notifyDone('CEO 任務停止', '編譯還沒成功，需要你看一下。').catch(() => undefined);
          return;
        }
        ctx.nudgeCount += 1;
        const nudgeLocked = !!lockedChoiceKeyId(ctx.choice);
        if (!nudgeLocked) {
          await advanceAutoModel(ctx, '編譯還沒成功，模型只回文字沒有改檔，');
        }
        logTask(
          taskId,
          'retry',
          `編譯還沒成功，模型只回文字沒有改檔：第 ${ctx.nudgeCount} 次催促` +
            (nudgeLocked ? '（你指定模型，維持同一顆）' : '並改用下一顆模型'),
        );
        ctx.messages.push({
          role: 'user',
          content:
            `【編譯還沒成功】上一次編譯失敗${errLine ? `，錯誤摘要：${errLine}` : '（請看前面的編譯錯誤訊息）'}。\n` +
            '你剛才只回覆了文字，沒有用 edit_file／write_file 修改任何檔案，所以編譯錯誤還在。\n' +
            '請直接讀失敗的檔案、修正後呼叫 self_check 再 commit 推上去；不要只解釋錯誤，也不要呼叫 finish。',
        });
        consecutiveNoOp = 0;
        continue;
      }
      // v0.50.61/62/81：直接回文字收尾做 finish 檢查（重要產出跨模型驗證／
      // normal 輕量自檢／simple 跳過，gate 決定；驗證徽章附在訊息尾端）
      let proseVerification: VerificationBadge | undefined;
      {
        const check = await runFinishSelfCheck(ctx, prose);
        if (check.decision === 'bounce') {
          ctx.messages.push({ role: 'assistant', content: res.text.slice(0, 20000) });
          ctx.messages.push({
            role: 'user',
            content: check.bounceLine + taskStateSuffix(ctx),
          });
          consecutiveNoOp = 0;
          continue;
        }
        prose = check.summary;
        proseVerification = check.verification;
      }
      const proseFinal = await finalizeAssistantOutput(ctx, prose);
      prose = proseFinal.text;
      addCeoMessage({ role: 'assistant', text: prose, kind: 'text', taskId, verification: proseVerification, report: proseFinal.report });
      patchCeoTask(taskId, {
        status: 'success',
        phase: '已回覆',
        summary: prose.slice(0, 500),
        elapsedMs: Date.now() - ctx.task.createdAt,
      });
      logTask(taskId, 'success', '完成並回覆使用者');
      if (ctx.kind === 'app') {
        try {
          await rememberRepoSummary(ctx.task.repo, prose.slice(0, 400));
        } catch {
          /* ignore */
        }
      }
      await recordTaskHistory(ctx.kind === 'app' && ctx.task.repo ? ctx.task.repo : '_assistant', ctx.task.title, prose, '成功');
      dropFinishedAssistantCard(taskId);
      return;
    }

    const resultLines: string[] = [];
    let committedSha: string | null = null;
    let finishSummary: string | null = null;
    let askedQuestion = '';
    // browse_web 交接（captcha／登入牆／密碼或付款送出）：與 ask_user 一樣暫停等使用者
    let handoffQuestion = '';
    const agentEnv: AgentToolEnv = { ctx, taskId, resultLines, committedSha, finishSummary, askedQuestion };
    const agentHandlers = createAgentToolHandlers(agentEnv);

    for (let ai = 0; ai < parsed.actions.length; ai++) {
      const action = parsed.actions[ai];
      checkAbort(ctx.signal);
      const name = action.tool;
      const args = action.args || {};
      stageOf(ctx, toolActionLabel(name, args));
      if (!getToolDef(name)) {
        resultLines.push(unknownToolLine(ctx, name));
        continue;
      }
      // v0.50.61：未載入意圖組的工具先擴組載入說明，請模型下一輪重試，不硬失敗
      const expandLine = expandToolGroupIfNeeded(ctx, name);
      if (expandLine) {
        resultLines.push(expandLine);
        continue;
      }
      const agentHandler = agentHandlers[name];
      if (agentHandler) {
        await agentHandler(name, args);
        continue;
      }
      // 其他 App 內建能力（連續的唯讀工具並行跑，結果照原順序放回）
      if (PARALLEL_READONLY_TOOLS.has(name)) {
        const batch: Array<{ tool: string; args: Record<string, unknown> }> = [{ tool: name, args }];
        let j = ai + 1;
        while (
          j < parsed.actions.length &&
          PARALLEL_READONLY_TOOLS.has(parsed.actions[j].tool) &&
          isToolLoaded(parsed.actions[j].tool, ctx.toolGroups)
        ) {
          batch.push({ tool: parsed.actions[j].tool, args: parsed.actions[j].args || {} });
          j++;
        }
        ai = j - 1;
        stageOf(ctx, '使用工具：' + batch.map((b) => b.tool).join('、'));
        for (const b of batch) logTask(taskId, 'tool', '使用工具 ' + b.tool);
        const results = await Promise.all(
          batch.map(async (b) => {
            try {
              const tr = await runCeoTool(b.tool, b.args, ctx.toolCtx);
              return { ok: true as const, tool: b.tool, tr };
            } catch (e) {
              if (isAbort(e) || ctx.signal.aborted) throw abortError();
              return { ok: false as const, tool: b.tool, err: e instanceof Error ? e.message : String(e) };
            }
          }),
        );
        checkAbort(ctx.signal);
        for (const r of results) {
          if (!r.ok) {
            resultLines.push(r.tool + ' 失敗：' + r.err);
            logTask(taskId, 'error', r.tool + ' 失敗：' + r.err.slice(0, 150));
            continue;
          }
          postToolAttachments(r.tr, r.tr.text.split('\n')[0].slice(0, 120) || r.tool, taskId);
          resultLines.push(r.tool + '：\n' + maybeToolFailureText(r.tool, r.tr.text).slice(0, 20000));
          logTask(taskId, 'tool', r.tool + ' 完成：' + r.tr.text.replace(/\s+/g, ' ').slice(0, 120));
        }
        continue;
      }
      try {
        stageOf(ctx, '使用工具：' + name);
        logTask(taskId, 'tool', '使用工具 ' + name);
        const tr = await runCeoTool(name, args, ctx.toolCtx);
        postToolAttachments(tr, tr.text.split('\n')[0].slice(0, 120) || name, taskId);
        resultLines.push(name + '：\n' + maybeToolFailureText(name, tr.text).slice(0, 20000));
        logTask(taskId, 'tool', name + ' 完成：' + tr.text.replace(/\s+/g, ' ').slice(0, 120));
        if (tr.handoff) {
          handoffQuestion = tr.handoff.question;
          addCeoMessage({ role: 'assistant', text: tr.handoff.question, kind: 'text', taskId });
          logTask(taskId, 'plan', '瀏覽器交給使用者處理：' + tr.handoff.reason);
          break;
        }
      } catch (e) {
        if (isAbort(e) || ctx.signal.aborted) throw abortError();
        resultLines.push(name + ' 失敗：' + (e instanceof Error ? e.message : String(e)));
        logTask(taskId, 'error', name + ' 失敗：' + (e instanceof Error ? e.message : String(e)).slice(0, 150));
      }
    }

    committedSha = agentEnv.committedSha;
    finishSummary = agentEnv.finishSummary;
    askedQuestion = agentEnv.askedQuestion;
    noteRoundActions(ctx, parsed.actions, resultLines);
    const repeatWarn = noteActionRepeat(ctx, parsed.actions);
    ctx.messages.push({ role: 'assistant', content: res.text.slice(0, 20000) });

    if (askedQuestion || handoffQuestion) {
      const question = handoffQuestion || askedQuestion;
      if (handoffQuestion) {
        // 交接暫停前把工具結果寫進對話，checkpoint 才留得住頁面狀態，
        // 使用者回覆續跑時模型知道剛才看到什麼、不用重開頁面
        ctx.messages.push({
          role: 'user',
          content:
            '【工具結果】\n' + withToolFailureFeedback(resultLines).join('\n\n') +
            '\n\n【瀏覽器交接】已把瀏覽器畫面交給使用者處理，任務暫停。' +
            '使用者回覆後，先用 browse_web 的 read 確認目前頁面狀態再繼續，不要重做已完成的步驟。' +
            taskStateSuffix(ctx),
        });
      }
      await savePauseCheckpoint(ctx, { savedSummary, iterations, consecutiveNoOp });
      patchCeoTask(taskId, {
        status: 'awaiting',
        phase: handoffQuestion ? '等你在瀏覽器處理' : '等你回答',
        summary: question.slice(0, 500),
        pendingQuestion: { question, askedAt: Date.now() },
      });
      logTask(taskId, 'plan', handoffQuestion ? '瀏覽器交接，等你處理後回覆會接著做' : '執行中提問，等你回答後會接著做');
      void notifyDone(handoffQuestion ? 'CEO 瀏覽器需要你處理' : 'CEO 有問題要問你', question.slice(0, 160)).catch(() => undefined);
      return;
    }

    if (finishSummary !== null && !committedSha) {
      // v0.50.61/62/81：finish 前檢查（重要產出跨模型驗證／normal 輕量自檢／
      // simple 跳過，gate 決定；共用退回計數，驗證徽章附在訊息尾端）
      let finishVerification: VerificationBadge | undefined;
      {
        const check = await runFinishSelfCheck(ctx, finishSummary);
        if (check.decision === 'bounce') {
          if (repeatWarn) resultLines.push(repeatWarn);
          ctx.messages.push({
            role: 'user',
            content:
              '【工具結果】\n' +
              withToolFailureFeedback(resultLines).join('\n\n') +
              '\n\n' +
              check.bounceLine +
              taskStateSuffix(ctx),
          });
          consecutiveNoOp = 0;
          continue;
        }
        finishSummary = check.summary;
        finishVerification = check.verification;
      }
      const finishFinal = await finalizeAssistantOutput(ctx, finishSummary);
      finishSummary = finishFinal.text;
      const taskNow = getCeoTask(taskId) || ctx.task;
      const shown =
        ctx.kind === 'app' && taskNow.apkUrl ? finalMessage(taskNow, finishSummary) : finishSummary;
      addCeoMessage({ role: 'assistant', text: shown, kind: 'text', taskId, verification: finishVerification, report: finishFinal.report });
      patchCeoTask(taskId, {
        status: 'success',
        phase: '完成',
        summary: finishSummary.slice(0, 500),
        elapsedMs: Date.now() - ctx.task.createdAt,
      });
      logTask(taskId, 'success', '完成：' + finishSummary.slice(0, 120));
      if (ctx.kind === 'app') {
        try {
          await rememberRepoSummary(ctx.task.repo, finishSummary.slice(0, 400));
        } catch {
          /* ignore */
        }
      } else if (ctx.repo) {
        try {
          await rememberRepoSummary('_assistant', finishSummary.slice(0, 400));
        } catch {
          /* ignore */
        }
      }
      await recordTaskHistory(
        ctx.kind === 'app' && ctx.task.repo ? ctx.task.repo : '_assistant',
        ctx.task.title,
        finishSummary,
        '成功',
        ctx.task.commitSha ? 'commit ' + ctx.task.commitSha.slice(0, 7) : undefined,
      );
      void notifyDone('CEO 任務完成', '「' + ctx.task.title + '」完成了。').catch(() => undefined);
      dropFinishedAssistantCard(taskId);
      return;
    }

    if (repeatWarn) {
      resultLines.push(repeatWarn);
      // 強制換模型（指定模型時 advanceAutoModel 會自己略過）；已 commit 時
      // 編譯流程會再決定換模，避免同一輪換兩次。
      if (!committedSha) await advanceAutoModel(ctx, '重複動作偵測觸發，');
    }
    resultLines.push('請繼續：需要動作就輸出 <ceo>…</ceo>；完成或要跟使用者說話就直接回文字。');
    if (parsed.prose && parsed.prose.trim()) {
      addCeoMessage({ role: 'assistant', text: parsed.prose.trim().slice(0, 500), kind: 'note', taskId });
    }
    ctx.messages.push({
      role: 'user',
      content: '【工具結果】\n' + withToolFailureFeedback(resultLines).join('\n\n') + taskStateSuffix(ctx),
    });

    if (committedSha) {
      let outcome: BuildOutcome;
      try {
        outcome = await buildAndWait(ctx, committedSha);
      } finally {
        // 這一輪編譯結束（不管成功、失敗、取消或例外）立刻改回私有；下一輪要再推程時會重新改公開
        await restoreRepoVisibility(ctx);
        ctx.autoPublicTried = false;
      }
      if (outcome.stopTask) return;
      if (outcome.success) {
        const taskNow = getCeoTask(taskId) || ctx.task;
        // 這次編譯有上傳產物：讓 CEO 先看過產物再收尾（確認結果正常或發現問題直接修）
        if (outcome.checkPrompt) {
          if (finishSummary !== null) savedSummary = finishSummary;
          ctx.messages.push({ role: 'user', content: outcome.checkPrompt + taskStateSuffix(ctx) });
          consecutiveNoOp = 0;
          continue;
        }
        let summary = finishSummary || savedSummary || '程式已推上 GitHub，編譯成功。';
        // v0.50.62/81：編譯成功後、交付前做 finish 檢查（hard／重要產出跨模型
        // 驗證，取代反思；normal App 由 gate 跳過，編譯結果即驗證）。有缺口退回
        // 補做後會再驗證修正版（共用退回計數上限 2），接受後才標記完成。
        let buildVerification: VerificationBadge | undefined;
        if (!ctx.reflectionBuildDone) {
          const check = await runFinishSelfCheck(ctx, summary);
          if (check.decision === 'bounce') {
            savedSummary = summary;
            ctx.messages.push({
              role: 'user',
              content:
                '【編譯已成功，但完成前反思發現缺口】\n' + (check.bounceLine || '') + taskStateSuffix(ctx),
            });
            consecutiveNoOp = 0;
            continue;
          }
          summary = check.summary;
          buildVerification = check.verification;
          ctx.reflectionBuildDone = true;
        }
        addCeoMessage({
          role: 'assistant',
          text: finalMessage(taskNow, summary) + (outcome.summaryLine ? '\n' + outcome.summaryLine : ''),
          kind: 'text',
          taskId,
          verification: buildVerification,
        });
        patchCeoTask(taskId, {
          status: 'success',
          phase: '完成',
          summary: summary.slice(0, 500),
          error: undefined,
          elapsedMs: Date.now() - ctx.task.createdAt,
        });
        logTask(taskId, 'success', '編譯成功，任務完成');
        try {
          const stableUrl = `https://github.com/${ctx.owner}/${ctx.repo}/commit/${committedSha}`;
          await rememberRepoSummary(taskNow.repo, summary.slice(0, 400), committedSha, stableUrl);
        } catch {
          /* ignore */
        }
        await refreshRepoProjectMap(ctx, committedSha);
        await recordTaskHistory(
          taskNow.repo || '_assistant',
          ctx.task.title,
          summary,
          '成功',
          'commit ' + committedSha.slice(0, 7) + (taskNow.files?.length ? '、' + taskNow.files.length + ' 個檔案' : ''),
        );
        void notifyDone('CEO 任務完成', '「' + ctx.task.title + '」編好了，可以下載安裝。').catch(() => undefined);
        dropFinishedAssistantCard(taskId);
        return;
      }
      if (outcome.billingBlocked) {
        const msg =
          `❌ 「${ctx.task.title}」沒辦法編譯：GitHub Actions 被帳號的付款／花費上限或免費分鐘數擋住，這不是程式問題，已經停止自動修錯（不會浪費額度）。` +
          '\n請到 GitHub 的 Settings → Billing and plans 處理（公開 repo 的 Actions 分鐘免費，或設定付款／提高上限）。' +
          '處理好之後按任務卡上的「重試」就會接著編譯。' +
          (outcome.run?.html_url ? '\nGitHub Actions：' + outcome.run.html_url : '');
        patchCeoTask(taskId, {
          status: 'failed',
          phase: 'GitHub 額度擋住編譯',
          error: (outcome.error || 'GitHub Actions 被付款／額度擋住') + (outcome.log ? '\n\n' + outcome.log.slice(-800) : ''),
        });
        addCeoMessage({ role: 'assistant', text: msg, kind: 'error', taskId });
        logTask(taskId, 'error', 'GitHub 額度／付款擋住編譯，停止自動修錯');
        await recordTaskHistory(
          ctx.task.repo || '_assistant',
          ctx.task.title,
          '編譯被 GitHub 付款／額度擋住',
          '失敗',
          ctx.task.commitSha ? 'commit ' + ctx.task.commitSha.slice(0, 7) : undefined,
        );
        void notifyDone('CEO 任務停止', 'GitHub 額度或付款設定擋住編譯，需要你看一下。').catch(() => undefined);
        return;
      }
      const attemptsNow = ctx.task.attempts || 0;
      if (attemptsNow >= MAX_BUILD_ATTEMPTS) {
        const errText =
          `已經自動修錯 ${attemptsNow} 次仍然編譯失敗，先停下來。` +
          '可以看一下任務卡上的執行紀錄跟 GitHub Actions 連結，沒問題再按「重試」（修錯次數會歸零重新開始）。';
        const finalDigest = compileErrorDigest(outcome.log || '');
        const lastLog = (outcome.log || '').slice(-1000);
        const errTail = finalDigest.length
          ? '\n\n【最後編譯錯誤】\n' + finalDigest.slice(0, 12).join('\n')
          : lastLog
            ? '\n\n' + lastLog
            : '';
        patchCeoTask(taskId, {
          status: 'failed',
          phase: '自動修錯已達上限',
          error: (errText + errTail).slice(0, 1600),
        });
        addCeoMessage({
          role: 'assistant',
          text:
            `❌ 「${ctx.task.title}」自動修錯 ${attemptsNow} 次還是沒編譯成功，先停下來。` +
            (outcome.run?.html_url ? '\nGitHub Actions：' + outcome.run.html_url : '') +
            '\n要再試可按任務卡上的「重試」。',
          kind: 'error',
          taskId,
        });
        logTask(taskId, 'error', `自動修錯達上限（${attemptsNow} 次），停止`);
        await recordTaskHistory(
          ctx.task.repo || '_assistant',
          ctx.task.title,
          '編譯失敗（自動修錯達上限 ' + attemptsNow + ' 次）',
          '失敗',
          ctx.task.commitSha ? 'commit ' + ctx.task.commitSha.slice(0, 7) : undefined,
        );
        void notifyDone('CEO 任務停止', '自動修錯已達上限，需要你看一下。').catch(() => undefined);
        return;
      }
      if (finishSummary !== null) savedSummary = finishSummary;
      if (outcome.prompt) {
        ctx.messages.push({ role: 'user', content: outcome.prompt + taskStateSuffix(ctx) });
      }
      consecutiveNoOp = 0;
      continue;
    }

    if (Object.keys(ctx.stagedWrites).length > 0) consecutiveNoOp = 0;
    else consecutiveNoOp += 1;
    if (consecutiveNoOp >= 25) {
      ctx.messages.push({
        role: 'user',
        content: '你已經連續很多輪沒有寫入任何檔案了。請直接寫程式並 commit，或直接回文字告訴使用者還缺什麼。',
      });
      consecutiveNoOp = 0;
    }
  }
  } finally {
    await restoreRepoVisibility(ctx);
  }
}

let doneNotified = false;

async function notifyDone(title: string, text: string): Promise<void> {
  doneNotified = true;
  if (!isNative()) return;
  try {
    await LocalModel.ceoStopKeepAlive({ notifyTitle: title, notifyText: text });
  } catch {
    /* 通知失敗不影響結果 */
  }
}

async function cleanupKeepAlive(): Promise<void> {
  if (!isNative()) return;
  try {
    await LocalModel.ceoStopKeepAlive();
  } catch {
    /* ignore */
  }
}

// ---------------------------------------------------------------------------
// 前景執行包裝
// ---------------------------------------------------------------------------

async function beginRun(taskId: string, stage: string): Promise<AbortSignal> {
  // TaskMachine：任務開始（或續跑／重試）統一登記，App 被殺掉時下次啟動會標 interrupted
  currentRunTaskId = taskId;
  startTaskRecord({
    id: taskId,
    kind: 'ceo',
    label: getCeoTask(taskId)?.title || stage,
    step: stage,
    resumeRef: 'ceo:' + taskId,
  });
  // v0.50.62：難度分級同步到 TaskMachine 紀錄
  const tier = getCeoTask(taskId)?.difficultyTier;
  if (tier) setTaskRecordTier(taskId, tier);
  doneNotified = false;
  stoppedByUser = false;
  bgPumpCount = 0;
  lastBgHeartbeatLogAt = 0;
  installCeoBgPump();
  setCeoRuntime({ busy: true, stage, activeTaskId: taskId });
  setCeoActivity({ taskId, kind: 'stage', text: stage });
  currentAbort = new AbortController();
  if (isNative()) {
    const task = getCeoTask(taskId);
    void LocalModel.requestNotificationPermission().catch(() => undefined).catch(() => undefined);
    void LocalModel
      .ceoKeepAlive({ title: 'CEO 工作中：' + (task?.title || ''), text: stage })
      .catch(() => undefined);
  }
  return currentAbort.signal;
}

function finishRun(): void {
  const finishedTaskId = currentRunTaskId;
  // 完成或明確取消就清 checkpoint（v0.50.88）；暫停/失敗保留供續跑
  if (finishedTaskId) {
    const doneTask = getCeoTask(finishedTaskId);
    if (doneTask?.status === 'success' || cancelRequestedTaskId === finishedTaskId) {
      void clearCeoCheckpoint(finishedTaskId).catch(() => undefined).catch(() => undefined);
    }
    if (cancelRequestedTaskId === finishedTaskId) cancelRequestedTaskId = '';
  }
  // TaskMachine 收尾：依任務最終狀態登記（handleTaskError 已登記終態時不重複轉移）
  if (currentRunTaskId) {
    const rec = getTaskRecord(currentRunTaskId);
    if (rec && (rec.state === 'running' || rec.state === 'queued')) {
      const task = getCeoTask(currentRunTaskId);
      const phase = task?.phase || '';
      if (task?.status === 'success') succeedTaskRecord(currentRunTaskId, phase || '完成');
      else if (task?.status === 'failed') failTaskRecord(currentRunTaskId, task.error || phase || '執行失敗', phase);
      else if (task?.status === 'waiting' || task?.status === 'awaiting' || phase === '等你回覆')
        waitUserTaskRecord(currentRunTaskId, phase || '等你確認');
      else if (phase === '已停止' || phase === '已取消') cancelTaskRecord(currentRunTaskId, phase);
      else interruptTaskRecord(currentRunTaskId, phase || '未完成結束');
    }
    currentRunTaskId = '';
  }
  currentAbort = null;
  activeCtx = null;
  clearCeoStreaming();
  clearCeoActivity();
  // 即時聽譯的監聽留著：任務做完後聽到的句子還是要進對話，等 live_translate stop 或按停止才關麥克風
  setCeoRuntime({ busy: false, stage: '', activeTaskId: '' });
  // 每次任務結束後自動備份到 Google 雲端硬碟（有連接才會執行，做去抖）
  // v0.50.69：Drive 自動備份退場，完整備份自動上傳走 encryptedSync
  // 背景萃取長期記憶（v0.50.52）：輕量模型、節流、失敗靜默，不擋主流程
  try {
    const doneTask = finishedTaskId ? getCeoTask(finishedTaskId) : null;
    if (doneTask && doneTask.status === 'success') {
      scheduleMemoryExtraction('ceo', doneTask.requirement, doneTask.phase || '');
    }
  } catch {
    /* 萃取排程失敗不影響主流程 */
  }
  const notified = doneNotified;
  doneNotified = false;
  const wasStopped = stoppedByUser;
  stoppedByUser = false;
  // 有排隊的訊息就接著處理下一則；使用者按停止的話不要偷偷開跑，等他自己按繼續送出
  if (!wasStopped && getCeoState().queue.length > 0) {
    setCeoRunGroup('');
    window.setTimeout(() => { void pumpQueue().catch(() => undefined); }, 0);
  } else if (!notified || wasStopped) {
    setCeoRunGroup('');
    void cleanupKeepAlive().catch(() => undefined);
  } else {
    setCeoRunGroup('');
  }
}

async function pumpQueue(): Promise<void> {
  if (pumping) return;
  if (getCeoState().busy) return;
  if (runLock > 0) {
    window.setTimeout(() => { void pumpQueue().catch(() => undefined); }, 80);
    return;
  }
  if (getCeoState().queue.length === 0) return;
  // App 重開後還不知道金鑰與設定：不要拿空設定硬送，等使用者按「繼續送出」
  if (!lastRunInput) return;
  pumping = true;
  try {
    const next = shiftCeoQueue();
    if (!next) return;
    // 佇列裡的訊息在自己的分組跑，不硬切使用者正在看的組別
    setCeoRunGroup(next.groupId || '');
    const input: CeoRunInput = lastRunInput
      ? { ...lastRunInput, images: next.images, docsText: next.docsText, docNames: next.docNames, mode: next.mode ?? lastRunInput.mode }
      : { keys: [], settings: {} as AppSettings, images: next.images, docsText: next.docsText, docNames: next.docNames };
    try {
      await sendCeoMessage(next.text, input);
      // TaskMachine：佇列訊息已送出處理（任務本身的成敗另有它自己的紀錄）
      succeedTaskRecord('ceo-queue:' + next.id, '已開始處理');
    } catch (e) {
      failTaskRecord('ceo-queue:' + next.id, e, '佇列處理失敗');
      throw e;
    } finally {
      setCeoRunGroup('');
    }
  } catch {
    /* 佇列處理失敗不影響主流程 */
  } finally {
    pumping = false;
    if (getCeoState().queue.length > 0 && !getCeoState().busy) {
      window.setTimeout(() => { void pumpQueue().catch(() => undefined); }, 200);
    }
  }
}

// ---------------------------------------------------------------------------
// 對外入口
// ---------------------------------------------------------------------------

export interface CeoRunInput {
  keys: KeyEntry[];
  settings: AppSettings;
  images?: string[];
  docsText?: string;
  docNames?: string[];
  /** CEO 輸入列的「規劃／執行」模式：plan＝先出計畫等確認；exec＝做 App 直接動手 */
  mode?: 'plan' | 'exec';
}

function isAppPlanLike(task: CeoTask): boolean {
  if (!task.plan) return false;
  if (task.plan.newRepo) return true;
  const text = JSON.stringify(task.plan) + ' ' + task.requirement;
  return /(apk|android|安卓|gradle|room\b|kotlin|activity|fragment|jetpack|網頁\s*app|web\s*app|做.{0,8}(app|應用|程式|記帳|工具|遊戲)|建立.{0,8}(app|應用|程式|記帳|工具|遊戲))/i.test(
    text,
  );
}

/** 任務執行中提問暫停後，收到使用者的回答：接回上次的對話與狀態繼續做 */
async function answerCeoQuestionLocked(taskId: string, answer: string, input: CeoRunInput): Promise<void> {
  if (getCeoState().busy) {
    addCeoMessage({ role: 'assistant', text: '上一個任務還在跑，請稍等或先按停止。', kind: 'note', taskId });
    return;
  }
  const task = getCeoTask(taskId);
  if (!task) return;
  const choice = effectiveChoice(getCeoState().modelChoice, input.keys);
  const usable = usableKeys(input.keys);
  if (usable.length === 0) {
    addCeoMessage({ role: 'assistant', text: '還沒有可用的雲端模型金鑰，請先到「設定」新增一組。', kind: 'error' });
    return;
  }
  const images = input.images?.length ? input.images : task.images ?? [];
  const docsText = input.docsText || task.docsText || '';
  addCeoMessage({
    role: 'user',
    text: answer,
    images: images.length && input.images?.length ? input.images : undefined,
    docNames: input.docNames?.length ? input.docNames : undefined,
  });
  const cp = await loadCeoCheckpoint(taskId);
  const resumeMode: 'plan' | 'exec' | 'assistant' =
    cp?.mode ||
    (task.kind === 'app'
      ? task.planStatus === 'approved' || task.commitSha || !task.plan
        ? 'exec'
        : 'plan'
      : task.planNeeded && task.planStatus !== 'approved'
        ? 'plan'
        : 'assistant');
  patchCeoTask(taskId, {
    status: resumeMode === 'plan' ? 'planning' : 'running',
    phase: resumeMode === 'plan' ? '接續規劃中…' : '接續執行中…',
    pendingQuestion: undefined,
    error: undefined,
  });
  logTask(taskId, 'plan', '收到你的回答，接續剛才的工作');
  try {
    const signal = await beginRun(taskId, resumeMode === 'plan' ? '接續規劃…' : '接續執行…');
    const fresh = getCeoTask(taskId) || task;
    let ctx: RunCtx;
    if (fresh.kind === 'app') {
      const conn = await loadGhConn();
      if (!conn.token) {
        addCeoMessage({ role: 'assistant', text: '還沒有 GitHub token，請先到「設定 → GitHub」分頁貼上。', kind: 'error' });
        return;
      }
      const login = await resolveGhLogin(conn.token, conn.login, fresh.repo.split('/')[0] || '');
      ctx = await initRepoCtx(fresh, conn.token, login, input.keys, input.settings, choice, images, docsText, signal);
    } else {
      ctx = await initAssistantCtx(fresh, input.keys, input.settings, choice, images, docsText, signal);
    }
    restorePauseState(ctx, cp);
    ctx.systemPrompt = buildSystemPrompt(ctx);
    activeCtx = ctx;
    ctx.messages.push({
      role: 'user',
      content:
        `【使用者的回答】\n${answer}\n\n` +
        '請接續剛才中斷的工作，不要重做已完成的部分；先看前文的進度與工具結果，直接照中斷前的方向繼續。',
    });
    if (ctx.mode === 'plan') await executePlanning(ctx, '', false, cp);
    else await executeTask(ctx, '', false, cp);
  } catch (e) {
    await handleTaskError(taskId, e, true);
  } finally {
    finishRun();
  }
}

async function sendCeoMessageLocked(firstText: string, input: CeoRunInput): Promise<void> {
  const requirement = firstText;

  // 有計畫在等使用者確認：打「開始做／核准」就直接核准，其他訊息當成修改計畫的意見
  const waiting = findWaitingTask();
  if (waiting) {
    if (/^\s*(開始做|開始|核准|同意|可以開始|開始執行|執行|go|start)\s*[!！。.~～]*\s*$/i.test(requirement)) {
      await approveCeoPlanLocked(waiting.id, input);
    } else {
      await reviseCeoPlanLocked(waiting.id, requirement, input);
    }
    return;
  }

  // 有任務正在等你回答剛才的問題：這一則就是回答，接回同一個任務續跑
  const asking = findAskingTask();
  if (asking && asking.pendingQuestion) {
    await answerCeoQuestionLocked(asking.id, requirement, input);
    return;
  }

  const images = input.images ?? [];
  const docsText = input.docsText || '';
  const history = conversationHistory();
  const docNames = input.docNames ?? [];
  addCeoMessage({ role: 'user', text: requirement, images: images.length ? images : undefined, docNames: docNames.length ? docNames : undefined });

  const conn = await loadGhConn();
  const savedRepo = await loadCeoRepo();
  const choice = effectiveChoice(getCeoState().modelChoice, input.keys);
  const usable = usableKeys(input.keys);

  const explicitRepo = extractExplicitRepo(requirement);
  const ruleNew = isNewAppIntent(requirement) && !explicitRepo;
  const ruleApp = ruleNew || isAppIntent(requirement, savedRepo);
  let newApp = ruleNew;
  let wantsApp = ruleApp;
  let heavy = needsPlanForAssistant(requirement);
  const recentCtx = history
    .slice(-4)
    .map((m) => (m.role === 'user' ? '使用者：' : 'CEO：') + String(m.content || '').slice(0, 400))
    .join('\n');
  // 執行模式下，只要是在問怎麼改目前 repo 的 App（含承接前文的簽名等），就當成改 App 任務
  const execRepoAction =
    input.mode === 'exec' && !!savedRepo && !explicitRepo && looksLikeRepoAction(requirement, recentCtx);
  // 速度／均衡偏好：明顯是要做／改 App 的指令直接照規則走，不多等一輪 AI 意圖判斷；
  // 品質偏好則多花一輪 AI 意圖判斷換取分流準確度
  const fastAppRoute = input.settings.routingPreference !== 'quality' && ruleApp && !explicitRepo;
  // AI 意圖分流：信心夠就用模型的判斷，失敗或信心不足照原本關鍵字規則
  const intent = explicitRepo || fastAppRoute
    ? null
    : await classifyCeoIntent(requirement, input.keys, input.settings, savedRepo, input.mode || 'plan', recentCtx);
  if (intent && intent.confidence >= 0.6) {
    newApp = intent.mode === 'new_app';
    wantsApp = intent.mode === 'new_app' || intent.mode === 'edit_app';
    heavy = intent.mode === 'assistant_plan';
  }
  if ((execRepoAction || (input.mode === 'exec' && ruleApp && !explicitRepo)) && !wantsApp) {
    // 執行模式不被分流器降級成一般問答；指定既有 repo 直接動手
    wantsApp = true;
    newApp = false;
    heavy = false;
  }
  // v0.50.62 難度分級：simple 直接做／normal 規劃執行／hard 完成前反思。
  // 與意圖分流共用同一次判斷結果，不另外打模型；分級記入診斷與任務狀態。
  const intentMode: CeoIntentMode = newApp
    ? 'new_app'
    : wantsApp
      ? 'edit_app'
      : heavy
        ? 'assistant_plan'
        : 'assistant';
  const difficulty = classifyDifficulty({ intentMode, requirement });
  recordDiag({
    category: 'tool',
    source: 'ceo.difficulty',
    message: `難度分級：${difficulty.tier}（${difficulty.reasons.join('、')}）`,
    meta: { tier: difficulty.tier, intent: intentMode },
  });
  if (wantsApp) {
    if (!conn.token) {
      addCeoMessage({
        role: 'assistant',
        text: '還沒有 GitHub token。請到「設定 → GitHub」分頁，貼上 GitHub Personal Access Token（需要 Contents、Actions、Workflows 的讀寫權限），再填或選目標 repo（owner/repo）。',
        kind: 'error',
      });
      return;
    }
    if (usable.length === 0) {
      addCeoMessage({
        role: 'assistant',
        text: '還沒有可用的雲端模型金鑰。請先到「設定」新增一組（Agnes、Gemini、Groq…都可以）。',
        kind: 'error',
      });
      return;
    }
    let login = conn.login || '';
    if (!login) {
      try {
        login = (await getLogin(conn.token)).login;
      } catch {
        login = '';
      }
    }
    let repoSlug = '';
    if (newApp) {
      const own = (login || savedRepo.split('/')[0] || '').trim();
      if (!own) {
        addCeoMessage({
          role: 'assistant',
          text: '讀不到你的 GitHub 登入帳號。請到「設定」分頁的 GitHub 區塊按「驗證」後再試一次。',
          kind: 'error',
        });
        return;
      }
      repoSlug = own + '/new-app';
    } else {
      repoSlug = extractRepoTarget(requirement, savedRepo);
      if (!repoSlug || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repoSlug)) {
        addCeoMessage({
          role: 'assistant',
          text:
            '還不知道要改哪一個 GitHub repo。要改既有的 App：請到「設定」分頁的 GitHub 區塊選一個 repo，或在訊息裡寫「丟到 owner/repo」。' +
            '要做全新的 App：直接說「做一個新的 App：…」，我會幫你建一個新的 repo。',
          kind: 'error',
        });
        return;
      }
    }
    const task = prepareAppTask(requirement, newApp ? '' : repoSlug, newApp);
    task.difficultyTier = difficulty.tier;
    if (newApp) {
      task.newApp = true;
      task.repo = '';
    }
    await clearCeoCheckpoint(task.id);
    if (input.mode === 'exec') {
      // 執行模式：不等計畫確認，直接動手做 App
      try {
        if (newApp) {
          const own = repoSlug.split('/')[0];
          let slug = sanitizeRepoName(requirement) || 'app-' + task.id.slice(-5).toLowerCase();
          if (await repoExists(conn.token, own, slug)) slug = slug + '-' + task.id.slice(-3);
          await ensureRepo(conn.token, slug, true);
          task.newRepoName = slug;
          task.repo = own + '/' + slug;
        }
        task.status = 'running';
        task.planStatus = 'approved';
        task.phase = '執行中';
        if (images.length) task.images = images.slice();
        if (docsText) task.docsText = docsText;
        if (docNames.length) task.docNames = docNames.slice();
        upsertCeoTask(task);
        logTask(task.id, 'plan', '開始執行（執行模式）：' + cleanIncoming(requirement));
        logTask(task.id, 'plan', `難度分級：${DIFFICULTY_LABELS[difficulty.tier]}（${difficulty.reasons.join('、')}）`);
        const signal = await beginRun(task.id, '執行中');
        const ctx = await initRepoCtx(task, conn.token, conn.login, input.keys, input.settings, choice, images, docsText, signal);
        ctx.mode = 'exec';
        ctx.systemPrompt = buildSystemPrompt(ctx);
        prependHistory(ctx, history);
        activeCtx = ctx;
        const directPrompt =
          `【使用者需求】\n${requirement}\n` +
          (images.length ? `\n（使用者附了 ${images.length} 張圖片）\n` : '') +
          '\n使用者選擇「執行」模式：直接動手做，不用先提出計畫等確認。' +
          '先看需要的檔案再修改；commit 前照規矩先自我檢查，編譯失敗系統會把紀錄拿回來給你修。做完用 finish 總結。';
        await executeTask(ctx, directPrompt, images.length > 0);
      } catch (e) {
        await handleTaskError(task.id, e, true);
      } finally {
        finishRun();
      }
      return;
    }
    task.status = 'planning';
    task.planStatus = 'draft';
    task.planNeeded = true;
    if (images.length) task.images = images.slice();
    if (docsText) task.docsText = docsText;
    if (docNames.length) task.docNames = docNames.slice();
    task.phase = '規劃中';
    upsertCeoTask(task);
    logTask(task.id, 'plan', (newApp ? '開始規劃（全新的 App）：' : '開始規劃（改既有 App）：') + cleanIncoming(requirement));
    logTask(task.id, 'plan', `難度分級：${DIFFICULTY_LABELS[difficulty.tier]}（${difficulty.reasons.join('、')}）`);
    try {
      const signal = await beginRun(task.id, '規劃中');
      const ctx = await initRepoCtx(task, conn.token, conn.login, input.keys, input.settings, choice, images, docsText, signal);
      ctx.mode = 'plan';
      ctx.systemPrompt = buildSystemPrompt(ctx);
      prependHistory(ctx, history);
      activeCtx = ctx;
      // v0.50.62 規劃圓桌：new_app／大型修改在 propose_plan 前先批評盲點（設定可關）
      const critique = await maybePlanningRoundtable(ctx, intentMode);
      await executePlanning(ctx, initialPlanPrompt(ctx, requirement, images.length) + critique, false);
    } catch (e) {
      await handleTaskError(task.id, e, true);
    } finally {
      finishRun();
    }
    return;
  }

  // 助理模式（CEO 只用雲端模型；地端請到對談頁使用）
  if (usable.length === 0) {
    addCeoMessage({
      role: 'assistant',
      text: '還沒有可用的雲端模型金鑰。請先到「設定」新增一組（Agnes、Gemini、Groq…都可以）。地端模型只在「對話」分頁使用，CEO 不會自動改用。',
      kind: 'error',
    });
    return;
  }

  const repoForMemory = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(savedRepo) ? savedRepo : '';
  const task = makeTask(requirement, repoForMemory, 'assistant');
  task.difficultyTier = difficulty.tier;
  task.planNeeded = heavy;
  if (images.length) task.images = images.slice();
  if (docsText) task.docsText = docsText;
  if (docNames.length) task.docNames = docNames.slice();
  if (heavy) {
    task.status = 'planning';
    task.planStatus = 'draft';
    task.phase = '規劃中';
  } else {
    task.status = 'running';
    task.phase = '執行中';
  }
  upsertCeoTask(task);
  logTask(task.id, 'plan', heavy ? '開始規劃（助理任務）：' + cleanIncoming(requirement) : '開始執行助理任務：' + cleanIncoming(requirement));
  logTask(task.id, 'plan', `難度分級：${DIFFICULTY_LABELS[difficulty.tier]}（${difficulty.reasons.join('、')}）`);

  try {
    const signal = await beginRun(task.id, heavy ? '規劃中' : '執行中');
    const ctx = await initAssistantCtx(task, input.keys, input.settings, choice, images, docsText, signal);
    prependHistory(ctx, history);
    activeCtx = ctx;
    if (heavy) {
      ctx.mode = 'plan';
      ctx.systemPrompt = buildSystemPrompt(ctx);
      await executePlanning(ctx, initialPlanPrompt(ctx, requirement, images.length), false);
    } else {
      ctx.mode = 'assistant';
      ctx.systemPrompt = buildSystemPrompt(ctx);
      await executeTask(ctx, assistantStartPrompt(requirement, images.length), images.length > 0);
    }
  } catch (e) {
    await handleTaskError(task.id, e, true);
  } finally {
    finishRun();
  }
}

/** 使用者按下計畫卡上的「開始做」 */
async function approveCeoPlanLocked(taskId: string, input: CeoRunInput): Promise<void> {
  if (getCeoState().busy) {
    addCeoMessage({ role: 'assistant', text: '上一個任務還在跑，請稍等或先按停止。', kind: 'note' });
    return;
  }
  const task = getCeoTask(taskId);
  if (!task || !task.plan) return;
  const choice = effectiveChoice(getCeoState().modelChoice, input.keys);
  const usable = usableKeys(input.keys);
  if (usable.length === 0) {
    addCeoMessage({
      role: 'assistant',
      text: '還沒有可用的雲端模型金鑰。請先到「設定」新增一組。',
      kind: 'error',
    });
    return;
  }
  const images = input.images?.length ? input.images : task.images ?? [];
  const docsText = input.docsText || task.docsText || '';
  const plan = task.plan;
  const history = conversationHistory();

  const planIsApp =
    task.kind === 'app' ||
    (task.kind === 'assistant' && (!!plan.newRepo || (!!task.repo && isAppPlanLike(task))));
  if (planIsApp) {
    const conn = await loadGhConn();
    if (!conn.token) {
      addCeoMessage({ role: 'assistant', text: '還沒有 GitHub token，請到「設定 → GitHub」分頁貼上。', kind: 'error' });
      return;
    }
    patchCeoTask(taskId, { planStatus: 'approved', status: 'running', phase: '開始執行…', error: undefined });
    logTask(taskId, 'plan', '使用者已核准計畫，開始執行');
    try {
      const signal = await beginRun(taskId, '開始執行…');
      let fresh = getCeoTask(taskId) || task;
      if (fresh.kind !== 'app') {
        // 助理任務做出了 App 計畫：自動轉成 App 任務，不用使用者切換任何模式
        let login = conn.login || '';
        if (!login) {
          try {
            login = (await getLogin(conn.token)).login;
          } catch {
            login = '';
          }
        }
        const slug = fresh.newRepoName || fresh.plan?.newRepo || '';
        const own = fresh.repo && fresh.repo.includes('/') ? fresh.repo.split('/')[0] : login;
        let repoFull = fresh.repo;
        if (slug) {
          if (!own) throw new Error('讀不到你的 GitHub 登入帳號，請到「設定 → GitHub」分頁按一次「測試連線」。');
          await ensureRepo(conn.token, slug, true);
          repoFull = own + '/' + slug;
          logTask(taskId, 'repo', `任務轉為 App 並建立新 repo：${repoFull}（私有）`);
        } else if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repoFull)) {
          throw new Error('還沒選定要用的 GitHub repo，請跟 CEO 說要建在哪個 repo。');
        }
        const mergedCommits = absorbOtherAppTasksInto(taskId, fresh.groupId, fresh.commits || []);
        const converted = {
          ...fresh,
          kind: 'app' as const,
          repo: repoFull,
          commits: mergedCommits,
          ...(slug ? { newApp: true, newRepoName: slug } : {}),
        };
        patchCeoTask(taskId, {
          kind: 'app',
          repo: repoFull,
          commits: mergedCommits,
          ...(slug ? { newApp: true, newRepoName: slug } : {}),
        });
        fresh = converted;
        logTask(taskId, 'plan', '已把助理任務轉成 App 任務，開始寫程式與編譯');
      } else if (fresh.newApp) {
        const own = fresh.repo.split('/')[0];
        const slug = fresh.newRepoName || fresh.plan?.newRepo || '';
        if (!own || !slug) throw new Error('新 App 還沒定好新 repo 名稱，請重新整理計畫後再按開始做。');
        await ensureRepo(conn.token, slug, true);
        logTask(taskId, 'repo', `已建立新 repo：${own}/${slug}（私有）`);
      }
      const ctx = await initRepoCtx(fresh, conn.token, conn.login, input.keys, input.settings, choice, images, docsText, signal);
      ctx.mode = 'exec';
      ctx.systemPrompt = buildSystemPrompt(ctx);
      prependHistory(ctx, history);
      activeCtx = ctx;
      const currentPlan = ctx.task.plan || plan;
      await executeTask(ctx, initialExecPrompt(ctx, task.requirement, images.length, currentPlan), images.length > 0);
    } catch (e) {
      await handleTaskError(taskId, e, true);
    } finally {
      finishRun();
    }
    return;
  }

  patchCeoTask(taskId, { planStatus: 'approved', status: 'running', phase: '開始執行…', error: undefined });
  logTask(taskId, 'plan', '使用者已核准計畫，開始執行');
  try {
    const signal = await beginRun(taskId, '開始執行…');
    const fresh = getCeoTask(taskId) || task;
    const ctx = await initAssistantCtx(fresh, input.keys, input.settings, choice, images, docsText, signal);
    ctx.mode = 'assistant';
    ctx.systemPrompt = buildSystemPrompt(ctx);
    prependHistory(ctx, history);
    activeCtx = ctx;
    const currentPlan = ctx.task.plan || plan;
    await executeTask(ctx, initialExecPrompt(ctx, task.requirement, images.length, currentPlan), images.length > 0);
  } catch (e) {
    await handleTaskError(taskId, e, true);
  } finally {
    finishRun();
  }
}

/** 使用者要調整等確認的計畫 */
async function reviseCeoPlanLocked(taskId: string, feedback: string, input: CeoRunInput): Promise<void> {
  if (getCeoState().busy) {
    addCeoMessage({ role: 'assistant', text: '還在處理中，請稍等或先按停止。', kind: 'note' });
    return;
  }
  const task = getCeoTask(taskId);
  if (!task) return;
  const fb = feedback.trim();
  if (!fb) return;
  const images = input.images?.length ? input.images : task.images ?? [];
  const docsText = input.docsText || task.docsText || '';
  const history = conversationHistory();
  addCeoMessage({ role: 'user', text: fb, images: images.length ? images : undefined, docNames: input.docNames?.length ? input.docNames : undefined });

  const choice = effectiveChoice(getCeoState().modelChoice, input.keys);
  const usable = usableKeys(input.keys);
  if (usable.length === 0) {
    addCeoMessage({ role: 'assistant', text: '還沒有可用的雲端模型金鑰。請先到「設定」新增一組。', kind: 'error' });
    return;
  }
  if (task.kind === 'app') {
    const preConn = await loadGhConn();
    if (!preConn.token) {
      addCeoMessage({ role: 'assistant', text: '還沒有 GitHub token，請到「設定 → GitHub」分頁貼上。', kind: 'error' });
      return;
    }
  }
  patchCeoTask(taskId, { status: 'planning', planStatus: 'draft', phase: '修改計畫中', error: undefined });
  logTask(taskId, 'plan', '使用者要修改計畫：' + fb.slice(0, 120));

  try {
    const signal = await beginRun(taskId, '修改計畫中');
    const fresh = getCeoTask(taskId) || task;
    let ctx: RunCtx;
    if (task.kind === 'app') {
      const conn = await loadGhConn();
      if (!conn.token) {
        addCeoMessage({ role: 'assistant', text: '還沒有 GitHub token，請到「設定 → GitHub」分頁貼上。', kind: 'error' });
        patchCeoTask(taskId, { status: 'stopped', phase: '等你回覆' });
        return;
      }
      ctx = await initRepoCtx(fresh, conn.token, conn.login, input.keys, input.settings, choice, images, docsText, signal);
    } else {
      ctx = await initAssistantCtx(fresh, input.keys, input.settings, choice, images, docsText, signal);
    }
    ctx.mode = 'plan';
    ctx.systemPrompt = buildSystemPrompt(ctx);
    prependHistory(ctx, history);
    activeCtx = ctx;
    await executePlanning(ctx, initialPlanPrompt(ctx, task.requirement, images.length, fb), true);
  } catch (e) {
    await handleTaskError(taskId, e, true);
  } finally {
    finishRun();
  }
}

/** 取消等確認的計畫（或停止正在跑的任務） */
export async function cancelCeoTask(taskId: string): Promise<void> {
  const task = getCeoTask(taskId);
  if (!task) return;
  if (getCeoState().busy && getCeoState().activeTaskId === taskId) {
    cancelRequestedTaskId = taskId;
    stopCeo();
    return;
  }
  await clearCeoCheckpoint(taskId);
  // TaskMachine：取消與失敗分開登記（沒有紀錄的舊任務先建立）
  const existingRec = getTaskRecord(taskId);
  if (!existingRec)
    createTaskRecord({ id: taskId, kind: 'ceo', label: task.title, resumeRef: 'ceo:' + taskId });
  if (!existingRec || ['queued', 'running', 'waiting_user', 'interrupted'].includes(existingRec.state))
    cancelTaskRecord(taskId, '已取消');
  patchCeoTask(taskId, {
    status: 'stopped',
    phase: '已取消',
    plan: undefined,
    planStatus: undefined,
    pendingQuestion: undefined,
    error: undefined,
  });
  logTask(taskId, 'stop', '使用者取消任務');
  addCeoMessage({ role: 'assistant', text: '已取消這份計畫。', kind: 'note', taskId });
}

async function resolveGhLogin(token: string, login: string, fallback = ''): Promise<string> {
  let l = (login || fallback || '').trim();
  if (!l && token) {
    try {
      l = (await getLogin(token)).login;
    } catch {
      l = '';
    }
  }
  return l;
}

async function resumeCeoTaskLocked(taskId: string, input: CeoRunInput): Promise<void> {
  if (getCeoState().busy) {
    addCeoMessage({ role: 'assistant', text: '上一個任務還在跑，請稍等或先按停止；如果畫面一直沒反應，請把 App 關掉重開再按「繼續」。', kind: 'note', taskId });
    return;
  }
  const task = getCeoTask(taskId);
  if (!task) return;
  if (task.pendingQuestion) patchCeoTask(taskId, { pendingQuestion: undefined });
  if (task.status === 'waiting') {
    addCeoMessage({ role: 'assistant', text: '這份計畫還在等你確認：按「開始做」就會開始，或直接打字告訴我要怎麼改。', kind: 'note', taskId });
    return;
  }
  const choice = effectiveChoice(getCeoState().modelChoice, input.keys);
  const usable = usableKeys(input.keys);
  if (usable.length === 0) {
    addCeoMessage({ role: 'assistant', text: '還沒有可用的雲端模型金鑰，請先到「設定」新增一組。', kind: 'error' });
    return;
  }
  const docsText = input.docsText || task.docsText || '';
  const images: string[] = input.images?.length ? input.images : task.images ?? [];
  const history = conversationHistory();

  // 助理任務
  if (task.kind === 'assistant') {
    const approved = task.planStatus === 'approved' && !!task.plan;
    // 一般助理任務本來就沒有計畫：只有當初需要先確認計畫的（或有草稿未核准的）續跑才重新規劃
    const needsPlan = task.planNeeded ?? (task.planStatus === 'draft' || !!task.plan);
    if (!approved && (task.planStatus === 'draft' || needsPlan)) {
      // 規劃中斷：重新規劃
      patchCeoTask(taskId, { status: 'planning', planStatus: 'draft', phase: '重新規劃中', error: undefined });
      logTask(taskId, 'plan', '接續上次中斷的規劃');
      try {
        const signal = await beginRun(taskId, '接續規劃…');
        const fresh = getCeoTask(taskId) || task;
        const ctx = await initAssistantCtx(fresh, input.keys, input.settings, choice, images, docsText, signal);
        ctx.mode = 'plan';
        ctx.systemPrompt = buildSystemPrompt(ctx);
        prependHistory(ctx, history);
        activeCtx = ctx;
        await executePlanning(ctx, initialPlanPrompt(ctx, task.requirement, 0), false);
      } catch (e) {
        await handleTaskError(taskId, e, true);
      } finally {
        finishRun();
      }
      return;
    }
    patchCeoTask(taskId, { status: 'running', phase: '接續執行…', error: undefined });
    logTask(taskId, 'plan', '接續執行助理任務');
    try {
      const signal = await beginRun(taskId, '接續上次進度…');
      const fresh = getCeoTask(taskId) || task;
      const ctx = await initAssistantCtx(fresh, input.keys, input.settings, choice, images, docsText, signal);
      ctx.mode = 'assistant';
      ctx.systemPrompt = buildSystemPrompt(ctx);
      prependHistory(ctx, history);
      activeCtx = ctx;
      const prompt = task.plan
        ? initialExecPrompt(ctx, task.requirement, 0, task.plan)
        : assistantStartPrompt(task.requirement + '\n\n（這是接續上次被中斷的任務，請繼續完成）', 0);
      await executeTask(ctx, prompt, false);
    } catch (e) {
      await handleTaskError(taskId, e, true);
    } finally {
      finishRun();
    }
    return;
  }

  // App 任務：只要已經有進度（曾推 commit、跑過編譯、存過檔案或本來就沒有草稿計畫），就接續執行而不是重新規劃
  const hadProgress =
    task.planStatus === 'approved' ||
    !task.plan ||
    !!(task.commitSha || task.runId || task.attempts > 0) ||
    (task.logs || []).some((l) => l.kind === 'file' || l.kind === 'commit' || l.kind === 'build');
  const approved = hadProgress;
  if (!approved) {
    // 規劃中斷：重新規劃；先確認有 token 再改狀態，避免任務卡在規劃中
    const conn = await loadGhConn();
    if (!conn.token) {
      addCeoMessage({ role: 'assistant', text: '還沒有 GitHub token，請先到「設定 → GitHub」分頁貼上。', kind: 'error', taskId });
      return;
    }
    patchCeoTask(taskId, { status: 'planning', planStatus: 'draft', phase: '重新規劃中', error: undefined });
    logTask(taskId, 'plan', '接續上次中斷的規劃');
    try {
      const signal = await beginRun(taskId, '接續規劃…');
      const fresh = getCeoTask(taskId) || task;
      const login = await resolveGhLogin(conn.token, conn.login, fresh.repo.split('/')[0] || '');
      const ctx = await initRepoCtx(fresh, conn.token, login, input.keys, input.settings, choice, images, docsText, signal);
      ctx.mode = 'plan';
      ctx.systemPrompt = buildSystemPrompt(ctx);
      prependHistory(ctx, history);
      activeCtx = ctx;
      await executePlanning(ctx, initialPlanPrompt(ctx, task.requirement, 0), false);
    } catch (e) {
      await handleTaskError(taskId, e, true);
    } finally {
      finishRun();
    }
    return;
  }

  // 已核准計畫（或舊版已推 commit）的任務：接續執行
  const conn = await loadGhConn();
  if (!conn.token) {
    addCeoMessage({ role: 'assistant', text: '還沒有 GitHub token，請先到「設定 → GitHub」分頁貼上。', kind: 'error' });
    return;
  }
  patchCeoTask(taskId, { status: 'running', phase: '接續上次進度…', error: undefined });
  logTask(taskId, 'plan', '接續執行任務');
  try {
    const signal = await beginRun(taskId, '接續上次進度…');
    const fresh = getCeoTask(taskId) || task;
    const login = await resolveGhLogin(conn.token, conn.login, fresh.repo.split('/')[0] || '');
    const ctx = await initRepoCtx(fresh, conn.token, login, input.keys, input.settings, choice, images, docsText, signal);
    ctx.mode = 'exec';
    ctx.systemPrompt = buildSystemPrompt(ctx);
    prependHistory(ctx, history);
    activeCtx = ctx;
    stageOf(ctx, '接續上次進度…');
    const runs = await listRuns(ctx.token, ctx.owner, ctx.repo, ctx.branch, 10);
    // 只認目前遠端最新 commit（沒有才退回任務最後記錄的 commit／run）對應的 Actions，不再用時間亂配

    const matchSha = ctx.headSha || fresh.commitSha || '';
    let related = matchSha ? runs.find((r) => r.head_sha === matchSha) || null : null;
    if (!related && !matchSha && fresh.runId) related = runs.find((r) => r.id === fresh.runId) || null;
    const planNote = fresh.plan ? '\n\n【已核准的計畫】\n' + planToText(fresh.plan) : '';
    if (related) {
      let outcome: BuildOutcome;
      try {
        outcome = await waitForRunCompletion(ctx, related, Math.max(1, fresh.attempts));
      } finally {
        await restoreRepoVisibility(ctx);
        ctx.autoPublicTried = false;
      }
      if (outcome.success) {
        if (outcome.checkPrompt) {
          await executeTask(
            ctx,
            outcome.checkPrompt +
              '\n\n（這是接續上次被中斷的任務，需求是：' +
              fresh.requirement +
              '）' +
              planNote,
            false,
          );
          return;
        }
        const now = getCeoTask(taskId) || ctx.task;
        const summary = fresh.summary || '程式已推上 GitHub，編譯成功。';
        addCeoMessage({ role: 'assistant', text: finalMessage(now, summary), kind: 'text', taskId });
        patchCeoTask(taskId, { status: 'success', phase: '完成', summary: summary.slice(0, 500), error: undefined });
        logTask(taskId, 'success', '接續後編譯成功');
        if (now.commitSha) {
          try {
            await rememberRepoSummary(
              now.repo,
              summary.slice(0, 400),
              now.commitSha,
              `https://github.com/${ctx.owner}/${ctx.repo}/commit/${now.commitSha}`,
            );
          } catch {
            /* ignore */
          }
          await refreshRepoProjectMap(ctx, now.commitSha);
        }
        await notifyDone('CEO 任務完成', '「' + ctx.task.title + '」接續後編譯成功。');
        dropFinishedAssistantCard(taskId);
        return;
      }
      if (outcome.billingBlocked) {
        const msg =
          `「${ctx.task.title}」的編譯被 GitHub Actions 的付款／額度設定擋住，這不是程式問題，先停下來。` +
          '\n處理好之後按任務卡上的「重試」再接著編譯。' +
          (outcome.run?.html_url ? '\nGitHub Actions：' + outcome.run.html_url : '');
        patchCeoTask(taskId, {
          status: 'failed',
          phase: 'GitHub 額度擋住編譯',
          error: (outcome.error || 'GitHub Actions 被付款／額度擋住') + (outcome.log ? '\n\n' + outcome.log.slice(-800) : ''),
        });
        addCeoMessage({ role: 'assistant', text: msg, kind: 'error', taskId });
        logTask(taskId, 'error', 'GitHub 額度／付款擋住編譯');
        await notifyDone('CEO 任務停止', 'GitHub 額度擋住編譯，需要你看一下。');
        return;
      }
      await executeTask(
        ctx,
        (outcome.prompt || '請繼續修正編譯錯誤。') +
          '\n\n（這是接續上次被中斷的任務，需求是：' +
          fresh.requirement +
          '）' +
          planNote,
        false,
      );
      return;
    }
    if (fresh.plan) {
      await executeTask(ctx, initialExecPrompt(ctx, fresh.requirement, 0, fresh.plan), false);
    } else {
      await executeTask(
        ctx,
        `【使用者需求】\n${fresh.requirement}\n\n（這是接續上次被中斷的任務，請先看 GitHub 上目前最新程式碼與最近一次 Actions 結果，從現況繼續完成並 commit 推上 GitHub。）\n`,
        false,
      );
    }
  } catch (e) {
    await handleTaskError(taskId, e, true);
  } finally {
    finishRun();
  }
}

/** 任務卡上的「重試」：修錯次數與上次錯誤特徵歸零，從目前的進度再跑一次 */
async function retryCeoTaskLocked(taskId: string, input: CeoRunInput): Promise<void> {
  if (getCeoState().busy) {
    addCeoMessage({ role: 'assistant', text: '上一個任務還在跑，請稍等或先按停止。', kind: 'note', taskId });
    return;
  }
  const task = getCeoTask(taskId);
  if (!task) return;
  if (task.kind === 'app') {
    const conn = await loadGhConn();
    if (!conn.token) {
      addCeoMessage({ role: 'assistant', text: '還沒有 GitHub token，請先到「設定 → GitHub」分頁貼上。', kind: 'error', taskId });
      return;
    }
  }
  patchCeoTask(taskId, {
    attempts: 0,
    lastFingerprint: undefined,
    sameErrorStreak: undefined,
    error: undefined,
    phase: '重新嘗試…',
  });
  logTask(taskId, 'retry', '使用者按了重試：修錯次數歸零，重新開始');
  await resumeCeoTaskLocked(taskId, input);
}

/** 舊的停止／失敗卡片按「重新接手」：沿用原本需求與同一個 repo 開一個乾淨的新任務，從 GitHub 現況繼續 */
async function takeoverCeoTaskLocked(taskId: string, input: CeoRunInput, forcedKeyId = ''): Promise<void> {
  if (getCeoState().busy) {
    addCeoMessage({ role: 'assistant', text: '上一個任務還在跑，請稍等或先按停止。', kind: 'note', taskId });
    return;
  }
  const old = getCeoTask(taskId);
  if (!old) return;
  const choice = forcedKeyId ? 'key:' + forcedKeyId : effectiveChoice(getCeoState().modelChoice, input.keys);
  const forcedKey = forcedKeyId ? input.keys.find((k) => k.id === forcedKeyId && usableKeys([k]).length > 0) : undefined;
  if (forcedKeyId && !forcedKey) {
    addCeoMessage({ role: 'assistant', text: '指定的模型金鑰還沒填好（key、baseUrl、model 都要有），請換一顆模型或先到「設定」補齊。', kind: 'error', taskId });
    return;
  }
  const forcedLabel = forcedKey ? forcedKey.label || forcedKey.model : '';
  const usable = usableKeys(input.keys);
  if (usable.length === 0) {
    addCeoMessage({ role: 'assistant', text: '還沒有可用的雲端模型金鑰，請先到「設定」新增一組。', kind: 'error', taskId });
    return;
  }
  const images: string[] = input.images?.length ? input.images : old.images ?? [];
  const docsText = input.docsText || old.docsText || '';
  const history = conversationHistory();

  if (old.kind === 'app') {
    const conn = await loadGhConn();
    if (!conn.token) {
      addCeoMessage({ role: 'assistant', text: '還沒有 GitHub token，請先到「設定 → GitHub」分頁貼上。', kind: 'error', taskId });
      return;
    }
    let login = await resolveGhLogin(conn.token, conn.login, old.repo.split('/')[0] || '');
    let repo = old.repo || '';
    if (!repo && old.newRepoName && login) repo = login + '/' + old.newRepoName;
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
      addCeoMessage({
        role: 'assistant',
        text: '這筆舊任務沒有記錄可用的 GitHub repo，請直接告訴我「繼續完成 QuickBook 記帳 App，repo 是 owner/repo」，我開新任務接手。',
        kind: 'error',
        taskId,
      });
      return;
    }
    const task: CeoTask = {
      ...old,
      title: old.title,
      groupId: old.groupId || getCeoState().activeGroupId,
      repo,
      status: 'running',
      planStatus: 'approved',
      phase: '重新接手…',
      newApp: false,
      newRepoName: undefined,
      attempts: 0,
      lastFingerprint: undefined,
      sameErrorStreak: undefined,
      error: undefined,
      summary: undefined,
      buildStatus: undefined,
      apkUrl: undefined,
      apkName: undefined,
      runId: undefined,
      runUrl: undefined,
      runNumber: undefined,
      releaseUrl: undefined,
      modelSwitches: 0,
      modelsUsed: forcedKeyId ? [forcedLabel] : old.modelsUsed,
      logs: [],
      usage: { calls: 0, tokens: 0, chars: 0 },
      updatedAt: Date.now(),
      ...(images.length ? { images: images.slice() } : {}),
      ...(docsText ? { docsText } : {}),
      ...(old.docNames?.length ? { docNames: old.docNames.slice() } : {}),
      model: forcedKeyId ? forcedLabel : undefined,
    };
    await clearCeoCheckpoint(old.id);
    upsertCeoTask(task);
    logTask(
      task.id,
      'plan',
      `使用者按「${forcedKeyId ? '換模型重試' : '重新接手'}」：沿用 ${repo} 與原需求，更新同一張建置卡` +
        (forcedKeyId ? `，改用模型：${forcedLabel}` : ''),
    );
    addCeoMessage({
      role: 'assistant',
      text: forcedKeyId
        ? `好，改用「${forcedLabel}」接手「${repo}」，從目前的程式碼與錯誤接著修，不從零重寫。`
        : `好，沿用「${repo}」目前的程式碼重新接手，不從零重寫；進度會直接更新在這張建置卡。`,
      kind: 'note',
      taskId: task.id,
    });
    try {
      const signal = await beginRun(task.id, '重新接手…');
      const ctx = await initRepoCtx(task, conn.token, login, input.keys, input.settings, choice, images, docsText, signal);
      ctx.mode = 'exec';
      ctx.systemPrompt = buildSystemPrompt(ctx);
      prependHistory(ctx, history);
      activeCtx = ctx;
      const oldSummary = [
        `【原本的任務】${old.title}`,
        old.error ? `【上次停止原因】${old.error.slice(0, 500)}` : '',
        old.commitSha ? `【最後記錄的 commit】${old.commitSha}` : '',
        old.runUrl ? `【最後的 GitHub Actions】${old.runUrl}` : '',
      ]
        .filter(Boolean)
        .join('\n');
      const prompt =
        `【使用者需求】\n${old.requirement}\n\n` +
        (oldSummary ? oldSummary + '\n\n' : '') +
        `這是重新接手既有 repo「${repo}」的任務：\n` +
        '1. 先讀 GitHub 上目前最新的程式碼，以及最近一次 GitHub Actions 編譯結果／錯誤紀錄（check_run、read_run_log 或 list_files／read_file），從現況接著修。\n' +
        '2. 不要重新建立 repo、不要從零重寫，也不要把已經寫好的畫面與資料層刪掉。\n' +
        '3. 把尚未修完的編譯錯誤修好，commit 推上去，等 GitHub Actions 編譯成功；成功後用 finish 總結給使用者。' +
        (forcedKeyId
          ? `\n4. 這個任務原本的模型（${old.model || '前一顆模型'}）已經試過幾輪仍修不好，現在換成你（${forcedLabel}）接手。請重新讀完整個失敗的檔案確認 API、import 與型別，不要照抄前一個模型的改法。`
          : '');
      await executeTask(ctx, prompt, false);
    } catch (e) {
      await handleTaskError(task.id, e, true);
    } finally {
      finishRun();
    }
    return;
  }

  // 助理任務的重新接手
  if (usable.length === 0) {
    addCeoMessage({ role: 'assistant', text: '這個舊任務需要雲端模型金鑰才能接手，請先到「設定」新增一組。', kind: 'error', taskId });
    return;
  }
  const task: CeoTask = {
    ...old,
    title: old.title,
    groupId: old.groupId || getCeoState().activeGroupId,
    status: 'running',
    phase: '重新接手…',
    planNeeded: false,
    plan: undefined,
    planStatus: undefined,
    newApp: undefined,
    newRepoName: undefined,
    error: undefined,
    summary: undefined,
    logs: [],
    usage: { calls: 0, tokens: 0, chars: 0 },
    updatedAt: Date.now(),
    ...(images.length ? { images: images.slice() } : {}),
    ...(docsText ? { docsText } : {}),
  };
  await clearCeoCheckpoint(old.id);
  upsertCeoTask(task);
  logTask(task.id, 'plan', '使用者按「重新接手」：更新原本的助理任務卡');
  try {
    const signal = await beginRun(task.id, '重新接手…');
    const ctx = await initAssistantCtx(task, input.keys, input.settings, choice, images, docsText, signal);
    ctx.mode = 'assistant';
    ctx.systemPrompt = buildSystemPrompt(ctx);
    prependHistory(ctx, history);
    activeCtx = ctx;
    await executeTask(
      ctx,
      assistantStartPrompt(old.requirement + '\n\n（這是重新接手先前中斷的任務，請直接完成並回覆結果。）', images.length),
      images.length > 0,
    );
  } catch (e) {
    await handleTaskError(task.id, e, true);
  } finally {
    finishRun();
  }
}

/** 還原 repo 到上一次編譯成功的穩定版（用新 commit 還原，不改歷史），並重新編譯 */
async function revertCeoToStableLocked(taskId: string, input: CeoRunInput): Promise<void> {
  if (getCeoState().busy) {
    addCeoMessage({ role: 'assistant', text: '上一個任務還在跑，請稍等或先按停止。', kind: 'note' });
    return;
  }
  const task = getCeoTask(taskId);
  if (!task) return;
  const conn = await loadGhConn();
  if (!conn.token) {
    addCeoMessage({ role: 'assistant', text: '還沒有 GitHub token，請先到「設定 → GitHub」分頁貼上。', kind: 'error' });
    return;
  }
  const mem = await getRepoMemory(task.repo);
  if (!mem?.stableSha) {
    addCeoMessage({
      role: 'assistant',
      text: '這個 repo 還沒有上次穩定版的紀錄（第一次編譯成功後才會記下來）。',
      kind: 'error',
      taskId,
    });
    return;
  }
  const targetSha = mem.stableSha;
  await clearCeoCheckpoint(taskId);
  patchCeoTask(taskId, { status: 'running', phase: '還原到上次穩定版…', error: undefined });
  logTask(taskId, 'revert', '開始還原到上次穩定版 ' + targetSha.slice(0, 7));
  let revertCtx: RunCtx | null = null;
  try {
    const signal = await beginRun(taskId, '還原到上次穩定版…');
    const fresh = getCeoTask(taskId) || task;
    const choice = effectiveChoice(getCeoState().modelChoice, input.keys);
    const ctx = await initRepoCtx(fresh, conn.token, conn.login, input.keys, input.settings, choice, [], input.docsText || '', signal);
    revertCtx = ctx;
    ctx.mode = 'exec';
    ctx.systemPrompt = buildSystemPrompt(ctx);
    activeCtx = ctx;
    stageOf(ctx, '建立還原 commit…');
    await ensureRepoPublicForBuild(ctx);
    const msg = `還原到上次穩定版 ${targetSha.slice(0, 7)}`;
    const r = await revertToTree(ctx.token, ctx.owner, ctx.repo, ctx.branch, targetSha, msg);
    ctx.headSha = r.commit;
    const url = `https://github.com/${ctx.owner}/${ctx.repo}/commit/${r.commit}`;
    let detail: GhCommitDetail | null = null;
    try {
      detail = await getCommitDetail(ctx.token, ctx.owner, ctx.repo, r.commit);
    } catch {
      detail = null;
    }
    recordCommitInfo(ctx, r.commit, msg, url, detail, 0);
    patchCeoTask(taskId, { commitSha: r.commit, commitUrl: url, phase: '等待 GitHub Actions 開始' });
    ctx.task = { ...ctx.task, commitSha: r.commit, commitUrl: url };
    logTask(taskId, 'commit', `已建立還原 commit ${r.commit.slice(0, 7)}`);
    let outcome: BuildOutcome;
    try {
      outcome = await buildAndWait(ctx, r.commit);
    } finally {
      await restoreRepoVisibility(ctx);
      ctx.autoPublicTried = false;
    }
    if (outcome.success) {
      const summary = `已還原到上次穩定版 ${targetSha.slice(0, 7)} 並重新編譯成功。`;
      patchCeoTask(taskId, {
        status: 'success',
        phase: '完成',
        summary,
        elapsedMs: Date.now() - ctx.task.createdAt,
      });
      addCeoMessage({ role: 'assistant', text: finalMessage(getCeoTask(taskId) || ctx.task, summary), kind: 'text', taskId });
      try {
        await rememberRepoSummary(task.repo, summary.slice(0, 400), r.commit, url);
      } catch {
        /* ignore */
      }
      logTask(taskId, 'success', '還原完成並編譯成功');
      void notifyDone('CEO 還原完成', '已還原到上次穩定版並編譯成功。').catch(() => undefined);
    } else {
      const failText = outcome.prompt || '還原後編譯失敗。';
      patchCeoTask(taskId, { status: 'failed', phase: '還原後編譯失敗', error: failText.slice(0, 500) });
      addCeoMessage({
        role: 'assistant',
        text: '還原 commit 推上去了，但重新編譯失敗：\n' + failText.slice(0, 800),
        kind: 'error',
        taskId,
      });
      logTask(taskId, 'error', '還原後編譯失敗');
    }
  } catch (e) {
    await handleTaskError(taskId, e, true);
  } finally {
    if (revertCtx) await restoreRepoVisibility(revertCtx);
    finishRun();
  }
}

async function handleTaskError(taskId: string, e: unknown, userFacing: boolean): Promise<void> {
  clearCeoStreaming();
  if (isAbort(e) || currentAbort?.signal.aborted) {
    const ctx = activeCtx;
    let canceledCi = false;
    if (ctx?.activeRunId && ctx.token && ctx.kind === 'app') {
      const runId = ctx.activeRunId;
      const ok = await cancelWorkflowRun(ctx.token, ctx.owner, ctx.repo, runId);
      if (ok) {
        canceledCi = true;
        logTask(taskId, 'stop', '已取消 GitHub Actions 編譯 #' + runId);
      }
    }
    if (isNative()) {
      try {
        await LocalModel.cancelVideo();
      } catch {
        /* ignore */
      }
    }
    try {
      stopLiveTranslate();
    } catch {
      /* ignore */
    }
    cancelTaskRecord(taskId, '已停止');
    patchCeoTask(taskId, { status: 'stopped', phase: '已停止', error: '' });
    logTask(taskId, 'stop', canceledCi ? '使用者停止，已取消編譯' : '使用者停止');
    if (userFacing) {
      addCeoMessage({
        role: 'assistant',
        text:
          '已停止。' +
          (canceledCi ? '正在跑的 GitHub Actions 編譯也幫你取消了。' : '') +
          '已經推上 GitHub 的 commit 會留著；要接著做可以按任務上的「繼續」。',
        kind: 'note',
        taskId,
      });
    }
    await cleanupKeepAlive();
    return;
  }
  const msg = e instanceof Error ? e.message : String(e);
  failTaskRecord(taskId, e, '執行失敗');
  patchCeoTask(taskId, { status: 'failed', phase: '執行失敗', error: msg.slice(0, 800) });
  logTask(taskId, 'error', '失敗：' + msg.slice(0, 200));
  addCeoMessage({ role: 'assistant', text: '任務中斷：' + msg, kind: 'error', taskId });
  await notifyDone('CEO 任務失敗', msg.slice(0, 80));
  await cleanupKeepAlive();
}

/** 頁面打開時確認狀態已從手機儲存載入 */
export async function ensureCeoHydrated(): Promise<void> {
  await hydrateCeo();
  void recoverPendingRepoRestores().catch(() => undefined);
  // TaskMachine：上一輪還在跑就被關掉的任務標 interrupted，並提示可按「繼續」續跑
  const activeId = getCeoState().busy ? getCeoState().activeTaskId : '';
  const stale = markStaleRunningInterrupted(activeId ? [activeId] : []);
  for (const rec of stale) {
    if (rec.kind !== 'ceo') continue;
    const task = getCeoTask(rec.id);
    if (!task) continue;
    logTask(rec.id, 'stop', '上次執行中 App 被關掉，任務已標記中斷，進度已保留');
    addCeoMessage({
      role: 'assistant',
      text: '上次任務「' + (task.title || rec.label || '未命名') + '」執行到一半 App 被關掉了，進度已保留。按任務上的「繼續」可以接著做。',
      kind: 'note',
      taskId: rec.id,
    });
  }
}

// ---------------------------------------------------------------------------
// 對外入口：先同步上鎖（使用者連按兩下或送出途中按核准，第二次直接擋掉或排隊）
// ---------------------------------------------------------------------------

function tryBeginRun(): string | null {
  if (runLock > 0) {
    if (!getCeoState().busy && Date.now() - runLockAt > 60000) {
      runLock = 0; runLockOwner = '';
    } else {
      return null;
    }
  }
  runLock = 1;
  runLockAt = Date.now();
  runLockOwner = 'run_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  return runLockOwner;
}

function endRunLock(owner?: string): void {
  if (owner && runLockOwner && owner !== runLockOwner) return; // 不是自己的鎖不釋放
  runLock = Math.max(0, runLock - 1);
  if (runLock === 0) { runLockAt = 0; runLockOwner = ''; }
}

export async function sendCeoMessage(text: string, input: CeoRunInput): Promise<void> {
  lastRunInput = input;
  const firstText = text.trim();
  if (!firstText) return;
  if (getCeoState().busy) {
    // 只排隊，不先寫進對話：輪到它時會正式記一則使用者訊息，避免重複兩次
    enqueueCeoMessage({ text: firstText, images: input.images, docsText: input.docsText, docNames: input.docNames, mode: input.mode });
    return;
  }
  const lockOwner = tryBeginRun();
  if (!lockOwner) {
    enqueueCeoMessage({ text: firstText, images: input.images, docsText: input.docsText, docNames: input.docNames, mode: input.mode });
    window.setTimeout(() => { void pumpQueue().catch(() => undefined); }, 60);
    return;
  }
  try {
    await sendCeoMessageLocked(firstText, input);
  } finally {
    endRunLock(lockOwner);
  }
}

/**
 * 排程任務觸發入口（v0.50.52，scheduleRuntime 呼叫）：把指令排進 CEO 佇列。
 * App 本次還沒跑過 CEO（沒有 lastRunInput）就自己載入金鑰與設定；
 * 忙碌中就排隊，閒置就立刻 pump。前景服務由 CEO 執行流程自己撐起。
 */
export async function runScheduledCeoTask(prompt: string, title: string): Promise<void> {
  const text = prompt.trim();
  if (!text) return;
  await ensureCeoHydrated();
  if (!lastRunInput) {
    const [keys, settings] = await Promise.all([loadKeys(), loadSettings()]);
    lastRunInput = { keys, settings };
  }
  addCeoMessage({
    role: 'assistant',
    text: '⏰ 排程任務「' + (title || text.slice(0, 40)) + '」已排進 CEO 佇列執行。',
    kind: 'note',
  });
  enqueueCeoMessage({ text });
  window.setTimeout(() => { void pumpQueue().catch(() => undefined); }, 60);
}

export async function approveCeoPlan(taskId: string, input: CeoRunInput): Promise<void> {
  lastRunInput = input;
  if (getCeoState().busy) {
    addCeoMessage({ role: 'assistant', text: '上一個任務還在跑，請稍等或先按停止。', kind: 'note' });
    return;
  }
  const lockOwner = tryBeginRun();
  if (!lockOwner) {
    addCeoMessage({ role: 'assistant', text: '上一個任務還在收尾，請等幾秒再按一次；如果一直沒反應，請把 App 關掉重開。', kind: 'note', taskId });
    return;
  }
  try {
    await approveCeoPlanLocked(taskId, input);
  } finally {
    endRunLock(lockOwner);
  }
}

export async function reviseCeoPlan(taskId: string, feedback: string, input: CeoRunInput): Promise<void> {
  lastRunInput = input;
  if (getCeoState().busy) {
    addCeoMessage({ role: 'assistant', text: '還在處理中，請稍等或先按停止。', kind: 'note' });
    return;
  }
  const lockOwner = tryBeginRun();
  if (!lockOwner) {
    addCeoMessage({ role: 'assistant', text: '上一個任務還在收尾，請等幾秒再試；如果一直沒反應，請把 App 關掉重開。', kind: 'note', taskId });
    return;
  }
  try {
    await reviseCeoPlanLocked(taskId, feedback, input);
  } finally {
    endRunLock(lockOwner);
  }
}

export async function resumeCeoTask(taskId: string, input: CeoRunInput): Promise<void> {
  lastRunInput = input;
  if (getCeoState().busy) {
    addCeoMessage({ role: 'assistant', text: '上一個任務還在跑，請稍等或先按停止。', kind: 'note', taskId });
    return;
  }
  const lockOwner = tryBeginRun();
  if (!lockOwner) {
    addCeoMessage({ role: 'assistant', text: '上一個任務還在收尾，請等幾秒再按一次；如果一直沒反應，請把 App 關掉重開再按「繼續」。', kind: 'note', taskId });
    return;
  }
  try {
    await resumeCeoTaskLocked(taskId, input);
  } finally {
    endRunLock(lockOwner);
  }
}

export async function retryCeoTask(taskId: string, input: CeoRunInput): Promise<void> {
  lastRunInput = input;
  if (getCeoState().busy) {
    addCeoMessage({ role: 'assistant', text: '上一個任務還在跑，請稍等或先按停止。', kind: 'note', taskId });
    return;
  }
  const lockOwner = tryBeginRun();
  if (!lockOwner) {
    addCeoMessage({ role: 'assistant', text: '上一個任務還在收尾，請等幾秒再按一次；如果一直沒反應，請把 App 關掉重開。', kind: 'note', taskId });
    return;
  }
  try {
    await retryCeoTaskLocked(taskId, input);
  } finally {
    endRunLock(lockOwner);
  }
}

export async function takeoverCeoTask(taskId: string, input: CeoRunInput): Promise<void> {
  lastRunInput = input;
  if (getCeoState().busy) {
    addCeoMessage({ role: 'assistant', text: '上一個任務還在跑，請稍等或先按停止。', kind: 'note', taskId });
    return;
  }
  const lockOwner = tryBeginRun();
  if (!lockOwner) {
    addCeoMessage({ role: 'assistant', text: '上一個任務還在收尾，請等幾秒再按一次；如果一直沒反應，請把 App 關掉重開。', kind: 'note', taskId });
    return;
  }
  try {
    await takeoverCeoTaskLocked(taskId, input);
  } finally {
    endRunLock(lockOwner);
  }
}

/** 任務卡上的「換模型重試」：用指定的金鑰從目前進度接手重做，不改原本手動選的模型設定 */
export async function switchModelRetryCeoTask(taskId: string, keyId: string, input: CeoRunInput): Promise<void> {
  lastRunInput = input;
  if (getCeoState().busy) {
    addCeoMessage({ role: 'assistant', text: '上一個任務還在跑，請稍等或先按停止。', kind: 'note', taskId });
    return;
  }
  const lockOwner = tryBeginRun();
  if (!lockOwner) {
    addCeoMessage({ role: 'assistant', text: '上一個任務還在收尾，請等幾秒再按一次；如果一直沒反應，請把 App 關掉重開。', kind: 'note', taskId });
    return;
  }
  try {
    await takeoverCeoTaskLocked(taskId, input, keyId);
  } finally {
    endRunLock(lockOwner);
  }
}

export async function revertCeoToStable(taskId: string, input: CeoRunInput): Promise<void> {
  lastRunInput = input;
  if (getCeoState().busy) {
    addCeoMessage({ role: 'assistant', text: '上一個任務還在跑，請稍等或先按停止。', kind: 'note' });
    return;
  }
  const lockOwner = tryBeginRun();
  if (!lockOwner) {
    addCeoMessage({ role: 'assistant', text: '上一個任務還在收尾，請等幾秒再試。', kind: 'note', taskId });
    return;
  }
  try {
    await revertCeoToStableLocked(taskId, input);
  } finally {
    endRunLock(lockOwner);
  }
}

/** App 重開後佇列還在：使用者按「繼續送出」時帶著目前的金鑰與設定把佇列跑完 */
export async function resumeCeoQueue(input: CeoRunInput): Promise<void> {
  lastRunInput = input;
  if (getCeoState().busy) return;
  if (runLock > 0) {
    addCeoMessage({ role: 'assistant', text: '上一個任務還在收尾，請稍後再按一次「繼續送出」。', kind: 'note' });
    return;
  }
  await pumpQueue();
}

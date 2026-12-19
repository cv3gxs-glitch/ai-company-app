// 真平行子代理執行層（v0.50.80）：spawn_parallel 工具的實際派工。
// 純邏輯（驗證／上限／供應商去重／平行執行器）在 parallelCore.ts；
// 這裡負責：ModelRouter 排名挑不同供應商的模型、TaskMachine 登記
// （父任務＋每個子任務）、用量護欄（計入 CEO 任務的呼叫／token 上限）、
// UI 進度狀態行、取消傳播（使用者停 CEO 任務時子任務一起停）。
import { chat } from './llm';
import { isCodingOnlyKey, isNonTextKey, keyVision, type AppSettings, type KeyEntry } from './store';
import { capabilityPriorForModel, estimatePromptTokens, rankCandidates } from './modelRouter';
import { modelStats, modelStatsKey } from './perf';
import { runCloudScript } from './cloudScript';
import { cancelTaskRecord, failTaskRecord, startTaskRecord, succeedTaskRecord } from './taskMachine';
import { recordDiag } from './diagnostics';
import { makeAbortError } from './appError';
import { isRoutableKey } from './paidModelCore';
import {
  assignParallelModels,
  formatParallelResults,
  runParallelSubtasks,
  validateParallelArgs,
  type ParallelSubtask,
} from './parallelCore';

export interface ParallelCtx {
  settings: AppSettings;
  keys: KeyEntry[];
  signal?: AbortSignal;
  stage: (text: string) => void;
  taskId?: string;
  onUsage?: (calls: number, tokens: number) => void;
  usageSnapshot?: () => { calls: number; tokens: number; maxCalls: number; maxTokens: number };
  ceoMode?: () => string;
}

export interface SpawnParallelResult {
  text: string;
  /** 成功子任務的合併輸出（存成 CEO 產物，之後可用 from_artifact 引用） */
  artifactText?: string;
}

/** 同一 CEO 任務同時只能有一批平行子任務在跑（防巢狀／重入派工） */
const activeSpawns = new Set<string>();

const SUBAGENT_SYSTEM =
  '你是 AI智能公司 CEO 派出的子代理，只負責完成下面這一件子任務。' +
  '你看不到 CEO 與使用者的對話，也沒有任何工具，不能再派子任務、不能要求補充資料；' +
  '資料不足時就用 prompt 裡給的資訊做到最好，並明確標出不確定的地方，不要編造。' +
  '直接給結果，不要寒暄、不要複述任務；用繁體中文（台灣用語），除非子任務要求其他語言或格式。';

/** 依 ModelRouter 排名＋供應商去重，把可用金鑰分配給模型子任務 */
function assignKeys(ctx: ParallelCtx, modelSubs: ParallelSubtask[]): Array<KeyEntry | null> {
  const usable = ctx.keys.filter(
    (k) => isRoutableKey(k) && !isCodingOnlyKey(k) && !isNonTextKey(k),
  );
  if (!usable.length) return modelSubs.map(() => null);
  const brainOrder = ctx.settings.brainOrder ?? [];
  const maxPromptTokens = Math.max(...modelSubs.map((s) => estimatePromptTokens(s.prompt, s.system)));
  const maxReserved = Math.max(...modelSubs.map((s) => s.maxTokens));
  const ranked = rankCandidates(
    usable.map((k, i) => ({
      id: k.id,
      provider: k.provider,
      model: k.model,
      label: k.label,
      vision: keyVision(k),
      priority: brainOrder.includes(k.id) ? brainOrder.indexOf(k.id) : brainOrder.length + i,
      reserve: k.roster === 'reserve',
      paidIsolated: !!k.paidIsolated,
        quarantine: !!k.quarantine,
      demoted: !!k.demoted,
      capabilityScore: capabilityPriorForModel(k.provider, k.model),
      stats: modelStats(modelStatsKey(k.provider, k.model), k.label || k.model),
    })),
    { kind: 'general', estimatedPromptTokens: maxPromptTokens, reservedOutputTokens: maxReserved },
    { preference: ctx.settings.routingPreference },
  );
  // eligible 優先；無 eligible 時 fallback 只用備援庫（reserve），不硬試冷卻/用途不符/付費
  const eligible = ranked.filter((r) => r.eligible);
  const reserveOnly = ranked.filter((r) => r.candidate.reserve && !r.candidate.paidIsolated && !r.inCooldown);
  const pool = (eligible.length ? eligible : reserveOnly).map((r) => {
    const key = usable.find((k) => k.id === r.candidate.id) as KeyEntry;
    return { id: key.id, provider: key.provider, label: key.label, model: key.model, key };
  });
  return assignParallelModels(pool, modelSubs.length, modelSubs.map((s) => s.modelHint || undefined)).map(
    (c) => c?.key ?? null,
  );
}

export async function runSpawnParallel(
  args: Record<string, unknown>,
  ctx: ParallelCtx,
): Promise<SpawnParallelResult> {
  const validated = validateParallelArgs(args || {});
  if (!validated.ok) return { text: 'spawn_parallel：' + validated.error };
  const { subtasks, timeoutMs, dropped, deduped } = validated;

  // 規劃階段只能派模型子任務查資料；腳本子任務等同 run_cloud_script，
  // 規劃核准前不能跑（與 planBlockedWrite 一致）。
  if (ctx.ceoMode?.() === 'plan' && subtasks.some((s) => s.kind === 'script')) {
    return {
      text: 'spawn_parallel：規劃階段不能派腳本子任務（等計畫核准後再跑）；規劃時可以派模型子任務平行查資料。',
    };
  }

  const spawnKey = ctx.taskId || 'ceo';
  if (activeSpawns.has(spawnKey)) {
    return { text: 'spawn_parallel：已有一批平行子任務在跑，不能巢狀派工；等這批回來再派下一批。' };
  }

  const modelSubs = subtasks.filter((s) => s.kind === 'model');
  const assigned = assignKeys(ctx, modelSubs);
  if (modelSubs.length && assigned.every((k) => !k)) {
    return { text: 'spawn_parallel：目前沒有可用的雲端金鑰，模型子任務派不出去。請先在設定頁新增金鑰。' };
  }
  const keyByIndex = new Map<number, KeyEntry | null>();
  modelSubs.forEach((s, i) => keyByIndex.set(s.index, assigned[i]));

  // 用量護欄預檢：這批派下去會超過 CEO 任務的呼叫／token 上限就先擋，
  // 不要派到一半才被 execute 迴圈停掉。
  const estimatedTokens = modelSubs.reduce(
    (n, s) => n + estimatePromptTokens(s.prompt, SUBAGENT_SYSTEM + s.system) + s.maxTokens,
    0,
  );
  const usage = ctx.usageSnapshot?.();
  if (usage) {
    if (usage.calls + modelSubs.length > usage.maxCalls) {
      return {
        text:
          'spawn_parallel：這個任務已呼叫模型 ' + usage.calls + ' 次，再派 ' + modelSubs.length +
          ' 個子任務會超過上限 ' + usage.maxCalls + ' 次。請先綜合現有結果收尾，或把任務拆小再送。',
      };
    }
    if (usage.tokens + estimatedTokens > usage.maxTokens) {
      return {
        text:
          'spawn_parallel：這個任務已用約 ' + Math.round(usage.tokens / 1000) + 'k tokens，' +
          '這批子任務估計再用約 ' + Math.round(estimatedTokens / 1000) + 'k，會超過上限。請先收尾或縮小子任務。',
      };
    }
  }

  // TaskMachine：父任務＋每個子任務各一筆，App 被殺重開看得出中斷在哪
  const parentId =
    'parallel-' + (ctx.taskId || 'ceo') + '-' + Date.now().toString(36) +
    '-' + Math.floor(Math.random() * 46656).toString(36);
  startTaskRecord({
    id: parentId,
    kind: 'ceo',
    label: '平行子任務 x' + subtasks.length + '：' + subtasks.map((s) => s.label).join('、'),
    step: '派工中',
    resumeRef: ctx.taskId ? 'ceo:' + ctx.taskId : undefined,
  });
  for (const s of subtasks) {
    startTaskRecord({
      id: parentId + '-' + s.index,
      kind: s.kind === 'script' ? 'script' : 'ceo',
      label: '子任務：' + s.label,
      step: '執行中',
      resumeRef: parentId,
    });
  }

  // UI 進度狀態行：一行看全部子任務狀態（CEO 聊天的 stage 區）
  const statusIcon: Record<string, string> = {
    started: '執行中',
    ok: '完成',
    failed: '失敗',
    timeout: '逾時',
    cancelled: '已取消',
  };
  const states = subtasks.map((s) => s.label + '：等待');
  const renderStage = () => ctx.stage('平行子任務 ' + subtasks.length + ' 個同時跑｜' + states.join('；'));
  renderStage();

  activeSpawns.add(spawnKey);
  let usageCounted = false;
  try {
    const summary = await runParallelSubtasks(
      subtasks,
      async (subtask, signal) => {
        if (subtask.kind === 'script') {
          const r = await runCloudScript(
            {
              language: subtask.language,
              script: subtask.script,
              timeout_seconds: Math.max(15, Math.floor(timeoutMs / 1000) - 30),
            },
            {
              signal,
              stage: (t) => {
                states[subtask.index] = subtask.label + '：' + t.replace(/…$/, '');
                renderStage();
              },
            },
          );
          if (!r.ok) throw new Error(r.text.replace(/^run_cloud_script：/, ''));
          return { text: r.output || r.text, tokens: 0, executorLabel: '雲端腳本（' + subtask.language + '）' };
        }
        const key = keyByIndex.get(subtask.index);
        if (!key) throw new Error('沒有可用的雲端金鑰分配給這個子任務');
        const promptTokens = estimatePromptTokens(subtask.prompt, SUBAGENT_SYSTEM + subtask.system);
        const res = await chat(key, [{ role: 'user', content: subtask.prompt }], {
          systemPrompt: SUBAGENT_SYSTEM + (subtask.system ? '\n子任務格式要求：' + subtask.system : ''),
          maxTokens: subtask.maxTokens,
          signal,
          taskKind: 'general',
        });
        return {
          text: res.text,
          tokens: promptTokens + (res.tokens ?? estimatePromptTokens(res.text)),
          executorLabel: (key.label || key.model) + '（' + key.provider + '）',
        };
      },
      {
        signal: ctx.signal,
        timeoutMs,
        onProgress: (e) => {
          states[e.index] = e.label + '：' + (statusIcon[e.status] || e.status);
          renderStage();
        },
      },
    );

    // 用量計入 CEO 任務護欄（取消時已派出的呼叫也算，只計一次）
    if (!usageCounted) { usageCounted = true; ctx.onUsage?.(summary.modelCalls, summary.totalTokens); }

    for (const r of summary.results) {
      const id = parentId + '-' + r.index;
      if (r.status === 'ok') succeedTaskRecord(id, '完成（' + Math.round(r.elapsedMs / 1000) + ' 秒）');
      else if (r.status === 'cancelled') cancelTaskRecord(id, '使用者取消');
      else failTaskRecord(id, r.error || r.status, r.status === 'timeout' ? '逾時' : '失敗');
    }
    if (summary.cancelled) {
      cancelTaskRecord(parentId, '使用者取消');
      recordDiag({
        category: 'tool',
        source: 'ceo.parallel',
        message: '平行子任務被使用者取消（' + summary.okCount + '/' + subtasks.length + ' 已完成）',
      });
      throw makeAbortError();
    }
    if (summary.okCount === 0) failTaskRecord(parentId, '全部子任務未成功', '全部未成功');
    else succeedTaskRecord(parentId, '成功 ' + summary.okCount + '/' + subtasks.length);
    recordDiag({
      category: 'tool',
      source: 'ceo.parallel',
      message:
        '平行子任務 ' + subtasks.length + ' 個：成功 ' + summary.okCount +
        '、牆鐘 ' + Math.round(summary.wallMs / 1000) + 's、依序約 ' +
        Math.round(summary.sumMs / 1000) + 's、省約 ' + Math.round(summary.savedMs / 1000) +
        's、模型呼叫 ' + summary.modelCalls + ' 次、約 ' + summary.totalTokens + ' tokens',
    });
    ctx.stage(
      '平行子任務完成：成功 ' + summary.okCount + '/' + subtasks.length +
      '，牆鐘 ' + (summary.wallMs / 1000).toFixed(1) + 's（省約 ' + (summary.savedMs / 1000).toFixed(1) + 's）',
    );
    const text = formatParallelResults(summary, { dropped, deduped });
    const artifactText = summary.results
      .filter((r) => r.status === 'ok')
      .map((r) => '[子任務 ' + (r.index + 1) + ' | ' + r.label + ']\n' + r.text)
      .join('\n\n');
    return { text, artifactText: artifactText || undefined };
  } catch (e) {
    if (!usageCounted && modelSubs.length) ctx.onUsage?.(modelSubs.length, estimatedTokens);
    throw e;
  } finally {
    activeSpawns.delete(spawnKey);
  }
}

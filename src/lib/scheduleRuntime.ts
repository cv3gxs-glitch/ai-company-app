// 排程執行層（v0.50.52）：App 啟動時初始化一次。
// - 把排程同步給原生鬧鐘（Android），之後每次排程變動自動再同步。
// - 原生觸發事件（App 開著或背景前景服務活著時）：提醒浮現在 CEO 對話；
//   排程任務排進 CEO 佇列執行並登記 TaskMachine。
// - App 關著時觸發的：原生端累積 pending fires，開啟時浮現；
//   排程任務若錯過超過 MISSED_TASK_WINDOW 就只浮現不自動跑（避免半夜的任務早上突然開跑），
//   窗內則照常排進 CEO 佇列。
// - 沒有原生鬧鐘（iOS／網頁）：每 30 秒檢查到期，錯過的下次開啟浮現。
// ceoAgent 用 dynamic import，避免與工具層循環相依。

import { recordDiag } from './diagnostics';
import {
  clearScheduleMissed,
  collectDueSchedules,
  collectMissedSchedules,
  getSchedule,
  markScheduleFired,
  onSchedulesChanged,
  type ScheduleRecord,
} from './scheduleStore';
import {
  drainPendingFires,
  hasNativeAlarms,
  launchScheduleId,
  onNativeScheduleFired,
  syncNativeSchedules,
  type PendingFire,
} from './scheduleNative';
import { createTaskRecord, transitionTask } from './taskMachine';
import { addCeoMessage, hydrateCeo } from './ceoStore';

/** 排程任務錯過多久就不自動補跑（只浮現通知使用者） */
const MISSED_TASK_WINDOW_MS = 2 * 60 * 60 * 1000;
/** 夜間整理錯過補跑窗（v0.50.56）：整理不挑時間，24 小時內開 App 就補跑 */
const MISSED_NIGHTLY_WINDOW_MS = 24 * 60 * 60 * 1000;
const TICK_MS = 30_000;

let initialized = false;
const handledFireKeys = new Set<string>();

function fireKey(id: string, firedAt: number): string {
  return id + '@' + Math.floor(firedAt / 60_000);
}

function openCeoTab(): void {
  try {
    window.dispatchEvent(new CustomEvent('ai-company:open-tab', { detail: 'ceo' }));
  } catch {
    /* ignore */
  }
}

async function surfaceReminder(title: string, missed: boolean, firedAt: number): Promise<void> {
  await hydrateCeo().catch(() => undefined);
  addCeoMessage({
    role: 'assistant',
    text:
      (missed ? '⏰ 錯過的提醒（原訂 ' + new Date(firedAt).toLocaleString() + '）：' : '⏰ 提醒：') +
      title,
    kind: 'note',
  });
}

async function runScheduledTask(rec: ScheduleRecord, firedAt: number, missed: boolean): Promise<void> {
  const taskRecordId = 'sched-run:' + rec.id + ':' + firedAt;
  createTaskRecord({
    id: taskRecordId,
    kind: 'ceo',
    label: '排程任務：' + rec.title,
    step: missed ? '錯過後補跑' : '排程觸發',
    resumeRef: 'schedule:' + rec.id,
  });
  transitionTask(taskRecordId, 'running', { step: '排進 CEO 佇列' });
  try {
    const agent = await import('./ceoAgent');
    await agent.runScheduledCeoTask(rec.prompt || rec.title, rec.title);
    // 佇列處理完成與否由 CEO 任務自己的 TaskMachine 紀錄追蹤；這筆記「已排入」
    transitionTask(taskRecordId, 'succeeded', { step: '已排進 CEO 佇列執行' });
  } catch (e) {
    transitionTask(taskRecordId, 'failed', { error: e, step: '排進 CEO 佇列失敗' });
    recordDiag({
      category: 'tool',
      source: 'scheduleRuntime.runTask',
      message: '排程任務排入 CEO 失敗：' + (e instanceof Error ? e.message : String(e)).slice(0, 160),
    });
    await surfaceReminder('排程任務「' + rec.title + '」沒能自動執行，請手動交代 CEO。', missed, firedAt);
  }
}

/** 處理一次觸發（原生事件、pending、或本機定時檢查共用） */
async function handleFire(fire: PendingFire): Promise<void> {
  const key = fireKey(fire.id, fire.firedAt);
  if (handledFireKeys.has(key)) return;
  handledFireKeys.add(key);
  const rec = getSchedule(fire.id);
  const title = rec?.title || fire.title.replace(/^排程任務：/, '');
  const kind = rec?.kind || fire.kind;
  if (rec) {
    // collectMissedSchedules 已推進過的不要重複標記
    if (rec.lastFiredAt !== fire.firedAt) markScheduleFired(rec.id, fire.firedAt, fire.missed);
    if (!fire.missed) clearScheduleMissed(rec.id);
  }
  if (kind === 'task' && rec) {
    const windowMs = rec.builtin === 'nightly' || rec.builtin === 'provider-scout' ? MISSED_NIGHTLY_WINDOW_MS : MISSED_TASK_WINDOW_MS;
    const tooLate = Date.now() - fire.firedAt > windowMs;
    if (tooLate) {
      await surfaceReminder(
        '排程任務「' + title + '」錯過太久沒有自動執行（原訂 ' +
          new Date(fire.firedAt).toLocaleString() + '），需要的話請手動交代 CEO。',
        true,
        fire.firedAt,
      );
      if (rec) clearScheduleMissed(rec.id);
      return;
    }
    if (rec.builtin === 'nightly') {
      // 夜間整理（v0.50.56）：本機輕量整理，不打擾使用者（不浮現開始訊息），
      // 報告隔天晨報附上或早上開 App 時浮現
      clearScheduleMissed(rec.id);
      try {
        const nightly = await import('./nightly');
        await nightly.runNightlyConsolidation(fire.firedAt, fire.missed);
      } catch {
        await surfaceReminder('夜間整理沒能完成，可到設定 → 夜間整理手動執行。', fire.missed, fire.firedAt);
      }
      return;
    }
    if (rec.builtin === 'provider-scout') {
      // 免費 API 供應商偵察（v0.50.67）：本機搜尋評估，有新候選才浮現
      clearScheduleMissed(rec.id);
      try {
        const scout = await import('./providerScout');
        await scout.runScheduledScout(fire.firedAt, fire.missed);
      } catch {
        await surfaceReminder('供應商偵察沒能完成，可到設定 → AI 模型手動搜尋。', fire.missed, fire.firedAt);
      }
      return;
    }
    await surfaceReminder('排程任務開始執行：「' + title + '」', fire.missed, fire.firedAt);
    if (rec) clearScheduleMissed(rec.id);
    if (rec.builtin) {
      // 每日簡報（晨報 v0.50.53；午間／晚間 v0.50.56）：組裝資料後排進 CEO 佇列
      try {
        const briefing = await import('./briefing');
        const bKind = briefing.briefingKindOfBuiltin(rec.builtin);
        if (bKind) await briefing.runBriefing(bKind, fire.firedAt, fire.missed);
      } catch {
        await surfaceReminder(title + '沒能自動產生，請手動交代 CEO。', fire.missed, fire.firedAt);
      }
      return;
    }
    await runScheduledTask(rec, fire.firedAt, fire.missed);
    return;
  }
  await surfaceReminder(title, fire.missed, fire.firedAt);
  if (rec) clearScheduleMissed(rec.id);
}

/** 本機定時檢查（iOS／網頁降級路徑；Android 有原生鬧鐘也順便兜底） */
function tick(): void {
  const now = Date.now();
  for (const rec of collectDueSchedules(now)) {
    void handleFire({
      id: rec.id,
      kind: rec.kind,
      title: rec.title,
      text: rec.prompt || rec.title,
      firedAt: rec.nextFireAt ?? now,
      missed: false,
    });
  }
}

export async function initScheduleRuntime(): Promise<void> {
  if (initialized) return;
  initialized = true;
  try {
    onSchedulesChanged(() => {
      void syncNativeSchedules();
    });
    onNativeScheduleFired((fire) => {
      void handleFire(fire);
    });
    // 先處理累積的觸發與錯過，再同步下一次鬧鐘
    const pending = await drainPendingFires();
    for (const fire of pending) await handleFire(fire);
    const missed = collectMissedSchedules();
    for (const rec of missed) {
      // pending 已處理過的不要重複浮現
      if (handledFireKeys.has(fireKey(rec.id, rec.lastMissedAt ?? 0))) {
        clearScheduleMissed(rec.id);
        continue;
      }
      await handleFire({
        id: rec.id,
        kind: rec.kind,
        title: rec.title,
        text: rec.prompt || rec.title,
        firedAt: rec.lastMissedAt ?? Date.now(),
        missed: true,
      });
    }
    // 簡報／夜間整理開關是事實來源：依它重建／移除內建排程（被手動刪掉也會補回）
    try {
      const briefing = await import('./briefing');
      briefing.syncAllBriefingSchedules();
    } catch {
      /* 簡報同步失敗不影響其他排程 */
    }
    try {
      const nightly = await import('./nightly');
      nightly.syncNightlySchedule();
      // 夜間整理錯過補跑：排程紀錄不存在時（剛更新／剛開啟）collectMissed 抓不到，
      // 用上次整理時間判定，24 小時內錯過就現在補跑（同日已跑過會自動跳過）
      const dueAt = nightly.missedNightlyDueAt(nightly.loadNightlyConfig(), Date.now());
      if (dueAt !== null) {
        await nightly.runNightlyConsolidation(dueAt, true).catch(() => null);
      }
      // 昨夜報告浮現（沒開晨報時；有晨報則由晨報附上並標記已浮現）
      await nightly.surfaceNightlyReportIfDue();
    } catch {
      /* 夜間整理同步失敗不影響其他排程 */
    }
    try {
      const scout = await import('./providerScout');
      scout.syncScoutSchedule();
    } catch {
      /* 偵察排程同步失敗不影響其他排程 */
    }
    try {
      const scout = await import('./providerScout');
      scout.syncScoutSchedule();
    } catch {
      /* 偵察排程同步失敗不影響其他排程 */
    }
    await syncNativeSchedules();
    // 點通知進來：切到 CEO 分頁看提醒／任務
    const launchId = await launchScheduleId();
    if (launchId) openCeoTab();
    if (!hasNativeAlarms()) {
      window.setInterval(tick, TICK_MS);
      tick();
    } else {
      // Android 兜底：原生事件漏接時（權限被關等）App 開著也能觸發
      window.setInterval(tick, TICK_MS);
    }
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible') return;
      void (async () => {
        const fires = await drainPendingFires();
        for (const fire of fires) await handleFire(fire);
        tick();
        await syncNativeSchedules();
      })();
    });
  } catch (e) {
    recordDiag({
      category: 'native',
      source: 'scheduleRuntime.init',
      message: '排程執行層初始化失敗：' + (e instanceof Error ? e.message : String(e)).slice(0, 160),
    });
  }
}

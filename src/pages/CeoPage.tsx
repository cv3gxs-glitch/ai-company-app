import { useEffect, useMemo, useRef, useState } from 'react';
import { sleep } from '../lib/util';
import { Browser } from '@capacitor/browser';
import { Share } from '@capacitor/share';
import { Icon } from '../components/icons';
import { Markdown } from '../components/Markdown';
import { apkUninstallNotice, downloadAndInstallApk } from '../lib/apk';
import { readImageDataUrl } from '../lib/image';
import { useStickToBottom } from '../lib/useStickToBottom';
import { useDragOrder } from '../lib/useDragOrder';
import { useDictation } from '../lib/useDictation';
import { t } from '../lib/i18n';
import { isNative, LocalModel, SystemSpeech } from '../lib/native';
import { getCommitDetail, getRepo, setRepoVisibility, type GhCommitDetail } from '../lib/githubBuild';
import { extractTextFromFile, isRichDocFile } from '../lib/extractText';
import { getModelNumber, getModelSetting } from '../lib/modelPrefs';
import { copyText, saveImage, shareAudio } from '../lib/save';
import { downloadReportFile, shareReportFile } from '../lib/reportStore';
import { displaySrc, toDataUrl } from '../lib/mediaStore';
import { pushBackHandler } from '../lib/backHandler';
import type { AppSettings, KeyEntry } from '../lib/store';
import { eligibleGeneralKeys } from '../lib/modelEligibilityCore';
import { loadVerifyStore } from '../lib/modelVerifyCore';
import {
  approveCeoPlan,
  cancelCeoTask,
  ensureCeoHydrated,
  resumeCeoQueue,
  resumeCeoTask,
  retryCeoTask,
  revertCeoToStable,
  reviseCeoPlan,
  sendCeoMessage,
  stopCeo,
  takeoverCeoTask,
  switchModelRetryCeoTask,
} from '../lib/ceoAgent';
import {
  addCeoGroup,
  addPendingRepoRestore,
  clearCeoChat,
  clearCeoQueue,
  deleteCeoGroup,
  deleteCeoMessage,
  deleteCeoTask,
  groupOf,
  loadGhConn,
  markCeoSeen,
  removeCeoQueued,
  removePendingRepoRestore,
  updatePendingRepoRestoreError,
  renameCeoGroup,
  setActiveCeoGroup,
  setCeoModelChoice,
  useCeoState,
  type CeoPlan,
  type CeoTask,
} from '../lib/ceoStore';

interface Props {
  keys: KeyEntry[];
  settings: AppSettings;
}

interface ApkState {
  busy: boolean;
  pct: number;
  msg: string;
}

interface PendingDoc {
  name: string;
  text: string;
  chars?: number;
}

interface DiffState {
  taskId: string;
  title: string;
  loading: boolean;
  err: string;
  detail: GhCommitDetail | null;
  commitUrl: string;
}

/** 從任務記錄的 repo（owner/名稱）拆出兩段；格式不對回 null */
function parseRepoFull(full: string | undefined): { owner: string; repo: string } | null {
  const s = (full || '').trim();
  const i = s.indexOf('/');
  if (i <= 0 || i >= s.length - 1) return null;
  return { owner: s.slice(0, i), repo: s.slice(i + 1) };
}

/** 改回私有：重試並確認真的變回私有；成功才清掉待還原紀錄 */
async function restoreRepoPrivateNow(token: string, owner: string, repo: string): Promise<boolean> {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const r = await setRepoVisibility(token, owner, repo, true);
      if (r && r.private === true) {
        await removePendingRepoRestore(owner, repo);
        return true;
      }
    } catch {
      /* 再試一次 */
    }
    if (attempt < 3) await sleep(attempt * 1000);
  }
  try {
    const info = await getRepo(token, owner, repo);
    if (info.private === true) {
      await removePendingRepoRestore(owner, repo);
      return true;
    }
  } catch {
    /* 查不到就留在待還原清單 */
  }
  await updatePendingRepoRestoreError(owner, repo, '下載完成後改回私有失敗');
  return false;
}

function fmtAgo(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  return (sameDay ? '' : d.getMonth() + 1 + '/' + d.getDate() + ' ') + hh + ':' + mm;
}

function fmtTime(ts: number): string {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return hh + ':' + mm + ':' + ss;
}

function statusLabel(s: CeoTask['status']): string {
  if (s === 'planning') return t('ceo_status_planning');
  if (s === 'waiting') return t('ceo_status_waiting');
  if (s === 'awaiting') return t('ceo_status_awaiting');
  if (s === 'running') return t('ceo_status_running');
  if (s === 'success') return t('ceo_status_success');
  if (s === 'failed') return t('ceo_status_failed');
  return t('ceo_status_stopped');
}

function statusColor(s: CeoTask['status']): string {
  if (s === 'success') return 'var(--ok, #15803d)';
  if (s === 'failed') return 'var(--danger)';
  if (s === 'running' || s === 'planning') return 'var(--primary)';
  if (s === 'waiting' || s === 'awaiting') return '#d97706';
  return 'var(--muted)';
}

const mediaSrc = displaySrc;

function speakLangOf(text: string): string {
  if (/[぀-ヿ]/.test(text)) return 'ja';
  if (/[가-힯]/.test(text)) return 'ko';
  if (/[一-鿿]/.test(text)) return 'zh';
  if (/[฀-๿]/.test(text)) return 'th';
  if (/[ăâđêôơưĂÂĐÊÔƠƯ]/.test(text)) return 'vi';
  return 'en';
}

function speakRateOf(): number {
  let raw = '3';
  try {
    raw = localStorage.getItem('tts.rate') || '3';
  } catch {
    /* 讀不到就用 3 */
  }
  const v = Number(raw);
  return Number.isFinite(v) && v >= 1 && v <= 4 ? v : 3;
}

function PlanBlock({ plan }: { plan: CeoPlan }) {
  const stepIcon = (s: 'pending' | 'doing' | 'done') => (s === 'done' ? '✓' : s === 'doing' ? '◐' : '○');
  const stepColor = (s: 'pending' | 'doing' | 'done') =>
    s === 'done' ? 'var(--ok, #15803d)' : s === 'doing' ? 'var(--primary)' : 'var(--muted)';
  return (
    <div style={{ marginTop: 8, paddingTop: 8, borderTop: '1px solid var(--border, #ddd)', fontSize: 13.5 }}>
      <div style={{ fontWeight: 600 }}>📋 {plan.goal}</div>
      {plan.newRepo ? (
        <div style={{ marginTop: 4, fontWeight: 600 }}>
          🆕 將新建私有 repo：{plan.newRepo}
        </div>
      ) : null}
      {plan.summary ? <div className="muted" style={{ marginTop: 4, whiteSpace: 'pre-wrap' }}>{plan.summary}</div> : null}
      {plan.assumptions && plan.assumptions.length > 0 ? (
        <div style={{ marginTop: 6 }}>
          <div className="muted" style={{ fontWeight: 600, fontSize: 12.5 }}>{t('ceo_plan_assumptions')}</div>
          <ul style={{ margin: '2px 0 0 18px', padding: 0 }}>
            {plan.assumptions.map((a, i) => (
              <li key={i}>{a}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {plan.options && plan.options.length > 0 ? (
        <div style={{ marginTop: 6 }}>
          <div className="muted" style={{ fontWeight: 600, fontSize: 12.5 }}>{t('ceo_plan_options')}</div>
          {plan.options.map((o, i) => (
            <div
              key={i}
              style={{
                marginTop: 4,
                padding: '4px 8px',
                borderRadius: 6,
                background: o.recommended ? 'color-mix(in srgb, var(--primary) 12%, transparent)' : 'transparent',
                border: '1px solid var(--border, #ddd)',
              }}
            >
              <div style={{ fontWeight: 600 }}>
                {o.name}
                {o.recommended ? (
                  <span className="badge" style={{ marginLeft: 6, background: 'var(--primary)', color: '#fff' }}>
                    {t('ceo_plan_recommended')}
                  </span>
                ) : null}
              </div>
              {o.summary ? <div>{o.summary}</div> : null}
              {o.pros ? <div className="muted" style={{ fontSize: 12.5 }}>＋ {o.pros}</div> : null}
              {o.cons ? <div className="muted" style={{ fontSize: 12.5 }}>－ {o.cons}</div> : null}
            </div>
          ))}
          {plan.recommendation ? (
            <div style={{ marginTop: 4 }}>
              <span className="muted">{t('ceo_plan_recommendation')}：</span>
              {plan.recommendation}
            </div>
          ) : null}
        </div>
      ) : plan.recommendation ? (
        <div style={{ marginTop: 4 }}>
          <span className="muted">{t('ceo_plan_recommendation')}：</span>
          {plan.recommendation}
        </div>
      ) : null}
      <div style={{ marginTop: 6 }}>
        <div className="muted" style={{ fontWeight: 600, fontSize: 12.5 }}>{t('ceo_plan_steps')}</div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 3, marginTop: 2 }}>
          {plan.steps.map((s, i) => (
            <div key={s.id} style={{ display: 'flex', gap: 6, alignItems: 'flex-start' }}>
              <span style={{ color: stepColor(s.status), fontWeight: 700, width: 16, flex: 'none' }}>
                {stepIcon(s.status)}
              </span>
              <span style={{ textDecoration: s.status === 'done' ? 'line-through' : 'none', opacity: s.status === 'done' ? 0.7 : 1 }}>
                {i + 1}. {s.title}
                {s.detail ? <span className="muted">（{s.detail}）</span> : null}
              </span>
            </div>
          ))}
        </div>
      </div>
      {plan.files && plan.files.length > 0 ? (
        <div style={{ marginTop: 6 }}>
          <span className="muted">{t('ceo_plan_files')}：</span>
          {plan.files.join('、')}
        </div>
      ) : null}
      {plan.openQuestions && plan.openQuestions.length > 0 ? (
        <div style={{ marginTop: 6 }}>
          <div className="muted" style={{ fontWeight: 600, fontSize: 12.5 }}>{t('ceo_plan_questions')}</div>
          <ul style={{ margin: '2px 0 0 18px', padding: 0 }}>
            {plan.openQuestions.map((q, i) => (
              <li key={i}>{q}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {plan.verification ? (
        <div style={{ marginTop: 6 }}>
          <span className="muted">{t('ceo_plan_verification')}：</span>
          {plan.verification}
        </div>
      ) : null}
    </div>
  );
}

/** 分組顯示名稱：數字名稱維持「第 N 組」，改過名字的直接顯示名字 */
function groupLabel(g?: { name?: string } | null): string {
  const nm = g?.name || '1';
  return /^\d+$/.test(nm) ? '第 ' + nm + ' 組' : nm;
}

export default function CeoPage({ keys, settings }: Props) {
  const state = useCeoState();
  const cur = groupOf(state);
  const curMessages = cur.messages;
  const curTasks = cur.tasks;
  const curGroup = state.groups[cur.index] || state.groups[0];
  const curQueue = state.queue.filter((q) => !q.groupId || q.groupId === state.activeGroupId);
  const [input, setInput] = useState('');
  const [reportOpenId, setReportOpenId] = useState('');
  const [reportMsg, setReportMsg] = useState<Record<string, string>>({});
  const [pendingImages, setPendingImages] = useState<string[]>([]);
  const [pendingDocs, setPendingDocs] = useState<PendingDoc[]>([]);
  const [apk, setApk] = useState<Record<string, ApkState>>({});
  const [confirmClear, setConfirmClear] = useState(false);
  const [revertConfirmId, setRevertConfirmId] = useState('');
  /** 哪張任務卡打開了「換模型重試」的模型清單 */
  const [switchModelFor, setSwitchModelFor] = useState('');
  /** 模型列展開／收起（跟對談頁一樣） */
  const [headOpen, setHeadOpen] = useState(false);
  const topLeftRef = useRef<HTMLDivElement>(null);
  const groupMenuRef = useRef<HTMLDivElement>(null);
  const ceoToolsDrag = useDragOrder('ceo_tools', ['attach', 'trash']);
  const [groupMenuOpen, setGroupMenuOpen] = useState(false);
  const [groupDelId, setGroupDelId] = useState('');
  const [groupRenameId, setGroupRenameId] = useState('');
  const [taskDelId, setTaskDelId] = useState('');
  /** 剛按下「開始做」、等 CEO 真正開跑前先鎖住按鈕，避免連按兩下開兩份 */
  const [approvingId, setApprovingId] = useState('');
  const [msgDelId, setMsgDelId] = useState('');
  const [groupRenameText, setGroupRenameText] = useState('');
  const [jumpId, setJumpId] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [recordFilter, setRecordFilter] = useState<'all' | 'success' | 'failed' | 'stopped'>('all');
  const swipeStart = useRef<{ x: number; y: number; at: number } | null>(null);
  const [docBusy, setDocBusy] = useState('');
  const [diff, setDiff] = useState<DiffState | null>(null);
  /** 工具列展開／收起（按「＋」才展開） */
  const [toolsOpen, setToolsOpen] = useState(false);
  /** 輸入列模式：規劃＝先出計畫等確認；執行＝直接動手做 */
  const [ceoMode, setCeoMode] = useState<'plan' | 'exec'>(() => {
    try {
      return window.localStorage.getItem('ai_company_ceo_mode_v1') === 'exec' ? 'exec' : 'plan';
    } catch {
      return 'plan';
    }
  });
  function changeCeoMode(next: 'plan' | 'exec'): void {
    setCeoMode(next);
    try {
      window.localStorage.setItem('ai_company_ceo_mode_v1', next);
    } catch {
      /* ignore */
    }
  }
  const autoApkDoneRef = useRef<Set<string>>(new Set());
  /** 已完成的任務紀錄面板 */
  const [recordsOpen, setRecordsOpen] = useState(false);
  /** 思考旁即時動作句：排隊一句一句播，只存在畫面，不寫進紀錄 */
  const [liveQueue, setLiveQueue] = useState<Array<{ id: number; text: string; kind: string }>>([]);
  const [liveCur, setLiveCur] = useState<{ id: number; text: string; kind: string } | null>(null);
  const [liveDetailOpen, setLiveDetailOpen] = useState(false);
  const liveSeqRef = useRef(0);
  const [bgIgnoring, setBgIgnoring] = useState(true);

  useEffect(() => {
    if (!isNative()) return;
    let alive = true;
    const refresh = () => {
      void LocalModel.videoBgStatus()
        .then((r) => {
          if (alive) setBgIgnoring(!!r.ignoring);
        })
        .catch(() => undefined);
    };
    refresh();
    document.addEventListener('visibilitychange', refresh);
    return () => {
      alive = false;
      document.removeEventListener('visibilitychange', refresh);
    };
  }, []);

  useEffect(() => {
    const a = state.activity;
    if (!a || a.seq <= liveSeqRef.current) return;
    liveSeqRef.current = a.seq;
    setLiveQueue((q) => [...q, { id: a.seq, text: a.text, kind: a.kind }].slice(-12));
  }, [state.activity]);

  useEffect(() => {
    if (!state.busy) {
      if (liveQueue.length) setLiveQueue([]);
      if (liveCur) setLiveCur(null);
      if (liveDetailOpen) setLiveDetailOpen(false);
      return;
    }
    if (liveCur || liveQueue.length === 0) return;
    const [first, ...rest] = liveQueue;
    setLiveQueue(rest);
    setLiveCur(first);
    const timer = window.setTimeout(() => setLiveCur(null), 1300);
    return () => window.clearTimeout(timer);
  }, [state.busy, liveQueue, liveCur, liveDetailOpen]);

  function openTaskRecords(taskId?: string): void {
    setRecordFilter('all');
    setRecordsOpen(true);
    if (!taskId) return;
    window.setTimeout(() => {
      const box = document.querySelector('.records-box');
      const el = box?.querySelector('[id="task-card-' + taskId + '"]') as HTMLElement | null;
      if (!el) return;
      el.scrollIntoView({ block: 'start', behavior: 'smooth' });
      const det = el.querySelector('details.ceo-task-logs') as HTMLDetailsElement | null;
      if (det) det.open = true;
    }, 80);
  }

  function openActiveTaskRecords(): void {
    openTaskRecords(state.activeTaskId || undefined);
  }

  const recordTasks = curTasks.filter((t) => t.status !== 'waiting');
  const latestRecordTaskId = [...recordTasks].sort(
    (a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0),
  )[0]?.id;
  let lastReplyId = '';
  for (let i = curMessages.length - 1; i >= 0; i -= 1) {
    const m = curMessages[i];
    if (m.role !== 'user' && m.kind !== 'error' && m.kind !== 'note') {
      lastReplyId = m.id;
      break;
    }
  }
  const hasTaskRecords = recordTasks.length > 0;
  const liveText = (liveCur?.text || state.stage || '').trim();
  const liveTask =
    curTasks.find((x) => x.id === state.activeTaskId) ||
    curTasks.find((x) => x.status === 'running' || x.status === 'planning');
  // 返回鍵先關紀錄面板／差異視窗，不要直接回上一分頁
  useEffect(() => {
    if (!recordsOpen && !diff) return;
    return pushBackHandler(() => {
      if (diff) {
        setDiff(null);
        return true;
      }
      if (recordsOpen) {
        setRecordsOpen(false);
        return true;
      }
      return false;
    });
  }, [recordsOpen, diff]);
  const [flashMsg, setFlashMsg] = useState('');
  const [speakErr, setSpeakErr] = useState('');
  const [speakingText, setSpeakingText] = useState('');
  const [speakingKey, setSpeakingKey] = useState('');
  const [speakPhase, setSpeakPhase] = useState<'idle' | 'preparing' | 'playing'>('idle');
  const speakingIdRef = useRef('');
  const cloneAudioRef = useRef<HTMLAudioElement | null>(null);
  const touchY = useRef(0);
  const swiped = useRef(false);
  const toolsDelayRef = useRef(4000);
  const fileRef = useRef<HTMLInputElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const busyRef = useRef(false);
  const flashTimer = useRef<number | null>(null);
  const searchTrim = searchQuery.trim().toLowerCase();
  const searchAll = useMemo(
    () =>
      searchTrim
        ? state.messages.filter((m) => (m.text || '').toLowerCase().includes(searchTrim))
        : [],
    [searchTrim, state.messages],
  );
  const searchHits = useMemo(() => searchAll.slice(-60).reverse(), [searchAll]);

  useEffect(() => {
    markCeoSeen();
    void ensureCeoHydrated();
    void loadGhConn();
  }, []);

  // 離開頁面時把還在聽的麥克風與朗讀收掉
  useEffect(() => {
    return () => {
      if (isNative()) {
        void SystemSpeech.cancel().catch(() => undefined);
        void LocalModel.ttsStop().catch(() => undefined);
      }
      try {
        cloneAudioRef.current?.pause();
      } catch {
        /* ignore */
      }
      speakingIdRef.current = '';
    };
  }, []);

  useEffect(() => {
    busyRef.current = state.busy;
  }, [state.busy]);
  // 模型選單展開時，點左邊區塊以外的任何地方就收起
  useEffect(() => {
    markCeoSeen();
  }, [state.tasks.length, state.busy, state.unread]);

  useEffect(() => {
    if (!groupMenuOpen) return;
    const onDown = (e: PointerEvent) => {
      if (groupMenuRef.current && !groupMenuRef.current.contains(e.target as Node)) setGroupMenuOpen(false);
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [groupMenuOpen]);

  // 從搜尋結果跳到的那則訊息：捲到畫面中間並高亮一下
  useEffect(() => {
    if (!jumpId) return;
    const el = document.getElementById('mid-' + jumpId);
    if (el) el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    const timer = window.setTimeout(() => setJumpId(''), 2200);
    return () => window.clearTimeout(timer);
  }, [jumpId, state.activeGroupId]);

  useEffect(() => {
    if (!headOpen) return;
    const onDown = (e: PointerEvent) => {
      if (topLeftRef.current && !topLeftRef.current.contains(e.target as Node)) setHeadOpen(false);
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [headOpen]);


  // 工具列跟底部工具列一樣會自己收起：沒在動就收起來，碰畫面或打字重新計時
  useEffect(() => {
    if (!toolsOpen || state.busy) return;
    let delay = toolsDelayRef.current;
    toolsDelayRef.current = 4000;
    let timer = window.setTimeout(() => setToolsOpen(false), delay);
    const wake = () => {
      window.clearTimeout(timer);
      delay = 4000;
      timer = window.setTimeout(() => setToolsOpen(false), delay);
    };
    document.addEventListener('touchstart', wake, { passive: true });
    document.addEventListener('focusin', wake);
    document.addEventListener('input', wake);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('touchstart', wake);
      document.removeEventListener('focusin', wake);
      document.removeEventListener('input', wake);
    };
  }, [toolsOpen, state.busy]);

  // 朗讀唸完（或失敗）就把「停止」按鈕收回來
  useEffect(() => {
    if (!isNative()) return;
    let alive = true;
    let h: { remove: () => void } | null = null;
    let errHandle: { remove: () => void } | null = null;
    void LocalModel.addListener('ttsError', (d) => {
      if (!alive) return;
      speakingIdRef.current = '';
      setSpeakingText('');
      setSpeakingKey('');
      setSpeakPhase('idle');
      if (d?.message) setSpeakErr(d.message);
    }).then((handle) => {
      if (alive) errHandle = handle;
      else handle.remove();
    });
    void LocalModel.addListener('ttsState', (d) => {
      if (!alive) return;
      if (!d.id || d.id !== speakingIdRef.current) return;
      if (d.state === 'start') {
        setSpeakPhase('playing');
      } else if (d.state === 'done') {
        speakingIdRef.current = '';
        setSpeakingText('');
        setSpeakingKey('');
        setSpeakPhase('idle');
      }
    }).then((handle) => {
      if (alive) h = handle;
      else handle.remove();
    });
    return () => {
      alive = false;
      h?.remove();
      errHandle?.remove();
    };
  }, []);

  async function openDiff(task: CeoTask): Promise<void> {
    if (!task.commitSha || !task.repo) return;
    const [owner, repo] = task.repo.split('/');
    const commitUrl = task.commitUrl || '';
    setDiff({ taskId: task.id, title: task.title, loading: true, err: '', detail: null, commitUrl });
    const conn = await loadGhConn();
    if (!conn.token) {
      setDiff({ taskId: task.id, title: task.title, loading: false, err: '還沒有 GitHub token，請到設定貼上。', detail: null, commitUrl });
      return;
    }
    try {
      const d = await getCommitDetail(conn.token, owner, repo, task.commitSha);
      if (!d) throw new Error('找不到這筆 commit 的變更資料');
      setDiff({ taskId: task.id, title: task.title, loading: false, err: '', detail: d, commitUrl });
    } catch (e) {
      setDiff({
        taskId: task.id,
        title: task.title,
        loading: false,
        err: e instanceof Error ? e.message : String(e),
        detail: null,
        commitUrl,
      });
    }
  }

  function flash(text: string): void {
    setFlashMsg(text);
    if (flashTimer.current) window.clearTimeout(flashTimer.current);
    flashTimer.current = window.setTimeout(() => setFlashMsg(''), 1800);
  }

  const { listening, micAvail, toggleMic, stopMic: stopMicDict } = useDictation(input, setInput, flash);

  const stickKey =
    state.messages.length +
    '|' +
    (state.stage || '') +
    '|' +
    state.streamingText.length +
    '|' +
    state.tasks
      .map(
        (x) =>
          x.id +
          ':' +
          x.status +
          ':' +
          x.phase +
          ':' +
          (x.apkUrl || '') +
          ':' +
          (x.logs?.length || 0) +
          ':' +
          (x.plan?.steps?.map((s) => s.status).join('') || ''),
      )
      .join(',') +
    '|' +
    Object.values(apk)
      .map((a) => a.pct + a.msg + (a.busy ? '1' : '0'))
      .join(',') +
    '|' +
    (flashMsg || '');
  const forceScroll = useStickToBottom(bottomRef, stickKey, true);

  function stopCloneAudio(): void {
    const a = cloneAudioRef.current;
    cloneAudioRef.current = null;
    if (a) {
      try {
        a.pause();
      } catch {
        /* 已經停了就算了 */
      }
    }
  }

  async function speakClone(text: string, key = 'text:' + text): Promise<void> {
    let ref: { pcm: string; refText: string } | null = null;
    try {
      const raw = localStorage.getItem('voiceclone.ref.v1');
      if (raw) ref = JSON.parse(raw) as { pcm: string; refText: string };
    } catch {
      ref = null;
    }
    if (!ref || !ref.pcm || !ref.refText) {
      setSpeakingText('');
      setSpeakingKey('');
      setSpeakPhase('idle');
      setSpeakErr(t('voice_clone_need'));
      return;
    }
    const token = 'clone-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
    speakingIdRef.current = token;
    setSpeakingText(text);
    setSpeakingKey(key);
    setSpeakPhase('preparing');
    try {
      const steps = await getModelNumber('zipvoice', 'steps', 8);
      const r = await LocalModel.voiceClone({
        text,
        refText: ref.refText,
        refPcm: ref.pcm,
        refRate: 16000,
        steps,
      });
      if (speakingIdRef.current !== token) return;
      const audio = new Audio('data:audio/wav;base64,' + r.audioBase64);
      cloneAudioRef.current = audio;
      audio.onended = () => {
        if (cloneAudioRef.current === audio) {
          cloneAudioRef.current = null;
          speakingIdRef.current = '';
          setSpeakingText('');
          setSpeakingKey('');
          setSpeakPhase('idle');
        }
      };
      await audio.play();
      setSpeakPhase('playing');
    } catch (e) {
      if (speakingIdRef.current === token) {
        stopCloneAudio();
        speakingIdRef.current = '';
        setSpeakingText('');
        setSpeakingKey('');
        setSpeakPhase('idle');
        setSpeakErr(t('clone_fail') + (e instanceof Error ? e.message : String(e)));
      }
    }
  }

  /** 把這則回覆唸出來；正在唸或正在準備的這一則再按一次就是停止 */
  async function speak(text: string, key?: string): Promise<void> {
    if (!isNative()) {
      setSpeakErr(t('tool_web_only'));
      return;
    }
    const k = key || 'text:' + text;
    setSpeakErr('');
    if (speakingKey === k || (!speakingKey && speakingText === text)) {
      speakingIdRef.current = '';
      setSpeakingText('');
      setSpeakingKey('');
      setSpeakPhase('idle');
      stopCloneAudio();
      await LocalModel.ttsStop().catch(() => undefined);
      return;
    }
    speakingIdRef.current = '';
    stopCloneAudio();
    await LocalModel.ttsStop().catch(() => undefined);
    const engine = await getModelSetting('tts', 'engine', 'system');
    if (engine === 'clone') {
      setSpeakingText(text);
      setSpeakingKey(k);
      await speakClone(text, k);
      return;
    }
    const id = 'manual-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
    try {
      setSpeakingText(text);
      setSpeakingKey(k);
      setSpeakPhase('preparing');
      speakingIdRef.current = id;
      const r = await LocalModel.ttsSpeak({ text, lang: speakLangOf(text), rate: speakRateOf(), id });
      if (speakingIdRef.current !== id) return;
      if (r.id && r.id !== id) speakingIdRef.current = r.id;
      if (!r.lang) {
        speakingIdRef.current = '';
        setSpeakingText('');
        setSpeakingKey('');
        setSpeakPhase('idle');
        setSpeakErr(t('tts_missing_lang'));
        return;
      }
      setTimeout(() => {
        if (speakingIdRef.current === (r.id || id)) {
          setSpeakPhase((ph) => (ph === 'preparing' ? 'playing' : ph));
        }
      }, 4000);
    } catch (e) {
      speakingIdRef.current = '';
      setSpeakingText('');
      setSpeakingKey('');
      setSpeakPhase('idle');
      setSpeakErr(e instanceof Error ? e.message : t('processing'));
    }
  }

  async function onCopy(text: string): Promise<void> {
    try {
      await copyText(text);
      flash(t('copied'));
    } catch {
      setSpeakErr(t('copy_failed'));
    }
  }

  async function onDownload(url: string): Promise<void> {
    setSpeakErr('');
    try {
      const r = await saveImage(url);
      flash(r.where);
    } catch (e) {
      setSpeakErr(e instanceof Error ? e.message : t('save_failed'));
    }
  }

  async function onShareVideo(url: string): Promise<void> {
    setSpeakErr('');
    try {
      await Share.share({ title: 'AI 影片', text: '', url, dialogTitle: t('download_video') });
    } catch {
      try {
        await Browser.open({ url });
      } catch {
        setSpeakErr(t('save_failed'));
      }
    }
  }

  async function onShareAudio(uri: string): Promise<void> {
    setSpeakErr('');
    try {
      await shareAudio(uri, t('voice_label'));
    } catch {
      setSpeakErr(t('save_failed'));
    }
  }

  function onBarTouchStart(e: React.TouchEvent) {
    touchY.current = e.touches[0]?.clientY ?? 0;
    swiped.current = false;
  }

  function onBarTouchEnd(e: React.TouchEvent) {
    const dy = (e.changedTouches[0]?.clientY ?? touchY.current) - touchY.current;
    if (dy < -24) {
      swiped.current = true;
      toolsDelayRef.current = 8000;
      setToolsOpen(true);
    } else if (dy > 24) {
      swiped.current = true;
      setToolsOpen(false);
    }
  }

    async function onPickFile(e: React.ChangeEvent<HTMLInputElement>): Promise<void> {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    const nextImages: string[] = [];
    const nextDocs: PendingDoc[] = [];
    for (const f of files) {
      if (f.type.startsWith('image/')) {
        try {
          nextImages.push(await readImageDataUrl(f));
        } catch {
          /* 讀不到的圖略過 */
        }
        continue;
      }
      if (isRichDocFile(f)) {
        if (f.size > 30 * 1024 * 1024) {
          flash(f.name + ' 太大了（超過 30 MB）');
          continue;
        }
        setDocBusy('讀取 ' + f.name + '…');
        try {
          const r = await extractTextFromFile(f);
          setDocBusy('');
          if (!r.text.trim()) {
            flash(r.warning || f.name + ' 抽不到文字');
            continue;
          }
          const truncatedDoc = r.text.length > 30000;
          const text = r.text.slice(0, 30000);
          nextDocs.push({ name: f.name, text, chars: text.length });
          if (truncatedDoc) flash(f.name + ' 超過 30000 字，只取前面 30000 字');
          else if (r.warning) flash(r.warning);
        } catch (err) {
          setDocBusy('');
          flash(f.name + ' 讀取失敗：' + (err instanceof Error ? err.message : String(err)).slice(0, 80));
        }
        continue;
      }
      if (/\.(doc|xls|ppt)$/i.test(f.name || '')) {
        flash(f.name + ' 是舊版 Office 格式，請另存為 .docx／.xlsx／.pptx 再附上');
        continue;
      }
      try {
        if (f.size <= 1024 * 1024) {
          const raw = await f.text();
          if (raw.trim()) {
            const truncatedDoc = raw.length > 30000;
            const text = raw.slice(0, 30000);
            nextDocs.push({ name: f.name, text, chars: text.length });
            if (truncatedDoc) flash(f.name + ' 超過 30000 字，只取前面 30000 字');
          }
        } else {
          flash(f.name + ' 太大（文字檔上限 1 MB）');
        }
      } catch {
        /* 讀不到的文字檔略過 */
      }
    }
    setDocBusy('');
    if (nextImages.length) {
      if (pendingImages.length + nextImages.length > 4) flash('最多附 4 張圖片，多出來的已略過');
      setPendingImages((prev) => [...prev, ...nextImages].slice(0, 4));
    }
    if (nextDocs.length) {
      if (pendingDocs.length + nextDocs.length > 4) flash('最多附 4 個文件，多出來的已略過');
      setPendingDocs((prev) => [...prev, ...nextDocs].slice(0, 4));
    }
  }

  function growTextarea(el: HTMLTextAreaElement): void {
    el.style.height = 'auto';
    const max = 120;
    el.style.height = Math.min(max, Math.max(38, el.scrollHeight)) + 'px';
    el.style.overflowY = el.scrollHeight > max ? 'auto' : 'hidden';
  }

  function send(): void {
    const text = input.trim();
    if (!text) return;
    forceScroll();
    void stopMicDict();
    const images = pendingImages;
    const docNames = pendingDocs.map((d) => d.name);
    const docsText = pendingDocs.map((d) => '【' + d.name + '】\n' + d.text).join('\n\n');
    setInput('');
    if (inputRef.current) {
      inputRef.current.style.height = 'auto';
      inputRef.current.style.overflowY = 'hidden';
    }
    setPendingImages([]);
    setPendingDocs([]);
    const payload = { keys, settings, images, docsText, docNames, mode: ceoMode };
    // 有其他任務在跑時一律排隊，不要誤拿去改等確認的計畫而被拒絕、把手打內容吃掉
    if (state.busy) {
      void sendCeoMessage(text, payload);
      return;
    }
    const waiting = curTasks.find((x) => x.status === 'waiting' && !!x.plan);
    if (waiting) {
      void reviseCeoPlan(waiting.id, text, payload);
    } else {
      void sendCeoMessage(text, payload);
    }
  }

  // 編譯完成自動下載 APK 到手機（每個任務只觸發一次；設定可關）
  useEffect(() => {
    void (async () => {
      const fresh = curTasks.filter(
        (task) =>
          task.status === 'success' &&
          !!task.apkUrl &&
          task.updatedAt > Date.now() - 15 * 60 * 1000 &&
          !autoApkDoneRef.current.has(task.id),
      );
      if (fresh.length === 0) return;
      const conn = await loadGhConn();
      if (conn.autoDownloadApk === false) return;
      for (const task of fresh) {
        if (autoApkDoneRef.current.has(task.id)) continue;
        autoApkDoneRef.current.add(task.id);
        if (!isNative()) continue;
        await install(task);
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [curTasks]);

  async function install(task: CeoTask): Promise<void> {
    if (!task.apkUrl) return;
    setApk((m) => ({ ...m, [task.id]: { busy: true, pct: -1, msg: '' } }));
    const conn = await loadGhConn();
    const token = conn.token || '';
    const parts = parseRepoFull(task.repo);
    // 私有 repo 的 Release 下載網址抓不到：下載前先改成公開，確認真的公開才下載，下載完立刻改回私有
    let madePublic = false;
    if (token && parts) {
      try {
        const info = await getRepo(token, parts.owner, parts.repo);
        if (!info.private) {
          madePublic = false; // 本來就公開：下載後絕不改成私有
        } else {
          await addPendingRepoRestore(parts.owner, parts.repo);
          await setRepoVisibility(token, parts.owner, parts.repo, false);
          madePublic = true;
          let isPublic = false;
          for (let i = 0; i < 12; i++) {
            await sleep(800);
            try {
              const g = await getRepo(token, parts.owner, parts.repo);
              if (!g.private) {
                isPublic = true;
                break;
              }
            } catch {
              /* 再等下一輪 */
            }
          }
          if (!isPublic) throw new Error('repo 開放公開逾時');
        }
      } catch (e) {
        if (madePublic) await restoreRepoPrivateNow(token, parts.owner, parts.repo);
        setApk((m) => ({
          ...m,
          [task.id]: {
            busy: false,
            pct: -1,
            msg: t('ceo_install_failed', {
              err: e instanceof Error ? e.message : String(e),
            }),
          },
        }));
        return;
      }
    }
    let r: Awaited<ReturnType<typeof downloadAndInstallApk>>;
    try {
      r = await downloadAndInstallApk(
        task.apkUrl,
        (pct) => {
          setApk((m) => ({
            ...m,
            [task.id]: { ...(m[task.id] || { busy: true, pct: -1, msg: '' }), pct },
          }));
        },
        madePublic ? undefined : token || undefined,
      );
    } finally {
      if (madePublic && token && parts) {
        await restoreRepoPrivateNow(token, parts.owner, parts.repo);
      }
    }
    setApk((m) => ({
      ...m,
      [task.id]: {
        busy: false,
        pct: -1,
        msg: r.ok
          ? t('ceo_install_opened')
          : r.needPermission
            ? t('ceo_install_permission')
            : r.needUninstall
              ? apkUninstallNotice(r)
              : r.error === 'web'
                ? t('ceo_install_web')
                : t('ceo_install_failed', { err: r.error || '' }),
      },
    }));
  }

  const waitingTask = curTasks.find((x) => x.status === 'waiting' && !!x.plan);
  const usableKeyList = eligibleGeneralKeys(keys, loadVerifyStore().byKey, { tier: 'active' }); // 單一資格集合（v0.50.102）
  const modelLabel =
    state.modelChoice === ''
      ? t('auto')
      : usableKeyList.find((k) => 'key:' + k.id === state.modelChoice)?.label ?? t('auto');

  const renderTaskCard = (task: CeoTask) => {
      const a = apk[task.id];
      const running = (task.status === 'running' || task.status === 'planning') && state.busy && state.activeTaskId === task.id;
      const staleRunning = (task.status === 'running' || task.status === 'planning') && !state.busy;
      const interrupted = task.status === 'stopped' || task.status === 'failed' || staleRunning;
      const waiting = task.status === 'waiting' && !!task.plan;
      const u = task.usage;
      const usageText =
        u && u.calls > 0
          ? t('ceo_usage', {
              calls: String(u.calls),
              tokens: u.tokens >= 1000 ? (u.tokens / 1000).toFixed(1) + 'k' : String(u.tokens),
            })
          : '';
      return (
        <div
          key={task.id}
          id={'task-card-' + task.id}
          className={'card' + (state.busy && state.activeTaskId === task.id ? ' ceo-task-active' : '')}
          style={{ margin: '0 0 2px' }}
        >
          <div className="row" style={{ alignItems: 'center', gap: 8 }}>
            <div className="grow" style={{ fontWeight: 600, wordBreak: 'break-word' }}>
              {task.title}
            </div>
            <span
              className="badge"
              style={{ flex: 'none', background: statusColor(task.status), color: '#fff' }}
            >
              {statusLabel(task.status)}
            </span>
          </div>
          <div className="muted" style={{ marginTop: 4, fontSize: 13 }}>
            {task.phase}
            {task.kind === 'app' && task.attempts > 0 ? ' · ' + t('ceo_attempts', { n: task.attempts }) : ''}
            {task.model ? ' · ' + task.model : ''}
            {task.modelSwitches ? ' · 已換模 ' + task.modelSwitches + ' 次' : ''}
            {task.modelsUsed && task.modelsUsed.length > 1 ? ' · 用過：' + task.modelsUsed.join(' → ') : ''}
            {task.kind === 'app'
              ? task.newApp
                ? ' · 新建 repo：' + (task.repo || '規劃中')
                : task.repo
                  ? ' · 修改既有 repo：' + task.repo
                  : ''
              : task.repo
                ? ' · ' + task.repo
                : ''}
          </div>
          {usageText || (task.kind === 'app' && task.attempts > 0) ? (
            <div className="muted" style={{ marginTop: 2, fontSize: 12 }}>
              {usageText}
              {usageText && task.kind === 'app' && task.attempts > 0 ? ' · ' : ''}
              {task.kind === 'app' && task.attempts > 0 ? t('ceo_compile_count', { n: task.attempts }) : ''}
            </div>
          ) : null}
          {task.plan ? <PlanBlock plan={task.plan} /> : null}
          {task.pendingQuestion ? (
            <div
              style={{
                marginTop: 8,
                padding: 10,
                borderRadius: 8,
                border: '1px solid #d97706',
                background: 'color-mix(in srgb, #d97706 8%, transparent)',
                fontSize: 13,
              }}
            >
              <div style={{ fontWeight: 600 }}>❓ {t('ceo_pending_question')}</div>
              <div style={{ marginTop: 4, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                {task.pendingQuestion.question}
              </div>
              <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>
                {t('ceo_awaiting_hint')}
              </div>
            </div>
          ) : null}
          {task.verification && task.verification.requirements && task.verification.requirements.length > 0 ? (
            <details style={{ marginTop: 8 }} open>
              <summary className="muted" style={{ cursor: 'pointer', fontSize: 12.5, fontWeight: 600 }}>
                {t('ceo_verification_title')}（{task.verification.requirements.filter((r) => r.passed).length}/
                {task.verification.requirements.length}）
              </summary>
              <div style={{ marginTop: 4, display: 'flex', flexDirection: 'column', gap: 4 }}>
                {task.verification.requirements.map((r, i) => (
                  <div
                    key={i}
                    style={{
                      fontSize: 12.5,
                      padding: '4px 8px',
                      borderRadius: 6,
                      border: '1px solid var(--border, #ddd)',
                    }}
                  >
                    <div style={{ fontWeight: 600, wordBreak: 'break-word' }}>
                      <span style={{ color: r.passed ? 'var(--ok, #15803d)' : 'var(--danger)' }}>
                        {r.passed ? '✓' : '✗'}{' '}
                      </span>
                      {r.requirement}
                    </div>
                    {r.changes ? (
                      <div className="muted" style={{ marginTop: 2, wordBreak: 'break-word' }}>
                        {t('ceo_verification_changes')}：{r.changes}
                      </div>
                    ) : null}
                    {r.verification ? (
                      <div className="muted" style={{ marginTop: 2, wordBreak: 'break-word' }}>
                        {t('ceo_verification_method')}：{r.verification}
                      </div>
                    ) : null}
                  </div>
                ))}
                {task.verification.notes ? (
                  <div className="muted" style={{ fontSize: 12, whiteSpace: 'pre-wrap' }}>
                    {t('ceo_verification_notes')}：{task.verification.notes}
                  </div>
                ) : null}
              </div>
            </details>
          ) : null}
          {task.error ? (
            <>
              <div className="err" style={{ marginTop: 6, whiteSpace: 'pre-wrap' }}>
                {task.error}
              </div>
              <button
                className="ghost small"
                style={{ marginTop: 4 }}
                onClick={() => void onCopy(task.error || '')}
              >
                複製錯誤
              </button>
            </>
          ) : null}
          {task.commitUrl || task.runUrl || task.releaseUrl ? (
            <div style={{ marginTop: 6, fontSize: 12.5, display: 'flex', flexDirection: 'column', gap: 2 }}>
              {task.commitUrl ? (
                <a href={task.commitUrl} target="_blank" rel="noreferrer" className="link">
                  {t('ceo_commit')} {task.commitSha ? task.commitSha.slice(0, 7) : ''}
                </a>
              ) : null}
              {task.runUrl ? (
                <a href={task.runUrl} target="_blank" rel="noreferrer" className="link">
                  {t('ceo_actions')} {task.runNumber ? '#' + task.runNumber : ''}
                </a>
              ) : null}
              {task.releaseUrl ? (
                <a href={task.releaseUrl} target="_blank" rel="noreferrer" className="link">
                  {t('ceo_release')}
                </a>
              ) : null}
            </div>
          ) : null}
          {task.commits && task.commits.length > 0 ? (
            <div style={{ marginTop: 6 }}>
              <div className="muted" style={{ fontSize: 12, fontWeight: 600 }}>
                {t('ceo_commits')}（{task.commits.length}）
              </div>
              {task.commits
                .slice(-3)
                .reverse()
                .map((c) => (
                  <div key={c.sha} style={{ fontSize: 12.5, marginTop: 2, wordBreak: 'break-word' }}>
                    <a href={c.url} target="_blank" rel="noreferrer" className="link">
                      {c.sha.slice(0, 7)}
                    </a>{' '}
                    {c.message}
                    {c.additions != null || c.deletions != null ? (
                      <span className="muted">
                        {' '}
                        +{c.additions || 0} −{c.deletions || 0}
                        {c.files != null ? ' · ' + c.files + ' 檔' : ''}
                      </span>
                    ) : null}
                  </div>
                ))}
            </div>
          ) : null}
          {task.logs && task.logs.length > 0 ? (
            <details className="ceo-task-logs" style={{ marginTop: 6 }}>
              <summary className="muted" style={{ cursor: 'pointer', fontSize: 12.5 }}>
                {t('ceo_logs')}（{task.logs.length}）
              </summary>
              <div
                style={{
                  marginTop: 4,
                  maxHeight: 220,
                  overflowY: 'auto',
                  fontSize: 12,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 2,
                }}
              >
                {task.logs
                  .slice()
                  .reverse()
                  .map((l, i) => (
                    <div key={i} style={{ wordBreak: 'break-word' }}>
                      <span className="muted">{fmtTime(l.at)}</span> {l.text}
                    </div>
                  ))}
              </div>
              <button
                className="ghost small"
                style={{ marginTop: 6 }}
                onClick={() =>
                  void onCopy(
                    task.logs!
                      .map((l) => '[' + new Date(l.at).toLocaleString() + '] ' + l.text)
                      .join('\n'),
                  )
                }
              >
                複製全部紀錄
              </button>
            </details>
          ) : null}
          {a && (a.busy || a.msg) ? (
            <div className="muted" style={{ marginTop: 6, fontSize: 12.5 }}>
              {a.busy
                ? a.pct >= 0
                  ? t('ceo_installing', { p: a.pct })
                  : t('processing')
                : a.msg}
            </div>
          ) : null}
          {revertConfirmId === task.id ? (
            <div
              style={{
                marginTop: 8,
                padding: 8,
                borderRadius: 8,
                border: '1px solid var(--border, #ddd)',
              }}
            >
              <div style={{ fontSize: 13 }}>{t('ceo_revert_confirm')}</div>
              <div className="row" style={{ marginTop: 6, gap: 6 }}>
                <button
                  className="danger small"
                  disabled={state.busy}
                  onClick={() => {
                    setRevertConfirmId('');
                    void revertCeoToStable(task.id, { keys, settings });
                  }}
                >
                  {t('ceo_revert_yes')}
                </button>
                <button className="ghost small" onClick={() => setRevertConfirmId('')}>
                  {t('cancel')}
                </button>
              </div>
            </div>
          ) : null}
          <div className="row" style={{ marginTop: 8, gap: 8, flexWrap: 'wrap' }}>
            {task.apkUrl ? (
              <>
                <span className="muted" style={{ fontSize: 12, alignSelf: 'center' }}>
                  {'測試版 · ' +
                    (task.runNumber ? 'build-' + task.runNumber : '') +
                    (task.commitSha ? ' · commit ' + task.commitSha.slice(0, 7) : '')}
                </span>
                <button className="primary small" disabled={!!a?.busy} onClick={() => void install(task)}>
                  {t('ceo_install_apk')}
                </button>
              </>
            ) : null}
            {task.kind === 'app' && task.commitSha && task.repo ? (
              <button className="ghost small" onClick={() => void openDiff(task)}>
                查看變更
              </button>
            ) : null}
            {waiting && !state.busy ? (
              <>
                <button
                  className="primary small"
                  disabled={approvingId === task.id}
                  onClick={() => {
                    if (approvingId) return;
                    setApprovingId(task.id);
                    void approveCeoPlan(task.id, { keys, settings }).finally(() => setApprovingId(''));
                  }}
                >
                  {t('ceo_plan_start')}
                </button>
                <button
                  className="ghost small"
                  onClick={() => {
                    inputRef.current?.focus();
                  }}
                >
                  {t('ceo_plan_modify')}
                </button>
                <button className="ghost small" onClick={() => void cancelCeoTask(task.id)}>
                  {t('ceo_plan_cancel')}
                </button>
              </>
            ) : null}
            {running ? (
              <button className="danger small" onClick={() => stopCeo()}>
                {t('stop')}
              </button>
            ) : null}
            {task.status === 'awaiting' && !state.busy ? (
              <button className="ghost small" onClick={() => void cancelCeoTask(task.id)}>
                {t('ceo_plan_cancel')}
              </button>
            ) : null}
            {interrupted && !state.busy ? (
              <>
                {task.status === 'stopped' || staleRunning ? (
                  <button className="ghost small" onClick={() => void resumeCeoTask(task.id, { keys, settings })}>
                    {t('ceo_continue')}
                  </button>
                ) : null}
                <button className="ghost small" onClick={() => void retryCeoTask(task.id, { keys, settings })}>
                  重試
                </button>
                <button className="primary small" onClick={() => void takeoverCeoTask(task.id, { keys, settings })}>
                  重新接手
                </button>
                <button
                  className="ghost small"
                  onClick={() => setSwitchModelFor((v) => (v === task.id ? '' : task.id))}
                >
                  換模型重試
                </button>
              </>
            ) : null}
            {task.kind === 'app' && task.commitUrl && !running && !waiting && !state.busy ? (
              <button className="ghost small" onClick={() => setRevertConfirmId(task.id)}>
                {t('ceo_revert')}
              </button>
            ) : null}
            {!running ? (
              <button
                className="ghost small"
                onClick={() =>
                  void onCopy(
                    [
                      '「' + task.title + '」' + statusLabel(task.status),
                      task.summary || '',
                      task.error ? '錯誤：' + task.error : '',
                      task.commitUrl ? 'Commit：' + task.commitUrl : '',
                      task.runUrl ? 'GitHub Actions：' + task.runUrl : '',
                      task.releaseUrl ? '安裝包：' + task.releaseUrl : '',
                      task.apkUrl ? 'APK：' + task.apkUrl : '',
                    ]
                      .filter(Boolean)
                      .join('\n'),
                  )
                }
              >
                複製結果
              </button>
            ) : null}
            {!running && !waiting && task.status !== 'awaiting' ? (
              <button className="ghost small" onClick={() => setTaskDelId(task.id)}>
                {t('delete')}
              </button>
            ) : null}
          </div>
          {switchModelFor === task.id && !state.busy ? (
            <div
              style={{
                marginTop: 8,
                padding: 8,
                borderRadius: 8,
                border: '1px solid var(--border, #ddd)',
              }}
            >
              <div style={{ fontSize: 13 }}>要用哪一顆模型接手重新修？會沿用目前的 repo 進度，不會從頭重來。</div>
              <div className="row wrap" style={{ marginTop: 6, gap: 6 }}>
                {keys
                  .filter((k) => !!k.apiKey && !!k.baseUrl && !!k.model)
                  .map((k) => (
                    <button
                      key={k.id}
                      className="ghost small"
                      onClick={() => {
                        setSwitchModelFor('');
                        void switchModelRetryCeoTask(task.id, k.id, { keys, settings });
                      }}
                    >
                      {k.label} · {k.model}
                    </button>
                  ))}
                {keys.filter((k) => !!k.apiKey && !!k.baseUrl && !!k.model).length === 0 ? (
                  <span className="muted" style={{ fontSize: 12 }}>
                    目前沒有可用的雲端模型金鑰，請先到「設定」新增。
                  </span>
                ) : null}
                <button className="ghost small" onClick={() => setSwitchModelFor('')}>
                  {t('cancel')}
                </button>
              </div>
            </div>
          ) : null}
        </div>
      );
  };

  function submitGroupRename(): void {
    const nm = groupRenameText.trim();
    if (!nm) {
      // 不填就維持原本名稱：直接關閉，不顯示錯誤
      setGroupRenameId('');
      return;
    }
    const dup = state.groups.some((g) => g.id !== groupRenameId && g.name === nm.slice(0, 16));
    if (dup) {
      flash('已有同名組別，換一個名稱');
      return;
    }
    if (renameCeoGroup(groupRenameId, nm)) {
      flash('已改名');
      setGroupRenameId('');
    }
  }

  function closeSearch(): void {
    setSearchOpen(false);
    setSearchQuery('');
  }

  function stepGroup(delta: number): void {
    const idx = state.groups.findIndex((g) => g.id === state.activeGroupId);
    const next = idx + delta;
    if (next < 0 || next >= state.groups.length) {
      flash(delta > 0 ? '已經是最後一組' : '已經是第 1 組');
      return;
    }
    const g = state.groups[next];
    setActiveCeoGroup(g.id);
    flash('已切到 ' + groupLabel(g));
  }

  function onThreadTouchStart(e: React.TouchEvent) {
    const t0 = e.touches[0];
    if (!t0) return;
    const el = e.target as HTMLElement | null;
    // 在程式碼、表格、影片、輸入框上滑動是在操作內容，不要當成換組
    if (el && el.closest('pre, table, video, audio, input, textarea, select, .lightbox, [data-no-swipe]')) {
      swipeStart.current = null;
      return;
    }
    swipeStart.current = { x: t0.clientX, y: t0.clientY, at: Date.now() };
  }

  function onThreadTouchEnd(e: React.TouchEvent) {
    const st = swipeStart.current;
    swipeStart.current = null;
    const t0 = e.changedTouches[0];
    if (!st || !t0) return;
    const dx = t0.clientX - st.x;
    const dy = t0.clientY - st.y;
    if (Math.abs(dx) < 70 || Math.abs(dx) < Math.abs(dy) * 1.5) return;
    if (Date.now() - st.at > 900) return;
    stepGroup(dx < 0 ? 1 : -1);
  }

  async function copyCurrentGroup(): Promise<void> {
    const lines = curMessages.map((m) => {
      const who = m.role === 'user' ? '我' : m.kind === 'note' ? '系統' : m.kind === 'error' ? '錯誤' : 'CEO';
      return '【' + who + '】 ' + fmtAgo(m.at) + '\n' + m.text;
    });
    try {
      await copyText('CEO 對話 ' + groupLabel(curGroup) + '\n\n' + lines.join('\n\n'));
      flash('已複製這組對話');
    } catch {
      flash(t('copy_failed'));
    }
    setGroupMenuOpen(false);
  }

  function groupSummary(gid: string): string {
    const parts: string[] = [];
    const nm = state.messages.filter((m) => (m.groupId || state.groups[0]?.id) === gid).length;
    parts.push(nm + ' 則');
    const tks = state.tasks.filter((x) => (x.groupId || state.groups[0]?.id) === gid);
    if (state.busy && tks.some((x) => x.status === 'running' || x.status === 'planning')) parts.push('⏳ 執行中');
    if (tks.some((x) => x.status === 'awaiting')) parts.push('❓ 等你回答');
    if (tks.some((x) => x.status === 'waiting' && !!x.plan)) parts.push('💬 待確認');
    const qn = state.queue.filter((q) => (q.groupId || state.groups[0]?.id) === gid).length;
    if (qn > 0) parts.push('佇列 ' + qn);
    return parts.join(' · ');
  }

  const runningOtherTask = state.busy
    ? state.tasks.find(
        (x) =>
          (x.groupId || state.groups[0]?.id) !== state.activeGroupId &&
          (x.status === 'running' || x.status === 'planning') &&
          (!state.activeTaskId || x.id === state.activeTaskId),
      )
    : undefined;
  const runningOtherGroup = runningOtherTask
    ? state.groups.find((g) => g.id === (runningOtherTask.groupId || state.groups[0]?.id))
    : undefined;

  return (
    <div className="chat-wrap">
      <div className="chat-top">
        <div className="top-left" ref={topLeftRef}>
          <button
            className="bar-collapsed model-toggle"
            onClick={() => setHeadOpen((v) => !v)}
            aria-expanded={headOpen}
            title={t('ceo_model')}
          >
            <span className="model-toggle-text">{modelLabel}</span>
            <span className="model-caret">{headOpen ? '▴' : '▾'}</span>
          </button>
          {headOpen ? (
            <div className="model-menu">
              <button
                className={'model-option' + (state.modelChoice === '' ? ' on' : '')}
                onClick={() => {
                  setCeoModelChoice('');
                  setHeadOpen(false);
                }}
              >
                {t('ceo_auto_all_models')}
              </button>
              {usableKeyList.length === 0 ? (
                <div className="muted" style={{ padding: '4px 8px', fontSize: 12 }}>
                  {t('ceo_model_no_cloud_keys')}
                </div>
              ) : null}
              {usableKeyList.map((k) => (
                <button
                  key={k.id}
                  className={'model-option' + (state.modelChoice === 'key:' + k.id ? ' on' : '')}
                  onClick={() => {
                    setCeoModelChoice('key:' + k.id);
                    setHeadOpen(false);
                  }}
                >
                  {k.label} · {k.model}
                </button>
              ))}
            </div>
          ) : null}
        </div>
        <div style={{ position: 'relative' }} ref={groupMenuRef}>
          <button
            className="ghost small top-btn"
            onClick={() => setGroupMenuOpen((v) => !v)}
            title="切換對話分組、新增或刪除組別"
          >
            對話紀錄 {groupLabel(curGroup)} ▾
          </button>
          {groupMenuOpen ? (
            <div
              className="model-menu"
              style={{ right: 0, left: 'auto', minWidth: 220, maxHeight: '65vh', overflowY: 'auto' }}
              onClick={(e) => e.stopPropagation()}
            >
              <div className="muted" style={{ padding: '4px 8px', fontSize: 12 }}>切換組別（左右滑對話框也可換組）</div>
              {state.groups.map((g) => (
                <div key={g.id} style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                  <button
                    className={'model-option' + (g.id === state.activeGroupId ? ' on' : '')}
                    style={{ flex: 1, textAlign: 'left', minWidth: 0 }}
                    onClick={() => {
                      setActiveCeoGroup(g.id);
                      setGroupMenuOpen(false);
                      flash('已切到 ' + groupLabel(g));
                    }}
                  >
                    <div style={{ fontWeight: 600, wordBreak: 'break-word' }}>
                      {groupLabel(g)}{g.id === state.activeGroupId ? ' ✓' : ''}
                    </div>
                    <div className="muted" style={{ fontSize: 11.5 }}>{groupSummary(g.id)}</div>
                  </button>
                  <button
                    className="ghost small"
                    onClick={() => {
                      setGroupRenameId(g.id);
                      setGroupRenameText(g.name);
                      setGroupMenuOpen(false);
                    }}
                  >
                    改名
                  </button>
                  {state.groups.length > 1 ? (
                    <button
                      className="ghost small"
                      onClick={() => {
                        setGroupDelId(g.id);
                        setGroupMenuOpen(false);
                      }}
                    >
                      刪除
                    </button>
                  ) : null}
                </div>
              ))}
              <button
                className="model-option"
                onClick={() => {
                  const g = addCeoGroup();
                  setGroupMenuOpen(false);
                  flash('已新增 ' + groupLabel(g));
                }}
              >
                ＋ 新增組別
              </button>
              <div style={{ borderTop: '1px solid var(--border, #ddd)', margin: '4px 0' }} />
              <button
                className="model-option"
                onClick={() => {
                  setGroupMenuOpen(false);
                  setSearchOpen(true);
                }}
              >
                🔍 搜尋對話
              </button>
              <button className="model-option" onClick={() => void copyCurrentGroup()}>
                複製這組對話
              </button>
            </div>
          ) : null}
        </div>
      </div>

      {runningOtherTask && runningOtherGroup ? (
        <div className="muted" style={{ padding: '2px 10px', fontSize: 12.5 }}>
          {groupLabel(runningOtherGroup)}的任務正在執行（{runningOtherTask.phase || '處理中'}），可在上方「對話紀錄」切過去查看。
        </div>
      ) : null}

      {isNative() && state.busy && !bgIgnoring ? (
        <div className="ceo-bg-warn">
          <span className="grow">{t('ceo_bg_warn')}</span>
          <button
            type="button"
            className="primary small"
            onClick={() => void LocalModel.videoBgRequest().catch(() => undefined)}
          >
            {t('ceo_bg_allow')}
          </button>
        </div>
      ) : null}

      <div className="thread" onTouchStart={onThreadTouchStart} onTouchEnd={onThreadTouchEnd}>
        {curMessages.length === 0 ? (
          <div className="empty">
            <div style={{ fontWeight: 600, marginBottom: 6 }}>{t('ceo_empty_title')}</div>
            <div>{t('ceo_empty')}</div>
          </div>
        ) : null}

        {curMessages.map((m) => {
          if (m.role === 'user') {
            return (
              <div key={m.id} id={'mid-' + m.id} className={'msg user' + (m.id === jumpId ? ' msg-hit' : '')}>
                {m.images && m.images.length > 0 ? (
                  <div className="msg-images">
                    {m.images.map((src, i) => (
                      <div className="msg-image" key={i}>
                        <img src={mediaSrc(src)} alt="image" />
                        <button className="imgbtn" onClick={() => void onDownload(src)}>
                          {t('download_img')}
                        </button>
                      </div>
                    ))}
                  </div>
                ) : null}
                {m.docNames && m.docNames.length > 0 ? (
                  <div className="muted" style={{ fontSize: 12, marginBottom: 4 }}>
                    📄 {m.docNames.join('、')}
                  </div>
                ) : null}
                <div className="msg-text">{m.text}</div>
                <div className="cite">{fmtAgo(m.at)}</div>
                <div className="msg-actions">
                  <button
                    onClick={() => {
                      setInput(m.text);
                      if (m.images?.length) {
                        const imgs = m.images.slice(0, 4);
                        setPendingImages(imgs);
                        // 舊訊息裡的圖可能已經改成 App 資料夾的檔案，先讀回 dataURL 再交給模型
                        void Promise.all(imgs.map((u) => toDataUrl(u)))
                          .then((ds) => setPendingImages(ds))
                          .catch(() => undefined);
                      }
                      if (m.docNames?.length) flash('文件內容不會還原，請重新附上：' + m.docNames.join('、'));
                      inputRef.current?.focus();
                    }}
                  >
                    重新帶入
                  </button>
                  <button onClick={() => void onCopy(m.text)}>{t('copy_msg')}</button>
                  <button onClick={() => setMsgDelId(m.id)}>{t('delete_msg')}</button>
                </div>
              </div>
            );
          }
          if (m.kind === 'error') {
            return (
              <div key={m.id} id={'mid-' + m.id} className={'err' + (m.id === jumpId ? ' msg-hit' : '')}>
                {m.text}
              </div>
            );
          }
          if (m.kind === 'note') {
            return (
              <div
                key={m.id}
                id={'mid-' + m.id}
                className={'muted' + (m.id === jumpId ? ' msg-hit' : '')}
                style={{ padding: '0 4px' }}
              >
                {m.text}
              </div>
            );
          }
          return (
            <div key={m.id} id={'mid-' + m.id} className={'msg ai plain' + (m.id === jumpId ? ' msg-hit' : '')}>
              {m.images && m.images.length > 0 ? (
                <div className="msg-images">
                  {m.images.map((src, i) => (
                    <div className="msg-image" key={i}>
                      <img src={mediaSrc(src)} alt="image" />
                      <button className="imgbtn" onClick={() => void onDownload(src)}>
                        {t('download_img')}
                      </button>
                    </div>
                  ))}
                </div>
              ) : null}
              {m.videos && m.videos.length > 0 ? (
                <div className="msg-images">
                  {m.videos.map((src, i) => (
                    <div className="msg-image" key={i} style={{ maxWidth: '100%', width: '100%' }}>
                      <video
                        key={i}
                        controls
                        playsInline
                        preload="metadata"
                        src={mediaSrc(src)}
                        style={{ width: '100%', maxHeight: 300, borderRadius: 8, background: '#000' }}
                      />
                      <button className="imgbtn" onClick={() => void onShareVideo(src)}>
                        {t('download_video')}
                      </button>
                    </div>
                  ))}
                </div>
              ) : null}
              {m.audios && m.audios.length > 0 ? (
                <div className="msg-images">
                  {m.audios.map((src, i) => (
                    <div className="msg-image" key={i} style={{ maxWidth: '100%', width: '100%' }}>
                      <audio controls preload="metadata" src={mediaSrc(src)} style={{ width: '100%' }} />
                      <button className="imgbtn" onClick={() => void onShareAudio(src)}>
                        {t('download_audio')}
                      </button>
                    </div>
                  ))}
                </div>
              ) : null}
              <div className="msg-text md">
                <Markdown text={m.text} artifactSource="ceo" />
              </div>
              {m.report ? (
                <div className="art-card report-card">
                  <div className="art-card-head">
                    <span className="art-card-title">📄 {m.report.title}</span>
                  </div>
                  <div className="report-card-loc">{m.report.location}</div>
                  <div className="art-card-actions report-card-actions">
                    <button
                      className="art-btn"
                      aria-expanded={reportOpenId === m.id}
                      onClick={() => setReportOpenId(reportOpenId === m.id ? '' : m.id)}
                    >
                      {reportOpenId === m.id ? t('collapse') : t('report_open')}
                    </button>
                    <button
                      className="art-btn"
                      onClick={() =>
                        void downloadReportFile({ ...m.report!, markdown: m.text })
                          .then((note) => setReportMsg((prev) => ({ ...prev, [m.id]: note })))
                          .catch((e) =>
                            setReportMsg((prev) => ({
                              ...prev,
                              [m.id]: e instanceof Error ? e.message : String(e),
                            })),
                          )
                      }
                    >
                      {t('report_download')}
                    </button>
                    <button
                      className="art-btn"
                      onClick={() =>
                        void shareReportFile({ ...m.report!, markdown: m.text })
                          .then((note) =>
                            note ? setReportMsg((prev) => ({ ...prev, [m.id]: note })) : undefined,
                          )
                          .catch((e) => {
                            if (e instanceof Error && e.name === 'AbortError') return;
                            setReportMsg((prev) => ({
                              ...prev,
                              [m.id]: e instanceof Error ? e.message : String(e),
                            }));
                          })
                      }
                    >
                      {t('report_share')}
                    </button>
                  </div>
                  {reportMsg[m.id] ? (
                    <div className="muted" role="status" aria-live="polite" style={{ fontSize: 12.5 }}>
                      {reportMsg[m.id]}
                    </div>
                  ) : null}
                  {reportOpenId === m.id ? (
                    <div className="msg-text md" style={{ marginTop: 8 }}>
                      <Markdown text={m.text} artifactSource="ceo" />
                    </div>
                  ) : null}
                </div>
              ) : null}
              <div className="cite">{fmtAgo(m.at)}</div>
              <div className="msg-actions">
                <button onClick={() => void onCopy(m.text)}>{t('copy_msg')}</button>
                {isNative() && m.text ? (
                  <button onClick={() => void speak(m.text, m.id)}>
                    {speakingKey === m.id
                      ? speakPhase === 'playing'
                        ? `⏹ ${t('stop_speak')}`
                        : `⏳ ${t('tts_preparing')}`
                      : t('speak_msg')}
                  </button>
                ) : null}
                <button onClick={() => setMsgDelId(m.id)}>{t('delete_msg')}</button>
                {hasTaskRecords && m.id === lastReplyId ? (
                  <button
                    style={{ marginLeft: 'auto' }}
                    onClick={() => openTaskRecords(latestRecordTaskId)}
                  >
                    {t('ceo_records')} ›
                  </button>
                ) : null}
              </div>
            </div>
          );
        })}

        {state.streamingText ? (
          <div className="msg ai plain streaming">
            <div className="msg-text md">
              <Markdown text={state.streamingText} />
              <span className="streaming-caret" />
            </div>
          </div>
        ) : null}

        {state.busy && !state.streamingText ? (
          <div className="ceo-live-wrap">
            <button
              type="button"
              className="ceo-thinking-msg"
              onClick={() => setLiveDetailOpen((v) => !v)}
              aria-expanded={liveDetailOpen}
              title={t('ceo_thinking_records')}
            >
              <span className="ceo-think-dots" aria-hidden="true">
                <i />
                <i />
                <i />
              </span>
              <span className="ceo-live-label">{t('ceo_thinking')}</span>
              {liveText ? (
                <>
                  <span className="ceo-live-dot">·</span>
                  <span className="ceo-live-text" key={liveCur?.id ?? 0}>
                    {liveText}
                  </span>
                </>
              ) : null}
              <span className="ceo-thinking-enter">{liveDetailOpen ? '▾' : '▸'}</span>
            </button>
            {liveDetailOpen ? (
              <div className="ceo-live-detail">
                {liveTask ? (
                  <>
                    <div className="ceo-live-detail-title">{liveTask.title}</div>
                    <div className="muted ceo-live-detail-meta">
                      {liveTask.phase || liveText || t('ceo_thinking')}
                      {liveTask.kind === 'app' && liveTask.attempts > 0
                        ? ' · ' + t('ceo_attempts', { n: liveTask.attempts })
                        : ''}
                      {liveTask.model ? ' · ' + liveTask.model : ''}
                    </div>
                  </>
                ) : null}
                {liveTask?.logs && liveTask.logs.length > 0 ? (
                  <div className="ceo-live-detail-logs">
                    {liveTask.logs
                      .slice(-5)
                      .reverse()
                      .map((l, i) => (
                        <div key={i} className="ceo-live-detail-log">
                          <span className="muted">{fmtTime(l.at)}</span> {l.text}
                        </div>
                      ))}
                  </div>
                ) : null}
                <button
                  type="button"
                  className="ghost small"
                  style={{ marginTop: 6 }}
                  onClick={openActiveTaskRecords}
                >
                  {t('ceo_thinking_records')}
                </button>
              </div>
            ) : null}
          </div>
        ) : null}

        {curTasks
          .filter((t) => t.status === 'waiting' && !!t.plan)
          .slice(0, 6)
          .map((task) => renderTaskCard(task))}
        {/* 對話區只顯示需要你操作的卡（計畫等確認，或中斷後可重試／接手）；已結束的紀錄卡統一在「任務紀錄」查看 */}
        {(() => {
          const latest = [...curTasks]
            .filter((t) => !(t.status === 'waiting' && !!t.plan))
            .sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0))[0];
          if (!latest) return null;
          const staleRunning = (latest.status === 'running' || latest.status === 'planning') && !state.busy;
          const needsAction =
            !state.busy &&
            (latest.status === 'stopped' ||
              latest.status === 'failed' ||
              staleRunning ||
              (latest.status === 'awaiting' && !!latest.pendingQuestion));
          return needsAction ? renderTaskCard(latest) : null;
        })()}

        {hasTaskRecords && !lastReplyId ? (
          <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
            <button className="ghost small" onClick={() => openTaskRecords(latestRecordTaskId)}>
              {t('ceo_records')} ›
            </button>
          </div>
        ) : null}

        {flashMsg ? <div className="muted center">{flashMsg}</div> : null}
        {state.saveError ? <div className="err">{state.saveError}</div> : null}
        {speakErr ? <div className="err">{speakErr}</div> : null}
        <div ref={bottomRef} />
      </div>

      {pendingImages.length > 0 || pendingDocs.length > 0 ? (
        <div className="pending">
          {pendingImages.map((src, i) => (
            <div key={i} className="pending-item">
              <img src={mediaSrc(src)} alt="pending" />
              <button onClick={() => setPendingImages((prev) => prev.filter((_, j) => j !== i))}>✕</button>
            </div>
          ))}
          {pendingDocs.map((d, i) => (
            <div
              key={'doc' + i}
              className="pending-item"
              style={{ display: 'flex', alignItems: 'center', gap: 4, padding: '2px 6px', fontSize: 12 }}
            >
              <span>📄 {d.name}{d.chars ? '（' + d.chars.toLocaleString() + ' 字）' : ''}</span>
              <button onClick={() => setPendingDocs((prev) => prev.filter((_, j) => j !== i))}>✕</button>
            </div>
          ))}
        </div>
      ) : null}

      {curQueue.length > 0 ? (
        <div className="ceo-queue" style={{ display: 'block' }}>
          <div className="row" style={{ alignItems: 'center' }}>
            <div className="muted grow" style={{ fontSize: 12.5 }}>
              {state.busy
                ? `有 ${curQueue.length} 則訊息排隊中，上一個做完會自動接著處理`
                : `有 ${curQueue.length} 則訊息排隊中（剛剛被停止或 App 重開過），要接著跑請按「繼續送出」`}
            </div>
            {!state.busy ? (
              <button className="primary small" onClick={() => void resumeCeoQueue({ keys, settings })}>
                繼續送出
              </button>
            ) : null}
            <button className="ghost small" onClick={() => clearCeoQueue(state.activeGroupId)}>
              清除佇列
            </button>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 2, marginTop: 4 }}>
            {curQueue.map((q) => (
              <div key={q.id} className="row" style={{ alignItems: 'center', gap: 6 }}>
                <span className="muted grow" style={{ fontSize: 12, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  {(q.text || '').slice(0, 40)}
                  {(q.text || '').length > 40 ? '…' : ''}
                  {q.images?.length ? '（附 ' + q.images.length + ' 張圖）' : ''}
                </span>
                <button className="ghost small" onClick={() => removeCeoQueued(q.id)} title="移除這一則">
                  ✕
                </button>
              </div>
            ))}
          </div>
        </div>
      ) : null}
      {docBusy ? <div className="muted" style={{ padding: '2px 10px', fontSize: 12.5 }}>{docBusy}</div> : null}

      <div className="composer">
        {confirmClear ? (
          <div className="card confirm">
            <div>{t('ceo_confirm_clear')}（只會清掉 {groupLabel(curGroup)} 的對話與任務）</div>
            <div className="row" style={{ marginTop: 8 }}>
              <button
                className="danger"
                onClick={() => {
                  clearCeoChat();
                  setConfirmClear(false);
                }}
              >
                {t('clear')}
              </button>
              <button className="ghost" onClick={() => setConfirmClear(false)}>
                {t('cancel')}
              </button>
            </div>
          </div>
        ) : null}

        {toolsOpen ? (
          <div
            className={'tools' + ceoToolsDrag.dragClass}
            {...ceoToolsDrag.bind}
            onTouchStart={onBarTouchStart}
            onTouchEnd={onBarTouchEnd}
          >
            <button
              className="tool"
              data-drag-id="attach"
              style={ceoToolsDrag.styleFor('attach')}
              aria-label={t('ceo_attach_file')}
              title={t('ceo_attach_file')}
              onClick={() => {
                setToolsOpen(false);
                fileRef.current?.click();
              }}
            >
              <Icon name="attach" size={24} />
            </button>
            <button
              className="tool"
              data-drag-id="trash"
              style={ceoToolsDrag.styleFor('trash')}
              aria-label={t('clear_chat')}
              title={t('clear_chat')}
              disabled={state.busy || curMessages.length === 0}
              onClick={() => {
                setToolsOpen(false);
                setConfirmClear(true);
              }}
            >
              <Icon name="trash" size={22} />
            </button>
          </div>
        ) : null}
        <div className="composer-box">
          <textarea
            ref={inputRef}
            value={input}
            maxLength={6000}
            onChange={(e) => {
              setInput(e.target.value);
              growTextarea(e.currentTarget);
            }}
            onFocus={() => setToolsOpen(false)}
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                e.preventDefault();
                send();
              }
            }}
            placeholder={waitingTask ? t('ceo_input_ph_revise') : t('ceo_input_ph')}
            rows={1}
            style={{ resize: 'none', maxHeight: 120, overflowY: 'hidden' }}
          />
          <div className="composer-bar">
            <button
              className={'icon-btn' + (toolsOpen ? ' on' : '')}
              aria-label={t('tools_toggle')}
              title={t('tools_toggle')}
              onClick={() => setToolsOpen((v) => !v)}
            >
              <Icon name="plus" size={22} />
            </button>
            <div className="mode-toggle" role="group" aria-label={t('ceo_mode_label')}>
              <button
                className={ceoMode === 'plan' ? 'on' : ''}
                title={t('ceo_mode_plan_note')}
                onClick={() => changeCeoMode('plan')}
              >
                {t('ceo_mode_plan')}
              </button>
              <button
                className={ceoMode === 'exec' ? 'on' : ''}
                title={t('ceo_mode_exec_note')}
                onClick={() => changeCeoMode('exec')}
              >
                {t('ceo_mode_exec')}
              </button>
            </div>
            <div className="grow" />
            {state.busy && input.trim() ? (
              <button className="ghost small queue-btn" onClick={send} title="任務做完後自動處理這則訊息">
                {t('ceo_queue')}
              </button>
            ) : null}
            <button
              className={'icon-btn' + (listening ? ' mic-on' : '')}
              aria-label={listening ? t('ceo_mic_stop') : t('ceo_mic')}
              title={listening ? t('ceo_mic_stop') : micAvail ? t('ceo_mic') : t('ceo_mic_note')}
              onClick={() => void toggleMic()}
            >
              <Icon name="mic" size={22} />
            </button>
            {state.busy ? (
              <button className="icon-btn send-btn stop" aria-label={t('stop')} title={t('stop')} onClick={() => stopCeo()}>
                <Icon name="stop" size={20} />
              </button>
            ) : (
              <button
                className="icon-btn send-btn"
                aria-label={t('send')}
                title={t('send')}
                disabled={!input.trim()}
                onClick={send}
              >
                <Icon name="send" size={21} />
              </button>
            )}
          </div>
        </div>
      </div>

      {recordsOpen ? (
        <div className="lightbox" onClick={() => setRecordsOpen(false)}>
          <div className="lightbox-box records-box" onClick={(e) => e.stopPropagation()}>
            <div className="row" style={{ alignItems: 'center', marginBottom: 8 }}>
              <div className="grow" style={{ fontWeight: 600 }}>{t('ceo_records')}</div>
              <button className="ghost small" onClick={() => setRecordsOpen(false)}>
                {t('close')}
              </button>
            </div>
            <div className="row wrap" style={{ gap: 4, marginBottom: 8 }}>
              {([
                ['all', '全部'],
                ['success', '成功'],
                ['failed', '失敗'],
                ['stopped', '已停止'],
              ] as const).map(([k, label]) => (
                <button
                  key={k}
                  className={(recordFilter === k ? 'primary' : 'ghost') + ' small'}
                  onClick={() => setRecordFilter(k)}
                >
                  {label}
                </button>
              ))}
            </div>
            {curTasks.filter((x) => x.status !== 'waiting' && (recordFilter === 'all' || x.status === recordFilter)).length === 0 ? (
              <div className="muted center" style={{ padding: '18px 0' }}>{t('ceo_records_empty')}</div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {curTasks
                  .filter((x) => x.status !== 'waiting' && (recordFilter === 'all' || x.status === recordFilter))
                  .map((task) => renderTaskCard(task))}
              </div>
            )}
          </div>
        </div>
      ) : null}

      {groupRenameId ? (
        <div className="lightbox" onClick={() => setGroupRenameId('')}>
          <div className="lightbox-box" style={{ maxWidth: 360, padding: 16 }} onClick={(e) => e.stopPropagation()}>
            <div style={{ fontWeight: 600, marginBottom: 8 }}>幫這一組改名</div>
            <input
              autoFocus
              value={groupRenameText}
              maxLength={16}
              onChange={(e) => setGroupRenameText(e.target.value)}
              placeholder="例：App 開發"
              style={{ width: '100%' }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') submitGroupRename();
              }}
            />
            <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>最多 16 個字；不填就維持原本的名稱。</div>
            <div className="row" style={{ marginTop: 10, gap: 8 }}>
              <button
                className="primary small"
                onClick={() => submitGroupRename()}
              >
                儲存
              </button>
              <button className="ghost small" onClick={() => setGroupRenameId('')}>
                {t('cancel')}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {groupDelId ? (
        <div className="lightbox" onClick={() => setGroupDelId('')}>
          <div className="lightbox-box" style={{ maxWidth: 360, padding: 16 }} onClick={(e) => e.stopPropagation()}>
            {(() => {
              const g = state.groups.find((x) => x.id === groupDelId);
              if (!g) return null;
              const msgs = state.messages.filter((m) => m.groupId === g.id).length;
              const tks = state.tasks.filter((t) => t.groupId === g.id).length;
              const runningHere = state.busy && state.tasks.some((t) => t.groupId === g.id && (t.status === 'running' || t.status === 'planning'));
              return (
                <>
                  <div style={{ fontWeight: 600, marginBottom: 8 }}>刪除「{groupLabel(g)}」？</div>
                  <div className="muted" style={{ fontSize: 13 }}>
                    這一組有 {msgs} 則訊息、{tks} 筆任務紀錄，確認後會一起刪除，無法復原。
                  </div>
                  {runningHere ? (
                    <div className="err" style={{ marginTop: 6 }}>這一組有任務正在執行，請先停止或等它完成再刪除。</div>
                  ) : null}
                  <div className="row" style={{ marginTop: 10, gap: 8 }}>
                    <button
                      className="danger small"
                      disabled={runningHere}
                      onClick={() => {
                        deleteCeoGroup(g.id);
                        setGroupDelId('');
                        flash('已刪除 ' + groupLabel(g));
                      }}
                    >
                      刪除整組
                    </button>
                    <button className="ghost small" onClick={() => setGroupDelId('')}>
                      {t('cancel')}
                    </button>
                  </div>
                </>
              );
            })()}
          </div>
        </div>
      ) : null}

      {msgDelId ? (
        <div className="lightbox" onClick={() => setMsgDelId('')}>
          <div className="lightbox-box" style={{ maxWidth: 360, padding: 16 }} onClick={(e) => e.stopPropagation()}>
            {(() => {
              const mm = state.messages.find((x) => x.id === msgDelId);
              if (!mm) return null;
              return (
                <>
                  <div style={{ fontWeight: 600, marginBottom: 8 }}>刪除這則訊息？</div>
                  <div className="muted" style={{ fontSize: 13, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                    「{(mm.text || '').slice(0, 120)}{(mm.text || '').length > 120 ? '…' : ''}」
                  </div>
                  <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>刪除後無法復原。</div>
                  <div className="row" style={{ marginTop: 10, gap: 8 }}>
                    <button
                      className="danger small"
                      onClick={() => {
                        if (jumpId === mm.id) setJumpId('');
                        deleteCeoMessage(mm.id);
                        setMsgDelId('');
                      }}
                    >
                      刪除訊息
                    </button>
                    <button className="ghost small" onClick={() => setMsgDelId('')}>
                      {t('cancel')}
                    </button>
                  </div>
                </>
              );
            })()}
          </div>
        </div>
      ) : null}

      {taskDelId ? (
        <div className="lightbox" onClick={() => setTaskDelId('')}>
          <div className="lightbox-box" style={{ maxWidth: 360, padding: 16 }} onClick={(e) => e.stopPropagation()}>
            {(() => {
              const tk = state.tasks.find((x) => x.id === taskDelId);
              if (!tk) return null;
              return (
                <>
                  <div style={{ fontWeight: 600, marginBottom: 8 }}>刪除任務？</div>
                  <div className="muted" style={{ fontSize: 13 }}>
                    「{tk.title}」的任務紀錄會從列表刪掉，已經推上 GitHub 的 commit 不受影響。
                  </div>
                  <div className="row" style={{ marginTop: 10, gap: 8 }}>
                    <button
                      className="danger small"
                      onClick={() => {
                        deleteCeoTask(tk.id);
                        setTaskDelId('');
                        flash('已刪除任務');
                      }}
                    >
                      刪除任務
                    </button>
                    <button className="ghost small" onClick={() => setTaskDelId('')}>
                      {t('cancel')}
                    </button>
                  </div>
                </>
              );
            })()}
          </div>
        </div>
      ) : null}

      {searchOpen ? (
        <div className="lightbox" onClick={closeSearch}>
          <div className="lightbox-box diff-box" onClick={(e) => e.stopPropagation()}>
            <div className="row" style={{ alignItems: 'center', marginBottom: 8 }}>
              <div className="grow" style={{ fontWeight: 600 }}>搜尋對話</div>
              <button className="ghost small" onClick={closeSearch}>
                {t('close')}
              </button>
            </div>
            <input
              autoFocus
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="輸入關鍵字，跨所有組別找訊息"
              style={{ width: '100%', marginBottom: 8 }}
            />
            {searchTrim ? (
              <div className="muted" style={{ fontSize: 12, marginBottom: 6 }}>
                共 {searchAll.length} 筆{searchAll.length > 60 ? '，只顯示最近 60 筆' : ''}
              </div>
            ) : null}
            <div style={{ maxHeight: '55vh', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 6 }}>
              {searchHits.map((m) => {
                const g = state.groups.find((x) => x.id === (m.groupId || state.groups[0]?.id));
                return (
                  <button
                    key={m.id}
                    className="card"
                    style={{ textAlign: 'left', margin: 0, padding: 8, cursor: 'pointer' }}
                    onClick={() => {
                      if (g && g.id !== state.activeGroupId) {
                        setActiveCeoGroup(g.id);
                        flash('已切到 ' + groupLabel(g) + '，並跳到這則訊息');
                      }
                      setJumpId(m.id);
                      closeSearch();
                    }}
                  >
                    <div className="muted" style={{ fontSize: 11.5 }}>
                      {groupLabel(g)} · {m.role === 'user' ? '我' : 'CEO'} · {fmtAgo(m.at)}
                    </div>
                    <div style={{ fontSize: 13, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                      {(m.text || '').slice(0, 180)}
                    </div>
                  </button>
                );
              })}
              {searchTrim && searchAll.length === 0 ? (
                <div className="muted" style={{ padding: 8 }}>找不到符合的訊息</div>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}

      {diff ? (
        <div className="lightbox" onClick={() => setDiff(null)}>
          <div className="lightbox-box diff-box" onClick={(e) => e.stopPropagation()}>
            <div className="row" style={{ alignItems: 'center', marginBottom: 8 }}>
              <div className="grow" style={{ fontWeight: 600, wordBreak: 'break-word' }}>
                查看變更：{diff.title}
              </div>
              <button className="ghost small" onClick={() => setDiff(null)}>
                {t('close')}
              </button>
            </div>
            {diff.loading ? <div className="muted center" style={{ padding: 16 }}>載入變更中…</div> : null}
            {diff.err ? <div className="err">{diff.err}</div> : null}
            {diff.detail ? (
              <div style={{ maxHeight: '70vh', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 10 }}>
                {diff.detail.stats ? (
                  <div className="muted" style={{ fontSize: 12.5 }}>
                    共 {diff.detail.files?.length || 0} 個檔案 · +{diff.detail.stats.additions} −{diff.detail.stats.deletions} 行
                    {diff.detail.html_url ? (
                      <>
                        {' · '}
                        <a href={diff.detail.html_url} target="_blank" rel="noreferrer" className="link">
                          在 GitHub 看
                        </a>
                      </>
                    ) : null}
                  </div>
                ) : null}
                {(diff.detail.files || []).map((f) => (
                  <div key={f.filename} className="diff-file">
                    <div style={{ fontSize: 13, fontWeight: 600, wordBreak: 'break-all' }}>
                      {f.filename}
                      <span className="muted" style={{ fontWeight: 400, marginLeft: 6 }}>
                        {f.status === 'added' ? '新增' : f.status === 'removed' ? '刪除' : f.status === 'renamed' ? '改名' : '修改'}
                        {' '}+{f.additions} −{f.deletions}
                      </span>
                    </div>
                    {f.patch ? (
                      <pre className="diff-patch">{f.patch}</pre>
                    ) : (
                      <div className="muted" style={{ fontSize: 12 }}>（這個檔案沒有文字差異，可能是二進位檔或太長）</div>
                    )}
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        </div>
      ) : null}

      <input
        ref={fileRef}
        type="file"
        accept={
          isNative()
            ? '*/*'
            : 'image/*,.pdf,.docx,.xlsx,.pptx,.txt,.md,.json,.csv,.log,.js,.ts,.tsx,.py,.java,.kt,.xml,.yml,.yaml,.html,.css'
        }
        multiple
        style={{ display: 'none' }}
        onChange={(e) => void onPickFile(e)}
      />
    </div>
  );
}

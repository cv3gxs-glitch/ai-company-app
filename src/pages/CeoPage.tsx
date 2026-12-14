import { useEffect, useRef, useState } from 'react';
import { Capacitor } from '@capacitor/core';
import { Icon } from '../components/icons';
import { Markdown } from '../components/Markdown';
import { downloadAndInstallApk } from '../lib/apk';
import { ensureRepo, getLogin, getRepo } from '../lib/githubBuild';
import { readImageDataUrl } from '../lib/image';
import { useStickToBottom } from '../lib/useStickToBottom';
import { t } from '../lib/i18n';
import type { AppSettings, KeyEntry } from '../lib/store';
import {
  approveCeoPlan,
  cancelCeoTask,
  ensureCeoHydrated,
  resumeCeoTask,
  revertCeoToStable,
  reviseCeoPlan,
  sendCeoMessage,
  stopCeo,
} from '../lib/ceoAgent';
import { clearRepoMemory, formatRepoMemory, getRepoMemory, type RepoMemory } from '../lib/ceoMemory';
import {
  clearCeoChat,
  deleteCeoTask,
  loadCeoRepo,
  loadGhConn,
  saveCeoRepo,
  saveGhConn,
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
}

function fmtAgo(ts: number): string {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return hh + ':' + mm;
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
  if (s === 'running') return t('ceo_status_running');
  if (s === 'success') return t('ceo_status_success');
  if (s === 'failed') return t('ceo_status_failed');
  return t('ceo_status_stopped');
}

function statusColor(s: CeoTask['status']): string {
  if (s === 'success') return 'var(--ok, #15803d)';
  if (s === 'failed') return 'var(--danger)';
  if (s === 'running' || s === 'planning') return 'var(--primary)';
  if (s === 'waiting') return '#d97706';
  return 'var(--muted)';
}

function mediaSrc(src: string): string {
  if (!src) return '';
  if (/^(data:|https?:|blob:|content:)/i.test(src)) return src;
  try {
    return Capacitor.convertFileSrc(src);
  } catch {
    return src;
  }
}

function PlanBlock({ plan }: { plan: CeoPlan }) {
  const stepIcon = (s: 'pending' | 'doing' | 'done') => (s === 'done' ? '✓' : s === 'doing' ? '◐' : '○');
  const stepColor = (s: 'pending' | 'doing' | 'done') =>
    s === 'done' ? 'var(--ok, #15803d)' : s === 'doing' ? 'var(--primary)' : 'var(--muted)';
  return (
    <div style={{ marginTop: 8, paddingTop: 8, borderTop: '1px solid var(--border, #ddd)', fontSize: 13.5 }}>
      <div style={{ fontWeight: 600 }}>📋 {plan.goal}</div>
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

export default function CeoPage({ keys, settings }: Props) {
  const state = useCeoState();
  const [input, setInput] = useState('');
  const [pendingImages, setPendingImages] = useState<string[]>([]);
  const [pendingDocs, setPendingDocs] = useState<PendingDoc[]>([]);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [repoInput, setRepoInput] = useState('');
  const [tokenInput, setTokenInput] = useState('');
  const [login, setLogin] = useState('');
  const [visibility, setVisibility] = useState<'public' | 'private'>('private');
  const [cfgBusy, setCfgBusy] = useState('');
  const [cfgMsg, setCfgMsg] = useState('');
  const [cfgErr, setCfgErr] = useState('');
  const [apk, setApk] = useState<Record<string, ApkState>>({});
  const [confirmClear, setConfirmClear] = useState(false);
  const [revertConfirmId, setRevertConfirmId] = useState('');
  const [mem, setMem] = useState<RepoMemory | null>(null);
  const [memMsg, setMemMsg] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const busyRef = useRef(false);

  useEffect(() => {
    void ensureCeoHydrated();
    void (async () => {
      const [repo, conn] = await Promise.all([loadCeoRepo(), loadGhConn()]);
      setRepoInput(repo);
      setTokenInput(conn.token);
      setLogin(conn.login);
      setVisibility(conn.visibility);
      if (!repo || !conn.token) setSettingsOpen(true);
    })();
  }, []);

  useEffect(() => {
    busyRef.current = state.busy;
  }, [state.busy]);

  useEffect(() => {
    if (!settingsOpen) return;
    let alive = true;
    void (async () => {
      try {
        const m = await getRepoMemory(repoInput.trim() || '_assistant');
        if (alive) setMem(m);
      } catch {
        if (alive) setMem(null);
      }
    })();
    return () => {
      alive = false;
    };
  }, [settingsOpen, repoInput]);

  const stickKey =
    state.messages.length +
    '|' +
    (state.stage || '') +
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
      .join(',');
  useStickToBottom(bottomRef, stickKey, true);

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
      } else {
        try {
          if (f.size <= 300000) {
            const text = await f.text();
            if (text.trim()) nextDocs.push({ name: f.name, text: text.slice(0, 60000) });
          }
        } catch {
          /* 讀不到的文字檔略過 */
        }
      }
    }
    if (nextImages.length) setPendingImages((prev) => [...prev, ...nextImages].slice(0, 4));
    if (nextDocs.length) setPendingDocs((prev) => [...prev, ...nextDocs].slice(0, 3));
  }

  function send(): void {
    const text = input.trim();
    if (!text || state.busy) return;
    const images = pendingImages;
    const docsText = pendingDocs.map((d) => '【' + d.name + '】\n' + d.text).join('\n\n');
    setInput('');
    setPendingImages([]);
    setPendingDocs([]);
    const waiting = state.tasks.find((x) => x.status === 'waiting' && !!x.plan);
    if (waiting) {
      void reviseCeoPlan(waiting.id, text, { keys, settings, images, docsText });
    } else {
      void sendCeoMessage(text, { keys, settings, images, docsText });
    }
  }

  async function saveConfig(verifyOnly: boolean): Promise<void> {
    const token = tokenInput.trim();
    const repo = repoInput.trim();
    setCfgMsg('');
    setCfgErr('');
    if (!token) {
      setCfgErr(t('ceo_token_needed'));
      return;
    }
    setCfgBusy(verifyOnly ? 'verify' : 'save');
    try {
      const user = await getLogin(token);
      setLogin(user.login);
      if (verifyOnly) {
        if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
          setCfgErr(t('ceo_repo_invalid'));
          setCfgBusy('');
          return;
        }
        const [owner, name] = repo.split('/');
        const info = await getRepo(token, owner, name);
        setCfgMsg(t('ceo_verified_repo', { repo: info.full_name, branch: info.default_branch }));
        setCfgBusy('');
        return;
      }
      await saveGhConn({ token, login: user.login, visibility });
      await saveCeoRepo(repo);
      setCfgMsg(t('ceo_saved'));
      setSettingsOpen(false);
    } catch (e) {
      setCfgErr(e instanceof Error ? e.message : String(e));
    } finally {
      setCfgBusy('');
    }
  }

  async function createRepo(): Promise<void> {
    const token = tokenInput.trim();
    const repo = repoInput.trim();
    setCfgMsg('');
    setCfgErr('');
    if (!token || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
      setCfgErr(t('ceo_repo_invalid'));
      return;
    }
    setCfgBusy('create');
    try {
      const user = await getLogin(token);
      setLogin(user.login);
      const [owner, name] = repo.split('/');
      if (owner !== user.login) {
        setCfgErr(t('ceo_create_own_only', { login: user.login }));
        setCfgBusy('');
        return;
      }
      const r = await ensureRepo(token, name, visibility === 'private');
      await saveGhConn({ token, login: user.login, visibility });
      await saveCeoRepo(repo);
      setCfgMsg(r.created ? t('ceo_repo_created', { repo }) : t('ceo_repo_exists', { repo }));
    } catch (e) {
      setCfgErr(e instanceof Error ? e.message : String(e));
    } finally {
      setCfgBusy('');
    }
  }

  async function clearMemory(): Promise<void> {
    try {
      await clearRepoMemory(repoInput.trim() || '_assistant');
      setMem(null);
      setMemMsg(t('ceo_memory_cleared'));
    } catch {
      setMemMsg('');
    }
  }

  async function install(task: CeoTask): Promise<void> {
    if (!task.apkUrl) return;
    setApk((m) => ({ ...m, [task.id]: { busy: true, pct: -1, msg: '' } }));
    const conn = await loadGhConn();
    const r = await downloadAndInstallApk(
      task.apkUrl,
      (pct) => {
        setApk((m) => ({
          ...m,
          [task.id]: { ...(m[task.id] || { busy: true, pct: -1, msg: '' }), pct },
        }));
      },
      conn.token || undefined,
    );
    setApk((m) => ({
      ...m,
      [task.id]: {
        busy: false,
        pct: -1,
        msg: r.ok
          ? t('ceo_install_opened')
          : r.needPermission
            ? t('ceo_install_permission')
            : r.error === 'web'
              ? t('ceo_install_web')
              : t('ceo_install_failed', { err: r.error || '' }),
      },
    }));
  }

  const repoShown = repoInput.trim();
  const waitingTask = state.tasks.find((x) => x.status === 'waiting' && !!x.plan);

  return (
    <div className="chat-wrap">
      <div className="chat-top">
        <div
          className="chat-head grow"
          style={{ position: 'static', padding: 0, borderBottom: 0, background: 'transparent', zIndex: 'auto' }}
        >
          <select
            value={state.modelChoice}
            onChange={(e) => setCeoModelChoice(e.target.value)}
            aria-label={t('ceo_model')}
          >
            <option value="">{t('auto_pick')}</option>
            <option value="local">{t('local_gemma')}</option>
            {keys.map((k) => (
              <option key={k.id} value={'key:' + k.id}>
                {k.label} · {k.model}
              </option>
            ))}
          </select>
          <button
            className={'ghost small' + (settingsOpen ? ' on' : '')}
            onClick={() => setSettingsOpen((v) => !v)}
            aria-label={t('ceo_settings')}
          >
            <Icon name="settings" size={18} />
          </button>
        </div>
        <span className="tps" style={{ maxWidth: '38%', overflow: 'hidden', textOverflow: 'ellipsis' }}>
          {state.busy ? state.stage : repoShown}
        </span>
      </div>

      {settingsOpen ? (
        <div className="card" style={{ margin: '10px 12px 0' }}>
          <div style={{ fontWeight: 600, marginBottom: 8 }}>{t('ceo_settings')}</div>
          <div className="muted" style={{ marginBottom: 8 }}>
            {t('ceo_settings_hint')}
          </div>
          <label className="muted" style={{ display: 'block', marginBottom: 4 }}>
            {t('ceo_repo')}
          </label>
          <input
            type="text"
            value={repoInput}
            onChange={(e) => {
              setRepoInput(e.target.value);
              setMemMsg('');
            }}
            placeholder="owner/repo"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            style={{ width: '100%', marginBottom: 8 }}
          />
          <label className="muted" style={{ display: 'block', marginBottom: 4 }}>
            {t('ceo_token')}
          </label>
          <input
            type="password"
            value={tokenInput}
            onChange={(e) => setTokenInput(e.target.value)}
            placeholder="ghp_… / github_pat_…"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            style={{ width: '100%', marginBottom: 8 }}
          />
          <div className="row" style={{ alignItems: 'center', marginBottom: 8, gap: 8 }}>
            <span className="muted grow">{login ? t('ceo_login', { login }) : t('ceo_not_verified')}</span>
            <select
              value={visibility}
              onChange={(e) => setVisibility(e.target.value === 'public' ? 'public' : 'private')}
              style={{ width: 120 }}
            >
              <option value="private">{t('ceo_private')}</option>
              <option value="public">{t('ceo_public')}</option>
            </select>
          </div>
          <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
            <button className="primary small" disabled={!!cfgBusy} onClick={() => void saveConfig(false)}>
              {cfgBusy === 'save' ? t('processing') : t('ceo_save')}
            </button>
            <button className="ghost small" disabled={!!cfgBusy} onClick={() => void saveConfig(true)}>
              {cfgBusy === 'verify' ? t('processing') : t('ceo_verify')}
            </button>
            <button className="ghost small" disabled={!!cfgBusy} onClick={() => void createRepo()}>
              {cfgBusy === 'create' ? t('processing') : t('ceo_create_repo')}
            </button>
          </div>
          {cfgMsg ? <div className="muted" style={{ marginTop: 8 }}>{cfgMsg}</div> : null}
          {cfgErr ? <div className="err" style={{ marginTop: 8 }}>{cfgErr}</div> : null}
          <div style={{ marginTop: 10, borderTop: '1px solid var(--border, #ddd)', paddingTop: 8 }}>
            <div className="row" style={{ alignItems: 'center', gap: 8 }}>
              <div style={{ fontWeight: 600, flex: 1 }}>{t('ceo_memory')}</div>
              <button className="ghost small" disabled={!mem} onClick={() => void clearMemory()}>
                {t('ceo_memory_clear')}
              </button>
            </div>
            <div className="muted" style={{ whiteSpace: 'pre-wrap', fontSize: 12.5, marginTop: 4 }}>
              {formatRepoMemory(mem)}
            </div>
            {memMsg ? <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>{memMsg}</div> : null}
          </div>
        </div>
      ) : null}

      <div className="thread">
        {state.messages.length === 0 ? (
          <div className="empty">
            <div style={{ fontWeight: 600, marginBottom: 6 }}>{t('ceo_empty_title')}</div>
            <div>{t('ceo_empty')}</div>
          </div>
        ) : null}

        {state.messages.map((m) => {
          if (m.role === 'user') {
            return (
              <div key={m.id} className="msg user">
                {m.images && m.images.length > 0 ? (
                  <div className="msg-images">
                    {m.images.map((src, i) => (
                      <div className="msg-image" key={i}>
                        <img src={src} alt="image" />
                      </div>
                    ))}
                  </div>
                ) : null}
                <div className="msg-text">{m.text}</div>
              </div>
            );
          }
          if (m.kind === 'error') {
            return (
              <div key={m.id} className="err">
                {m.text}
              </div>
            );
          }
          if (m.kind === 'note') {
            return (
              <div key={m.id} className="muted" style={{ padding: '0 4px' }}>
                {m.text}
              </div>
            );
          }
          return (
            <div key={m.id} className="msg ai">
              {m.images && m.images.length > 0 ? (
                <div className="msg-images">
                  {m.images.map((src, i) => (
                    <div className="msg-image" key={i}>
                      <img src={src} alt="image" />
                    </div>
                  ))}
                </div>
              ) : null}
              {m.audios && m.audios.length > 0
                ? m.audios.map((src, i) => (
                    <audio key={i} controls src={mediaSrc(src)} style={{ width: '100%', marginTop: 4 }} />
                  ))
                : null}
              {m.videos && m.videos.length > 0
                ? m.videos.map((src, i) => (
                    <video
                      key={i}
                      controls
                      playsInline
                      src={mediaSrc(src)}
                      style={{ width: '100%', maxHeight: 300, borderRadius: 8, marginTop: 4, background: '#000' }}
                    />
                  ))
                : null}
              <div className="msg-text md">
                <Markdown text={m.text} />
              </div>
              <div className="cite">{fmtAgo(m.at)}</div>
            </div>
          );
        })}

        {state.busy ? (
          <div className="msg ai muted">
            <span>{state.stage || t('processing')}</span>
          </div>
        ) : null}

        {state.tasks.slice(0, 6).map((task) => {
          const a = apk[task.id];
          const running = (task.status === 'running' || task.status === 'planning') && state.busy && state.activeTaskId === task.id;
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
            <div key={task.id} className="card" style={{ margin: '0 0 2px' }}>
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
                {task.repo ? ' · ' + task.repo : ''}
              </div>
              {usageText || (task.kind === 'app' && task.attempts > 0) ? (
                <div className="muted" style={{ marginTop: 2, fontSize: 12 }}>
                  {usageText}
                  {usageText && task.kind === 'app' && task.attempts > 0 ? ' · ' : ''}
                  {task.kind === 'app' && task.attempts > 0 ? t('ceo_compile_count', { n: task.attempts }) : ''}
                </div>
              ) : null}
              {task.plan ? <PlanBlock plan={task.plan} /> : null}
              {task.error ? (
                <div className="err" style={{ marginTop: 6, whiteSpace: 'pre-wrap' }}>
                  {task.error}
                </div>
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
                <details style={{ marginTop: 6 }}>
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
                  <button className="primary small" disabled={!!a?.busy} onClick={() => void install(task)}>
                    {t('ceo_install_apk')}
                  </button>
                ) : null}
                {waiting && !state.busy ? (
                  <>
                    <button
                      className="primary small"
                      onClick={() => void approveCeoPlan(task.id, { keys, settings })}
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
                {(task.status === 'stopped' || task.status === 'failed') && !state.busy ? (
                  <button className="ghost small" onClick={() => void resumeCeoTask(task.id, { keys, settings })}>
                    {t('ceo_continue')}
                  </button>
                ) : null}
                {task.kind === 'app' && task.commitUrl && !running && !waiting && !state.busy ? (
                  <button className="ghost small" onClick={() => setRevertConfirmId(task.id)}>
                    {t('ceo_revert')}
                  </button>
                ) : null}
                {!running && !waiting ? (
                  <button className="ghost small" onClick={() => deleteCeoTask(task.id)}>
                    {t('delete')}
                  </button>
                ) : null}
              </div>
            </div>
          );
        })}
        <div ref={bottomRef} />
      </div>

      {pendingImages.length > 0 || pendingDocs.length > 0 ? (
        <div className="pending">
          {pendingImages.map((src, i) => (
            <div key={i} className="pending-item">
              <img src={src} alt="pending" />
              <button onClick={() => setPendingImages((prev) => prev.filter((_, j) => j !== i))}>✕</button>
            </div>
          ))}
          {pendingDocs.map((d, i) => (
            <div
              key={'doc' + i}
              className="pending-item"
              style={{ display: 'flex', alignItems: 'center', gap: 4, padding: '2px 6px', fontSize: 12 }}
            >
              <span>📄 {d.name}</span>
              <button onClick={() => setPendingDocs((prev) => prev.filter((_, j) => j !== i))}>✕</button>
            </div>
          ))}
        </div>
      ) : null}

      <div className="composer">
        {confirmClear ? (
          <div className="card confirm" style={{ margin: 0 }}>
            <div>{t('ceo_confirm_clear')}</div>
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
        <div className="row" style={{ alignItems: 'flex-end' }}>
          <button
            className="ghost"
            style={{ flex: 'none', width: 42, padding: 0 }}
            aria-label={t('attach_image')}
            title={t('attach_image')}
            onClick={() => fileRef.current?.click()}
          >
            <Icon name="attach" size={20} />
          </button>
          <textarea
            ref={inputRef}
            className="grow"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder={waitingTask ? t('ceo_input_ph_revise') : t('ceo_input_ph')}
            rows={1}
          />
          {state.busy ? (
            <button className="danger" style={{ flex: 'none' }} onClick={() => stopCeo()}>
              {t('stop')}
            </button>
          ) : (
            <div className="row" style={{ flex: 'none', gap: 6 }}>
              <button
                className="ghost"
                style={{ padding: '0 10px' }}
                aria-label={t('clear_chat')}
                title={t('clear_chat')}
                disabled={state.messages.length === 0}
                onClick={() => setConfirmClear(true)}
              >
                <Icon name="trash" size={18} />
              </button>
              <button className="primary" onClick={send} disabled={!input.trim()}>
                {t('send')}
              </button>
            </div>
          )}
        </div>
      </div>

      <input
        ref={fileRef}
        type="file"
        accept="image/*,.txt,.md,.json,.csv,.log,.js,.ts,.tsx,.py,.java,.kt,.xml,.yml,.yaml,.html,.css"
        multiple
        style={{ display: 'none' }}
        onChange={(e) => void onPickFile(e)}
      />
    </div>
  );
}

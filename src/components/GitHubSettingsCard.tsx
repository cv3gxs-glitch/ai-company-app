import { useEffect, useState } from 'react';
import { billingActions, deleteRepo, ensureRepo, getLogin, getRepo, listMyRepos, setRepoVisibility, type BillingActions, type GhRepoItem } from '../lib/githubBuild';
import { loadCeoRepo, loadGhConn, saveCeoRepo, saveGhConn, loadPendingRepoRestores, removePendingRepoRestore, type PendingRepoRestore } from '../lib/ceoStore';
import { recoverPendingRepoRestores } from '../lib/ceoAgent';
import { t } from '../lib/i18n';

/**
 * GitHub 與 CEO 共用設定卡：
 * 編譯機、CEO 的 GitHub token 與 CEO 目標 repo 都在這裡設定，兩邊讀同一組儲存鍵。
 * v0.50.74：還原 v0.50.70 精簡時遺失的 repo 公開/私有切換、目標 repo、
 * repo 清單管理、Actions 額度與待還原私有（後端與 i18n 一直都在，只少 UI）。
 * v0.50.75：專案記憶編輯 UI 依使用者決定移除，既有內容遷移到長期記憶。
 * token 不預填進輸入框（只露尾碼），留空＝沿用已儲存的 token。
 */
export default function GitHubSettingsCard() {
  const [tokenInput, setTokenInput] = useState('');
  const [savedToken, setSavedToken] = useState('');
  const [clearConfirm, setClearConfirm] = useState(false);
  const [pendingVis, setPendingVis] = useState<'public' | 'private' | null>(null);
  const [repoInput, setRepoInput] = useState('');
  const [login, setLogin] = useState('');
  const [verified, setVerified] = useState(false);
  // token 驗證前不顯示「已儲存」：checking=查證中、bad=查證失敗
  const [tokenCheck, setTokenCheck] = useState<'none' | 'checking' | 'ok' | 'bad'>('none');
  // tri-state：還沒向 GitHub 查證前顯示「未知」，不假裝私有
  const [visibility, setVisibility] = useState<'public' | 'private' | 'unknown'>('unknown');
  /** 未知 visibility 永不存成 private：沿用先前已存值（沒有才不寫這欄的
   *  呼叫端改走 preserveVisibility）。 */
  async function preserveVisibility(): Promise<'public' | 'private'> {
    if (visibility !== 'unknown') return visibility;
    const conn = await loadGhConn();
    return conn.visibility;
  }
  const [autoPublic, setAutoPublic] = useState(false);
  const [autoDownload, setAutoDownload] = useState(true);
  const [billing, setBilling] = useState<BillingActions | null>(null);
  const [billingBusy, setBillingBusy] = useState(false);
  const [billingChecked, setBillingChecked] = useState(false);
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');
  const [repos, setRepos] = useState<GhRepoItem[]>([]);
  const [reposBusy, setReposBusy] = useState(false);
  const [reposErr, setReposErr] = useState('');
  const [reposMsg, setReposMsg] = useState('');
  const [repoQuery, setRepoQuery] = useState('');
  const [newRepoName, setNewRepoName] = useState('');
  const [deleteConfirm, setDeleteConfirm] = useState('');
  const [pendingRestores, setPendingRestores] = useState<PendingRepoRestore[]>([]);

  async function refreshPendingRestores(): Promise<void> {
    setPendingRestores(await loadPendingRepoRestores());
  }

  async function restorePendingItem(item: PendingRepoRestore): Promise<void> {
    const tk = (tokenInput.trim() || savedToken);
    if (!tk) {
      setErr(t('ceo_token_needed'));
      return;
    }
    setBusy('restore');
    setErr('');
    setMsg('');
    try {
      const info = await setRepoVisibility(tk, item.owner, item.repo, true);
      if (info && info.private) {
        await removePendingRepoRestore(item.owner, item.repo);
        setMsg(t('gh_restore_private_ok', { repo: item.owner + '/' + item.repo }));
        await refreshPendingRestores();
      } else {
        setErr(t('gh_restore_private_failed', { repo: item.owner + '/' + item.repo }));
      }
    } catch (e) {
      setErr(t('gh_restore_private_failed', { repo: item.owner + '/' + item.repo, m: e instanceof Error ? e.message : String(e) }));
    } finally {
      setBusy('');
    }
  }

  useEffect(() => {
    void (async () => {
      const [repo, conn] = await Promise.all([loadCeoRepo(), loadGhConn()]);
      setRepoInput(repo);
      setSavedToken(conn.token);
      setLogin('');
      setVerified(false);
      setTokenCheck(conn.token ? 'checking' : 'none');
      setAutoPublic(!!conn.autoPublicOnBuild);
      setAutoDownload(conn.autoDownloadApk !== false);
      if (conn.token) {
        try {
          void recoverPendingRepoRestores().then(() => refreshPendingRestores());
          const user = await getLogin(conn.token);
          setLogin(user.login);
          setVerified(true);
          setTokenCheck('ok');
          void refreshBilling(conn.token, user.login);
          if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo.trim())) {
            const [own, rep] = repo.trim().split('/');
            try {
              const info = await getRepo(conn.token, own, rep);
              setVisibility(info.private ? 'private' : 'public');
              await saveGhConn({ token: conn.token, login: user.login, visibility: info.private ? 'private' : 'public' });
            } catch {
              /* 查不到維持未知，不假裝 */
            }
          }
          void refreshRepos(conn.token);
        } catch (e) {
          setVerified(false);
          setTokenCheck('bad');
          setReposErr(t('gh_token_invalid'));
          void e;
        }
      }
    })();
  }, []);

  async function refreshBilling(rawToken?: string, rawLogin?: string): Promise<void> {
    const tk = ((rawToken ?? tokenInput).trim() || savedToken);
    let lg = (rawLogin ?? login).trim();
    if (!tk) return;
    setBillingBusy(true);
    try {
      if (!lg) {
        try {
          lg = (await getLogin(tk)).login;
          setLogin(lg);
        } catch {
          lg = '';
        }
      }
      const info = lg ? await billingActions(tk, lg) : null;
      setBilling(info);
      setBillingChecked(true);
    } finally {
      setBillingBusy(false);
    }
  }

  async function setAutoPublicFlag(on: boolean): Promise<void> {
    setAutoPublic(on);
    await saveGhConn({
      token: savedToken,
      login,
      visibility: await preserveVisibility(),
      autoPublicOnBuild: on,
      autoDownloadApk: autoDownload,
    });
  }

  async function setAutoDownloadFlag(on: boolean): Promise<void> {
    setAutoDownload(on);
    await saveGhConn({
      token: savedToken,
      login,
      visibility: await preserveVisibility(),
      autoPublicOnBuild: autoPublic,
      autoDownloadApk: on,
    });
  }

  async function refreshRepos(rawToken?: string): Promise<void> {
    const tk = ((rawToken ?? tokenInput).trim() || savedToken);
    if (!tk) {
      setReposErr(t('ceo_token_needed'));
      return;
    }
    setReposBusy(true);
    setReposErr('');
    setReposMsg('');
    try {
      const rows = await listMyRepos(tk);
      setRepos(rows);
      const cur = repoInput.trim().toLowerCase();
      const hit = cur ? rows.find((r) => r.full_name.toLowerCase() === cur) : null;
      if (hit) setVisibility(hit.private ? 'private' : 'public');
    } catch (e) {
      setReposErr(e instanceof Error ? e.message : String(e));
    } finally {
      setReposBusy(false);
    }
  }

  async function pickRepo(full: string): Promise<void> {
    setPendingVis(null);
    setRepoInput(full);
    setDeleteConfirm('');
    setErr('');
    try {
      await saveCeoRepo(full);
      const hit = repos.find((r) => r.full_name.toLowerCase() === full.toLowerCase());
      if (hit) {
        setVisibility(hit.private ? 'private' : 'public');
        await saveGhConn({ token: savedToken, login, visibility: hit.private ? 'private' : 'public' });
      } else {
        setVisibility('unknown');
      }
      setReposMsg(t('ceo_saved') + '：' + full);
    } catch (e) {
      setReposErr(e instanceof Error ? e.message : String(e));
    }
  }

  async function createFromList(): Promise<void> {
    const tk = (tokenInput.trim() || savedToken);
    const name = newRepoName.trim();
    setReposErr('');
    setReposMsg('');
    if (!tk) {
      setReposErr(t('ceo_token_needed'));
      return;
    }
    if (!/^[A-Za-z0-9_.-]+$/.test(name)) {
      setReposErr(t('ceo_repo_invalid'));
      return;
    }
    setReposBusy(true);
    try {
      const user = await getLogin(tk);
      setLogin(user.login);
      setVerified(true);
      const r = await ensureRepo(tk, name, visibility !== 'public'); // 未知時預設建私有，安全
      const full = user.login + '/' + name;
      setNewRepoName('');
      setRepoInput(full);
      await saveCeoRepo(full);
      try {
        const info = await getRepo(tk, user.login, name);
        const vis = info.private ? 'private' : 'public';
        setVisibility(vis);
        setSavedToken(tk);
        setTokenCheck('ok');
        await saveGhConn({ token: tk, login: user.login, visibility: vis });
      } catch {
        setVisibility('unknown');
      }
      setReposMsg(t(r.created ? 'ceo_repo_created' : 'ceo_repo_exists', { repo: full }));
      await refreshRepos(tk);
    } catch (e) {
      setReposErr(e instanceof Error ? e.message : String(e));
    } finally {
      setReposBusy(false);
    }
  }

  async function confirmDeleteRepo(r: GhRepoItem): Promise<void> {
    const tk = (tokenInput.trim() || savedToken);
    setDeleteConfirm('');
    setReposErr('');
    setReposMsg('');
    setReposBusy(true);
    try {
      await deleteRepo(tk, r.owner.login, r.name);
      setReposMsg(t('repo_mgr_deleted', { repo: r.full_name }));
      if (repoInput.trim().toLowerCase() === r.full_name.toLowerCase()) {
        setRepoInput('');
        setVisibility('unknown');
        setPendingVis(null);
        await saveCeoRepo('');
      }
      setRepos((prev) => prev.filter((x) => x.full_name.toLowerCase() !== r.full_name.toLowerCase()));
      await refreshRepos(tk);
    } catch (e) {
      setReposErr(e instanceof Error ? e.message : String(e));
    } finally {
      setReposBusy(false);
    }
  }

  const shownRepos = repos.filter((r) => {
    const q = repoQuery.trim().toLowerCase();
    return !q || r.full_name.toLowerCase().includes(q);
  });

  async function save(verifyOnly: boolean): Promise<void> {
    setPendingVis(null);
    const token = (tokenInput.trim() || savedToken);
    const repo = repoInput.trim();
    setMsg('');
    setErr('');
    if (!token) {
      setErr(t('ceo_token_needed'));
      return;
    }
    if (repo && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
      setErr(t('ceo_repo_invalid'));
      return;
    }
    setBusy(verifyOnly ? 'verify' : 'save');
    try {
      const user = await getLogin(token);
      setLogin(user.login);
      setVerified(true);
      setTokenCheck('ok');
      setSavedToken(token);
      setTokenInput('');
      void refreshBilling(token, user.login);
      if (verifyOnly) {
        if (!repo) {
          setErr(t('ceo_repo_need'));
          return;
        }
        const [owner, name] = repo.split('/');
        const info = await getRepo(token, owner, name);
        const vis = info.private ? 'private' : 'public';
        setVisibility(vis);
        await saveGhConn({ token, login: user.login, visibility: vis });
        setMsg(t('ceo_verified_repo', { repo: info.full_name, branch: info.default_branch }));
        return;
      }
      await saveGhConn({ token, login: user.login, visibility: await preserveVisibility() });
      await saveCeoRepo(repo);
      if (repo) {
        try {
          const [owner, name] = repo.split('/');
          const info = await getRepo(token, owner, name);
          const vis = info.private ? 'private' : 'public';
          setVisibility(vis);
          await saveGhConn({ token, login: user.login, visibility: vis });
          setRepos((prev) => prev.map((r) => (r.full_name.toLowerCase() === repo.toLowerCase() ? { ...r, private: info.private } : r)));
        } catch {
          /* 查不到維持未知顯示，儲存沿用先前已存值 */
        }
      }
      setMsg(t('ceo_saved'));
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy('');
    }
  }

  async function refreshVisibility(): Promise<void> {
    setPendingVis(null);
    const tk = (tokenInput.trim() || savedToken);
    const repo = repoInput.trim();
    if (!tk || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
      setErr(t('ceo_repo_need'));
      return;
    }
    const [owner, name] = repo.split('/');
    setBusy('vis');
    setErr('');
    try {
      const info = await getRepo(tk, owner, name);
      const vis = info.private ? 'private' : 'public';
      setVisibility(vis);
      await saveGhConn({ token: tk, login: login || owner, visibility: vis });
      setRepos((prev) => prev.map((r) => (r.full_name.toLowerCase() === repo.toLowerCase() ? { ...r, private: info.private } : r)));
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy('');
    }
  }

  async function changeVisibility(v: 'public' | 'private'): Promise<void> {
    const tk = (tokenInput.trim() || savedToken);
    const repo = repoInput.trim();
    setMsg('');
    setErr('');
    if (!tk) {
      setErr(t('ceo_token_needed'));
      return;
    }
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
      setErr(t('ceo_repo_need'));
      return;
    }
    const [owner, name] = repo.split('/');
    const isPrivate = v === 'private';
    setBusy('vis');
    try {
      const info = await setRepoVisibility(tk, owner, name, isPrivate);
      const vis = info.private ? 'private' : 'public';
      setVisibility(vis);
      await saveGhConn({ token: tk, login: login || owner, visibility: vis });
      setRepos((prev) => prev.map((r) => (r.full_name.toLowerCase() === repo.toLowerCase() ? { ...r, private: info.private } : r)));
      setMsg(t('ceo_visibility_changed', { repo: info.full_name, vis: info.private ? t('ceo_private') : t('ceo_public') }));
    } catch (e) {
      const raw = e instanceof Error ? e.message : String(e);
      setErr(t('ceo_visibility_failed', { err: raw }));
    } finally {
      setBusy('');
    }
  }

  const billingLeft = billing ? Math.max(0, billing.included_minutes - billing.total_minutes_used) : null;
  const actionsZeroWarning =
    billingChecked && billingLeft !== null && billingLeft <= 0 && visibility === 'private' && !autoPublic;

  return (
    <div className="card">
      <h3>{t('gh_card_title')}</h3>
      <div className="muted" style={{ marginBottom: 10 }}>
        {t('ceo_settings_hint')}
      </div>

      <label htmlFor="gh-token">{t('ceo_token')}</label>
      <input
        id="gh-token"
        type="password"
        value={tokenInput}
        onChange={(e) => {
          setPendingVis(null);
          setTokenInput(e.target.value);
          setMsg('');
          setErr('');
        }}
        placeholder={savedToken ? t('gh_token_ph') : 'ghp_… / github_pat_…'}
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        style={{ marginBottom: 8 }}
      />
      <div className="muted" style={{ marginBottom: 10 }}>
        {t('gh_permissions_note')}
      </div>

      <div className="row wrap" style={{ alignItems: 'center', gap: 6, marginBottom: 10 }}>
        <span className="muted grow" style={{ fontSize: 13 }}>
          {tokenCheck === 'ok' && verified && savedToken
            ? t('gh_token_status_set', { tail: savedToken.slice(-4), login: login ? ' · ' + login + ' ✓' : '' })
            : tokenCheck === 'checking'
              ? t('processing')
              : tokenCheck === 'bad'
                ? t('gh_token_invalid')
                : t('gh_token_status_unset')}
        </span>
        {savedToken && tokenCheck !== 'checking' && !clearConfirm ? (
          <button className="ghost small" onClick={() => setClearConfirm(true)}>
            {t('gh_token_clear')}
          </button>
        ) : null}
        {clearConfirm ? (
          <>
            <span className="muted" style={{ fontSize: 13 }}>{t('gh_token_clear_confirm')}</span>
            <button
              className="danger small"
              onClick={() => {
                void (async () => {
                  await saveGhConn({ token: '', login: '', visibility: await preserveVisibility(), autoPublicOnBuild: autoPublic, autoDownloadApk: autoDownload });
                  setSavedToken('');
                  setTokenInput('');
                  setLogin('');
                  setVerified(false);
                  setTokenCheck('none');
                  setRepos([]);
                  setVisibility('unknown');
                  setPendingVis(null);
                  setBilling(null);
                  setBillingChecked(false);
                  setClearConfirm(false);
                  setMsg(t('gh_token_cleared'));
                })();
              }}
            >
              {t('gh_token_clear')}
            </button>
            <button className="ghost small" onClick={() => setClearConfirm(false)}>
              {t('cancel')}
            </button>
          </>
        ) : null}
      </div>

      <div style={{ marginBottom: 10 }}>
        <div className="row wrap" style={{ alignItems: 'center', gap: 8 }}>
          <span className="grow" style={{ fontWeight: 600 }}>
            {t('gh_vis_current', { repo: repoInput.trim() || '—', vis: visibility === 'unknown' ? t('unknown') : visibility === 'private' ? t('ceo_private') : t('ceo_public') })}
          </span>
          <button
            className={visibility === 'public' ? 'primary small' : 'ghost small'}
            disabled={busy === 'vis' || visibility === 'public'}
            onClick={() => setPendingVis('public')}
          >
            {t('gh_vis_make_public')}
          </button>
          <button
            className={visibility === 'private' ? 'primary small' : 'ghost small'}
            disabled={busy === 'vis' || visibility === 'private'}
            onClick={() => setPendingVis('private')}
          >
            {t('gh_vis_make_private')}
          </button>
          <button className="ghost small" disabled={busy === 'vis'} onClick={() => void refreshVisibility()}>
            {t('gh_billing_refresh')}
          </button>
        </div>
        {pendingVis ? (
          <div className="row wrap" style={{ alignItems: 'center', gap: 6, marginTop: 8 }}>
            <span className="muted grow" style={{ fontSize: 13 }}>
              {t('gh_vis_confirm', { repo: repoInput.trim(), vis: pendingVis === 'private' ? t('ceo_private') : t('ceo_public') })}
            </span>
            <button
              className="primary small"
              disabled={busy === 'vis'}
              onClick={() => {
                const v = pendingVis;
                setPendingVis(null);
                void changeVisibility(v);
              }}
            >
              {busy === 'vis' ? t('processing') : t('gh_vis_confirm_btn')}
            </button>
            <button className="ghost small" onClick={() => setPendingVis(null)}>
              {t('cancel')}
            </button>
          </div>
        ) : null}
      </div>
      <div className="muted" style={{ marginBottom: 10 }}>
        {t('gh_visibility_note')}
      </div>

      {pendingRestores.length > 0 ? (
        <div
          style={{
            border: '1px solid var(--danger, #c62828)',
            borderRadius: 8,
            padding: 10,
            marginBottom: 10,
          }}
        >
          <div className="err" style={{ fontSize: 12.5, whiteSpace: 'pre-wrap' }}>
            {t('gh_pending_restore_warning')}
          </div>
          {pendingRestores.map((item) => (
            <button
              key={item.owner + '/' + item.repo}
              className="primary small"
              style={{ marginTop: 6, marginRight: 6 }}
              disabled={busy === 'restore'}
              onClick={() => void restorePendingItem(item)}
            >
              {t('gh_restore_private_now', { repo: item.owner + '/' + item.repo })}
            </button>
          ))}
        </div>
      ) : null}

      <label className="row" style={{ alignItems: 'flex-start', gap: 8, marginBottom: 4, cursor: 'pointer' }}>
        <input
          type="checkbox"
          checked={autoPublic}
          onChange={(e) => void setAutoPublicFlag(e.target.checked)}
          style={{ width: 'auto', marginTop: 3, flex: 'none' }}
        />
        <span style={{ flex: 1 }}>
          <span style={{ fontWeight: 600 }}>{t('gh_auto_public')}</span>
          <div className="muted" style={{ fontSize: 12, lineHeight: 1.45, marginTop: 2 }}>
            {t('gh_auto_public_note')}
          </div>
        </span>
      </label>

      <label className="row" style={{ alignItems: 'flex-start', gap: 8, marginBottom: 8, cursor: 'pointer' }}>
        <input
          type="checkbox"
          checked={autoDownload}
          onChange={(e) => void setAutoDownloadFlag(e.target.checked)}
          style={{ width: 'auto', marginTop: 3, flex: 'none' }}
        />
        <span style={{ flex: 1 }}>
          <span style={{ fontWeight: 600 }}>{t('gh_auto_download')}</span>
          <div className="muted" style={{ fontSize: 12, lineHeight: 1.45, marginTop: 2 }}>
            {t('gh_auto_download_note')}
          </div>
        </span>
      </label>

      <div className="row" style={{ alignItems: 'center', gap: 8, marginBottom: 10 }}>
        <span className="muted grow" style={{ fontSize: 12.5 }}>
          {billing
            ? t('gh_billing_used', {
                used: billing.total_minutes_used,
                included: billing.included_minutes,
                left: Math.max(0, billing.included_minutes - billing.total_minutes_used),
              })
            : billingBusy
              ? t('processing')
              : billingChecked
                ? t('gh_billing_unavailable')
                : ''}
        </span>
        <button
          className="ghost small"
          disabled={billingBusy || !(tokenInput.trim() || savedToken)}
          onClick={() => void refreshBilling()}
        >
          {t('gh_billing_refresh')}
        </button>
      </div>
      {actionsZeroWarning ? (
        <div
          style={{
            border: '1px solid var(--danger, #c62828)',
            borderRadius: 8,
            padding: 10,
            marginBottom: 10,
          }}
        >
          <div className="err" style={{ fontSize: 12.5, whiteSpace: 'pre-wrap' }}>
            {t('gh_actions_zero_warning')}
          </div>
          <button
            className="primary small"
            style={{ marginTop: 6 }}
            onClick={() => void setAutoPublicFlag(true)}
          >
            {t('gh_actions_enable_auto_public')}
          </button>
        </div>
      ) : null}

      <label>{t('ceo_repo')}</label>
      <input
        type="text"
        value={repoInput}
        onChange={(e) => {
          setPendingVis(null);
          setVisibility('unknown');
          setRepoInput(e.target.value);
          setErr('');
        }}
        placeholder="owner/repo"
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        style={{ marginBottom: 6 }}
      />
      <div className="muted" style={{ marginBottom: 6 }}>
        {t('gh_repo_help')}
      </div>
      <div className="muted" style={{ marginBottom: 10 }}>
        {t('ceo_repo_newapp_note')}
      </div>

      <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
        <button className="primary small" disabled={!!busy} onClick={() => void save(false)}>
          {busy === 'save' ? t('processing') : t('ceo_save')}
        </button>
        <button className="ghost small" disabled={!!busy} onClick={() => void save(true)}>
          {busy === 'verify' ? t('processing') : t('ceo_verify')}
        </button>
      </div>
      {msg ? <div className="muted" role="status" aria-live="polite" style={{ marginTop: 8 }}>{msg}</div> : null}
      {err ? <div className="err" role="alert" style={{ marginTop: 8 }}>{err}</div> : null}

      <div style={{ marginTop: 12, borderTop: '1px solid var(--border, #ddd)', paddingTop: 10 }}>
        <div className="row" style={{ alignItems: 'center', gap: 8 }}>
          <div style={{ fontWeight: 600, flex: 1 }}>{t('repo_mgr_title')}</div>
          <button className="ghost small" disabled={reposBusy} onClick={() => void refreshRepos()}>
            {reposBusy ? t('processing') : t('repo_mgr_refresh')}
          </button>
        </div>
        <div className="row" style={{ marginTop: 8, gap: 6 }}>
          <input
            value={repoQuery}
            onChange={(e) => setRepoQuery(e.target.value)}
            placeholder={t('repo_mgr_search')}
            style={{ flex: 1, marginBottom: 0 }}
          />
        </div>
        <div className="row" style={{ marginTop: 6, gap: 6 }}>
          <input
            value={newRepoName}
            onChange={(e) => setNewRepoName(e.target.value)}
            placeholder={t('repo_mgr_new_ph')}
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            style={{ flex: 1, marginBottom: 0 }}
          />
          <button className="ghost small" disabled={reposBusy || !newRepoName.trim()} onClick={() => void createFromList()}>
            {t('repo_mgr_create')}
          </button>
        </div>
        {reposMsg ? <div className="muted" style={{ marginTop: 6, fontSize: 12.5 }}>{reposMsg}</div> : null}
        {reposErr ? <div className="err" style={{ marginTop: 6 }}>{reposErr}</div> : null}
        <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 6, maxHeight: 320, overflowY: 'auto' }}>
          {reposBusy && repos.length === 0 ? <div className="muted">{t('repo_mgr_loading')}</div> : null}
          {!reposBusy && shownRepos.length === 0 ? (
            <div className="muted">{t('repo_mgr_empty')}</div>
          ) : null}
          {shownRepos.map((r) => {
            const isTarget = repoInput.trim().toLowerCase() === r.full_name.toLowerCase();
            return (
              <div
                key={r.id}
                className="card"
                style={{
                  padding: '8px 10px',
                  margin: 0,
                  borderColor: isTarget ? 'var(--primary)' : undefined,
                }}
              >
                <div className="row" style={{ alignItems: 'center', gap: 6 }}>
                  <button
                    className="grow"
                    style={{
                      textAlign: 'left',
                      background: 'transparent',
                      border: 0,
                      color: 'var(--fg)',
                      padding: 0,
                      fontFamily: 'inherit',
                      fontSize: 13.5,
                      wordBreak: 'break-all',
                    }}
                    onClick={() => void pickRepo(r.full_name)}
                  >
                    {r.full_name}
                  </button>
                  <span className="muted" style={{ fontSize: 11.5, flex: 'none' }}>
                    {r.private ? t('ceo_private') : t('ceo_public')}
                  </span>
                  {isTarget ? (
                    <span className="badge" style={{ flex: 'none', background: 'var(--primary)', color: '#fff' }}>
                      {t('repo_mgr_current')}
                    </span>
                  ) : null}
                </div>
                <div className="row" style={{ alignItems: 'center', marginTop: 4, gap: 6 }}>
                  <span className="muted grow" style={{ fontSize: 11.5 }}>
                    {r.updated_at ? r.updated_at.slice(0, 10) : ''}
                  </span>
                  {!isTarget ? (
                    <button className="ghost small" onClick={() => void pickRepo(r.full_name)}>
                      {t('repo_mgr_set')}
                    </button>
                  ) : null}
                  {deleteConfirm === r.full_name ? (
                    <>
                      <button className="danger small" disabled={reposBusy} onClick={() => void confirmDeleteRepo(r)}>
                        {t('repo_mgr_delete_yes')}
                      </button>
                      <button className="ghost small" onClick={() => setDeleteConfirm('')}>
                        {t('cancel')}
                      </button>
                    </>
                  ) : (
                    <button className="ghost small" onClick={() => setDeleteConfirm(r.full_name)}>
                      {t('repo_mgr_delete')}
                    </button>
                  )}
                </div>
                {deleteConfirm === r.full_name ? (
                  <div className="err" style={{ marginTop: 4, fontSize: 12.5 }}>
                    {t('repo_mgr_confirm', { repo: r.full_name })}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      </div>

    </div>
  );
}

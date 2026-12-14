import { useEffect, useState } from 'react';
import { ensureRepo, getLogin, getRepo } from '../lib/githubBuild';
import { clearRepoMemory, formatRepoMemory, getRepoMemory, type RepoMemory } from '../lib/ceoMemory';
import { loadCeoRepo, loadGhConn, saveCeoRepo, saveGhConn } from '../lib/ceoStore';
import { t } from '../lib/i18n';

/**
 * GitHub 與 CEO 共用設定卡：
 * 編譯機、CEO 的 GitHub token 與 CEO 目標 repo 都在這裡設定，兩邊讀同一組儲存鍵。
 */
export default function GitHubSettingsCard() {
  const [tokenInput, setTokenInput] = useState('');
  const [repoInput, setRepoInput] = useState('');
  const [login, setLogin] = useState('');
  const [visibility, setVisibility] = useState<'public' | 'private'>('private');
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');
  const [mem, setMem] = useState<RepoMemory | null>(null);
  const [memMsg, setMemMsg] = useState('');

  useEffect(() => {
    void (async () => {
      const [repo, conn] = await Promise.all([loadCeoRepo(), loadGhConn()]);
      setRepoInput(repo);
      setTokenInput(conn.token);
      setLogin(conn.login);
      setVisibility(conn.visibility);
    })();
  }, []);

  useEffect(() => {
    let alive = true;
    setMemMsg('');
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
  }, [repoInput]);

  async function save(verifyOnly: boolean): Promise<void> {
    const token = tokenInput.trim();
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
      if (verifyOnly) {
        if (!repo) {
          setErr(t('ceo_repo_invalid'));
          return;
        }
        const [owner, name] = repo.split('/');
        const info = await getRepo(token, owner, name);
        setMsg(t('ceo_verified_repo', { repo: info.full_name, branch: info.default_branch }));
        return;
      }
      await saveGhConn({ token, login: user.login, visibility });
      await saveCeoRepo(repo);
      setMsg(t('ceo_saved'));
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy('');
    }
  }

  async function createRepo(): Promise<void> {
    const token = tokenInput.trim();
    const repo = repoInput.trim();
    setMsg('');
    setErr('');
    if (!token || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
      setErr(t('ceo_repo_invalid'));
      return;
    }
    setBusy('create');
    try {
      const user = await getLogin(token);
      setLogin(user.login);
      const [owner, name] = repo.split('/');
      if (owner !== user.login) {
        setErr(t('ceo_create_own_only', { login: user.login }));
        return;
      }
      const r = await ensureRepo(token, name, visibility === 'private');
      await saveGhConn({ token, login: user.login, visibility });
      await saveCeoRepo(repo);
      setMsg(r.created ? t('ceo_repo_created', { repo }) : t('ceo_repo_exists', { repo }));
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy('');
    }
  }

  async function changeVisibility(v: 'public' | 'private'): Promise<void> {
    setVisibility(v);
    if (tokenInput.trim() && login) {
      await saveGhConn({ token: tokenInput.trim(), login, visibility: v });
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

  return (
    <div className="card">
      <h3>{t('gh_card_title')}</h3>
      <div className="muted" style={{ marginBottom: 10 }}>
        {t('ceo_settings_hint')}
      </div>

      <label>{t('ceo_token')}</label>
      <input
        type="password"
        value={tokenInput}
        onChange={(e) => {
          setTokenInput(e.target.value);
          setMsg('');
          setErr('');
        }}
        placeholder="ghp_… / github_pat_…"
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        style={{ marginBottom: 8 }}
      />
      <div className="muted" style={{ marginBottom: 10 }}>
        {t('gh_permissions_note')}
      </div>

      <div className="row" style={{ alignItems: 'center', marginBottom: 10, gap: 8 }}>
        <span className="muted grow">{login ? t('ceo_login', { login }) : t('ceo_not_verified')}</span>
        <select
          value={visibility}
          onChange={(e) => void changeVisibility(e.target.value === 'public' ? 'public' : 'private')}
          style={{ width: 120 }}
        >
          <option value="private">{t('ceo_private')}</option>
          <option value="public">{t('ceo_public')}</option>
        </select>
      </div>
      <div className="muted" style={{ marginBottom: 10 }}>
        {t('gh_visibility_note')}
      </div>

      <label>{t('ceo_repo')}</label>
      <input
        type="text"
        value={repoInput}
        onChange={(e) => setRepoInput(e.target.value)}
        placeholder="owner/repo"
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        style={{ marginBottom: 6 }}
      />
      <div className="muted" style={{ marginBottom: 10 }}>
        {t('gh_repo_help')}
      </div>

      <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
        <button className="primary small" disabled={!!busy} onClick={() => void save(false)}>
          {busy === 'save' ? t('processing') : t('ceo_save')}
        </button>
        <button className="ghost small" disabled={!!busy} onClick={() => void save(true)}>
          {busy === 'verify' ? t('processing') : t('ceo_verify')}
        </button>
        <button className="ghost small" disabled={!!busy} onClick={() => void createRepo()}>
          {busy === 'create' ? t('processing') : t('ceo_create_repo')}
        </button>
      </div>
      {msg ? <div className="muted" style={{ marginTop: 8 }}>{msg}</div> : null}
      {err ? <div className="err" style={{ marginTop: 8 }}>{err}</div> : null}

      <div style={{ marginTop: 12, borderTop: '1px solid var(--border, #ddd)', paddingTop: 10 }}>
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
  );
}

// GitHub 連線卡（v0.50.70 還原）：貼 token、看狀態、測試連線、清除。
// token 只存在這台手機的 Preferences（ai_company_gh_token_v1），
// 永遠不進備份包（backupCore 排除）、不寫診斷紀錄、不顯示全文（只露尾碼）。
import { useEffect, useState } from 'react';
import { t } from '../lib/i18n';
import { loadGhConn, saveGhConn, type GhConn } from '../lib/ceoStore';
import { getLogin } from '../lib/githubBuild';

export default function GitHubSettingsCard() {
  const [conn, setConn] = useState<GhConn | null>(null);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState('');
  const [clearConfirm, setClearConfirm] = useState(false);

  useEffect(() => {
    void loadGhConn().then(setConn).catch(() => setConn(null));
  }, []);

  const savedToken = conn?.token || '';

  async function persist(next: GhConn) {
    await saveGhConn(next);
    setConn(next);
  }

  async function save() {
    const token = draft.trim();
    if (!token) {
      setMsg(t('gh_token_empty'));
      return;
    }
    setBusy('save');
    setMsg('');
    try {
      const base: GhConn = conn ?? {
        token: '',
        login: '',
        visibility: 'private',
        autoPublicOnBuild: false,
        autoDownloadApk: true,
      };
      await persist({ ...base, token, login: '' });
      setDraft('');
      try {
        const user = await getLogin(token);
        await persist({ ...base, token, login: user.login });
        setMsg(t('gh_token_saved') + ' ' + t('gh_token_test_ok', { login: user.login }));
      } catch (e) {
        setMsg(
          t('gh_token_saved') +
            ' ' +
            t('gh_token_test_fail', { m: e instanceof Error ? e.message : String(e) }),
        );
      }
    } catch (e) {
      setMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy('');
    }
  }

  async function test() {
    const token = draft.trim() || savedToken;
    if (!token) {
      setMsg(t('gh_token_empty'));
      return;
    }
    setBusy('test');
    setMsg(t('gh_token_testing'));
    try {
      const user = await getLogin(token);
      if (conn && token === savedToken && conn.login !== user.login) {
        await persist({ ...conn, login: user.login });
      }
      setMsg(t('gh_token_test_ok', { login: user.login }));
    } catch (e) {
      setMsg(t('gh_token_test_fail', { m: e instanceof Error ? e.message : String(e) }));
    } finally {
      setBusy('');
    }
  }

  async function clear() {
    if (!conn) return;
    setBusy('clear');
    try {
      await persist({ ...conn, token: '', login: '' });
      setDraft('');
      setClearConfirm(false);
      setMsg(t('gh_token_cleared'));
    } finally {
      setBusy('');
    }
  }

  async function toggle(patch: Partial<GhConn>) {
    if (!conn) return;
    await persist({ ...conn, ...patch });
  }

  return (
    <div className="card">
      <h3>{t('gh_card_title')}</h3>
      <div className="muted" style={{ fontSize: 13, overflowWrap: 'anywhere' }}>
        {savedToken
          ? t('gh_token_status_set', {
              tail: savedToken.slice(-4),
              login: conn?.login ? ' · ' + conn.login : '',
            })
          : t('gh_token_status_unset')}
      </div>
      <label style={{ marginTop: 10, display: 'block' }}>{t('gh_token_label')}</label>
      <input
        type="password"
        value={draft}
        placeholder={t('gh_token_ph')}
        autoCapitalize="off"
        autoCorrect="off"
        autoComplete="off"
        onChange={(e) => setDraft(e.target.value)}
        style={{ width: '100%' }}
      />
      <div className="row wrap" style={{ marginTop: 8, gap: 6 }}>
        <button className="primary small" disabled={!!busy} onClick={() => void save()}>
          {t('gh_token_save')}
        </button>
        <button className="ghost small" disabled={!!busy} onClick={() => void test()}>
          {busy === 'test' ? t('gh_token_testing') : t('gh_token_test')}
        </button>
        {savedToken && !clearConfirm ? (
          <button className="ghost small" disabled={!!busy} onClick={() => setClearConfirm(true)}>
            {t('gh_token_clear')}
          </button>
        ) : null}
      </div>
      {clearConfirm ? (
        <div style={{ marginTop: 8 }}>
          <div className="muted" style={{ fontSize: 13 }}>{t('gh_token_clear_confirm')}</div>
          <div className="row wrap" style={{ marginTop: 6, gap: 6 }}>
            <button className="danger small" disabled={!!busy} onClick={() => void clear()}>
              {t('gh_token_clear')}
            </button>
            <button className="ghost small" onClick={() => setClearConfirm(false)}>
              {t('cancel')}
            </button>
          </div>
        </div>
      ) : null}
      {msg ? (
        <div className="muted" style={{ marginTop: 8, fontSize: 13, overflowWrap: 'anywhere' }}>
          {msg}
        </div>
      ) : null}
      <p className="muted" style={{ marginTop: 10, fontSize: 13 }}>{t('gh_permissions_note')}</p>
      <div className="row" style={{ marginTop: 10, alignItems: 'center' }}>
        <div className="grow" style={{ minWidth: 0 }}>
          <div>{t('gh_auto_public')}</div>
          <p className="muted" style={{ marginTop: 4, fontSize: 13 }}>{t('gh_auto_public_note')}</p>
        </div>
        <input
          type="checkbox"
          checked={!!conn?.autoPublicOnBuild}
          disabled={!conn}
          onChange={(e) => void toggle({ autoPublicOnBuild: e.target.checked })}
        />
      </div>
      <div className="row" style={{ marginTop: 10, alignItems: 'center' }}>
        <div className="grow" style={{ minWidth: 0 }}>
          <div>{t('gh_auto_download')}</div>
          <p className="muted" style={{ marginTop: 4, fontSize: 13 }}>{t('gh_auto_download_note')}</p>
        </div>
        <input
          type="checkbox"
          checked={conn?.autoDownloadApk !== false}
          disabled={!conn}
          onChange={(e) => void toggle({ autoDownloadApk: e.target.checked })}
        />
      </div>
    </div>
  );
}

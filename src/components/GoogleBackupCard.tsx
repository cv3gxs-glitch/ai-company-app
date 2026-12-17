import { useEffect, useRef, useState } from 'react';
import { Browser } from '@capacitor/browser';
import { Preferences } from '@capacitor/preferences';
import {
  applyGdriveRestore,
  backupToGdrive,
  clearGdriveConn,
  clearPendingGdriveRestore,
  loadBackupMeta,
  loadGdriveConn,
  pollGdriveDeviceAuth,
  previewGdriveRestore,
  startGdriveDeviceAuth,
  type BackupMeta,
  type BackupPreview,
  type GdriveConn,
  type GdriveDeviceSession,
} from '../lib/gdriveBackup';
import { t } from '../lib/i18n';

const CLIENT_ID_SAVE_KEY = 'ai_company_gdrive_client_id_v1';

/**
 * Google 雲端硬碟備份卡：連接一次 Google 帳號後，
 * 每次任務結束自動加密備份到雲端硬碟可見的「AI智能公司備份」資料夾，
 * 還原時按一下自動寫回全部資料（金鑰、GitHub 連線、設定、記憶、對話），不用重填。
 */
export default function GoogleBackupCard() {
  const [clientId, setClientId] = useState('');
  const [conn, setConn] = useState<GdriveConn | null>(null);
  const [meta, setMeta] = useState<BackupMeta>({});
  const [session, setSession] = useState<GdriveDeviceSession | null>(null);
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');
  const [preview, setPreview] = useState<BackupPreview | null>(null);
  const [restoring, setRestoring] = useState(false);
  const pollTimer = useRef<number | null>(null);

  async function refresh() {
    const [c, m] = await Promise.all([loadGdriveConn(), loadBackupMeta()]);
    setConn(c);
    setMeta(m);
    if (c?.clientId) setClientId(c.clientId);
  }

  useEffect(() => {
    void (async () => {
      const saved = await Preferences.get({ key: CLIENT_ID_SAVE_KEY });
      if (saved.value) setClientId((prev) => prev || saved.value || '');
      await refresh();
    })();
    return () => {
      if (pollTimer.current) window.clearTimeout(pollTimer.current);
    };
  }, []);

  function clearPoll() {
    if (pollTimer.current) {
      window.clearTimeout(pollTimer.current);
      pollTimer.current = null;
    }
  }

  async function beginConnect() {
    setErr('');
    setMsg('');
    clearPoll();
    const id = clientId.trim();
    if (!id) {
      setErr(t('gdrive_need_client_id'));
      return;
    }
    setBusy('connect');
    try {
      await Preferences.set({ key: CLIENT_ID_SAVE_KEY, value: id });
      const s = await startGdriveDeviceAuth(id);
      setSession(s);
      try {
        await Browser.open({ url: s.verificationUrl });
      } catch {
        window.open(s.verificationUrl, '_blank');
      }
      schedulePoll(s, s.intervalSec);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy('');
    }
  }

  function schedulePoll(s: GdriveDeviceSession, intervalSec: number) {
    clearPoll();
    pollTimer.current = window.setTimeout(() => {
      void (async () => {
        try {
          const r = await pollGdriveDeviceAuth(s);
          if (r.status === 'pending') {
            schedulePoll(s, intervalSec);
          } else if (r.status === 'slow_down') {
            schedulePoll(s, intervalSec + 5);
          } else if (r.status === 'connected') {
            setSession(null);
            setMsg(t('gdrive_connected'));
            await refresh();
          } else {
            setSession(null);
            setErr(t('gdrive_auth_failed', { m: r.message || '' }));
          }
        } catch (e) {
          setSession(null);
          setErr(t('gdrive_auth_failed', { m: e instanceof Error ? e.message : String(e) }));
        }
      })();
    }, Math.max(5, intervalSec) * 1000);
  }

  async function doBackup() {
    setBusy('backup');
    setErr('');
    setMsg('');
    try {
      await backupToGdrive();
      await refresh();
      setMsg(t('gdrive_backup_done'));
    } catch (e) {
      setErr(t('gdrive_backup_failed', { m: e instanceof Error ? e.message : String(e) }));
      await refresh();
    } finally {
      setBusy('');
    }
  }

  async function doPreview() {
    setBusy('preview');
    setErr('');
    setMsg('');
    setPreview(null);
    try {
      const p = await previewGdriveRestore();
      setPreview(p);
    } catch (e) {
      setErr(t('gdrive_restore_read_failed', { m: e instanceof Error ? e.message : String(e) }));
    } finally {
      setBusy('');
    }
  }

  async function doRestore(mode: 'replace' | 'merge') {
    setRestoring(true);
    setErr('');
    setMsg('');
    try {
      await applyGdriveRestore(mode);
      setPreview(null);
      setMsg(t('gdrive_restore_done'));
      window.setTimeout(() => window.location.reload(), 1200);
    } catch (e) {
      setErr(t('gdrive_restore_failed', { m: e instanceof Error ? e.message : String(e) }));
      setRestoring(false);
    }
  }

  async function doDisconnect() {
    clearPoll();
    await clearGdriveConn();
    clearPendingGdriveRestore();
    setSession(null);
    setPreview(null);
    setMsg(t('gdrive_disconnected'));
    setErr('');
    await refresh();
  }

  function fmtTime(ts?: number): string {
    if (!ts) return '';
    try {
      return new Date(ts).toLocaleString();
    } catch {
      return String(ts);
    }
  }

  return (
    <div className="card">
      <h3>{t('gdrive_title')}</h3>
      <p className="muted">{t('gdrive_desc')}</p>

      {conn ? (
        <>
          <div className="row wrap" style={{ gap: 8, alignItems: 'center' }}>
            <span className="badge ok">{t('gdrive_connected_badge')}</span>
            <span className="muted">{conn.email || t('gdrive_google_account')}</span>
          </div>
          <div className="muted" style={{ marginTop: 6, fontSize: 13 }}>
            {meta.lastBackupAt
              ? t('gdrive_last_backup', { time: fmtTime(meta.lastBackupAt) })
              : t('gdrive_never_backed_up')}
          </div>
          {meta.lastError ? (
            <div className="muted" style={{ marginTop: 4, color: 'var(--danger, #c62828)', fontSize: 13, wordBreak: 'break-word' }}>
              {t('gdrive_last_error', { m: meta.lastError })}
            </div>
          ) : null}

          <div className="row wrap" style={{ gap: 8, marginTop: 10 }}>
            <button className="primary small" disabled={!!busy || restoring} onClick={() => void doBackup()}>
              {busy === 'backup' ? t('gdrive_backing_up') : t('gdrive_backup_now')}
            </button>
            <button className="ghost small" disabled={!!busy || restoring} onClick={() => void doPreview()}>
              {busy === 'preview' ? t('gdrive_restore_reading') : t('gdrive_restore_btn')}
            </button>
            <button className="ghost small" disabled={!!busy || restoring} onClick={() => void doDisconnect()}>
              {t('gdrive_disconnect')}
            </button>
          </div>

          {preview ? (
            <div
              style={{
                marginTop: 12,
                padding: 12,
                border: '1px solid var(--border)',
                borderRadius: 8,
              }}
            >
              <div style={{ fontWeight: 600 }}>{t('gdrive_restore_preview_title')}</div>
              <div className="muted" style={{ fontSize: 13, marginTop: 6, lineHeight: 1.6 }}>
                {t('gdrive_restore_preview', {
                  time: fmtTime(preview.createdAt),
                  n: String(preview.prefCount),
                  k: String(preview.keyCount),
                  c: String(preview.chatCount),
                  tk: String(preview.taskCount),
                  m: String(preview.memoryRepos),
                })}
              </div>
              <div className="muted" style={{ fontSize: 13, marginTop: 4 }}>
                {preview.hasGithub ? t('gdrive_preview_has_github') : t('gdrive_preview_no_github')}
              </div>
              <div className="muted" style={{ fontSize: 13, marginTop: 6 }}>
                {t('gdrive_restore_mode_hint')}
              </div>
              <div className="row wrap" style={{ gap: 8, marginTop: 10 }}>
                <button
                  className="primary small"
                  disabled={restoring}
                  onClick={() => void doRestore('replace')}
                >
                  {restoring ? t('gdrive_restoring') : t('gdrive_restore_replace')}
                </button>
                <button
                  className="ghost small"
                  disabled={restoring}
                  onClick={() => void doRestore('merge')}
                >
                  {t('gdrive_restore_merge')}
                </button>
                <button
                  className="ghost small"
                  disabled={restoring}
                  onClick={() => {
                    clearPendingGdriveRestore();
                    setPreview(null);
                  }}
                >
                  {t('cancel')}
                </button>
              </div>
            </div>
          ) : null}
        </>
      ) : (
        <>
          <div className="muted" style={{ fontSize: 13, marginBottom: 8, lineHeight: 1.6 }}>
            {t('gdrive_help')}
          </div>
          <div className="row wrap" style={{ gap: 8, alignItems: 'center' }}>
            <input
              className="grow"
              style={{ minWidth: 220 }}
              value={clientId}
              onChange={(e) => setClientId(e.target.value)}
              placeholder={t('gdrive_client_id_ph')}
              disabled={!!busy || !!session}
            />
            <button className="primary small" disabled={!!busy || !!session} onClick={() => void beginConnect()}>
              {busy === 'connect' ? t('gdrive_connecting') : t('gdrive_connect')}
            </button>
          </div>
          {session ? (
            <div
              style={{
                marginTop: 12,
                padding: 12,
                border: '1px solid var(--border)',
                borderRadius: 8,
              }}
            >
              <div style={{ fontWeight: 600 }}>{t('gdrive_device_title')}</div>
              <div style={{ fontSize: 26, fontWeight: 700, letterSpacing: 3, margin: '8px 0' }}>
                {session.userCode}
              </div>
              <div className="muted" style={{ fontSize: 13, lineHeight: 1.6 }}>
                {t('gdrive_device_hint', { url: session.verificationUrl })}
              </div>
              <button
                className="ghost small"
                style={{ marginTop: 8 }}
                onClick={() => void Browser.open({ url: session.verificationUrl }).catch(() => undefined)}
              >
                {t('gdrive_reopen_page')}
              </button>
            </div>
          ) : null}
        </>
      )}

      {msg ? (
        <div className="muted" style={{ marginTop: 8, color: 'var(--success, #2e7d32)', fontSize: 13 }}>
          {msg}
        </div>
      ) : null}
      {err ? (
        <div className="muted" style={{ marginTop: 8, color: 'var(--danger, #c62828)', fontSize: 13, wordBreak: 'break-word' }}>
          {err}
        </div>
      ) : null}
    </div>
  );
}

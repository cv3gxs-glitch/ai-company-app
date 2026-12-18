// 舊 Google Drive 備份還原（v0.50.69 起 Drive 備份退場，只保留還原）：
// 藏在「備份與同步」卡的進階摺疊區，讓合併前產生的 Drive 備份還能救回來。
// 不再產生新的 Drive 備份；新的完整備份走加密同步包（encryptedSync）。
import { useEffect, useRef, useState } from 'react';
import { Browser } from '@capacitor/browser';
import { t } from '../lib/i18n';
import {
  applyGdriveRestore,
  clearGdriveConn,
  loadGdriveConn,
  pollGdriveDeviceAuth,
  previewGdriveRestore,
  startGdriveDeviceAuth,
  type BackupPreview,
  type GdriveConn,
  type GdriveDeviceSession,
} from '../lib/gdriveBackup';

export default function LegacyDriveRestore() {
  const [open, setOpen] = useState(false);
  const [conn, setConn] = useState<GdriveConn | null>(null);
  const [clientId, setClientId] = useState('');
  const [session, setSession] = useState<GdriveDeviceSession | null>(null);
  const [preview, setPreview] = useState<BackupPreview | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [replaceConfirm, setReplaceConfirm] = useState(false);
  const pollTimer = useRef<number | null>(null);

  useEffect(() => {
    void loadGdriveConn().then(setConn);
    return () => {
      if (pollTimer.current) window.clearTimeout(pollTimer.current);
    };
  }, []);

  function poll(sess: GdriveDeviceSession) {
    pollTimer.current = window.setTimeout(() => {
      void pollGdriveDeviceAuth(sess)
        .then((r) => {
          if (r.status === 'connected' && r.conn) {
            setConn(r.conn);
            setSession(null);
            setMsg(t('gdrive_connected'));
          } else if (r.status === 'error') {
            setSession(null);
            setMsg(t('gdrive_auth_failed', { m: r.message || '' }));
          } else {
            poll(sess);
          }
        })
        .catch((e: unknown) => {
          setSession(null);
          setMsg(t('gdrive_auth_failed', { m: e instanceof Error ? e.message : String(e) }));
        });
    }, sess.intervalSec * 1000);
  }

  async function connect() {
    if (!clientId.trim()) {
      setMsg(t('gdrive_need_client_id'));
      return;
    }
    setBusy(true);
    try {
      const sess = await startGdriveDeviceAuth(clientId);
      setSession(sess);
      setMsg('');
      void Browser.open({ url: sess.verificationUrl }).catch(() => undefined);
      poll(sess);
    } catch (e) {
      setMsg(t('gdrive_auth_failed', { m: e instanceof Error ? e.message : String(e) }));
    } finally {
      setBusy(false);
    }
  }

  async function readPreview() {
    setBusy(true);
    setReplaceConfirm(false);
    try {
      setPreview(await previewGdriveRestore());
      setMsg('');
    } catch (e) {
      setMsg(t('gdrive_restore_read_failed', { m: e instanceof Error ? e.message : String(e) }));
    } finally {
      setBusy(false);
    }
  }

  async function restore(mode: 'merge' | 'replace') {
    setBusy(true);
    try {
      await applyGdriveRestore(mode);
      setMsg(t('gdrive_restore_done'));
      window.setTimeout(() => window.location.reload(), 800);
    } catch (e) {
      setMsg(t('gdrive_restore_failed', { m: e instanceof Error ? e.message : String(e) }));
      setBusy(false);
    }
  }

  return (
    <div style={{ marginTop: 14, borderTop: '1px solid var(--border, #ddd)', paddingTop: 10 }}>
      <button
        type="button"
        className="ghost small"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        {t('backup_legacy_title')} {open ? '▾' : '▸'}
      </button>
      {open ? (
        <div style={{ marginTop: 8 }}>
          <p className="muted" style={{ fontSize: 13 }}>{t('backup_legacy_note')}</p>
          {conn ? (
            <>
              <div className="muted" style={{ fontSize: 13, marginTop: 6 }}>
                {t('gdrive_google_account')}: {conn.email || t('gdrive_connected_badge')}
              </div>
              <div className="row wrap" style={{ marginTop: 8, gap: 6 }}>
                <button className="primary small" disabled={busy} onClick={() => void readPreview()}>
                  {busy ? t('gdrive_restore_reading') : t('gdrive_restore_btn')}
                </button>
                <button
                  className="ghost small"
                  disabled={busy}
                  onClick={() => {
                    void clearGdriveConn().then(() => {
                      setConn(null);
                      setPreview(null);
                      setMsg(t('gdrive_disconnected'));
                    });
                  }}
                >
                  {t('gdrive_disconnect')}
                </button>
              </div>
            </>
          ) : session ? (
            <>
              <div style={{ fontWeight: 600, marginTop: 8 }}>{t('gdrive_device_title')}</div>
              <div style={{ fontSize: 22, letterSpacing: 2, margin: '6px 0' }}>{session.userCode}</div>
              <p className="muted" style={{ fontSize: 13 }}>
                {t('gdrive_device_hint', { url: session.verificationUrl })}
              </p>
              <button
                className="ghost small"
                style={{ marginTop: 6 }}
                onClick={() => void Browser.open({ url: session.verificationUrl }).catch(() => undefined)}
              >
                {t('gdrive_reopen_page')}
              </button>
            </>
          ) : (
            <>
              <input
                className="grow"
                style={{ width: '100%', marginTop: 8 }}
                value={clientId}
                placeholder={t('gdrive_client_id_ph')}
                autoCapitalize="off"
                autoCorrect="off"
                onChange={(e) => setClientId(e.target.value)}
              />
              <button className="primary small" style={{ marginTop: 8 }} disabled={busy} onClick={() => void connect()}>
                {busy ? t('gdrive_connecting') : t('gdrive_connect')}
              </button>
              <p className="muted" style={{ fontSize: 13, marginTop: 6 }}>{t('gdrive_help')}</p>
            </>
          )}
          {preview ? (
            <div style={{ marginTop: 10 }}>
              <div style={{ fontWeight: 600 }}>{t('gdrive_restore_preview_title')}</div>
              <p className="muted" style={{ fontSize: 13, marginTop: 4 }}>
                {t('gdrive_restore_preview', {
                  time: new Date(preview.createdAt).toLocaleString(),
                  n: preview.prefCount,
                  k: preview.keyCount,
                  c: preview.chatCount,
                  tk: preview.taskCount,
                  m: preview.memoryRepos,
                })}
                {'\n'}
                {preview.hasGithub ? t('gdrive_preview_has_github') : t('gdrive_preview_no_github')}
              </p>
              <p className="muted" style={{ fontSize: 13, marginTop: 4 }}>{t('gdrive_restore_mode_hint')}</p>
              <div className="row wrap" style={{ marginTop: 8, gap: 6 }}>
                <button className="primary small" disabled={busy} onClick={() => void restore('merge')}>
                  {busy ? t('gdrive_restoring') : t('gdrive_restore_merge')}
                </button>
                {replaceConfirm ? (
                  <>
                    <span className="muted grow" style={{ fontSize: 13 }}>{t('backup_overwrite_confirm')}</span>
                    <button className="ghost small" disabled={busy} onClick={() => void restore('replace')}>
                      {t('gdrive_restore_replace')}
                    </button>
                    <button className="ghost small" onClick={() => setReplaceConfirm(false)}>
                      {t('cancel')}
                    </button>
                  </>
                ) : (
                  <button className="ghost small" disabled={busy} onClick={() => setReplaceConfirm(true)}>
                    {t('gdrive_restore_replace')}
                  </button>
                )}
              </div>
            </div>
          ) : null}
          {msg ? (
            <div className="muted" style={{ marginTop: 8, fontSize: 13, whiteSpace: 'pre-line' }}>{msg}</div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

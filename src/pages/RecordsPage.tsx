import { useCallback, useEffect, useState } from 'react';
import { isNative, LocalModel, type TranscriptLine, type TranscriptRecord } from '../lib/native';
import { t } from '../lib/i18n';

/** 聽譯紀錄：每一場存一筆，可看逐句原文＋譯文、匯出 txt／srt、刪除 */
export default function RecordsPage() {
  const [list, setList] = useState<TranscriptRecord[]>([]);
  const [openId, setOpenId] = useState('');
  const [lines, setLines] = useState<TranscriptLine[]>([]);
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');
  const [confirmId, setConfirmId] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    if (!isNative()) return;
    try {
      const r = await LocalModel.recordsList();
      setList(r.records ?? []);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function open(id: string) {
    if (openId === id) {
      setOpenId('');
      return;
    }
    setErr('');
    setMsg('');
    try {
      const r = await LocalModel.recordsGet({ id });
      const data = JSON.parse(r.json || '{}') as { lines?: TranscriptLine[] };
      setLines(data.lines ?? []);
      setOpenId(id);
    } catch {
      setErr(t('records_export_fail'));
    }
  }

  async function exportAs(id: string, format: 'txt' | 'srt') {
    setBusy(true);
    setErr('');
    setMsg('');
    try {
      const r = await LocalModel.recordsExport({ id, format });
      if (r.ok) setMsg(t('records_export_done', { p: r.path }));
      else setErr(t('records_export_fail'));
    } catch {
      setErr(t('records_export_fail'));
    } finally {
      setBusy(false);
    }
  }

  async function remove(id: string) {
    setConfirmId('');
    try {
      await LocalModel.recordsDelete({ id });
      if (openId === id) setOpenId('');
      await load();
    } catch {
      setErr(t('records_export_fail'));
    }
  }

  function when(ms: number): string {
    if (!ms) return '';
    const d = new Date(ms);
    const p = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  function clock(ms: number): string {
    const m = Math.floor(ms / 60000);
    const s = Math.floor((ms % 60000) / 1000);
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }

  if (!isNative()) {
    return (
      <div className="page">
        <h3>{t('records_title')}</h3>
        <div className="card muted">{t('tool_web_only')}</div>
      </div>
    );
  }

  return (
    <div className="page">
      <div className="row" style={{ padding: '4px 2px' }}>
        <h3 className="grow" style={{ margin: 0 }}>
          {t('records_title')}
        </h3>
        <button className="ghost small" onClick={() => void load()}>
          ↻
        </button>
      </div>

      {err ? <div className="err">{err}</div> : null}
      {msg ? <div className="muted center">{msg}</div> : null}

      {list.length === 0 ? <div className="card muted">{t('records_empty')}</div> : null}

      {list.map((r) => (
        <div className="card" key={r.id}>
          <button className="rec-head" onClick={() => void open(r.id)}>
            <div className="grow">
              <div className="rec-title">{when(r.startedAt)}</div>
              <div className="muted rec-sub">
                {t('records_lines', { n: r.count })}
                {' · '}
                {r.from} → {r.to || '—'}
                {' · '}
                {r.engine}
              </div>
              {r.preview ? <div className="rec-preview">{r.preview}</div> : null}
            </div>
            <span className="rec-arrow">{openId === r.id ? '▾' : '▸'}</span>
          </button>

          {openId === r.id ? (
            <div className="rec-body">
              {lines.map((l, i) => (
                <div className="rec-line" key={i}>
                  <span className="rec-time">{clock(l.t)}</span>
                  <div className="grow">
                    <div>{l.text}</div>
                    {l.tr && l.tr !== l.text ? <div className="muted">{l.tr}</div> : null}
                  </div>
                </div>
              ))}
              <div className="row" style={{ marginTop: 8, flexWrap: 'wrap' }}>
                <button className="ghost small" disabled={busy} onClick={() => void exportAs(r.id, 'txt')}>
                  {t('records_export_txt')}
                </button>
                <button className="ghost small" disabled={busy} onClick={() => void exportAs(r.id, 'srt')}>
                  {t('records_export_srt')}
                </button>
                <button className="danger small" onClick={() => setConfirmId(r.id)}>
                  {t('records_delete')}
                </button>
              </div>
              {confirmId === r.id ? (
                <div className="card confirm" style={{ marginTop: 8 }}>
                  <div>{t('records_delete_confirm')}</div>
                  <div className="row" style={{ marginTop: 8 }}>
                    <button className="danger" onClick={() => void remove(r.id)}>
                      {t('records_delete')}
                    </button>
                    <button className="ghost" onClick={() => setConfirmId('')}>
                      {t('cancel')}
                    </button>
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      ))}
    </div>
  );
}

import { useCallback, useEffect, useState } from 'react';
import { isNative, LocalModel, type TranscriptLine, type TranscriptRecord } from '../lib/native';
import { t } from '../lib/i18n';
import MeetingSummaryPanel from '../components/MeetingSummaryPanel';

/** 聽譯紀錄：每一場存一筆，可看逐句原文＋譯文、匯出 txt／srt、刪除 */
export default function RecordsPage() {
  const [list, setList] = useState<TranscriptRecord[]>([]);
  const [openId, setOpenId] = useState('');
  const [lines, setLines] = useState<TranscriptLine[]>([]);
  /** 打開的那一筆的摘要（會議摘要才有）與原始資料 */
  const [openDoc, setOpenDoc] = useState<{ summary?: string; kind?: string; name?: string; status?: string }>({});
  /** 會議摘要面板：選音檔開始跑 */
  const [meetingOpen, setMeetingOpen] = useState(false);
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');
  const [confirmId, setConfirmId] = useState('');
  const [busy, setBusy] = useState(false);
  /** 多選：勾一勾再一次刪 */
  const [selectMode, setSelectMode] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [confirmBulk, setConfirmBulk] = useState(false);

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
      const data = JSON.parse(r.json || '{}') as {
        lines?: TranscriptLine[];
        summary?: string;
        kind?: string;
        name?: string;
        status?: string;
      };
      setLines(data.lines ?? []);
      setOpenDoc({ summary: data.summary, kind: data.kind, name: data.name, status: data.status });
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
      setSelected((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
      await load();
    } catch {
      setErr(t('records_export_fail'));
    }
  }

  function toggleSelect(id: string): void {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  const allSelected = list.length > 0 && list.every((r) => selected.has(r.id));

  function toggleAll(): void {
    setSelected(allSelected ? new Set() : new Set(list.map((r) => r.id)));
  }

  async function removeSelected(): Promise<void> {
    setConfirmBulk(false);
    const ids = list.filter((r) => selected.has(r.id)).map((r) => r.id);
    if (ids.length === 0) return;
    setBusy(true);
    try {
      for (const id of ids) {
        await LocalModel.recordsDelete({ id });
      }
      setOpenId('');
      setSelected(new Set());
      setSelectMode(false);
      await load();
    } catch {
      setErr(t('records_export_fail'));
    } finally {
      setBusy(false);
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
        <button
          className={'ghost small' + (meetingOpen ? ' on' : '')}
          onClick={() => setMeetingOpen((v) => !v)}
        >
          {t('summary_entry')}
        </button>
        <button
          className={'ghost small' + (selectMode ? ' on' : '')}
          disabled={list.length === 0}
          onClick={() => {
            setSelectMode((v) => !v);
            setSelected(new Set());
          }}
        >
          {selectMode ? t('cancel') : t('records_select')}
        </button>
        <button className="ghost small" onClick={() => void load()}>
          ↻
        </button>
      </div>

      {meetingOpen ? (
        <div style={{ marginBottom: 8 }}>
          <MeetingSummaryPanel onFinished={() => void load()} />
        </div>
      ) : null}

      {selectMode ? (
        <div className="row" style={{ marginBottom: 8, flexWrap: 'wrap' }}>
          <button className="ghost small" onClick={toggleAll}>
            {allSelected ? t('records_unselect_all') : t('records_select_all')}
          </button>
          <button
            className="danger small"
            disabled={selected.size === 0 || busy}
            onClick={() => setConfirmBulk(true)}
          >
            {t('records_delete_selected', { n: selected.size })}
          </button>
        </div>
      ) : null}

      {confirmBulk ? (
        <div className="card confirm">
          <div>{t('records_bulk_confirm', { n: selected.size })}</div>
          <div className="row" style={{ marginTop: 8 }}>
            <button className="danger" disabled={busy} onClick={() => void removeSelected()}>
              {t('records_delete_selected', { n: selected.size })}
            </button>
            <button className="ghost" onClick={() => setConfirmBulk(false)}>
              {t('cancel')}
            </button>
          </div>
        </div>
      ) : null}

      {err ? <div className="err">{err}</div> : null}
      {msg ? <div className="muted center">{msg}</div> : null}

      {list.length === 0 ? <div className="card muted">{t('records_empty')}</div> : null}

      {list.map((r) => (
        <div className="card" key={r.id}>
          <div className="row" style={{ alignItems: 'flex-start' }}>
          {selectMode ? (
            <input
              type="checkbox"
              checked={selected.has(r.id)}
              onChange={() => toggleSelect(r.id)}
              style={{ marginTop: 12 }}
              aria-label={t('records_select')}
            />
          ) : null}
          <button
            className="rec-head grow"
            onClick={() => (selectMode ? toggleSelect(r.id) : void open(r.id))}
          >
            <div className="grow">
              <div className="rec-title">{when(r.startedAt)}</div>
              {r.kind === 'meeting' ? (
                <div className="muted rec-sub">
                  {t('records_meeting')}
                  {r.name ? ' · ' + r.name : ''}
                  {r.status === 'running' ? ' · ' + t('summary_running') : ''}
                  {r.status === 'error' ? ' · ' + t('summary_fail') : ''}
                  {r.status === 'cancelled' ? ' · ' + t('summary_cancel') : ''}
                </div>
              ) : (
                <div className="muted rec-sub">
                  {t('records_lines', { n: r.count })}
                  {' · '}
                  {r.from} → {r.to || '—'}
                  {' · '}
                  {r.engine}
                </div>
              )}
              {r.kind === 'meeting' && r.summary ? (
                <div className="rec-preview">{r.summary}</div>
              ) : r.preview ? (
                <div className="rec-preview">{r.preview}</div>
              ) : null}
            </div>
            <span className="rec-arrow">{openId === r.id ? '▾' : '▸'}</span>
          </button>
          </div>

          {openId === r.id ? (
            <div className="rec-body">
              {openDoc.summary ? (
                <div style={{ marginBottom: 10 }}>
                  <div style={{ whiteSpace: 'pre-wrap', lineHeight: 1.7 }}>{openDoc.summary}</div>
                  <div className="muted" style={{ fontSize: 12, marginTop: 10 }}>
                    {t('summary_transcript')}
                  </div>
                </div>
              ) : null}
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

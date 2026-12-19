import { useCallback, useEffect, useState } from 'react';
import { Browser } from '@capacitor/browser';
import { Share } from '@capacitor/share';
import { isNative, LocalModel, type SpeakerInfo, type TranscriptLine, type TranscriptRecord } from '../lib/native';
import { t } from '../lib/i18n';
import {
  artifactSummary,
  listArtifacts,
  type ArtifactKind,
  type ArtifactRecord,
} from '../lib/artifactBus';
import MeetingSummaryPanel from '../components/MeetingSummaryPanel';

const ARTIFACT_KINDS: ArtifactKind[] = ['image', 'video', 'audio', 'apk', 'file', 'text'];

function artifactKindLabel(kind: ArtifactKind): string {
  return t('artifact_kind_' + kind);
}

function artifactSourceLabel(source: ArtifactRecord['source']): string {
  return t('artifact_source_' + source);
}

function fmtSize(bytes?: number): string {
  if (!bytes || bytes <= 0) return '';
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return Math.round(bytes / 1024) + ' KB';
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}

/** 聽譯紀錄：每一場存一筆，可看逐句原文＋譯文、匯出 txt／srt、刪除 */
export default function RecordsPage() {
  const [list, setList] = useState<TranscriptRecord[]>([]);
  const [openId, setOpenId] = useState('');
  const [lines, setLines] = useState<TranscriptLine[]>([]);
  /** 打開的那一筆的摘要（會議摘要才有）與原始資料 */
  const [openDoc, setOpenDoc] = useState<{
    summary?: string;
    kind?: string;
    name?: string;
    status?: string;
    speakers?: SpeakerInfo[];
    diarizeNote?: string;
  }>({});
  /** 正在改名的講者編號與輸入值 */
  const [renameSpeaker, setRenameSpeaker] = useState<number | null>(null);
  const [renameText, setRenameText] = useState('');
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
  /** ArtifactBus 產物清單：依 kind 篩選（all=全部），新到舊 */
  const [artKind, setArtKind] = useState<'all' | ArtifactKind>('all');
  const [artifacts, setArtifacts] = useState<ArtifactRecord[]>([]);
  const [artCounts, setArtCounts] = useState<Partial<Record<ArtifactKind, number>>>({});

  const loadArtifacts = useCallback((kind: 'all' | ArtifactKind) => {
    setArtCounts(artifactSummary().byKind);
    setArtifacts(listArtifacts(kind === 'all' ? { limit: 100 } : { kind, limit: 100 }));
  }, []);

  const load = useCallback(async () => {
    loadArtifacts(artKind);
    if (!isNative()) return;
    try {
      const r = await LocalModel.recordsList();
      setList(r.records ?? []);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }, [artKind, loadArtifacts]);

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
        speakers?: SpeakerInfo[];
        diarizeNote?: string;
      };
      setLines(data.lines ?? []);
      setRenameSpeaker(null);
      setOpenDoc({
        summary: data.summary,
        kind: data.kind,
        name: data.name,
        status: data.status,
        speakers: data.speakers,
        diarizeNote: data.diarizeNote,
      });
      setOpenId(id);
    } catch {
      setErr(t('records_load_fail'));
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

  async function saveSpeakerName(recordId: string, speaker: number) {
    const name = renameText.trim();
    if (!name) return;
    try {
      const r = await LocalModel.recordsRenameSpeaker({ id: recordId, speaker, name });
      if (!r.ok) throw new Error('rename failed');
      setLines((prev) => prev.map((l) => (l.speaker === speaker ? { ...l, speakerName: name } : l)));
      setOpenDoc((prev) => ({
        ...prev,
        speakers: prev.speakers?.map((sp) => (sp.speaker === speaker ? { ...sp, name } : sp)),
      }));
      setRenameSpeaker(null);
      void load();
    } catch {
      setErr(t('records_load_fail'));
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
      setErr(t('records_delete_fail'));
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
      setErr(t('records_delete_fail'));
    } finally {
      setBusy(false);
    }
  }

  /**
   * 開啟產物：http 網址交給瀏覽器、App 資料夾檔案交給系統分享面板
   * （與對話頁影片／語音同一套既有機制）；storage-ref（例如圓桌結論）
   * 本體在原分頁，這裡只顯示、不開啟。
   */
  async function openArtifact(a: ArtifactRecord): Promise<void> {
    setErr('');
    try {
      if (a.locatorType === 'url') {
        await Browser.open({ url: a.locator });
      } else if (a.locatorType === 'file') {
        await Share.share({ title: a.label || artifactKindLabel(a.kind), files: [a.locator] });
      }
    } catch (e) {
      if (e instanceof Error && e.name === 'AbortError') return; // 使用者取消分享不算錯誤
      setErr(t('artifacts_open_fail'));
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

  const native = isNative();

  return (
    <div className="page">
      <div className="row" style={{ padding: '4px 2px' }}>
        <h3 className="grow" style={{ margin: 0 }}>
          {t('records_title')}
        </h3>
        {native ? (
          <button
            className={'ghost small' + (meetingOpen ? ' on' : '')}
            aria-pressed={meetingOpen}
            onClick={() => setMeetingOpen((v) => !v)}
          >
            {t('summary_entry')}
          </button>
        ) : null}
        {native ? (
        <button
          className={'ghost small' + (selectMode ? ' on' : '')}
          aria-pressed={selectMode}
          disabled={list.length === 0}
          onClick={() => {
            setSelectMode((v) => !v);
            setSelected(new Set());
          }}
        >
          {selectMode ? t('cancel') : t('records_select')}
        </button>
        ) : null}
        <button className="ghost small" aria-label={t('refresh')} title={t('refresh')} onClick={() => void load()}>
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

      {!native ? <div className="card muted">{t('tool_web_only')}</div> : null}
      {native && list.length === 0 ? <div className="card muted">{t('records_empty')}</div> : null}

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
                  {r.speakerNames ? ' · ' + r.speakerNames : ''}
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
              {openDoc.speakers && openDoc.speakers.length > 0 ? (
                <div style={{ marginBottom: 8 }}>
                  <div className="muted" style={{ fontSize: 12, marginBottom: 4 }}>
                    {t('records_speakers')}
                  </div>
                  <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
                    {openDoc.speakers.map((sp) =>
                      renameSpeaker === sp.speaker ? (
                        <span className="row" key={sp.speaker} style={{ gap: 4 }}>
                          <input
                            value={renameText}
                            onChange={(e) => setRenameText(e.target.value)}
                            style={{ width: 110 }}
                            autoFocus
                          />
                          <button className="primary small" onClick={() => void saveSpeakerName(r.id, sp.speaker)}>
                            {t('speaker_save')}
                          </button>
                          <button className="ghost small" onClick={() => setRenameSpeaker(null)}>
                            {t('cancel')}
                          </button>
                        </span>
                      ) : (
                        <button
                          key={sp.speaker}
                          className="ghost small"
                          title={t('speaker_rename')}
                          onClick={() => {
                            setRenameSpeaker(sp.speaker);
                            setRenameText(sp.name);
                          }}
                        >
                          {sp.name}
                          {sp.seconds ? ` ${Math.floor(Math.round(sp.seconds) / 60)}:${String(Math.round(sp.seconds) % 60).padStart(2, '0')}` : ''}
                        </button>
                      ),
                    )}
                  </div>
                </div>
              ) : openDoc.diarizeNote ? (
                <div className="muted" style={{ fontSize: 12, marginBottom: 8 }}>
                  {openDoc.diarizeNote}
                </div>
              ) : null}
              {lines.map((l, i) => (
                <div className="rec-line" key={i}>
                  <span className="rec-time">{clock(l.t)}</span>
                  <div className="grow">
                    <div>
                      {l.speakerName ? <strong>{l.speakerName}：</strong> : null}
                      {l.text}
                    </div>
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

      <div className="row" style={{ padding: '14px 2px 4px' }}>
        <h3 className="grow" style={{ margin: 0 }}>
          {t('artifacts_title')}
        </h3>
      </div>
      <div className="muted" style={{ fontSize: 12, padding: '0 2px 8px' }}>
        {t('artifacts_hint')}
      </div>
      <div className="row" style={{ marginBottom: 8, flexWrap: 'wrap' }}>
        <button
          className={'ghost small' + (artKind === 'all' ? ' on' : '')} aria-pressed={artKind === 'all'}
          onClick={() => {
            setArtKind('all');
            loadArtifacts('all');
          }}
        >
          {t('artifacts_all')}
        </button>
        {ARTIFACT_KINDS.filter((k) => (artCounts[k] ?? 0) > 0).map((k) => (
          <button
            key={k}
            className={'ghost small' + (artKind === k ? ' on' : '')} aria-pressed={artKind === k}
            onClick={() => {
              setArtKind(k);
              loadArtifacts(k);
            }}
          >
            {artifactKindLabel(k)} {artCounts[k]}
          </button>
        ))}
      </div>
      {artifacts.length === 0 ? <div className="card muted">{t('artifacts_empty')}</div> : null}
      {artifacts.length >= 100 ? (
        <div className="muted" style={{ fontSize: 12 }}>{t('list_showing', { n: 100, total: Object.values(artCounts).reduce((a, b) => a + (b ?? 0), 0) })}</div>
      ) : null}
      {artifacts.map((a) => {
        const openable = a.locatorType === 'url' || a.locatorType === 'file';
        const body = (
          <div className="grow">
            <div className="rec-title">{a.label || a.locator.split('/').pop() || a.locator}</div>
            <div className="muted rec-sub">
              {when(a.createdAt)}
              {' · '}
              {artifactKindLabel(a.kind)}
              {' · '}
              {artifactSourceLabel(a.source)}
              {a.tool === 'report-autosave' ? ' · 報告' : ''}
              {fmtSize(a.sizeBytes) ? ' · ' + fmtSize(a.sizeBytes) : ''}
            </div>
          </div>
        );
        return (
          <div className="card" key={a.id}>
            {openable ? (
              <div className="row" style={{ alignItems: 'flex-start' }}>
                <button className="rec-head grow" onClick={() => void openArtifact(a)}>
                  {body}
                  <span className="rec-arrow">▸</span>
                </button>
              </div>
            ) : (
              <div className="row" style={{ alignItems: 'flex-start' }}>
                {body}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

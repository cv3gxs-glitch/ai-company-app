import { useCallback, useEffect, useRef, useState } from 'react';
import { isNative, LocalModel, type MeetingSummaryStatus } from '../lib/native';
import { t } from '../lib/i18n';

interface Props {
  /** 完成後按「到紀錄頁看」要去哪裡（沒給就不顯示那顆按鈕） */
  onOpenRecords?: () => void;
  /** 跑完一份時通知外層：紀錄清單要重新載入 */
  onFinished?: () => void;
}

/**
 * 會議摘要：選一個音檔 → 手機上轉文字 → 地端大腦整理成三段式摘要。
 * 實際工作在原生前景服務跑，這裡只負責選檔、顯示進度與結果。
 */
export default function MeetingSummaryPanel({ onOpenRecords, onFinished }: Props) {
  const [st, setSt] = useState<MeetingSummaryStatus | null>(null);
  const [err, setErr] = useState('');
  const [picking, setPicking] = useState(false);
  /** 分講者：預設開（模型沒下載時原生會自動退回一般逐字稿），記住選擇 */
  const [diarize, setDiarize] = useState(() => {
    try {
      return localStorage.getItem('summary.diarize') !== '0';
    } catch {
      return true;
    }
  });
  const timer = useRef<number | null>(null);

  const refresh = useCallback(async () => {
    if (!isNative()) return;
    try {
      setSt(await LocalModel.summaryStatus());
    } catch {
      // 舊版 App 沒有這個方法：畫面就停在說明
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (!st?.running) return;
    timer.current = window.setInterval(() => void refresh(), 1500);
    return () => {
      if (timer.current) window.clearInterval(timer.current);
    };
  }, [st?.running, refresh]);

  // 跑完一份就讓紀錄清單跟著更新
  useEffect(() => {
    if (st?.state === 'done') onFinished?.();
    // 只在狀態變化時通知一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [st?.state]);

  async function pick(): Promise<void> {
    setErr('');
    setPicking(true);
    try {
      await LocalModel.summaryPick({ diarize });
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setPicking(false);
      void refresh();
    }
  }

  async function stop(): Promise<void> {
    try {
      await LocalModel.summaryCancel();
    } catch {
      // 停不下來就等它跑完
    }
    void refresh();
  }

  if (!isNative()) {
    return <div className="card muted">{t('tool_web_only')}</div>;
  }

  const running = !!st?.running;
  const pct = Math.max(0, Math.min(100, st?.percent ?? 0));
  const done = !running && st?.state === 'done' && !!st.summary;
  const failed = !running && st?.state === 'error';

  return (
    <div className="card panel">
      <div className="row">
        <div className="grow" style={{ fontWeight: 600 }}>
          {t('summary_title')}
        </div>
        {running ? (
          <button className="danger small" onClick={() => void stop()}>
            {t('summary_cancel')}
          </button>
        ) : null}
      </div>

      {running ? (
        <div style={{ marginTop: 8 }}>
          <div style={{ fontSize: 13, marginBottom: 6 }}>{st?.message || t('summary_running')}</div>
          <div
            style={{
              height: 8,
              borderRadius: 4,
              background: 'rgba(127,127,127,.22)',
              overflow: 'hidden',
            }}
          >
            <div
              style={{
                width: pct + '%',
                height: '100%',
                background: 'var(--primary)',
                transition: 'width .4s',
              }}
            />
          </div>
          <div className="muted" style={{ fontSize: 12, marginTop: 4, textAlign: 'right' }}>
            {pct}%
          </div>
        </div>
      ) : done ? (
        <div style={{ marginTop: 8 }}>
          <div className="muted" style={{ fontSize: 12, marginBottom: 6 }}>
            {t('summary_done')}
          </div>
          {st?.speakers && st.speakers.length > 0 ? (
            <div className="muted" style={{ fontSize: 12, marginBottom: 6 }}>
              {t('summary_speakers', { names: st.speakers.map((x) => x.name).join('、') })}
            </div>
          ) : st?.speakerNote ? (
            <div className="muted" style={{ fontSize: 12, marginBottom: 6 }}>
              {st.speakerNote}
            </div>
          ) : null}
          <div style={{ whiteSpace: 'pre-wrap', lineHeight: 1.65 }}>{st?.summary}</div>
          <div className="row" style={{ marginTop: 10, flexWrap: 'wrap' }}>
            {onOpenRecords ? (
              <button className="primary small" onClick={onOpenRecords}>
                {t('summary_view_records')}
              </button>
            ) : null}
            <button className="ghost small" disabled={picking} onClick={() => void pick()}>
              {t('summary_pick')}
            </button>
          </div>
        </div>
      ) : (
        <div style={{ marginTop: 8 }}>
          <div className="muted" style={{ fontSize: 13, lineHeight: 1.6 }}>
            {t('summary_desc')}
          </div>
          {st && (!st.svReady || !st.llmReady) ? (
            <div className="err" style={{ marginTop: 8 }}>
              {t('summary_need_model')}
            </div>
          ) : null}
          {failed ? (
            <div className="err" style={{ marginTop: 8 }}>
              {st?.error ? st.error : t('summary_fail')}
            </div>
          ) : null}
          {err ? (
            <div className="err" style={{ marginTop: 8 }}>
              {err}
            </div>
          ) : null}
          <label className="row" style={{ marginTop: 10, gap: 8, alignItems: 'center', fontSize: 13 }}>
            <input
              type="checkbox"
              checked={diarize}
              onChange={(e) => {
                setDiarize(e.target.checked);
                try {
                  localStorage.setItem('summary.diarize', e.target.checked ? '1' : '0');
                } catch {
                  /* 存不進去只影響這次 */
                }
              }}
            />
            <span>{t('summary_diarize')}</span>
          </label>
          {diarize && st && st.speakerReady === false ? (
            <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>
              {t('summary_diarize_need')}
            </div>
          ) : null}
          <div className="row" style={{ marginTop: 10 }}>
            <button
              className="primary small"
              disabled={picking || (!!st && (!st.svReady || !st.llmReady))}
              onClick={() => void pick()}
            >
              {t('summary_pick')}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

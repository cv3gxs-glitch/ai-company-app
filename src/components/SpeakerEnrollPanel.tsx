import { useCallback, useEffect, useRef, useState } from 'react';
import { isNative, LocalModel, type EnrolledSpeaker } from '../lib/native';
import { t } from '../lib/i18n';
import { toPcm16 } from '../lib/audioPcm';

/**
 * 聲紋註冊（嵌在「講者分離」模型卡展開區）：錄 5～15 秒或選音檔，
 * 之後會議摘要分講者時會自動認出這個人。清單可刪。
 */
export default function SpeakerEnrollPanel() {
  const [enrolled, setEnrolled] = useState<EnrolledSpeaker[]>([]);
  const [name, setName] = useState('');
  const [pcm, setPcm] = useState('');
  const [seconds, setSeconds] = useState(0);
  const [recording, setRecording] = useState(false);
  const [recLeft, setRecLeft] = useState(0);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');
  const recRef = useRef<MediaRecorder | null>(null);
  const chunks = useRef<Blob[]>([]);
  const timer = useRef<number | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const refresh = useCallback(async () => {
    if (!isNative()) return;
    try {
      const r = await LocalModel.speakerStatus();
      setEnrolled(r.enrolled ?? []);
    } catch {
      // 舊版 App 沒有這個方法
    }
  }, []);

  useEffect(() => {
    void refresh();
    return () => {
      if (timer.current) window.clearInterval(timer.current);
      recRef.current?.stream.getTracks().forEach((tr) => tr.stop());
    };
  }, [refresh]);

  async function takeBlob(blob: Blob): Promise<void> {
    setErr('');
    try {
      const r = await toPcm16(blob);
      if (r.seconds < 3) {
        setErr(t('speaker_too_short'));
        return;
      }
      // 太長只取前 30 秒就夠抽聲紋（原生端整段算，別送太大）
      const maxB64 = Math.floor((30 * 16000 * 2 * 4) / 3 / 4) * 4;
      setPcm(r.b64.length > maxB64 ? r.b64.slice(0, maxB64) : r.b64);
      setSeconds(r.seconds);
      setMsg(Math.round(r.seconds) + 's');
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }

  async function startRecording(): Promise<void> {
    setErr('');
    if (!navigator.mediaDevices?.getUserMedia) {
      setErr('這個 WebView 不支援錄音');
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const rec = new MediaRecorder(stream);
      chunks.current = [];
      rec.ondataavailable = (e) => {
        if (e.data.size > 0) chunks.current.push(e.data);
      };
      rec.onstop = () => {
        stream.getTracks().forEach((tr) => tr.stop());
        setRecording(false);
        if (timer.current) window.clearInterval(timer.current);
        if (chunks.current.length > 0) {
          void takeBlob(new Blob(chunks.current, { type: rec.mimeType || 'audio/webm' }));
        }
      };
      recRef.current = rec;
      rec.start();
      setRecording(true);
      setRecLeft(15);
      let left = 15;
      timer.current = window.setInterval(() => {
        left -= 1;
        setRecLeft(left);
        if (left <= 0) {
          if (timer.current) window.clearInterval(timer.current);
          if (rec.state !== 'inactive') rec.stop();
        }
      }, 1000);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }

  function stopRecording(): void {
    if (timer.current) window.clearInterval(timer.current);
    if (recRef.current && recRef.current.state !== 'inactive') recRef.current.stop();
  }

  async function enroll(): Promise<void> {
    if (!pcm || busy) return;
    setBusy(true);
    setErr('');
    try {
      const who = name.trim() || t('speaker_default_name');
      const r = await LocalModel.speakerEnroll({ name: who, pcm });
      setMsg(t('speaker_enroll_ok', { name: r.name }));
      setPcm('');
      setSeconds(0);
      await refresh();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function remove(id: string): Promise<void> {
    try {
      await LocalModel.speakerDelete({ id });
      await refresh();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }

  if (!isNative()) return null;

  return (
    <div style={{ marginTop: 10 }}>
      <div style={{ fontWeight: 600, fontSize: 13 }}>{t('speaker_enroll_title')}</div>
      <div className="muted" style={{ fontSize: 12, marginTop: 2 }}>
        {t('speaker_enroll_hint')}
      </div>
      <div className="row" style={{ marginTop: 8, flexWrap: 'wrap', gap: 6 }}>
        <input
          style={{ flex: '1 1 120px', minWidth: 0 }}
          placeholder={t('speaker_name_ph')}
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        <button
          className={'ghost small' + (recording ? ' on' : '')}
          aria-pressed={recording}
          onClick={recording ? stopRecording : () => void startRecording()}
        >
          {recording ? t('speaker_recording', { s: String(Math.max(0, recLeft)) }) : t('speaker_record')}
        </button>
        <button className="ghost small" onClick={() => fileRef.current?.click()}>
          {t('speaker_pick')}
        </button>
        <input
          ref={fileRef}
          type="file"
          accept="audio/*"
          style={{ display: 'none' }}
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void takeBlob(f);
            e.target.value = '';
          }}
        />
        <button className="primary small" disabled={!pcm || busy} onClick={() => void enroll()}>
          {t('speaker_enroll_btn')}
          {seconds > 0 ? ` (${Math.round(seconds)}s)` : ''}
        </button>
      </div>
      {err ? (
        <div className="err" style={{ marginTop: 6 }}>
          {err}
        </div>
      ) : null}
      {msg ? (
        <div className="muted" style={{ fontSize: 12, marginTop: 6 }}>
          {msg}
        </div>
      ) : null}
      <div style={{ marginTop: 8 }}>
        {enrolled.length === 0 ? (
          <div className="muted" style={{ fontSize: 12 }}>
            {t('speaker_none')}
          </div>
        ) : (
          enrolled.map((e) => (
            <div className="row" key={e.id} style={{ alignItems: 'center', padding: '2px 0' }}>
              <span className="grow" style={{ fontSize: 13 }}>
                {e.name}
              </span>
              <button className="danger small" onClick={() => void remove(e.id)}>
                {t('delete')}
              </button>
            </div>
          ))
        )}
      </div>
    </div>
  );
}

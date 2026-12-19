import { useEffect, useRef, useState } from 'react';
import { isNative, LocalModel } from '../lib/native';
import { t } from '../lib/i18n';
import { saveBase64ToDownloads } from '../lib/downloads';
import { datedDownloadName } from '../lib/downloadsCore';

interface Props {
  onClose: () => void;
  onError: (msg: string) => void;
  /** 生成完成：把一句說明放進對話 */
  onDone: (url: string, note: string) => void;
  /** 嵌在語音朗讀卡裡：不要外框與自己的標題列，只留設定內容 */
  inline?: boolean;
}

/** 一段音檔（Blob）解成 16 kHz 單聲道的 16-bit PCM base64 */
async function toPcm16(blob: Blob): Promise<{ b64: string; seconds: number }> {
  const ab = await blob.arrayBuffer();
  const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  const ac = new Ctx();
  const decoded = await ac.decodeAudioData(ab.slice(0));
  try {
    await ac.close();
  } catch {
    /* 舊版 WebView 沒有 close */
  }
  const len = Math.max(1, Math.ceil(decoded.duration * 16000));
  const off = new OfflineAudioContext(1, len, 16000);
  const src = off.createBufferSource();
  src.buffer = decoded;
  src.connect(off.destination);
  src.start();
  const out = await off.startRendering();
  const data = out.getChannelData(0);
  const bytes = new Uint8Array(data.length * 2);
  for (let i = 0; i < data.length; i++) {
    const s = Math.max(-1, Math.min(1, data[i]));
    const v = Math.round(s * 32767);
    bytes[i * 2] = v & 0xff;
    bytes[i * 2 + 1] = (v >> 8) & 0xff;
  }
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + chunk)));
  }
  return { b64: btoa(bin), seconds: decoded.duration };
}

/** 設定好的聲音存在手機裡，之後打開只要打字就能念，不用每次重錄 */
interface VoiceRef {
  pcm: string;
  refText: string;
  seconds: number;
}

const STORE = 'voiceclone.ref.v1';

function loadRef(): VoiceRef | null {
  try {
    const raw = localStorage.getItem(STORE);
    if (!raw) return null;
    const r = JSON.parse(raw) as VoiceRef;
    return r && r.pcm && r.refText ? r : null;
  } catch {
    return null;
  }
}

function saveRef(r: VoiceRef): void {
  try {
    localStorage.setItem(STORE, JSON.stringify(r));
  } catch {
    /* 空間不夠就只留在這次 */
  }
}

export default function VoiceClonePanel({ onClose, onError, onDone, inline = false }: Props) {
  const [saved, setSaved] = useState<VoiceRef | null>(() => loadRef());
  const [editing, setEditing] = useState(() => !loadRef());

  // 設定階段
  const [recording, setRecording] = useState(false);
  const [recLeft, setRecLeft] = useState(0);
  const [refUrl, setRefUrl] = useState('');
  const [refText, setRefText] = useState('');
  const [pcm, setPcm] = useState('');
  const [seconds, setSeconds] = useState(0);

  // 使用階段
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');
  const [needModel, setNeedModel] = useState(false);
  const [resultUrl, setResultUrl] = useState('');
  const [playing, setPlaying] = useState(false);
  /** 品質：步數越多越穩、越慢 */
  const [steps, setSteps] = useState(() => {
    try {
      return localStorage.getItem('voiceclone.steps') || '8';
    } catch {
      return '8';
    }
  });

  const recRef = useRef<MediaRecorder | null>(null);
  const chunks = useRef<Blob[]>([]);
  const timer = useRef<number | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const audioRef = useRef<HTMLAudioElement>(null);

  useEffect(() => {
    if (!isNative()) return;
    void LocalModel.voiceCloneStatus()
      .then((s) => setNeedModel(!s.ready))
      .catch(() => undefined);
    return () => {
      if (timer.current) window.clearInterval(timer.current);
      recRef.current?.stream.getTracks().forEach((tr) => tr.stop());
    };
  }, []);

  function showErr(m: string): void {
    setErr(m);
    onError(m);
  }

  async function takeBlob(blob: Blob): Promise<void> {
    setErr('');
    setMsg(t('clone_decoding'));
    try {
      const r = await toPcm16(blob);
      if (r.seconds < 3) {
        showErr(t('clone_too_short'));
        setMsg('');
        return;
      }
      if (r.seconds > 15) {
        showErr(t('clone_too_long'));
        setMsg('');
        return;
      }
      setPcm(r.b64);
      setSeconds(r.seconds);
      setRefUrl(URL.createObjectURL(blob));
      setMsg(t('clone_ref_ok', { s: String(Math.round(r.seconds)) }));
    } catch (e) {
      showErr(t('clone_decode_fail') + (e instanceof Error ? e.message : String(e)));
      setMsg('');
    }
  }

  async function startRecording(): Promise<void> {
    setErr('');
    if (!navigator.mediaDevices?.getUserMedia) {
      showErr(t('clone_no_mic') + '這個 WebView 不支援錄音');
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
        if (chunks.current.length > 0) void takeBlob(new Blob(chunks.current, { type: rec.mimeType || 'audio/webm' }));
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
      showErr(t('clone_no_mic') + (e instanceof Error ? e.message : String(e)));
    }
  }

  function stopRecording(): void {
    if (timer.current) window.clearInterval(timer.current);
    if (recRef.current && recRef.current.state !== 'inactive') recRef.current.stop();
  }

  function finishSetup(): void {
    setErr('');
    if (!pcm) {
      showErr(t('clone_need_ref'));
      return;
    }
    if (!refText.trim()) {
      showErr(t('clone_need_ref_text'));
      return;
    }
    const r: VoiceRef = { pcm, refText: refText.trim(), seconds };
    saveRef(r);
    setSaved(r);
    setEditing(false);
    setMsg('');
  }

  function resetSetup(): void {
    if (saved) {
      setRefText(saved.refText);
      setSeconds(saved.seconds);
      setPcm(saved.pcm);
      setRefUrl('');
    }
    setEditing(true);
    setMsg('');
    setErr('');
  }

  async function generate(): Promise<void> {
    setErr('');
    setMsg('');
    if (!saved) {
      showErr(t('clone_need_setup'));
      setEditing(true);
      return;
    }
    if (!text.trim()) {
      showErr(t('clone_need_text'));
      return;
    }
    setBusy(true);
    setMsg(t('clone_working'));
    setResultUrl('');
    try {
      const r = await LocalModel.voiceClone({
        text: text.trim(),
        refText: saved.refText,
        refPcm: saved.pcm,
        refRate: 16000,
        steps: Number(steps) || 8,
      });
      const url = 'data:audio/wav;base64,' + r.audioBase64;
      setResultUrl(url);
      onDone(url, t('clone_done', { s: String(Math.max(1, Math.round(r.ms / 1000))) }));
      setMsg('');
    } catch (e) {
      showErr(t('clone_fail') + (e instanceof Error ? e.message : String(e)));
      setMsg('');
    } finally {
      setBusy(false);
    }
  }

  function togglePlay(): void {
    const a = audioRef.current;
    if (!a) return;
    if (a.paused) {
      void a.play().then(() => setPlaying(true)).catch(() => setPlaying(false));
    } else {
      a.pause();
      a.currentTime = 0;
      setPlaying(false);
    }
  }

  return (
    <div className={inline ? 'voice-clone-inline' : 'card panel'}>
      {inline ? null : (
        <div className="row">
          <div className="grow" style={{ fontWeight: 600 }}>
            🎭 {t('clone_title')}
          </div>
          <button className="ghost small" onClick={onClose}>
            {t('collapse')}
          </button>
        </div>
      )}

      {needModel ? (
        <div className="hint" style={{ marginTop: 6 }}>
          {t('clone_need_model')}
        </div>
      ) : null}

      {err ? (
        <div className="err" style={{ marginTop: 6, whiteSpace: 'pre-wrap' }}>
          {err}
        </div>
      ) : null}

      {editing ? (
        <>
          <div className="hint" style={{ marginTop: 8, fontWeight: 600 }}>
            {t('clone_setup_title')}
          </div>
          <div className="hint" style={{ marginTop: 4 }}>
            {t('clone_step1')}
          </div>
          <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
            <button className={'ghost small' + (recording ? ' on' : '')} aria-pressed={recording} onClick={recording ? stopRecording : () => void startRecording()}>
              {recording ? `⏹ ${t('clone_recording', { s: String(Math.max(0, recLeft)) })}` : `🎤 ${t('clone_record')}`}
            </button>
            <button className="ghost small" onClick={() => fileRef.current?.click()}>
              {t('clone_pick')}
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
          </div>
          {refUrl ? <audio src={refUrl} controls style={{ width: '100%', marginTop: 6 }} /> : null}

          <div className="hint" style={{ marginTop: 8 }}>
            {t('clone_step2')}
          </div>
          <input
            style={{ width: '100%' }}
            placeholder={t('clone_ref_text_ph')}
            value={refText}
            onChange={(e) => setRefText(e.target.value)}
          />

          <div className="row" style={{ marginTop: 8 }}>
            <button className="primary" disabled={!pcm || !refText.trim()} onClick={finishSetup}>
              {t('clone_setup_done')}
            </button>
            {saved ? (
              <button className="ghost small" onClick={() => setEditing(false)}>
                {t('collapse')}
              </button>
            ) : null}
          </div>
          {msg ? <div className="hint" style={{ marginTop: 6 }}>{msg}</div> : null}
        </>
      ) : (
        <>
          <div className="hint" style={{ marginTop: 8 }}>
            {t('clone_voice_card', { s: String(Math.round(saved?.seconds || 0)) })}
          </div>
          <div className="row" style={{ marginTop: 4 }}>
            <button className="ghost small" onClick={resetSetup}>
              {t('clone_reset')}
            </button>
          </div>

          <div className="hint" style={{ marginTop: 8, fontWeight: 600 }}>
            {t('clone_step3')}
          </div>
          <textarea
            style={{ width: '100%', minHeight: 64 }}
            placeholder={t('clone_text_ph')}
            value={text}
            onChange={(e) => setText(e.target.value)}
          />

          <div className="row" style={{ marginTop: 8, flexWrap: 'wrap' }}>
            <button className={'primary' + (busy ? ' on' : '')} disabled={busy} onClick={() => void generate()}>
              {busy ? t('clone_generating') : t('clone_generate')}
            </button>
            <select
              value={steps}
              title={t('clone_quality')}
              aria-label={t('clone_quality')}
              onChange={(e) => {
                setSteps(e.target.value);
                try {
                  localStorage.setItem('voiceclone.steps', e.target.value);
                } catch {
                  /* 存不進去只影響這次 */
                }
              }}
            >
              <option value="4">{t('clone_q_fast')}</option>
              <option value="8">{t('clone_q_std')}</option>
              <option value="16">{t('clone_q_high')}</option>
            </select>
          </div>
          {busy ? <div className="hint" style={{ marginTop: 6 }}>{t('clone_first_run')}</div> : null}

          {resultUrl ? (
            <div style={{ marginTop: 8 }}>
              <audio
                ref={audioRef}
                src={resultUrl}
                onPlay={() => setPlaying(true)}
                onPause={() => setPlaying(false)}
                onEnded={() => setPlaying(false)}
                style={{ display: 'none' }}
              />
              <div className="row" style={{ gap: 6 }}>
                <button className="ghost small" onClick={togglePlay}>
                  {playing ? `⏹ ${t('clone_stop')}` : `▶ ${t('clone_play')}`}
                </button>
                <button
                  className="ghost small"
                  onClick={() =>
                    void (async () => {
                      try {
                        const blob = await (await fetch(resultUrl)).blob();
                        const buf = new Uint8Array(await blob.arrayBuffer());
                        let bin = '';
                        for (let i = 0; i < buf.length; i += 0x8000) {
                          bin += String.fromCharCode.apply(
                            null,
                            Array.from(buf.subarray(i, i + 0x8000)) as unknown as number[],
                          );
                        }
                        const r = await saveBase64ToDownloads(
                          datedDownloadName('我的聲音', 'wav'),
                          btoa(bin),
                          'audio/wav',
                        );
                        setMsg('已存到手機 ' + r.path);
                      } catch (e) {
                        onError(e instanceof Error ? e.message : String(e));
                      }
                    })()
                  }
                >
                  {t('clone_download')}
                </button>
              </div>
            </div>
          ) : null}
          {msg ? <div className="hint" style={{ marginTop: 6 }}>{msg}</div> : null}
        </>
      )}

      <div className="hint" style={{ marginTop: 8 }}>
        {t('clone_consent')}
      </div>
    </div>
  );
}

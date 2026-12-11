import { useEffect, useRef, useState } from 'react';
import { isNative, LocalModel } from '../lib/native';
import { t } from '../lib/i18n';

interface Props {
  onClose: () => void;
  onError: (msg: string) => void;
  /** 生成完成：把一句說明放進對話，音訊留在這個面板播 */
  onDone: (url: string, note: string) => void;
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

export default function VoiceClonePanel({ onClose, onError, onDone }: Props) {
  const [recording, setRecording] = useState(false);
  const [recLeft, setRecLeft] = useState(0);
  const [refUrl, setRefUrl] = useState('');
  const [pcm, setPcm] = useState('');
  const [refText, setRefText] = useState('');
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [needModel, setNeedModel] = useState(false);
  const [resultUrl, setResultUrl] = useState('');

  const recRef = useRef<MediaRecorder | null>(null);
  const chunks = useRef<Blob[]>([]);
  const timer = useRef<number | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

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

  async function takeBlob(blob: Blob): Promise<void> {
    setMsg(t('clone_decoding'));
    try {
      const { b64, seconds } = await toPcm16(blob);
      if (seconds < 3) {
        onError(t('clone_too_short'));
        setMsg('');
        return;
      }
      if (seconds > 15) {
        onError(t('clone_too_long'));
        setMsg('');
        return;
      }
      setPcm(b64);
      setRefUrl(URL.createObjectURL(blob));
      setMsg(t('clone_ref_ok', { s: String(Math.round(seconds)) }));
    } catch (e) {
      onError(t('clone_decode_fail') + (e instanceof Error ? e.message : String(e)));
      setMsg('');
    }
  }

  async function startRecording(): Promise<void> {
    onError('');
    if (!navigator.mediaDevices?.getUserMedia) {
      onError(t('clone_no_mic'));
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
      setRecLeft(8);
      let left = 8;
      timer.current = window.setInterval(() => {
        left -= 1;
        setRecLeft(left);
        if (left <= 0) {
          if (timer.current) window.clearInterval(timer.current);
          if (rec.state !== 'inactive') rec.stop();
        }
      }, 1000);
    } catch (e) {
      onError(t('clone_no_mic') + (e instanceof Error ? e.message : String(e)));
    }
  }

  function stopRecording(): void {
    if (timer.current) window.clearInterval(timer.current);
    if (recRef.current && recRef.current.state !== 'inactive') recRef.current.stop();
  }

  async function generate(): Promise<void> {
    onError('');
    setMsg('');
    if (!pcm) {
      onError(t('clone_need_ref'));
      return;
    }
    if (!refText.trim()) {
      onError(t('clone_need_ref_text'));
      return;
    }
    if (!text.trim()) {
      onError(t('clone_need_text'));
      return;
    }
    setBusy(true);
    setMsg(t('clone_working'));
    try {
      const r = await LocalModel.voiceClone({
        text: text.trim(),
        refText: refText.trim(),
        refPcm: pcm,
        refRate: 16000,
      });
      const url = 'data:audio/wav;base64,' + r.audioBase64;
      setResultUrl(url);
      onDone(url, t('clone_done', { s: String(Math.max(1, Math.round(r.ms / 1000))) }));
      setMsg('');
    } catch (e) {
      onError(t('clone_fail') + (e instanceof Error ? e.message : String(e)));
      setMsg('');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="card panel">
      <div className="row">
        <div className="grow" style={{ fontWeight: 600 }}>
          🎭 {t('clone_title')}
        </div>
        <button className="ghost small" onClick={onClose}>
          {t('collapse')}
        </button>
      </div>

      {needModel ? (
        <div className="hint" style={{ marginTop: 6 }}>
          {t('clone_need_model')}
        </div>
      ) : null}

      <div className="hint" style={{ marginTop: 6 }}>
        {t('clone_step1')}
      </div>
      <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
        <button className={'ghost small' + (recording ? ' on' : '')} onClick={recording ? stopRecording : () => void startRecording()}>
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
        className="grow"
        style={{ width: '100%' }}
        placeholder={t('clone_ref_text_ph')}
        value={refText}
        onChange={(e) => setRefText(e.target.value)}
      />

      <div className="hint" style={{ marginTop: 8 }}>
        {t('clone_step3')}
      </div>
      <textarea
        style={{ width: '100%', minHeight: 64 }}
        placeholder={t('clone_text_ph')}
        value={text}
        onChange={(e) => setText(e.target.value)}
      />

      <div className="row" style={{ marginTop: 8 }}>
        <button className={'primary' + (busy ? ' on' : '')} disabled={busy} onClick={() => void generate()}>
          {busy ? t('clone_generating') : t('clone_generate')}
        </button>
      </div>
      {resultUrl ? (
        <div style={{ marginTop: 8 }}>
          <audio src={resultUrl} controls autoPlay style={{ width: '100%' }} />
          <div className="row" style={{ marginTop: 6 }}>
            <a className="ghost small" href={resultUrl} download="我的聲音.wav">
              {t('clone_download')}
            </a>
          </div>
        </div>
      ) : null}
      {msg ? <div className="hint" style={{ marginTop: 6 }}>{msg}</div> : null}
      <div className="hint" style={{ marginTop: 6 }}>
        {t('clone_consent')}
      </div>
    </div>
  );
}

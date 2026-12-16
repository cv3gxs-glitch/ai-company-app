import { useEffect, useRef, useState } from 'react';
import { isNative, SystemSpeech } from './native';

type SpeechRecLike = {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  onresult: (ev: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void;
  onerror: (ev: { error?: string }) => void;
  onend: () => void;
  start: () => void;
  stop: () => void;
};

/**
 * 語音輸入（三頁共用）：手機走 Android 內建語音辨識，網頁退回 Web Speech API。
 * 聽到的字會接在目前的輸入內容後面。
 */
export function useDictation(
  value: string,
  setValue: (next: string) => void,
  onFlash: (msg: string) => void,
) {
  const [listening, setListening] = useState(false);
  const [micAvail, setMicAvail] = useState(false);
  const valueRef = useRef(value);
  valueRef.current = value;
  const setValueRef = useRef(setValue);
  setValueRef.current = setValue;
  const onFlashRef = useRef(onFlash);
  onFlashRef.current = onFlash;
  const micBaseRef = useRef('');
  const micRef = useRef<{ stop: () => void } | null>(null);

  useEffect(() => {
    let alive = true;
    const handles: Array<{ remove: () => void }> = [];
    void (async () => {
      if (isNative()) {
        try {
          const h1 = await SystemSpeech.addListener('partial', (d) => {
            if (!alive) return;
            setValueRef.current((micBaseRef.current + (d.text || '')).slice(0, 6000));
          });
          const h2 = await SystemSpeech.addListener('result', (d) => {
            if (!alive) return;
            const text = (d.text || '').trim();
            setListening(false);
            if (text) setValueRef.current((micBaseRef.current + text).slice(0, 6000));
          });
          const h3 = await SystemSpeech.addListener('error', (d) => {
            if (!alive) return;
            setListening(false);
            if (d && d.code !== 7) onFlashRef.current(d.message || '語音辨識失敗');
          });
          if (alive) handles.push(h1, h2, h3);
          else [h1, h2, h3].forEach((h) => h.remove());
          const r = await SystemSpeech.isAvailable();
          if (alive) setMicAvail(!!r.available);
        } catch {
          if (alive) setMicAvail(false);
        }
      } else {
        const w = window as unknown as { SpeechRecognition?: unknown; webkitSpeechRecognition?: unknown };
        if (alive) setMicAvail(!!(w.SpeechRecognition || w.webkitSpeechRecognition));
      }
    })();
    return () => {
      alive = false;
      handles.forEach((h) => h.remove());
      if (isNative()) void SystemSpeech.cancel().catch(() => undefined);
    };
  }, []);

  function startWebSpeech(): boolean {
    const w = window as unknown as {
      SpeechRecognition?: new () => SpeechRecLike;
      webkitSpeechRecognition?: new () => SpeechRecLike;
    };
    const SR = w.SpeechRecognition || w.webkitSpeechRecognition;
    if (!SR) return false;
    try {
      const rec = new SR();
      rec.lang = 'zh-TW';
      rec.interimResults = true;
      rec.continuous = false;
      rec.onresult = (ev) => {
        let text = '';
        for (let i = 0; i < ev.results.length; i++) text += ev.results[i][0]?.transcript || '';
        setValueRef.current((micBaseRef.current + text).slice(0, 6000));
      };
      rec.onerror = (ev) => {
        setListening(false);
        const code = ev?.error || '';
        if (code !== 'aborted' && code !== 'no-speech') onFlashRef.current('語音辨識失敗：' + code);
      };
      rec.onend = () => {
        micRef.current = null;
        setListening(false);
      };
      micRef.current = rec;
      rec.start();
      setListening(true);
      return true;
    } catch {
      return false;
    }
  }

  async function stopMic(): Promise<void> {
    if (!listening) return;
    setListening(false);
    try {
      if (isNative()) await SystemSpeech.stop();
      else micRef.current?.stop();
    } catch {
      /* ignore */
    }
  }

  async function toggleMic(): Promise<void> {
    if (listening) {
      setListening(false);
      try {
        if (isNative()) await SystemSpeech.stop();
        else micRef.current?.stop();
      } catch {
        /* ignore */
      }
      return;
    }
    const cur = valueRef.current.replace(/\s+$/, '');
    micBaseRef.current = cur ? cur + ' ' : '';
    if (isNative()) {
      try {
        await SystemSpeech.start({ lang: 'zh-TW' });
        setListening(true);
        return;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (startWebSpeech()) return;
        onFlashRef.current('語音輸入打不開：' + msg + '（若手機沒有內建語音辨識服務，可改用鍵盤輸入）');
        return;
      }
    }
    if (!startWebSpeech()) onFlashRef.current('這台裝置不支援語音辨識');
  }

  return { listening, micAvail, toggleMic, stopMic };
}

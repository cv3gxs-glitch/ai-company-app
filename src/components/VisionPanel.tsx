import { useEffect, useRef, useState } from 'react';
import { isNative, LocalModel } from '../lib/native';
import { t } from '../lib/i18n';
import { countByLabel, type DetectionBox } from '../lib/visionCore';

/**
 * 即時物件辨識（嵌在「YOLO11n」模型卡展開區，v0.50.113）：
 * WebView getUserMedia 開相機預覽，逐幀截圖送原生 YOLO11n 辨識，
 * 框與標籤畫在預覽上的 overlay canvas。上一幀還沒辨識完就跳幀（不排隊），
 * FPS 由手機效能決定（約 3～8）。畫面只在本機處理、不上傳、不存檔。
 */
export default function VisionPanel({ downloaded }: { downloaded: boolean }) {
  const [running, setRunning] = useState(false);
  const [boxes, setBoxes] = useState<DetectionBox[]>([]);
  const [fps, setFps] = useState(0);
  const [ms, setMs] = useState(0);
  const [err, setErr] = useState('');
  const [facing, setFacing] = useState<'environment' | 'user'>('environment');
  const videoRef = useRef<HTMLVideoElement>(null);
  const overlayRef = useRef<HTMLCanvasElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const runningRef = useRef(false);
  const timerRef = useRef<number | null>(null);
  const lastDoneRef = useRef(0);
  const mountedRef = useRef(true);

  function drawOverlay(list: DetectionBox[]): void {
    const canvas = overlayRef.current;
    const video = videoRef.current;
    if (!canvas || !video) return;
    const w = video.clientWidth;
    const h = video.clientHeight;
    if (!w || !h) return;
    if (canvas.width !== w) canvas.width = w;
    if (canvas.height !== h) canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, w, h);
    ctx.lineWidth = 2;
    ctx.font = '13px sans-serif';
    for (const b of list) {
      const x = b.x * w;
      const y = b.y * h;
      const bw = b.w * w;
      const bh = b.h * h;
      ctx.strokeStyle = '#22c55e';
      ctx.strokeRect(x, y, bw, bh);
      const label = `${b.labelZh} ${Math.round(b.confidence * 100)}%`;
      const tw = ctx.measureText(label).width + 8;
      const ly = Math.max(0, y - 18);
      ctx.fillStyle = 'rgba(22,163,74,0.9)';
      ctx.fillRect(x, ly, tw, 18);
      ctx.fillStyle = '#fff';
      ctx.fillText(label, x + 4, ly + 13);
    }
  }

  function stop(): void {
    runningRef.current = false;
    setRunning(false);
    if (timerRef.current) window.clearTimeout(timerRef.current);
    timerRef.current = null;
    streamRef.current?.getTracks().forEach((tr) => tr.stop());
    streamRef.current = null;
    if (videoRef.current) videoRef.current.srcObject = null;
    setBoxes([]);
    setFps(0);
    drawOverlay([]);
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stop(); // 離開卡片就關相機
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function captureLoop(): Promise<void> {
    if (!runningRef.current) return;
    const video = videoRef.current;
    if (!video || video.readyState < 2 || document.visibilityState !== 'visible') {
      timerRef.current = window.setTimeout(() => void captureLoop(), 400);
      return;
    }
    try {
      // 截圖縮到寬 640 再送：YOLO 輸入就是 640，送大圖只浪費編碼與傳輸
      const vw = video.videoWidth || 640;
      const vh = video.videoHeight || 480;
      const scale = Math.min(1, 640 / vw);
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(vw * scale));
      canvas.height = Math.max(1, Math.round(vh * scale));
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('canvas');
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      const dataUrl = canvas.toDataURL('image/jpeg', 0.7);
      const imageBase64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
      const r = await LocalModel.detectObjects({ imageBase64, conf: 0.35 });
      if (!runningRef.current) return;
      setBoxes(r.boxes);
      setMs(r.ms);
      drawOverlay(r.boxes);
      const now = performance.now();
      if (lastDoneRef.current) {
        const inst = 1000 / Math.max(1, now - lastDoneRef.current);
        setFps((prev) => (prev ? prev * 0.7 + inst * 0.3 : inst));
      }
      lastDoneRef.current = now;
      setErr('');
    } catch (e) {
      if (!runningRef.current) return;
      setErr(e instanceof Error ? e.message : String(e));
      // 辨識失敗（例如模型被刪）就停，不要無限重試刷錯誤
      stop();
      return;
    }
    if (runningRef.current) {
      timerRef.current = window.setTimeout(() => void captureLoop(), 30);
    }
  }

  async function start(nextFacing: 'environment' | 'user' = facing): Promise<void> {
    setErr('');
    if (!isNative()) {
      setErr(t('vision_app_only'));
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      setErr(t('vision_no_camera'));
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: nextFacing, width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false,
      });
      if (!mountedRef.current) {
        stream.getTracks().forEach((tr) => tr.stop());
        return;
      }
      streamRef.current = stream;
      const video = videoRef.current;
      if (!video) {
        stream.getTracks().forEach((tr) => tr.stop());
        return;
      }
      video.srcObject = stream;
      await video.play();
      runningRef.current = true;
      lastDoneRef.current = 0;
      setRunning(true);
      void captureLoop();
    } catch (e) {
      setErr(t('vision_camera_denied') + (e instanceof Error ? e.message : String(e)));
    }
  }

  function switchCamera(): void {
    const next = facing === 'environment' ? 'user' : 'environment';
    setFacing(next);
    if (running) {
      stop();
      // 等舊串流真的放掉再開新的，免得相機被占用
      window.setTimeout(() => void start(next), 250);
    }
  }

  if (!downloaded) {
    return (
      <div style={{ marginTop: 10 }}>
        <div style={{ fontWeight: 600 }}>{t('vision_title')}</div>
        <p className="muted" style={{ marginTop: 4 }}>{t('vision_need_model')}</p>
        <p className="muted" style={{ marginTop: 4, fontSize: 12 }}>{t('vision_license')}</p>
      </div>
    );
  }

  const counts = countByLabel(boxes);
  return (
    <div style={{ marginTop: 10 }}>
      <div className="row" style={{ alignItems: 'center' }}>
        <div className="grow" style={{ fontWeight: 600, minWidth: 0 }}>{t('vision_title')}</div>
        {running ? (
          <span className="badge ok">
            {fps ? fps.toFixed(1) + ' FPS' : '…'} · {ms} ms · {boxes.length}
          </span>
        ) : null}
      </div>
      <p className="muted" style={{ marginTop: 4 }}>{t('vision_hint')}</p>
      <div style={{ position: 'relative', marginTop: 8, lineHeight: 0, borderRadius: 8, overflow: 'hidden', background: '#000' }}>
        <video
          ref={videoRef}
          playsInline
          muted
          style={{ width: '100%', height: 'auto', display: running ? 'block' : 'none' }}
        />
        <canvas
          ref={overlayRef}
          style={{
            position: 'absolute', inset: 0, width: '100%', height: '100%',
            display: running ? 'block' : 'none', pointerEvents: 'none',
          }}
        />
        {!running ? (
          <div className="muted" style={{ padding: '28px 12px', textAlign: 'center', lineHeight: 1.5 }}>
            {t('vision_preview_empty')}
          </div>
        ) : null}
      </div>
      {running && counts.length ? (
        <div className="row wrap" style={{ marginTop: 8, gap: 6 }}>
          {counts.map((c) => (
            <span key={c.label} className="badge ok">{c.labelZh}×{c.count}</span>
          ))}
        </div>
      ) : null}
      {err ? <p className="muted" style={{ marginTop: 8 }}>{err}</p> : null}
      <div className="row wrap" style={{ marginTop: 10, gap: 8 }}>
        {running ? (
          <button className="danger small" onClick={stop}>{t('vision_stop')}</button>
        ) : (
          <button className="primary small" onClick={() => void start()}>{t('vision_start')}</button>
        )}
        <button className="ghost small" onClick={switchCamera}>{t('vision_switch')}</button>
      </div>
      <p className="muted" style={{ marginTop: 8, fontSize: 12 }}>{t('vision_license')}</p>
    </div>
  );
}

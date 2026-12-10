import { useCallback, useEffect, useRef, useState } from 'react';
import {
  LocalModel,
  isNative,
  nativeDiagnose,
  type DiagnoseResult,
  type DownloadProgress,
  type ModelInfo,
} from '../lib/native';

/** 網頁預覽時沒有原生層，用這份固定清單讓畫面還是看得懂。 */
const FALLBACK: ModelInfo[] = [
  { id: 'mobilenet', name: '圖片分類（EfficientNet-Lite0）', kind: '認圖片', bytes: 18582189, hasSource: true, downloaded: false, downloadedBytes: 0 },
  { id: 'modnet', name: '人像去背（Selfie Multiclass）', kind: '去背', bytes: 0, hasSource: true, downloaded: false, downloadedBytes: 0 },
  { id: 'swin2sr', name: 'Swin2SR x2', kind: '放大', bytes: 0, hasSource: false, downloaded: false, downloadedBytes: 0 },
  { id: 'clip', name: 'CLIP ViT-B/32', kind: '用文字找圖', bytes: 0, hasSource: false, downloaded: false, downloadedBytes: 0 },
  { id: 'flux2-klein', name: 'FLUX.2 klein 4B', kind: '生圖', bytes: 0, hasSource: false, downloaded: false, downloadedBytes: 0 },
  { id: 'qwen-image', name: 'Qwen-Image 2.1', kind: '生圖', bytes: 0, hasSource: false, downloaded: false, downloadedBytes: 0 },
  { id: 'minimax-h3', name: 'MiniMax-H3', kind: '圖片生影片', bytes: 0, hasSource: false, downloaded: false, downloadedBytes: 0 },
  { id: 'fasth3', name: 'FastH3', kind: '文字生影片', bytes: 0, hasSource: false, downloaded: false, downloadedBytes: 0 },
  { id: 'yue2', name: 'YuE2', kind: '生音樂', bytes: 0, hasSource: false, downloaded: false, downloadedBytes: 0 },
];

const READY_IDS = ['mobilenet', 'modnet'];

function formatSize(bytes: number): string {
  if (!bytes) return '';
  const mb = bytes / (1024 * 1024);
  return mb >= 1024 ? (mb / 1024).toFixed(1) + ' GB' : Math.round(mb) + ' MB';
}

/**
 * 選進來的圖先縮小再送給原生。
 * 手機的相機照一張就 5MB，base64 後更大，直接塞過橋會把 WebView 壓垮。
 */
function readImageBase64(file: File, maxSide = 768): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        const scale = Math.min(1, maxSide / Math.max(img.width, img.height));
        const w = Math.max(1, Math.round(img.width * scale));
        const h = Math.max(1, Math.round(img.height * scale));
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          reject(new Error('這台裝置的瀏覽器不支援處理圖片'));
          return;
        }
        ctx.drawImage(img, 0, 0, w, h);
        const dataUrl = canvas.toDataURL('image/jpeg', 0.85);
        resolve(dataUrl.slice(dataUrl.indexOf(',') + 1));
      };
      img.onerror = () => reject(new Error('這張圖讀不進來'));
      img.src = String(reader.result || '');
    };
    reader.onerror = () => reject(new Error('讀不到這張圖'));
    reader.readAsDataURL(file);
  });
}

export default function LocalModelsPage() {
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [diag, setDiag] = useState<DiagnoseResult | null>(null);
  const [progress, setProgress] = useState<Record<string, DownloadProgress>>({});
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');
  const resultRef = useRef<HTMLDivElement | null>(null);
  const [preview, setPreview] = useState('');
  const [result, setResult] = useState('');

  const refresh = useCallback(async () => {
    if (!isNative()) {
      setModels(FALLBACK);
      return;
    }
    try {
      const r = await LocalModel.listModels();
      setModels(r.models);
    } catch (e) {
      setErr(e instanceof Error ? e.message : '讀不到模型清單');
    }
  }, []);

  useEffect(() => {
    void refresh();
    void nativeDiagnose().then(setDiag);
    if (!isNative()) return;
    let handle: { remove: () => void } | null = null;
    void LocalModel.addListener('modelProgress', (p) => {
      setProgress((prev) => ({ ...prev, [p.id]: p }));
    }).then((h) => {
      handle = h;
    });
    return () => {
      handle?.remove();
    };
  }, [refresh]);

  useEffect(() => {
    if (preview || err) resultRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, [preview, err]);

  async function download(id: string) {
    setBusy(id);
    setErr('');
    try {
      await LocalModel.downloadModel({ id });
      await refresh();
    } catch (e) {
      setErr(e instanceof Error ? e.message : '下載失敗');
    } finally {
      setBusy('');
      setProgress((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
    }
  }

  async function remove(id: string) {
    setBusy(id);
    try {
      await LocalModel.deleteModel({ id });
      await refresh();
      setResult('');
      setPreview('');
    } catch (e) {
      setErr(e instanceof Error ? e.message : '刪不掉');
    } finally {
      setBusy('');
    }
  }

  const fileRef = useRef<HTMLInputElement>(null);
  const [pendingAction, setPendingAction] = useState<'classify' | 'bg' | null>(null);

  function pickImage(action: 'classify' | 'bg') {
    setPendingAction(action);
    setResult('');
    setPreview('');
    fileRef.current?.click();
  }

  async function onFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || !pendingAction) return;
    const action = pendingAction;
    setPendingAction(null);
    setBusy(action);
    setErr('');
    try {
      const b64 = await readImageBase64(file);
      setPreview('data:image/png;base64,' + b64);
      if (action === 'classify') {
        const r = await LocalModel.classifyImage({ imageBase64: b64 });
        const lines = r.top.map((t, i) => (i + 1) + '. ' + t.label + '（' + t.score.toFixed(1) + '%）');
        setResult('這張圖最像：\n' + lines.join('\n'));
      } else {
        const r = await LocalModel.removeBackground({ imageBase64: b64 });
        setPreview('data:image/png;base64,' + r.imageBase64);
        setResult('去背完成，背景已變成透明。長按上面那張圖可以存下來。');
      }
    } catch (err2) {
      setErr(err2 instanceof Error ? err2.message : '執行失敗');
    } finally {
      setBusy('');
    }
  }

  return (
    <div className="page">
      <div className="card">
        <h3>這台手機跑不跑得動</h3>
        {diag ? (
          <div className="mono" style={{ display: 'grid', gap: 4 }}>
            <div>裝置：{diag.deviceModel || '未知'}</div>
            <div>記憶體：總 {Math.round(diag.totalMemMb / 1024)} GB · 可用 {Math.round(diag.availMemMb / 1024)} GB · {diag.cores} 核心</div>
            <div>
              原生推論：<span className={diag.litertAvailable ? 'badge ok' : 'badge bad'}>
                {diag.litertAvailable ? '可用' : '不可用'}
              </span>
            </div>
            <div className="muted">{diag.message}</div>
          </div>
        ) : (
          <p className="muted">{isNative() ? '檢查中…' : '網頁預覽看不到這台手機的規格，裝到手機才會顯示。'}</p>
        )}
      </div>

      {busy === 'classify' || busy === 'bg' ? (
        <div className="card">
          <h3>處理中</h3>
          <p className="muted">
            {busy === 'classify' ? '正在看這張圖是什麼，第一次會慢一點…' : '正在把背景拿掉，第一次會慢一點…'}
          </p>
        </div>
      ) : null}

      {err ? <div className="err">{err}</div> : null}

      {preview ? (
        <div className="card" ref={resultRef}>
          <h3>結果</h3>
          <img src={preview} alt="處理結果" style={{ width: '100%', borderRadius: 10, background: '#fff' }} />
          {result ? <div style={{ marginTop: 8, whiteSpace: 'pre-wrap' }}>{result}</div> : null}
        </div>
      ) : null}

      <input
        ref={fileRef}
        type="file"
        accept="image/*"
        style={{ display: 'none' }}
        onChange={(e) => void onFile(e)}
      />

      {models.map((m) => {
        const p = progress[m.id];
        const ready = READY_IDS.includes(m.id);
        return (
          <div className="card" key={m.id}>
            <div className="row">
              <div className="grow">
                <div style={{ fontWeight: 600 }}>{m.name}</div>
                <div className="muted">
                  {m.kind}
                  {m.bytes ? ' · 約 ' + formatSize(m.bytes) : ''}
                  {m.downloaded ? ' · 已下載 ' + formatSize(m.downloadedBytes) : ''}
                </div>
              </div>
            </div>

            {p ? (
              <div style={{ marginTop: 8 }}>
                <div className="muted">下載中 {p.percent >= 0 ? p.percent + '%' : formatSize(p.doneBytes)}</div>
                <div style={{ height: 6, background: 'var(--border)', borderRadius: 3, marginTop: 4 }}>
                  <div
                    style={{
                      height: 6,
                      width: Math.max(2, p.percent) + '%',
                      background: 'var(--primary)',
                      borderRadius: 3,
                    }}
                  />
                </div>
              </div>
            ) : null}

            <div className="row wrap" style={{ marginTop: 10 }}>
              {!m.downloaded ? (
                <button
                  className="primary"
                  disabled={busy === m.id || !m.hasSource}
                  onClick={() => void download(m.id)}
                >
                  {!m.hasSource ? '接續開發中' : busy === m.id ? '下載中…' : '下載'}
                </button>
              ) : (
                <>
                  {m.id === 'mobilenet' ? (
                    <button className="primary" disabled={busy === 'classify'} onClick={() => pickImage('classify')}>
                      {busy === 'classify' ? '辨識中…' : '選一張圖辨識'}
                    </button>
                  ) : null}
                  {m.id === 'modnet' ? (
                    <button className="primary" disabled={busy === 'bg'} onClick={() => pickImage('bg')}>
                      {busy === 'bg' ? '處理中…' : '選一張圖去背'}
                    </button>
                  ) : null}
                  <button className="ghost" disabled={busy === m.id} onClick={() => void remove(m.id)}>
                    刪除
                  </button>
                </>
              )}
            </div>

            {!ready && m.hasSource ? (
              <p className="muted" style={{ marginTop: 6 }}>這顆已能下載，推論接續開發中。</p>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

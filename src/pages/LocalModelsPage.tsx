import { useCallback, useEffect, useRef, useState } from 'react';
import { Preferences } from '@capacitor/preferences';
import {
  LocalModel,
  isNative,
  nativeDiagnose,
  type DiagnoseResult,
  type DownloadProgress,
  type LiveLine,
  type LiveStateEvent,
  type LiveStatus,
  type LlmStateEvent,
  type LlmStatus,
  type ModelInfo,
} from '../lib/native';
import { disablePro, enableTrial, loadLicense, type License } from '../lib/pro';
import { copyText } from '../lib/save';

/** 網頁預覽時沒有原生層，用這份固定清單讓畫面還是看得懂。 */
const FALLBACK: ModelInfo[] = [
  { id: 'modnet', name: '人像去背（Selfie Multiclass）', kind: '去背', bytes: 0, hasSource: true, downloaded: false, downloadedBytes: 0 },
  { id: 'gemma4e2b', name: 'Gemma 4 E2B（離線大腦）', kind: '離線聊天', bytes: 2588147712, hasSource: true, downloaded: false, downloadedBytes: 0 },
  { id: 'whisper', name: 'Whisper 小型', kind: '即時聽打（地端）', bytes: 41116288, hasSource: true, downloaded: false, downloadedBytes: 0 },
  { id: 'esrgan', name: 'Real-ESRGAN x4plus（圖片放大）', kind: '放大', bytes: 67024900, hasSource: true, downloaded: false, downloadedBytes: 0 },
  {
    id: 'bonsai',
    name: '本機生圖 · Bonsai 4B（FLUX 架構）',
    kind: '生圖',
    bytes: 4264853504,
    hasSource: true,
    downloaded: false,
    downloadedBytes: 0,
  },
  { id: 'z-image', name: 'Z-Image Turbo', kind: '生圖', bytes: 0, hasSource: false, downloaded: false, downloadedBytes: 0 },
  { id: 'ltx-video', name: 'LTX-Video 2B', kind: '圖片生影片', bytes: 0, hasSource: false, downloaded: false, downloadedBytes: 0 },
];

/** 這幾顆目前手機上有原生推論可用；其餘已列進清單，推論要等原生層接上。 */
const READY_IDS = ['modnet', 'whisper', 'gemma4e2b', 'esrgan', 'bonsai'];

/** 每顆模型跑得動的記憶體門檻（MB）與說明 */
const NEEDS: Record<string, { ramMb: number; note: string }> = {
  modnet: { ramMb: 1024, note: '需要 1 GB 可用記憶體' },
  esrgan: { ramMb: 2048, note: '4 倍放大，大圖分塊跑，約十幾秒到一分鐘' },
  gemma4e2b: {
    ramMb: 5120,
    note: '沒網路時的對談大腦。下載 2.4 GB，跑起來占用約 3 GB 記憶體，建議 8 GB 以上機型',
  },
  whisper: { ramMb: 2048, note: '即時聽打，中階機即可；第一次要下載 41 MB' },
  bonsai: {
    ramMb: 4096,
    note: '下載約 4 GB，512×512 生圖，一張 4 步約一分鐘；跑起來尖峰約 3 GB 記憶體，建議 8 GB 以上機型',
  },
  'z-image': { ramMb: 8192, note: '6B 生圖，下載約 9.5 GB，中文文字較強，8 GB 機型可跑' },
  'ltx-video': { ramMb: 8192, note: '影片生成，只支援驍龍 8 Gen 2 以上／天璣 9300 以上等機型' },
};

interface FieldDef {
  key: string;
  label: string;
  type: 'select' | 'number' | 'text';
  options?: string[];
  def: string;
  hint?: string;
}

/** 每顆模型的細項設定（預設收合，點開才看到） */
const SETTINGS_DEF: Record<string, FieldDef[]> = {
  modnet: [
    { key: 'size', label: '處理尺寸', type: 'select', options: ['512', '768', '1024'], def: '768', hint: '越大邊緣越細，越慢' },
    { key: 'feather', label: '邊緣羽化', type: 'select', options: ['0', '1', '2'], def: '1' },
  ],
  esrgan: [
    { key: 'scale', label: '放大倍率', type: 'select', options: ['4'], def: '4', hint: '這顆固定 4 倍' },
  ],
  gemma4e2b: [
    { key: 'maxtok', label: '最長回覆', type: 'select', options: ['256', '512', '1024', '2048'], def: '1024' },
    { key: 'ctx', label: '記憶長度', type: 'select', options: ['2K', '4K', '8K'], def: '4K', hint: '越長越吃記憶體' },
  ],
  whisper: [
    { key: 'lang', label: '語言', type: 'select', options: ['自動', '中文', '英文', '日文'], def: '自動' },
    { key: 'live', label: '即時模式', type: 'select', options: ['開', '關'], def: '開', hint: '開＝邊說邊出字，較耗電' },
  ],
  bonsai: [
    { key: 'steps', label: '生成步數', type: 'select', options: ['4', '6', '8'], def: '4', hint: '4 步就成形；多加步數會慢，細部不一定更好' },
  ],
  'z-image': [
    { key: 'steps', label: '生成步數', type: 'select', options: ['8', '12', '20'], def: '8' },
    { key: 'size', label: '尺寸', type: 'select', options: ['256'], def: '256', hint: '原生 256，會自動再放大' },
  ],
  'ltx-video': [
    { key: 'seconds', label: '影片長度', type: 'select', options: ['1', '5'], def: '1' },
    { key: 'size', label: '尺寸', type: 'select', options: ['768x512', '512x320'], def: '768x512' },
  ],
};

const SETTINGS_KEY = 'ai_company_model_settings_v1';

function formatSize(bytes: number): string {
  if (!bytes) return '';
  const mb = bytes / (1024 * 1024);
  return mb >= 1024 ? (mb / 1024).toFixed(1) + ' GB' : Math.round(mb) + ' MB';
}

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
  const [license, setLicense] = useState<License>({ pro: false, source: '', orderNo: '', paidAt: '' });
  const [openSettings, setOpenSettings] = useState<string>('');
  const [modelSettings, setModelSettings] = useState<Record<string, Record<string, string>>>({});
  const [preview, setPreview] = useState('');
  const [result, setResult] = useState('');
  // 即時聽翻譯
  const [live, setLive] = useState<LiveStatus>({ modelReady: false, micReady: false, running: false });
  const [liveOn, setLiveOn] = useState(false);
  const [liveMsg, setLiveMsg] = useState('');
  const [liveBusy, setLiveBusy] = useState(false);
  const [lines, setLines] = useState<LiveLine[]>([]);
  const [storage, setStorage] = useState<{ usedBytes: number; freeBytes: number } | null>(null);
  const [clearAsk, setClearAsk] = useState(false);
  const [fromLang, setFromLang] = useState('auto');
  const [toLang, setToLang] = useState('zh');
  // 離線大腦（Gemma 4 E2B）
  const [llmStat, setLlmStat] = useState<LlmStatus>({ ready: false, loaded: false, bytes: 0 });
  const [llmAsk, setLlmAsk] = useState('用一句話介紹你自己');
  const [llmOut, setLlmOut] = useState('');
  const [llmStage, setLlmStage] = useState('');
  const [llmBusy, setLlmBusy] = useState(false);
  const [errLog, setErrLog] = useState('');
  // 本機生圖（Bonsai 4B）
  const [genPrompt, setGenPrompt] = useState('');
  const [genBusy, setGenBusy] = useState(false);
  const [genStage, setGenStage] = useState('');
  const resultRef = useRef<HTMLDivElement | null>(null);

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
    void loadLicense().then(setLicense);
    void Preferences.get({ key: SETTINGS_KEY }).then(({ value }) => {
      if (!value) return;
      try {
        setModelSettings(JSON.parse(value) as Record<string, Record<string, string>>);
      } catch {
        /* 壞掉就用預設 */
      }
    });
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

  useEffect(() => {
    if (!isNative()) return;
    let h1: { remove: () => void } | null = null;
    let h2: { remove: () => void } | null = null;
    void LocalModel.addListener('liveText', (d: LiveLine) => {
      setLines((prev) => [...prev.slice(-199), d]);
    }).then((h) => {
      h1 = h;
    });
    void LocalModel.addListener('liveState', (d: LiveStateEvent) => {
      setLiveMsg(d.message || '');
      if (d.state === 'idle' || d.state === 'error') setLiveOn(false);
    }).then((h) => {
      h2 = h;
    });
    void LocalModel.liveStatus().then(setLive).catch(() => {});
    void LocalModel.storageInfo().then(setStorage).catch(() => {});
    void LocalModel.llmStatus().then(setLlmStat).catch(() => {});
    void LocalModel.liveErrorLog().then((r) => setErrLog(r.text)).catch(() => {});
    let h3: { remove: () => void } | null = null;
    void LocalModel.addListener('llmState', (d: LlmStateEvent) => {
      setLlmStage(d.message || '');
    }).then((h) => {
      h3 = h;
    });
    let h4: { remove: () => void } | null = null;
    void LocalModel.addListener('imageProgress', (d) => {
      const pct = d.percent >= 0 && d.percent <= 1 ? ' ' + Math.round(d.percent * 100) + '%' : '';
      setGenStage((d.message || '生圖中…') + pct);
    }).then((h) => {
      h4 = h;
    });
    return () => {
      h1?.remove();
      h2?.remove();
      h3?.remove();
      h4?.remove();
      void LocalModel.liveStop().catch(() => {});
    };
  }, []);

  async function refreshStorage() {
    if (!isNative()) return;
    try {
      setStorage(await LocalModel.storageInfo());
    } catch {
      /* 讀不到就不顯示 */
    }
  }

  async function clearAll() {
    setClearAsk(false);
    setBusy('clear');
    try {
      const r = await LocalModel.clearAllModels();
      await refresh();
      await refreshStorage();
      setErr('');
      setResult('已清掉 ' + formatSize(r.freed) + ' 的模型。');
      setLines([]);
    } catch (e) {
      setErr(e instanceof Error ? e.message : '清不掉');
    } finally {
      setBusy('');
    }
  }

  async function startLive() {
    setErr('');
    setLiveBusy(true);
    try {
      // 先只測麥克風 3 秒：收音有問題就不會載入模型，也看得出是哪一段出錯
      setLiveMsg('先測麥克風 3 秒，請隨便說一句話…');
      const mic = await LocalModel.micTest();
      if (!mic.ok || !mic.heard) {
        throw new Error('麥克風沒有收到聲音（音量 ' + mic.peak + '），請確認麥克風沒被其他程式占用');
      }
      setLiveMsg('麥克風正常（音量 ' + mic.peak + '），正在載入 Whisper 模型…');
      await LocalModel.liveStart({ from: fromLang, to: toLang });
      setLiveOn(true);
      setLiveMsg('正在聽…');
      setLive({ modelReady: true, micReady: true, running: true });
    } catch (e) {
      setErr(e instanceof Error ? e.message : '開不起來');
      await refreshErrLog();
    } finally {
      setLiveBusy(false);
    }
  }

  async function refreshErrLog() {
    if (!isNative()) return;
    try {
      const r = await LocalModel.liveErrorLog();
      setErrLog(r.text);
    } catch {
      /* 讀不到就不顯示 */
    }
  }

  async function clearErrLog() {
    if (!isNative()) return;
    try {
      await LocalModel.liveErrorLog({ clear: true });
      setErrLog('');
    } catch {
      /* 清不掉就算了 */
    }
  }

  async function stopLive() {
    try {
      await LocalModel.liveStop();
    } catch {
      /* 停不下來就算了 */
    }
    setLiveOn(false);
    setLiveMsg('已停止');
  }

  async function saveModelSetting(id: string, key: string, value: string) {
    const next = { ...modelSettings, [id]: { ...(modelSettings[id] ?? {}), [key]: value } };
    setModelSettings(next);
    await Preferences.set({ key: SETTINGS_KEY, value: JSON.stringify(next) });
  }

  async function download(id: string) {
    if (!license.pro) {
      setErr('地端模型要解鎖後才能下載。');
      return;
    }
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

  async function askLlm() {
    const q = llmAsk.trim();
    if (!q) {
      setErr('先打一句要問的話');
      return;
    }
    setErr('');
    setLlmOut('');
    setLlmBusy(true);
    try {
      const r = await LocalModel.localChat({
        text: q,
        system:
          '你在 AI智能公司的手機 App 裡回答問題。用繁體中文、台灣用語，先給結論再說明，不要客套。' +
          '不確定的地方直接說不確定，不要編造。',
      });
      setLlmOut(r.text + '\n\n（' + (r.ms / 1000).toFixed(1) + ' 秒 · 完全離線）');
      setLlmStat(await LocalModel.llmStatus());
    } catch (e) {
      setErr(e instanceof Error ? e.message : '地端大腦沒有回應');
    } finally {
      setLlmBusy(false);
      setLlmStage('');
    }
  }

  async function downloadLlm() {
    await download('gemma4e2b');
    if (isNative()) {
      try {
        setLlmStat(await LocalModel.llmStatus());
      } catch {
        /* 讀不到就照舊 */
      }
    }
    await refreshStorage();
  }

  async function genImage() {
    const prompt = genPrompt.trim();
    if (!prompt) {
      setErr('先打一句要生圖的描述');
      return;
    }
    setErr('');
    setPreview('');
    setResult('');
    setGenBusy(true);
    setGenStage('載入生圖模型…');
    try {
      const steps = Number(modelSettings['bonsai']?.steps ?? '4') || 4;
      const r = await LocalModel.bonsaiGenerate({ prompt, steps });
      setPreview('data:image/png;base64,' + r.imageBase64);
      setResult(
        '生圖完成（' + Math.round(r.ms / 1000) + ' 秒，' + steps + ' 步，種子 ' + r.seed + '）。長按上面那張圖可以存下來。',
      );
    } catch (e) {
      setErr(e instanceof Error ? e.message : '生圖失敗');
    } finally {
      setGenBusy(false);
      setGenStage('');
    }
  }

  async function cancelGen() {
    try {
      await LocalModel.bonsaiCancel();
      setGenStage('已停止');
    } catch {
      /* 停不下來就算了 */
    }
  }

  async function freeLlm() {
    try {
      await LocalModel.llmFree();
      setLlmStat(await LocalModel.llmStatus());
      setLlmOut('地端大腦已從記憶體卸下，要用再問一句就會重新載入。');
    } catch (e) {
      setErr(e instanceof Error ? e.message : '卸不下來');
    }
  }

  function ramOk(id: string): boolean {
    const need = NEEDS[id]?.ramMb ?? 1024;
    if (!diag) return true;
    return diag.availMemMb >= need;
  }

  const fileRef = useRef<HTMLInputElement>(null);
  const [pendingAction, setPendingAction] = useState<'bg' | 'upscale' | null>(null);

  function pickImage(action: 'bg' | 'upscale') {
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
      if (action === 'bg') {
        const r = await LocalModel.removeBackground({ imageBase64: b64 });
        setPreview('data:image/png;base64,' + r.imageBase64);
        setResult('去背完成，背景已變成透明。長按上面那張圖可以存下來。');
      } else {
        const r = await LocalModel.upscale({ imageBase64: b64 });
        setPreview('data:image/png;base64,' + r.imageBase64);
        setResult('放大完成（' + r.width + '×' + r.height + '）。長按上面那張圖可以存下來。');
      }
    } catch (err2) {
      setErr(err2 instanceof Error ? err2.message : '執行失敗');
    } finally {
      setBusy('');
    }
  }

  const whisperDownloaded = models.find((m) => m.id === 'whisper')?.downloaded ?? false;

  return (
    <div className="page">
      <div className="card">
        <h3>{license.pro ? '已解鎖' : '地端模型要解鎖才能用'}</h3>
        {license.pro ? (
          <>
            <p className="muted">
              解鎖來源：{license.source === 'trial' ? '測試解鎖' : '藍新付款'}
              {license.paidAt ? '（' + new Date(license.paidAt).toLocaleDateString('zh-TW') + '）' : ''}
            </p>
            <button className="ghost small" onClick={() => void disablePro().then(setLicense)}>
              取消解鎖
            </button>
          </>
        ) : (
          <>
            <p className="muted">
              一次買斷 99 元，解鎖後所有地端模型都能下載、在手機上跑，不上網也能用、不扣任何點數。
            </p>
            <div className="row" style={{ marginTop: 8 }}>
              <button className="primary" disabled>
                買斷 99 元（藍新付款，下一版開放）
              </button>
              <button className="ghost small" onClick={() => void enableTrial().then(setLicense)}>
                測試解鎖
              </button>
            </div>
          </>
        )}
      </div>

      <div className="card">
        <h3>模型佔用空間</h3>
        <p className="muted">
          {storage
            ? '已用 ' + formatSize(storage.usedBytes) + (storage.freeBytes >= 0 ? ' · 手機還剩 ' + formatSize(storage.freeBytes) : '')
            : isNative() ? '讀取中…' : '網頁預覽看不到手機空間。'}
        </p>
        <div className="row wrap" style={{ marginTop: 8 }}>
          <button className="ghost small" disabled={!isNative()} onClick={() => void refreshStorage()}>
            重新整理
          </button>
          <button className="danger small" disabled={busy === 'clear' || !isNative()} onClick={() => setClearAsk(true)}>
            {busy === 'clear' ? '清除中…' : '清除全部模型'}
          </button>
        </div>
        {clearAsk ? (
          <div className="card confirm" style={{ marginTop: 8 }}>
            <div>全部地端模型都會刪掉（含 Whisper、翻譯語言包、離線大腦），之後要重新下載。確定嗎？</div>
            <div className="row" style={{ marginTop: 8 }}>
              <button className="danger" onClick={() => void clearAll()}>
                確定清除
              </button>
              <button className="ghost" onClick={() => setClearAsk(false)}>
                取消
              </button>
            </div>
          </div>
        ) : null}
      </div>

      <div className="card">
        <h3>離線大腦（Gemma 4 E2B）</h3>
        <p className="muted">
          沒網路、或你在對話裡打「/離線」，對談就交給這顆在手機上跑：全程不連網、不扣點數。
          第一次要先下載 2.4 GB，中斷了再按一次會從斷點接續。
        </p>
        <div className="muted" style={{ marginTop: 4 }}>
          模型：{llmStat.ready ? '已下載 ' + formatSize(llmStat.bytes) : '還沒下載'} · 記憶體：
          {llmStat.loaded ? '已載入（回話最快）' : '未載入（第一次問要等載入）'}
        </div>
        <div className="row wrap" style={{ marginTop: 10 }}>
          {!llmStat.ready ? (
            <button
              className="primary"
              disabled={!license.pro || busy === 'gemma4e2b'}
              onClick={() => void downloadLlm()}
            >
              {!license.pro ? '🔒 未解鎖' : busy === 'gemma4e2b' ? '下載中…' : '下載 2.4 GB'}
            </button>
          ) : (
            <>
              <button className="primary" disabled={llmBusy} onClick={() => void askLlm()}>
                {llmBusy ? '思考中…' : '問一句'}
              </button>
              <button className="ghost small" disabled={!llmStat.loaded || llmBusy} onClick={() => void freeLlm()}>
                釋放記憶體
              </button>
            </>
          )}
        </div>
        {progress['gemma4e2b'] ? (
          <div style={{ marginTop: 8 }}>
            <div className="muted">
              下載中 {progress['gemma4e2b'].percent >= 0 ? progress['gemma4e2b'].percent + '%' : formatSize(progress['gemma4e2b'].doneBytes)}
            </div>
            <div style={{ height: 6, background: 'var(--border)', borderRadius: 3, marginTop: 4 }}>
              <div
                style={{
                  height: 6,
                  width: Math.max(2, progress['gemma4e2b'].percent) + '%',
                  background: 'var(--primary)',
                  borderRadius: 3,
                }}
              />
            </div>
          </div>
        ) : null}
        {llmStage ? <div className="muted" style={{ marginTop: 6 }}>{llmStage}</div> : null}
        <textarea
          value={llmAsk}
          onChange={(e) => setLlmAsk(e.target.value)}
          rows={2}
          placeholder="問它一句話，例如：幫我用三句話說明什麼是通膨"
          style={{ marginTop: 10 }}
        />
        {llmOut ? <div style={{ marginTop: 8, whiteSpace: 'pre-wrap' }}>{llmOut}</div> : null}
        {!isNative() ? <div className="muted" style={{ marginTop: 6 }}>網頁預覽跑不了，裝到手機才能用。</div> : null}
      </div>

      <div className="card">
        <h3>即時聽翻譯（完全離線）</h3>
        <p className="muted">
          手機放在旁邊，聽到外語就邊跑原文、邊跑中文字幕。聽打用 Whisper 在地端跑，翻譯用 Google
          離線翻譯；第一次要連網下載模型與語言包，之後不連網也能用、不扣點數。
        </p>
        <div className="row wrap" style={{ marginTop: 8 }}>
          <label>來源</label>
          <select value={fromLang} disabled={liveOn} onChange={(e) => setFromLang(e.target.value)}>
            <option value="auto">自動（以英文處理）</option>
            <option value="en">英文</option>
            <option value="ja">日文</option>
            <option value="ko">韓文</option>
            <option value="zh">中文</option>
          </select>
          <label style={{ marginLeft: 8 }}>翻成</label>
          <select value={toLang} disabled={liveOn} onChange={(e) => setToLang(e.target.value)}>
            <option value="zh">中文</option>
            <option value="en">英文</option>
            <option value="ja">日文</option>
            <option value="ko">韓文</option>
          </select>
        </div>
        <div className="row wrap" style={{ marginTop: 10 }}>
          {!liveOn ? (
            <button
              className="primary"
              disabled={liveBusy || !whisperDownloaded}
              onClick={() => void startLive()}
            >
              {liveBusy ? '正在開麥克風…' : whisperDownloaded ? '開始聽' : '先下載 Whisper 模型'}
            </button>
          ) : (
            <button className="danger" onClick={() => void stopLive()}>
              停止
            </button>
          )}
          <button className="ghost small" disabled={!lines.length} onClick={() => setLines([])}>
            清除
          </button>
          {lines.length ? (
            <button
              className="ghost small"
              onClick={() => void copyText(lines.map((l) => l.text + (l.translation ? '\n' + l.translation : '')).join('\n'))}
            >
              複製全部
            </button>
          ) : null}
        </div>
        {liveMsg ? <div className="muted" style={{ marginTop: 6 }}>{liveMsg}</div> : null}
        <div className="muted" style={{ marginTop: 4 }}>
          Whisper 模型：{whisperDownloaded ? '已下載' : '還沒下載'} · 麥克風：{live.micReady ? '已授權' : '還沒授權'}
        </div>
        {!isNative() ? (
          <div className="muted" style={{ marginTop: 6 }}>網頁預覽沒有麥克風，裝到手機才能用。</div>
        ) : null}
        {lines.length ? (
          <div className="live-now">
            <div className="live-now-dst">{lines[lines.length - 1].translation || lines[lines.length - 1].text}</div>
            {lines[lines.length - 1].translation ? (
              <div className="muted">{lines[lines.length - 1].text}</div>
            ) : null}
          </div>
        ) : null}
        <div className="live-lines">
          {lines.map((l, i) => (
            <div className="live-line" key={l.at + '-' + i}>
              <div className="live-src">{l.text}</div>
              {l.translation ? <div className="live-dst">{l.translation}</div> : null}
            </div>
          ))}
        </div>
      </div>

      <div className="card">
        <h3>錯誤紀錄</h3>
        <p className="muted">
          「開始聽」這類地端功能如果閃退或出錯，原因會記在這裡。重現一次後回來按「重新整理」，就能看到是哪一步掛掉。
        </p>
        <div className="row wrap" style={{ marginTop: 8 }}>
          <button className="ghost small" disabled={!isNative()} onClick={() => void refreshErrLog()}>
            重新整理
          </button>
          <button className="ghost small" disabled={!errLog} onClick={() => void clearErrLog()}>
            清空
          </button>
          {errLog ? (
            <button className="ghost small" onClick={() => void copyText(errLog)}>
              複製
            </button>
          ) : null}
        </div>
        {errLog ? (
          <pre className="mono" style={{ marginTop: 8, maxHeight: 220, overflow: 'auto', whiteSpace: 'pre-wrap', fontSize: 11 }}>
            {errLog}
          </pre>
        ) : (
          <div className="muted" style={{ marginTop: 6 }}>目前沒有錯誤紀錄。</div>
        )}
      </div>

      <div className="card">
        <h3>這台手機跑不跑得動</h3>
        {diag ? (
          <div className="mono" style={{ display: 'grid', gap: 4 }}>
            <div>裝置：{diag.deviceModel || '未知'}</div>
            <div>
              記憶體：總 {Math.round(diag.totalMemMb / 1024)} GB · 可用 {Math.round(diag.availMemMb / 1024)} GB · {diag.cores} 核心
            </div>
            <div>
              原生推論：
              <span className={diag.litertAvailable ? 'badge ok' : 'badge bad'}>
                {diag.litertAvailable ? '可用' : '不可用'}
              </span>
            </div>
            <div className="muted">{diag.message}</div>
          </div>
        ) : (
          <p className="muted">{isNative() ? '檢查中…' : '網頁預覽看不到這台手機的規格，裝到手機才會顯示。'}</p>
        )}
      </div>

      {busy === 'bg' ? (
        <div className="card">
          <h3>處理中</h3>
          <p className="muted">正在把背景拿掉…</p>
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

      <input ref={fileRef} type="file" accept="image/*" style={{ display: 'none' }} onChange={(e) => void onFile(e)} />

      {models.map((m) => {
        const p = progress[m.id];
        const ready = READY_IDS.includes(m.id);
        const need = NEEDS[m.id];
        const fits = ramOk(m.id);
        const defs = SETTINGS_DEF[m.id] ?? [];
        const open = openSettings === m.id;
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
              {!ready ? <span className="badge">施工中</span> : null}
              <span className={fits ? 'badge ok' : 'badge bad'}>{fits ? '跑得動' : '記憶體不足'}</span>
            </div>

            {need ? <div className="muted" style={{ marginTop: 4 }}>{need.note}</div> : null}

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
                  disabled={busy === m.id || !m.hasSource || !license.pro || !fits}
                  onClick={() => void download(m.id)}
                >
                  {!license.pro
                    ? '🔒 未解鎖'
                    : !fits
                      ? '記憶體不足'
                      : !m.hasSource
                        ? '施工中（模型檔還沒上架）'
                        : busy === m.id
                          ? '下載中…'
                          : '下載'}
                </button>
              ) : (
                <>
                  {m.id === 'modnet' ? (
                    <button className="primary" disabled={busy === 'bg'} onClick={() => pickImage('bg')}>
                      {busy === 'bg' ? '處理中…' : '選一張圖去背'}
                    </button>
                  ) : null}
                  {m.id === 'esrgan' ? (
                    <button className="primary" disabled={busy === 'upscale'} onClick={() => pickImage('upscale')}>
                      {busy === 'upscale' ? '放大中…' : '選一張圖放大'}
                    </button>
                  ) : null}
                  <button className="ghost small" disabled={busy === m.id} onClick={() => void remove(m.id)}>
                    刪除
                  </button>
                </>
              )}
              {defs.length > 0 ? (
                <button className="ghost small" onClick={() => setOpenSettings(open ? '' : m.id)}>
                  {open ? '收起設定' : '⚙ 細項設定'}
                </button>
              ) : null}
            </div>

            {open ? (
              <div className="model-settings">
                {defs.map((f) => (
                  <div key={f.key}>
                    <label>{f.label}</label>
                    {f.type === 'select' ? (
                      <select
                        value={modelSettings[m.id]?.[f.key] ?? f.def}
                        onChange={(e) => void saveModelSetting(m.id, f.key, e.target.value)}
                      >
                        {(f.options ?? []).map((o) => (
                          <option key={o} value={o}>
                            {o}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <input
                        value={modelSettings[m.id]?.[f.key] ?? f.def}
                        onChange={(e) => void saveModelSetting(m.id, f.key, e.target.value)}
                        placeholder={f.hint}
                      />
                    )}
                    {f.hint && f.type === 'select' ? <div className="muted">{f.hint}</div> : null}
                  </div>
                ))}
              </div>
            ) : null}

            {m.id === 'bonsai' && m.downloaded ? (
              <div style={{ marginTop: 10 }}>
                <textarea
                  value={genPrompt}
                  onChange={(e) => setGenPrompt(e.target.value)}
                  rows={2}
                  placeholder="描述你要的畫面，例如：一隻戴著草帽的柴犬坐在夏日海邊，插畫風"
                />
                <div className="row wrap" style={{ marginTop: 8 }}>
                  {!genBusy ? (
                    <button className="primary" disabled={!isNative()} onClick={() => void genImage()}>
                      生一張圖
                    </button>
                  ) : (
                    <button className="danger" onClick={() => void cancelGen()}>
                      停止
                    </button>
                  )}
                </div>
                {genStage ? <div className="muted" style={{ marginTop: 6 }}>{genStage}</div> : null}
              </div>
            ) : null}

            {!ready ? (
              <p className="muted" style={{ marginTop: 8 }}>
                這顆還沒接上，接好會直接變成可用。
              </p>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

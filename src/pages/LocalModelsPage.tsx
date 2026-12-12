import { useCallback, useEffect, useRef, useState } from 'react';
import {
  LocalModel,
  isNative,
  nativeDiagnose,
  type DiagnoseResult,
  type DownloadProgress,
  type ModelInfo,
} from '../lib/native';
import { disablePro, enableTrial, loadLicense, type License } from '../lib/pro';
import { copyText } from '../lib/save';
import { t, useLocale } from '../lib/i18n';
import { loadModelPrefs, saveModelPrefs, type ModelPrefs } from '../lib/modelPrefs';
import { loadSettings, saveSettings, type AppSettings } from '../lib/store';
import VoiceClonePanel from '../components/VoiceClonePanel';

/** 畫面上顯示的短名字（規格名稱不翻譯） */
const SHORT_NAME: Record<string, string> = {
  modnet: 'Selfie Multiclass',
  gemma4e2b: 'Gemma 4 E2B',
  sensevoice: 'SenseVoice',
  zipvoice: 'ZipVoice',
  embed: 'EmbeddingGemma',
  ultrasharp: '4x-UltraSharp',
  bonsai: 'Bonsai 4B',
  ppocr: 'PP-OCRv5',
  'z-image': 'Z-Image Turbo',
  'ltx-video': 'LTX-Video',
  fasth3: 'FastH3（MiniMax H3）',
};

const KIND_KEY: Record<string, string> = {
  去背: 'kind_bg',
  離線聊天: 'kind_chat',
  '即時聽打（地端）': 'kind_dictate',
  '模仿聲音（地端）': 'kind_clone',
  放大: 'kind_upscale',
  生圖: 'kind_image',
  圖片生影片: 'kind_video',
  生影片: 'kind_makevideo',
  掃描文字: 'kind_ocr',
  語意搜尋: 'kind_chat',
};

/** 網頁預覽時沒有原生層，用這份固定清單讓畫面還是看得懂。 */
const FALLBACK: ModelInfo[] = [
  { id: 'modnet', name: 'Selfie Multiclass', kind: '去背', bytes: 0, hasSource: true, downloaded: false, downloadedBytes: 0 },
  { id: 'gemma4e2b', name: 'Gemma 4 E2B', kind: '離線聊天', bytes: 2588147712, hasSource: true, downloaded: false, downloadedBytes: 0 },
  { id: 'embed', name: 'EmbeddingGemma 2', kind: '語意搜尋', bytes: 164626432, hasSource: true, downloaded: false, downloadedBytes: 0 },
  { id: 'sensevoice', name: 'SenseVoice（中英日韓粵）', kind: '即時聽打（地端）', bytes: 239549735, hasSource: true, downloaded: false, downloadedBytes: 0 },
  { id: 'zipvoice', name: 'ZipVoice 聲音克隆（中英）', kind: '模仿聲音（地端）', bytes: 204152464, hasSource: true, downloaded: false, downloadedBytes: 0 },
  { id: 'ultrasharp', name: '4x-UltraSharp', kind: '放大', bytes: 67002795, hasSource: true, downloaded: false, downloadedBytes: 0 },
  { id: 'bonsai', name: 'Bonsai 4B', kind: '生圖', bytes: 4264287292, hasSource: true, downloaded: false, downloadedBytes: 0 },
  { id: 'ppocr', name: 'PP-OCRv5', kind: '掃描文字', bytes: 21469411, hasSource: true, downloaded: false, downloadedBytes: 0 },
  { id: 'fasth3', name: '地端影片 · FastH3（MiniMax H3 四步版）', kind: '生影片', bytes: 14274326751, hasSource: true, downloaded: false, downloadedBytes: 0 },
];

/** 這幾顆目前手機上有原生推論可用；其餘仍列在清單、推論還沒接上。 */
const READY_IDS = ['modnet', 'sensevoice', 'zipvoice', 'gemma4e2b', 'ultrasharp', 'ppocr', 'embed', 'fasth3', 'bonsai'];

/** 先收起來的模型：沒有模型檔與推論引擎，等整組做好再放回來 */
const HIDDEN_IDS = ['z-image', 'ltx-video'];

/** 每顆模型跑得動的記憶體門檻（MB）與一行說明 */
const NEEDS: Record<string, { ramMb: number; note: string }> = {
  modnet: { ramMb: 1024, note: 'note_modnet' },
  ultrasharp: { ramMb: 2048, note: 'note_esrgan' },
  embed: { ramMb: 2048, note: 'note_embed' },
  gemma4e2b: { ramMb: 5120, note: 'note_gemma' },
  sensevoice: { ramMb: 2048, note: 'note_sensevoice' },
  zipvoice: { ramMb: 4096, note: 'note_zipvoice' },
  bonsai: { ramMb: 4096, note: 'note_bonsai' },
  ppocr: { ramMb: 2048, note: 'note_ppocr' },
  fasth3: { ramMb: 12288, note: 'note_fasth3' },
};

/** 分組順序；畫面照這個排，模型卡的內容格式全部一致 */
const GROUPS: { key: string; title: string; ids: string[] }[] = [
  { key: 'video', title: 'grp_video', ids: ['fasth3'] },
  { key: 'image', title: 'grp_image', ids: ['bonsai', 'z-image'] },
  { key: 'voice', title: 'grp_voice', ids: ['sensevoice', 'zipvoice', 'tts'] },
  { key: 'text', title: 'grp_text', ids: ['gemma4e2b', 'embed'] },
  { key: 'tools', title: 'grp_tools', ids: ['modnet', 'ultrasharp', 'ppocr'] },
];

/** 語音設定卡的虛擬 id（系統朗讀不用下載模型） */
const TTS_ID = 'tts';

interface FieldDef {
  key: string;
  label: string;
  type: 'select' | 'text';
  options?: string[];
  def: string;
  hint?: string;
}

/** 每顆模型的細項設定（點開卡片才看到）；生成與聲音的共用設定在最上面的 global 卡 */
const SETTINGS_DEF: Record<string, FieldDef[]> = {
  ultrasharp: [
    {
      key: 'tile',
      label: '分塊大小',
      type: 'select',
      options: ['96', '128', '192'],
      def: '128',
      hint: '越大細節越多、越吃記憶體；很慢就調小',
    },
  ],
  gemma4e2b: [{ key: 'maxtok', label: '最長回覆', type: 'select', options: ['256', '512', '1024', '2048'], def: '1024' }],
  sensevoice: [
    {
      key: 'silence',
      label: '講完停多久算一句',
      type: 'select',
      options: ['400', '700', '1000', '1500'],
      def: '700',
      hint: '單位毫秒；句子常被切斷就調大',
    },
  ],
  zipvoice: [
    { key: 'steps', label: '生成品質', type: 'select', options: ['4', '8', '16'], def: '8', hint: '4 快、8 標準、16 高' },
  ],
  ppocr: [
    {
      key: 'engine',
      label: '辨識引擎',
      type: 'select',
      options: ['自動', 'PP-OCRv5', 'ML Kit'],
      def: '自動',
      hint: '自動＝有下載 PP-OCRv5 就用它，失敗才退回 ML Kit',
    },
    {
      key: 'maxSide',
      label: '辨識尺寸',
      type: 'select',
      options: ['640', '960', '1280'],
      def: '960',
      hint: '越大越準、越慢；小字看不清楚就調大',
    },
  ],
  embed: [{ key: 'topk', label: '找幾段紀錄', type: 'select', options: ['3', '5', '8', '10'], def: '5' }],
  bonsai: [{ key: 'steps', label: '生成步數', type: 'select', options: ['4', '6', '8'], def: '4', hint: '4 步就成形；多加步數會慢，細部不一定更好' }],
  fasth3: [
    { key: 'seconds', label: '影片長度', type: 'select', options: ['5', '10'], def: '5', hint: '這版先支援 5 秒；10 秒等引擎與記憶體條件接上' },
    { key: 'size', label: '解析度', type: 'select', options: ['256', '384'], def: '256', hint: '256 比較穩；384 更清楚、更慢' },
  ],
};

function formatSize(bytes: number): string {
  if (!bytes) return '';
  const mb = bytes / (1024 * 1024);
  return mb >= 1024 ? (mb / 1024).toFixed(1) + ' GB' : Math.round(mb) + ' MB';
}

/** 現在是不是 Wi-Fi／有線；判斷不出來就當作不是，避免偷吃行動網路。 */
function onWifi(): boolean {
  const c = (navigator as unknown as { connection?: { type?: string } }).connection;
  const ty = c?.type ?? '';
  return ty === 'wifi' || ty === 'ethernet';
}

function readTtsRate(): string {
  try {
    const saved = localStorage.getItem('tts.rate') || '3';
    return ['1', '2', '3', '4'].includes(saved) ? saved : '3';
  } catch {
    return '3';
  }
}

export default function LocalModelsPage() {
  const locale = useLocale();
  void locale;
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [diag, setDiag] = useState<DiagnoseResult | null>(null);
  const [progress, setProgress] = useState<Record<string, DownloadProgress>>({});
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');
  const [license, setLicense] = useState<License>({ pro: false, source: '', orderNo: '', paidAt: '' });
  const [openId, setOpenId] = useState<string>('');
  const [openSettings, setOpenSettings] = useState<string>('');
  const [modelSettings, setModelSettings] = useState<ModelPrefs>({});
  const [storage, setStorage] = useState<{ usedBytes: number; freeBytes: number } | null>(null);
  const [clearAsk, setClearAsk] = useState(false);
  const [errLog, setErrLog] = useState('');
  const [updates, setUpdates] = useState<Record<string, boolean>>({});
  const [autoMsg, setAutoMsg] = useState('');
  const [probe, setProbe] = useState<{ id: string; ok: boolean; message: string } | null>(null);
  const [probing, setProbing] = useState('');
  const [sel, setSel] = useState<string[]>([]);
  const [queue, setQueue] = useState<{ ids: string[]; i: number } | null>(null);
  const [confirmDel, setConfirmDel] = useState<string[] | null>(null);
  const [cloneOpen, setCloneOpen] = useState(false);
  const [voiceUrl, setVoiceUrl] = useState('');
  const [draw, setDraw] = useState<{ url: string; ms: number } | null>(null);
  const [drawing, setDrawing] = useState(false);
  const [checking, setChecking] = useState(false);
  const [ttsRate, setTtsRate] = useState(readTtsRate);
  const stopRef = useRef(false);
  const checkedRef = useRef(false);

  const refresh = useCallback(async () => {
    if (!isNative()) {
      setModels(FALLBACK.filter((m) => !HIDDEN_IDS.includes(m.id)));
      return;
    }
    try {
      const r = await LocalModel.listModels();
      setModels(r.models.filter((m) => !HIDDEN_IDS.includes(m.id)));
    } catch (e) {
      setErr(e instanceof Error ? e.message : t('list_fail'));
    }
  }, []);

  useEffect(() => {
    void refresh();
    void nativeDiagnose().then(setDiag);
    void loadLicense().then(setLicense);
    // 第一次進來：生圖來源沿用設定頁舊的那個值，之後就只認這一頁的設定
    void loadModelPrefs().then(async (p) => {
      setModelSettings(p);
      if (p.global?.imageSource) return;
      const s = await loadSettings();
      const v = s.imageSource === 'free' ? 'free' : 'key';
      const next: ModelPrefs = { ...p, global: { ...(p.global ?? {}), imageSource: v } };
      setModelSettings(next);
      await saveModelPrefs(next);
    });
    if (!isNative()) return;
    let handle: { remove: () => void } | null = null;
    void LocalModel.addListener('modelProgress', (p) => {
      setProgress((prev) => ({ ...prev, [p.id]: p }));
    }).then((h) => {
      handle = h;
    });
    void LocalModel.storageInfo().then(setStorage).catch(() => {});
    void LocalModel.liveErrorLog().then((r) => setErrLog(r.text)).catch(() => {});
    return () => {
      handle?.remove();
    };
  }, [refresh]);

  /** 進頁先偵測一次版本，只標記、不自動下載：要不要更新由使用者勾選後按 */
  useEffect(() => {
    if (!isNative() || !models.length || checkedRef.current) return;
    checkedRef.current = true;
    void checkUpdates(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [models.length]);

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
      setSel([]);
      setUpdates({});
      setErr('');
      setAutoMsg(t('cleared_size', { x: formatSize(r.freed) }));
    } catch (e) {
      setErr(e instanceof Error ? e.message : t('clear_fail'));
    } finally {
      setBusy('');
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

  async function saveModelSetting(id: string, key: string, value: string) {
    const next: ModelPrefs = { ...modelSettings, [id]: { ...(modelSettings[id] ?? {}), [key]: value } };
    setModelSettings(next);
    await saveModelPrefs(next);
  }

  function gs(key: string, def: string): string {
    return modelSettings.global?.[key] ?? def;
  }

  /** 生圖來源：存一份在模型設定（對談頁每次現讀），也同步回舊設定 */
  async function setImageSource(v: string) {
    await saveModelSetting('global', 'imageSource', v);
    try {
      const s = await loadSettings();
      if (s.imageSource !== v) {
        await saveSettings({ ...s, imageSource: v as AppSettings['imageSource'] });
      }
    } catch {
      /* 舊設定寫不進去不影響；對談頁讀的是模型設定 */
    }
  }

  function setTtsRateAndSave(v: string) {
    setTtsRate(v);
    try {
      localStorage.setItem('tts.rate', v);
    } catch {
      /* 存不進去只影響這次 */
    }
    void saveModelSetting(TTS_ID, 'rate', v);
  }

  async function openTtsSettings() {
    try {
      await LocalModel.openTtsSettings();
    } catch {
      setErr(t('tts_open_fail'));
    }
  }

  function hasUpdate(m: ModelInfo): boolean {
    return !!m.downloaded && (m.version ?? 1) > (m.installedVersion ?? 1);
  }

  async function downloadOne(id: string): Promise<boolean> {
    setBusy(id);
    setErr('');
    try {
      void LocalModel.requestNotificationPermission().catch(() => undefined);
      await LocalModel.downloadModel({ id });
      setUpdates((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
      return true;
    } catch (e) {
      if (!stopRef.current) setErr(e instanceof Error ? e.message : t('download_fail'));
      return false;
    } finally {
      setBusy('');
      setProgress((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
    }
  }

  /** 一次處理勾選的模型：順著一顆一顆下載，按停止就停在當下那顆 */
  async function batchRun(ids: string[]) {
    if (!ids.length) {
      setErr(t('sel_none'));
      return;
    }
    if (!license.pro) {
      setErr(t('batch_need_unlock'));
      return;
    }
    let need = 0;
    for (const id of ids) {
      const m = models.find((x) => x.id === id);
      if (m?.bytes) need += m.bytes;
    }
    if (storage && storage.freeBytes >= 0 && storage.freeBytes < need * 1.1) {
      setErr(t('space_need', { x: formatSize(Math.ceil(need * 1.1)), y: formatSize(storage.freeBytes) }));
      return;
    }
    if (!onWifi() && need > 200 * 1024 * 1024) {
      setAutoMsg(t('upd_avail_wifi', { n: ids.length }));
    }
    stopRef.current = false;
    setErr('');
    setAutoMsg('');
    setQueue({ ids, i: 0 });
    let ok = 0;
    for (let i = 0; i < ids.length; i++) {
      if (stopRef.current) break;
      setQueue({ ids, i });
      const done = await downloadOne(ids[i]);
      if (!done) break;
      ok += 1;
    }
    setQueue(null);
    if (stopRef.current) setAutoMsg(t('batch_stop'));
    else if (ok) setAutoMsg(t('batch_done', { n: ok }));
    await refresh();
    await refreshStorage();
    setSel([]);
  }

  async function stopDownload() {
    stopRef.current = true;
    try {
      await LocalModel.cancelDownload();
      setAutoMsg(t('dl_stopped'));
    } catch {
      /* 停不下來就算了 */
    }
  }

  async function runProbe(id: string) {
    setProbing(id);
    setProbe(null);
    try {
      const r = await LocalModel.fastH3Probe();
      setProbe({ id, ok: r.ok, message: r.message });
    } catch (e) {
      setProbe({ id, ok: false, message: e instanceof Error ? e.message : t('probe_fail') });
    } finally {
      setProbing('');
    }
  }

  async function runDraw() {
    setDrawing(true);
    setErr('');
    try {
      const r = await LocalModel.bonsaiGenerate({ prompt: 'a cozy coffee shop at dusk, warm light', steps: Number(modelSettings.bonsai?.steps ?? 4) });
      setDraw({ url: 'data:image/png;base64,' + r.imageBase64, ms: r.ms });
    } catch (e) {
      setErr(t('try_draw_fail', { m: e instanceof Error ? e.message : t('processing') }));
    } finally {
      setDrawing(false);
    }
  }

  async function remove(id: string) {
    setBusy(id);
    try {
      await LocalModel.deleteModel({ id });
      await refresh();
      setUpdates((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
      setSel((prev) => prev.filter((x) => x !== id));
      await refreshStorage();
    } catch (e) {
      setErr(e instanceof Error ? e.message : t('delete_fail'));
    } finally {
      setBusy('');
    }
  }

  async function removeMany(ids: string[]) {
    setConfirmDel(null);
    for (const id of ids) {
      await remove(id);
    }
    setSel([]);
  }

  async function checkUpdates(silent = false) {
    if (!isNative()) return;
    setChecking(true);
    if (!silent) setAutoMsg('');
    try {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        setAutoMsg(t('chk_offline'));
        return;
      }
      const r = await LocalModel.checkModelUpdates();
      if (!r.checked) {
        setAutoMsg(t('chk_offline'));
        return;
      }
      const map: Record<string, boolean> = {};
      for (const u of r.updates) map[u.id] = true;
      setUpdates(map);
      await refresh();
      if (!silent) setAutoMsg(r.updates.length ? t('chk_found', { n: r.updates.length }) : t('chk_none'));
    } catch {
      if (!silent) setAutoMsg(t('chk_offline'));
    } finally {
      setChecking(false);
    }
  }

  async function cleanTemp() {
    setBusy('temp');
    try {
      const r = await LocalModel.cleanTemp();
      setAutoMsg(r.freed > 0 ? t('clean_temp_done', { x: formatSize(r.freed) }) : t('clean_temp_none'));
      await refreshStorage();
    } catch (e) {
      setErr(e instanceof Error ? e.message : t('clear_fail'));
    } finally {
      setBusy('');
    }
  }

  async function verifyFiles() {
    setBusy('verify');
    try {
      const r = await LocalModel.verifyModels();
      if (r.ok) setAutoMsg(t('verify_ok'));
      else {
        const names = r.bad.map((b) => SHORT_NAME[b.id] ?? b.name).join('、');
        setErr(t('verify_bad', { n: r.bad.length, names }));
        const map: Record<string, boolean> = { ...updates };
        for (const b of r.bad) map[b.id] = true;
        setUpdates(map);
      }
    } catch (e) {
      setErr(e instanceof Error ? e.message : t('verify_btn'));
    } finally {
      setBusy('');
    }
  }

  /** 記憶體夠不夠。大模型看總記憶體（16 GB 手機可用常只有 5～7 GB），小模型看當下可用。 */
  function memHave(id: string): number | null {
    const need = NEEDS[id]?.ramMb ?? 1024;
    if (!diag) return null;
    return need >= 8192 ? diag.totalMemMb : diag.availMemMb;
  }

  function ramOk(id: string): boolean {
    const need = NEEDS[id]?.ramMb ?? 1024;
    const have = memHave(id);
    if (have === null) return true;
    return have >= need;
  }

  /** 這台跑起來的判斷，統一放在卡片標題旁 */
  function runBadge(id: string): { key: string; cls: string } {
    const need = NEEDS[id]?.ramMb ?? 1024;
    const have = memHave(id);
    if (have === null) return { key: 'run_ok', cls: 'badge' };
    if (have < need) return { key: 'run_no', cls: 'badge bad' };
    if (have < need * 1.5) return { key: 'run_slow', cls: 'badge' };
    return { key: 'run_ok', cls: 'badge ok' };
  }

  function toggleSel(id: string) {
    setSel((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  }

  function selectAll() {
    const ids = models
      .filter((m) => m.hasSource && (!m.downloaded || hasUpdate(m)))
      .map((m) => m.id);
    setSel(ids);
  }

  const installedN = models.filter((m) => m.downloaded).length;
  const updN = models.filter((m) => hasUpdate(m)).length;
  const dlSel = sel.filter((id) => {
    const m = models.find((x) => x.id === id);
    return !!m && m.hasSource && (!m.downloaded || hasUpdate(m));
  });
  const updSel = sel.filter((id) => {
    const m = models.find((x) => x.id === id);
    return !!m && hasUpdate(m);
  });
  const delSel = sel.filter((id) => !!models.find((x) => x.id === id)?.downloaded);
  const bonsai = models.find((m) => m.id === 'bonsai');
  const labelOf = (id: string) => SHORT_NAME[id] ?? models.find((m) => m.id === id)?.name ?? id;

  /** 一顆模型卡：所有模型都用同一個格式（名稱、狀態、規格、用途、按鈕） */
  function renderCard(m: ModelInfo) {
    const p = progress[m.id];
    const need = NEEDS[m.id];
    const badge = runBadge(m.id);
    const defs = SETTINGS_DEF[m.id] ?? [];
    const open = openId === m.id;
    const shop = openSettings === m.id;
    const up = hasUpdate(m);
    const ready = READY_IDS.includes(m.id);
    const checked = sel.includes(m.id);

    const statusKey = p
      ? 'st_downloading'
      : m.downloaded
        ? 'st_installed'
        : m.hasSource
          ? 'st_not_downloaded'
          : 'not_uploaded';

    const specs = [
      need ? t('spec_mem', { m: Math.round(need.ramMb / 1024) }) : '',
      m.bytes ? t('spec_space', { s: formatSize(m.bytes) }) : '',
      m.downloaded ? t('ver_installed', { v: m.installedVersion ?? 1 }) : '',
      up ? t('ver_new', { v: m.version ?? 1 }) : m.downloaded ? t('ver_uptodate') : '',
    ]
      .filter(Boolean)
      .join(' · ');

    return (
      <div className="card model-card" key={m.id}>
        <div className="model-head-row">
          {m.hasSource && m.id !== TTS_ID ? (
            <input
              type="checkbox"
              className="sel-box"
              checked={checked}
              onChange={() => toggleSel(m.id)}
              aria-label={labelOf(m.id)}
            />
          ) : (
            <span className="sel-box" />
          )}
          <button className="model-head grow" onClick={() => setOpenId(open ? '' : m.id)}>
            <div className="model-line1">
              <span className="model-name">{SHORT_NAME[m.id] ?? m.name}</span>
              <span className={p ? 'badge ok' : m.downloaded ? (up ? 'badge' : 'badge ok') : 'badge'}>{t(statusKey)}</span>
              {need ? <span className={badge.cls}>{t(badge.key)}</span> : null}
            </div>
            <div className="model-line2">
              {t('spec_purpose')}：{need ? t(need.note) : KIND_KEY[m.kind] ? t(KIND_KEY[m.kind]) : m.kind}
            </div>
            <div className="model-line2 specs">{specs}</div>
          </button>
        </div>

        {open ? (
          <div style={{ marginTop: 8 }}>
            {!ready ? <div className="muted">{t('not_uploaded')}</div> : null}

            {p ? (
              <div style={{ marginTop: 8 }}>
                <div className="muted">
                  {(p.message
                    ? p.message
                    : t('dl_progress', {
                        p: (p.percent >= 0 ? p.percent + '%' : formatSize(p.doneBytes)) + (p.file ? '（' + p.file + '）' : ''),
                      })) + (p.speed ? ' · ' + p.speed + ' KB/s' : '')}
                </div>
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
                  disabled={busy === m.id || !m.hasSource || !license.pro || !ramOk(m.id)}
                  onClick={() => void batchRun([m.id])}
                >
                  {!license.pro
                    ? t('locked')
                    : !ramOk(m.id)
                      ? t('mem_low')
                      : !m.hasSource
                        ? t('not_uploaded')
                        : busy === m.id
                          ? t('downloading')
                          : t('download')}
                </button>
              ) : (
                <>
                  {up ? (
                    <button className="primary" disabled={busy === m.id} onClick={() => void batchRun([m.id])}>
                      {busy === m.id ? t('updating') : t('update_to', { v: m.version ?? 1 })}
                    </button>
                  ) : null}
                  <button className="ghost small" disabled={busy === m.id} onClick={() => void remove(m.id)}>
                    {t('delete')}
                  </button>
                </>
              )}
              {m.id === 'fasth3' && m.downloaded ? (
                <button className="ghost small" disabled={probing === m.id} onClick={() => void runProbe(m.id)}>
                  {probing === m.id ? t('probe_running') : t('probe_run')}
                </button>
              ) : null}
              {m.id === 'bonsai' && m.downloaded ? (
                <button className="ghost small" disabled={drawing} onClick={() => void runDraw()}>
                  {drawing ? t('try_drawing') : t('try_draw')}
                </button>
              ) : null}
              {m.id === 'zipvoice' && m.downloaded ? (
                <button className="ghost small" onClick={() => setCloneOpen(!cloneOpen)}>
                  {t('clone_tool')}
                </button>
              ) : null}
              {busy === m.id ? (
                <button className="danger small" onClick={() => void stopDownload()}>
                  {t('stop_download')}
                </button>
              ) : null}
              {defs.length > 0 ? (
                <button className="ghost small" onClick={() => setOpenSettings(shop ? '' : m.id)}>
                  {t('model_settings')}
                </button>
              ) : null}
            </div>

            {probe && probe.id === m.id ? (
              <div className={probe.ok ? 'muted' : 'err'} style={{ marginTop: 6 }}>
                {probe.message}
              </div>
            ) : null}

            {m.id === 'bonsai' && draw ? (
              <div style={{ marginTop: 8 }}>
                <img src={draw.url} alt="bonsai" style={{ width: '100%', borderRadius: 8 }} />
                <div className="muted">{Math.round(draw.ms / 1000)}s</div>
              </div>
            ) : null}

            {shop ? (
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
          </div>
        ) : null}
      </div>
    );
  }

  /** 系統朗讀：不是模型，但語速與存檔格式也在這一頁管 */
  function renderTtsCard() {
    return (
      <div className="card model-card" key={TTS_ID}>
        <div className="model-head-row">
          <span className="sel-box" />
          <div className="model-head grow">
            <div className="model-line1">
              <span className="model-name">{t('tts_card')}</span>
              <span className="badge ok">{t('available')}</span>
            </div>
            <div className="model-line2">
              {t('spec_purpose')}：{t('tts_card_note')}
            </div>
            <div className="model-line2 specs">
              {t('speak_rate')} {ttsRate} · {t('tts_format_val')}
            </div>
          </div>
        </div>
        <div className="row wrap" style={{ marginTop: 10 }}>
          <select value={ttsRate} onChange={(e) => setTtsRateAndSave(e.target.value)} title={t('speak_rate')}>
            <option value="1">🔊 1.0</option>
            <option value="2">🔊 2.0</option>
            <option value="3">🔊 3.0</option>
            <option value="4">🔊 4.0</option>
          </select>
          <button className="ghost small" onClick={() => void openTtsSettings()}>
            {t('tts_open')}
          </button>
        </div>
        <div className="muted" style={{ marginTop: 6 }}>
          {t('speak_rate_note')}
        </div>
      </div>
    );
  }

  return (
    <div className="page">
      <div className="card">
        <h3>{license.pro ? t('unlocked') : t('unlock_required')}</h3>
        {license.pro ? (
          <>
            <p className="muted">
              {t('unlock_source', { s: license.source === 'trial' ? t('unlock_trial') : t('unlock_paid') })}
              {license.paidAt ? ' · ' + new Date(license.paidAt).toLocaleDateString() : ''}
            </p>
            <button className="ghost small" onClick={() => void disablePro().then(setLicense)}>
              {t('unlock_cancel')}
            </button>
          </>
        ) : (
          <>
            <p className="muted">{t('unlock_body')}</p>
            <div className="row" style={{ marginTop: 8 }}>
              <button className="primary" disabled>
                {t('buy_block')}
              </button>
              <button className="ghost small" onClick={() => void enableTrial().then(setLicense)}>
                {t('unlock_trial')}
              </button>
            </div>
          </>
        )}
      </div>

      {/* 這一台：裝置規格、儲存、已安裝與可更新數量，以及全域的檢查動作 */}
      <div className="card">
        <h3>
          {diag?.deviceModel || (isNative() ? t('device_check') : t('device_web'))}
          {installedN ? <span className="badge ok"> {t('installed_n', { n: installedN })}</span> : null}
          {updN ? <span className="badge"> {t('upd_n', { n: updN })}</span> : null}
        </h3>
        {diag ? (
          <>
            <div className="mono" style={{ display: 'grid', gap: 4 }}>
              <div>
                {t('mem_line', {
                  t: Math.round(diag.totalMemMb / 1024),
                  a: Math.round(diag.availMemMb / 1024),
                  c: diag.cores,
                })}
              </div>
              <div>
                {t('native_line')}
                <span className={diag.litertAvailable ? 'badge ok' : 'badge bad'}>
                  {diag.litertAvailable ? t('available') : t('unavailable')}
                </span>
              </div>
            </div>
            {storage ? (
              <div style={{ marginTop: 8 }}>
                <div className="muted">
                  {t('storage_used', { u: formatSize(storage.usedBytes) })}
                  {storage.freeBytes >= 0 ? t('storage_free', { f: formatSize(storage.freeBytes) }) : ''}
                </div>
                <div style={{ height: 6, background: 'var(--border)', borderRadius: 3, marginTop: 4 }}>
                  <div
                    style={{
                      height: 6,
                      width:
                        storage.freeBytes >= 0 && storage.usedBytes + storage.freeBytes > 0
                          ? Math.min(100, Math.round((storage.usedBytes / (storage.usedBytes + storage.freeBytes)) * 100)) + '%'
                          : '0%',
                      background: 'var(--primary)',
                      borderRadius: 3,
                    }}
                  />
                </div>
              </div>
            ) : (
              <div className="muted" style={{ marginTop: 6 }}>
                {isNative() ? t('storage_reading') : t('storage_web')}
              </div>
            )}
          </>
        ) : (
          <p className="muted">{isNative() ? t('checking') : t('device_web')}</p>
        )}
        <div className="row wrap" style={{ marginTop: 10 }}>
          <button className="ghost small" disabled={checking || !isNative()} onClick={() => void checkUpdates()}>
            {checking ? t('checking') : t('act_check')}
          </button>
          <button className="ghost small" disabled={busy === 'temp' || !isNative()} onClick={() => void cleanTemp()}>
            {busy === 'temp' ? t('clearing') : t('clean_temp')}
          </button>
          <button className="ghost small" disabled={busy === 'verify' || !isNative()} onClick={() => void verifyFiles()}>
            {busy === 'verify' ? t('checking') : t('verify_btn')}
          </button>
          <button className="ghost small" disabled={!isNative()} onClick={() => void refreshStorage()}>
            {t('refresh')}
          </button>
          <button className="danger small" disabled={busy === 'clear' || !isNative()} onClick={() => setClearAsk(true)}>
            {busy === 'clear' ? t('clearing') : t('clear_models')}
          </button>
        </div>
        {clearAsk ? (
          <div className="card confirm" style={{ marginTop: 8 }}>
            <div>{t('clear_models_confirm')}</div>
            <div className="row" style={{ marginTop: 8 }}>
              <button className="danger" onClick={() => void clearAll()}>
                {t('clear_confirm_yes')}
              </button>
              <button className="ghost" onClick={() => setClearAsk(false)}>
                {t('cancel')}
              </button>
            </div>
          </div>
        ) : null}
      </div>

      {/* 生成與聲音設定：以前散在對談頁與設定頁的，全部集中在這一張 */}
      <div className="card">
        <h3>{t('grp_global')}</h3>
        <div className="model-settings">
          <div>
            <label>{t('set_image_from')}</label>
            <select
              value={gs('imageSource', 'free')}
              onChange={(e) => void setImageSource(e.target.value)}
            >
              <option value="local">{t('set_image_local')}</option>
              <option value="free">{t('set_image_free')}</option>
              <option value="key">{t('set_image_key')}</option>
            </select>
            {gs('imageSource', 'free') === 'local' && !bonsai?.downloaded ? (
              <div className="muted">{t('kit_local_image_missing')}</div>
            ) : null}
          </div>
          <div>
            <label>{t('set_image_ratio')}</label>
            <select
              value={gs('imageRatio', '1:1')}
              onChange={(e) => void saveModelSetting('global', 'imageRatio', e.target.value)}
            >
              <option value="1:1">1:1</option>
              <option value="3:4">3:4</option>
              <option value="4:3">4:3</option>
              <option value="9:16">9:16</option>
              <option value="16:9">16:9</option>
            </select>
          </div>
          <div>
            <label>{t('set_video_sec')}</label>
            <select
              value={gs('videoSeconds', '5')}
              onChange={(e) => void saveModelSetting('global', 'videoSeconds', e.target.value)}
            >
              <option value="5">5s</option>
              <option value="10">10s</option>
            </select>
          </div>
          <div>
            <label>{t('set_video_ratio')}</label>
            <select
              value={gs('videoRatio', '16:9')}
              onChange={(e) => void saveModelSetting('global', 'videoRatio', e.target.value)}
            >
              <option value="16:9">16:9</option>
              <option value="9:16">9:16</option>
              <option value="1:1">1:1</option>
            </select>
          </div>
          <div>
            <label>{t('speak_rate')}</label>
            <select value={ttsRate} onChange={(e) => setTtsRateAndSave(e.target.value)}>
              <option value="1">1.0</option>
              <option value="2">2.0</option>
              <option value="3">3.0</option>
              <option value="4">4.0</option>
            </select>
            <div className="muted">{t('speak_rate_note')}</div>
          </div>
          <div>
            <label>{t('tts_format')}</label>
            <div className="muted">{t('tts_format_val')}</div>
          </div>
          <div className="muted">{t('set_video_note')}</div>
        </div>
      </div>

      {/* 批次操作列：勾選後一次下載或更新 */}
      <div className="card">
        <div className="row wrap">
          <button className="ghost small" onClick={selectAll} disabled={!models.length}>
            {t('act_sel_all')}
          </button>
          <button className="ghost small" onClick={() => setSel([])} disabled={!sel.length}>
            {t('act_sel_none')}
          </button>
          <button className="primary small" disabled={!sel.length || !!queue} onClick={() => void batchRun(dlSel)}>
            {t('act_dl_sel', { n: dlSel.length })}
          </button>
          <button className="primary small" disabled={!updSel.length || !!queue} onClick={() => void batchRun(updSel)}>
            {t('act_upd_sel', { n: updSel.length })}
          </button>
          <button className="danger small" disabled={!delSel.length || !!queue} onClick={() => setConfirmDel(delSel)}>
            {t('act_del_sel', { n: delSel.length })}
          </button>
        </div>
        {queue ? (
          <div className="muted" style={{ marginTop: 8 }}>
            {t('queue_pos', { i: queue.i + 1, n: queue.ids.length })} · {labelOf(queue.ids[queue.i])}
          </div>
        ) : null}
        {confirmDel ? (
          <div className="card confirm" style={{ marginTop: 8 }}>
            <div>{t('del_sel_confirm', { n: confirmDel.length })}</div>
            <div className="row" style={{ marginTop: 8 }}>
              <button className="danger" onClick={() => void removeMany(confirmDel)}>
                {t('delete')}
              </button>
              <button className="ghost" onClick={() => setConfirmDel(null)}>
                {t('cancel')}
              </button>
            </div>
          </div>
        ) : null}
      </div>

      {err ? <div className="err">{err}</div> : null}
      {autoMsg ? <div className="muted">{autoMsg}</div> : null}

      {cloneOpen ? (
        <VoiceClonePanel
          onClose={() => setCloneOpen(false)}
          onError={(m) => setErr(m)}
          onDone={(url) => {
            setVoiceUrl(url);
            setCloneOpen(false);
          }}
        />
      ) : null}
      {voiceUrl ? (
        <div className="card">
          <div className="muted">{t('kind_clone')}</div>
          <audio controls src={voiceUrl} style={{ width: '100%', marginTop: 6 }} />
        </div>
      ) : null}

      {GROUPS.map((g) => {
        const rows = g.ids
          .map((id) => models.find((m) => m.id === id))
          .filter((m): m is ModelInfo => !!m);
        if (!rows.length && g.key !== 'voice') return null;
        return (
          <div key={g.key} className="model-group">
            <div className="group-title">{t(g.title)}</div>
            {rows.map((m) => renderCard(m))}
            {g.key === 'voice' ? renderTtsCard() : null}
          </div>
        );
      })}

      <div className="card">
        <h3>{t('how_to')}</h3>
        <p className="muted">{t('how_to_body')}</p>
      </div>

      <div className="card">
        <h3>{t('errlog')}</h3>
        <p className="muted">{t('errlog_body')}</p>
        <div className="row wrap" style={{ marginTop: 8 }}>
          <button className="ghost small" disabled={!isNative()} onClick={() => void refreshErrLog()}>
            {t('refresh')}
          </button>
          <button className="ghost small" disabled={!errLog} onClick={() => void clearErrLog()}>
            {t('clear')}
          </button>
          {errLog ? (
            <button className="ghost small" onClick={() => void copyText(errLog)}>
              {t('copy')}
            </button>
          ) : null}
        </div>
        {errLog ? (
          <pre className="mono" style={{ marginTop: 8, maxHeight: 220, overflow: 'auto', whiteSpace: 'pre-wrap', fontSize: 11 }}>
            {errLog}
          </pre>
        ) : (
          <div className="muted" style={{ marginTop: 6 }}>
            {t('no_errlog')}
          </div>
        )}
      </div>
    </div>
  );
}

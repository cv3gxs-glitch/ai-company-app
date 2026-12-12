import { useCallback, useEffect, useRef, useState } from 'react';
import { Preferences } from '@capacitor/preferences';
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
};

/** 網頁預覽時沒有原生層，用這份固定清單讓畫面還是看得懂。 */
const FALLBACK: ModelInfo[] = [
  { id: 'modnet', name: 'Selfie Multiclass', kind: '去背', bytes: 0, hasSource: true, downloaded: false, downloadedBytes: 0 },
  { id: 'gemma4e2b', name: 'Gemma 4 E2B', kind: '離線聊天', bytes: 2588147712, hasSource: true, downloaded: false, downloadedBytes: 0 },
  { id: 'sensevoice', name: 'SenseVoice（中英日韓粵）', kind: '即時聽打（地端）', bytes: 239549735, hasSource: true, downloaded: false, downloadedBytes: 0 },
  { id: 'zipvoice', name: 'ZipVoice 聲音克隆（中英）', kind: '模仿聲音（地端）', bytes: 204152464, hasSource: true, downloaded: false, downloadedBytes: 0 },
  { id: 'ultrasharp', name: '4x-UltraSharp', kind: '放大', bytes: 67002795, hasSource: true, downloaded: false, downloadedBytes: 0 },
  { id: 'bonsai', name: 'Bonsai 4B', kind: '生圖', bytes: 4264287292, hasSource: true, downloaded: false, downloadedBytes: 0 },
  { id: 'ppocr', name: 'PP-OCRv5', kind: '掃描文字', bytes: 21469411, hasSource: true, downloaded: false, downloadedBytes: 0 },
  { id: 'z-image', name: 'Z-Image Turbo', kind: '生圖', bytes: 0, hasSource: false, downloaded: false, downloadedBytes: 0 },
  { id: 'ltx-video', name: 'LTX-Video', kind: '圖片生影片', bytes: 0, hasSource: false, downloaded: false, downloadedBytes: 0 },
  { id: 'fasth3', name: '地端影片 · FastH3（MiniMax H3 四步版）', kind: '生影片', bytes: 14274326751, hasSource: true, downloaded: false, downloadedBytes: 0 },
];

/** 這幾顆目前手機上有原生推論可用；其餘已列進清單，推論要等原生層接上。 */
const READY_IDS = ['modnet', 'sensevoice', 'zipvoice', 'gemma4e2b', 'ultrasharp', 'ppocr', 'embed', 'fasth3'];

/** 先收起來的模型：本機生圖與生影片這版不開放，等引擎整組重做再放回來 */
const HIDDEN_IDS = ['bonsai', 'z-image', 'ltx-video'];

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
  'z-image': { ramMb: 8192, note: 'note_zimage' },
  'ltx-video': { ramMb: 8192, note: 'note_ltx' },
  fasth3: { ramMb: 12288, note: 'note_fasth3' },
};

interface FieldDef {
  key: string;
  label: string;
  type: 'select' | 'number' | 'text';
  options?: string[];
  def: string;
  hint?: string;
}

/** 每顆模型的細項設定（點開卡片才看到） */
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

/** 現在是不是 Wi-Fi／有線；判斷不出來就當作不是，避免偷吃行動網路。 */
function onWifi(): boolean {
  const c = (navigator as unknown as { connection?: { type?: string } }).connection;
  const ty = c?.type ?? '';
  return ty === 'wifi' || ty === 'ethernet';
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
  const [modelSettings, setModelSettings] = useState<Record<string, Record<string, string>>>({});
  const [storage, setStorage] = useState<{ usedBytes: number; freeBytes: number } | null>(null);
  const [clearAsk, setClearAsk] = useState(false);
  const [errLog, setErrLog] = useState('');
  const [updates, setUpdates] = useState<Record<string, boolean>>({});
  const [autoMsg, setAutoMsg] = useState('');
  const [probe, setProbe] = useState<{ id: string; ok: boolean; message: string } | null>(null);
  const [probing, setProbing] = useState('');
  const autoRef = useRef(false);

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
    void LocalModel.storageInfo().then(setStorage).catch(() => {});
    void LocalModel.liveErrorLog().then((r) => setErrLog(r.text)).catch(() => {});
    return () => {
      handle?.remove();
    };
  }, [refresh]);

  const autoUpdate = useCallback(
    async (list: ModelInfo[]) => {
      if (!isNative() || autoRef.current) return;
      autoRef.current = true;
      try {
        const r = await LocalModel.checkModelUpdates();
        if (!r.checked || r.updates.length === 0) return;
        const map: Record<string, boolean> = {};
        for (const u of r.updates) map[u.id] = true;
        setUpdates(map);
        await refresh();
        if (!onWifi()) {
          setAutoMsg(t('upd_avail_wifi', { n: r.updates.length }));
          return;
        }
        // 已在使用的模型、而且有網路：背景自動換新版
        for (const u of r.updates) {
          const m = list.find((x) => x.id === u.id);
          if (!m?.downloaded) continue;
          setAutoMsg(t('upd_running', { n: u.name, v: u.to }));
          try {
            await LocalModel.downloadModel({ id: u.id });
          } catch {
            /* 單顆失敗不影響其他顆，畫面會顯示可手動重試 */
          }
        }
        setUpdates({});
        setAutoMsg(t('upd_done'));
        await refresh();
      } catch {
        /* 檢查不到就照舊 */
      } finally {
        autoRef.current = false;
      }
    },
    [refresh],
  );

  useEffect(() => {
    if (!isNative() || !models.length) return;
    void autoUpdate(models);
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
    const next = { ...modelSettings, [id]: { ...(modelSettings[id] ?? {}), [key]: value } };
    setModelSettings(next);
    await Preferences.set({ key: SETTINGS_KEY, value: JSON.stringify(next) });
  }

  async function download(id: string) {
    if (!license.pro) {
      setErr(t('need_unlock_dl'));
      return;
    }
    const target = models.find((x) => x.id === id);
    if (target && target.bytes > 0 && storage && storage.freeBytes >= 0
      && storage.freeBytes < target.bytes * 1.1) {
      setErr(t('not_enough_space', { x: formatSize(Math.ceil(target.bytes * 1.1)) }));
      return;
    }
    setBusy(id);
    setErr('');
    setAutoMsg('');
    try {
      // 下載會掛到前景服務，通知列要能顯示進度
      void LocalModel.requestNotificationPermission().catch(() => undefined);
      await LocalModel.downloadModel({ id });
      setUpdates((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
      await refresh();
    } catch (e) {
      setErr(e instanceof Error ? e.message : t('download_fail'));
    } finally {
      setBusy('');
      setProgress((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
    }
  }

  async function stopDownload() {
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
    } catch (e) {
      setErr(e instanceof Error ? e.message : t('delete_fail'));
    } finally {
      setBusy('');
    }
  }

  /**
   * 記憶體夠不夠。
   * 8 GB 以上的大模型看的是「手機總記憶體」：16 GB 的手機平常可用只有 5～7 GB，
   * 拿當下可用去比 12 GB 永遠不會過，會把明明跑得動的機器擋在門外。
   * 小模型照舊看當下可用記憶體，那個數字才有意義。
   */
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

  /** 預估跑起來順不順：記憶體 ÷ 需要記憶體 */
  function speedOf(id: string): { key: string; cls: string } {
    const need = NEEDS[id]?.ramMb ?? 1024;
    const have = memHave(id);
    if (have === null) return { key: 'sp_ok', cls: 'badge' };
    const ratio = have / need;
    if (ratio < 1) return { key: 'sp_slow', cls: 'badge bad' };
    if (ratio < 1.5) return { key: 'sp_ok', cls: 'badge' };
    return { key: 'sp_fast', cls: 'badge ok' };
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

      <div className="card">
        <h3>{t('storage_title')}</h3>
        <p className="muted">
          {storage
            ? t('storage_used', { u: formatSize(storage.usedBytes) }) +
              (storage.freeBytes >= 0 ? t('storage_free', { f: formatSize(storage.freeBytes) }) : '')
            : isNative()
              ? t('storage_reading')
              : t('storage_web')}
        </p>
        <div className="row wrap" style={{ marginTop: 8 }}>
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

      {err ? <div className="err">{err}</div> : null}
      {autoMsg ? <div className="muted">{autoMsg}</div> : null}

      {models.map((m) => {
        const p = progress[m.id];
        const ready = READY_IDS.includes(m.id);
        const need = NEEDS[m.id];
        const fits = ramOk(m.id);
        const sp = speedOf(m.id);
        const defs = SETTINGS_DEF[m.id] ?? [];
        const open = openId === m.id;
        const shop = openSettings === m.id;
        const hasUpdate = !!updates[m.id] && (m.version ?? 1) > (m.installedVersion ?? 1);

        const statusKey = p
          ? 'st_downloading'
          : m.downloaded
            ? 'st_installed'
            : m.hasSource
              ? 'st_not_downloaded'
              : 'not_uploaded';

        return (
          <div className="card model-card" key={m.id}>
            <button className="model-head" onClick={() => setOpenId(open ? '' : m.id)}>
              <div className="model-line1">
                <span className="model-name">{SHORT_NAME[m.id] ?? m.name}</span>
                <span className={p ? 'badge ok' : m.downloaded ? 'badge ok' : 'badge'}>{t(statusKey)}</span>
                <span className={sp.cls}>{t(sp.key)}</span>
              </div>
              <div className="model-line2">
                {need ? t(need.note) : KIND_KEY[m.kind] ? t(KIND_KEY[m.kind]) : m.kind}
              </div>
            </button>

            {open ? (
              <div style={{ marginTop: 8 }}>
                <div className="muted">
                  {KIND_KEY[m.kind] ? t(KIND_KEY[m.kind]) : m.kind}
                  {m.bytes ? ' · ' + t('about_size', { x: formatSize(m.bytes) }) : ''}
                  {m.downloaded ? ' · ' + t('st_installed') + ' ' + formatSize(m.downloadedBytes) : ''}
                  {hasUpdate ? t('has_update', { v: m.version ?? 1 }) : ''}
                  {!ready ? ' · ' + t('not_uploaded') : ''}
                </div>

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
                      disabled={busy === m.id || !m.hasSource || !license.pro || !fits}
                      onClick={() => void download(m.id)}
                    >
                      {!license.pro
                        ? t('locked')
                        : !fits
                          ? t('mem_low')
                          : !m.hasSource
                            ? t('not_uploaded')
                            : busy === m.id
                              ? t('downloading')
                              : t('download')}
                    </button>
                  ) : (
                    <>
                      {hasUpdate ? (
                        <button className="primary" disabled={busy === m.id} onClick={() => void download(m.id)}>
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

      <div className="card">
        <h3>{t('device_check')}</h3>
        {diag ? (
          <div className="mono" style={{ display: 'grid', gap: 4 }}>
            <div>{t('device_line', { d: diag.deviceModel || t('unknown') })}</div>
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
            <div className="muted">{diag.message}</div>
          </div>
        ) : (
          <p className="muted">{isNative() ? t('checking') : t('device_web')}</p>
        )}
      </div>
    </div>
  );
}

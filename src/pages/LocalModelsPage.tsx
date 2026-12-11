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
    bytes: 4264287292,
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

/** 現在是不是 Wi-Fi／有線；判斷不出來就當作不是，避免偷吃行動網路。 */
function onWifi(): boolean {
  const c = (navigator as unknown as { connection?: { type?: string } }).connection;
  const t = c?.type ?? '';
  return t === 'wifi' || t === 'ethernet';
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
  const [storage, setStorage] = useState<{ usedBytes: number; freeBytes: number } | null>(null);
  const [clearAsk, setClearAsk] = useState(false);
  const [errLog, setErrLog] = useState('');
  const [updates, setUpdates] = useState<Record<string, { from: number; to: number }>>({});
  const [autoMsg, setAutoMsg] = useState('');
  const autoRef = useRef(false);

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
        const map: Record<string, { from: number; to: number }> = {};
        for (const u of r.updates) map[u.id] = { from: u.from, to: u.to };
        setUpdates(map);
        await refresh();
        if (!onWifi()) {
          setAutoMsg('有 ' + r.updates.length + ' 顆模型有新版本；連上 Wi-Fi 會自動更新。');
          return;
        }
        // 已在使用的模型、而且有網路：背景自動換新版
        for (const u of r.updates) {
          const m = list.find((x) => x.id === u.id);
          if (!m?.downloaded) continue;
          setAutoMsg('正在自動更新「' + u.name + '」到 v' + u.to + '…');
          try {
            await LocalModel.downloadModel({ id: u.id });
          } catch {
            /* 單顆失敗不影響其他顆，畫面會顯示可手動重試 */
          }
        }
        setUpdates({});
        setAutoMsg('模型已更新到最新版。');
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
      setAutoMsg('已清掉 ' + formatSize(r.freed) + ' 的模型。');
    } catch (e) {
      setErr(e instanceof Error ? e.message : '清不掉');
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
      setErr('地端模型要解鎖後才能下載。');
      return;
    }
    setBusy(id);
    setErr('');
    setAutoMsg('');
    try {
      await LocalModel.downloadModel({ id });
      setUpdates((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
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

  async function stopDownload(id: string) {
    try {
      await LocalModel.cancelDownload();
      setAutoMsg('已停止下載，之後再按一次會從斷點接續。');
    } catch {
      /* 停不下來就算了 */
    }
    void id;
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
      setErr(e instanceof Error ? e.message : '刪不掉');
    } finally {
      setBusy('');
    }
  }

  function ramOk(id: string): boolean {
    const need = NEEDS[id]?.ramMb ?? 1024;
    if (!diag) return true;
    return diag.availMemMb >= need;
  }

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
        <h3>怎麼用</h3>
        <p className="muted">
          這裡只負責下載與管理模型。下載好之後，所有功能都在「對談」頁用講的：去背、放大、生圖、翻譯、即時聽翻譯、上網查資料，語言模型會自己挑對應的能力。
        </p>
        {autoMsg ? <div className="muted" style={{ marginTop: 6 }}>{autoMsg}</div> : null}
      </div>

      <div className="card">
        <h3>錯誤紀錄</h3>
        <p className="muted">
          地端功能如果閃退或出錯，原因會記在這裡。重現一次後回來按「重新整理」，就能看到是哪一步掛掉。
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

      {err ? <div className="err">{err}</div> : null}

      {models.map((m) => {
        const p = progress[m.id];
        const ready = READY_IDS.includes(m.id);
        const need = NEEDS[m.id];
        const fits = ramOk(m.id);
        const defs = SETTINGS_DEF[m.id] ?? [];
        const open = openSettings === m.id;
        const hasUpdate = !!updates[m.id] && (m.version ?? 1) > (m.installedVersion ?? 1);
        return (
          <div className="card" key={m.id}>
            <div className="row">
              <div className="grow">
                <div style={{ fontWeight: 600 }}>{m.name}</div>
                <div className="muted">
                  {m.kind}
                  {m.bytes ? ' · 約 ' + formatSize(m.bytes) : ''}
                  {m.downloaded ? ' · 已下載 ' + formatSize(m.downloadedBytes) : ''}
                  {hasUpdate ? ' · 有新版本 v' + m.version : ''}
                </div>
              </div>
              {!ready ? <span className="badge">施工中</span> : null}
              <span className={fits ? 'badge ok' : 'badge bad'}>{fits ? '跑得動' : '記憶體不足'}</span>
            </div>

            {need ? <div className="muted" style={{ marginTop: 4 }}>{need.note}</div> : null}

            {p ? (
              <div style={{ marginTop: 8 }}>
                <div className="muted">
                  {p.message
                    ? p.message
                    : '下載中 ' + (p.percent >= 0 ? p.percent + '%' : formatSize(p.doneBytes)) + (p.file ? '（' + p.file + '）' : '')}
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
                  {hasUpdate ? (
                    <button className="primary" disabled={busy === m.id} onClick={() => void download(m.id)}>
                      {busy === m.id ? '更新中…' : '更新到 v' + m.version}
                    </button>
                  ) : null}
                  <button className="ghost small" disabled={busy === m.id} onClick={() => void remove(m.id)}>
                    刪除
                  </button>
                </>
              )}
              {busy === m.id ? (
                <button className="danger small" onClick={() => void stopDownload(m.id)}>
                  停止下載
                </button>
              ) : null}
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

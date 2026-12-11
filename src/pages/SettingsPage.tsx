import { useEffect, useState } from 'react';
import { Browser } from '@capacitor/browser';
import { isNative, LocalModel } from '../lib/native';
import { checkAppUpdate, type AppRelease } from '../lib/updates';
import {
  PROVIDER_PRESETS,
  keyVision,
  newKeyEntry,
  saveKeys,
  saveSettings,
  type AppSettings,
  type KeyEntry,
  type ProviderId,
} from '../lib/store';
import { brainList } from '../lib/brains';
import { testKey } from '../lib/llm';

interface Props {
  keys: KeyEntry[];
  onChange: (keys: KeyEntry[]) => void;
  settings: AppSettings;
  onSettings: (s: AppSettings) => void;
}

const PROVIDERS: Array<{ id: ProviderId; label: string }> = [
  { id: 'agnes', label: 'Agnes' },
  { id: 'gemini', label: 'Gemini' },
  { id: 'openai', label: 'OpenAI' },
  { id: 'anthropic', label: 'Claude' },
  { id: 'deepseek', label: 'DeepSeek' },
  { id: 'xai', label: 'Grok' },
  { id: 'cohere', label: 'Cohere' },
  { id: 'groq', label: 'Groq' },
  { id: 'nvidia', label: 'NVIDIA' },
  { id: 'openrouter', label: 'OpenRouter' },
  { id: 'custom', label: '自訂' },
];

export default function SettingsPage({ keys, onChange, settings, onSettings }: Props) {
  const [editing, setEditing] = useState<string | null>(null);
  const [testing, setTesting] = useState('');
  const [testResult, setTestResult] = useState<Record<string, string>>({});
  const [versionText, setVersionText] = useState('');
  const [latest, setLatest] = useState<AppRelease | null>(null);
  const [checking, setChecking] = useState(false);

  useEffect(() => {
    if (!isNative()) return;
    void LocalModel.appVersion()
      .then((v) => setVersionText(v.versionName || String(v.versionCode)))
      .catch(() => undefined);
  }, []);

  async function checkUpdate() {
    if (!isNative()) return;
    setChecking(true);
    try {
      const v = await LocalModel.appVersion();
      const r = await checkAppUpdate(Number(v.versionCode));
      setLatest(r.hasUpdate ? r.latest : null);
      if (!r.hasUpdate) setVersionText((t) => (t || '') + '（已是最新版）');
    } catch {
      /* 檢查不到就算了 */
    } finally {
      setChecking(false);
    }
  }

  async function persist(next: KeyEntry[]) {
    onChange(next);
    await saveKeys(next);
  }

  async function patchSettings(patch: Partial<AppSettings>) {
    const next = { ...settings, ...patch };
    onSettings(next);
    await saveSettings(next);
  }

  async function addKey(provider: ProviderId) {
    const entry = newKeyEntry(provider);
    await persist([...keys, entry]);
    setEditing(entry.id);
  }

  async function removeKey(id: string) {
    await persist(keys.filter((k) => k.id !== id));
    if (editing === id) setEditing(null);
  }

  async function updateKey(id: string, patch: Partial<KeyEntry>) {
    await persist(keys.map((k) => (k.id === id ? { ...k, ...patch } : k)));
  }

  function moveBrain(id: string, dir: -1 | 1) {
    const ids = brainList(keys, settings).map((b) => b.id);
    const i = ids.indexOf(id);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= ids.length) return;
    const next = [...ids];
    [next[i], next[j]] = [next[j], next[i]];
    void patchSettings({ brainOrder: next });
  }

  async function runTest(entry: KeyEntry) {
    setTesting(entry.id);
    setTestResult((r) => ({ ...r, [entry.id]: '測試中…' }));
    try {
      const reply = await testKey(entry);
      setTestResult((r) => ({ ...r, [entry.id]: '通：' + reply }));
    } catch (e) {
      setTestResult((r) => ({ ...r, [entry.id]: '失敗：' + (e instanceof Error ? e.message : '未知錯誤') }));
    } finally {
      setTesting('');
    }
  }

  return (
    <div className="page">
      <div className="card">
        <h3>模型與金鑰</h3>
        <p className="muted">
          要接幾組由你決定。金鑰只存在這台手機，不會上傳到任何伺服器。圓桌會議要至少三組才能開。
        </p>
      </div>

      {keys.map((entry) => {
        const open = editing === entry.id;
        return (
          <div className="card" key={entry.id}>
            <div className="row">
              <div className="grow">
                <div style={{ fontWeight: 600 }}>{entry.label || '未命名'}</div>
                <div className="muted">
                  {entry.model || '尚未填模型'} · {entry.apiKey ? '金鑰已填' : '尚未填金鑰'}
                </div>
              </div>
              <button className="ghost small" onClick={() => setEditing(open ? null : entry.id)}>
                {open ? '收起' : '設定'}
              </button>
            </div>

            {open ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 10 }}>
                <div>
                  <label>這組叫什麼</label>
                  <input value={entry.label} onChange={(e) => void updateKey(entry.id, { label: e.target.value })} />
                </div>
                <div>
                  <label>服務商</label>
                  <select
                    value={entry.provider}
                    onChange={(e) => {
                      const p = e.target.value as ProviderId;
                      const preset = p === 'custom' ? null : PROVIDER_PRESETS[p];
                      void updateKey(entry.id, {
                        provider: p,
                        ...(preset ? { baseUrl: preset.baseUrl, model: preset.model } : {}),
                      });
                    }}
                  >
                    {PROVIDERS.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.label}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label>模型名稱</label>
                  <input value={entry.model} onChange={(e) => void updateKey(entry.id, { model: e.target.value })} />
                </div>
                <div>
                  <label>端點位址</label>
                  <input value={entry.baseUrl} onChange={(e) => void updateKey(entry.id, { baseUrl: e.target.value })} />
                </div>
                <div>
                  <label>金鑰</label>
                  <input
                    type="password"
                    value={entry.apiKey}
                    onChange={(e) => void updateKey(entry.id, { apiKey: e.target.value })}
                    placeholder="貼上 API Key"
                  />
                </div>
                <div className="row">
                  <div className="grow">這個模型能看圖</div>
                  <input
                    type="checkbox"
                    style={{ width: 22, height: 22 }}
                    checked={keyVision(entry)}
                    onChange={(e) => void updateKey(entry.id, { vision: e.target.checked })}
                  />
                </div>
                <div className="row wrap">
                  <button className="ghost small" disabled={testing === entry.id} onClick={() => void runTest(entry)}>
                    {testing === entry.id ? '測試中…' : '測試這組'}
                  </button>
                  <button className="danger small" onClick={() => void removeKey(entry.id)}>
                    刪除這組
                  </button>
                </div>
                {testResult[entry.id] ? (
                  <div className={testResult[entry.id].startsWith('失敗') ? 'err' : 'muted'}>
                    {testResult[entry.id]}
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        );
      })}

      <div className="card">
        <h3>新增一組</h3>
        <div className="row wrap">
          {PROVIDERS.map((p) => (
            <button key={p.id} className="ghost small" onClick={() => void addKey(p.id)}>
              ＋ {p.label}
            </button>
          ))}
        </div>
        <p className="muted" style={{ marginTop: 8 }}>
          Claude、Grok、DeepSeek 要用官方端點；想一把金鑰打通全部就用 OpenRouter。
        </p>
      </div>

      <div className="card">
        <h3>自動挑模型（優先順序）</h3>
        <p className="muted">
          對談選「自動」時，照這個順序挑第一個能用的。沒網路一律走地端大腦，不受順序影響。
        </p>
        <div style={{ marginTop: 8 }}>
          {brainList(keys, settings).map((b, i) => (
            <div className="row" key={b.id} style={{ padding: '6px 0' }}>
              <div className="grow">
                {i + 1}. {b.label}
              </div>
              <button className="ghost small" disabled={i === 0} onClick={() => moveBrain(b.id, -1)}>
                ↑
              </button>
              <button
                className="ghost small"
                disabled={i === brainList(keys, settings).length - 1}
                onClick={() => moveBrain(b.id, 1)}
              >
                ↓
              </button>
            </div>
          ))}
          {brainList(keys, settings).length <= 1 ? (
            <div className="muted">目前只有地端大腦，填一組雲端金鑰就會多一個選項。</div>
          ) : null}
        </div>
        <div className="row" style={{ marginTop: 10 }}>
          <div className="grow">雲端模型不能看圖時，交給地端大腦看</div>
          <input
            type="checkbox"
            style={{ width: 22, height: 22 }}
            checked={settings.imageLocalFallback}
            onChange={(e) => void patchSettings({ imageLocalFallback: e.target.checked })}
          />
        </div>
        <p className="muted" style={{ marginTop: 4 }}>
          關掉的話，選到不會看圖的模型時會直接跟你說，不會自己換。
        </p>
      </div>

      <div className="card">
        <h3>工具設定</h3>
        <label>生圖用哪一條</label>
        <select
          value={settings.imageSource}
          onChange={(e) => void patchSettings({ imageSource: e.target.value as AppSettings['imageSource'] })}
        >
          <option value="auto">自動：有 Agnes／Gemini 金鑰就用，沒有就用免費服務</option>
          <option value="key">一定用我的金鑰（沒填就報錯，不會偷偷降級）</option>
          <option value="free">一定用免費服務（Pollinations，免金鑰，慢一點）</option>
        </select>
        {settings.imageSource !== 'free' ? (
          <>
            <label style={{ marginTop: 8 }}>用哪一組金鑰生圖</label>
            <select value={settings.imageKeyId} onChange={(e) => void patchSettings({ imageKeyId: e.target.value })}>
              <option value="">（自動選第一組有金鑰的）</option>
              {keys.map((k) => (
                <option key={k.id} value={k.id}>
                  {k.label} · {k.model}
                </option>
              ))}
            </select>
            <p className="muted" style={{ marginTop: 6 }}>
              金鑰那條走 OpenAI 相容的 /images/generations；Gemini 請填支援生圖的模型。
            </p>
          </>
        ) : null}

        <label style={{ marginTop: 12 }}>搜尋（查網路與搜圖）用哪一條</label>
        <select
          value={settings.searchSource}
          onChange={(e) => void patchSettings({ searchSource: e.target.value as AppSettings['searchSource'] })}
        >
          <option value="free">免費（DuckDuckGo 摘要 ＋ Wikipedia ＋ Openverse）</option>
          <option value="key">Google 自訂搜尋（要金鑰與 CX）</option>
        </select>
        {settings.searchSource === 'key' ? (
          <>
            <label style={{ marginTop: 8 }}>Google API Key</label>
            <input value={settings.googleKey} onChange={(e) => void patchSettings({ googleKey: e.target.value })} />
            <label style={{ marginTop: 8 }}>搜尋引擎 CX</label>
            <input value={settings.googleCx} onChange={(e) => void patchSettings({ googleCx: e.target.value })} />
          </>
        ) : null}
      </div>

      <div className="card">
        <h3>對話設定</h3>
        <div className="row">
          <div className="grow">每次送出都先查網路</div>
          <input
            type="checkbox"
            style={{ width: 22, height: 22 }}
            checked={settings.autoWeb}
            onChange={(e) => void patchSettings({ autoWeb: e.target.checked })}
          />
        </div>
        <div className="row" style={{ marginTop: 8 }}>
          <div className="grow">對談裡自動判斷要用哪個能力</div>
          <input
            type="checkbox"
            style={{ width: 22, height: 22 }}
            checked={settings.autoRoute}
            onChange={(e) => void patchSettings({ autoRoute: e.target.checked })}
          />
        </div>
        <p className="muted" style={{ marginTop: 4 }}>
          關掉之後，只有打 /去背、/翻譯 這種指令才會叫地端工具，其他一律交給大腦。
        </p>
        <div className="row" style={{ marginTop: 8 }}>
          <div className="grow">看圖、去背這類工作先試地端模型</div>
          <input
            type="checkbox"
            style={{ width: 22, height: 22 }}
            checked={settings.preferLocal}
            onChange={(e) => void patchSettings({ preferLocal: e.target.checked })}
          />
        </div>
        <label style={{ marginTop: 12 }}>系統提示（每次對話都會帶上）</label>
        <textarea
          value={settings.systemPrompt}
          onChange={(e) => void patchSettings({ systemPrompt: e.target.value })}
          placeholder="例：回答一律用條列，先給結論再說明。"
        />
      </div>

      <div className="card">
        <h3>App 版本</h3>
        <p className="muted">
          目前版本：{versionText || (isNative() ? '讀取中…' : '網頁預覽')}
          {latest ? ' · 有新版本 ' + latest.versionName : ''}
        </p>
        {latest ? (
          <>
            {latest.notes ? <p className="muted">{latest.notes}</p> : null}
            <button className="primary" onClick={() => void Browser.open({ url: latest.apkUrl })}>
              下載新版本 {latest.versionName}
            </button>
          </>
        ) : (
          <button className="ghost small" disabled={!isNative() || checking} onClick={() => void checkUpdate()}>
            {checking ? '檢查中…' : '檢查更新'}
          </button>
        )}
      </div>

      <div className="card">
        <h3>關於金鑰安全</h3>
        <p className="muted">
          目前存在 App 的私有設定區；之後的版本會改存系統安全儲存（Android Keystore／iOS Keychain）。
        </p>
      </div>
    </div>
  );
}

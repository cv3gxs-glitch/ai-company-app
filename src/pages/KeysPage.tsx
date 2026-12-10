import { useState } from 'react';
import {
  PROVIDER_PRESETS,
  newKeyEntry,
  saveKeys,
  type KeyEntry,
} from '../lib/store';
import { testKey } from '../lib/llm';

interface Props {
  keys: KeyEntry[];
  onChange: (keys: KeyEntry[]) => void;
}

const PROVIDERS: Array<{ id: KeyEntry['provider']; label: string }> = [
  { id: 'agnes', label: 'Agnes' },
  { id: 'gemini', label: 'Gemini' },
  { id: 'groq', label: 'Groq' },
  { id: 'nvidia', label: 'NVIDIA' },
  { id: 'custom', label: '自訂' },
];

export default function KeysPage({ keys, onChange }: Props) {
  const [editing, setEditing] = useState<string | null>(null);
  const [testing, setTesting] = useState('');
  const [testResult, setTestResult] = useState<Record<string, string>>({});

  async function persist(next: KeyEntry[]) {
    onChange(next);
    await saveKeys(next);
  }

  async function addKey(provider: KeyEntry['provider']) {
    const entry = newKeyEntry(provider);
    const next = [...keys, entry];
    await persist(next);
    setEditing(entry.id);
  }

  async function removeKey(id: string) {
    await persist(keys.filter((k) => k.id !== id));
    if (editing === id) setEditing(null);
  }

  async function updateKey(id: string, patch: Partial<KeyEntry>) {
    await persist(keys.map((k) => (k.id === id ? { ...k, ...patch } : k)));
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
          要接幾組由你決定。每一組就是一個「模型名稱＋金鑰」，可以同時放四家、也可以放五組同一家的不同模型。
          金鑰只存在這台手機，不會上傳到任何伺服器。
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
              <button className="ghost" onClick={() => setEditing(open ? null : entry.id)}>
                {open ? '收起' : '編輯'}
              </button>
            </div>

            {open ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 10 }}>
                <div>
                  <label>這組叫什麼（自己取）</label>
                  <input
                    value={entry.label}
                    onChange={(e) => void updateKey(entry.id, { label: e.target.value })}
                    placeholder="例：我的 Gemini"
                  />
                </div>
                <div>
                  <label>服務商</label>
                  <select
                    value={entry.provider}
                    onChange={(e) => {
                      const p = e.target.value as KeyEntry['provider'];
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
                  <input
                    value={entry.model}
                    onChange={(e) => void updateKey(entry.id, { model: e.target.value })}
                    placeholder="例：gemini-2.5-flash"
                  />
                </div>
                <div>
                  <label>端點位址</label>
                  <input
                    value={entry.baseUrl}
                    onChange={(e) => void updateKey(entry.id, { baseUrl: e.target.value })}
                    placeholder="https://…/v1"
                  />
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
                <div className="row wrap">
                  <button
                    className="ghost"
                    disabled={testing === entry.id}
                    onClick={() => void runTest(entry)}
                  >
                    {testing === entry.id ? '測試中…' : '測試這組'}
                  </button>
                  <button className="danger" onClick={() => void removeKey(entry.id)}>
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

      {keys.length === 0 ? <div className="empty">還沒有任何模型，下面挑一家加第一組。</div> : null}

      <div className="card">
        <h3>新增一組</h3>
        <div className="row wrap">
          {PROVIDERS.map((p) => (
            <button key={p.id} className="ghost" onClick={() => void addKey(p.id)}>
              ＋ {p.label}
            </button>
          ))}
        </div>
        <p className="muted" style={{ marginTop: 8 }}>
          想加幾組都可以，同一個服務商也能加好幾組。
        </p>
      </div>

      <div className="card">
        <h3>關於金鑰安全</h3>
        <p className="muted">
          目前版本存在 App 的私有設定區；正式上架版會改用系統的安全儲存（Android Keystore／iOS Keychain），
          讓金鑰被封裝在無法被其他 App 讀取的位置。
        </p>
      </div>
    </div>
  );
}

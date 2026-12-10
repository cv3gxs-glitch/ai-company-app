import { useEffect, useState } from 'react';
import ChatPage from './pages/ChatPage';
import RoundtablePage from './pages/RoundtablePage';
import LocalModelsPage from './pages/LocalModelsPage';
import KeysPage from './pages/KeysPage';
import { loadKeys, type KeyEntry } from './lib/store';

type Tab = 'chat' | 'roundtable' | 'local' | 'keys';

const TABS: Array<{ id: Tab; label: string; icon: string }> = [
  { id: 'chat', label: '對談', icon: '💬' },
  { id: 'roundtable', label: '圓桌', icon: '🗣' },
  { id: 'local', label: '地端模型', icon: '📱' },
  { id: 'keys', label: '設定', icon: '⚙️' },
];

export default function App() {
  const [tab, setTab] = useState<Tab>('chat');
  const [keys, setKeys] = useState<KeyEntry[]>([]);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    void loadKeys().then((k) => {
      setKeys(k);
      setReady(true);
    });
  }, []);

  return (
    <div className="app">
      <div className="topbar">
        <h1>AI智能公司</h1>
        <span className="muted">{keys.length > 0 ? keys.length + ' 組模型' : '尚未設定模型'}</span>
      </div>

      <div className="app-main">
        {!ready ? null : tab === 'chat' ? (
          <ChatPage keys={keys} />
        ) : tab === 'roundtable' ? (
          <RoundtablePage keys={keys} />
        ) : tab === 'local' ? (
          <LocalModelsPage />
        ) : (
          <KeysPage keys={keys} onChange={setKeys} />
        )}
      </div>

      <div className="tabbar">
        {TABS.map((t) => (
          <button
            key={t.id}
            className={tab === t.id ? 'active' : ''}
            onClick={() => setTab(t.id)}
          >
            <span className="ico">{t.icon}</span>
            <span>{t.label}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

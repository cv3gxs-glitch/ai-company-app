import { useEffect, useState } from 'react';
import ChatPage from './pages/ChatPage';
import RoundtablePage from './pages/RoundtablePage';
import LocalModelsPage from './pages/LocalModelsPage';
import BrowserPage from './pages/BrowserPage';
import SettingsPage from './pages/SettingsPage';
import Onboarding, { onboardingDone } from './pages/Onboarding';
import { hydrateChat } from './lib/chatStore';
import { loadKeys, loadSettings, saveKeys, saveSettings, type AppSettings, type KeyEntry } from './lib/store';

type Tab = 'chat' | 'roundtable' | 'local' | 'browser' | 'settings';

const TABS: Array<{ id: Tab; label: string; icon: string }> = [
  { id: 'chat', label: '對談', icon: '💬' },
  { id: 'roundtable', label: '圓桌', icon: '🗣' },
  { id: 'local', label: '地端模型', icon: '📱' },
  { id: 'browser', label: '瀏覽器', icon: '🌐' },
  { id: 'settings', label: '設定', icon: '⚙️' },
];

export default function App() {
  const [tab, setTab] = useState<Tab>('chat');
  const [keys, setKeys] = useState<KeyEntry[]>([]);
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [ready, setReady] = useState(false);
  const [onboard, setOnboard] = useState(false);

  useEffect(() => {
    void Promise.all([loadKeys(), loadSettings(), hydrateChat(), onboardingDone()]).then(([k, s, , done]) => {
      setKeys(k);
      setSettings(s);
      setOnboard(!done);
      setReady(true);
    });
  }, []);

  async function onKeys(next: KeyEntry[]) {
    setKeys(next);
    await saveKeys(next);
  }

  async function onSettings(next: AppSettings) {
    setSettings(next);
    await saveSettings(next);
  }

  return (
    <div className="app">
      <div className="app-main">
        {!ready || !settings ? null : tab === 'chat' ? (
          <ChatPage keys={keys} settings={settings} />
        ) : tab === 'roundtable' ? (
          <RoundtablePage keys={keys} />
        ) : tab === 'local' ? (
          <LocalModelsPage />
        ) : tab === 'browser' ? (
          <BrowserPage />
        ) : (
          <SettingsPage keys={keys} onChange={onKeys} settings={settings} onSettings={onSettings} />
        )}
      </div>

      {onboard ? (
        <Onboarding
          onGo={(t) => {
            setTab(t);
            setOnboard(false);
          }}
          onClose={() => setOnboard(false)}
        />
      ) : null}

      <div className="tabbar">
        {TABS.map((t) => (
          <button key={t.id} className={tab === t.id ? 'active' : ''} onClick={() => setTab(t.id)}>
            <span className="ico">{t.icon}</span>
            <span>{t.label}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

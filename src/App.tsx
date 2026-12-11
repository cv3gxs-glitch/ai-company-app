import { useEffect, useState } from 'react';
import ChatPage from './pages/ChatPage';
import RoundtablePage from './pages/RoundtablePage';
import LocalModelsPage from './pages/LocalModelsPage';
import BrowserPage from './pages/BrowserPage';
import RecordsPage from './pages/RecordsPage';
import SettingsPage from './pages/SettingsPage';
import Onboarding, { onboardingDone } from './pages/Onboarding';
import { hydrateChat } from './lib/chatStore';
import { initLocale, t, useLocale } from './lib/i18n';
import { loadKeys, loadSettings, saveKeys, saveSettings, type AppSettings, type KeyEntry } from './lib/store';

type Tab = 'chat' | 'roundtable' | 'local' | 'browser' | 'records' | 'settings';

const TABS: Array<{ id: Tab; key: string; icon: string }> = [
  { id: 'chat', key: 'tab_chat', icon: '💬' },
  { id: 'roundtable', key: 'tab_roundtable', icon: '🗣' },
  { id: 'local', key: 'tab_local', icon: '📱' },
  { id: 'records', key: 'tab_records', icon: '🎧' },
  { id: 'browser', key: 'tab_browser', icon: '🌐' },
  { id: 'settings', key: 'tab_settings', icon: '⚙️' },
];

export default function App() {
  const [tab, setTab] = useState<Tab>('chat');
  const [keys, setKeys] = useState<KeyEntry[]>([]);
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [ready, setReady] = useState(false);
  const [onboard, setOnboard] = useState(false);
  const locale = useLocale();

  useEffect(() => {
    void Promise.all([loadKeys(), loadSettings(), hydrateChat(), onboardingDone(), initLocale()]).then(
      ([k, s, , done]) => {
        setKeys(k);
        setSettings(s);
        setOnboard(!done);
        setReady(true);
      },
    );
  }, []);

  // 換語言時把 <html lang> 一起換掉，系統選字與斷行才會跟著
  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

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
        ) : tab === 'records' ? (
          <RecordsPage />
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
        {TABS.map((b) => (
          <button key={b.id} className={tab === b.id ? 'active' : ''} onClick={() => setTab(b.id)}>
            <span className="ico">{b.icon}</span>
            <span>{t(b.key)}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

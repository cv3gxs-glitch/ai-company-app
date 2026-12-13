import { useCallback, useEffect, useRef, useState } from 'react';
import ChatPage from './pages/ChatPage';
import RoundtablePage from './pages/RoundtablePage';
import LocalModelsPage from './pages/LocalModelsPage';
import BrowserPage from './pages/BrowserPage';
import RecordsPage from './pages/RecordsPage';
import SettingsPage from './pages/SettingsPage';
import Onboarding, { onboardingDone } from './pages/Onboarding';
import { hydrateChat } from './lib/chatStore';
import { initLocale, t, useLocale } from './lib/i18n';
import { loadEntitlement, toStatus, type Entitlement, type ProStatus } from './lib/entitle';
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
  /** 從對話頁按「去地端模型頁下載」帶過去的模型 id：進頁自動滾到那張卡 */
  const [localFocus, setLocalFocus] = useState('');
  const [keys, setKeys] = useState<KeyEntry[]>([]);
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [ent, setEnt] = useState<ProStatus | null>(null);
  const [ready, setReady] = useState(false);
  const [onboard, setOnboard] = useState(false);
  const [barOpen, setBarOpen] = useState(true);
  const barTimer = useRef<number | null>(null);
  const locale = useLocale();

  // 底部那一排分頁：對談頁沒在用就自動收起，畫面只剩對話與輸入框。
  // 其他分頁一定要看得到，不然回不到對談。
  const canCollapse = ready && !onboard && tab === 'chat';

  const armCollapse = useCallback(
    (delay = 4000) => {
      if (barTimer.current) window.clearTimeout(barTimer.current);
      barTimer.current = window.setTimeout(() => {
        if (tab === 'chat' && !onboard) setBarOpen(false);
      }, delay);
    },
    [tab, onboard],
  );

  useEffect(() => {
    if (barTimer.current) window.clearTimeout(barTimer.current);
    if (!canCollapse) {
      setBarOpen(true);
      return;
    }
    setBarOpen(true);
    armCollapse();
    // 碰畫面、點輸入框、打字都算「正在用」，重新計時
    const wake = () => armCollapse();
    document.addEventListener('touchstart', wake, { passive: true });
    document.addEventListener('focusin', wake);
    document.addEventListener('input', wake);
    return () => {
      document.removeEventListener('touchstart', wake);
      document.removeEventListener('focusin', wake);
      document.removeEventListener('input', wake);
      if (barTimer.current) window.clearTimeout(barTimer.current);
    };
  }, [canCollapse, armCollapse]);

  useEffect(() => {
    void Promise.all([
      loadKeys(),
      loadSettings(),
      hydrateChat(),
      onboardingDone(),
      initLocale(),
      loadEntitlement(),
    ]).then(([k, s, , done, , e]) => {
      setKeys(k);
      setSettings(s);
      setEnt(toStatus(e));
      setOnboard(!done);
      setReady(true);
    });
  }, []);

  function onEntitlement(e: Entitlement): void {
    setEnt(toStatus(e));
  }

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
    <div className={'app' + (canCollapse && !barOpen ? ' tb-hidden' : '')}>
      <div className="app-main">
        {!ready || !settings ? null : tab === 'chat' ? (
          <ChatPage
            keys={keys}
            settings={settings}
            pro={ent?.pro ?? true}
            onGoLocalModels={(id) => {
              setLocalFocus(id ?? '');
              setTab('local');
            }}
          />
        ) : tab === 'roundtable' ? (
          <RoundtablePage
            keys={keys}
            pro={ent?.pro ?? true}
            onNeedPro={() => setTab('settings')}
          />
        ) : tab === 'local' ? (
          <LocalModelsPage
            pro={ent?.pro ?? true}
            onNeedPro={() => setTab('settings')}
            focusId={localFocus}
          />
        ) : tab === 'browser' ? (
          <BrowserPage />
        ) : tab === 'records' ? (
          <RecordsPage />
        ) : (
          <SettingsPage
            keys={keys}
            onChange={onKeys}
            settings={settings}
            onSettings={onSettings}
            ent={ent}
            onEnt={onEntitlement}
          />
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

      {/* 收起後留在最底部的一條細線：點一下或往上滑就把分頁列叫回來 */}
      <button
        className="tabbar-handle"
        aria-label={t('tab_show')}
        onClick={() => {
          setBarOpen(true);
          armCollapse(8000);
        }}
      />
      <div className="tabbar">
        {TABS.map((b) => (
          <button
            key={b.id}
            className={tab === b.id ? 'active' : ''}
            onClick={() => {
              setTab(b.id);
              armCollapse();
            }}
          >
            <span className="ico">{b.icon}</span>
            <span>{t(b.key)}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

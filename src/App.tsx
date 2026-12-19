import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { Capacitor } from '@capacitor/core';
import ChatPage from './pages/ChatPage';
import Onboarding, { onboardingDone } from './pages/Onboarding';
import type { SetTab } from './pages/SettingsPage';
import { recordPerf } from './lib/perf';
// 其他分頁按需載入，減少第一次開啟要解析的程式量
const RoundtablePage = lazy(() => import('./pages/RoundtablePage'));
const LocalModelsPage = lazy(() => import('./pages/LocalModelsPage'));
const BrowserPage = lazy(() => import('./pages/BrowserPage'));
const RecordsPage = lazy(() => import('./pages/RecordsPage'));
const SettingsPage = lazy(() => import('./pages/SettingsPage'));
const BuildPage = lazy(() => import('./pages/BuildPage'));
const CeoPage = lazy(() => import('./pages/CeoPage'));
import { Icon, type IconName } from './components/icons';
import { hydrateChat } from './lib/chatStore';
import { hydrateCeo, useCeoState } from './lib/ceoStore';
import { useDragOrder } from './lib/useDragOrder';
import { initLocale, t, useLocale } from './lib/i18n';
import { loadEntitlement, toStatus, type Entitlement, type ProStatus } from './lib/entitle';
import { handleAppBack } from './lib/backHandler';
import { DEFAULT_SETTINGS, loadKeys, loadSettings, saveKeys, saveSettings, type AppSettings, type KeyEntry } from './lib/store';
import { recordDiag } from './lib/diagnostics';
import { VIDEO_GEN_ENABLED } from './lib/features';
import { initScheduleRuntime } from './lib/scheduleRuntime';
import { maybeAutoUploadSync } from './lib/encryptedSync';
import { syncModels } from './lib/modelSync';
import { protectedIdsFor } from './lib/paidModelCore';
import { runModelVerification } from './lib/modelVerify';
import { loadVerifyStore } from './lib/modelVerifyCore';
import { pruneBrainOrder } from './lib/brainOrderCore';
import { cleanupLegacyDriveCredentials, migrateProjectMemoryToLongTerm } from './lib/legacyCleanup';

type Tab = 'chat' | 'ceo' | 'roundtable' | 'local' | 'browser' | 'records' | 'settings' | 'build';

const TABS: Array<{ id: Tab; key: string; icon: IconName }> = [
  { id: 'chat', key: 'tab_chat', icon: 'chat' },
  { id: 'ceo', key: 'tab_ceo', icon: 'ceo' },
  { id: 'roundtable', key: 'tab_roundtable', icon: 'roundtable' },
  { id: 'local', key: 'tab_local', icon: 'local' },
  { id: 'records', key: 'tab_records', icon: 'history' },
  { id: 'browser', key: 'tab_browser', icon: 'browser' },
  { id: 'build', key: 'tab_build', icon: 'build' },
  { id: 'settings', key: 'tab_settings', icon: 'settings' },
];

export default function App() {
  const [tab, setTab] = useState<Tab>('chat');
  const [keys, setKeys] = useState<KeyEntry[]>([]);
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [ent, setEnt] = useState<ProStatus | null>(null);
  const [ready, setReady] = useState(false);
  const [onboard, setOnboard] = useState(false);
  const [barOpen, setBarOpen] = useState(true);
  /** 從 CEO／編譯機跳去設定頁時要開的子分頁 */
  const [settingsInitialTab, setSettingsInitialTab] = useState<SetTab | null>(null);
  const barTimer = useRef<number | null>(null);
  const mainRef = useRef<HTMLDivElement>(null);
  const locale = useLocale();
  const ceoState = useCeoState();
  const visibleTabs = ent?.dev ? TABS : TABS.filter((b) => b.id !== 'build' && b.id !== 'ceo');
  // 用完整清單當 id 來源，免得權限還沒讀到時把隱藏的「編譯機」「CEO」位置洗掉
  const tabDrag = useDragOrder('tabs', TABS.map((b) => b.id));

  // 底部那一排分頁：每個分頁沒在用就自動收起，畫面留給內容。
  // 收起後最底部那一條細把手還在，點一下或往上滑就回來。
  const canCollapse = ready && !onboard;

  const armCollapse = useCallback(
    (delay = 4000) => {
      if (barTimer.current) window.clearTimeout(barTimer.current);
      barTimer.current = window.setTimeout(() => {
        if (!onboard) setBarOpen(false);
      }, delay);
    },
    [onboard],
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

  /** v0.50.70 一次性清理：刪掉舊 Google Drive 備份留在裝置上的連線憑證 */
  useEffect(() => {
    void cleanupLegacyDriveCredentials().catch(() => undefined);
    // v0.50.75 一次性遷移：專案記憶併入長期記憶（編輯 UI 已移除）
    void migrateProjectMemoryToLongTerm().catch(() => undefined);
  }, []);

  /** 回到前景或每分鐘重新讀一次資格：試用到期、付款剛好過期時不用重開 App 才生效 */
  useEffect(() => {
    let alive = true;
    const refreshEnt = () => {
      void loadEntitlement()
        .then((e) => {
          if (alive) setEnt(toStatus(e));
        })
        .catch(() => undefined);
    };
    const onVis = () => {
      if (document.visibilityState === 'visible') refreshEnt();
    };
    document.addEventListener('visibilitychange', onVis);
    const timer = window.setInterval(refreshEnt, 60000);
    return () => {
      alive = false;
      document.removeEventListener('visibilitychange', onVis);
      window.clearInterval(timer);
    };
  }, []);

  /** Android 返回鍵：先關浮層，再回上一個分頁，最後連按兩次才離開 App */
  const tabRef = useRef<Tab>('chat');
  const prevTabRef = useRef<Tab>('chat');
  useEffect(() => {
    if (tabRef.current !== tab) {
      prevTabRef.current = tabRef.current;
      tabRef.current = tab;
    }
  }, [tab]);
  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;
    const w = window as unknown as { __handleAppBack?: () => boolean };
    w.__handleAppBack = () => {
      if (handleAppBack()) return true;
      if (tabRef.current !== 'chat') {
        setTab(prevTabRef.current && prevTabRef.current !== tabRef.current ? prevTabRef.current : 'chat');
        return true;
      }
      return false;
    };
    return () => {
      delete w.__handleAppBack;
    };
  }, []);

  // 同步還原後重新讀金鑰／設定，避免舊 in-memory 狀態蓋回還原結果（v0.50.89）
  useEffect(() => {
    const onSyncApplied = () => {
      void Promise.all([loadKeys(), loadSettings()]).then(([k, s]) => {
        setKeys(k);
        setSettings(s);
      }).catch(() => undefined);
    };
    window.addEventListener('ai-company:sync-applied', onSyncApplied);
    return () => window.removeEventListener('ai-company:sync-applied', onSyncApplied);
  }, []);

  // 加密跨裝置同步自動上傳（v0.50.57）：每 30 秒檢查內容有沒有變，
  // 有開開關＋本次開啟填過同步密碼才會上傳，內部有節流；沒開就幾乎零成本
  useEffect(() => {
    const timer = window.setInterval(() => void maybeAutoUploadSync().catch(() => undefined), 30000);
    return () => window.clearInterval(timer);
  }, []);

  // 排程／提醒執行層（v0.50.52）：同步原生鬧鐘、浮現錯過的提醒與排程任務
  useEffect(() => {
    void initScheduleRuntime().catch(() => undefined);
    const onOpenTab = (e: Event) => {
      const detail = (e as CustomEvent<string>).detail;
      if (detail === 'ceo' || detail === 'chat' || detail === 'settings' || detail === 'local' || detail === 'records') setTab(detail);
    };
    window.addEventListener('ai-company:open-tab', onOpenTab);
    return () => window.removeEventListener('ai-company:open-tab', onOpenTab);
  }, []);

  useEffect(() => {
    void hydrateCeo().catch(() => undefined);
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
      recordPerf('冷啟動', typeof performance !== 'undefined' ? performance.now() : 0);
      // 模型自動迭代（v0.50.66）：開 App 時節流同步各 provider 模型清單，
      // 新模型自動加入隔離試用、消失的降權；不擋啟動，失敗保留內建清單。
      void (async () => {
        // 同步 → 驗證到期模型 → 重算菁英名單 → 修剪 brainOrder（v0.50.99）：
        // 清單跟著驗證結果走，舊清單裡的專家/不合格者在啟動時就被移除
        // （一次性遷移，之後每次同步/驗證都維持），不擋啟動、失敗保留現況。
        const protectedIds = protectedIdsFor(k, s.ceoCodingModel);
        const r1 = await syncModels(k, { protectedIds });
        let cur = r1.changed ? r1.keys : k;
        const v = await runModelVerification(cur, {});
        if (v.changed) cur = v.keys;
        const r2 = await syncModels(cur, { protectedIds });
        if (r2.changed) cur = r2.keys;
        if (cur !== k) {
          setKeys(cur);
          await saveKeys(cur, { mergeBase: k }).catch(() => undefined);
        }
        const pruned = pruneBrainOrder(s.brainOrder ?? [], cur, loadVerifyStore().byKey);
        if (pruned.changed) {
          const nextSettings = { ...s, brainOrder: pruned.order };
          setSettings(nextSettings);
          await saveSettings(nextSettings).catch(() => undefined);
          if (pruned.removed.length) {
            recordDiag({
              category: 'tool',
              source: 'brain-order-prune',
              message:
                `自動挑模型清單跟著驗證更新：已移除 ${pruned.removed.length} 顆不合資格（` +
                pruned.removed.slice(0, 8).map((x) => `${x.label}：${x.reason}`).join('、') +
                `），新加入 ${pruned.appended.length} 顆`,
              meta: { removed: pruned.removed.length, appended: pruned.appended.length },
            });
          }
        }
      })().catch(() => undefined);
    }).catch((e: unknown) => {
      // 穩定性：啟動讀取任一步失敗也不能白屏卡死——用預設設定先進 App，
      // 使用者至少能進設定頁檢查／重填；失敗原因進診斷紀錄。
      recordDiag({
        category: 'unknown',
        source: 'App.hydrate',
        message: '啟動讀取失敗，已用預設設定進入：' + (e instanceof Error ? e.message : String(e)),
      });
      setSettings((prev) => prev ?? { ...DEFAULT_SETTINGS });
      setReady(true);
    });
  }, []);

  // 所有分頁共用同一個捲動容器：非對話類的分頁切過來時要從頂端看起
  //（聊天與 CEO 頁由各自的 useStickToBottom 捲到最新訊息）
  useEffect(() => {
    if (tab === 'chat' || tab === 'ceo') return;
    mainRef.current?.scrollTo({ top: 0 });
  }, [tab]);

  function onEntitlement(e: Entitlement): void {
    setEnt(toStatus(e));
  }

  function openGithubSettings(): void {
    setSettingsInitialTab('github');
    setTab('settings');
    armCollapse();
  }

  // 換語言時把 <html lang> 一起換掉，系統選字與斷行才會跟著
  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  // 介面主題與字級：主題寫在 <html data-theme>，字級寫進 --fs 讓主要文字一起縮放
  useEffect(() => {
    const root = document.documentElement;
    const theme = settings?.theme ?? 'system';
    if (theme === 'light' || theme === 'dark') root.dataset.theme = theme;
    else delete root.dataset.theme;
    root.style.setProperty('--fs', String(settings?.fontScale ?? 1));
  }, [settings?.theme, settings?.fontScale]);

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
      <div className="app-main" ref={mainRef}>
        <Suspense fallback={<div className="page muted">{t('br_loading')}</div>}>
        {!ready || !settings ? null : tab === 'chat' ? (
          <ChatPage
            keys={keys}
            settings={settings}
            pro={ent?.pro ?? true}
            dev={!!ent?.dev && VIDEO_GEN_ENABLED}
          />
        ) : tab === 'ceo' ? (
          <CeoPage keys={keys} settings={settings} />
        ) : tab === 'roundtable' ? (
          <RoundtablePage
            keys={keys}
            pro={ent?.pro ?? true}
            onNeedPro={() => {
              setSettingsInitialTab('sub');
              setTab('settings');
            }}
          />
        ) : tab === 'local' ? (
          <LocalModelsPage
            pro={ent?.pro ?? true}
            onNeedPro={() => {
              setSettingsInitialTab('sub');
              setTab('settings');
            }}
            dev={!!ent?.dev && VIDEO_GEN_ENABLED}
          />
        ) : tab === 'browser' ? (
          <BrowserPage />
        ) : tab === 'records' ? (
          <RecordsPage />
        ) : tab === 'build' ? (
          <BuildPage onOpenSettings={openGithubSettings} />
        ) : (
          <SettingsPage
            keys={keys}
            onChange={onKeys}
            settings={settings}
            onSettings={onSettings}
            ent={ent}
            onEnt={onEntitlement}
            initialTab={settingsInitialTab || undefined}
            onTabApplied={() => setSettingsInitialTab(null)}
          />
        )}
        </Suspense>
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
      <nav aria-label={t('tab_nav')} className={'tabbar' + tabDrag.dragClass} {...tabDrag.bind}>
        {visibleTabs.map((b) => (
          <button
            key={b.id}
            data-drag-id={b.id}
            style={tabDrag.styleFor(b.id)}
            className={tab === b.id ? 'active' : ''}
            aria-current={tab === b.id ? 'page' : undefined}
            ref={(el) => {
              if (el && tab === b.id) el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
            }}
            onClick={() => {
              setTab(b.id);
              armCollapse();
            }}
          >
            <span className="ico" style={{ position: 'relative' }}>
              <Icon name={b.icon} size={26} />
              {b.id === 'ceo' && (ceoState.busy || ceoState.unread) ? (
                <span className={'tab-dot' + (ceoState.busy ? ' busy' : ' unread')} />
              ) : null}
            </span>
            <span>{t(b.key)}</span>
          </button>
        ))}
      </nav>
    </div>
  );
}

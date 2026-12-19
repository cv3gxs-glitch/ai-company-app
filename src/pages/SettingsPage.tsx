import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Browser } from '@capacitor/browser';
import { Preferences } from '@capacitor/preferences';
import { isNative, LocalModel } from '../lib/native';
import { apkUninstallNotice, downloadAndInstallApk } from '../lib/apk';
import {
  grantPaid,
  loadEntitlement,
  unlockDev,
  type Entitlement,
  type ProStatus,
} from '../lib/entitle';
import { checkAppUpdate, type AppRelease } from '../lib/updates';
import {
  PROVIDER_PRESETS,
  cloudflareBaseUrl,
  isCodingOnlyKey,
  keyPurposes,
  keyVision,
  keyImage,
  loadFinmind,
  newKeyEntry,
  saveFinmind,
  saveKeys,
  saveSettings,
  type AppSettings,
  type KeyEntry,
  type ProviderId,
} from '../lib/store';
import { brainList } from '../lib/brains';
import { classifyWithMemories, type BrainTierReasonCode } from '../lib/brainTierCore';
import { entryGroupKey, canonicalProviderId } from '../lib/keyDedupeCore';
import { classifyDiscoveredModel } from '../lib/paidModelCore';
import { copyText } from '../lib/save';
import { testKey } from '../lib/llm';
import { clearPerf, perfSummary } from '../lib/perf';
import { clearDiag, diagSummary, exportDiagJson, listDiag } from '../lib/diagnostics';
import { listTaskRecords } from '../lib/taskMachine';
import { artifactSummary, listArtifacts } from '../lib/artifactBus';
import { LOCALES, setLocale, t, useLocale, type Locale } from '../lib/i18n';
import { Icon, type IconName } from '../components/icons';
import GitHubSettingsCard from '../components/GitHubSettingsCard';
import {
  addModelRule,
  formatOneModelMemory,
  listModelMemories,
  modelMemoryKey,
  removeModelRule,
  resetModelMemories,
  setModelMaxRequestTokens,
  type ModelMemory,
} from '../lib/modelMemory';
import { resetCeoAutoCursor } from '../lib/ceoStore';
import { showCeoBrowser } from '../lib/ceoBrowser';
import { loadWebAiStats, showWebAiSite } from '../lib/webAiAsk';
import { expectedLatencyMs, successRate } from '../lib/webAiCore';
import { batteryGuidanceState } from '../lib/webAiBgCore';
import { listSchedules, removeSchedule } from '../lib/scheduleStore';
import {
  hasNativeAlarms,
  openExactAlarmSettings,
  requestSchedulePermissions,
  scheduleNativeStatus,
} from '../lib/scheduleNative';
import {
  BRIEFING_KINDS,
  loadBriefingConfigs,
  saveBriefingConfig,
  type BriefingConfig,
  type BriefingKind,
} from '../lib/briefing';
import {
  loadNightlyConfig,
  loadNightlyReport,
  runNightlyConsolidation,
  saveNightlyConfig,
  type NightlyConfig,
} from '../lib/nightly';
import {
  createGoal,
  listGoals,
  removeGoal,
  updateGoal,
  type GoalStatus,
} from '../lib/goalStore';
import {
  calendarPermissionStatus,
  openCalendarAppSettings,
  requestCalendarPermission,
  type CalendarPermission,
} from '../lib/calendar';
import {
  clearMemoryEntries,
  completeCommitment,
  listMemoryEntries,
  removeMemoryEntry,
} from '../lib/memoryProfile';
import { clearSkills, listSkills, removeSkill } from '../lib/skillStore';
import {
  clearPhoneNotifications,
  listPhoneNotifications,
  loadNotificationConfig,
  notificationStatus,
  openNotificationAccessSettings,
  saveNotificationConfig,
  syncNotificationConfig,
  type NotificationConfig,
  type NotificationStatus,
  type PhoneNotification,
} from '../lib/notifications';
import {
  loadGmailCredentials,
  saveGmailCredentials,
  testGmailConnection,
} from '../lib/gmail';
import {
  CLOUD_SCRIPT_WORKFLOW_PATH,
  CLOUD_SCRIPT_WORKFLOW_YAML,
  loadCloudScriptRepo,
  provisionCloudScript,
  parseRepoSlug,
  saveCloudScriptRepo,
} from '../lib/cloudScript';
import {
  SYNC_MIN_PASSPHRASE,
  clearStoredPassphrase,
  clearSyncSetup,
  hasStoredPassphrase,
  downloadSync,
  loadSyncBackupMeta,
  loadSyncConfig,
  restoreSyncBackup,
  saveSyncConfig,
  setSessionPassphrase,
  uploadSync,
  validateSyncPath,
  type RestoreMode,
  type SyncConfig,
} from '../lib/encryptedSync';
import { loadKeys } from '../lib/store';
import { splitSeries } from '../lib/modelSeriesCore';
import { loadModelSyncState, syncModels, type ModelSyncState } from '../lib/modelSync';
import { protectedIdsFor } from '../lib/paidModelCore';
import { loadVerifyStore, runModelVerification, summarizeVerify, verifyRecordFor } from '../lib/modelVerify';
import { pruneBrainOrder, providerRosterCounts } from '../lib/brainOrderCore';
import { eligibleGeneralKeys, eligibleKeysForPurpose, modelDisplayLabel } from '../lib/modelEligibilityCore';
import { verifyGateOf, verifyKeyOf } from '../lib/modelVerifyCore';
import { recordDiag } from '../lib/diagnostics';
import {
  clearCautionNotes,
  deleteCautionNote,
  listHealthRecords,
  loadCautionNotes,
  loadHealthStore,
  refreshCautionNotes,
  runCapabilityProbes,
} from '../lib/failureLearning';
import {
  loadProviderPassword,
  loadRegistry,
  loadScoutConfig,
  registerProvider,
  runScout,
  saveScoutConfig,
  updateCandidateStatus,
  type ProviderCandidate,
  type ScoutConfig,
} from '../lib/providerScout';

interface Props {
  keys: KeyEntry[];
  onChange: (keys: KeyEntry[]) => void;
  settings: AppSettings;
  onSettings: (s: AppSettings) => void;
  /** 使用權狀態（試用、付費、解鎖） */
  ent: ProStatus | null;
  onEnt: (e: Entitlement) => void;
  /** 從編譯機或 CEO 頁跳過來時指定要開的分頁 */
  initialTab?: SetTab;
  onTabApplied?: () => void;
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
  { id: 'cloudflare', label: 'Cloudflare' },
  { id: 'openrouter', label: 'OpenRouter' },
  { id: 'custom', label: 'Custom' },
];

const CLOUDFLARE_MODELS = [
  '@cf/openai/gpt-oss-20b',
  '@cf/openai/gpt-oss-120b',
  '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
];

export type SetTab = 'sub' | 'ai' | 'chat' | 'app' | 'ceo' | 'github';
const SETTINGS_TAB_KEY = 'settings_tab_v1';

/** 對話頁工具列每一顆按鈕的用途（跟 ChatPage 的順序一致；開發者專用的四顆不列） */
const TOOL_GUIDE: Array<{ icon: IconName; title: string; desc: string }> = [
  { icon: 'attach', title: 'guide_t1', desc: 'guide_d1' },
  { icon: 'mic', title: 'guide_t2', desc: 'guide_d2' },
  { icon: 'speaker', title: 'guide_t3', desc: 'guide_d3' },
  { icon: 'ocr', title: 'guide_t4', desc: 'guide_d4' },
  { icon: 'rag', title: 'guide_t5', desc: 'guide_d5' },
  { icon: 'genCloud', title: 'guide_t6', desc: 'guide_d6' },
  { icon: 'genLocal', title: 'guide_t7', desc: 'guide_d7' },
  { icon: 'upscale', title: 'guide_t8', desc: 'guide_d8' },
  { icon: 'searchImage', title: 'guide_t9', desc: 'guide_d9' },
  { icon: 'globe', title: 'guide_t10', desc: 'guide_d10' },
  { icon: 'trash', title: 'guide_t11', desc: 'guide_d11' },
];

const CEO_CARD_OPEN_KEY = 'settings_ceo_open_v1';

/** CEO 分頁的摺疊卡片（v0.50.60）：標題列＋chevron，預設收起（第一張展開），
 *  開合狀態記在 localStorage。內容收起時不渲染，狀態都在父層不會遺失。 */
function SettingsCard({
  title,
  open,
  onToggle,
  children,
}: {
  title: string;
  open: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  return (
    <div className="card">
      <button
        type="button"
        className="settings-card-head"
        aria-expanded={open}
        onClick={onToggle}
      >
        <span className="settings-card-title">{title}</span>
        <span className={'settings-card-chevron' + (open ? ' open' : '')} aria-hidden="true">
          ▾
        </span>
      </button>
      {open ? <div className="settings-card-body">{children}</div> : null}
    </div>
  );
}

/** 卡片內的進階摺疊區（v0.50.70）：不常用的欄位收起來，主卡只留狀態與主要動作 */
function AdvancedSection({
  open,
  onToggle,
  children,
}: {
  open: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  return (
    <div style={{ marginTop: 12, borderTop: '1px solid var(--border)', paddingTop: 4 }}>
      <button
        type="button"
        className="settings-card-head"
        aria-expanded={open}
        onClick={onToggle}
      >
        <span className="settings-card-title" style={{ fontSize: 14 }}>{t('advanced_title')}</span>
        <span className={'settings-card-chevron' + (open ? ' open' : '')} aria-hidden="true">
          ▾
        </span>
      </button>
      {open ? <div>{children}</div> : null}
    </div>
  );
}

export default function SettingsPage({ keys, onChange, settings, onSettings, ent, onEnt, initialTab, onTabApplied }: Props) {
  const locale = useLocale();
  /** 設定頁分六頁，記住上次看的那一頁 */
  const [tab, setTab] = useState<SetTab>('ai');
  /** CEO 分頁每張卡的開合（記在 localStorage；第一次來只展開第一張） */
  const [ceoOpen, setCeoOpen] = useState<Record<string, boolean>>(() => {
    const known = new Set(['ai-adv','behavior','brain-tier','brief','cloud','cloud-adv','gmail','goal','guide','mem','nightly','notif','perf-diag','provider-scout','sched','scout-adv','scout-dismissed','skill','sync','sync-adv']);
    try {
      const raw = localStorage.getItem(CEO_CARD_OPEN_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Record<string, boolean>;
        if (parsed && typeof parsed === 'object') {
          return Object.fromEntries(Object.entries(parsed).filter(([k]) => known.has(k)));
        }
      }
    } catch {
      /* 讀不到就用預設 */
    }
    return { behavior: true };
  });
  function toggleCeoCard(id: string) {
    setCeoOpen((prev) => {
      const next = { ...prev, [id]: !prev[id] };
      try {
        localStorage.setItem(CEO_CARD_OPEN_KEY, JSON.stringify(next));
      } catch {
        /* 存不下就算了 */
      }
      return next;
    });
  }

  const tabPickedRef = useRef(false);
  useEffect(() => {
    if (initialTab) {
      tabPickedRef.current = true;
      setTab(initialTab);
      void Preferences.set({ key: SETTINGS_TAB_KEY, value: initialTab });
      onTabApplied?.();
      return;
    }
    void Preferences.get({ key: SETTINGS_TAB_KEY }).then(({ value }) => {
      if (tabPickedRef.current) return; // 使用者已先選了，不要被晚到的儲存值蓋掉
      if (
        value === 'sub' ||
        value === 'ai' ||
        value === 'chat' ||
        value === 'app' ||
        value === 'ceo' ||
        value === 'github'
      ) {
        setTab(value);
      } else if (value === 'guide') {
        // v0.50.70：說明併入 App 分頁，舊的儲存值導到 App
        setTab('app');
      }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialTab]);

  function pickTab(next: SetTab) {
    tabPickedRef.current = true;
    setTab(next);
    void Preferences.set({ key: SETTINGS_TAB_KEY, value: next });
  }

  const [buying, setBuying] = useState('');
  const [subMsg, setSubMsg] = useState('');
  const [restoreNo, setRestoreNo] = useState('');
  const [unlockOpen, setUnlockOpen] = useState(false);
  const [unlockCode, setUnlockCode] = useState('');
  const [unlockMsg, setUnlockMsg] = useState('');
  const versionTaps = useRef(0);
  const versionTimer = useRef<number | null>(null);
  const [modelMems, setModelMems] = useState<ModelMemory[]>([]);
  const [memRuleDraft, setMemRuleDraft] = useState<Record<string, string>>({});
  const [memLimitDraft, setMemLimitDraft] = useState<Record<string, string>>({});
  const [memRuleEdit, setMemRuleEdit] = useState<{ keyId: string; old: string; text: string } | null>(null);
  const [memConfirm, setMemConfirm] = useState('');

  async function refreshModelMems() {
    try {
      setModelMems(await listModelMemories());
    } catch {
      setModelMems([]);
    }
  }

  useEffect(() => {
    void refreshModelMems();
  }, []);

  async function addMemRuleFor(k: KeyEntry) {
    const text = (memRuleDraft[k.id] || '').trim();
    if (!text) return;
    await addModelRule(k, text);
    setMemRuleDraft((prev) => ({ ...prev, [k.id]: '' }));
    await refreshModelMems();
  }

  async function removeMemRuleFor(k: KeyEntry, rule: string) {
    await removeModelRule(k, rule);
    await refreshModelMems();
  }

  async function saveMemRuleEdit() {
    if (!memRuleEdit) return;
    const k = keys.find((x) => x.id === memRuleEdit.keyId);
    const next = memRuleEdit.text.trim();
    if (k && next) {
      if (next !== memRuleEdit.old) {
        await removeModelRule(k, memRuleEdit.old);
        await addModelRule(k, next);
      }
    }
    setMemRuleEdit(null);
    await refreshModelMems();
  }

  async function saveMemLimitFor(k: KeyEntry) {
    const raw = (memLimitDraft[k.id] ?? '').replace(/,/g, '').trim();
    let limit: number | null = null;
    if (raw !== '') {
      const n = Number(raw);
      if (!Number.isFinite(n) || n <= 0) return;
      limit = Math.round(n);
    }
    await setModelMaxRequestTokens(k, limit);
    setMemLimitDraft((prev) => ({ ...prev, [k.id]: '' }));
    await refreshModelMems();
  }

  async function resetOneModelMem(k: KeyEntry) {
    await resetModelMemories(modelMemoryKey(k));
    setMemConfirm('');
    await refreshModelMems();
  }

  async function clearAllModelMems() {
    await resetModelMemories();
    setMemConfirm('');
    await refreshModelMems();
  }

  /** 版本號連按七下才出現解鎖框（一般使用者不會誤觸） */
  function tapVersion() {
    versionTaps.current += 1;
    if (versionTimer.current) window.clearTimeout(versionTimer.current);
    versionTimer.current = window.setTimeout(() => {
      versionTaps.current = 0;
    }, 1200);
    if (versionTaps.current >= 7) {
      versionTaps.current = 0;
      setUnlockOpen(true);
      setUnlockMsg('');
    }
  }

  async function doUnlock() {
    try {
      const ok = await unlockDev(unlockCode);
      if (!ok) {
        setUnlockMsg(t('dev_bad'));
        return;
      }
      const e = await loadEntitlement();
      onEnt(e);
      setUnlockOpen(false);
      setUnlockCode('');
      setUnlockMsg(t('dev_ok'));
    } catch {
      setUnlockMsg(t('dev_bad'));
    }
  }

  async function buy(plan: 'month' | 'year') {
    if (!isNative()) {
      setSubMsg(t('sub_app_only'));
      return;
    }
    setBuying(plan);
    setSubMsg('');
    try {
      const r = await LocalModel.newebpayPay({ plan });
      if (!r.paid) {
        setSubMsg(r.message || t('sub_not_paid'));
        return;
      }
      const e = await grantPaid(r.plan || plan, r.days || (plan === 'year' ? 365 : 30), r.orderNo);
      onEnt(e);
      setSubMsg(t('sub_ok', { d: String(r.days || (plan === 'year' ? 365 : 30)) }) + ' · ' + (r.orderNo || ''));
    } catch (e) {
      setSubMsg(e instanceof Error ? e.message : t('sub_fail'));
    } finally {
      setBuying('');
    }
  }

  async function restore() {
    if (!isNative()) {
      setSubMsg(t('sub_app_only'));
      return;
    }
    const no = restoreNo.trim().toUpperCase();
    if (!no) {
      setSubMsg(t('sub_restore_ph'));
      return;
    }
    setSubMsg('');
    try {
      const r = await LocalModel.newebpayQuery({ orderNo: no });
      if (!r.paid) {
        setSubMsg(r.message || t('sub_not_paid'));
        return;
      }
      const e = await grantPaid(r.plan, r.days, r.orderNo);
      onEnt(e);
      setSubMsg(t('sub_restored'));
    } catch (e) {
      setSubMsg(e instanceof Error ? e.message : t('sub_fail'));
    }
  }
  const [editing, setEditing] = useState<string | null>(null);
  /** 模型卡開合（v0.50.66）：provider 群組與每顆模型都可摺疊、預設收起、記住狀態 */
  const [modelOpen, setModelOpen] = useState<Record<string, boolean>>(() => {
    try {
      const raw = localStorage.getItem('settings_model_open_v1');
      if (raw) return JSON.parse(raw) as Record<string, boolean>;
    } catch { /* 用預設 */ }
    return {};
  });
  function toggleModelCard(id: string) {
    setModelOpen((prev) => {
      const next = { ...prev, [id]: !prev[id] };
      try { localStorage.setItem('settings_model_open_v1', JSON.stringify(next)); } catch { /* ignore */ }
      return next;
    });
  }
  useEffect(() => {
    setModelOpen((prev) => {
      const valid = new Set<string>();
      for (const k of keys) {
        valid.add('prov:' + canonicalProviderId(k.provider));
        valid.add('paid:' + canonicalProviderId(k.provider));
        valid.add('older:' + canonicalProviderId(k.provider));
        valid.add('reserve:' + canonicalProviderId(k.provider));
        valid.add('key:' + k.id);
        valid.add('adv:' + k.id);
      }
      const next = Object.fromEntries(Object.entries(prev).filter(([id]) => valid.has(id)));
      return Object.keys(next).length === Object.keys(prev).length ? prev : next;
    });
  }, [keys]);
  function openModelCard(id: string) {
    setModelOpen((prev) => {
      if (prev[id]) return prev;
      const next = { ...prev, [id]: true };
      try { localStorage.setItem('settings_model_open_v1', JSON.stringify(next)); } catch { /* ignore */ }
      return next;
    });
  }
  const [syncState, setSyncState] = useState<ModelSyncState>(() => loadModelSyncState());
  const [modelSyncBusy, setModelSyncBusy] = useState(false);
  /** 模型能力健康探測（v0.50.79）＋失敗學習注意事項 */
  const [healthBusy, setHealthBusy] = useState(false);
  const [healthMsg, setHealthMsg] = useState('');
  const [healthVersion, setHealthVersion] = useState(0);
  const [learnVersion, setLearnVersion] = useState(0);
  async function runHealthProbe() {
    if (healthBusy) return;
    setHealthBusy(true);
    setHealthMsg('');
    try {
      const r = await runCapabilityProbes(keys, {
        force: true,
        protectedIds: protectedIdsFor(keys, settings.ceoCodingModel),
      });
      if (r.changed) await persist(r.keys, keys);
      setHealthMsg(t('health_done', { n: String(r.probed), m: String(r.inconclusive) }));
    } catch (e) {
      setHealthMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setHealthBusy(false);
      setHealthVersion((v) => v + 1);
    }
  }
  /**
   * 驗證/同步後清單跟上（v0.50.99）：重算菁英名單（節流同步只重分類）
   * ＋修剪 brainOrder（移除專家/不合格、新驗證通過 append），回傳移除數。
   */
  async function refreshListAfterVerify(baseKeys: KeyEntry[]): Promise<{ keys: KeyEntry[]; removed: number }> {
    const r = await syncModels(baseKeys, {
      protectedIds: protectedIdsFor(baseKeys, settings.ceoCodingModel),
    });
    const nextKeys = r.changed ? r.keys : baseKeys;
    if (r.changed) await persist(nextKeys, baseKeys);
    const pruned = pruneBrainOrder(settings.brainOrder ?? [], nextKeys, loadVerifyStore().byKey);
    if (pruned.changed) {
      await patchSettings({ brainOrder: pruned.order });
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
    return { keys: nextKeys, removed: pruned.removed.length };
  }
  async function runModelSync() {
    if (modelSyncBusy) return;
    setModelSyncBusy(true);
    try {
      const r = await syncModels(keys, {
        force: true,
        protectedIds: protectedIdsFor(keys, settings.ceoCodingModel),
      });
      if (r.changed) await persist(r.keys, keys);
      setSyncState(loadModelSyncState());
      // 同步後自動驗證新/未驗證模型（v0.50.98，節流）
      const v = await runModelVerification(r.changed ? r.keys : keys, {});
      if (v.changed) await persist(v.keys, r.changed ? r.keys : keys);
      await refreshListAfterVerify(v.keys);
      setVerifyVersion((x) => x + 1);
    } catch { /* 同步失敗保留現況 */ } finally {
      setModelSyncBusy(false);
    }
  }
  /** 免費模型實測驗證（v0.50.98） */
  const [verifyBusy, setVerifyBusy] = useState(false);
  const [verifyMsg, setVerifyMsg] = useState('');
  const [verifyVersion, setVerifyVersion] = useState(0);
  async function runVerifyAll() {
    if (verifyBusy) return;
    setVerifyBusy(true);
    setVerifyMsg('');
    try {
      const r = await runModelVerification(keys, {
        force: true,
        onProgress: (done, total, line) =>
          setVerifyMsg(t('model_verify_progress', { done: String(done), total: String(total), label: line.label || line.model })),
      });
      if (r.changed) await persist(r.keys, keys);
      const refreshed = await refreshListAfterVerify(r.keys);
      setVerifyMsg(
        t('model_verify_summary', {
          v: String(r.summary.verified), p: String(r.summary.paid), i: String(r.summary.incompatible),
          t: String(r.summary.timeout), a: String(r.summary.auth), u: String(r.summary.unverified),
        }) + (refreshed.removed ? ' · ' + t('model_verify_pruned', { n: String(refreshed.removed) }) : ''),
      );
    } catch (e) {
      setVerifyMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setVerifyBusy(false);
      setVerifyVersion((v) => v + 1);
    }
  }
  /** 免費 API 偵察員（v0.50.67） */
  const [scoutCfg, setScoutCfg] = useState<ScoutConfig>(() => loadScoutConfig());
  const [scoutList, setScoutList] = useState<ProviderCandidate[]>(() => loadRegistry());
  const [scoutBusy, setScoutBusy] = useState('');
  const [scoutMsg, setScoutMsg] = useState('');
  const [scoutPasswords, setScoutPasswords] = useState<Record<string, string>>({});
  function patchScoutCfg(patch: Partial<ScoutConfig>) {
    setScoutCfg(saveScoutConfig({ ...loadScoutConfig(), ...patch }));
    setSchedVersion((v) => v + 1);
  }
  async function runScoutNow() {
    if (scoutBusy) return;
    setScoutBusy('scout');
    setScoutMsg('');
    try {
      const r = await runScout({ stage: (text) => setScoutMsg(text) });
      setScoutList(loadRegistry());
      setScoutCfg(loadScoutConfig());
      setScoutMsg(
        r.added.length
          ? '找到 ' + r.added.length + ' 家新的：' + r.added.map((c) => c.name).join('、')
          : '這次沒有新的候選（之前找到的都已處理或略過）。',
      );
    } catch (e) {
      setScoutMsg('搜尋失敗：' + (e instanceof Error ? e.message : String(e)));
    } finally {
      setScoutBusy('');
    }
  }
  async function applyCandidate(c: ProviderCandidate) {
    if (scoutBusy) return;
    setScoutBusy(c.id);
    setScoutMsg('');
    try {
      const r = await registerProvider(c.id, { stage: (text) => setScoutMsg(text) });
      if (r.keys) await persist(r.keys, keys);
      setScoutList(loadRegistry());
      setScoutMsg(r.text);
    } catch (e) {
      setScoutList(loadRegistry());
      setScoutMsg('申請失敗：' + (e instanceof Error ? e.message : String(e)));
    } finally {
      setScoutBusy('');
    }
  }
  const [testing, setTesting] = useState('');
  const [testResult, setTestResult] = useState<Record<string, string>>({});
  /** 哪些金鑰欄位目前顯示明文（眼睛按鈕切換） */
  const [shownKeys, setShownKeys] = useState<Record<string, boolean>>({});
  /** 剛按下複製的那一筆（顯示「已複製」） */
  const [copiedKey, setCopiedKey] = useState('');
  const [versionText, setVersionText] = useState('');
  const [perfVersion, setPerfVersion] = useState(0);
  const [diagVersion, setDiagVersion] = useState(0);
  const [diagMsg, setDiagMsg] = useState('');
  const [diagManual, setDiagManual] = useState('');
  const [diagConfirm, setDiagConfirm] = useState(false);
  const [schedVersion, setSchedVersion] = useState(0);
  // 網頁版 AI 背景執行電池白名單狀態（v0.50.96）：null=讀不到
  const [webAiBgIgnoring, setWebAiBgIgnoring] = useState<boolean | null>(null);
  const [schedPerm, setSchedPerm] = useState<{ exactAlarm: boolean; notifications: boolean } | null>(null);
  const [briefCfgs, setBriefCfgs] = useState<Record<BriefingKind, BriefingConfig>>(() =>
    loadBriefingConfigs(),
  );
  const [nightlyCfg, setNightlyCfg] = useState<NightlyConfig>(() => loadNightlyConfig());
  const [nightlyBusy, setNightlyBusy] = useState(false);
  const [nightlyMsg, setNightlyMsg] = useState('');
  const [goalVersion, setGoalVersion] = useState(0);
  const [goalDraft, setGoalDraft] = useState('');
  const [calPerm, setCalPerm] = useState<CalendarPermission | null>(null);
  const [memVersion, setMemVersion] = useState(0);
  const [profileMemConfirm, setProfileMemConfirm] = useState(false);
  const [skillVersion, setSkillVersion] = useState(0);
  const [skillClearConfirm, setSkillClearConfirm] = useState(false);
  const [cloudRepoDraft, setCloudRepoDraft] = useState('');
  const [cloudMsg, setCloudMsg] = useState('');
  const [cloudBusy, setCloudBusy] = useState(false);
  const [cloudCopied, setCloudCopied] = useState(false);
  const [syncCfg, setSyncCfg] = useState<SyncConfig>(() => loadSyncConfig());
  const [syncRepoDraft, setSyncRepoDraft] = useState(() => loadSyncConfig().repo);
  const [syncPathDraft, setSyncPathDraft] = useState(() => loadSyncConfig().path);
  const [syncPass, setSyncPass] = useState('');
  const [syncPassConfirm, setSyncPassConfirm] = useState('');
  const [syncMsg, setSyncMsg] = useState('');
  const [syncBusy, setSyncBusy] = useState(false);
  const [syncClearConfirm, setSyncClearConfirm] = useState(false);
  const [syncPassStored, setSyncPassStored] = useState(false);
  const [syncPassClearConfirm, setSyncPassClearConfirm] = useState(false);
  useEffect(() => {
    void hasStoredPassphrase().then(setSyncPassStored);
  }, []);
  const [syncVersion, setSyncVersion] = useState(0);
  const [restoreMode, setRestoreMode] = useState<RestoreMode>('merge');
  const [overwriteConfirm, setOverwriteConfirm] = useState(false);
  const [notifCfg, setNotifCfg] = useState<NotificationConfig>(() => loadNotificationConfig());
  const [notifStatus, setNotifStatus] = useState<NotificationStatus | null>(null);
  const [notifRecent, setNotifRecent] = useState<PhoneNotification[]>([]);
  const [notifKeywordDraft, setNotifKeywordDraft] = useState('');
  const [notifAppDraft, setNotifAppDraft] = useState('');
  const [notifClearConfirm, setNotifClearConfirm] = useState(false);
  const [gmailEmail, setGmailEmail] = useState('');
  const [gmailPassword, setGmailPassword] = useState('');
  const [gmailMsg, setGmailMsg] = useState('');
  const [gmailBusy, setGmailBusy] = useState(false);
  const [latest, setLatest] = useState<AppRelease | null>(null);
  const [checking, setChecking] = useState(false);
  const [updateMsg, setUpdateMsg] = useState('');
  const [apkBusy, setApkBusy] = useState(false);
  const [apkPct, setApkPct] = useState(-1);
  const [apkMsg, setApkMsg] = useState('');
  const [apkFail, setApkFail] = useState(false);
  /** 「＋ 新增金鑰」按下去才列出 11 家，平常不佔版面 */
  const [addOpen, setAddOpen] = useState(false);
  const [finmind, setFinmind] = useState('');
  const [finmindMsg, setFinmindMsg] = useState('');
  const [finmindBusy, setFinmindBusy] = useState(false);

  useEffect(() => {
    if (!isNative()) return;
    void LocalModel.appVersion()
      .then((v) => setVersionText(v.versionName || String(v.versionCode)))
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    if (!isNative()) return;
    void LocalModel.videoBgStatus()
      .then((r) => setWebAiBgIgnoring(!!r.ignoring))
      .catch(() => setWebAiBgIgnoring(null));
  }, []);

  useEffect(() => {
    void loadFinmind().then((v) => setFinmind(v));
  }, []);

  useEffect(() => {
    void loadCloudScriptRepo().then((v) => setCloudRepoDraft(v));
  }, []);

  useEffect(() => {
    void scheduleNativeStatus().then(setSchedPerm);
  }, [schedVersion]);

  useEffect(() => {
    void calendarPermissionStatus().then(setCalPerm);
  }, [schedVersion]);

  useEffect(() => {
    void syncNotificationConfig();
    void notificationStatus().then(setNotifStatus);
    void listPhoneNotifications().then((r) => setNotifRecent(r.items.slice(0, 10)));
  }, [tab]);

  const gmailDirtyRef = useRef(false);
  useEffect(() => {
    void loadGmailCredentials().then((c) => {
      if (gmailDirtyRef.current) return;
      setGmailEmail(c.email);
      setGmailPassword(c.appPassword);
    });
  }, []);

  /** 同步設定存檔（repo／路徑／開關）；密碼另外只進 session 記憶體 */
  function persistSyncCfg(patch: Partial<SyncConfig>): SyncConfig {
    const next = saveSyncConfig({ ...loadSyncConfig(), ...patch });
    setSyncCfg(next);
    return next;
  }

  /** 同步完成後把各卡片的狀態重新讀一遍（簡報／夜間／通知／目標等可能被還原改掉） */
  function refreshAfterSync() {
    setBriefCfgs(loadBriefingConfigs());
    setNightlyCfg(loadNightlyConfig());
    setNotifCfg(loadNotificationConfig());
    void loadCloudScriptRepo().then((v) => setCloudRepoDraft(v));
    void loadKeys().then((k) => onChange(k));
    if (!gmailDirtyRef.current) {
      void loadGmailCredentials().then((c) => {
        setGmailEmail(c.email);
        setGmailPassword(c.appPassword);
      });
    }
    setGoalVersion((v) => v + 1);
    setMemVersion((v) => v + 1);
    setSkillVersion((v) => v + 1);
    setSchedVersion((v) => v + 1);
    setSyncCfg(loadSyncConfig());
    setSyncVersion((v) => v + 1);
  }

  function runSync(direction: 'upload' | 'download') {
    if (syncPass && syncPass.length < SYNC_MIN_PASSPHRASE) {
      setSyncMsg(t('sync_pass_short', { n: SYNC_MIN_PASSPHRASE }));
      return;
    }
    if (syncPass && syncPassConfirm && syncPass !== syncPassConfirm) {
      setSyncMsg(t('sync_pass_mismatch'));
      return;
    }
    const repo = syncRepoDraft.trim();
    if (repo && !parseRepoSlug(repo)) {
      setSyncMsg(t('sync_repo_invalid'));
      return;
    }
    try {
      validateSyncPath(syncPathDraft);
    } catch (e) {
      setSyncMsg(e instanceof Error ? e.message : String(e));
      return;
    }
    if (syncPass) { setSessionPassphrase(syncPass); setSyncPassStored(true); }
    persistSyncCfg({ repo, path: syncPathDraft.trim() });
    setSyncBusy(true);
    setSyncMsg(t('sync_busy'));
    void (direction === 'upload' ? uploadSync() : downloadSync(restoreMode))
      .then((r) => {
        const vars = {
          repo: r.repo,
          m: r.counts.memory,
          g: r.counts.goals,
          s: r.counts.skills,
          r: r.counts.schedules,
          k: r.counts.keys,
        };
        const sizeText =
          r.sizeBytes >= 1024 * 1024
            ? (r.sizeBytes / 1024 / 1024).toFixed(1) + ' MB'
            : Math.max(1, Math.round(r.sizeBytes / 1024)) + ' KB';
        setSyncMsg(
          t(direction === 'upload' ? 'sync_done_upload' : 'sync_done_download', vars) +
            '\n' +
            t('backup_done_extra', { p: r.prefsCount, size: sizeText }) +
            (r.sizeWarn ? '\n' + t('backup_size_warn', { size: sizeText, n: r.strippedMedia }) : '') +
            '\n' + t(r.backupSaved ? 'sync_backup_saved' : 'sync_backup_not_saved') +
            (r.repoPublic ? '\n' + t('sync_public_warn') : ''),
        );
        setOverwriteConfirm(false);
        refreshAfterSync();
      })
      .catch((e: unknown) =>
        setSyncMsg(
          (e instanceof Error ? e.message : String(e)) +
            (loadSyncBackupMeta() ? '\n' + t('sync_rollback_offer') : ''),
        ),
      )
      .finally(() => setSyncBusy(false));
  }

  function patchNotifCfg(next: NotificationConfig) {
    setNotifCfg(saveNotificationConfig(next));
  }

  async function saveGmail() {
    try {
      const saved = await saveGmailCredentials({ email: gmailEmail, appPassword: gmailPassword });
      setGmailEmail(saved.email);
      setGmailPassword(saved.appPassword);
      gmailDirtyRef.current = false;
      setGmailMsg(t('gmail_saved'));
    } catch (e) {
      setGmailMsg(e instanceof Error ? e.message : String(e));
    }
  }

  async function testGmail() {
    setGmailBusy(true);
    setGmailMsg('');
    try {
      const saved = await saveGmailCredentials({ email: gmailEmail, appPassword: gmailPassword });
      setGmailEmail(saved.email);
      setGmailPassword(saved.appPassword);
      gmailDirtyRef.current = false;
      const r = await testGmailConnection(saved);
      setGmailMsg(r.message);
    } catch (e) {
      setGmailMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setGmailBusy(false);
    }
  }

  async function testFinmind() {
    setFinmindBusy(true);
    setFinmindMsg('');
    try {
      await saveFinmind(finmind);
      if (!isNative()) {
        setFinmindMsg(t('set_finmind_ok'));
        return;
      }
      const r = await LocalModel.finmindTest({ token: finmind });
      setFinmindMsg(t('set_finmind_ok') + ' · ' + String(r.rows) + ' rows');
    } catch (e) {
      setFinmindMsg(t('set_finmind_bad', { m: e instanceof Error ? e.message : String(e) }));
    } finally {
      setFinmindBusy(false);
    }
  }

  async function checkUpdate() {
    if (!isNative()) return;
    setChecking(true);
    setUpdateMsg('');
    setApkMsg('');
    setApkFail(false);
    try {
      const v = await LocalModel.appVersion();
      const r = await checkAppUpdate(Number(v.versionCode));
      if (r.error) {
        setLatest(null);
        setUpdateMsg(t('check_update_failed', { m: r.error }));
        return;
      }
      if (r.stale) {
        setLatest(null);
        setUpdateMsg(
          t('update_stale', {
            v: r.latest?.versionName || String(r.latest?.versionCode || ''),
          }),
        );
        return;
      }
      setLatest(r.hasUpdate ? r.latest : null);
      if (!r.hasUpdate) setUpdateMsg(t('is_latest'));
    } catch (e) {
      setUpdateMsg(t('check_update_failed', { m: e instanceof Error ? e.message : t('unknown') }));
    } finally {
      setChecking(false);
    }
  }

  async function installUpdate() {
    if (!latest || apkBusy) return;
    if (!isNative()) {
      void Browser.open({ url: latest.apkUrl });
      return;
    }
    setApkBusy(true);
    setApkPct(-1);
    setApkMsg('');
    setApkFail(false);
    try {
      const r = await downloadAndInstallApk(latest.apkUrl, setApkPct);
      if (r.needPermission) {
        setApkMsg(t('update_need_permission'));
        return;
      }
      if (r.needUninstall) {
        setApkMsg(apkUninstallNotice(r));
        return;
      }
      if (!r.ok) {
        setApkMsg(t('update_failed', { m: r.error || '' }));
        setApkFail(true);
      }
    } catch (e) {
      setApkMsg(t('update_failed', { m: e instanceof Error ? e.message : String(e) }));
      setApkFail(true);
    } finally {
      setApkBusy(false);
    }
  }

  async function persist(next: KeyEntry[], mergeBase?: KeyEntry[]) {
    onChange(next);
    // 背景結果（同步/探測/偵察）帶 mergeBase：存檔時合併最新狀態，不蓋掉並發新增
    await saveKeys(next, mergeBase ? { mergeBase } : { mergeBase: keys });
  }

  async function patchSettings(patch: Partial<AppSettings>) {
    const next = { ...settings, ...patch };
    onSettings(next);
    await saveSettings(next);
  }

  /** 找手機上已填好的 Cohere 金鑰（新增「Cohere 寫程式」時自動沿用、不用重貼） */
  function existingCohereKey(): string {
    const src = keys.find((k) => k.provider === 'cohere' && k.apiKey.trim());
    return src ? src.apiKey : '';
  }

  async function addKey(provider: ProviderId) {
    const entry = newKeyEntry(provider);
    if (provider === 'cohereCode') {
      const key = existingCohereKey();
      if (key) entry.apiKey = key;
    }
    await persist([...keys, entry]);
    setEditing(entry.id);
    openModelCard('prov:' + canonicalProviderId(provider));
    openModelCard('key:' + entry.id);
    window.setTimeout(() => {
      document.getElementById('key-card-' + entry.id)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      document.getElementById('key-api-' + entry.id)?.focus();
    }, 80);
  }

  async function copyKey(entry: KeyEntry) {
    if (!entry.apiKey) return;
    try {
      await copyText(entry.apiKey);
      setCopiedKey(entry.id);
      window.setTimeout(() => setCopiedKey((v) => (v === entry.id ? '' : v)), 1500);
    } catch {
      setTestResult((r) => ({ ...r, [entry.id]: t('copy_failed') }));
    }
  }

  async function removeKey(id: string) {
    await persist(keys.filter((k) => k.id !== id));
    if (editing === id) setEditing(null);
  }

  async function updateKey(id: string, patch: Partial<KeyEntry>) {
    const target = keys.find((k) => k.id === id);
    if (!target) return;
    const targetGroup = entryGroupKey(target);
    const modelChanged =
      (patch.model !== undefined && patch.model !== target.model) ||
      (patch.provider !== undefined && patch.provider !== target.provider) ||
      (patch.baseUrl !== undefined && patch.baseUrl !== target.baseUrl);
    await persist(
      keys.map((k) => {
        if (k.id === id) {
          let next = { ...k, ...patch };
          if (modelChanged) {
            // 手動改模型/供應商/端點：清掉舊付費判定重新判，vision 改由新 model id 推導
            const verdict = classifyDiscoveredModel(next.provider, next.model);
            // 已知付費才隔離；free 清除；unknown（custom 無證據）手動填的照使用者選擇
            const isolate =
              verdict.verdict === 'paid'
                ? true
                : verdict.verdict === 'free' || patch.manualModel
                  ? false
                  : next.paidIsolated;
            next = {
              ...next,
              vision: patch.vision !== undefined ? patch.vision : undefined,
              paidIsolated: isolate,
              paidReason: isolate ? verdict.reason : undefined,
              paidWarning: undefined,
              roster: isolate ? undefined : next.roster,
              rosterReason: isolate ? undefined : next.rosterReason,
            };
          }
          return next;
        }
        // 同一組（canonical provider＋端點＋金鑰）的自動條目共用連線資訊：
        // 改金鑰/端點/帳號一起更新；不同帳號/端點不誤傳
        if (k.autoManaged && entryGroupKey(k) === targetGroup) {
          const shared: Partial<KeyEntry> = {};
          if (patch.apiKey !== undefined) shared.apiKey = patch.apiKey;
          if (patch.baseUrl !== undefined) shared.baseUrl = patch.baseUrl;
          if (patch.accountId !== undefined) shared.accountId = patch.accountId;
          if (Object.keys(shared).length) return { ...k, ...shared };
        }
        return k;
      }),
    );
  }

  const brains = useMemo(() => brainList(keys, settings), [keys, settings]);
  // 大腦分層（v0.50.95）：清單與理由，口徑與 CEO 路由共用 classifyWithMemories
  const brainTierRows = useMemo(() => {
    const verdicts = classifyWithMemories(keys, settings.brainPinnedIds ?? [], modelMems);
    return keys
      .filter((k) => keyPurposes(k).length > 0)
      .map((k) => ({ key: k, verdict: verdicts.get(k.id)! }))
      .filter((r) => r.verdict)
      .sort((a, b) =>
        Number(b.verdict.tier === 'brain') - Number(a.verdict.tier === 'brain') ||
        b.verdict.score - a.verdict.score);
  }, [keys, settings.brainPinnedIds, modelMems]);
  const brainReasonText = (code: BrainTierReasonCode): string => {
    switch (code) {
      case 'pinned': return t('brain_reason_pinned');
      case 'specialist': return t('brain_reason_specialist');
      case 'paid': return t('brain_reason_paid');
      case 'nontext': return t('brain_reason_nontext');
      case 'health': return t('brain_reason_health');
      case 'history': return t('brain_reason_history');
      case 'capability': return t('brain_reason_capability');
      case 'unverified': return t('brain_reason_unverified');
      case 'reserve': return t('brain_reason_reserve');
      case 'older-series': return t('brain_reason_older');
      case 'duplicate': return t('brain_reason_duplicate');
      default: return t('brain_reason_below');
    }
  };
  function toggleBrainPin(id: string) {
    const cur = settings.brainPinnedIds ?? [];
    void patchSettings({
      brainPinnedIds: cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id],
    });
  }
  function moveBrain(id: string, dir: -1 | 1) {
    const ids = brains.map((b) => b.id);
    const i = ids.indexOf(id);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= ids.length) return;
    const next = [...ids];
    [next[i], next[j]] = [next[j], next[i]];
    void patchSettings({ brainOrder: next });
  }

  async function runTest(entry: KeyEntry) {
    setTesting(entry.id);
    setTestResult((r) => ({ ...r, [entry.id]: t('testing') }));
    try {
      const reply = await testKey(entry);
      setTestResult((r) => ({ ...r, [entry.id]: t('test_ok', { r: reply }) }));
    } catch (e) {
      setTestResult((r) => ({
        ...r,
        [entry.id]: t('test_fail', { r: e instanceof Error ? e.message : t('unknown') }),
      }));
    } finally {
      setTesting('');
    }
  }

  return (
    <div className="page settings-page">
      <div className="card">
        <div className="row wrap">
          <button aria-pressed={tab === 'sub'} className={tab === 'sub' ? 'primary small' : 'ghost small'} onClick={() => pickTab('sub')}>
            {t('set_tab_sub')}
          </button>
          <button aria-pressed={tab === 'ai'} className={tab === 'ai' ? 'primary small' : 'ghost small'} onClick={() => pickTab('ai')}>
            {t('set_tab_ai')}
          </button>
          <button aria-pressed={tab === 'chat'} className={tab === 'chat' ? 'primary small' : 'ghost small'} onClick={() => pickTab('chat')}>
            {t('set_tab_chat')}
          </button>
          <button aria-pressed={tab === 'app'} className={tab === 'app' ? 'primary small' : 'ghost small'} onClick={() => pickTab('app')}>
            {t('set_tab_app')}
          </button>
          <button aria-pressed={tab === 'ceo'} className={tab === 'ceo' ? 'primary small' : 'ghost small'} onClick={() => pickTab('ceo')}>
            {t('set_tab_ceo')}
          </button>
          <button aria-pressed={tab === 'github'} className={tab === 'github' ? 'primary small' : 'ghost small'} onClick={() => pickTab('github')}>
            {t('set_tab_github')}
          </button>
        </div>
        <div className="muted" style={{ marginTop: 8 }}>
          {ent?.dev
            ? t('sub_dev')
            : ent?.inTrial
              ? t('sub_trial', { d: String(ent.daysLeft) })
              : ent?.pro
                ? t('sub_paid', { d: String(ent.daysLeft) })
                : t('sub_expired')}
        </div>
      </div>

      {tab === 'github' ? (
        <>
          <GitHubSettingsCard />
        </>
      ) : null}

      {tab === 'ceo' ? (
      <>
      <SettingsCard title={t('ceo_behavior_title')} open={!!ceoOpen['behavior']} onToggle={() => toggleCeoCard('behavior')}>
        <div style={{ fontWeight: 600 }}>{t('ceo_brain_title')}</div>
        <p className="muted" style={{ marginTop: 4 }}>{t('ceo_brain_hint')}</p>
        <div className="row" style={{ alignItems: 'center', marginTop: 10 }}>
          <div className="grow">
            <div style={{ fontWeight: 600 }}>{t('ceo_roundtable_title')}</div>
            <p className="muted" style={{ marginTop: 4 }}>{t('ceo_roundtable_hint')}</p>
          </div>
          <input
            type="checkbox"
            checked={settings.ceoPlanningRoundtable !== false}
            onChange={(e) => void patchSettings({ ceoPlanningRoundtable: e.target.checked })}
          />
        </div>
        <div className="row" style={{ alignItems: 'center', marginTop: 10 }}>
          <div className="grow" style={{ minWidth: 0 }}>
            <div style={{ fontWeight: 600 }}>{t('ceo_verifier_title')}</div>
            <p className="muted" style={{ marginTop: 4 }}>{t('ceo_verifier_hint')}</p>
          </div>
          <input
            type="checkbox"
            checked={settings.ceoVerifierEnabled !== false}
            onChange={(e) => void patchSettings({ ceoVerifierEnabled: e.target.checked })}
          />
        </div>
        <div style={{ fontWeight: 600, marginTop: 16 }}>{t('ceo_browser_title')}</div>
        <div className="row" style={{ alignItems: 'center', marginTop: 4 }}>
          <div className="grow" style={{ minWidth: 0 }}>
            <div style={{ fontWeight: 600 }}>{t('ceo_browser_toggle')}</div>
            <p className="muted" style={{ marginTop: 4 }}>{t('ceo_browser_hint')}</p>
          </div>
          <input
            type="checkbox"
            checked={settings.ceoBrowserEnabled !== false}
            onChange={(e) => void patchSettings({ ceoBrowserEnabled: e.target.checked })}
          />
        </div>
        <button
          className="ghost small"
          style={{ marginTop: 10 }}
          onClick={() => void showCeoBrowser()}
        >
          {t('ceo_browser_open')}
        </button>
        <div style={{ fontWeight: 600, marginTop: 16 }}>{t('ceo_webai_title')}</div>
        <div className="row" style={{ alignItems: 'center', marginTop: 4 }}>
          <div className="grow" style={{ minWidth: 0 }}>
            <div style={{ fontWeight: 600 }}>{t('ceo_webai_toggle')}</div>
            <p className="muted" style={{ marginTop: 4 }}>{t('ceo_webai_hint')}</p>
          </div>
          <input
            type="checkbox"
            checked={settings.ceoWebAiEnabled !== false}
            onChange={(e) => void patchSettings({ ceoWebAiEnabled: e.target.checked })}
          />
        </div>
        {(() => {
          const stats = loadWebAiStats();
          const line = (name: string, st: typeof stats.chatgpt) =>
            name + '：' + (st.calls
              ? t('ceo_webai_stats', {
                  calls: st.calls,
                  rate: Math.round(successRate(st) * 100),
                  secs: Math.round(expectedLatencyMs(st) / 1000),
                })
              : t('ceo_webai_stats_none'));
          return (
            <p className="muted" style={{ marginTop: 6, fontSize: 13 }}>
              {line('ChatGPT', stats.chatgpt)}
              <br />
              {line('Gemini', stats.gemini)}
            </p>
          );
        })()}
        <div className="row" style={{ marginTop: 10, gap: 8, flexWrap: 'wrap' }}>
          <button className="ghost small" onClick={() => void showWebAiSite('chatgpt')}>
            {t('ceo_webai_login_chatgpt')}
          </button>
          <button className="ghost small" onClick={() => void showWebAiSite('gemini')}>
            {t('ceo_webai_login_gemini')}
          </button>
        </div>
        <div style={{ fontWeight: 600, marginTop: 16 }}>{t('ceo_webai_bg_title')}</div>
        <p className="muted" style={{ marginTop: 4 }}>{t('ceo_webai_bg_hint')}</p>
        {(() => {
          const guidance = batteryGuidanceState(webAiBgIgnoring);
          return (
            <div className="row" style={{ alignItems: 'center', marginTop: 8, gap: 8 }}>
              <span className="grow" style={{ minWidth: 0, fontSize: 13 }}>
                {guidance === 'allowed'
                  ? t('ceo_webai_bg_allowed')
                  : guidance === 'restricted'
                    ? t('ceo_webai_bg_restricted')
                    : t('ceo_webai_bg_unknown')}
              </span>
              {guidance !== 'allowed' ? (
                <button
                  className="ghost small"
                  onClick={() => {
                    void LocalModel.videoBgRequest()
                      .catch(() => undefined)
                      .then(() =>
                        LocalModel.videoBgStatus()
                          .then((r) => setWebAiBgIgnoring(!!r.ignoring))
                          .catch(() => undefined),
                      );
                  }}
                >
                  {t('ceo_webai_bg_allow')}
                </button>
              ) : null}
            </div>
          );
        })()}
      </SettingsCard>
      <SettingsCard title={t('sched_title')} open={!!ceoOpen['sched']} onToggle={() => toggleCeoCard('sched')}>
        <p className="muted">{t('sched_note')}</p>
        {!hasNativeAlarms() ? (
          <p className="muted" style={{ marginTop: 6, fontSize: 13 }}>{t('sched_no_native')}</p>
        ) : schedPerm && (!schedPerm.exactAlarm || !schedPerm.notifications) ? (
          <div style={{ marginTop: 6 }}>
            <p className="muted" style={{ fontSize: 13 }}>{t('sched_perm_note')}</p>
            {!schedPerm.exactAlarm ? (
              <button className="ghost small" style={{ marginTop: 6 }} onClick={() => void openExactAlarmSettings()}>
                {t('sched_open_exact')}
              </button>
            ) : null}
          </div>
        ) : null}
        {(() => {
          void schedVersion;
          const list = listSchedules().filter((r) => !r.builtin);
          if (!list.length) return <div className="muted" style={{ marginTop: 6 }}>{t('sched_empty')}</div>;
          const hhmm = (h: number, m: number) =>
            String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0');
          return (
            <div style={{ marginTop: 6 }}>
              {list.map((r) => {
                const rec = r.recurrence;
                const when =
                  rec.type === 'once'
                    ? t('sched_once') + ' ' + new Date(rec.at).toLocaleString()
                    : rec.type === 'daily'
                      ? t('sched_every_day', { time: hhmm(rec.hour, rec.minute) })
                      : t('sched_every_week', { day: t('wd_' + rec.weekday), time: hhmm(rec.hour, rec.minute) });
                return (
                  <div key={r.id} className="row" style={{ alignItems: 'center', marginTop: 6, gap: 6 }}>
                    <div className="grow" style={{ fontSize: 15 }}>
                      <div>
                        [{t(r.kind === 'task' ? 'sched_kind_task' : 'sched_kind_reminder')}] {r.title}
                      </div>
                      <div className="muted" style={{ fontSize: 13 }}>
                        {when}
                        {' · '}
                        {r.enabled && r.nextFireAt
                          ? t('sched_next', { time: new Date(r.nextFireAt).toLocaleString() })
                          : t('sched_disabled')}
                      </div>
                    </div>
                    <button
                      className="danger small"
                      onClick={() => {
                        removeSchedule(r.id);
                        setSchedVersion((v) => v + 1);
                      }}
                    >
                      {t('sched_delete')}
                    </button>
                  </div>
                );
              })}
            </div>
          );
        })()}
      </SettingsCard>
      <SettingsCard title={t('brief_title')} open={!!ceoOpen['brief']} onToggle={() => toggleCeoCard('brief')}>
        <p className="muted">{t('brief_note')}</p>
        {BRIEFING_KINDS.map((kind) => {
          const cfg = briefCfgs[kind];
          return (
            <div key={kind} className="row time-row" style={{ marginTop: 8, gap: 8, alignItems: 'center' }}>
              <div className="grow">{t('brief_enable_' + kind)}</div>
              <input
                type="time"
                value={
                  String(cfg.hour).padStart(2, '0') + ':' + String(cfg.minute).padStart(2, '0')
                }
                onChange={(e) => {
                  const m = e.target.value.match(/^(\d{1,2}):(\d{2})$/);
                  if (!m) return;
                  const next = saveBriefingConfig(
                    { ...cfg, hour: Number(m[1]), minute: Number(m[2]) },
                    kind,
                  );
                  setBriefCfgs((prev) => ({ ...prev, [kind]: next }));
                  setSchedVersion((v) => v + 1);
                }}
              />
              <input
                type="checkbox"
                checked={cfg.enabled}
                onChange={(e) => {
                  const next = saveBriefingConfig({ ...cfg, enabled: e.target.checked }, kind);
                  setBriefCfgs((prev) => ({ ...prev, [kind]: next }));
                  setSchedVersion((v) => v + 1);
                  if (next.enabled) {
                    // 開簡報順便要通知與行事曆權限（不給也能跑，只是少了通知／行事曆段落）
                    void requestSchedulePermissions();
                    void requestCalendarPermission().then(setCalPerm);
                  }
                }}
              />
            </div>
          );
        })}
        <p className="muted" style={{ marginTop: 8, fontSize: 13 }}>{t('cal_note')}</p>
        {calPerm && !calPerm.supported ? (
          <p className="muted" style={{ marginTop: 6, fontSize: 13 }}>{t('cal_unsupported')}</p>
        ) : calPerm && calPerm.read && calPerm.write ? (
          <p className="muted" style={{ marginTop: 6, fontSize: 13 }}>{t('cal_granted')}</p>
        ) : calPerm ? (
          <div style={{ marginTop: 6 }}>
            <p className="muted" style={{ fontSize: 13 }}>{t('cal_denied')}</p>
            <div className="row" style={{ marginTop: 6, gap: 6 }}>
              <button
                className="ghost small"
                onClick={() => void requestCalendarPermission().then(setCalPerm)}
              >
                {t('cal_request')}
              </button>
              <button className="ghost small" onClick={() => void openCalendarAppSettings()}>
                {t('cal_open_settings')}
              </button>
            </div>
          </div>
        ) : null}
      </SettingsCard>
      <SettingsCard title={t('nightly_title')} open={!!ceoOpen['nightly']} onToggle={() => toggleCeoCard('nightly')}>
        <p className="muted">{t('nightly_note')}</p>
        <div className="row time-row" style={{ marginTop: 8, gap: 8, alignItems: 'center' }}>
          <div className="grow">{t('nightly_enable')}</div>
          <input
            type="time"
            value={
              String(nightlyCfg.hour).padStart(2, '0') +
              ':' +
              String(nightlyCfg.minute).padStart(2, '0')
            }
            onChange={(e) => {
              const m = e.target.value.match(/^(\d{1,2}):(\d{2})$/);
              if (!m) return;
              setNightlyCfg(
                saveNightlyConfig({ ...nightlyCfg, hour: Number(m[1]), minute: Number(m[2]) }),
              );
              setSchedVersion((v) => v + 1);
            }}
          />
          <input
            type="checkbox"
            checked={nightlyCfg.enabled}
            onChange={(e) => {
              setNightlyCfg(saveNightlyConfig({ ...nightlyCfg, enabled: e.target.checked }));
              setSchedVersion((v) => v + 1);
              if (e.target.checked) void requestSchedulePermissions();
            }}
          />
        </div>
        <p className="muted" style={{ marginTop: 6, fontSize: 13 }}>
          {nightlyCfg.lastRunAt
            ? t('nightly_last', { time: new Date(nightlyCfg.lastRunAt).toLocaleString() })
            : t('nightly_never')}
        </p>
        <div className="row" style={{ marginTop: 6, gap: 6 }}>
          <button
            className="ghost small"
            disabled={nightlyBusy}
            onClick={() => {
              setNightlyBusy(true);
              setNightlyMsg('');
              void runNightlyConsolidation(Date.now(), false, true)
                .then((report) => {
                  setNightlyCfg(loadNightlyConfig());
                  setNightlyMsg(report ? t('nightly_done') : t('nightly_skipped'));
                  setMemVersion((v) => v + 1);
                })
                .catch(() => setNightlyMsg(t('nightly_fail')))
                .finally(() => setNightlyBusy(false));
            }}
          >
            {nightlyBusy ? t('nightly_running') : t('nightly_run_now')}
          </button>
        </div>
        {nightlyMsg ? (
          <p className="muted" style={{ marginTop: 6, fontSize: 13 }}>{nightlyMsg}</p>
        ) : null}
        {(() => {
          void nightlyCfg.lastRunAt;
          const report = loadNightlyReport();
          if (!report) return null;
          return (
            <details style={{ marginTop: 8 }}>
              <summary style={{ fontSize: 13 }}>
                {t('nightly_report', { time: new Date(report.at).toLocaleString() })}
              </summary>
              <pre
                style={{
                  whiteSpace: 'pre-wrap',
                  fontSize: 13,
                  marginTop: 6,
                  fontFamily: 'inherit',
                }}
              >
                {report.text}
              </pre>
            </details>
          );
        })()}
      </SettingsCard>
      <SettingsCard title={t('mem_title')} open={!!ceoOpen['mem']} onToggle={() => toggleCeoCard('mem')}>
        <p className="muted">{t('mem_note')}</p>
        {(() => {
          void memVersion;
          const list = listMemoryEntries();
          if (!list.length) return <div className="muted" style={{ marginTop: 6 }}>{t('mem_empty')}</div>;
          return (
            <div style={{ marginTop: 6 }}>
              {list.slice(0, 60).map((e) => (
                <div key={e.id} className="row" style={{ alignItems: 'center', marginTop: 6, gap: 6 }}>
                  <div className="grow" style={{ fontSize: 15 }}>
                    <div>
                      [{t('mem_cat_' + e.category)}] {e.subject}：{e.text}
                      {e.status === 'done' ? '（' + t('mem_done') + '）' : ''}
                      {e.status === 'expired' ? '（' + t('mem_expired') + '）' : ''}
                    </div>
                    <div className="muted" style={{ fontSize: 13 }}>
                      {new Date(e.updatedAt).toLocaleString()}
                      {e.expiresAt ? ' · ' + new Date(e.expiresAt).toLocaleDateString() : ''}
                    </div>
                  </div>
                  {e.category === 'commitments' && e.status === 'active' ? (
                    <button
                      className="ghost small"
                      onClick={() => {
                        completeCommitment(e.id);
                        setMemVersion((v) => v + 1);
                      }}
                    >
                      {t('mem_complete')}
                    </button>
                  ) : null}
                  <button
                    className="danger small"
                    onClick={() => {
                      removeMemoryEntry(e.id);
                      setMemVersion((v) => v + 1);
                    }}
                  >
                    {t('mem_delete')}
                  </button>
                </div>
              ))}
            </div>
          );
        })()}
        <div className="row" style={{ marginTop: 8, gap: 6 }}>
          {profileMemConfirm ? (
            <>
              <span className="muted" style={{ fontSize: 13 }}>{t('mem_confirm_clear')}</span>
              <button
                className="danger small"
                onClick={() => {
                  clearMemoryEntries();
                  setProfileMemConfirm(false);
                  setMemVersion((v) => v + 1);
                }}
              >
                {t('mem_clear_yes')}
              </button>
              <button className="ghost small" onClick={() => setProfileMemConfirm(false)}>
                {t('cancel')}
              </button>
            </>
          ) : (
            <button className="ghost small" onClick={() => setProfileMemConfirm(true)}>
              {t('mem_clear')}
            </button>
          )}
        </div>
      </SettingsCard>
      <SettingsCard title={t('skill_title')} open={!!ceoOpen['skill']} onToggle={() => toggleCeoCard('skill')}>
        <p className="muted">{t('skill_note')}</p>
        {(() => {
          void skillVersion;
          const list = listSkills();
          if (!list.length) return <div className="muted" style={{ marginTop: 6 }}>{t('skill_empty')}</div>;
          return (
            <div style={{ marginTop: 6 }}>
              {list.slice(0, 60).map((sk) => (
                <div key={sk.id} className="row" style={{ alignItems: 'center', marginTop: 6, gap: 6 }}>
                  <div className="grow" style={{ fontSize: 15 }}>
                    <div>
                      {sk.name}
                      {sk.description ? '：' + sk.description : ''}
                    </div>
                    <div className="muted" style={{ fontSize: 13 }}>
                      {t('skill_usage', { n: String(sk.usageCount), steps: String(sk.steps.length) })}
                      {' · '}
                      {sk.lastUsedAt
                        ? t('skill_last_used', { d: new Date(sk.lastUsedAt).toLocaleString() })
                        : t('skill_never_used')}
                    </div>
                  </div>
                  <button
                    className="danger small"
                    onClick={() => {
                      removeSkill(sk.id);
                      setSkillVersion((v) => v + 1);
                    }}
                  >
                    {t('skill_delete')}
                  </button>
                </div>
              ))}
            </div>
          );
        })()}
        <div className="row" style={{ marginTop: 8, gap: 6 }}>
          {skillClearConfirm ? (
            <>
              <span className="muted" style={{ fontSize: 13 }}>{t('skill_confirm_clear')}</span>
              <button
                className="danger small"
                onClick={() => {
                  clearSkills();
                  setSkillClearConfirm(false);
                  setSkillVersion((v) => v + 1);
                }}
              >
                {t('skill_clear_yes')}
              </button>
              <button className="ghost small" onClick={() => setSkillClearConfirm(false)}>
                {t('cancel')}
              </button>
            </>
          ) : (
            <button className="ghost small" onClick={() => setSkillClearConfirm(true)}>
              {t('skill_clear')}
            </button>
          )}
        </div>
      </SettingsCard>
      <SettingsCard title={t('goal_title')} open={!!ceoOpen['goal']} onToggle={() => toggleCeoCard('goal')}>
        <p className="muted">{t('goal_note')}</p>
        <div className="row" style={{ marginTop: 8, gap: 6 }}>
          <input
            className="grow"
            value={goalDraft}
            placeholder={t('goal_add_ph')}
            onChange={(e) => setGoalDraft(e.target.value)}
          />
          <button
            className="ghost small"
            onClick={() => {
              if (!goalDraft.trim()) return;
              createGoal({ title: goalDraft.trim() });
              setGoalDraft('');
              setGoalVersion((v) => v + 1);
            }}
          >
            {t('goal_add')}
          </button>
        </div>
        {(() => {
          void goalVersion;
          const list = listGoals();
          if (!list.length) return <div className="muted" style={{ marginTop: 6 }}>{t('goal_empty')}</div>;
          const nextStatus: Record<GoalStatus, GoalStatus> = {
            active: 'done',
            done: 'active',
            paused: 'active',
          };
          return (
            <div style={{ marginTop: 6 }}>
              {list.map((g) => {
                const last = g.notes.length ? g.notes[g.notes.length - 1] : null;
                return (
                  <div key={g.id} className="row" style={{ alignItems: 'center', marginTop: 6, gap: 6 }}>
                    <div className="grow" style={{ fontSize: 15 }}>
                      <div>
                        [{t('goal_status_' + g.status)}] {g.title}
                      </div>
                      <div className="muted" style={{ fontSize: 13 }}>
                        {g.nextStep ? t('goal_next', { step: g.nextStep }) : ''}
                        {g.nextStep && last ? ' · ' : ''}
                        {last ? last.text : ''}
                        {!g.nextStep && !last
                          ? t('goal_updated', { time: new Date(g.updatedAt).toLocaleString() })
                          : ''}
                      </div>
                    </div>
                    {g.status === 'active' ? (
                      <button
                        className="ghost small"
                        onClick={() => {
                          updateGoal(g.id, { status: 'paused' });
                          setGoalVersion((v) => v + 1);
                        }}
                      >
                        {t('goal_pause')}
                      </button>
                    ) : null}
                    <button
                      className="ghost small"
                      onClick={() => {
                        updateGoal(g.id, { status: nextStatus[g.status] });
                        setGoalVersion((v) => v + 1);
                      }}
                    >
                      {t(g.status === 'active' ? 'goal_complete' : 'goal_reopen')}
                    </button>
                    <button
                      className="danger small"
                      onClick={() => {
                        removeGoal(g.id);
                        setGoalVersion((v) => v + 1);
                      }}
                    >
                      {t('goal_delete')}
                    </button>
                  </div>
                );
              })}
            </div>
          );
        })()}
      </SettingsCard>
      <SettingsCard title={t('notif_title')} open={!!ceoOpen['notif']} onToggle={() => toggleCeoCard('notif')}>
        <p className="muted">{t('notif_note')}</p>
        {notifStatus && !notifStatus.supported ? (
          <p className="muted" style={{ marginTop: 6, fontSize: 13 }}>{t('notif_unsupported')}</p>
        ) : (
          <>
            <p className="muted" style={{ marginTop: 6, fontSize: 13 }}>
              {notifStatus?.accessGranted ? t('notif_granted') : t('notif_denied')}
              {' · '}
              {t('notif_count', { n: String(notifStatus?.count ?? notifRecent.length) })}
            </p>
            {!notifStatus?.accessGranted ? (
              <button
                className="ghost small"
                style={{ marginTop: 6 }}
                onClick={() => void openNotificationAccessSettings()}
              >
                {t('notif_open_settings')}
              </button>
            ) : null}
            <div className="row" style={{ marginTop: 8 }}>
              <div className="grow">{t('notif_enable')}</div>
              <input
                type="checkbox"
                checked={notifCfg.enabled}
                onChange={(e) => patchNotifCfg({ ...notifCfg, enabled: e.target.checked })}
              />
            </div>
            <div style={{ marginTop: 10, fontSize: 15, fontWeight: 600 }}>{t('notif_rules_title')}</div>
            <p className="muted" style={{ fontSize: 13 }}>{t('notif_rules_note')}</p>
            <div className="row" style={{ marginTop: 6, gap: 6 }}>
              <input
                className="grow"
                value={notifKeywordDraft}
                placeholder={t('notif_keyword_ph')}
                onChange={(e) => setNotifKeywordDraft(e.target.value)}
              />
              <button
                className="ghost small"
                onClick={() => {
                  const v = notifKeywordDraft.trim();
                  if (!v) return;
                  patchNotifCfg({ ...notifCfg, keywords: [...notifCfg.keywords, v] });
                  setNotifKeywordDraft('');
                }}
              >
                {t('notif_add')}
              </button>
            </div>
            <div className="row" style={{ marginTop: 6, gap: 6 }}>
              <input
                className="grow"
                value={notifAppDraft}
                placeholder={t('notif_app_ph')}
                onChange={(e) => setNotifAppDraft(e.target.value)}
              />
              <button
                className="ghost small"
                onClick={() => {
                  const v = notifAppDraft.trim();
                  if (!v) return;
                  patchNotifCfg({ ...notifCfg, apps: [...notifCfg.apps, v] });
                  setNotifAppDraft('');
                }}
              >
                {t('notif_add')}
              </button>
            </div>
            {notifCfg.keywords.map((kw) => (
              <div key={'kw-' + kw} className="row" style={{ alignItems: 'center', marginTop: 6, gap: 6 }}>
                <div className="grow" style={{ fontSize: 15 }}>{kw}</div>
                <button
                  className="danger small"
                  onClick={() =>
                    patchNotifCfg({ ...notifCfg, keywords: notifCfg.keywords.filter((x) => x !== kw) })
                  }
                >
                  {t('sched_delete')}
                </button>
              </div>
            ))}
            {notifCfg.apps.map((app) => (
              <div key={'app-' + app} className="row" style={{ alignItems: 'center', marginTop: 6, gap: 6 }}>
                <div className="grow" style={{ fontSize: 15 }}>{app}</div>
                <button
                  className="danger small"
                  onClick={() =>
                    patchNotifCfg({ ...notifCfg, apps: notifCfg.apps.filter((x) => x !== app) })
                  }
                >
                  {t('sched_delete')}
                </button>
              </div>
            ))}
            <div style={{ marginTop: 10, fontSize: 15, fontWeight: 600 }}>{t('notif_recent')}</div>
            {notifRecent.length ? (
              notifRecent.map((it, i) => (
                <div key={it.postedAt + '-' + i} style={{ marginTop: 6, fontSize: 13 }}>
                  <div>
                    [{new Date(it.postedAt).toLocaleString()}] {it.appName}：{it.title}
                  </div>
                  {it.text ? (
                    <div className="muted" style={{ fontSize: 13 }}>{it.text}</div>
                  ) : null}
                </div>
              ))
            ) : (
              <div className="muted" style={{ marginTop: 6, fontSize: 13 }}>{t('notif_empty')}</div>
            )}
            <div className="row" style={{ marginTop: 8, gap: 6 }}>
              {notifClearConfirm ? (
                <>
                  <span className="muted" style={{ fontSize: 13 }}>{t('notif_confirm_clear')}</span>
                  <button
                    className="danger small"
                    onClick={() => {
                      void clearPhoneNotifications().then(() => {
                        setNotifRecent([]);
                        setNotifClearConfirm(false);
                        void notificationStatus().then(setNotifStatus);
                      });
                    }}
                  >
                    {t('notif_clear_yes')}
                  </button>
                  <button className="ghost small" onClick={() => setNotifClearConfirm(false)}>
                    {t('cancel')}
                  </button>
                </>
              ) : (
                <button className="ghost small" onClick={() => setNotifClearConfirm(true)}>
                  {t('notif_clear')}
                </button>
              )}
            </div>
            <p className="muted" style={{ marginTop: 8, fontSize: 13 }}>{t('notif_privacy')}</p>
          </>
        )}
      </SettingsCard>
      <SettingsCard title={t('gmail_title')} open={!!ceoOpen['gmail']} onToggle={() => toggleCeoCard('gmail')}>
        <p className="muted">{t('gmail_note')}</p>
        {!isNative() ? (
          <p className="muted" style={{ marginTop: 6, fontSize: 13 }}>{t('gmail_unsupported')}</p>
        ) : (
          <>
            <div className="muted" style={{ marginTop: 8, fontSize: 13 }}>{t('gmail_email_label')}</div>
            <input
              style={{ width: '100%', marginTop: 4 }}
              type="email"
              autoComplete="off"
              value={gmailEmail}
              placeholder="you@gmail.com"
              onChange={(e) => { gmailDirtyRef.current = true; setGmailEmail(e.target.value); }}
            />
            <div className="muted" style={{ marginTop: 8, fontSize: 13 }}>{t('gmail_password_label')}</div>
            <input
              style={{ width: '100%', marginTop: 4 }}
              type="password"
              autoComplete="off"
              value={gmailPassword}
              placeholder={t('gmail_password_ph')}
              onChange={(e) => { gmailDirtyRef.current = true; setGmailPassword(e.target.value); }}
            />
            <div className="row" style={{ marginTop: 8, gap: 6 }}>
              <button className="ghost small" onClick={() => void saveGmail()}>
                {t('gmail_save')}
              </button>
              <button className="primary small" disabled={gmailBusy} onClick={() => void testGmail()}>
                {gmailBusy ? t('gmail_testing') : t('gmail_test')}
              </button>
            </div>
            {gmailMsg ? (
              <p className="muted" style={{ marginTop: 6, fontSize: 13 }}>{gmailMsg}</p>
            ) : null}
            <p className="muted" style={{ marginTop: 8, fontSize: 13, whiteSpace: 'pre-line' }}>
              {t('gmail_setup_steps')}
            </p>
          </>
        )}
      </SettingsCard>
      <SettingsCard title={t('cloud_title')} open={!!ceoOpen['cloud']} onToggle={() => toggleCeoCard('cloud')}>
            <p className="muted">{t('cloud_note')}</p>
            <div className="muted" style={{ marginTop: 8, fontSize: 13, overflowWrap: 'anywhere' }}>
              {parseRepoSlug(cloudRepoDraft)
                ? t('cloud_status_repo', { repo: parseRepoSlug(cloudRepoDraft)!.slug })
                : t('cloud_status_unset')}
            </div>
            <div className="row wrap" style={{ marginTop: 8, gap: 6 }}>
              <button
                className="primary small"
                disabled={cloudBusy}
                onClick={() => {
                  setCloudBusy(true);
                  setCloudMsg(t('cloud_autoing'));
                  void provisionCloudScript({ stage: (text) => setCloudMsg(text) })
                    .then((r) => {
                      if (r.slug) setCloudRepoDraft(r.slug);
                      setCloudMsg([r.message, ...r.warnings].join('\n'));
                    })
                    .catch((e: unknown) =>
                      setCloudMsg(t('cloud_status_error', { m: e instanceof Error ? e.message : String(e) })),
                    )
                    .finally(() => setCloudBusy(false));
                }}
              >
                {cloudBusy ? t('cloud_autoing') : t('cloud_auto')}
              </button>
            </div>
            {cloudMsg ? (
              <div className="muted" style={{ marginTop: 8, fontSize: 13, whiteSpace: 'pre-line', overflowWrap: 'anywhere' }}>{cloudMsg}</div>
            ) : null}
            <AdvancedSection open={!!ceoOpen['cloud-adv']} onToggle={() => toggleCeoCard('cloud-adv')}>
              <div className="muted" style={{ margin: '8px 0 6px', fontSize: 13 }}>{t('cloud_repo_label')}</div>
              <div className="row" style={{ gap: 6 }}>
                <input
                  className="grow"
                  style={{ minWidth: 0 }}
                  value={cloudRepoDraft}
                  placeholder="owner/repo"
                  autoCapitalize="off"
                  autoCorrect="off"
                  onChange={(e) => setCloudRepoDraft(e.target.value)}
                />
                <button
                  className="ghost small"
                  disabled={cloudBusy}
                  onClick={() => {
                    const draft = cloudRepoDraft.trim();
                    if (draft && !parseRepoSlug(draft)) {
                      setCloudMsg(t('cloud_repo_invalid'));
                      return;
                    }
                    setCloudBusy(true);
                    void saveCloudScriptRepo(draft)
                      .then(() => setCloudMsg(t('cloud_repo_saved')))
                      .catch((e: unknown) => setCloudMsg(e instanceof Error ? e.message : String(e)))
                      .finally(() => setCloudBusy(false));
                  }}
                >
                  {t('cloud_repo_save')}
                </button>
              </div>
              {parseRepoSlug(cloudRepoDraft) ? (
                <div className="row" style={{ marginTop: 8 }}>
                  <a href={'https://github.com/' + parseRepoSlug(cloudRepoDraft)!.slug} target="_blank" rel="noreferrer">
                    {t('cloud_open_repo')}: {parseRepoSlug(cloudRepoDraft)!.slug}
                  </a>
                </div>
              ) : null}
              <div className="muted" style={{ marginTop: 12, fontSize: 13 }}>{t('cloud_manual_fallback')}</div>
              <div className="muted" style={{ marginTop: 4, fontSize: 13, whiteSpace: 'pre-line' }}>
                {t('cloud_setup_steps', { path: CLOUD_SCRIPT_WORKFLOW_PATH })}
              </div>
              <button
                className="ghost small"
                style={{ marginTop: 8 }}
                onClick={() => {
                  void copyText(CLOUD_SCRIPT_WORKFLOW_YAML).then(() => {
                    setCloudCopied(true);
                    window.setTimeout(() => setCloudCopied(false), 2000);
                  });
                }}
              >
                {cloudCopied ? t('cloud_copied') : t('cloud_copy_yaml')}
              </button>
            </AdvancedSection>
          </SettingsCard>
      <SettingsCard title={t('sync_title')} open={!!ceoOpen['sync']} onToggle={() => toggleCeoCard('sync')}>
            <p className="muted">{t('sync_note')}</p>
            <div className="muted" style={{ margin: '8px 0 6px', fontSize: 13 }}>{t('sync_repo_label')}</div>
            <input
              className="grow"
              style={{ width: '100%' }}
              value={syncRepoDraft}
              placeholder="owner/repo"
              autoCapitalize="off"
              autoCorrect="off"
              onChange={(e) => setSyncRepoDraft(e.target.value)}
            />
            <div className="muted" style={{ margin: '8px 0 6px', fontSize: 13 }}>{t('sync_pass_label')}</div>
            <input
              className="grow"
              style={{ width: '100%' }}
              type="password"
              value={syncPass}
              placeholder={t('sync_pass_ph')}
              autoCapitalize="off"
              autoCorrect="off"
              onChange={(e) => setSyncPass(e.target.value)}
            />
            <input
              className="grow"
              style={{ width: '100%', marginTop: 6 }}
              type="password"
              value={syncPassConfirm}
              placeholder={t('sync_pass_confirm')}
              autoCapitalize="off"
              autoCorrect="off"
              onChange={(e) => setSyncPassConfirm(e.target.value)}
            />
            <p className="muted" style={{ marginTop: 6, fontSize: 13 }}>
              {syncPassStored ? t('sync_pass_stored') : t('sync_pass_not_stored')}
            </p>
            {syncPassStored && !syncPassClearConfirm ? (
              <button
                className="ghost small"
                style={{ marginTop: 6 }}
                onClick={() => setSyncPassClearConfirm(true)}
              >
                {t('sync_pass_clear')}
              </button>
            ) : null}
            {syncPassClearConfirm ? (
              <div style={{ marginTop: 6 }}>
                <div className="muted" style={{ fontSize: 13 }}>{t('sync_pass_clear_note')}</div>
                <div className="row wrap" style={{ marginTop: 6, gap: 6 }}>
                  <button
                    className="danger small"
                    onClick={() => {
                      void clearStoredPassphrase().then(() => {
                        setSyncPassStored(false);
                        setSyncPassClearConfirm(false);
                        setSyncPass('');
                        setSyncPassConfirm('');
                        setSyncMsg(t('sync_pass_cleared'));
                      });
                    }}
                  >
                    {t('sync_pass_clear')}
                  </button>
                  <button className="ghost small" onClick={() => setSyncPassClearConfirm(false)}>
                    {t('cancel')}
                  </button>
                </div>
              </div>
            ) : null}
            <div className="row" style={{ marginTop: 8 }}>
              <div className="grow">{t('sync_auto')}</div>
              <input
                type="checkbox"
                checked={syncCfg.autoUpload}
                onChange={(e) => persistSyncCfg({ autoUpload: e.target.checked })}
              />
            </div>
            <p className="muted" style={{ marginTop: 4, fontSize: 13 }}>{t('sync_auto_note')}</p>
            <div className="row wrap" style={{ marginTop: 10, gap: 6 }}>
              <button
                className={restoreMode === 'merge' ? 'primary small' : 'ghost small'}
                onClick={() => { setRestoreMode('merge'); setOverwriteConfirm(false); }}
              >
                {t('backup_mode_merge')}
              </button>
              <button
                className={restoreMode === 'overwrite' ? 'primary small' : 'ghost small'}
                onClick={() => setRestoreMode('overwrite')}
              >
                {t('backup_mode_overwrite')}
              </button>
            </div>
            <p className="muted" style={{ marginTop: 4, fontSize: 13 }}>{t('backup_mode_hint')}</p>
            <div className="row wrap" style={{ marginTop: 10, gap: 6 }}>
              <button className="primary small" disabled={syncBusy} onClick={() => runSync('upload')}>
                {t('backup_now')}
              </button>
              {restoreMode === 'overwrite' && !overwriteConfirm ? (
                <button className="ghost small" disabled={syncBusy} onClick={() => setOverwriteConfirm(true)}>
                  {t('backup_restore')}
                </button>
              ) : restoreMode === 'overwrite' ? (
                <>
                  <span className="muted grow" style={{ fontSize: 13 }}>{t('backup_overwrite_confirm')}</span>
                  <button className="ghost small" disabled={syncBusy} onClick={() => runSync('download')}>
                    {t('backup_mode_overwrite')}
                  </button>
                  <button className="ghost small" onClick={() => setOverwriteConfirm(false)}>
                    {t('cancel')}
                  </button>
                </>
              ) : (
                <button className="ghost small" disabled={syncBusy} onClick={() => runSync('download')}>
                  {t('backup_restore')}
                </button>
              )}
              <button
                className="ghost small"
                disabled={syncBusy}
                onClick={() => {
                  const repo = syncRepoDraft.trim();
                  if (repo && !parseRepoSlug(repo)) {
                    setSyncMsg(t('sync_repo_invalid'));
                    return;
                  }
                  try {
                    validateSyncPath(syncPathDraft);
                  } catch (e) {
                    setSyncMsg(e instanceof Error ? e.message : String(e));
                    return;
                  }
                  if (syncPass) {
                    if (syncPass.length < SYNC_MIN_PASSPHRASE) {
                      setSyncMsg(t('sync_pass_short', { n: SYNC_MIN_PASSPHRASE }));
                      return;
                    }
                    if (syncPassConfirm && syncPass !== syncPassConfirm) {
                      setSyncMsg(t('sync_pass_mismatch'));
                      return;
                    }
                    setSessionPassphrase(syncPass);
                    setSyncPassStored(true);
                  }
                  persistSyncCfg({ repo, path: syncPathDraft.trim() });
                  setSyncMsg(t('sync_config_saved'));
                }}
              >
                {t('sync_save_config')}
              </button>
            </div>
            <div className="muted" style={{ marginTop: 8, fontSize: 13 }}>
              {syncCfg.lastSyncAt
                ? t('sync_last', {
                    time: new Date(syncCfg.lastSyncAt).toLocaleString(),
                    dir: t(syncCfg.lastDirection === 'download' ? 'sync_last_download' : 'sync_last_upload'),
                  })
                : t('sync_never')}
              {syncCfg.lastSizeBytes > 0
                ? ' · ' +
                  t('backup_last_size', {
                    size:
                      syncCfg.lastSizeBytes >= 1024 * 1024
                        ? (syncCfg.lastSizeBytes / 1024 / 1024).toFixed(1) + ' MB'
                        : Math.max(1, Math.round(syncCfg.lastSizeBytes / 1024)) + ' KB',
                  })
                : ''}
            </div>
            {syncMsg ? (
              <div className="muted" style={{ marginTop: 8, fontSize: 13, whiteSpace: 'pre-line' }}>{syncMsg}</div>
            ) : null}
            <AdvancedSection open={!!ceoOpen['sync-adv']} onToggle={() => toggleCeoCard('sync-adv')}>
            <div className="muted" style={{ margin: '8px 0 6px', fontSize: 13 }}>{t('sync_path_label')}</div>
            <input
              className="grow"
              style={{ width: '100%' }}
              value={syncPathDraft}
              placeholder="ai-company-sync.enc.json"
              autoCapitalize="off"
              autoCorrect="off"
              onChange={(e) => setSyncPathDraft(e.target.value)}
            />
            <div className="row" style={{ marginTop: 8 }}>
              <div className="grow">{t('sync_include_keys')}</div>
              <input
                type="checkbox"
                checked={syncCfg.includeKeys}
                onChange={(e) => persistSyncCfg({ includeKeys: e.target.checked })}
              />
            </div>
            <p className="muted" style={{ marginTop: 4, fontSize: 13 }}>{t('sync_include_keys_warn')}</p>
            {(() => {
              void syncVersion;
              const backup = loadSyncBackupMeta();
              if (!backup) return null;
              return (
                <div className="row wrap" style={{ marginTop: 6, gap: 6 }}>
                  <span className="muted grow" style={{ fontSize: 13 }}>
                    {t('sync_backup_info', { time: new Date(backup.at).toLocaleString() })}
                  </span>
                  <button
                    className="ghost small"
                    disabled={syncBusy}
                    onClick={() => {
                      setSyncBusy(true);
                      void restoreSyncBackup()
                        .then(() => {
                          setSyncMsg(t('sync_backup_restored'));
                          refreshAfterSync();
                        })
                        .catch((e: unknown) => setSyncMsg(e instanceof Error ? e.message : String(e)))
                        .finally(() => setSyncBusy(false));
                    }}
                  >
                    {t('sync_restore_backup')}
                  </button>
                </div>
              );
            })()}
            <div className="muted" style={{ marginTop: 8, fontSize: 13, whiteSpace: 'pre-line' }}>
              {t('sync_setup_steps')}
            </div>
            <div className="row wrap" style={{ marginTop: 8, gap: 6 }}>
              {syncClearConfirm ? (
                <>
                  <span className="muted grow" style={{ fontSize: 13 }}>{t('sync_clear_confirm')}</span>
                  <button
                    className="ghost small"
                    onClick={() => {
                      clearSyncSetup();
                      const fresh = loadSyncConfig();
                      setSyncCfg(fresh);
                      setSyncRepoDraft(fresh.repo);
                      setSyncPathDraft(fresh.path);
                      setSyncPass('');
                      setSyncPassConfirm('');
                      setSyncClearConfirm(false);
                      setSyncPassStored(false);
                      setSyncVersion((v) => v + 1);
                      setSyncMsg(t('sync_cleared'));
                    }}
                  >
                    {t('sync_clear')}
                  </button>
                  <button className="ghost small" onClick={() => setSyncClearConfirm(false)}>
                    {t('cancel')}
                  </button>
                </>
              ) : (
                <button className="ghost small" onClick={() => setSyncClearConfirm(true)}>
                  {t('sync_clear')}
                </button>
              )}
            </div>
            </AdvancedSection>
          </SettingsCard>

      </>
      ) : null}

      {tab === 'chat' ? (
      <div className="card">
        <h3>{t('language')}</h3>
        <select value={locale} onChange={(e) => void setLocale(e.target.value as Locale)}>
          {LOCALES.map((l) => (
            <option key={l.id} value={l.id}>
              {l.native}
            </option>
          ))}
        </select>
        <p className="muted" style={{ marginTop: 6 }}>
          {t('language_note')}
        </p>
      </div>
      ) : null}

      {tab === 'ai' ? (
      <>
      <div className="card">
        <h3>{t('keys_title')}</h3>
        <p className="muted">{t('keys_body')} {t('key_security_body')}</p>
      </div>

      <div className="card">
        <h3>{t('model_sync_title')}</h3>
        <p className="muted">{t('model_sync_hint')}</p>
        <div className="muted" style={{ marginTop: 6, fontSize: 13, lineHeight: 1.6 }}>
          {syncState.lastSyncAt
            ? t('model_sync_last', { d: new Date(syncState.lastSyncAt).toLocaleString() })
            : t('model_sync_never')}
          {syncState.added.length ? ' · ' + t('model_sync_added', { n: syncState.added.length }) + '：' + syncState.added.slice(0, 4).join('、') : ''}
          {syncState.removed.length ? ' · ' + t('model_sync_removed', { n: syncState.removed.length }) : ''}
          {syncState.promoted.length ? ' · ' + t('model_sync_promoted', { n: syncState.promoted.length }) : ''}
          {syncState.errors.length ? ' · ' + t('model_sync_errors', { n: syncState.errors.length }) : ''}
          {syncState.skippedCounts && Object.values(syncState.skippedCounts).reduce((a, b) => a + b, 0) > 0
            ? ' · ' + t('model_sync_skipped', { n: Object.values(syncState.skippedCounts).reduce((a, b) => a + b, 0) })
            : ''}
        </div>
        <div className="row wrap" style={{ marginTop: 8, gap: 6 }}>
          <button className="primary small" disabled={modelSyncBusy} onClick={() => void runModelSync()}>
            {modelSyncBusy ? t('model_sync_busy') : t('model_sync_btn')}
          </button>
          <button
            className="ghost small"
            onClick={() => window.dispatchEvent(new CustomEvent('ai-company:open-tab', { detail: 'local' }))}
          >
            {t('models_local_btn')}
          </button>
        </div>
        <p className="muted" style={{ marginTop: 10 }}>{t('health_note')}</p>
        {(() => {
          void healthVersion;
          const store = loadHealthStore();
          // 探測清單 UI 同源（v0.50.102）：只顯示單一資格集合一般主力的健康紀錄，
          // 專家/已移除模型的舊紀錄不再列出
          const eligibleHealth = new Set(
            eligibleGeneralKeys(keys, loadVerifyStore().byKey, { tier: 'active' }).map((k) => k.provider + ':' + k.model),
          );
          const records = listHealthRecords().filter((r) => eligibleHealth.has(r.provider + ':' + r.model));
          return (
            <>
              <div className="muted" style={{ marginTop: 6, fontSize: 13 }}>
                {store.lastRunAt
                  ? t('health_last', { d: new Date(store.lastRunAt).toLocaleString() })
                  : t('health_never')}
              </div>
              {records.length ? (
                <div className="muted" style={{ marginTop: 6, fontSize: 13, lineHeight: 1.7, overflowWrap: 'anywhere' }}>
                  {records.slice(0, 12).map((r) => (
                    <div key={r.key}>
                      {r.provider}/{r.model}
                      {typeof r.score === 'number' ? ' · ' + t('health_score', { n: String(r.score) }) : ''}
                      {r.demoted ? ' · ' + t('health_demoted') : ''}
                    </div>
                  ))}
                </div>
              ) : null}
            </>
          );
        })()}
        <div className="row wrap" style={{ marginTop: 8, gap: 6 }}>
          <button className="ghost small" disabled={healthBusy} onClick={() => void runHealthProbe()}>
            {healthBusy ? t('health_busy') : t('health_btn')}
          </button>
        </div>
        {healthMsg ? (
          <p className="muted" style={{ marginTop: 6, fontSize: 13 }}>{healthMsg}</p>
        ) : null}
        <p className="muted" style={{ marginTop: 10 }}>{t('model_verify_note')}</p>
        {(() => {
          void verifyVersion;
          const active = eligibleGeneralKeys(keys, loadVerifyStore().byKey, { tier: 'routable' }); // 驗證彙總同源
          const sum = summarizeVerify(active, loadVerifyStore().byKey);
          return (
            <div className="muted" style={{ marginTop: 6, fontSize: 13 }}>
              {t('model_verify_summary', {
                v: String(sum.verified), p: String(sum.paid), i: String(sum.incompatible),
                t: String(sum.timeout), a: String(sum.auth), u: String(sum.unverified),
              })}
            </div>
          );
        })()}
        <div className="row wrap" style={{ marginTop: 8, gap: 6 }}>
          <button className="primary small" disabled={verifyBusy} onClick={() => void runVerifyAll()}>
            {verifyBusy ? t('model_verify_busy') : t('model_verify_btn')}
          </button>
        </div>
        {verifyMsg ? (
          <p className="muted" style={{ marginTop: 6, fontSize: 13 }}>{verifyMsg}</p>
        ) : null}
      </div>

      <SettingsCard title={t('scout_title')} open={!!ceoOpen['provider-scout']} onToggle={() => toggleCeoCard('provider-scout')}>
        <p className="muted">{t('scout_hint')}</p>
        <div className="row wrap" style={{ marginTop: 8, gap: 6, alignItems: 'center' }}>
          <button className="primary small" disabled={!!scoutBusy} onClick={() => void runScoutNow()}>
            {scoutBusy === 'scout' ? t('scout_busy') : t('scout_run')}
          </button>
          <span className="muted" style={{ fontSize: 13 }}>
            {scoutCfg.lastScoutAt
              ? t('scout_last', { d: new Date(scoutCfg.lastScoutAt).toLocaleString() })
              : t('scout_never')}
          </span>
        </div>
        {scoutMsg ? (
          <div className="muted" style={{ marginTop: 6, fontSize: 13, lineHeight: 1.6, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
            {scoutMsg}
          </div>
        ) : null}
        {(() => {
          const active = scoutList.filter((c) => c.status !== 'dismissed');
          const dismissed = scoutList.filter((c) => c.status === 'dismissed');
          const dismissedOpen = !!ceoOpen['scout-dismissed'];
          const renderCandidate = (c: ProviderCandidate) => (

            <div
              key={c.id}
              style={{ border: '1px solid var(--border)', borderRadius: 8, padding: 10, marginTop: 8 }}
            >
              <div style={{ fontWeight: 600, overflowWrap: 'anywhere' }}>{c.name}</div>
              <div className="muted" style={{ fontSize: 12, marginTop: 2, overflowWrap: 'anywhere' }}>
                <span>
                  {c.creditCardRequired === false
                    ? t('scout_no_card')
                    : c.creditCardRequired === true
                      ? t('scout_card')
                      : t('scout_card_unknown')}
                  {c.openAiCompatible === true ? ' · OpenAI' : ''}
                  {c.status !== 'dismissed' && c.score > 0 ? ' · ' + c.score : ''}
                </span>
                {c.status === 'registered' ? (
                  <span className="muted" style={{ fontSize: 12 }}>{t('scout_registered')}</span>
                ) : c.status === 'failed' ? (
                  <span className="muted" style={{ fontSize: 12 }}>{t('scout_failed')}</span>
                ) : null}
              </div>
              {c.freeQuota ? (
                <div className="muted" style={{ fontSize: 13, marginTop: 4, overflowWrap: 'anywhere' }}>
                  {t('scout_quota', { q: c.freeQuota })}
                </div>
              ) : null}
              {c.notableModels.length ? (
                <div className="muted" style={{ fontSize: 13, marginTop: 2, overflowWrap: 'anywhere' }}>
                  {c.notableModels.slice(0, 4).join('、')}
                </div>
              ) : null}
              {c.endpoint || c.llmEvidence ? (
                <div className="muted" style={{ fontSize: 12, marginTop: 2, overflowWrap: 'anywhere' }}>
                  {t('scout_evidence', { e: c.llmEvidence || c.endpoint })}
                </div>
              ) : null}
              <div className="muted" style={{ fontSize: 12, marginTop: 2, overflowWrap: 'anywhere' }}>
                {c.signupUrl}
              </div>
              {c.note && (c.status === 'failed' || c.status === 'dismissed') ? (
                <div className="muted" style={{ fontSize: 12, marginTop: 2, overflowWrap: 'anywhere' }}>
                  {c.note}
                </div>
              ) : null}
              <div className="row wrap" style={{ marginTop: 8, gap: 6 }}>
                {c.status === 'new' || c.status === 'approved' || c.status === 'failed' ? (
                  <button
                    className="primary small"
                    disabled={!!scoutBusy || c.creditCardRequired === true}
                    onClick={() => void applyCandidate(c)}
                  >
                    {scoutBusy === c.id
                      ? t('scout_busy')
                      : c.status === 'failed'
                        ? t('scout_continue')
                        : t('scout_apply')}
                  </button>
                ) : null}
                {c.status === 'new' || c.status === 'approved' || c.status === 'failed' ? (
                  <button
                    className="ghost small"
                    disabled={!!scoutBusy}
                    onClick={() => {
                      updateCandidateStatus(c.id, 'dismissed');
                      setScoutList(loadRegistry());
                    }}
                  >
                    {c.status === 'failed' ? t('scout_abandon') : t('scout_dismiss')}
                  </button>
                ) : null}
                {c.status === 'dismissed' ? (
                  <button
                    className="ghost small"
                    onClick={() => {
                      updateCandidateStatus(c.id, 'new');
                      setScoutList(loadRegistry());
                    }}
                  >
                    {t('scout_restore')}
                  </button>
                ) : null}
                {c.status === 'registered' || c.status === 'failed' ? (
                  scoutPasswords[c.id] ? (
                    <span className="muted" style={{ fontSize: 13, overflowWrap: 'anywhere' }}>
                      {t('scout_password')}：{scoutPasswords[c.id]}
                    </span>
                  ) : (
                    <button
                      className="ghost small"
                      onClick={() =>
                        void loadProviderPassword(c.id).then((pw) =>
                          setScoutPasswords((prev) => ({ ...prev, [c.id]: pw || '—' })),
                        )
                      }
                    >
                      {t('scout_show_password')}
                    </button>
                  )
                ) : null}
              </div>
            </div>
          );
          return (
            <>
              {active.length === 0 && dismissed.length === 0 ? (
                <p className="muted" style={{ marginTop: 8 }}>{t('scout_empty')}</p>
              ) : (
                <>
                  {active.slice(0, 20).map(renderCandidate)}
                  {active.length > 20 ? (
                    <div className="muted" style={{ fontSize: 12, marginTop: 6 }}>
                      {t('list_showing', { n: 20, total: active.length })}
                    </div>
                  ) : null}
                </>
              )}
              {dismissed.length ? (
                <>
                  <button
                    type="button"
                    className="ghost small"
                    style={{ marginTop: 8 }}
                    aria-expanded={dismissedOpen}
                    onClick={() => toggleCeoCard('scout-dismissed')}
                  >
                    {t('scout_dismissed_section', { n: dismissed.length })} {dismissedOpen ? '▾' : '▸'}
                  </button>
                  {dismissedOpen ? dismissed.slice(0, 20).map(renderCandidate) : null}
                </>
              ) : null}
            </>
          );
        })()}
        <AdvancedSection open={!!ceoOpen['scout-adv']} onToggle={() => toggleCeoCard('scout-adv')}>
        <div className="row time-row" style={{ marginTop: 8, gap: 8, alignItems: 'center' }}>
          <div className="grow">{t('scout_enable')}</div>
          <select
            value={scoutCfg.weekday}
            onChange={(e) => patchScoutCfg({ weekday: Number(e.target.value) })}
            aria-label={t('scout_weekday')}
            style={{ width: 'auto', flex: '0 0 auto' }}
          >
            {[0, 1, 2, 3, 4, 5, 6].map((i) => (
              <option key={i} value={i}>{t('wd_' + i)}</option>
            ))}
          </select>
          <input
            type="time"
            value={String(scoutCfg.hour).padStart(2, '0') + ':' + String(scoutCfg.minute).padStart(2, '0')}
            onChange={(e) => {
              const m = e.target.value.match(/^(\d{1,2}):(\d{2})$/);
              if (m) patchScoutCfg({ hour: Number(m[1]), minute: Number(m[2]) });
            }}
            aria-label={t('scout_time')}
          />
          <input
            type="checkbox"
            checked={scoutCfg.enabled}
            onChange={(e) => patchScoutCfg({ enabled: e.target.checked })}
          />
        </div>
        <input
          type="email"
          placeholder={t('scout_email')}
          value={scoutCfg.email}
          onChange={(e) => setScoutCfg({ ...scoutCfg, email: e.target.value })}
          onBlur={(e) => patchScoutCfg({ email: e.target.value.trim() })}
          style={{ marginTop: 8 }}
        />
        </AdvancedSection>
      </SettingsCard>

      <SettingsCard title={t('advanced_title')} open={!!ceoOpen['ai-adv']} onToggle={() => toggleCeoCard('ai-adv')}>
        <div style={{ fontWeight: 600 }}>{t('ceo_coding_model')}</div>
        <div>
          <p className="muted" style={{ marginTop: 4 }}>{t('ceo_coding_model_hint')}</p>
          <select
            value={settings.ceoCodingModel || ''}
            onChange={(e) => {
              void patchSettings({ ceoCodingModel: e.target.value });
              void resetCeoAutoCursor();
            }}
            style={{ marginTop: 6 }}
          >
            <option value="">{t('ceo_coding_model_auto')}</option>
            {/* 寫程式選單走單一資格集合（v0.50.102）：只列已驗證免費的 coding 用途主力，
                翻譯/aya/vision 不再混進來；名稱去重不重複顯示 */}
            {eligibleKeysForPurpose(keys, 'coding', loadVerifyStore().byKey, { tier: 'active' }).map((k) => (
              <option key={k.id} value={'key:' + k.id}>
                {modelDisplayLabel(k)}
              </option>
            ))}
          </select>
          {keys.length === 0 ? <p className="muted" style={{ marginTop: 4 }}>{t('ceo_coding_model_no_keys')}</p> : null}
        </div>
        <div style={{ fontWeight: 600, marginTop: 16 }}>{t('model_memory_title')}</div>
        <div>
          <p className="muted" style={{ marginTop: 4 }}>{t('model_memory_hint')}</p>
          {keys.filter((k) => !!k.apiKey && !!k.baseUrl && !!k.model).length === 0 ? (
            <p className="muted" style={{ marginTop: 4 }}>{t('model_memory_empty')}</p>
          ) : (
            keys
              .filter((k) => !!k.apiKey && !!k.baseUrl && !!k.model)
              .map((k) => {
                const mem = modelMems.find((m) => m.key === modelMemoryKey(k)) || null;
                const memKey = modelMemoryKey(k);
                const limitVal =
                  memLimitDraft[k.id] ?? (mem?.maxRequestTokens ? String(mem.maxRequestTokens) : '');
                return (
                  <div
                    key={k.id}
                    style={{
                      border: '1px solid var(--border)',
                      borderRadius: 8,
                      padding: 10,
                      marginTop: 8,
                    }}
                  >
                    <div style={{ fontWeight: 600 }}>{k.label || k.model}</div>
                    <div className="muted" style={{ fontSize: 13, marginTop: 4, whiteSpace: 'pre-wrap' }}>
                      {formatOneModelMemory(k, mem)}
                    </div>
                    <div className="row" style={{ marginTop: 8, gap: 6 }}>
                      <input
                        className="grow"
                        inputMode="numeric"
                        placeholder={t('model_memory_limit_ph')}
                        value={limitVal}
                        onChange={(e) => setMemLimitDraft((prev) => ({ ...prev, [k.id]: e.target.value }))}
                        style={{ marginBottom: 0 }}
                      />
                      <button className="ghost small" onClick={() => void saveMemLimitFor(k)}>
                        {t('model_memory_save_limit')}
                      </button>
                    </div>
                    <div className="muted" style={{ fontSize: 13, marginTop: 2 }}>
                      {t('model_memory_limit_note')}
                    </div>
                    {mem?.rules?.length ? (
                      <div style={{ marginTop: 6 }}>
                        {mem.rules.map((r, i) => (
                          <div className="row" key={i} style={{ gap: 6, alignItems: 'flex-start' }}>
                            {memRuleEdit && memRuleEdit.keyId === k.id && memRuleEdit.old === r ? (
                              <>
                                <input
                                  className="grow"
                                  value={memRuleEdit.text}
                                  onChange={(e) => setMemRuleEdit((prev) => (prev ? { ...prev, text: e.target.value } : prev))}
                                  style={{ marginBottom: 0 }}
                                />
                                <button className="primary small" onClick={() => void saveMemRuleEdit()}>
                                  {t('ceo_save')}
                                </button>
                                <button className="ghost small" onClick={() => setMemRuleEdit(null)}>
                                  {t('cancel')}
                                </button>
                              </>
                            ) : (
                              <>
                                <div className="grow" style={{ fontSize: 15 }}>・{r}</div>
                                <button
                                  className="ghost small"
                                  onClick={() => setMemRuleEdit({ keyId: k.id, old: r, text: r })}
                                >
                                  ✎
                                </button>
                                <button className="ghost small" onClick={() => void removeMemRuleFor(k, r)}>
                                  ×
                                </button>
                              </>
                            )}
                          </div>
                        ))}
                      </div>
                    ) : null}
                    <div className="row" style={{ marginTop: 6 }}>
                      <input
                        className="grow"
                        placeholder={t('model_memory_rule_ph')}
                        value={memRuleDraft[k.id] || ''}
                        onChange={(e) => setMemRuleDraft((prev) => ({ ...prev, [k.id]: e.target.value }))}
                      />
                      <button className="ghost small" onClick={() => void addMemRuleFor(k)}>
                        {t('model_memory_add')}
                      </button>
                    </div>
                    {memConfirm === memKey ? (
                      <div className="row" style={{ marginTop: 8, gap: 6, alignItems: 'center' }}>
                        <span className="muted grow" style={{ fontSize: 13 }}>{t('model_memory_confirm_reset')}</span>
                        <button className="danger small" onClick={() => void resetOneModelMem(k)}>
                          {t('model_memory_reset_yes')}
                        </button>
                        <button className="ghost small" onClick={() => setMemConfirm('')}>
                          {t('cancel')}
                        </button>
                      </div>
                    ) : mem ? (
                      <button
                        className="ghost small"
                        style={{ marginTop: 6 }}
                        onClick={() => setMemConfirm(memKey)}
                      >
                        {t('model_memory_reset_one')}
                      </button>
                    ) : null}
                  </div>
                );
              })
          )}
          {modelMems.length > 0 ? (
            memConfirm === 'all' ? (
              <div className="row" style={{ marginTop: 8, gap: 6, alignItems: 'center' }}>
                <span className="muted grow" style={{ fontSize: 13 }}>{t('model_memory_confirm_reset_all')}</span>
                <button className="danger small" onClick={() => void clearAllModelMems()}>
                  {t('model_memory_reset_yes')}
                </button>
                <button className="ghost small" onClick={() => setMemConfirm('')}>
                  {t('cancel')}
                </button>
              </div>
            ) : (
              <button className="ghost small" style={{ marginTop: 8 }} onClick={() => setMemConfirm('all')}>
                {t('model_memory_reset')}
              </button>
            )
          ) : null}
        </div>
      </SettingsCard>


      {[
        ...PROVIDERS.filter((prov) => keys.some((k) => canonicalProviderId(k.provider) === prov.id)),
        ...Array.from(new Set(keys.map((k) => canonicalProviderId(k.provider))))
          .filter((id) => !PROVIDERS.some((p) => p.id === id))
          .map((id) => ({ id: id as ProviderId, label: id })),
      ].map((prov) => {
        const group = keys.filter((k) => canonicalProviderId(k.provider) === prov.id);
        const groupOpen = !!modelOpen['prov:' + prov.id];
        const groupHasKey = group.some((k) => !!k.apiKey);
        return (
          <div className="card" key={prov.id}>
            <button
              type="button"
              className="settings-card-head"
              aria-expanded={groupOpen}
              onClick={() => toggleModelCard('prov:' + prov.id)}
            >
              <span className="settings-card-title">
                {prov.label} · {(() => { void verifyVersion; const c = providerRosterCounts(group, loadVerifyStore().byKey); return t('models_roster_counts', { a: c.active, r: c.reserve, p: c.paid }); })()}
              </span>
              <span className="muted" style={{ fontSize: 13 }}>
                {groupHasKey ? t('key_filled') : t('key_empty')}
              </span>
              <span className={'settings-card-chevron' + (groupOpen ? ' open' : '')} aria-hidden="true">▾</span>
            </button>
            {groupOpen
              ? (() => {
                  // 與計數同一口徑（v0.50.99）：主力只列已驗證主力，付費含驗證發現，
                  // 其餘（未驗證/備援/不相容）進備援區，不再灌水主力清單
                  const verifyByKey = loadVerifyStore().byKey;
                  const isPaidCounted = (k: KeyEntry) =>
                    !!k.paidIsolated || verifyByKey[verifyKeyOf(k.provider, k.model)]?.status === 'paid';
                  const isActiveVerified = (k: KeyEntry) =>
                    !isPaidCounted(k) &&
                    k.roster === 'active' &&
                    verifyGateOf(verifyByKey[verifyKeyOf(k.provider, k.model)]) === 'active';
                  const paid = group.filter(isPaidCounted);
                  const reservePool = group.filter((k) => !isPaidCounted(k) && !isActiveVerified(k));
                  const { newest, older } = splitSeries(group.filter(isActiveVerified));
                  const paidOpen = !!modelOpen['paid:' + prov.id];
                  const olderOpen = !!modelOpen['older:' + prov.id];
                  const reserveOpen = !!modelOpen['reserve:' + prov.id];
                  const renderEntry = (entry: KeyEntry) => {
        const open = !!modelOpen['key:' + entry.id] || editing === entry.id;
        return (
          <div key={entry.id} id={'key-card-' + entry.id} style={{ border: '1px solid var(--border)', borderRadius: 8, padding: 10, marginTop: 8 }}>
            <div className="row">
              <div className="grow">
                <div style={{ fontWeight: 600 }}>{entry.label || t('unnamed')}</div>
                <div className="muted">
                  {entry.model || t('no_model')} · {entry.apiKey ? t('key_filled') : t('key_empty')}
                </div>
                <div
                  className="muted"
                  style={{ fontSize: 12, marginTop: 2, overflowWrap: 'anywhere', lineHeight: 1.5 }}
                >
                  {keyPurposes(entry).join(' · ') || 'non-text'}
                </div>
                {entry.roster || entry.autoManaged || entry.quarantine || entry.demoted || entry.manualModel || entry.paidIsolated || entry.paidWarning || entry.apiKey ? (
                  <div className="muted" style={{ fontSize: 12, marginTop: 2 }}>
                    {[entry.roster === 'reserve' ? t('model_reserve_badge') + (entry.rosterReason ? '（' + entry.rosterReason + '）' : '') : entry.roster === 'active' && !entry.paidIsolated ? t('model_active_badge') : '', entry.paidIsolated ? t('model_paid_badge') + (entry.paidReason ? '（' + entry.paidReason + '）' : '') : '', entry.paidWarning ? t('model_paid_warning') : '', entry.autoManaged ? t('model_auto_badge') : '', entry.quarantine ? t('model_quarantine_badge') : '', entry.demoted ? t('model_demoted_badge') : '', entry.manualModel ? t('model_manual_badge') : '', (() => { void verifyVersion; const v = verifyRecordFor(entry.provider, entry.model); if (!v) return entry.paidIsolated ? '' : t('badge_unverified'); return v.status === 'verified' ? t('badge_verified') + (v.latencyMs ? ' ' + (v.latencyMs / 1000).toFixed(1) + 's' : '') : v.status === 'incompatible' ? t('badge_incompatible') : v.status === 'timeout' ? t('badge_timeout') : v.status === 'auth' ? t('badge_auth') : v.status === 'paid' ? t('model_paid_badge') : t('badge_unverified'); })()].filter(Boolean).join(' · ')}
                  </div>
                ) : null}
                {isCodingOnlyKey(entry) ? (
                  <div className="muted" style={{ fontSize: 13, marginTop: 2 }}>
                    {t('coding_only_note')}
                  </div>
                ) : null}
              </div>
              <button
                className="ghost small"
                onClick={() => {
                  if (editing === entry.id) setEditing(null);
                  toggleModelCard('key:' + entry.id);
                }}
              >
                {open ? t('collapse') : t('settings_btn')}
              </button>
            </div>

            {open ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 10 }}>
                <div>
                  <label>{t('group_name')}</label>
                  <input value={entry.label} onChange={(e) => void updateKey(entry.id, { label: e.target.value })} />
                </div>
                {entry.provider === 'cloudflare' ? (
                  <div>
                    <label>{t('cloudflare_account_id')}</label>
                    <input
                      value={entry.accountId || ''}
                      placeholder={t('cloudflare_account_ph')}
                      onChange={(e) => {
                        const accountId = e.target.value.trim();
                        void updateKey(entry.id, {
                          accountId,
                          baseUrl: cloudflareBaseUrl(accountId),
                        });
                      }}
                    />
                    <div className="muted" style={{ fontSize: 13, marginTop: 4 }}>
                      {t('cloudflare_hint')}
                    </div>
                    {entry.baseUrl ? (
                      <div className="muted" style={{ fontSize: 13, marginTop: 3, wordBreak: 'break-all' }}>
                        {entry.baseUrl}
                      </div>
                    ) : null}
                  </div>
                ) : null}
                <div>
                  <label>{t('api_key')}</label>
                  <div className="row" style={{ gap: 6 }}>
                    <input
                      id={'key-api-' + entry.id}
                      className="grow"
                      type={shownKeys[entry.id] ? 'text' : 'password'}
                      value={entry.apiKey}
                      onChange={(e) => void updateKey(entry.id, { apiKey: e.target.value })}
                      placeholder={t('paste_key')}
                      autoCapitalize="none"
                      autoCorrect="off"
                    />
                    <button
                      type="button"
                      className="ghost small"
                      onClick={() =>
                        setShownKeys((s) => ({ ...s, [entry.id]: !s[entry.id] }))
                      }
                      title={t(shownKeys[entry.id] ? 'hide_key' : 'show_key')}
                      aria-label={t(shownKeys[entry.id] ? 'hide_key' : 'show_key')}
                    >
                      {shownKeys[entry.id] ? '🙈' : '👁'}
                    </button>
                    <button
                      type="button"
                      className="ghost small"
                      disabled={!entry.apiKey}
                      onClick={() => void copyKey(entry)}
                      title={t('copy')}
                      aria-label={t('copy')}
                    >
                      {copiedKey === entry.id ? t('copied') : '⧉'}
                    </button>
                  </div>
                </div>
                <button type="button" className="ghost small" onClick={() => toggleModelCard('adv:' + entry.id)}>
                  {modelOpen['adv:' + entry.id] ? t('collapse') : t('model_advanced')}
                </button>
                {modelOpen['adv:' + entry.id] ? (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                    <p className="muted" style={{ fontSize: 13 }}>{t('model_advanced_hint')}</p>
                <div>
                  <label>{t('provider')}</label>
                  <select
                    value={entry.provider}
                    onChange={(e) => {
                      const p = e.target.value as ProviderId;
                      const preset = p === 'custom' ? null : PROVIDER_PRESETS[p];
                      const baseUrl =
                        p === 'cloudflare' ? cloudflareBaseUrl(entry.accountId || '') : preset?.baseUrl;
                      void updateKey(entry.id, {
                        provider: p,
                        ...(preset ? { baseUrl: baseUrl || '', model: preset.model } : {}),
                        ...(p === 'cohereCode' && !entry.apiKey
                          ? { apiKey: existingCohereKey() }
                          : {}),
                      });
                    }}
                  >
                    {PROVIDERS.some((p) => p.id === entry.provider) ? null : (
                      <option value={entry.provider}>{entry.provider}</option>
                    )}
                    {PROVIDERS.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.label}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label>{t('model_name')}</label>
                  <input value={entry.model} onChange={(e) => void updateKey(entry.id, { model: e.target.value, manualModel: true, autoManaged: false, quarantine: false, roster: 'active' as const, rosterReason: undefined })} />
                  {entry.provider === 'cloudflare' ? (
                    <div className="row wrap" style={{ gap: 4, marginTop: 5 }}>
                      {CLOUDFLARE_MODELS.map((m) => (
                        <button
                          key={m}
                          type="button"
                          className="ghost small"
                          onClick={() => void updateKey(entry.id, { model: m, manualModel: true, autoManaged: false, quarantine: false, roster: 'active' as const, rosterReason: undefined })}
                        >
                          {m.replace('@cf/', '')}
                        </button>
                      ))}
                    </div>
                  ) : null}
                </div>
                {entry.provider !== 'cloudflare' ? (
                  <div>
                    <label>{t('endpoint')}</label>
                    <input
                      value={entry.baseUrl}
                      onChange={(e) => void updateKey(entry.id, { baseUrl: e.target.value })}
                    />
                  </div>
                ) : null}
                  </div>
                ) : null}
                <div className="row">
                  <div className="grow">{t('vision_capable')}</div>
                  <input
                    type="checkbox"
                    checked={keyVision(entry)}
                    onChange={(e) => void updateKey(entry.id, { vision: e.target.checked })}
                  />
                </div>
                <div className="row">
                  <div className="grow">{t('image_capable')}</div>
                  <input
                    type="checkbox"
                    checked={keyImage(entry)}
                    onChange={(e) => void updateKey(entry.id, { image: e.target.checked })}
                  />
                </div>
                <div className="row wrap">
                  <button className="ghost small" disabled={testing === entry.id} onClick={() => void runTest(entry)}>
                    {testing === entry.id ? t('testing') : t('test_btn')}
                  </button>
                  {entry.provider !== 'custom' ? (
                    <button
                      className="ghost small"
                      onClick={() => {
                        if (entry.provider === 'custom') return;
                        const p = PROVIDER_PRESETS[entry.provider];
                        if (p) {
                          const baseUrl =
                            entry.provider === 'cloudflare'
                              ? cloudflareBaseUrl(entry.accountId || '')
                              : p.baseUrl;
                          void updateKey(entry.id, { baseUrl, model: p.model });
                        }
                      }}
                    >
                      {t('apply_preset')}
                    </button>
                  ) : null}
                  <button className="danger small" onClick={() => void removeKey(entry.id)}>
                    {t('delete_group')}
                  </button>
                </div>
                {testResult[entry.id] ? <div className="muted">{testResult[entry.id]}</div> : null}
              </div>
            ) : null}
          </div>
        );
                  };
                  return (
                    <>
                      {newest.map(renderEntry)}
                      {older.length ? (
                        <>
                          <button
                            type="button"
                            className="ghost small"
                            style={{ marginTop: 8 }}
                            aria-expanded={olderOpen}
                            onClick={() => toggleModelCard('older:' + prov.id)}
                          >
                            {t('models_older_backup', { n: older.length })} {olderOpen ? '▾' : '▸'}
                          </button>
                          {olderOpen ? older.map(renderEntry) : null}
                        </>
                      ) : null}
                      {reservePool.length ? (
                        <>
                          <button
                            type="button"
                            className="ghost small"
                            style={{ marginTop: 8 }}
                            aria-expanded={reserveOpen}
                            onClick={() => toggleModelCard('reserve:' + prov.id)}
                          >
                            {t('models_reserve_pool', { n: reservePool.length })} {reserveOpen ? '▾' : '▸'}
                          </button>
                          {reserveOpen ? reservePool.map(renderEntry) : null}
                        </>
                      ) : null}
                      {paid.length ? (
                        <>
                          <button
                            type="button"
                            className="ghost small"
                            style={{ marginTop: 8 }}
                            aria-expanded={paidOpen}
                            onClick={() => toggleModelCard('paid:' + prov.id)}
                          >
                            {t('models_paid_isolated', { n: paid.length })} {paidOpen ? '▾' : '▸'}
                          </button>
                          {paidOpen ? paid.map(renderEntry) : null}
                        </>
                      ) : null}
                    </>
                  );
                })()
              : null}
          </div>
        );
      })}

      <div className="card">
        <h3>{t('add_group')}</h3>
        <button className="primary small" onClick={() => setAddOpen((v) => !v)}>
          ＋ {t('add_group')}
        </button>
        {addOpen ? (
          <div className="row wrap" style={{ marginTop: 8 }}>
            {PROVIDERS.map((p) => (
              <button key={p.id} className="ghost small" onClick={() => void addKey(p.id)}>
                ＋ {p.label}
              </button>
            ))}
          </div>
        ) : null}
        <p className="muted" style={{ marginTop: 8 }}>
          {t('add_hint')}
        </p>
      </div>

      <div className="card">
        <h3>{t('brain_title')}</h3>
        <p className="muted">{t('brain_body')}</p>
        <div className="row wrap" style={{ marginTop: 8, gap: 8 }}>
          <span className="muted grow">
            {(settings.brainOrder ?? []).length > 0 ? t('brain_manual_mode') : t('brain_auto_mode')}
          </span>
          {(settings.brainOrder ?? []).length > 0 ? (
            <button className="ghost small" onClick={() => void patchSettings({ brainOrder: [] })}>
              {t('brain_restore_auto')}
            </button>
          ) : null}
        </div>
        <div style={{ marginTop: 8 }}>
          {brains.map((b, i) => (
            <div className="row" key={b.id} style={{ padding: '6px 0' }}>
              <div className="grow">
                {i + 1}. {b.label}
                {b.verified ? <span className="muted"> · {t('badge_verified')}</span> : null}
              </div>
              <button className="ghost small" disabled={i === 0} onClick={() => moveBrain(b.id, -1)}>
                ↑
              </button>
              <button
                className="ghost small"
                disabled={i === brains.length - 1}
                onClick={() => moveBrain(b.id, 1)}
              >
                ↓
              </button>
            </div>
          ))}
          {brains.length <= 1 ? <div className="muted">{t('only_local')}</div> : null}
        </div>
        <div className="row" style={{ marginTop: 10 }}>
          <div className="grow">{t('img_fallback')}</div>
          <input
            type="checkbox"
            checked={settings.imageLocalFallback}
            onChange={(e) => void patchSettings({ imageLocalFallback: e.target.checked })}
          />
        </div>
        <p className="muted" style={{ marginTop: 4 }}>
          {t('img_fallback_off')}
        </p>
      </div>

      <SettingsCard title={t('brain_tier_title')} open={!!ceoOpen['brain-tier']} onToggle={() => toggleCeoCard('brain-tier')}>
        <p className="muted">{t('brain_tier_body')}</p>
        {brainTierRows.length > 0 && !brainTierRows.some((r) => r.verdict.tier === 'brain') ? (
          <p className="err" style={{ marginTop: 6 }}>{t('brain_tier_none')}</p>
        ) : null}
        <div style={{ marginTop: 8 }}>
          {[...brainTierRows.filter((r) => r.verdict.tier === 'brain')].map(({ key: k, verdict: v }) => {
            const pinned = (settings.brainPinnedIds ?? []).includes(k.id);
            return (
              <div className="row wrap" key={k.id} style={{ padding: '6px 0', gap: 8 }}>
                <div className="grow" style={{ minWidth: 160 }}>
                  <div>
                    <strong>{v.tier === 'brain' ? t('brain_tier_brain') : t('brain_tier_worker')}</strong>
                    {' · '}{k.label || k.model}
                  </div>
                  <div className="muted" style={{ fontSize: 13 }}>
                    {k.model} · {t('brain_tier_score', { n: String(v.score) })} · {brainReasonText(v.reason)}
                    {v.tier === 'brain' ? ' · ' + t('badge_verified') : ''}
                    {v.specialist ? '（' + v.specialist + '）' : ''}
                  </div>
                </div>
                <button
                  className={(pinned ? 'primary' : 'ghost') + ' small'}
                  disabled={!!k.paidIsolated}
                  onClick={() => toggleBrainPin(k.id)}
                >
                  {pinned ? t('brain_tier_unpin') : t('brain_tier_pin')}
                </button>
              </div>
            );
          })}
          {brainTierRows.some((r) => r.verdict.tier !== 'brain') ? (
            <details style={{ marginTop: 8 }}>
              <summary className="muted">{t('brain_tier_workers', { n: String(brainTierRows.filter((r) => r.verdict.tier !== 'brain').length) })}</summary>
              {brainTierRows.filter((r) => r.verdict.tier !== 'brain').map(({ key: k, verdict: v }) => {
                const pinned = (settings.brainPinnedIds ?? []).includes(k.id);
                return (
                  <div className="row wrap" key={k.id} style={{ padding: '6px 0', gap: 8 }}>
                    <div className="grow" style={{ minWidth: 160 }}>
                      <div><strong>{t('brain_tier_worker')}</strong>{' · '}{k.label || k.model}</div>
                      <div className="muted" style={{ fontSize: 13 }}>
                        {k.model} · {t('brain_tier_score', { n: String(v.score) })} · {brainReasonText(v.reason)}
                        {v.specialist ? '（' + v.specialist + '）' : ''}
                      </div>
                    </div>
                    <button className={(pinned ? 'primary' : 'ghost') + ' small'} disabled={!!k.paidIsolated} onClick={() => toggleBrainPin(k.id)}>
                      {pinned ? t('brain_tier_unpin') : t('brain_tier_pin')}
                    </button>
                  </div>
                );
              })}
            </details>
          ) : null}
        </div>
      </SettingsCard>

      <div className="card">
        <h3>{t('tools_title')}</h3>
        {/* 生圖一律用金鑰；本機生圖模型在下載後於「地端模型」頁挑 */}
        <label>{t('img_key_pick')}</label>
        <select value={settings.imageKeyId} onChange={(e) => void patchSettings({ imageKeyId: e.target.value })}>
          <option value="">{t('img_key_auto')}</option>
          {eligibleKeysForPurpose(keys, 'vision', loadVerifyStore().byKey, { tier: 'routable' }).map((k) => (
            <option key={k.id} value={k.id}>
              {modelDisplayLabel(k)}
            </option>
          ))}
        </select>
        <p className="muted" style={{ marginTop: 6 }}>
          {t('img_key_note')}
        </p>

        <label style={{ marginTop: 12 }}>{t('set_image_ratio')}</label>
        <select value={settings.imageRatio || '1:1'} onChange={(e) => void patchSettings({ imageRatio: e.target.value })}>
          {['1:1', '4:3', '3:4', '16:9', '9:16'].map((v) => (
            <option key={v} value={v}>
              {v}
            </option>
          ))}
        </select>
        <p className="muted" style={{ marginTop: 6 }}>
          {t('image_ratio_note')}
        </p>

        <label style={{ marginTop: 12 }}>{t('search_source')}</label>
        <select
          value={settings.searchSource}
          onChange={(e) => void patchSettings({ searchSource: e.target.value as AppSettings['searchSource'] })}
        >
          <option value="free">{t('search_free')}</option>
          <option value="key">{t('search_google')}</option>
        </select>
        {settings.searchSource === 'key' ? (
          <>
            <label style={{ marginTop: 8 }}>Google API Key</label>
            <input value={settings.googleKey} onChange={(e) => void patchSettings({ googleKey: e.target.value })} />
            <label style={{ marginTop: 8 }}>{t('search_cx')}</label>
            <input value={settings.googleCx} onChange={(e) => void patchSettings({ googleCx: e.target.value })} />
          </>
        ) : null}
      </div>

      <div className="card">
        <h3>{t('set_finmind')}</h3>
        <input
          value={finmind}
          onChange={(e) => {
            setFinmind(e.target.value);
            setFinmindMsg('');
          }}
          placeholder={t('set_finmind_ph')}
          autoCapitalize="none"
          autoCorrect="off"
        />
        <div className="row" style={{ marginTop: 8 }}>
          <button onClick={() => void testFinmind()} disabled={finmindBusy || !finmind.trim()}>
            {finmindBusy ? t('processing') : t('test')}
          </button>
        </div>
        {finmindMsg ? (
          <p className={finmindMsg.startsWith(t('set_finmind_ok')) ? 'muted' : 'err'} style={{ marginTop: 6 }}>
            {finmindMsg}
          </p>
        ) : null}
        <p className="muted" style={{ marginTop: 6 }}>
          {t('set_finmind_note')}
        </p>
      </div>
      </>
      ) : null}

      {tab === 'chat' ? (
      <div className="card">
        <h3>{t('chat_settings')}</h3>
        <label>{t('live_lang_label')}</label>
        <select
          value={settings.liveFrom}
          onChange={(e) => void patchSettings({ liveFrom: e.target.value as AppSettings['liveFrom'] })}
        >
          <option value="auto">{t('live_lang_auto')}</option>
          <option value="en">{t('live_lang_en')}</option>
          <option value="zh">{t('live_lang_zh')}</option>
          <option value="ja">{t('live_lang_ja')}</option>
          <option value="ko">{t('live_lang_ko')}</option>
        </select>
        <div className="row">
          <div className="grow">{t('autoweb')}</div>
          <input
            type="checkbox"
            checked={settings.autoWeb}
            onChange={(e) => void patchSettings({ autoWeb: e.target.checked })}
          />
        </div>
        <div className="row" style={{ marginTop: 8 }}>
          <div className="grow">{t('autoroute')}</div>
          <input
            type="checkbox"
            checked={settings.autoRoute}
            onChange={(e) => void patchSettings({ autoRoute: e.target.checked })}
          />
        </div>
        <p className="muted" style={{ marginTop: 4 }}>
          {t('autoroute_off')}
        </p>
        <div className="row" style={{ marginTop: 8 }}>
          <div className="grow">{t('prefer_local')}</div>
          <input
            type="checkbox"
            checked={settings.preferLocal}
            onChange={(e) => void patchSettings({ preferLocal: e.target.checked })}
          />
        </div>
        <label style={{ marginTop: 12 }}>{t('sysprompt')}</label>
        <textarea
          value={settings.systemPrompt}
          onChange={(e) => void patchSettings({ systemPrompt: e.target.value })}
          placeholder={t('sysprompt_ph')}
        />
      </div>
      ) : null}

      {tab === 'sub' ? (
      <div className="card">
        <h3>{t('sub_title')}</h3>
        {ent?.dev ? (
          <p className="muted">{t('sub_dev')}</p>
        ) : (
          <>
            <p className="muted">
              {ent?.inTrial
                ? t('sub_trial', { d: String(ent.daysLeft) })
                : ent?.pro
                  ? t('sub_paid', { d: String(ent.daysLeft) })
                  : t('sub_expired')}
            </p>
            <div className="row wrap" style={{ marginTop: 8 }}>
              <button className="primary" disabled={!!buying} onClick={() => void buy('month')}>
                {buying === 'month' ? t('processing') : t('sub_month')}
              </button>
              <button className="primary" disabled={!!buying} onClick={() => void buy('year')}>
                {buying === 'year' ? t('processing') : t('sub_year')}
              </button>
            </div>
            <div className="row" style={{ marginTop: 8 }}>
              <input
                className="grow"
                value={restoreNo}
                onChange={(e) => setRestoreNo(e.target.value)}
                placeholder={t('sub_restore_ph')}
                autoCapitalize="characters"
                autoCorrect="off"
              />
              <button className="ghost small" onClick={() => void restore()}>
                {t('sub_restore')}
              </button>
            </div>
            <div className="muted" style={{ marginTop: 6 }}>
              {t('sub_locked_note')}
            </div>
            {ent && ent.orders.length > 0 ? (
              <div className="muted" style={{ marginTop: 6 }}>
                {t('sub_orders', { s: ent.orders.map((o) => o.no).slice(0, 3).join('、') })}
              </div>
            ) : null}
            {subMsg ? (
              <div className="muted" style={{ marginTop: 6 }}>
                {subMsg}
              </div>
            ) : null}
          </>
        )}
      </div>
      ) : null}

      {tab === 'app' ? (
      <>
      <div className="card">
        <h3>{t('ui_title')}</h3>
        <div className="muted" style={{ marginBottom: 6 }}>{t('ui_theme')}</div>
        <div className="row">
          {(['system', 'light', 'dark'] as const).map((v) => {
            const on = (settings.theme ?? 'system') === v;
            return (
              <button
                key={v}
                className={(on ? 'primary' : 'ghost') + ' small'}
                onClick={() => void patchSettings({ theme: v })}
              >
                {t(v === 'system' ? 'ui_theme_system' : v === 'light' ? 'ui_theme_light' : 'ui_theme_dark')}
              </button>
            );
          })}
        </div>
        <div className="muted" style={{ margin: '10px 0 6px' }}>{t('ui_font')}</div>
        <div className="row">
          {([['small', 0.92], ['medium', 1], ['large', 1.08]] as const).map(([k, v]) => {
            const on = Math.abs((settings.fontScale ?? 1) - v) < 0.01;
            return (
              <button
                key={k}
                className={(on ? 'primary' : 'ghost') + ' small'}
                onClick={() => void patchSettings({ fontScale: v })}
              >
                {t('ui_font_' + k)}
              </button>
            );
          })}
        </div>
      </div>
      <div className="card">
        <h3>{t('routing_title')}</h3>
        <div className="row wrap" style={{ gap: 6 }}>
          {(['speed', 'balanced', 'quality'] as const).map((v) => {
            const on = (settings.routingPreference ?? 'balanced') === v;
            return (
              <button
                key={v}
                className={(on ? 'primary' : 'ghost') + ' small'}
                onClick={() => void patchSettings({ routingPreference: v })}
              >
                {t('routing_' + v)}
              </button>
            );
          })}
        </div>
        <p className="muted" style={{ marginTop: 8 }}>{t('routing_note')}</p>
      </div>
      <SettingsCard title={t('perf_diag_title')} open={!!ceoOpen['perf-diag']} onToggle={() => toggleCeoCard('perf-diag')}>
        <div style={{ fontWeight: 600 }}>{t('perf_title')}</div>
        <p className="muted">{t('perf_note')}</p>
        <div key={perfVersion} className="muted" style={{ whiteSpace: 'pre-line', marginTop: 6 }}>
          {perfSummary().length ? perfSummary().join('\n') : t('perf_empty')}
        </div>
        <button
          className="ghost small"
          style={{ marginTop: 8 }}
          onClick={() => {
            clearPerf();
            setPerfVersion((v) => v + 1);
          }}
        >
          {t('perf_clear')}
        </button>
        <div style={{ fontWeight: 600, marginTop: 16 }}>{t('diag_title')}</div>
        <p className="muted">{t('diag_note')}</p>
        {(() => {
          void diagVersion;
          const entries = listDiag();
          if (!entries.length) return <div className="muted" style={{ marginTop: 6 }}>{t('diag_empty')}</div>;
          const summary = diagSummary();
          const cats = Object.entries(summary).filter(([, n]) => n > 0);
          const recent = entries.slice(-5).reverse();
          return (
            <>
              <div className="muted" style={{ marginTop: 6 }}>
                {t('diag_total', { n: String(entries.length) })}
                {cats.length ? ' · ' + cats.map(([c, n]) => c + ' ' + n).join(' · ') : ''}
              </div>
              <div className="muted" style={{ whiteSpace: 'pre-line', marginTop: 6, fontSize: 13 }}>
                {recent
                  .map((e) => new Date(e.t).toLocaleString() + ' [' + e.category + '] ' + e.source + '：' + e.message.slice(0, 80))
                  .join('\n')}
              </div>
            </>
          );
        })()}
        {(() => {
          void diagVersion;
          const interrupted = listTaskRecords().filter((r) => r.state === 'interrupted');
          if (!interrupted.length) return null;
          const kindText: Record<string, string> = { ceo: 'CEO', chat: '對話', roundtable: '圓桌', build: '編譯' };
          return (
            <div className="muted" style={{ whiteSpace: 'pre-line', marginTop: 8, fontSize: 13 }}>
              {'中斷的任務（' + interrupted.length + '）：\n' +
                interrupted
                  .slice(-5)
                  .reverse()
                  .map(
                    (r) =>
                      new Date(r.updatedAt).toLocaleString() +
                      ' [' + (kindText[r.kind] || r.kind) + '] ' +
                      (r.label || r.id).slice(0, 60),
                  )
                  .join('\n')}
            </div>
          );
        })()}
        {(() => {
          void diagVersion;
          const sum = artifactSummary();
          if (!sum.total) return null;
          const kindText: Record<string, string> = { image: '圖片', video: '影片', audio: '音訊', apk: 'APK', file: '檔案', text: '文字' };
          const cats = Object.entries(sum.byKind).filter(([, n]) => (n || 0) > 0);
          const recent = listArtifacts({ limit: 5 });
          return (
            <div className="muted" style={{ whiteSpace: 'pre-line', marginTop: 8, fontSize: 13 }}>
              {'產物索引（' + sum.total + '）' +
                (cats.length ? ' · ' + cats.map(([k, n]) => (kindText[k] || k) + ' ' + n).join(' · ') : '') +
                '：\n' +
                recent
                  .map(
                    (r) =>
                      new Date(r.createdAt).toLocaleString() +
                      ' [' + (kindText[r.kind] || r.kind) + '/' + r.source + '] ' +
                      (r.label || r.id).slice(0, 60),
                  )
                  .join('\n')}
            </div>
          );
        })()}
        <div className="row" style={{ marginTop: 8, gap: 6 }}>
          <button
            className="ghost small"
            onClick={() => {
              void (async () => {
                try {
                  await copyText(exportDiagJson());
                  setDiagManual('');
                  setDiagMsg(t('diag_copied'));
                } catch {
                  setDiagMsg(t('diag_copy_manual'));
                  setDiagManual(exportDiagJson());
                }
              })();
            }}
          >
            {t('diag_copy')}
          </button>
          {diagConfirm ? (
            <>
              <span className="muted" style={{ fontSize: 13 }}>{t('diag_confirm_clear')}</span>
              <button
                className="danger small"
                onClick={() => {
                  clearDiag();
                  setDiagConfirm(false);
                  setDiagMsg('');
                  setDiagManual('');
                  setDiagVersion((v) => v + 1);
                }}
              >
                {t('diag_clear_yes')}
              </button>
              <button className="ghost small" onClick={() => setDiagConfirm(false)}>
                {t('cancel')}
              </button>
            </>
          ) : (
            <button className="ghost small" onClick={() => setDiagConfirm(true)}>
              {t('diag_clear')}
            </button>
          )}
        </div>
        {diagMsg ? <div className="muted" style={{ marginTop: 6 }}>{diagMsg}</div> : null}
        {diagManual ? (
          <textarea
            readOnly
            value={diagManual}
            rows={8}
            style={{ width: '100%', marginTop: 6, fontSize: 12 }}
            onFocus={(e) => e.currentTarget.select()}
          />
        ) : null}
        <div style={{ fontWeight: 600, marginTop: 16 }}>{t('learn_title')}</div>
        <p className="muted">{t('learn_note')}</p>
        {(() => {
          void learnVersion;
          const notes = loadCautionNotes().filter((n) => n.expiresAt > Date.now());
          if (!notes.length) {
            return <div className="muted" style={{ marginTop: 6 }}>{t('learn_empty')}</div>;
          }
          return (
            <div style={{ marginTop: 6 }}>
              {notes.map((n) => (
                <div
                  key={n.key}
                  className="row"
                  style={{ gap: 8, alignItems: 'flex-start', marginTop: 6 }}
                >
                  <div className="grow" style={{ fontSize: 13, lineHeight: 1.6, overflowWrap: 'anywhere' }}>
                    {n.text}
                    <div className="muted" style={{ fontSize: 12 }}>
                      {t('learn_meta', {
                        n: String(n.count),
                        d: new Date(n.expiresAt).toLocaleDateString(),
                      })}
                    </div>
                  </div>
                  <button
                    className="ghost small"
                    onClick={() => {
                      deleteCautionNote(n.key);
                      setLearnVersion((v) => v + 1);
                    }}
                  >
                    {t('learn_delete')}
                  </button>
                </div>
              ))}
            </div>
          );
        })()}
        <div className="row wrap" style={{ marginTop: 8, gap: 6 }}>
          <button
            className="ghost small"
            onClick={() => {
              refreshCautionNotes();
              setLearnVersion((v) => v + 1);
            }}
          >
            {t('learn_refresh')}
          </button>
          <button
            className="ghost small"
            onClick={() => {
              clearCautionNotes();
              setLearnVersion((v) => v + 1);
            }}
          >
            {t('learn_clear')}
          </button>
        </div>
      </SettingsCard>
      <div className="card">
        <h3>{t('app_version')}</h3>
        <p className="muted" onClick={tapVersion} style={{ cursor: 'default' }}>
          {t('current_version', { v: versionText || (isNative() ? t('storage_reading') : t('web_preview')) })}
          {latest ? ' · ' + t('update_available', { v: latest.versionName }) : ''}
        </p>
        {unlockOpen ? (
          <div style={{ marginTop: 8 }}>
            <input
              type="password"
              value={unlockCode}
              onChange={(e) => setUnlockCode(e.target.value)}
              placeholder={t('dev_code')}
              autoCapitalize="none"
              autoCorrect="off"
            />
            <div className="row" style={{ marginTop: 8 }}>
              <button className="primary" onClick={() => void doUnlock()}>
                {t('dev_unlock')}
              </button>
              <button className="ghost" onClick={() => setUnlockOpen(false)}>
                {t('cancel')}
              </button>
            </div>
          </div>
        ) : null}
        {updateMsg ? <div className="muted" style={{ marginTop: 4 }}>{updateMsg}</div> : null}
        {unlockMsg ? <div className="muted" style={{ marginTop: 6 }}>{unlockMsg}</div> : null}
        {latest ? (
          <>
            {latest.notes ? <p className="muted">{latest.notes}</p> : null}
            <button className="primary" disabled={apkBusy} onClick={() => void installUpdate()}>
              {apkBusy
                ? t('update_downloading', { p: String(apkPct >= 0 ? apkPct : 0) })
                : t('update_now')}
            </button>
            {apkMsg ? (
              <div className="muted" style={{ marginTop: 6 }}>
                {apkMsg}
              </div>
            ) : null}
            {apkFail ? (
              <div className="row" style={{ marginTop: 8 }}>
                <button className="ghost small" onClick={() => void Browser.open({ url: latest.apkUrl })}>
                  {t('open_in_browser')}
                </button>
              </div>
            ) : null}
          </>
        ) : (
          <button className="ghost small" disabled={!isNative() || checking} onClick={() => void checkUpdate()}>
            {checking ? t('checking') : t('check_update')}
          </button>
        )}
        <label className="check" style={{ marginTop: 12 }}>
          <input
            type="checkbox"
            checked={settings.autoUpdateCheck !== false}
            onChange={(e) => void patchSettings({ autoUpdateCheck: e.target.checked })}
          />
          <span>{t('auto_check_update')}</span>
        </label>
        <h4 style={{ marginTop: 12 }}>{t('app_features_title')}</h4>
        <div className="muted" style={{ whiteSpace: 'pre-line' }}>{t('app_features')}</div>
      </div>
      <SettingsCard title={t('guide_title')} open={!!ceoOpen['guide']} onToggle={() => toggleCeoCard('guide')}>
        <div className="muted" style={{ marginBottom: 4 }}>
          {t('guide_intro')}
        </div>
        {TOOL_GUIDE.map((it, i) => (
          <div
            className="row"
            key={it.icon}
            style={{ padding: '10px 0', borderTop: i === 0 ? 'none' : '1px solid var(--border)' }}
          >
            <Icon name={it.icon} size={24} />
            <div className="grow" style={{ marginLeft: 12 }}>
              <div style={{ fontWeight: 600 }}>{t(it.title)}</div>
              <div className="muted" style={{ fontSize: 13 }}>
                {t(it.desc)}
              </div>
            </div>
          </div>
        ))}
      </SettingsCard>
      </>
      ) : null}

    </div>
  );
}

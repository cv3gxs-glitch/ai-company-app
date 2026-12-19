import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Browser } from '@capacitor/browser';
import {
  appSlug,
  scriptFor,
  singleFileProject,
  zipProjectFiles,
  type ProjectFiles,
} from '../lib/androidTemplate';
import {
  billingActions,
  cleanupArtifacts,
  ensureRepo,
  fileToBase64,
  latestRelease,
  latestRun,
  listArtifacts,
  pushFiles,
  pushZip,
  type BillingActions,
} from '../lib/githubBuild';
import { loadCeoRepo, loadGhConn, useCeoState } from '../lib/ceoStore';
import { apkUninstallNotice, downloadAndInstallApk } from '../lib/apk';
import { isNative } from '../lib/native';
import {
  failTaskRecord,
  getTaskRecord,
  startTaskRecord,
  succeedTaskRecord,
} from '../lib/taskMachine';
import { registerArtifact } from '../lib/artifactBus';

/** 編譯任務登記進 TaskMachine（強化階段 4）。已是目標終態就不重複轉移。 */
function syncBuildTask(rec: BuildRecord, status: BuildStatus, error?: string) {
  const id = 'build:' + rec.id;
  const cur = getTaskRecord(id)?.state;
  if (status === 'success') {
    if (cur === 'succeeded') return;
    if (cur !== 'running') startTaskRecord({ id, kind: 'build', label: rec.name });
    succeedTaskRecord(id);
  } else if (status === 'failed' || status === 'error') {
    if (cur === 'failed') return;
    if (cur !== 'running') startTaskRecord({ id, kind: 'build', label: rec.name });
    failTaskRecord(id, error || 'build failed');
  } else if (cur !== 'running') {
    startTaskRecord({ id, kind: 'build', label: rec.name });
  }
}

type Mode = 'code' | 'zip' | 'script';
type Lang = 'kotlin' | 'java';
type ScriptLang = 'bash' | 'powershell' | 'python';
type Visibility = 'public' | 'private';
type BuildStatus = 'queued' | 'running' | 'success' | 'failed' | 'error';

interface BuildRecord {
  id: string;
  name: string;
  owner: string;
  repo: string;
  visibility: Visibility;
  mode: 'code' | 'zip';
  lang: Lang | 'zip';
  status: BuildStatus;
  runId?: number;
  runNumber?: number;
  runUrl?: string;
  releaseUrl?: string;
  apkUrl?: string;
  apkName?: string;
  error?: string;
  createdAt: number;
  finishedAt?: number;
  durationSec?: number;
}

const K_BUILDS = 'ai_company_builds_v1';
const K_ART_CLEAN = 'ai_company_artifact_clean_v1';

type ArtInterval = 'daily' | '3d' | 'weekly';
const ART_INTERVAL_MS: Record<ArtInterval, number> = {
  daily: 24 * 3600 * 1000,
  '3d': 3 * 24 * 3600 * 1000,
  weekly: 7 * 24 * 3600 * 1000,
};
const ART_INTERVAL_TEXT: Record<ArtInterval, string> = {
  daily: '每天',
  '3d': '每 3 天',
  weekly: '每週',
};

interface ArtCleanCfg {
  auto: boolean;
  every: ArtInterval;
  keepLatest: boolean;
  lastAt: number;
}

function loadArtCleanCfg(): ArtCleanCfg {
  const def: ArtCleanCfg = { auto: false, every: 'daily', keepLatest: true, lastAt: 0 };
  try {
    const raw = localStorage.getItem(K_ART_CLEAN);
    if (!raw) return def;
    const p = JSON.parse(raw) as Partial<ArtCleanCfg>;
    return {
      auto: !!p.auto,
      every: p.every === '3d' || p.every === 'weekly' ? p.every : 'daily',
      keepLatest: p.keepLatest !== false,
      lastAt: typeof p.lastAt === 'number' ? p.lastAt : 0,
    };
  } catch {
    return def;
  }
}

function fmtBytes(n: number): string {
  if (n >= 1024 * 1024 * 1024) return (n / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
  if (n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + ' MB';
  if (n >= 1024) return (n / 1024).toFixed(0) + ' KB';
  return n + ' B';
}

const STATUS_TEXT: Record<BuildStatus, string> = {
  queued: '排隊中',
  running: '編譯中',
  success: '完成',
  failed: '失敗',
  error: '沒有送出成功',
};

function fmtTime(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function loadBuilds(): BuildRecord[] {
  try {
    const raw = localStorage.getItem(K_BUILDS);
    if (!raw) return [];
    const arr = JSON.parse(raw) as BuildRecord[];
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

export default function BuildPage({ onOpenSettings }: { onOpenSettings?: () => void }) {
  const [token, setToken] = useState('');
  const [login, setLogin] = useState('');
  const [visibility, setVisibility] = useState<Visibility>('private');
  const [billing, setBilling] = useState<BillingActions | null>(null);
  const [billingNote, setBillingNote] = useState('');

  const [mode, setMode] = useState<Mode>('code');
  const [appName, setAppName] = useState('');
  const [lang, setLang] = useState<Lang>('kotlin');
  const [code, setCode] = useState('');
  const [zipFile, setZipFile] = useState<File | null>(null);
  const [scriptLang, setScriptLang] = useState<ScriptLang>('bash');
  const [script, setScript] = useState('');

  const [builds, setBuilds] = useState<BuildRecord[]>(() => loadBuilds());
  const [buildQuery, setBuildQuery] = useState('');
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [confirmDeleteId, setConfirmDeleteId] = useState('');
  const [confirmBatch, setConfirmBatch] = useState(false);
  const ceoState = useCeoState();
  const [sending, setSending] = useState(false);
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');

  const fileRef = useRef<HTMLInputElement>(null);
  const polling = useRef(false);

  // ---- GitHub 編譯產物清理 ----
  const [ceoRepo, setCeoRepo] = useState('');
  const [artInfo, setArtInfo] = useState<
    Array<{ repo: string; count: number; bytes: number; error?: string }>
  >([]);
  const [artBusy, setArtBusy] = useState(false);
  const [artMsg, setArtMsg] = useState('');
  const [artErr, setArtErr] = useState('');
  const [confirmClean, setConfirmClean] = useState(false);
  const initClean = useMemo(() => loadArtCleanCfg(), []);
  const [keepLatest, setKeepLatest] = useState(initClean.keepLatest);
  const [autoClean, setAutoClean] = useState(initClean.auto);
  const [autoEvery, setAutoEvery] = useState<ArtInterval>(initClean.every);
  const [lastCleanAt, setLastCleanAt] = useState(initClean.lastAt);
  const autoRan = useRef(false);

  function saveCleanCfg(next: Partial<ArtCleanCfg>): void {
    const cfg: ArtCleanCfg = {
      auto: next.auto ?? autoClean,
      every: next.every ?? autoEvery,
      keepLatest: next.keepLatest ?? keepLatest,
      lastAt: next.lastAt ?? lastCleanAt,
    };
    try {
      localStorage.setItem(K_ART_CLEAN, JSON.stringify(cfg));
    } catch {
      /* 存不下就算了 */
    }
  }

  useEffect(() => {
    void (async () => {
      const conn = await loadGhConn();
      setToken(conn.token);
      setLogin(conn.login);
      setVisibility(conn.visibility);
      try {
        setCeoRepo(await loadCeoRepo());
      } catch {
        setCeoRepo('');
      }
    })();
  }, []);

  const cleanRepos = useMemo(() => {
    const out: string[] = [];
    const add = (full: string) => {
      const [o, r] = full.split('/');
      if (!o || !r) return;
      const key = o + '/' + r;
      if (!out.includes(key)) out.push(key);
    };
    if (ceoRepo) add(ceoRepo);
    for (const b of builds) if (b.owner && b.repo) add(b.owner + '/' + b.repo);
    return out;
  }, [ceoRepo, builds]);
  const cleanReposKey = cleanRepos.join(',');

  const refreshArtifacts = useCallback(async () => {
    const tk = token;
    if (!tk) return;
    const repos = cleanReposKey ? cleanReposKey.split(',') : [];
    if (!repos.length) {
      setArtInfo([]);
      return;
    }
    setArtBusy(true);
    setArtErr('');
    try {
      const rows: Array<{ repo: string; count: number; bytes: number; error?: string }> = [];
      for (const full of repos) {
        const [o, r] = full.split('/');
        try {
          const arts = await listArtifacts(tk, o, r);
          rows.push({
            repo: full,
            count: arts.length,
            bytes: arts.reduce((s, a) => s + (a.size_in_bytes || 0), 0),
          });
        } catch (e) {
          rows.push({
            repo: full,
            count: 0,
            bytes: 0,
            error: e instanceof Error ? e.message : String(e),
          });
        }
      }
      setArtInfo(rows);
    } finally {
      setArtBusy(false);
    }
  }, [token, cleanReposKey]);

  const runClean = useCallback(
    async (silent: boolean) => {
      const tk = token;
      if (!tk) return;
      const repos = cleanReposKey ? cleanReposKey.split(',') : [];
      if (!repos.length) return;
      setArtBusy(true);
      if (!silent) {
        setArtErr('');
        setArtMsg('');
      }
      try {
        let removed = 0;
        let freed = 0;
        let failed = 0;
        let firstErr = '';
        for (const full of repos) {
          const [o, r] = full.split('/');
          try {
            const res = await cleanupArtifacts(tk, o, r, keepLatest);
            removed += res.removed;
            freed += res.freedBytes;
            failed += res.failed;
            if (res.error && !firstErr) firstErr = res.error;
          } catch (e) {
            failed++;
            if (!firstErr) firstErr = e instanceof Error ? e.message : String(e);
          }
        }
        const now = Date.now();
        setLastCleanAt(now);
        const cfg: ArtCleanCfg = {
          auto: autoClean,
          every: autoEvery,
          keepLatest,
          lastAt: now,
        };
        try {
          localStorage.setItem(K_ART_CLEAN, JSON.stringify(cfg));
        } catch {
          /* ignore */
        }
        if (removed > 0 || failed > 0 || !silent) {
          const text =
            '已刪除 ' + removed + ' 個舊產物，釋放 ' + fmtBytes(freed) +
            (failed > 0 ? '（有 ' + failed + ' 個刪不掉' + (firstErr ? '：' + firstErr : '') + '）' : '');
          setArtMsg(text);
        }
        if (failed > 0 && firstErr) setArtErr(firstErr);
      } finally {
        setArtBusy(false);
        void refreshArtifacts();
      }
    },
    [token, cleanReposKey, keepLatest, autoClean, autoEvery, refreshArtifacts],
  );

  // 有 token、知道要清哪些 repo 時，先抓一次目前的產物數量與大小
  useEffect(() => {
    if (!token || !cleanReposKey) return;
    void refreshArtifacts();
  }, [token, cleanReposKey, refreshArtifacts]);

  // 自動定時清除：打開頁面時檢查時間到了沒
  useEffect(() => {
    if (!token || !cleanReposKey || !autoClean || autoRan.current) return;
    if (Date.now() - lastCleanAt >= ART_INTERVAL_MS[autoEvery]) {
      autoRan.current = true;
      void runClean(true);
    }
  }, [token, cleanReposKey, autoClean, autoEvery, lastCleanAt, runClean]);

  useEffect(() => {
    try {
      localStorage.setItem(K_BUILDS, JSON.stringify(builds.slice(0, 60)));
    } catch {
      /* 存不下就算了 */
    }
  }, [builds]);

  const myBuilds = useMemo(() => builds.slice().sort((a, b) => b.createdAt - a.createdAt), [builds]);

  const doneMinutes = useMemo(() => {
    const sec = builds.reduce((sum, b) => sum + (b.durationSec || 0), 0);
    return Math.round((sec / 60) * 10) / 10;
  }, [builds]);

  async function refreshBilling(rawToken: string, who: string) {
    setBilling(null);
    setBillingNote('');
    if (visibility === 'public') {
      setBillingNote('公開 repo：GitHub 不收編譯分鐘數');
      return;
    }
    const b = await billingActions(rawToken, who);
    if (b) {
      setBilling(b);
    } else {
      setBillingNote('這組 token 沒有讀計費的權限（classic token 且勾 user 才有）');
    }
  }

  useEffect(() => {
    if (!token || !login) return;
    void refreshBilling(token, login);
    // 只在連線或可見度變了時更新
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, login, visibility]);

  function pushError(text: string) {
    setErr(text);
    setMsg('');
  }

  function makeRecord(name: string, repo: string, m: 'code' | 'zip', l: Lang | 'zip'): BuildRecord {
    return {
      id: 'b' + Date.now(),
      name,
      owner: login,
      repo,
      visibility,
      mode: m,
      lang: l,
      status: 'queued',
      createdAt: Date.now(),
    };
  }

  async function startBuild(record: BuildRecord, files: ProjectFiles, zipBase64?: string) {
    const msgText = record.mode === 'zip' ? '更新專案 zip' : '更新程式碼';
    syncBuildTask(record, 'queued');
    try {
      await ensureRepo(token, record.repo, record.visibility === 'private');
      if (record.mode === 'zip' && zipBase64) {
        await pushZip(token, login, record.repo, zipBase64, files, msgText);
      } else {
        await pushFiles(token, login, record.repo, files, msgText);
      }
    } catch (e) {
      syncBuildTask(record, 'failed', e instanceof Error ? e.message : '送出失敗');
      throw e;
    }
    setBuilds((prev) => [record, ...prev]);
  }

  async function submitCode() {
    const name = appName.trim();
    if (!name) {
      pushError('先填 App 名稱');
      return;
    }
    if (!token) {
      pushError('先在設定頁的 GitHub 分頁貼上 GitHub token');
      onOpenSettings?.();
      return;
    }
    if (!code.trim()) {
      pushError('先貼上程式碼（Kotlin 或 Java 的 Activity）');
      return;
    }
    setSending(true);
    setErr('');
    setMsg('');
    try {
      const files = singleFileProject({ name, lang, code });
      const repo = appSlug(name);
      const record = makeRecord(name, repo, 'code', lang);
      await startBuild(record, files);
      setMsg('已送出「' + name + '」，GitHub 開始編譯');
      setCode('');
    } catch (e) {
      pushError(e instanceof Error ? e.message : '送出失敗');
    } finally {
      setSending(false);
    }
  }

  async function submitZip() {
    const name = appName.trim();
    if (!name) {
      pushError('先填 App 名稱');
      return;
    }
    if (!token) {
      pushError('先在設定頁的 GitHub 分頁貼上 GitHub token');
      onOpenSettings?.();
      return;
    }
    if (!zipFile) {
      pushError('先選擇 Android 專案 zip');
      return;
    }
    if (zipFile.size > 20 * 1024 * 1024) {
      pushError('zip 太大（上限 20MB）');
      return;
    }
    setSending(true);
    setErr('');
    setMsg('');
    try {
      const b64 = await fileToBase64(zipFile);
      const files = zipProjectFiles(name);
      const record = makeRecord(name, appSlug(name), 'zip', 'zip');
      await startBuild(record, files, b64);
      setMsg('已送出「' + name + '」，GitHub 開始編譯');
      setZipFile(null);
    } catch (e) {
      pushError(e instanceof Error ? e.message : '送出失敗');
    } finally {
      setSending(false);
    }
  }

  function makeScript() {
    const name = appName.trim();
    if (!name) {
      pushError('先填 App 名稱');
      return;
    }
    const files = singleFileProject({ name, lang, code: code.trim() || undefined });
    const text = scriptFor(scriptLang, name, files);
    setScript(text);
    setMsg('腳本做好了，複製到電腦執行即可');
    setErr('');
  }

  async function copyScript() {
    try {
      await navigator.clipboard.writeText(script);
      setMsg('已複製腳本');
    } catch {
      pushError('複製失敗，長按選取複製');
    }
  }

  async function removeBuild(id: string) {
    setBuilds((prev) => prev.filter((b) => b.id !== id));
    setSelectedIds((prev) => prev.filter((x) => x !== id));
    setConfirmDeleteId('');
  }

  function toggleSelect(id: string) {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
    setConfirmBatch(false);
  }

  function removeSelected() {
    setBuilds((prev) => prev.filter((b) => !selectedIds.includes(b.id)));
    setSelectedIds([]);
    setConfirmBatch(false);
  }

  async function openExternal(url: string) {
    if (!url) return;
    try {
      if (isNative()) await Browser.open({ url });
      else window.open(url, '_blank');
    } catch {
      /* 打不開就算了 */
    }
  }

  async function installApkUrl(apkUrl: string | undefined, apkName: string | undefined) {
    if (!apkUrl) return;
    setErr('');
    setMsg('開始下載 ' + (apkName || 'APK'));
    try {
      const r = await downloadAndInstallApk(
        apkUrl,
        (pct) => {
          if (pct >= 0) setMsg('下載中 ' + pct + '%');
        },
        token || undefined,
      );
      if (r.ok) {
        setMsg('下載完成，已開啟安裝畫面');
      } else if (r.needPermission) {
        setErr('請先允許這個 App 安裝未知來源的應用程式，再按一次');
      } else if (r.needUninstall) {
        setErr(apkUninstallNotice(r));
      } else {
        setErr(r.error || '下載失敗');
      }
    } catch (e) {
      setErr(e instanceof Error ? e.message : '下載失敗');
    }
  }

  /** 輪詢：把還在跑的建置更新到最新狀態 */
  const buildsRef = useRef<BuildRecord[]>(builds);
  useEffect(() => {
    buildsRef.current = builds;
  }, [builds]);

  const pollOnce = useCallback(async () => {
    const tk = token;
    const lg = login;
    if (!tk || !lg || polling.current) return;
    const active = buildsRef.current.filter((b) => b.status === 'queued' || b.status === 'running');
    if (!active.length) return;
    polling.current = true;
    try {
      for (const rec of active) {
        const run = await latestRun(tk, rec.owner, rec.repo);
        if (!run) {
          if (Date.now() - rec.createdAt > 10 * 60 * 1000) {
            syncBuildTask(rec, 'failed', 'GitHub 一直沒有開始編譯，請看 repo 的 Actions');
            setBuilds((prev) => {
              let changed = false;
              const next = prev.map((b) => {
                if (b.id !== rec.id || b.status === 'failed') return b;
                changed = true;
                return { ...b, status: 'failed' as const, error: 'GitHub 一直沒有開始編譯，請看 repo 的 Actions' };
              });
              return changed ? next : prev;
            });
          }
          continue;
        }
        if (run.status !== 'completed') {
          syncBuildTask(rec, 'running');
          setBuilds((prev) => {
            let changed = false;
            const next = prev.map((b) => {
              if (b.id !== rec.id) return b;
              if (b.status === 'running' && b.runId === run.id && b.runUrl === run.html_url && b.runNumber === run.run_number) {
                return b;
              }
              changed = true;
              return { ...b, status: 'running' as const, runId: run.id, runUrl: run.html_url, runNumber: run.run_number };
            });
            return changed ? next : prev;
          });
          continue;
        }
        if (run.conclusion === 'success') {
          syncBuildTask(rec, 'success');
          const rel = await latestRelease(tk, rec.owner, rec.repo);
          const asset = rel?.assets?.find((a) => /\.apk$/i.test(a.name)) || rel?.assets?.[0];
          // ArtifactBus：編譯成功只登記 APK 索引（GitHub 下載網址），編譯在雲端、地端不編譯
          if (asset?.browser_download_url) {
            registerArtifact({
              kind: 'apk',
              source: 'build',
              taskId: 'build:' + rec.id,
              label: rec.name + ' ' + (asset.name || 'APK'),
              locatorType: 'url',
              locator: asset.browser_download_url,
              sizeBytes: typeof asset.size === 'number' ? asset.size : undefined,
              mime: 'application/vnd.android.package-archive',
            });
          }
          setBuilds((prev) => {
            let changed = false;
            const next = prev.map((b) => {
              if (b.id !== rec.id || b.status === 'success') return b;
              changed = true;
              return {
                ...b,
                status: 'success' as const,
                runUrl: run.html_url,
                runNumber: run.run_number,
                releaseUrl: rel?.html_url,
                apkUrl: asset?.browser_download_url,
                apkName: asset?.name,
                finishedAt: Date.now(),
                durationSec: Math.max(
                  1,
                  Math.round((Date.now() - new Date(run.created_at).getTime()) / 1000),
                ),
              };
            });
            return changed ? next : prev;
          });
          setMsg('「' + rec.name + '」編譯完成了');
        } else {
          syncBuildTask(rec, 'failed', '編譯失敗（' + (run.conclusion || '未知原因') + '）');
          setBuilds((prev) => {
            let changed = false;
            const next = prev.map((b) => {
              if (b.id !== rec.id || b.status === 'failed') return b;
              changed = true;
              return {
                ...b,
                status: 'failed' as const,
                runUrl: run.html_url,
                error: '編譯失敗（' + (run.conclusion || '未知原因') + '），點開看 GitHub 上的錯誤',
                finishedAt: Date.now(),
              };
            });
            return changed ? next : prev;
          });
          setErr('「' + rec.name + '」編譯失敗，點建置紀錄的「看錯誤」');
        }
      }
    } catch (e) {
      /* 下一輪再試 */
      void e;
    } finally {
      polling.current = false;
    }
  }, [token, login]);

  useEffect(() => {
    if (!token || !login) return;
    void pollOnce();
    const timer = window.setInterval(() => void pollOnce(), 20000);
    return () => window.clearInterval(timer);
  }, [token, login, pollOnce]);

  const ceoBuilds = useMemo(() => {
    const list = ceoState.tasks.filter(
      (t) =>
        t.kind === 'app' &&
        t.status === 'success' &&
        (!!t.apkUrl || !!t.commitUrl || !!t.runUrl),
    );
    const q = buildQuery.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (t) =>
        (t.title || '').toLowerCase().includes(q) ||
        (t.repo || '').toLowerCase().includes(q),
    );
  }, [ceoState.tasks, buildQuery]);

  const filteredBuilds = useMemo(() => {
    const q = buildQuery.trim().toLowerCase();
    if (!q) return myBuilds;
    return myBuilds.filter((b) => {
      const status = STATUS_TEXT[b.status] || b.status;
      return (
        b.name.toLowerCase().includes(q) ||
        (b.owner + '/' + b.repo).toLowerCase().includes(q) ||
        status.toLowerCase().includes(q)
      );
    });
  }, [myBuilds, buildQuery]);

  const artTotals = useMemo(
    () => artInfo.reduce((acc, x) => ({ count: acc.count + x.count, bytes: acc.bytes + x.bytes }), { count: 0, bytes: 0 }),
    [artInfo],
  );

  const billingText = useMemo(() => {
    if (visibility === 'public') return '公開 repo · 編譯次數不限';
    if (billing) {
      const used = billing.total_minutes_used || 0;
      const included = billing.included_minutes || 2000;
      const left = Math.max(0, included - used);
      return `私有 repo · 本月已用 ${used} 分鐘，剩 ${left} 分鐘（含額度 ${included}）`;
    }
    return '私有 repo · 每月 2000 分鐘免費' + (billingNote ? '（' + billingNote + '）' : '');
  }, [visibility, billing, billingNote]);

  return (
    <div className="chat-wrap">
      <div className="thread">
        <div className="card">
          <div className="row">
            <div className="grow" style={{ fontWeight: 600 }}>
              編譯機
            </div>
            <button className="ghost small" onClick={() => onOpenSettings?.()}>
              {token ? (login ? '已連線 ' + login : '設定') : '設定 GitHub'}
            </button>
          </div>
          <div className="muted" style={{ marginTop: 4 }}>
            貼程式碼或上傳整包 → 送到你的 GitHub → 免費伺服器編成 APK → 下載安裝
          </div>
          <div className="muted" style={{ marginTop: 4 }}>
            {billingText}
          </div>
          <div className="muted" style={{ marginTop: 2 }}>
            這個 App 累計編譯 {doneMinutes} 分鐘
          </div>
        </div>

        <div className="card">
          <div className="row" style={{ alignItems: 'center', gap: 8 }}>
            <div className="grow" style={{ fontWeight: 600 }}>
              GitHub 編譯產物清理
            </div>
            <button
              className="ghost small"
              disabled={artBusy || !token || cleanRepos.length === 0}
              onClick={() => void refreshArtifacts()}
            >
              {artBusy ? '整理中…' : '重新整理'}
            </button>
          </div>
          <div className="muted" style={{ marginTop: 4 }}>
            每次編譯在 GitHub Actions 留下的產物會佔用空間（私有 repo 免費 500 MB），舊的清掉才不會爆掉。
          </div>
          <div className="muted" style={{ marginTop: 6, fontSize: 13 }}>
            目前共 {artTotals.count} 個產物，佔 {fmtBytes(artTotals.bytes)}
          </div>
          {artInfo.map((x) => (
            <div className="muted" key={x.repo} style={{ marginTop: 2, fontSize: 12 }}>
              {x.repo}：{x.error ? '讀取失敗（' + x.error + '）' : x.count + ' 個 · ' + fmtBytes(x.bytes)}
            </div>
          ))}
          {cleanRepos.length === 0 ? (
            <div className="muted" style={{ marginTop: 4 }}>
              還沒有可清理的 repo（請先在設定頁設定 GitHub token）
            </div>
          ) : null}

          <label
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              marginTop: 10,
              fontSize: 13,
              color: 'var(--fg)',
            }}
          >
            <input
              type="checkbox"
              checked={keepLatest}
              style={{ width: 18, height: 18, margin: 0, flex: 'none' }}
              onChange={(e) => {
                const v = e.target.checked;
                setKeepLatest(v);
                saveCleanCfg({ keepLatest: v });
              }}
            />
            保留最新一次編譯的產物（不勾就是全部清掉）
          </label>

          {confirmClean ? (
            <div className="row" style={{ marginTop: 8, alignItems: 'center', gap: 8 }}>
              <span className="muted grow" style={{ fontSize: 12.5 }}>
                確定要清除 {cleanRepos.length} 個 repo 的舊產物嗎？
              </span>
              <button
                className="danger small"
                disabled={artBusy}
                onClick={() => {
                  setConfirmClean(false);
                  void runClean(false);
                }}
              >
                確定清除
              </button>
              <button className="ghost small" onClick={() => setConfirmClean(false)}>
                取消
              </button>
            </div>
          ) : (
            <div className="row" style={{ marginTop: 8 }}>
              <button
                className="danger small"
                disabled={artBusy || !token || cleanRepos.length === 0}
                onClick={() => setConfirmClean(true)}
              >
                {artBusy ? '處理中…' : '一鍵清除'}
              </button>
            </div>
          )}

          <div style={{ marginTop: 12, borderTop: '1px solid var(--border, #ddd)', paddingTop: 10 }}>
            <label
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                fontSize: 13,
                color: 'var(--fg)',
              }}
            >
              <input
                type="checkbox"
                checked={autoClean}
                style={{ width: 18, height: 18, margin: 0, flex: 'none' }}
                onChange={(e) => {
                  const v = e.target.checked;
                  setAutoClean(v);
                  saveCleanCfg({ auto: v });
                }}
              />
              自動定時清除
            </label>
            <div className="row" style={{ marginTop: 6, alignItems: 'center', gap: 8 }}>
              <span className="muted" style={{ fontSize: 12.5 }}>
                多久清一次
              </span>
              <select
                value={autoEvery}
                disabled={!autoClean}
                onChange={(e) => {
                  const v = (e.target.value === '3d' || e.target.value === 'weekly'
                    ? e.target.value
                    : 'daily') as ArtInterval;
                  setAutoEvery(v);
                  saveCleanCfg({ every: v });
                }}
                style={{ width: 120, padding: '6px 8px', fontSize: 13 }}
              >
                <option value="daily">{ART_INTERVAL_TEXT.daily}</option>
                <option value="3d">{ART_INTERVAL_TEXT['3d']}</option>
                <option value="weekly">{ART_INTERVAL_TEXT.weekly}</option>
              </select>
            </div>
            <div className="muted" style={{ marginTop: 4, fontSize: 12 }}>
              打開 App 時檢查，時間到了會自動照上面的「保留最新一次」設定清除。
              {lastCleanAt > 0 ? '上次清除：' + fmtTime(lastCleanAt) : ''}
            </div>
          </div>

          {artMsg ? <div className="muted" style={{ marginTop: 6 }}>{artMsg}</div> : null}
          {artErr ? <div className="err" style={{ marginTop: 6 }}>{artErr}</div> : null}
        </div>

        <div className="sites">
          <button className={'site' + (mode === 'code' ? ' active' : '')} onClick={() => setMode('code')}>
            貼程式碼
          </button>
          <button className={'site' + (mode === 'zip' ? ' active' : '')} onClick={() => setMode('zip')}>
            整包專案
          </button>
          <button className={'site' + (mode === 'script' ? ' active' : '')} onClick={() => setMode('script')}>
            一鍵腳本
          </button>
        </div>

        <div className="card">
          <div className="muted">App 名稱（同一個名稱＝同一個 App，新版會覆蓋更新）</div>
          <input
            value={appName}
            onChange={(e) => setAppName(e.target.value)}
            placeholder="例如：我的記帳工具"
            style={{ marginTop: 6 }}
          />

          {mode === 'code' ? (
            <>
              <div className="row" style={{ marginTop: 10 }}>
                <span className="muted">語言：</span>
                <button
                  className={'ghost small' + (lang === 'kotlin' ? ' on' : '')} aria-pressed={lang === 'kotlin'}
                  onClick={() => setLang('kotlin')}
                >
                  Kotlin
                </button>
                <button
                  className={'ghost small' + (lang === 'java' ? ' on' : '')} aria-pressed={lang === 'java'}
                  onClick={() => setLang('java')}
                >
                  Java
                </button>
              </div>
              <textarea
                value={code}
                onChange={(e) => setCode(e.target.value)}
                placeholder="貼上完整的 MainActivity 類別（不貼也可以，會給一個預設畫面）"
                rows={10}
                style={{ marginTop: 8 }}
              />
              <button className="primary" onClick={() => void submitCode()} disabled={sending}>
                {sending ? '送出中…' : '送出編譯'}
              </button>
            </>
          ) : null}

          {mode === 'zip' ? (
            <>
              <div className="muted" style={{ marginTop: 10 }}>
                選一個 Android 專案 zip（含 settings.gradle 與程式碼），編譯時會自動解壓。上限 20MB。
              </div>
              <div className="row" style={{ marginTop: 8 }}>
                <button className="ghost" onClick={() => fileRef.current?.click()}>
                  {zipFile ? '換一個檔' : '選擇 zip'}
                </button>
                <span className="muted">{zipFile ? zipFile.name : '還沒選檔案'}</span>
              </div>
              <button className="primary" onClick={() => void submitZip()} disabled={sending}>
                {sending ? '送出中…' : '送出編譯'}
              </button>
            </>
          ) : null}

          {mode === 'script' ? (
            <>
              <div className="muted" style={{ marginTop: 10 }}>
                在電腦上執行一次，就會生出整個專案資料夾，再依指示推上 GitHub。
                貼程式碼欄位有內容的話，會一起包進腳本。
              </div>
              <div className="row" style={{ marginTop: 8 }}>
                <span className="muted">腳本：</span>
                <button
                  className={'ghost small' + (scriptLang === 'bash' ? ' on' : '')} aria-pressed={scriptLang === 'bash'}
                  onClick={() => setScriptLang('bash')}
                >
                  Bash
                </button>
                <button
                  className={'ghost small' + (scriptLang === 'powershell' ? ' on' : '')} aria-pressed={scriptLang === 'powershell'}
                  onClick={() => setScriptLang('powershell')}
                >
                  PowerShell
                </button>
                <button
                  className={'ghost small' + (scriptLang === 'python' ? ' on' : '')} aria-pressed={scriptLang === 'python'}
                  onClick={() => setScriptLang('python')}
                >
                  Python
                </button>
              </div>
              <button className="primary" onClick={makeScript} style={{ marginTop: 8 }}>
                產生腳本
              </button>
              {script ? (
                <>
                  <textarea
                    value={script}
                    readOnly
                    rows={12}
                    style={{ marginTop: 8, fontFamily: 'monospace', fontSize: 12 }}
                  />
                  <div className="row" style={{ marginTop: 6 }}>
                    <button className="ghost" onClick={() => void copyScript()}>
                      複製腳本
                    </button>
                  </div>
                </>
              ) : null}
            </>
          ) : null}

          {err ? <div className="err" style={{ marginTop: 8 }}>{err}</div> : null}
          {msg ? <div className="muted" style={{ marginTop: 6 }}>{msg}</div> : null}
        </div>

        <div className="muted" style={{ marginTop: 8 }}>
          建置紀錄管理
        </div>
        <div className="card">
          <div className="row" style={{ alignItems: 'center', gap: 8 }}>
            <div className="grow" style={{ fontWeight: 600 }}>
              建置紀錄（{filteredBuilds.length} / {myBuilds.length}）
            </div>
            <button
              className="ghost small"
              disabled={filteredBuilds.length === 0}
              onClick={() => {
                const all = filteredBuilds.length > 0 && filteredBuilds.every((b) => selectedIds.includes(b.id));
                setSelectedIds(all ? [] : filteredBuilds.map((b) => b.id));
                setConfirmBatch(false);
              }}
            >
              {filteredBuilds.length > 0 && filteredBuilds.every((b) => selectedIds.includes(b.id))
                ? '取消全選'
                : '全選'}
            </button>
          </div>
          <input
            value={buildQuery}
            onChange={(e) => setBuildQuery(e.target.value)}
            placeholder="搜尋 App 名稱、repo、狀態"
            style={{ marginTop: 6 }}
          />
          {selectedIds.length > 0 ? (
            <div className="row" style={{ marginTop: 8, alignItems: 'center', gap: 8 }}>
              <span className="muted grow">已選 {selectedIds.length} 筆</span>
              {confirmBatch ? (
                <>
                  <button className="danger small" onClick={removeSelected}>
                    確定刪除（{selectedIds.length}）
                  </button>
                  <button className="ghost small" onClick={() => setConfirmBatch(false)}>
                    取消
                  </button>
                </>
              ) : (
                <button className="danger small" onClick={() => setConfirmBatch(true)}>
                  刪除選取
                </button>
              )}
            </div>
          ) : null}
          {confirmBatch ? (
            <div className="err" style={{ marginTop: 6, fontSize: 12.5 }}>
              確定要刪除選取的 {selectedIds.length} 筆編譯紀錄嗎？（只刪這台手機上的紀錄）
            </div>
          ) : null}
        </div>
        {myBuilds.length === 0 ? <div className="muted">還沒有編譯過</div> : null}
        {myBuilds.length > 0 && filteredBuilds.length === 0 ? (
          <div className="muted">沒有符合搜尋的編譯紀錄</div>
        ) : null}
        {filteredBuilds.map((b) => (
          <div className="card" key={b.id}>
            <div className="row" style={{ alignItems: 'center', gap: 8 }}>
              <input
                type="checkbox"
                checked={selectedIds.includes(b.id)}
                onChange={() => toggleSelect(b.id)}
                aria-label={'選取 ' + b.name}
                style={{ width: 18, height: 18, margin: 0, flex: 'none' }}
              />
              <div className="grow">{b.name}</div>
              <span
                className="muted"
                style={{ color: b.status === 'failed' ? '#ff7a7a' : undefined }}
              >
                {STATUS_TEXT[b.status] || b.status}
              </span>
            </div>
            <div className="muted" style={{ marginTop: 2, fontSize: 12 }}>
              {b.owner}/{b.repo} · {b.visibility === 'private' ? '私有' : '公開'} ·{' '}
              {fmtTime(b.createdAt)}
              {b.durationSec ? ' · 編譯 ' + Math.max(1, Math.round(b.durationSec / 60)) + ' 分' : ''}
            </div>
            <div className="msg-actions">
              {b.status === 'success' && b.apkUrl ? (
                <>
                  <button onClick={() => void installApkUrl(b.apkUrl, b.apkName)}>重新下載 APK</button>
                  <button onClick={() => void openExternal(b.releaseUrl || b.runUrl || '')}>
                    開啟 Release
                  </button>
                </>
              ) : null}
              {b.status === 'success' && !b.apkUrl ? (
                <button onClick={() => void openExternal(b.releaseUrl || b.runUrl || '')}>
                  在 GitHub 下載
                </button>
              ) : null}
              {(b.status === 'running' || b.status === 'queued') && b.runUrl ? (
                <button onClick={() => void openExternal(b.runUrl || '')}>看編譯進度</button>
              ) : null}
              {b.status === 'failed' || b.status === 'error' ? (
                <>
                  <button onClick={() => void openExternal(b.runUrl || '')}>看錯誤</button>
                  {b.error ? <span className="muted">{b.error}</span> : null}
                </>
              ) : null}
              {b.runUrl ? (
                <button onClick={() => void openExternal(b.runUrl || '')}>GitHub Actions</button>
              ) : null}
              <button
                onClick={() =>
                  void openExternal('https://github.com/' + b.owner + '/' + b.repo)
                }
              >
                GitHub repo
              </button>
              {confirmDeleteId === b.id ? (
                <>
                  <button className="danger small" onClick={() => void removeBuild(b.id)}>
                    確定刪除
                  </button>
                  <button className="ghost small" onClick={() => setConfirmDeleteId('')}>
                    取消
                  </button>
                </>
              ) : (
                <button onClick={() => setConfirmDeleteId(b.id)}>刪除</button>
              )}
            </div>
            {confirmDeleteId === b.id ? (
              <div className="err" style={{ marginTop: 6, fontSize: 12.5 }}>
                確定要刪除「{b.name}」這筆編譯紀錄嗎？（只刪這台手機上的紀錄）
              </div>
            ) : null}
          </div>
        ))}
        {ceoBuilds.length > 0 ? (
          <>
            <div className="muted" style={{ marginTop: 8 }}>
              CEO 對話完成的編譯（{ceoBuilds.length}）
            </div>
            {ceoBuilds.map((t) => (
              <div className="card" key={t.id}>
                <div className="row" style={{ alignItems: 'center', gap: 8 }}>
                  <div className="grow">{t.title}</div>
                  <span className="muted">完成</span>
                </div>
                <div className="muted" style={{ marginTop: 2, fontSize: 12 }}>
                  {t.repo || ''} · {fmtTime(t.updatedAt)}
                  {t.commitSha ? ' · ' + t.commitSha.slice(0, 7) : ''}
                </div>
                <div className="msg-actions">
                  {t.apkUrl ? (
                    <button onClick={() => void installApkUrl(t.apkUrl, t.apkName)}>重新下載 APK</button>
                  ) : null}
                  {t.runUrl ? (
                    <button onClick={() => void openExternal(t.runUrl || '')}>GitHub Actions</button>
                  ) : null}
                  {t.commitUrl ? (
                    <button onClick={() => void openExternal(t.commitUrl || '')}>GitHub commit</button>
                  ) : null}
                  {t.repo ? (
                    <button
                      onClick={() => void openExternal('https://github.com/' + t.repo)}
                    >
                      GitHub repo
                    </button>
                  ) : null}
                </div>
              </div>
            ))}
          </>
        ) : null}
      </div>

      <input
        ref={fileRef}
        type="file"
        accept=".zip,application/zip"
        style={{ display: 'none' }}
        onChange={(e) => {
          const f = e.target.files?.[0] || null;
          e.target.value = '';
          setZipFile(f);
        }}
      />
    </div>
  );
}

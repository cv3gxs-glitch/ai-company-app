/**
 * GitHub 建置：用使用者自己的 Personal Access Token 打 GitHub API。
 * Token 只存在這台手機（Preferences），不上傳到任何地方。
 */

import { unzipSync } from 'fflate';

const API = 'https://api.github.com';

export interface GhUser {
  login: string;
  name?: string;
  avatar_url?: string;
}

export interface GhRun {
  id: number;
  status: string;
  conclusion: string | null;
  html_url: string;
  run_number: number;
  created_at: string;
  updated_at: string;
  event?: string;
  name?: string;
  /** workflow 檔路徑（GitHub API 回傳，例如 .github/workflows/build.yml） */
  path?: string;
  display_title?: string;
  head_branch?: string;
  head_sha?: string;
}

export interface GhReleaseAsset {
  name: string;
  size: number;
  browser_download_url: string;
}

export interface GhRelease {
  tag_name: string;
  html_url: string;
  created_at: string;
  assets: GhReleaseAsset[];
}

export interface BillingActions {
  included_minutes: number;
  total_minutes_used: number;
  total_paid_minutes_used: number;
}

function base64Utf8(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64Bytes(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/** 所有 GitHub 請求都加上逾時，避免網路卡住時 CEO 任務永遠停在同一步 */
async function fetchWithTimeout(url: string, init: RequestInit = {}, timeoutMs = 45000): Promise<Response> {
  const ctrl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ctrl.abort();
  }, timeoutMs);
  const outer = init.signal;
  const onOuterAbort = () => ctrl.abort();
  if (outer) {
    if (outer.aborted) ctrl.abort();
    else outer.addEventListener('abort', onOuterAbort, { once: true });
  }
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } catch (e) {
    if (timedOut) {
      throw new Error('GitHub 回應逾時（超過 ' + Math.round(timeoutMs / 1000) + ' 秒），請檢查網路後重試。');
    }
    throw e;
  } finally {
    clearTimeout(timer);
    if (outer) outer.removeEventListener('abort', onOuterAbort);
  }
}

export class GhHttpError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'GhHttpError';
    this.status = status;
  }
}

async function gh<T>(token: string, path: string, init?: RequestInit): Promise<T> {
  const res = await fetchWithTimeout(API + path, {
    ...init,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: 'Bearer ' + token,
      'X-GitHub-Api-Version': '2022-11-28',
      'Content-Type': 'application/json',
      ...(init?.headers || {}),
    },
  });
  if (!res.ok) {
    let msg = 'HTTP ' + res.status;
    try {
      const j = (await res.json()) as { message?: string; errors?: unknown };
      if (j.message) {
        msg = j.message;
        if (j.errors) {
          const more = JSON.stringify(j.errors);
          if (more && more !== '[]') msg += '：' + more;
        }
      }
    } catch {
      /* 沒有 JSON 就用狀態碼 */
    }
    if (res.status === 401) msg = 'Token 不對或已失效（' + msg + '）';
    if (res.status === 403 && /scope|permission|workflow/i.test(msg)) {
      msg = msg + '。請確認 token 有 repo（Contents、Actions、Workflows）權限';
    }
    throw new GhHttpError(msg, res.status);
  }
  if (res.status === 204) return {} as T;
  return (await res.json()) as T;
}

/** 驗證 token、拿登入帳號 */
export async function getLogin(token: string): Promise<GhUser> {
  return gh<GhUser>(token, '/user');
}

export async function repoExists(token: string, owner: string, repo: string): Promise<boolean> {
  try {
    await gh<unknown>(token, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`);
    return true;
  } catch {
    return false;
  }
}

/**
 * 確保 repo 至少有一個初始 commit：GitHub 的 Git Data API 對「完全空的 repo」
 * 會回「Git Repository is empty」，所以用檔案 API 補一個 README 當第一個 commit。
 * 回傳 true 代表這次有補上。
 */
export async function ensureInitialCommit(
  token: string,
  owner: string,
  repo: string,
  branch = 'main',
): Promise<boolean> {
  try {
    await gh<RefInfo>(token, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/ref/heads/${encodeURIComponent(branch)}`);
    return false;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (!/empty|409|404|not found/i.test(msg)) throw e;
  }
  try {
    await gh<unknown>(token, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/README.md`, {
      method: 'PUT',
      body: JSON.stringify({
        message: '初始化專案',
        content: base64Utf8('# ' + repo + '\n'),
      }),
    });
    return true;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    // 已經有內容或同時被建立：視為已經有初始 commit
    if (/sha|already exists|422|409/i.test(msg)) return false;
    throw e;
  }
}

/** 建立 repo（帶初始 README commit）；已存在的話若空 repo 也會補上初始 commit */
export async function ensureRepo(
  token: string,
  name: string,
  isPrivate: boolean,
): Promise<{ created: boolean; seeded?: boolean }> {
  const user = await getLogin(token);
  const exists = await repoExists(token, user.login, name);
  if (exists) {
    const info = await getRepo(token, user.login, name);
    const seeded = await ensureInitialCommit(token, user.login, name, info.default_branch || 'main');
    return { created: false, seeded };
  }
  await gh<unknown>(token, '/user/repos', {
    method: 'POST',
    body: JSON.stringify({
      name,
      private: isPrivate,
      auto_init: true,
      has_issues: false,
      has_wiki: false,
      has_projects: false,
    }),
  });
  const seeded = await ensureInitialCommit(token, user.login, name, 'main').catch(() => false);
  return { created: true, seeded };
}

interface TreeEntry {
  path: string;
  mode: '100644' | '100755';
  type: 'blob';
  sha: string;
}
const execModeFor = (path: string): '100644' | '100755' =>
  /(^|\/)gradlew$/.test(path) || /\.sh$/.test(path) ? '100755' : '100644';

interface RefInfo {
  object: { sha: string };
}

interface CommitInfo {
  sha: string;
  tree: { sha: string };
}

export interface PushResult {
  commit: string;
  branch: string;
}

/**
 * 一次把多個檔案推進 main（Git Data API：blob → tree → commit → ref）。
 * 第一次建立 repo 時順便建 main 分支。
 */
export async function pushFiles(
  token: string,
  owner: string,
  repo: string,
  files: Record<string, string>,
  message: string,
): Promise<PushResult> {
  const entries: TreeEntry[] = [];
  for (const [path, content] of Object.entries(files)) {
    const blob = await gh<{ sha: string }>(token, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/blobs`, {
      method: 'POST',
      body: JSON.stringify({ content: base64Utf8(content), encoding: 'base64' }),
    });
    entries.push({ path, mode: execModeFor(path), type: 'blob', sha: blob.sha });
  }

  let headSha = '';
  let baseTree = '';
  try {
    const ref = await gh<RefInfo>(token, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/ref/heads/main`);
    headSha = ref.object.sha;
    const commit = await gh<CommitInfo>(token, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/commits/${headSha}`);
    baseTree = commit.tree.sha;
  } catch {
    // 還沒有 main：這是第一次
  }

  const treeBody: Record<string, unknown> = { tree: entries };
  if (baseTree) treeBody.base_tree = baseTree;
  const tree = await gh<{ sha: string }>(token, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/trees`, {
    method: 'POST',
    body: JSON.stringify(treeBody),
  });

  const commitBody: Record<string, unknown> = { message, tree: tree.sha };
  if (headSha) commitBody.parents = [headSha];
  const commit = await gh<{ sha: string }>(token, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/commits`, {
    method: 'POST',
    body: JSON.stringify(commitBody),
  });

  if (headSha) {
    await gh<unknown>(token, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/refs/heads/main`, {
      method: 'PATCH',
      body: JSON.stringify({ sha: commit.sha, force: true }),
    });
  } else {
    await gh<unknown>(token, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/refs`, {
      method: 'POST',
      body: JSON.stringify({ ref: 'refs/heads/main', sha: commit.sha }),
    });
  }
  return { commit: commit.sha, branch: 'main' };
}

/** 上傳整包 zip（base64 內容） */
export async function pushZip(
  token: string,
  owner: string,
  repo: string,
  zipBase64: string,
  extra: Record<string, string>,
  message: string,
): Promise<PushResult> {
  const blob = await gh<{ sha: string }>(token, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/blobs`, {
    method: 'POST',
    body: JSON.stringify({ content: zipBase64, encoding: 'base64' }),
  });
  const entries: TreeEntry[] = [
    { path: 'project.zip', mode: '100644', type: 'blob', sha: blob.sha },
  ];
  for (const [path, content] of Object.entries(extra)) {
    const b = await gh<{ sha: string }>(token, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/blobs`, {
      method: 'POST',
      body: JSON.stringify({ content: base64Utf8(content), encoding: 'base64' }),
    });
    entries.push({ path, mode: execModeFor(path), type: 'blob', sha: b.sha });
  }

  let headSha = '';
  let baseTree = '';
  try {
    const ref = await gh<RefInfo>(token, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/ref/heads/main`);
    headSha = ref.object.sha;
    const commit = await gh<CommitInfo>(token, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/commits/${headSha}`);
    baseTree = commit.tree.sha;
  } catch {
    /* 第一次 */
  }
  const treeBody: Record<string, unknown> = { tree: entries };
  if (baseTree) treeBody.base_tree = baseTree;
  const tree = await gh<{ sha: string }>(token, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/trees`, {
    method: 'POST',
    body: JSON.stringify(treeBody),
  });
  const commitBody: Record<string, unknown> = { message, tree: tree.sha };
  if (headSha) commitBody.parents = [headSha];
  const commit = await gh<{ sha: string }>(token, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/commits`, {
    method: 'POST',
    body: JSON.stringify(commitBody),
  });
  if (headSha) {
    await gh<unknown>(token, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/refs/heads/main`, {
      method: 'PATCH',
      body: JSON.stringify({ sha: commit.sha, force: true }),
    });
  } else {
    await gh<unknown>(token, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/refs`, {
      method: 'POST',
      body: JSON.stringify({ ref: 'refs/heads/main', sha: commit.sha }),
    });
  }
  return { commit: commit.sha, branch: 'main' };
}

/** 手動觸發 workflow（push 本身也會觸發，這一步是保險） */
export async function dispatchBuild(token: string, owner: string, repo: string): Promise<boolean> {
  try {
    await gh<unknown>(token, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/workflows/build.yml/dispatches`, {
      method: 'POST',
      body: JSON.stringify({ ref: 'main' }),
    });
    return true;
  } catch {
    return false;
  }
}

/** 最近一次編譯 */
export async function latestRun(token: string, owner: string, repo: string): Promise<GhRun | null> {
  try {
    const r = await gh<{ workflow_runs: GhRun[] }>(
      token,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs?per_page=5`,
    );
    const runs = r.workflow_runs || [];
    return runs.length ? runs[0] : null;
  } catch {
    return null;
  }
}

/** 編譯完成後的 APK（放 GitHub Release） */
export async function latestRelease(
  token: string,
  owner: string,
  repo: string,
): Promise<GhRelease | null> {
  try {
    return await gh<GhRelease>(token, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases/latest`);
  } catch {
    return null;
  }
}

/** 本月 Actions 用量（只有 classic token 有 user 權限才拿得到） */
export async function billingActions(token: string, login: string): Promise<BillingActions | null> {
  try {
    return await gh<BillingActions>(token, `/users/${login}/settings/billing/actions`);
  } catch {
    return null;
  }
}

/** 檔案轉 base64（給整包 zip 用） */
export async function fileToBase64(file: File): Promise<string> {
  const buf = new Uint8Array(await file.arrayBuffer());
  return base64Bytes(buf);
}

/** 檔案轉成 UTF-8 文字 */
export function readAsText(file: File): Promise<string> {
  return file.text();
}

// ---------------------------------------------------------------------------
// 指定 repo 的讀寫、Actions 紀錄與 log（CEO 分頁用）
// ---------------------------------------------------------------------------

export function assertTextContent(content: string, path: string): void {
  if (content.includes('\0')) throw new Error('檔案 ' + path + ' 是二進位內容，不能用文字方式讀寫，已擋下避免損毀。');
}
function fromBase64Utf8(b64: string): string {
  const clean = b64.replace(/\s/g, '');
  const bin = atob(clean);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

export interface GhRepo {
  id: number;
  full_name: string;
  default_branch: string;
  private: boolean;
  permissions?: { admin?: boolean; push?: boolean; pull?: boolean };
}

export async function getRepo(token: string, owner: string, repo: string): Promise<GhRepo> {
  return gh<GhRepo>(token, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`);
}

/** 切換既有 repo 的公開／私有（token 需要 Administration 讀寫權限） */
export async function setRepoVisibility(
  token: string,
  owner: string,
  repo: string,
  isPrivate: boolean,
): Promise<GhRepo> {
  return gh<GhRepo>(token, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`, {
    method: 'PATCH',
    body: JSON.stringify({ private: isPrivate }),
  });
}

export interface GhTreeEntry {
  path: string;
  type: 'blob' | 'tree';
  size?: number;
  sha: string;
  mode?: string;
}

export async function getRepoTree(
  token: string,
  owner: string,
  repo: string,
  ref?: string,
): Promise<GhTreeEntry[]> {
  let branch = ref;
  if (!branch) {
    const info = await getRepo(token, owner, repo);
    branch = info.default_branch;
  }
  const data = await gh<{ tree?: GhTreeEntry[]; truncated?: boolean }>(
    token,
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/trees/${encodeURIComponent(branch)}?recursive=1`,
  );
  if (data.truncated) throw new Error('repo 檔案樹太大被 GitHub 截斷（truncated），清單不完整，已停止避免誤判檔案不存在。');
  return data.tree || [];
}

/** 讀一個檔案的文字內容（UTF-8） */
export async function getRepoFile(
  token: string,
  owner: string,
  repo: string,
  path: string,
  ref?: string,
): Promise<string> {
  const enc = path
    .split('/')
    .map((p) => encodeURIComponent(p))
    .join('/');
  const q = ref ? '?ref=' + encodeURIComponent(ref) : '';
  const data = await gh<{ content?: string; encoding?: string; size?: number }>(
    token,
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${enc}${q}`,
  );
  if (data.content && data.encoding === 'base64') { const t = fromBase64Utf8(data.content); assertTextContent(t, path); return t; }
  if (data.content) { assertTextContent(data.content, path); return data.content; }
  throw new Error('這個檔案沒有內容（可能超過 API 大小限制）');
}

export class GhConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GhConflictError';
  }
}

/**
 * 一次把多個檔案的新增／修改／刪除推上指定分支。
 * expectedHead 有給時，遠端 head 跟讀取時不同就拒絕（避免蓋掉別人的改動）。
 */
export async function pushChanges(
  token: string,
  owner: string,
  repo: string,
  branch: string,
  writes: Record<string, string>,
  deletes: string[],
  message: string,
  expectedHead?: string,
): Promise<PushResult> {
  let headSha = '';
  try {
    const ref = await gh<RefInfo>(
      token,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/ref/heads/${encodeURIComponent(branch)}`,
    );
    headSha = ref.object.sha;
  } catch {
    // 分支還不存在（空 repo）：等一下建立第一個 commit
  }
  if (expectedHead && headSha && headSha !== expectedHead) {
    throw new GhConflictError('遠端分支在你工作期間被更新了，請重新讀取後再推。');
  }
  let baseTree = '';
  if (headSha) {
    const baseCommit = await gh<CommitInfo>(token, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/commits/${headSha}`);
    baseTree = baseCommit.tree && baseCommit.tree.sha ? baseCommit.tree.sha : '';
  }
  // 空 repo 的第一個 commit 沒有 tree，GitHub 會回 404；改從空 tree 開始
  if (!baseTree) {
    const emptyTree = await gh<{ sha: string }>(token, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/trees`, {
      method: 'POST',
      body: JSON.stringify({ tree: [] }),
    });
    baseTree = emptyTree.sha;
  }

  // 保留既有檔案的 exec mode（gradlew/*.sh 被推成 100644 會跑不起來）
  const existingModes = new Map<string, string>();
  if (headSha) {
    try {
      const t = await gh<{ tree?: Array<{ path: string; mode?: string }>; truncated?: boolean }>(
        token, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/trees/${encodeURIComponent(baseTree)}?recursive=1`);
      if (!t.truncated) for (const e of t.tree || []) if (e.mode) existingModes.set(e.path, e.mode);
    } catch { /* 拿不到就用預設 mode */ }
  }
  const modeFor = (path: string): '100644' | '100755' =>
    existingModes.get(path) === '100755' || /(^|\/)gradlew$/.test(path) || /\.sh$/.test(path) ? '100755' : '100644';
  type AnyEntry = { path: string; mode: '100644' | '100755'; type: 'blob'; sha: string | null };
  const entries: AnyEntry[] = [];
  for (const [path, content] of Object.entries(writes)) {
    if (!path || path.startsWith('/') || path.includes('..')) throw new Error('檔案路徑不對：' + path);
    assertTextContent(content, path);
    const blob = await gh<{ sha: string }>(token, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/blobs`, {
      method: 'POST',
      body: JSON.stringify({ content: base64Utf8(content), encoding: 'base64' }),
    });
    entries.push({ path, mode: modeFor(path), type: 'blob', sha: blob.sha });
  }
  for (const path of deletes) {
    if (!path || path.startsWith('/') || path.includes('..')) throw new Error('檔案路徑不對：' + path);
    entries.push({ path, mode: '100644', type: 'blob', sha: null });
  }
  if (entries.length === 0) throw new Error('沒有要提交的變更');

  const tree = await gh<{ sha: string }>(token, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/trees`, {
    method: 'POST',
    body: JSON.stringify({ base_tree: baseTree, tree: entries }),
  });
  const commit = await gh<{ sha: string }>(token, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/commits`, {
    method: 'POST',
    body: JSON.stringify({
      message,
      tree: tree.sha,
      ...(headSha ? { parents: [headSha] } : {}),
    }),
  });
  if (headSha) {
    await gh<unknown>(token, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/refs/heads/${encodeURIComponent(branch)}`, {
      method: 'PATCH',
      body: JSON.stringify({ sha: commit.sha, force: false }),
    });
  } else {
    await gh<unknown>(token, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/refs`, {
      method: 'POST',
      body: JSON.stringify({ ref: 'refs/heads/' + branch, sha: commit.sha }),
    });
  }
  return { commit: commit.sha, branch };
}

export interface GhRunList {
  workflow_runs: GhRun[];
}

export async function listRuns(
  token: string,
  owner: string,
  repo: string,
  branch?: string,
  perPage = 10,
): Promise<GhRun[]> {
  const q = `?per_page=${perPage}` + (branch ? '&branch=' + encodeURIComponent(branch) : '');
  const r = await gh<GhRunList>(token, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs${q}`);
  return r.workflow_runs || [];
}

export interface GhJobStep {
  name: string;
  status: string;
  conclusion: string | null;
  number: number;
}

export interface GhJob {
  id: number;
  run_id: number;
  name: string;
  status: string;
  conclusion: string | null;
  html_url?: string;
  steps?: GhJobStep[];
}

export async function getRunJobs(
  token: string,
  owner: string,
  repo: string,
  runId: number,
): Promise<GhJob[]> {
  const r = await gh<{ jobs?: GhJob[] }>(
    token,
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs/${runId}/jobs?per_page=30`,
  );
  return r.jobs || [];
}

/** 抓一個 job 的 log（GitHub 回的是 zip，這裡在手機解壓成純文字） */
export async function getJobLogs(
  token: string,
  owner: string,
  repo: string,
  jobId: number,
): Promise<string> {
  const res = await fetchWithTimeout(
    API + `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/jobs/${jobId}/logs`,
    {
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: 'Bearer ' + token,
        'X-GitHub-Api-Version': '2022-11-28',
      },
      redirect: 'follow',
    },
    90000,
  );
  if (!res.ok) {
    const msg = await res.text().catch(() => '');
    throw new Error('抓編譯紀錄失敗（HTTP ' + res.status + '）' + (msg ? '：' + msg.slice(0, 120) : ''));
  }
  const ctype = (res.headers.get('content-type') || '').toLowerCase();
  if (!ctype.includes('zip')) {
    // 有些情況直接回純文字
    return await res.text();
  }
  const buf = new Uint8Array(await res.arrayBuffer());
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(buf);
  } catch {
    return '';
  }
  const dec = new TextDecoder();
  const names = Object.keys(files)
    .filter((n) => !n.endsWith('/'))
    .sort();
  let out = '';
  for (const n of names) {
    const raw = dec.decode(files[n]);
    const cleaned = raw.replace(/\x1b\[[0-9;]*m/g, '');
    out += '\n===== ' + n + ' =====\n' + cleaned;
  }
  return out;
}

/** repo 裡現有的 workflow 檔案（.github/workflows/*.yml） */
export function workflowFilesIn(tree: GhTreeEntry[]): string[] {
  return tree
    .filter(
      (e) =>
        e.type === 'blob' &&
        /^\.github\/workflows\/[^/]+\.(ya?ml)$/i.test(e.path),
    )
    .map((e) => e.path);
}

/** 手動觸發某個 workflow 檔（檔名含路徑也可以） */
export async function dispatchWorkflow(
  token: string,
  owner: string,
  repo: string,
  workflowFile: string,
  branch: string,
): Promise<boolean> {
  const name = workflowFile.split('/').pop() || workflowFile;
  try {
    await gh<unknown>(
      token,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/workflows/${encodeURIComponent(name)}/dispatches`,
      { method: 'POST', body: JSON.stringify({ ref: branch }) },
    );
    return true;
  } catch {
    return false;
  }
}

export async function getReleaseByTag(
  token: string,
  owner: string,
  repo: string,
  tag: string,
): Promise<GhRelease | null> {
  try {
    return await gh<GhRelease>(
      token,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases/tags/${encodeURIComponent(tag)}`,
    );
  } catch {
    return null;
  }
}

/** 查今天有哪些檔案被改過（不需要，先保留） */
export async function getBranchHead(
  token: string,
  owner: string,
  repo: string,
  branch: string,
): Promise<string> {
  const ref = await gh<RefInfo>(
    token,
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/ref/heads/${encodeURIComponent(branch)}`,
  );
  return ref.object.sha;
}

/** 取消正在排隊或執行中的 workflow run（停止按鈕會用到） */
export async function cancelWorkflowRun(
  token: string,
  owner: string,
  repo: string,
  runId: number,
): Promise<boolean> {
  try {
    await gh<unknown>(token, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs/${runId}/cancel`, {
      method: 'POST',
    });
    return true;
  } catch {
    return false;
  }
}

export interface GhCommitFile {
  filename: string;
  status: string;
  additions: number;
  deletions: number;
  changes: number;
  patch?: string;
}

export interface GhCommitDetail {
  sha: string;
  html_url?: string;
  message?: string;
  stats?: { additions: number; deletions: number; total: number };
  files?: GhCommitFile[];
}

/** 取 commit 的變更摘要（改了哪些檔、增刪幾行） */
export async function getCommitDetail(
  token: string,
  owner: string,
  repo: string,
  sha: string,
): Promise<GhCommitDetail | null> {
  try {
    const r = await gh<{
      sha: string;
      html_url?: string;
      commit?: { message?: string };
      stats?: { additions: number; deletions: number; total: number };
      files?: GhCommitFile[];
    }>(token, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(sha)}`);
    return {
      sha: r.sha,
      html_url: r.html_url,
      message: r.commit?.message,
      stats: r.stats,
      files: r.files,
    };
  } catch {
    return null;
  }
}

/** GitHub code search：找 repo 裡含關鍵字的檔案與片段（私有 repo 也可以） */
export interface GhCodeSearchItem {
  path: string;
  name?: string;
  text_matches?: Array<{ fragment?: string }>;
}

export async function searchCode(
  token: string,
  owner: string,
  repo: string,
  query: string,
  perPage = 20,
): Promise<GhCodeSearchItem[]> {
  const q = encodeURIComponent(`${query} repo:${owner}/${repo}`);
  const r = await gh<{ items?: GhCodeSearchItem[] }>(
    token,
    `/search/code?q=${q}&per_page=${perPage}`,
    { headers: { Accept: 'application/vnd.github.text-match+json' } },
  );
  return r.items || [];
}

/**
 * 用「新 commit」把分支內容還原成某個舊 commit 的狀態（tree 一樣），
 * 不改寫歷史；建好後把分支 ref 移到新 commit。
 */
export async function revertToTree(
  token: string,
  owner: string,
  repo: string,
  branch: string,
  targetSha: string,
  message: string,
): Promise<{ commit: string }> {
  const target = await gh<{ tree: { sha: string } }>(
    token,
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/commits/${encodeURIComponent(targetSha)}`,
  );
  const ref = await gh<RefInfo>(
    token,
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/ref/heads/${encodeURIComponent(branch)}`,
  );
  const headSha = ref.object.sha;
  const commit = await gh<{ sha: string }>(token, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/commits`, {
    method: 'POST',
    body: JSON.stringify({
      message,
      tree: target.tree.sha,
      parents: headSha ? [headSha] : [],
    }),
  });
  await gh<unknown>(token, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/refs/heads/${encodeURIComponent(branch)}`, {
    method: 'PATCH',
    body: JSON.stringify({ sha: commit.sha, force: false }),
  });
  return { commit: commit.sha };
}


export interface GhRepoItem {
  id: number;
  name: string;
  full_name: string;
  private: boolean;
  default_branch: string;
  updated_at: string;
  html_url: string;
  owner: { login: string };
}

/** 列出 token 這個帳號底下的 repo（最近更新的在前，最多抓 300 個） */
export async function listMyRepos(token: string): Promise<GhRepoItem[]> {
  const out: GhRepoItem[] = [];
  for (let page = 1; page <= 3; page++) {
    const rows = await gh<GhRepoItem[]>(
      token,
      `/user/repos?per_page=100&sort=updated&affiliation=owner,collaborator,organization_member&page=${page}`,
    );
    if (!Array.isArray(rows) || rows.length === 0) break;
    out.push(...rows);
    if (rows.length < 100) break;
  }
  return out;
}

/** 刪除 repo（會刪掉整個 repo，呼叫前一定要先讓使用者確認） */
export async function deleteRepo(token: string, owner: string, repo: string): Promise<void> {
  await gh<unknown>(token, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`, { method: 'DELETE' });
}

// ---------------------------------------------------------------------------
// Actions 編譯產物（artifacts）：查詢大小與清除舊的，避免 GitHub 儲存空間爆掉
// ---------------------------------------------------------------------------

export interface GhArtifact {
  id: number;
  name: string;
  size_in_bytes: number;
  created_at: string;
  expired: boolean;
  workflow_run?: { id: number; head_branch?: string; head_sha?: string };
}

/** 列出一個 repo 的全部編譯產物 */
export async function listArtifacts(
  token: string,
  owner: string,
  repo: string,
): Promise<GhArtifact[]> {
  const out: GhArtifact[] = [];
  for (let page = 1; page <= 20; page++) {
    const r = await gh<{ total_count?: number; artifacts?: GhArtifact[] }>(
      token,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/artifacts?per_page=100&page=${page}`,
    );
    const rows = r.artifacts || [];
    out.push(...rows);
    if (rows.length < 100) break;
  }
  return out;
}

/** 刪除一個編譯產物 */
export async function deleteArtifact(
  token: string,
  owner: string,
  repo: string,
  artifactId: number,
): Promise<void> {
  await gh<unknown>(token, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/artifacts/${artifactId}`, {
    method: 'DELETE',
  });
}

export interface CleanupArtifactsResult {
  removed: number;
  kept: number;
  freedBytes: number;
  failed: number;
  error?: string;
}

/**
 * 清掉一個 repo 舊的編譯產物。
 * keepLatest = true 時保留最新一次編譯（同一個 run）的產物，其餘全刪。
 */
export async function cleanupArtifacts(
  token: string,
  owner: string,
  repo: string,
  keepLatest: boolean,
): Promise<CleanupArtifactsResult> {
  const arts = await listArtifacts(token, owner, repo);
  let keepSet = new Set<number>();
  if (keepLatest && arts.length > 0) {
    // 最新一次編譯：建立時間最新的那個 run 的所有產物
    let latestRunId = 0;
    let latestTime = 0;
    for (const a of arts) {
      const runId = a.workflow_run?.id || 0;
      const t = Date.parse(a.created_at || '') || 0;
      if (runId && (t > latestTime || (t === latestTime && runId > latestRunId))) {
        latestTime = t;
        latestRunId = runId;
      }
    }
    if (latestRunId) {
      keepSet = new Set(
        arts.filter((a) => (a.workflow_run?.id || 0) === latestRunId).map((a) => a.id),
      );
    }
  }
  let removed = 0;
  let freedBytes = 0;
  let failed = 0;
  let firstErr = '';
  for (const a of arts) {
    if (keepSet.has(a.id)) continue;
    try {
      await deleteArtifact(token, owner, repo, a.id);
      removed++;
      freedBytes += a.size_in_bytes || 0;
    } catch (e) {
      failed++;
      if (!firstErr) firstErr = e instanceof Error ? e.message : String(e);
    }
  }
  return { removed, kept: keepSet.size, freedBytes, failed, error: firstErr || undefined };
}

// ---------------------------------------------------------------------------
// 單次編譯的產物與手動觸發 workflow（CEO 查看編譯現場、跑診斷實驗用）
// ---------------------------------------------------------------------------

export interface GhRunArtifact {
  id: number;
  name: string;
  size_in_bytes: number;
  expired: boolean;
  created_at: string;
}

/** 列出某一次 workflow run 上傳的產物 */
export async function listRunArtifacts(
  token: string,
  owner: string,
  repo: string,
  runId: number,
): Promise<GhRunArtifact[]> {
  const r = await gh<{ artifacts?: GhRunArtifact[] }>(
    token,
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs/${runId}/artifacts?per_page=100`,
  );
  return r.artifacts || [];
}

/** 下載一個產物的 zip 原始位元組 */
export async function getArtifactZip(
  token: string,
  owner: string,
  repo: string,
  artifactId: number,
): Promise<Uint8Array> {
  const res = await fetchWithTimeout(API + `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/artifacts/${artifactId}/zip`, {
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: 'Bearer ' + token,
      'X-GitHub-Api-Version': '2022-11-28',
    },
    redirect: 'follow',
  });
  if (!res.ok) throw new Error('下載產物失敗（HTTP ' + res.status + '）');
  return new Uint8Array(await res.arrayBuffer());
}

/** 手動觸發某支 workflow（可帶 inputs）；dispatch 權限不足時回錯誤原因 */
export async function dispatchWorkflowInputs(
  token: string,
  owner: string,
  repo: string,
  workflowFile: string,
  branch: string,
  inputs?: Record<string, string>,
): Promise<{ ok: boolean; error?: string; status?: number }> {
  const name = workflowFile.split('/').pop() || workflowFile;
  try {
    const body: Record<string, unknown> = { ref: branch };
    if (inputs && Object.keys(inputs).length > 0) body.inputs = inputs;
    await gh<unknown>(
      token,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/workflows/${encodeURIComponent(name)}/dispatches`,
      { method: 'POST', body: JSON.stringify(body) },
    );
    return { ok: true };
  } catch (e) {
    return {
      ok: false,
      error: e instanceof Error ? e.message : String(e),
      status: e instanceof GhHttpError ? e.status : undefined,
    };
  }
}

/** 查一支 workflow 是否存在（雲端腳本設定檢查用）；404 代表 repo 裡還沒有這支 workflow */
export async function getWorkflowStatus(
  token: string,
  owner: string,
  repo: string,
  workflowFile: string,
): Promise<{ exists: boolean; state?: string; status?: number; error?: string }> {
  const name = workflowFile.split('/').pop() || workflowFile;
  try {
    const r = await gh<{ state?: string }>(
      token,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/workflows/${encodeURIComponent(name)}`,
    );
    return { exists: true, state: r.state };
  } catch (e) {
    const status = e instanceof GhHttpError ? e.status : undefined;
    return {
      exists: false,
      status,
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

/** 列出某支 workflow 最近的 workflow_dispatch 執行（雲端腳本找自己剛觸發的那次） */
export async function listWorkflowRuns(
  token: string,
  owner: string,
  repo: string,
  workflowFile: string,
  perPage = 10,
): Promise<GhRun[]> {
  const name = workflowFile.split('/').pop() || workflowFile;
  const r = await gh<GhRunList>(
    token,
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/workflows/${encodeURIComponent(name)}/runs?event=workflow_dispatch&per_page=${perPage}`,
  );
  return r.workflow_runs || [];
}

/** 查單一次 workflow run 的狀態 */
export async function getRun(
  token: string,
  owner: string,
  repo: string,
  runId: number,
): Promise<GhRun> {
  return gh<GhRun>(token, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs/${runId}`);
}

/** 建立一個新 repo（雲端腳本自動開通專用公開 repo 用） */
export async function createRepoNamed(
  token: string,
  name: string,
  isPrivate: boolean,
  description?: string,
): Promise<GhRepo> {
  return gh<GhRepo>(token, '/user/repos', {
    method: 'POST',
    body: JSON.stringify({
      name,
      private: isPrivate,
      auto_init: true,
      description: description || '',
      has_issues: false,
      has_wiki: false,
      has_projects: false,
    }),
  });
}

export interface GhFileContent {
  content: string;
  sha: string;
}

/** 讀檔案內容＋sha；檔案不存在回 null（其他錯誤照丟） */
export async function getFileContentWithSha(
  token: string,
  owner: string,
  repo: string,
  path: string,
): Promise<GhFileContent | null> {
  const enc = path.split('/').map((p) => encodeURIComponent(p)).join('/');
  try {
    const data = await gh<{ content?: string; encoding?: string; sha?: string }>(
      token,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${enc}`,
    );
    const content =
      data.content && data.encoding === 'base64' ? fromBase64Utf8(data.content) : data.content || '';
    assertTextContent(content, path);
    return { content, sha: data.sha || '' };
  } catch (e) {
    if (e instanceof GhHttpError && e.status === 404) return null;
    throw e;
  }
}

/** 用 Contents API 新增／更新單一檔案（寫 workflow 檔用；更新要帶原 sha） */
export async function putRepoFile(
  token: string,
  owner: string,
  repo: string,
  path: string,
  content: string,
  message: string,
  sha?: string,
): Promise<void> {
  const enc = path.split('/').map((p) => encodeURIComponent(p)).join('/');
  await gh<unknown>(token, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${enc}`, {
    method: 'PUT',
    body: JSON.stringify({
      message,
      content: base64Utf8(content),
      ...(sha ? { sha } : {}),
    }),
  });
}

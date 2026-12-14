/**
 * GitHub 建置：用使用者自己的 Personal Access Token 打 GitHub API。
 * Token 只存在這台手機（Preferences），不上傳到任何地方。
 */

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
  head_branch?: string;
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

async function gh<T>(token: string, path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(API + path, {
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
    throw new Error(msg);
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
    await gh<unknown>(token, `/repos/${owner}/${repo}`);
    return true;
  } catch {
    return false;
  }
}

/** 建立 repo；已存在的話直接回來（視為更新同一個 App） */
export async function ensureRepo(
  token: string,
  name: string,
  isPrivate: boolean,
): Promise<{ created: boolean }> {
  const user = await getLogin(token);
  const exists = await repoExists(token, user.login, name);
  if (exists) return { created: false };
  await gh<unknown>(token, '/user/repos', {
    method: 'POST',
    body: JSON.stringify({
      name,
      private: isPrivate,
      auto_init: false,
      has_issues: false,
      has_wiki: false,
      has_projects: false,
    }),
  });
  return { created: true };
}

interface TreeEntry {
  path: string;
  mode: '100644';
  type: 'blob';
  sha: string;
}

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
    const blob = await gh<{ sha: string }>(token, `/repos/${owner}/${repo}/git/blobs`, {
      method: 'POST',
      body: JSON.stringify({ content: base64Utf8(content), encoding: 'base64' }),
    });
    entries.push({ path, mode: '100644', type: 'blob', sha: blob.sha });
  }

  let headSha = '';
  let baseTree = '';
  try {
    const ref = await gh<RefInfo>(token, `/repos/${owner}/${repo}/git/ref/heads/main`);
    headSha = ref.object.sha;
    const commit = await gh<CommitInfo>(token, `/repos/${owner}/${repo}/git/commits/${headSha}`);
    baseTree = commit.tree.sha;
  } catch {
    // 還沒有 main：這是第一次
  }

  const treeBody: Record<string, unknown> = { tree: entries };
  if (baseTree) treeBody.base_tree = baseTree;
  const tree = await gh<{ sha: string }>(token, `/repos/${owner}/${repo}/git/trees`, {
    method: 'POST',
    body: JSON.stringify(treeBody),
  });

  const commitBody: Record<string, unknown> = { message, tree: tree.sha };
  if (headSha) commitBody.parents = [headSha];
  const commit = await gh<{ sha: string }>(token, `/repos/${owner}/${repo}/git/commits`, {
    method: 'POST',
    body: JSON.stringify(commitBody),
  });

  if (headSha) {
    await gh<unknown>(token, `/repos/${owner}/${repo}/git/refs/heads/main`, {
      method: 'PATCH',
      body: JSON.stringify({ sha: commit.sha, force: true }),
    });
  } else {
    await gh<unknown>(token, `/repos/${owner}/${repo}/git/refs`, {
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
  const blob = await gh<{ sha: string }>(token, `/repos/${owner}/${repo}/git/blobs`, {
    method: 'POST',
    body: JSON.stringify({ content: zipBase64, encoding: 'base64' }),
  });
  const entries: TreeEntry[] = [
    { path: 'project.zip', mode: '100644', type: 'blob', sha: blob.sha },
  ];
  for (const [path, content] of Object.entries(extra)) {
    const b = await gh<{ sha: string }>(token, `/repos/${owner}/${repo}/git/blobs`, {
      method: 'POST',
      body: JSON.stringify({ content: base64Utf8(content), encoding: 'base64' }),
    });
    entries.push({ path, mode: '100644', type: 'blob', sha: b.sha });
  }

  let headSha = '';
  let baseTree = '';
  try {
    const ref = await gh<RefInfo>(token, `/repos/${owner}/${repo}/git/ref/heads/main`);
    headSha = ref.object.sha;
    const commit = await gh<CommitInfo>(token, `/repos/${owner}/${repo}/git/commits/${headSha}`);
    baseTree = commit.tree.sha;
  } catch {
    /* 第一次 */
  }
  const treeBody: Record<string, unknown> = { tree: entries };
  if (baseTree) treeBody.base_tree = baseTree;
  const tree = await gh<{ sha: string }>(token, `/repos/${owner}/${repo}/git/trees`, {
    method: 'POST',
    body: JSON.stringify(treeBody),
  });
  const commitBody: Record<string, unknown> = { message, tree: tree.sha };
  if (headSha) commitBody.parents = [headSha];
  const commit = await gh<{ sha: string }>(token, `/repos/${owner}/${repo}/git/commits`, {
    method: 'POST',
    body: JSON.stringify(commitBody),
  });
  if (headSha) {
    await gh<unknown>(token, `/repos/${owner}/${repo}/git/refs/heads/main`, {
      method: 'PATCH',
      body: JSON.stringify({ sha: commit.sha, force: true }),
    });
  } else {
    await gh<unknown>(token, `/repos/${owner}/${repo}/git/refs`, {
      method: 'POST',
      body: JSON.stringify({ ref: 'refs/heads/main', sha: commit.sha }),
    });
  }
  return { commit: commit.sha, branch: 'main' };
}

/** 手動觸發 workflow（push 本身也會觸發，這一步是保險） */
export async function dispatchBuild(token: string, owner: string, repo: string): Promise<boolean> {
  try {
    await gh<unknown>(token, `/repos/${owner}/${repo}/actions/workflows/build.yml/dispatches`, {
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
      `/repos/${owner}/${repo}/actions/runs?per_page=5`,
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
    return await gh<GhRelease>(token, `/repos/${owner}/${repo}/releases/latest`);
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

// CEO 資料安全純邏輯（v0.50.88）：checkpoint 合併/身分驗證、產物大小上限、
// 編譯 run 配對、commit 遠端衝突、delete/append 判定。
// 不 import 有副作用模組，Node runtime test 可直接載入。

// ---------------------------------------------------------------------------
// Checkpoint：合併而非覆蓋＋身分（repo/baseHeadSha/fingerprint）驗證
// ---------------------------------------------------------------------------

export interface CheckpointLike {
  stagedWrites: Record<string, string>;
  stagedDeletes: string[];
  filesTouched: string[];
  selfChecked: boolean;
  messages?: Array<{ role: 'user' | 'assistant'; content: string }>;
  mode?: 'plan' | 'exec' | 'assistant';
  state?: Record<string, unknown>;
  /** 身分：這份暫存是基於哪個 repo 的哪個 commit 做的 */
  repo?: string;
  baseHeadSha?: string;
  fingerprint?: string;
  /** 呼叫端宣告 stagedWrites/stagedDeletes 是完整快照（可縮小），非增量合併 */
  stagedSnapshot?: boolean;
  updatedAt?: number;
}

function hashText(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 + c, 31) >>> 0;
  }
  return h1.toString(36) + '-' + h2.toString(36) + '-' + text.length.toString(36);
}

/** checkpoint 指紋：repo＋baseHead＋暫存內容，任一被竄改/串到別任務就對不上 */
export function checkpointFingerprint(cp: {
  repo?: string;
  baseHeadSha?: string;
  stagedWrites: Record<string, string>;
  stagedDeletes: string[];
}): string {
  const writes = Object.keys(cp.stagedWrites || {})
    .sort()
    .map((p) => p + '=' + hashText(cp.stagedWrites[p] || ''))
    .join('|');
  const deletes = [...(cp.stagedDeletes || [])].sort().join('|');
  return hashText((cp.repo || '') + '@' + (cp.baseHeadSha || '') + '#' + writes + '#' + deletes);
}

/**
 * 合併 checkpoint：新寫入只蓋它有帶的欄位，沒帶的（messages/mode/state/
 * 身分）保留舊的——persistCheckpoint（只有暫存）不再洗掉提問暫停的對話。
 * staged 預設增量合併（writes 疊加、deletes 聯集且刪除勝過舊 write）；
 * 呼叫端帶 stagedSnapshot 時 staged 視為完整快照（允許縮小，例如刪掉
 * 暫存檔），但其他欄位仍合併保留。
 */
export function mergeCheckpoint<T extends CheckpointLike>(old: T | null, incoming: T): T {
  if (!old) {
    const { stagedSnapshot: _drop, ...rest } = incoming;
    return { ...rest, fingerprint: checkpointFingerprint(incoming) } as T;
  }
  const snapshot = !!incoming.stagedSnapshot;
  const stagedWrites = snapshot
    ? { ...(incoming.stagedWrites || {}) }
    : { ...(old.stagedWrites || {}), ...(incoming.stagedWrites || {}) };
  let stagedDeletes = snapshot
    ? [...(incoming.stagedDeletes || [])]
    : [...new Set([...(old.stagedDeletes || []), ...(incoming.stagedDeletes || [])])];
  if (!snapshot) {
    // 增量合併時：新 write 勝過舊 delete；新 delete 勝過舊 write
    const newWrites = new Set(Object.keys(incoming.stagedWrites || {}));
    stagedDeletes = stagedDeletes.filter((p) => !newWrites.has(p));
    for (const p of incoming.stagedDeletes || []) delete stagedWrites[p];
  } else {
    for (const p of stagedDeletes) delete stagedWrites[p];
  }
  const merged: T = {
    ...old,
    ...incoming,
    stagedWrites,
    stagedDeletes,
    filesTouched: [...new Set([...(old.filesTouched || []), ...(incoming.filesTouched || [])])],
    messages: incoming.messages ?? old.messages,
    mode: incoming.mode ?? old.mode,
    state: incoming.state ?? old.state,
    repo: incoming.repo ?? old.repo,
    baseHeadSha: incoming.baseHeadSha ?? old.baseHeadSha,
  };
  delete (merged as CheckpointLike).stagedSnapshot;
  merged.fingerprint = checkpointFingerprint(merged);
  return merged;
}

/**
 * 還原前驗證身分：repo 對不上或指紋對不上就丟棄（串到別的 repo/任務的
 * 暫存絕不套用）。舊版 checkpoint 沒有身分欄位：放行一次（下次存檔補上）。
 * baseHeadSha 與目前遠端不同不丟棄——commit 時逐檔衝突檢查把關。
 */
export function validateCheckpointIdentity(
  cp: CheckpointLike | null,
  repo: string,
): { ok: boolean; reason?: string; legacy?: boolean } {
  if (!cp) return { ok: false, reason: '沒有 checkpoint' };
  if (!cp.repo && !cp.fingerprint) return { ok: true, legacy: true };
  if (cp.repo && repo && cp.repo.toLowerCase() !== repo.toLowerCase()) {
    return { ok: false, reason: `checkpoint 屬於 ${cp.repo}，不是目前的 ${repo}` };
  }
  if (cp.fingerprint && cp.fingerprint !== checkpointFingerprint(cp)) {
    return { ok: false, reason: 'checkpoint 指紋對不上（內容可能損壞或被串改）' };
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// view_artifact 大小上限（防 zip bomb / 手機記憶體爆掉）
// ---------------------------------------------------------------------------

export const ARTIFACT_CAPS = {
  /** 產物 zip 本身（size_in_bytes 與實際下載位元組都查） */
  artifactBytes: 48 * 1024 * 1024,
  /** zip 內檔案數 */
  entries: 1000,
  /** 單檔解壓後大小 */
  perFileBytes: 16 * 1024 * 1024,
  /** 全部解壓後總大小 */
  totalBytes: 96 * 1024 * 1024,
} as const;

export function artifactSizeViolation(sizeInBytes: number, zipBytes?: number): string | null {
  const cap = ARTIFACT_CAPS.artifactBytes;
  if (sizeInBytes > cap) {
    return `產物 ${(sizeInBytes / 1048576).toFixed(1)} MB 超過上限 ${(cap / 1048576).toFixed(0)} MB，不下載解壓`;
  }
  if (typeof zipBytes === 'number' && zipBytes > cap) {
    return `下載的產物 ${(zipBytes / 1048576).toFixed(1)} MB 超過上限 ${(cap / 1048576).toFixed(0)} MB，不解壓`;
  }
  return null;
}

/** 解壓前逐檔檢查（fflate filter 用）：回傳違規訊息或 null；累計由呼叫端維護 */
export function artifactEntryViolation(
  entry: { name: string; originalSize: number },
  seen: { entries: number; totalBytes: number },
): string | null {
  if (seen.entries + 1 > ARTIFACT_CAPS.entries) {
    return `產物內檔案超過 ${ARTIFACT_CAPS.entries} 個，不解壓`;
  }
  if (entry.originalSize > ARTIFACT_CAPS.perFileBytes) {
    return `產物內 ${entry.name} 解壓後 ${(entry.originalSize / 1048576).toFixed(1)} MB，超過單檔上限 ${(ARTIFACT_CAPS.perFileBytes / 1048576).toFixed(0)} MB，不解壓`;
  }
  if (seen.totalBytes + entry.originalSize > ARTIFACT_CAPS.totalBytes) {
    return `產物解壓總大小超過上限 ${(ARTIFACT_CAPS.totalBytes / 1048576).toFixed(0)} MB，不解壓`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// 編譯 run 配對：workflow path/name＋event＋head_sha 全對才算這次編譯
// ---------------------------------------------------------------------------

export interface RunLike {
  id: number;
  head_sha?: string;
  head_branch?: string;
  event?: string;
  name?: string;
  path?: string;
  created_at?: string;
}

/** 已知的 build workflow：build.yml 優先；只有一支時就是它；多支只認 build 命名 */
export function knownBuildWorkflow(workflowPaths: string[]): string | null {
  const paths = [...new Set(workflowPaths)].filter((p) =>
    /^\.github\/workflows\/[^/]+\.ya?ml$/i.test(p),
  );
  if (!paths.length) return null;
  const exact = paths.find((p) => /(^|\/)build\.ya?ml$/i.test(p));
  if (exact) return exact;
  if (paths.length === 1) return paths[0];
  const named = paths.find((p) =>
    /(^|\/)(build|android|ci)[^/]*\.ya?ml$/i.test(p) || /build[^/]*\.ya?ml$/i.test(p),
  );
  return named || null;
}

function runMatchesWorkflow(run: RunLike, buildPath: string | null): boolean {
  if (!buildPath) return false;
  if (run.path) return run.path.toLowerCase() === buildPath.toLowerCase();
  // API 沒回 path 時退而比對 workflow 名稱（範本 name: build-apk；或檔名去副檔名）
  const base = (buildPath.split('/').pop() || '').replace(/\.ya?ml$/i, '').toLowerCase();
  const name = (run.name || '').trim().toLowerCase();
  return !!name && (name === base || name === 'build-apk' || name === base + '-apk');
}

/**
 * 找這次 commit 的編譯 run：必須是已知 build workflow、event 是
 * push/workflow_dispatch、head_sha 正好是這次 commit。其他 workflow
 * （診斷、雲端腳本、release）同 sha 也不誤配；不再用「時間新」猜。
 */
export function matchBuildRun<T extends RunLike>(
  runs: T[],
  opts: { branch: string; headSha: string; workflowPaths: string[] },
): T | null {
  const buildPath = knownBuildWorkflow(opts.workflowPaths);
  if (!buildPath || !opts.headSha) return null;
  return (
    runs.find(
      (r) =>
        r.head_sha === opts.headSha &&
        (!r.head_branch || r.head_branch === opts.branch) &&
        (r.event === 'push' || r.event === 'workflow_dispatch') &&
        runMatchesWorkflow(r, buildPath),
    ) || null
  );
}

// ---------------------------------------------------------------------------
// commit 遠端衝突：遠端 head 變了時逐檔比對，動到同一檔就中止
// ---------------------------------------------------------------------------

/**
 * staged 路徑中，遠端版本與開始工作時的 base 版本不同的就是衝突
 * （含遠端新增了同名檔、刪掉了要改的檔）。base/remote 都是 path→blob sha。
 */
export function commitConflicts(
  stagedPaths: string[],
  baseShas: Record<string, string>,
  remoteShas: Record<string, string>,
): string[] {
  return stagedPaths.filter((p) => (baseShas[p] || '') !== (remoteShas[p] || ''));
}

// ---------------------------------------------------------------------------
// delete_file / append_file 判定
// ---------------------------------------------------------------------------

/**
 * 刪檔判定：暫存編輯的是 base 既有檔時，移除暫存還不夠，必須排入
 * stagedDeletes 真的刪掉 GitHub 上的檔；純暫存新檔移除暫存即可。
 */
export function deleteStagedDecision(input: {
  hasStagedWrite: boolean;
  inBase: boolean;
  inTree: boolean;
}): 'staged-delete' | 'remove-staged' | 'missing' {
  if (input.inBase) return 'staged-delete';
  if (input.hasStagedWrite) return 'remove-staged';
  if (input.inTree) return 'staged-delete';
  return 'missing';
}

/** append 讀既有檔失敗：只有 404（檔案真的不存在）可以當新檔，其餘中止 */
export function appendReadFailureAction(status: number | undefined): 'new-file' | 'abort' {
  return status === 404 ? 'new-file' : 'abort';
}

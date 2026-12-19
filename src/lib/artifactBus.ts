// 統一產物索引（強化階段 4 後續：ArtifactBus）。
// 目的：圖片／影片／音訊／APK／文字產物散在對談訊息（Preferences＋media 檔案）、
// CEO 任務 artifacts（記憶體＋任務訊息）、編譯紀錄（APK 網址）等不同地方，
// 這一層只做「索引」：登記產物在哪、什麼時候、誰產生的，方便日後跨分頁查詢。
// 鐵則：索引絕不存 base64 本體。產物只有 dataURL 時，呼叫端要給既有儲存位置的
// 參照（storage-ref，例如 'ceo:<taskId>:art_3'）；給不出參照就跳過登記並回原因。
// 不遷移既有儲存、不改變任何流程；寫入失敗一律吞掉。只存手機 localStorage，不上傳。

import { recordDiag, redactSecrets } from './diagnostics';
import { makeId as makeUtilId } from './util';
import { backupCorruptValue } from './storageCore';
import { cleanArtifactRecords, isFragmentArtifact } from './artifactCleanupCore';

export { cleanArtifactRecords, isFragmentArtifact } from './artifactCleanupCore';

export type ArtifactKind = 'image' | 'video' | 'audio' | 'apk' | 'file' | 'text';
export type ArtifactSource = 'ceo' | 'chat' | 'roundtable' | 'build' | 'tool';
/** file=App 資料夾檔案網址／路徑；url=http(s) 網址；storage-ref=既有儲存位置的參照 */
export type ArtifactLocatorType = 'file' | 'url' | 'storage-ref';

export interface ArtifactRecord {
  id: string;
  kind: ArtifactKind;
  createdAt: number;
  source: ArtifactSource;
  /** 產生它的工具名（例如 generate_image_local），未知可省略 */
  tool?: string;
  /** TaskMachine 的任務 id（ceo 任務 id、chat:<msgId>、build:<id>…） */
  taskId?: string;
  /** 標題／說明（已遮蔽、截斷） */
  label: string;
  locatorType: ArtifactLocatorType;
  /** 檔案網址／路徑、http 網址或儲存參照；永遠不是 base64 本體 */
  locator: string;
  sizeBytes?: number;
  mime?: string;
  contentHash?: string;
}

const STORE_KEY = 'ai-company-artifact-bus-v1';
const MAX_RECORDS = 500;
const MAX_LABEL = 120;
const MAX_LOCATOR = 1000;

const KINDS: ArtifactKind[] = ['image', 'video', 'audio', 'apk', 'file', 'text'];
const SOURCES: ArtifactSource[] = ['ceo', 'chat', 'roundtable', 'build', 'tool'];
const LOCATOR_TYPES: ArtifactLocatorType[] = ['file', 'url', 'storage-ref'];

function clean(text: unknown, max: number): string {
  return redactSecrets(String(text ?? '')).slice(0, max);
}

/** locator 網址 query 裡的祕密參數遮蔽（key/token/signature 等），其餘參數保留 */
export function redactLocatorQuery(locator: string): string {
  return redactSecrets(
    String(locator ?? '').replace(
      /([?&](?:key|api[_-]?key|access[_-]?token|refresh[_-]?token|token|password|passwd|secret|auth|authorization|signature|sig|x-amz-signature|x-goog-signature)=)[^&#\s"']+/gi,
      '$1[已遮蔽]',
    ),
  );
}

/** 這個值看起來像 base64 本體或 dataURL 本體嗎？索引一律拒收。 */
export function looksLikeBase64Payload(value: string): boolean {
  const v = String(value || '').trim();
  if (/^data:[^,]*;base64,/i.test(v)) return true;
  // 純 base64 長字串（沒有路徑分隔符與副檔名結構）也視為本體
  if (v.length > 512 && /^[A-Za-z0-9+/=\s]+$/.test(v)) return true;
  return false;
}

function isRecord(x: unknown): x is ArtifactRecord {
  if (!x || typeof x !== 'object') return false;
  const r = x as Record<string, unknown>;
  return (
    typeof r.id === 'string' &&
    !!r.id &&
    KINDS.includes(r.kind as ArtifactKind) &&
    SOURCES.includes(r.source as ArtifactSource) &&
    LOCATOR_TYPES.includes(r.locatorType as ArtifactLocatorType) &&
    typeof r.locator === 'string' &&
    !!r.locator &&
    !looksLikeBase64Payload(r.locator)
  );
}

function load(): ArtifactRecord[] {
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(STORE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) {
      backupCorruptValue(STORE_KEY, raw);
      recordDiag({ category: 'parse', source: 'artifactBus.load', message: '產物索引格式不是陣列，已備份 _corrupt 後忽略' });
      return [];
    }
    return parsed.filter(isRecord).map((r) => ({
      ...r,
      label: clean(r.label, MAX_LABEL),
      locator: redactLocatorQuery(r.locator).slice(0, MAX_LOCATOR),
      createdAt: Number(r.createdAt) || Date.now(),
    }));
  } catch (e) {
    if (raw) backupCorruptValue(STORE_KEY, raw);
    recordDiag({
      category: 'parse',
      source: 'artifactBus.load',
      message: '產物索引讀取失敗，已備份 _corrupt 後忽略：' + (e instanceof Error ? e.message : String(e)),
    });
    return [];
  }
}

function save(records: ArtifactRecord[]): boolean {
  try {
    const out = records.length > MAX_RECORDS ? records.slice(records.length - MAX_RECORDS) : records;
    localStorage.setItem(STORE_KEY, JSON.stringify(out));
    return true;
  } catch (e) {
    // 存不下不能影響主流程，但要留診斷，否則索引悄悄消失無從查起
    recordDiag({
      category: 'unknown',
      source: 'artifactBus.save',
      message: '產物索引寫入失敗：' + (e instanceof Error ? e.message : String(e)),
    });
    return false;
  }
}


/** 開啟產物紀錄時自動清理舊碎片（v0.50.109），回傳移除筆數 */
export function cleanupArtifacts(): number {
  try {
    const before = load();
    const after = cleanArtifactRecords(before);
    if (after.length !== before.length) save(after);
    return before.length - after.length;
  } catch {
    return 0;
  }
}

export interface ArtifactInput {
  kind: ArtifactKind;
  source: ArtifactSource;
  tool?: string;
  taskId?: string;
  label?: string;
  locatorType: ArtifactLocatorType;
  locator: string;
  sizeBytes?: number;
  mime?: string;
  contentHash?: string;
}

export type RegisterResult =
  | { ok: true; record: ArtifactRecord; deduped: boolean }
  | { ok: false; reason: string };

/**
 * 登記一筆產物。同 locator 已存在就回傳既有的（去重，不重複登記）。
 * locator 是 dataURL／base64 本體時拒收——索引不存本體，請改給檔案網址或儲存參照。
 */
export function registerArtifact(input: ArtifactInput): RegisterResult {
  try {
    const locator = redactLocatorQuery(String(input.locator || '').trim());
    if (!locator) return { ok: false, reason: 'locator 為空' };
    if (looksLikeBase64Payload(locator)) {
      return { ok: false, reason: 'locator 是 base64 本體，索引不存本體' };
    }
    if (!KINDS.includes(input.kind)) return { ok: false, reason: 'kind 不合法' };
    if (!SOURCES.includes(input.source)) return { ok: false, reason: 'source 不合法' };
    if (!LOCATOR_TYPES.includes(input.locatorType)) return { ok: false, reason: 'locatorType 不合法' };
    if (isFragmentArtifact(input)) {
      return { ok: false, reason: '片段產物不登記（只留完整報告/圖片/影片/檔案/APK）' };
    }
    const records = load();
    const existing = records.find((r) => r.locatorType === input.locatorType && r.locator === locator) ||
      (input.contentHash ? records.find((r) => r.contentHash === input.contentHash && r.kind === input.kind) : undefined) ||
      // 同一份報告（同任務同標題）只登記一次（v0.50.109 去重）
      (input.tool === 'report-autosave'
        ? records.find((r) => r.tool === 'report-autosave' && r.taskId === input.taskId && r.label === clean(input.label, MAX_LABEL))
        : undefined);
    if (existing) return { ok: true, record: existing, deduped: true };
    const rec: ArtifactRecord = {
      id: makeUtilId('artb_'),
      kind: input.kind,
      createdAt: Date.now(),
      source: input.source,
      tool: input.tool ? clean(input.tool, 60) : undefined,
      taskId: input.taskId || undefined,
      label: clean(input.label, MAX_LABEL),
      locatorType: input.locatorType,
      locator: locator.slice(0, MAX_LOCATOR),
      sizeBytes:
        typeof input.sizeBytes === 'number' && Number.isFinite(input.sizeBytes) && input.sizeBytes >= 0
          ? Math.round(input.sizeBytes)
          : undefined,
      mime: input.mime ? clean(input.mime, 80) : undefined,
      contentHash: input.contentHash ? clean(input.contentHash, 80) : undefined,
    };
    records.push(rec);
    save(records);
    return { ok: true, record: rec, deduped: false };
  } catch (e) {
    recordDiag({
      category: 'unknown',
      source: 'artifactBus.register',
      message: '產物登記失敗：' + (e instanceof Error ? e.message : String(e)),
    });
    return { ok: false, reason: '登記失敗' };
  }
}

export interface ArtifactQuery {
  kind?: ArtifactKind;
  source?: ArtifactSource;
  taskId?: string;
  limit?: number;
}

/** 查詢產物（新到舊）。 */
export function listArtifacts(query: ArtifactQuery = {}): ArtifactRecord[] {
  try {
    cleanupArtifacts(); // 開啟就清舊碎片（v0.50.109）
    let out = load();
    if (query.kind) out = out.filter((r) => r.kind === query.kind);
    if (query.source) out = out.filter((r) => r.source === query.source);
    if (query.taskId) out = out.filter((r) => r.taskId === query.taskId);
    out = out.slice().reverse();
    if (typeof query.limit === 'number' && query.limit > 0) out = out.slice(0, query.limit);
    return out;
  } catch (e) {
    recordDiag({
      category: 'parse',
      source: 'artifactBus.list',
      message: '產物索引查詢失敗：' + (e instanceof Error ? e.message : String(e)),
    });
    return [];
  }
}

export function artifactSummary(): { total: number; byKind: Partial<Record<ArtifactKind, number>> } {
  const byKind: Partial<Record<ArtifactKind, number>> = {};
  let total = 0;
  try {
    cleanupArtifacts();
    for (const r of load()) {
      total += 1;
      byKind[r.kind] = (byKind[r.kind] || 0) + 1;
    }
  } catch {
    /* 摘要失敗回空 */
  }
  return { total, byKind };
}

/**
 * 由產物值推斷 locator：http→url、檔案網址／路徑→file、dataURL→需要呼叫端給參照。
 * 回傳 null 表示只有本體、沒有可登記的位置（呼叫端應跳過或補 storageRef）。
 */
export function locatorForValue(
  value: string,
  storageRef?: string,
): { locatorType: ArtifactLocatorType; locator: string; mime?: string; sizeBytes?: number } | null {
  const v = String(value || '').trim();
  if (!v) return null;
  if (/^https?:\/\//i.test(v)) return { locatorType: 'url', locator: redactLocatorQuery(v) };
  const m = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(v);
  if (m) {
    if (!storageRef) return null;
    const payload = m[3] || '';
    return {
      locatorType: 'storage-ref',
      locator: storageRef,
      mime: m[1] || undefined,
      sizeBytes: m[2] ? Math.floor((payload.length * 3) / 4) : payload.length,
    };
  }
  if (looksLikeBase64Payload(v)) return null;
  return { locatorType: 'file', locator: redactLocatorQuery(v) };
}

/** 內容 hash（FNV-1a，索引去重用，不存本體） */
export function artifactContentHash(value: string): string {
  let h = 0x811c9dc5;
  const v = String(value || '');
  for (let i = 0; i < v.length; i++) { h ^= v.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return 'fnv' + (h >>> 0).toString(36) + '_' + v.length;
}

// 專案記憶 → 結構化長期記憶的一次性遷移規劃（v0.50.75，純函式可測）。
// 使用者決定拿掉專案記憶編輯 UI；既有慣例／筆記／上次成果／專案地圖
// 併入長期記憶（decisions 類），CEO 仍讀得到，也能在長期記憶設定裡管理。
// 長期記憶單條上限 300 字，長內容分段；主題帶內容 hash，重跑不重複。

export interface MigratableRepoMemory {
  repo: string;
  notes?: string[];
  conventions?: string[];
  lastSummary?: string;
  /** 已格式化好的專案地圖文字（呼叫端用 formatProjectMap 產生） */
  projectMapText?: string;
}

export interface MigrationEntry {
  category: 'decisions';
  subject: string;
  text: string;
  source: 'manual';
}

const CHUNK = 260;

function hash8(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
  return h.toString(36).padStart(6, '0').slice(-6);
}

/** 依換行優先切段，每段不超過 CHUNK 字，不遺失內容 */
export function chunkText(text: string, max = CHUNK): string[] {
  const clean = String(text || '').trim();
  if (!clean) return [];
  if (clean.length <= max) return [clean];
  const out: string[] = [];
  let rest = clean;
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n', max);
    if (cut < max * 0.4) cut = rest.lastIndexOf(' ', max);
    if (cut < max * 0.4) cut = max;
    out.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) out.push(rest);
  return out.filter(Boolean);
}

function repoLabel(repo: string): string {
  const r = String(repo || '').trim();
  if (!r || r === '_assistant') return '助理';
  return r.split('/').pop() || r;
}

/**
 * 把所有 repo 的專案記憶規劃成長期記憶條目：
 * - 慣例／筆記逐條，內容相同（正規化後）只留一條
 * - 上次成果與專案地圖整段分段
 * - 主題 = 專案:<repo> <種類> <hash>，同內容重跑主題相同，upsert 冪等
 */
export function planProjectMemoryMigration(mems: MigratableRepoMemory[]): MigrationEntry[] {
  const out: MigrationEntry[] = [];
  const seen = new Set<string>();
  const push = (repo: string, kind: string, raw: string) => {
    const text = String(raw || '').trim();
    if (!text) return;
    const dedupeKey = text.toLowerCase().replace(/\s+/g, '');
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    const chunks = chunkText(text);
    chunks.forEach((chunk, i) => {
      const part = chunks.length > 1 ? ` (${i + 1}/${chunks.length})` : '';
      out.push({
        category: 'decisions',
        subject: `專案:${repoLabel(repo)} ${kind}${part} ${hash8(text + '#' + i)}`.slice(0, 60),
        text: chunk,
        source: 'manual',
      });
    });
  };
  for (const mem of mems || []) {
    for (const c of mem.conventions || []) push(mem.repo, '慣例', c);
    for (const n of mem.notes || []) push(mem.repo, '筆記', n);
    if (mem.lastSummary) push(mem.repo, '上次成果', mem.lastSummary);
    if (mem.projectMapText) push(mem.repo, '地圖', mem.projectMapText);
  }
  return out;
}

/** 這個 repo 有沒有需要遷移的內容 */
export function hasMigratableContent(mem: MigratableRepoMemory): boolean {
  return Boolean(
    (mem.conventions && mem.conventions.some((s) => s.trim())) ||
      (mem.notes && mem.notes.some((s) => s.trim())) ||
      (mem.lastSummary && mem.lastSummary.trim()) ||
      (mem.projectMapText && mem.projectMapText.trim()),
  );
}

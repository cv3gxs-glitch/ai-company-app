// Artifact 互動卡片核心（v0.50.82）：把助理訊息裡的結構化區塊
// （markdown 表格、key-value 清單、數字序列）辨識成可點的卡片資料。
// 純函式、零 import，方便 node --experimental-transform-types 直接測。
// 鐵則：辨識不到就回 null，呼叫端照原樣畫純文字／清單，絕不弄壞一般回覆；
// 程式碼區塊由 Markdown 解析器先切走，這裡永遠不會碰到 code fence 內容。

export interface KvPair {
  key: string;
  value: string;
}

export interface ChartPoint {
  label: string;
  value: number;
  /** 原始顯示文字（保留單位／%／千分位） */
  display: string;
}

export interface BarChart {
  title: string;
  points: ChartPoint[];
  maxAbs: number;
}

export const CHART_MAX_POINTS = 12;
export const KV_MIN_PAIRS = 3;

/** 去掉 inline markdown 標記，只留可讀文字（複製／標籤／圖表標題用） */
export function stripInline(s: string): string {
  return String(s ?? '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .trim();
}

const NUM_RE =
  /^([+-]?)\s*(?:NT\$|US\$|\$|¥|€|£)?\s*(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)\s*(%|萬|億|千|k|K|M|m)?\s*(?:元|美元|台幣|人|次|件|個|分|秒|分鐘|小時|天|月|年|GB|MB|KB|ms|s)?$/;

/**
 * 解析一個數字儲存格：支援千分位、%、貨幣符號、括號負數、萬／億倍率、
 * 常見單位尾綴。解析不了（日期、範圍、文字）回 null，不猜。
 */
export function parseNumberCell(raw: string): number | null {
  let s = stripInline(raw).replace(/\s+/g, ' ').trim();
  if (!s) return null;
  let sign = 1;
  // 會計式負數 (1,200)
  const paren = /^\((.+)\)$/.exec(s);
  if (paren) {
    sign = -1;
    s = paren[1].trim();
  }
  // 日期／時間／範圍／比例不是單一數字，畫成長條會誤導
  if (/^\d{4}[-/]\d{1,2}([-/]\d{1,2})?$/.test(s)) return null;
  if (/^\d{1,2}:\d{2}/.test(s)) return null;
  if (/[~～]/.test(s) || /\d\s*[-–]\s*\d/.test(s.replace(/^-/, ''))) return null;
  const m = NUM_RE.exec(s);
  if (!m) return null;
  const base = Number(m[2].replace(/,/g, ''));
  if (!Number.isFinite(base)) return null;
  const mult =
    m[3] === '億' ? 1e8 : m[3] === '萬' ? 1e4 : m[3] === '千' || m[3] === 'k' || m[3] === 'K' ? 1e3 : m[3] === 'M' || m[3] === 'm' ? 1e6 : 1;
  const v = sign * (m[1] === '-' ? -1 : 1) * base * mult;
  return Number.isFinite(v) ? v : null;
}

function chartFromPoints(title: string, raw: ChartPoint[]): BarChart | null {
  const points = raw.slice(0, CHART_MAX_POINTS);
  if (points.length < 2) return null;
  const maxAbs = Math.max(...points.map((p) => Math.abs(p.value)));
  if (!Number.isFinite(maxAbs) || maxAbs <= 0) return null;
  // 全部同值畫出來是等長條，沒有資訊量，交回表格／清單
  if (points.every((p) => p.value === points[0].value)) return null;
  return { title: stripInline(title), points, maxAbs };
}

/**
 * 從表格找可畫長條圖的數字欄：第一欄當標籤，其餘欄逐欄檢查，
 * 至少 2 列、且該欄 ≥70% 列可解析為數字（其餘列跳過）。
 * 找不到回 null（純文字比較表就只畫表格）。
 */
export function chartFromTable(head: string[], rows: string[][]): BarChart | null {
  if (head.length < 2 || rows.length < 2) return null;
  for (let col = 1; col < head.length; col += 1) {
    const points: ChartPoint[] = [];
    let numeric = 0;
    for (const row of rows) {
      const label = stripInline(row[0] ?? '');
      const cell = row[col] ?? '';
      const v = parseNumberCell(cell);
      if (v === null || !label) continue;
      numeric += 1;
      points.push({ label, value: v, display: stripInline(cell) });
    }
    if (points.length >= 2 && numeric / rows.length >= 0.7) {
      const chart = chartFromPoints(head[col] ?? '', points);
      if (chart) return chart;
    }
  }
  return null;
}

/** key-value 清單裡的值若多半是數字，也能畫長條圖 */
export function chartFromKv(pairs: KvPair[]): BarChart | null {
  if (pairs.length < 2) return null;
  const points: ChartPoint[] = [];
  for (const p of pairs) {
    const v = parseNumberCell(p.value);
    if (v !== null) points.push({ label: p.key, value: v, display: p.value });
  }
  if (points.length < 2 || points.length / pairs.length < 0.7) return null;
  return chartFromPoints('', points);
}

const KV_RE = /^\s*(?:\*\*([^*]{1,30})\*\*|([^:：\n]{1,30}))\s*[:：]\s*(.+)$/;

/**
 * 從清單項目辨識 key-value：至少 3 項、≥70% 符合「鍵：值」、
 * 鍵不含句讀（避免把一般句子誤判）。不符合回 null，照原清單畫。
 */
export function kvFromListItems(items: string[]): KvPair[] | null {
  if (items.length < KV_MIN_PAIRS) return null;
  const pairs: KvPair[] = [];
  for (const item of items) {
    const m = KV_RE.exec(item.trim());
    if (!m) continue;
    const key = stripInline(m[1] ?? m[2] ?? '');
    const value = stripInline(m[3] ?? '');
    if (!key || !value || /[。！？；]/.test(key)) continue;
    // 網址的 https: 不是 key-value
    if (/^https?$/i.test(key)) continue;
    pairs.push({ key, value });
  }
  if (pairs.length < KV_MIN_PAIRS || pairs.length / items.length < 0.7) return null;
  return pairs;
}

/** 段落裡逐行 key-value（沒有清單符號的「鍵：值」連續行） */
export function kvFromParagraph(text: string): KvPair[] | null {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  if (lines.length < KV_MIN_PAIRS) return null;
  return kvFromListItems(lines);
}

export function tableToMarkdown(head: string[], rows: string[][]): string {
  const esc = (c: string) => stripInline(c).replace(/\|/g, '\\|');
  const lines = [
    '| ' + head.map(esc).join(' | ') + ' |',
    '| ' + head.map(() => '---').join(' | ') + ' |',
    ...rows.map((r) => '| ' + head.map((_, j) => esc(r[j] ?? '')).join(' | ') + ' |'),
  ];
  return lines.join('\n');
}

export function kvToText(pairs: KvPair[]): string {
  return pairs.map((p) => `${p.key}：${p.value}`).join('\n');
}

export function chartToText(chart: BarChart): string {
  const head = chart.title ? chart.title + '\n' : '';
  return head + chart.points.map((p) => `${p.label}：${p.display}`).join('\n');
}

/** 穩定雜湊（FNV-1a）：同一份報告重複渲染只登記一次（ArtifactBus 去重鍵） */
export function hashText(text: string): string {
  let h = 0x811c9dc5;
  const s = String(text ?? '');
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36) + '_' + s.length.toString(36);
}

export interface ReportInfo {
  isReport: boolean;
  title: string;
  hasTable: boolean;
  headingCount: number;
}

/**
 * 這則訊息算不算「報告型產物」值得登記 ArtifactBus：
 * 有表格，或（夠長且有標題結構）。短答覆、純聊天不登記，避免污染索引。
 * code fence 內容先剔除，程式碼裡的 # 與 | 不算。
 */
export function reportInfoOf(text: string): ReportInfo {
  const src = String(text ?? '').replace(/```[\s\S]*?(?:```|$)/g, '');
  const headings = src.match(/^\s{0,3}#{1,6}\s+(.+)$/gm) ?? [];
  const hasTable = /^\s*\|.+\|\s*$\n\s*\|?[\s:|-]+\|?\s*$/m.test(src);
  const firstHeading = headings[0]?.replace(/^\s{0,3}#{1,6}\s+/, '') ?? '';
  const firstLine = src.split('\n').map((l) => l.trim()).find(Boolean) ?? '';
  const title = stripInline(firstHeading || firstLine).slice(0, 80);
  const isReport = hasTable || (src.trim().length >= 400 && headings.length >= 1);
  return { isReport, title, hasTable, headingCount: headings.length };
}

/** 長條寬度百分比（0–100，至少 2% 看得見；負值由呼叫端上色區分） */
export function barWidthPct(value: number, maxAbs: number): number {
  if (!Number.isFinite(value) || !Number.isFinite(maxAbs) || maxAbs <= 0) return 0;
  return Math.max(2, Math.min(100, Math.round((Math.abs(value) / maxAbs) * 100)));
}

/**
 * 給 CEO／chat 模型的格式指引（v0.50.82）：App 會把表格、key-value、
 * 數字清單畫成可點卡片與長條圖，所以比較／數據類回答請用結構化格式，
 * 一般聊天不要硬湊表格。
 */
export const ARTIFACT_FORMAT_PROMPT =
  '【結構化呈現】App 會把 markdown 表格、key-value 清單與數字資料畫成可點的卡片與長條圖。' +
  '比較多個選項、列數據／價格／規格／進度時，用 markdown 表格（第一欄是項目名稱、數字欄只放數字加單位，方便畫圖）；' +
  '單一事物的重點屬性用「- 鍵：值」清單；長報告用 ## 標題分章節。' +
  '一般聊天、短答覆、程式碼不要硬湊表格，照自然文字回答。';

/**
 * 表格欄寬（px）：手機寬度塞不下就左右滑，不再把欄位擠扁（v0.50.108）。
 * 第一欄固定 96（sticky 對照用）；連結欄 112；數字欄窄；長文字欄 170–200。
 */
export function tableColumnWidths(head: string[], rows: string[][]): number[] {
  return head.map((h, j) => {
    if (j === 0) return 96;
    const headText = stripInline(h);
    if (/連結|網址|官網|官方|url|link/i.test(headText)) return 112;
    const cells = rows.slice(0, 30).map((r) => stripInline(r[j] ?? ''));
    const numeric = cells.filter((c) => c && parseNumberCell(c) !== null).length;
    if (cells.length > 0 && numeric / cells.length >= 0.6) return 92;
    const avg = cells.length
      ? cells.reduce((s, c) => s + Math.min(c.length, 80), 0) / cells.length
      : headText.length;
    if (avg > 28) return 200;
    if (avg > 14) return 172;
    if (avg > 7) return 140;
    return 112;
  });
}

export interface CellPart {
  text: string;
  href?: string;
}

/** 儲存格裡的裸網址拆出來，渲染成「連結」按鈕，不顯示整串 URL 擠爆欄寬 */
export function splitCellLinks(cell: string): CellPart[] {
  const parts: CellPart[] = [];
  const re = /https?:\/\/[^\s（）()】\]」』>]+/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(cell)) !== null) {
    const before = cell.slice(last, m.index).replace(/[（(]\s*$/, '');
    if (before.trim()) parts.push({ text: before });
    parts.push({ text: '', href: m[0].replace(/[，。；：、,.!?]+$/, '') });
    last = m.index + m[0].length;
    if (cell[last] === '）' || cell[last] === ')') last += 1;
  }
  const rest = cell.slice(last);
  if (rest.trim() || parts.length === 0) parts.push({ text: rest });
  return parts;
}

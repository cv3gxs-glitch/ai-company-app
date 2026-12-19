import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { beautifyPlain } from '../lib/plainLayout';
import {
  barWidthPct,
  chartFromKv,
  chartFromTable,
  hashText,
  kvFromListItems,
  kvFromParagraph,
  kvToText,
  reportInfoOf,
  splitCellLinks,
  tableColumnWidths,
  stripInline,
  tableToMarkdown,
  type BarChart,
  type KvPair,
} from '../lib/artifactCardCore';
import { registerArtifact, type ArtifactSource } from '../lib/artifactBus';
import { t, useLocale } from '../lib/i18n';

/**
 * 把模型回覆當 Markdown 畫成有層次的版面：標題、清單、表格、程式碼、引用。
 * 自己解析、只產生 React 元素，不插入 HTML——模型寫什麼都只會變文字，不會弄壞畫面。
 * 串流中（還沒寫完、標記不完整）也要能畫，所以遇到認不得的就照原樣顯示。
 */

type Align = 'left' | 'center' | 'right';

interface ListItem {
  text: string;
  /** 縮排層級：0 是第一層，往右縮的項目畫在裡面 */
  depth: number;
}

type Block =
  | { t: 'p'; text: string }
  | { t: 'h'; level: number; text: string }
  | { t: 'ul'; items: ListItem[] }
  | { t: 'ol'; items: ListItem[]; start: number }
  | { t: 'code'; text: string; lang?: string }
  | { t: 'quote'; text: string }
  | { t: 'hr' }
  | { t: 'table'; head: string[]; rows: string[][]; align: Align[] };

const LIST_RE = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
const HEAD_RE = /^\s{0,3}(#{1,6})\s+(.*)$/;
const FENCE_RE = /^\s{0,3}```/;
const QUOTE_RE = /^\s{0,3}>\s?/;
const HR_RE = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;
const TABLE_SEP_RE = /^\s*\|?(\s*:?-{1,}:?\s*\|)+(\s*:?-{1,}:?\s*)?\|?\s*$/;

function isSepRow(line: string): boolean {
  if (!line.includes('|')) return false;
  if (!TABLE_SEP_RE.test(line)) return false;
  return line
    .replace(/\|/g, ' ')
    .trim()
    .split(/\s+/)
    .every((c) => /^:?-{1,}:?$/.test(c));
}

function splitCells(line: string): string[] {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|')) s = s.slice(0, -1);
  return s.split('|').map((c) => c.trim());
}

function alignOf(cell: string): Align {
  const c = cell.trim();
  if (c.startsWith(':') && c.endsWith(':')) return 'center';
  if (c.endsWith(':')) return 'right';
  return 'left';
}

/** 開頭長得像區塊起點：連續文字遇到它就要斷成另一段 */
function startsBlock(line: string): boolean {
  return (
    FENCE_RE.test(line) ||
    HEAD_RE.test(line) ||
    HR_RE.test(line) ||
    QUOTE_RE.test(line) ||
    LIST_RE.test(line) ||
    line.trimStart().startsWith('|')
  );
}

function parse(src: string): Block[] {
  const lines = src.replace(/\r\n?/g, '\n').split('\n');
  const out: Block[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i += 1;
      continue;
    }

    if (FENCE_RE.test(line)) {
      const info = line.trim().replace(/^`+/, '').trim();
      const lang = info.split(/\s+/)[0] || '';
      i += 1;
      const buf: string[] = [];
      while (i < lines.length && !FENCE_RE.test(lines[i])) {
        buf.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      out.push({ t: 'code', text: buf.join('\n'), lang });
      continue;
    }

    const h = line.match(HEAD_RE);
    if (h) {
      out.push({ t: 'h', level: h[1].length, text: h[2].replace(/\s+#+\s*$/, '').trim() });
      i += 1;
      continue;
    }

    if (HR_RE.test(line)) {
      out.push({ t: 'hr' });
      i += 1;
      continue;
    }

    if (QUOTE_RE.test(line)) {
      const buf: string[] = [];
      while (i < lines.length && QUOTE_RE.test(lines[i])) {
        buf.push(lines[i].replace(QUOTE_RE, ''));
        i += 1;
      }
      out.push({ t: 'quote', text: buf.join('\n') });
      continue;
    }

    if (line.trimStart().startsWith('|') && i + 1 < lines.length && isSepRow(lines[i + 1])) {
      const head = splitCells(line);
      const align = splitCells(lines[i + 1]).map(alignOf);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trimStart().startsWith('|')) {
        const cells = splitCells(lines[i]);
        // 欄數以表頭為準：多補空、多餘的併回最後一格（模型偶爾會少寫一根直線）
        while (cells.length < head.length) cells.push('');
        if (cells.length > head.length) {
          cells.splice(head.length - 1, cells.length - head.length + 1, cells.slice(head.length - 1).join(' | '));
        }
        rows.push(cells);
        i += 1;
      }
      out.push({ t: 'table', head, rows, align });
      continue;
    }

    const first = line.match(LIST_RE);
    if (first) {
      const ordered = /\d/.test(first[2]);
      const items: ListItem[] = [];
      while (i < lines.length) {
        const m = lines[i].match(LIST_RE);
        if (m) {
          const depth = Math.min(2, Math.floor(m[1].replace(/\t/g, '  ').length / 2));
          items.push({ text: m[3], depth });
          i += 1;
          continue;
        }
        // 清單項目的續行：不是空行、也不是另一個區塊的開頭
        if (lines[i].trim() && !startsBlock(lines[i]) && items.length > 0) {
          items[items.length - 1].text += ' ' + lines[i].trim();
          i += 1;
          continue;
        }
        break;
      }
      out.push(
        ordered
          ? { t: 'ol', items, start: parseInt(first[2], 10) || 1 }
          : { t: 'ul', items },
      );
      continue;
    }

    const buf: string[] = [line];
    i += 1;
    while (i < lines.length && lines[i].trim() && !startsBlock(lines[i])) {
      buf.push(lines[i]);
      i += 1;
    }
    out.push({ t: 'p', text: buf.join('\n') });
  }

  return out;
}

const INLINE_RE =
  /(\*\*[^*\n]+\*\*|__[^_\n]+__|~~[^~\n]+~~|`[^`\n]+`|\*[^*\n]+\*|_[^_\n]+_|\[[^\]\n]+\]\([^)\s]+\))/g;

function safeHref(url: string): string {
  return /^(https?:\/\/|mailto:)/i.test(url) ? url : '';
}

function inline(text: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  let last = 0;
  let key = 0;
  const re = new RegExp(INLINE_RE.source, 'g');
  let m: RegExpExecArray | null;

  while ((m = re.exec(text)) !== null) {
    if (m.index > last) nodes.push(text.slice(last, m.index));
    const tok = m[0];
    key += 1;

    if (tok.startsWith('**') || tok.startsWith('__')) {
      nodes.push(<strong key={key}>{inline(tok.slice(2, -2))}</strong>);
    } else if (tok.startsWith('~~')) {
      nodes.push(<del key={key}>{inline(tok.slice(2, -2))}</del>);
    } else if (tok.startsWith('`')) {
      nodes.push(<code key={key}>{tok.slice(1, -1)}</code>);
    } else if (tok.startsWith('[')) {
      const cut = tok.indexOf('](');
      const label = tok.slice(1, cut);
      const href = safeHref(tok.slice(cut + 2, -1));
      nodes.push(
        href ? (
          <a key={key} href={href} target="_blank" rel="noreferrer noopener">
            {inline(label)}
          </a>
        ) : (
          tok
        ),
      );
    } else {
      nodes.push(<em key={key}>{inline(tok.slice(1, -1))}</em>);
    }
    last = m.index + tok.length;
  }

  if (last < text.length) nodes.push(text.slice(last));
  return nodes;
}

/** 段落裡自己斷的行照模型的意思換行，不要全部擠成一行 */
function lines(text: string): ReactNode[] {
  const parts = text.split('\n');
  const out: ReactNode[] = [];
  parts.forEach((p, idx) => {
    if (idx > 0) out.push(<br key={'br' + idx} />);
    out.push(...inline(p));
  });
  return out;
}

function ListBlock({ block }: { block: Extract<Block, { t: 'ul' | 'ol' }> }) {
  const Tag = block.t === 'ol' ? 'ol' : 'ul';
  return (
    <Tag start={block.t === 'ol' ? block.start : undefined}>
      {block.items.map((item, idx) => (
        <li key={idx} style={item.depth ? { marginLeft: item.depth * 14 } : undefined}>
          {inline(item.text)}
        </li>
      ))}
    </Tag>
  );
}

async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* 換備用方式 */
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '0';
    ta.style.left = '0';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    try {
      ta.focus();
      ta.select();
      return document.execCommand('copy');
    } finally {
      // 穩定性：focus/select/execCommand 任一步拋錯也要清掉暫時 textarea，不留 DOM 殘留
      ta.remove();
    }
  } catch {
    return false;
  }
}

const FOLD_LINES = 20;
const SHOW_LINES = 12;

function CodeBlock({ text, lang }: { text: string; lang?: string }) {
  const allLines = text.split('\n');
  const long = allLines.length > FOLD_LINES;
  const [open, setOpen] = useState(!long);
  const [state, setState] = useState<'idle' | 'ok' | 'fail'>('idle');
  const [preview, setPreview] = useState(false);
  const timer = useRef<number | null>(null);
  const l = (lang || '').toLowerCase();
  const isHtml =
    l === 'html' || l === 'htm' || /^\s*<!doctype html/i.test(text) || /^\s*<html[\s>]/i.test(text);

  useEffect(
    () => () => {
      if (timer.current) window.clearTimeout(timer.current);
    },
    [],
  );

  async function onCopy(): Promise<void> {
    const ok = await copyToClipboard(text);
    setState(ok ? 'ok' : 'fail');
    if (timer.current) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setState('idle'), 1600);
  }

  const shown = open ? text : allLines.slice(0, SHOW_LINES).join('\n');

  return (
    <div className="code-block">
      <div className="code-head">
        <span className="code-lang">{lang || '程式碼'}</span>
        {isHtml ? (
          <button type="button" className="code-copy" onClick={() => setPreview(true)}>
            預覽
          </button>
        ) : null}
        <button type="button" className="code-copy" onClick={() => void onCopy()}>
          {state === 'ok' ? '已複製' : state === 'fail' ? '複製失敗，再按一次' : '複製程式碼'}
        </button>
      </div>
      <pre className={open ? undefined : 'code-folded'}>
        <code>{shown}</code>
      </pre>
      {long ? (
        <button type="button" className="code-toggle" onClick={() => setOpen((v) => !v)}>
          {open ? t('code_collapse') : t('code_expand', { n: allLines.length })}
        </button>
      ) : null}
      {preview ? (
        <div
          className="html-preview-overlay"
          role="dialog"
          aria-modal="true"
          onClick={() => setPreview(false)}
          onKeyDown={(e) => { if (e.key === 'Escape') setPreview(false); }}
        >
          <div className="html-preview-box" onClick={(e) => e.stopPropagation()}>
            <div className="html-preview-head">
              <span>HTML 預覽</span>
              <button type="button" className="ghost small" onClick={() => setPreview(false)}>
                關閉
              </button>
            </div>
            <iframe
              className="html-preview-frame"
              title="HTML 預覽"
              srcDoc={text}
              sandbox="allow-scripts allow-forms allow-modals allow-popups"
            />
          </div>
        </div>
      ) : null}
    </div>
  );
}

// ---- Artifact 互動卡片（v0.50.82）----
// 表格／key-value／數字圖表變成可點卡片：複製、分享、跳產物紀錄；
// 辨識不到的區塊照原樣畫，不影響一般文字與程式碼。

async function shareText(title: string, text: string): Promise<boolean> {
  try {
    // 動態載入：分享外掛不進首屏 bundle，按下去才載
    const { Share } = await import('@capacitor/share');
    await Share.share({ title, text, dialogTitle: title });
    return true;
  } catch (e) {
    if (e instanceof Error && e.name === 'AbortError') return true; // 取消不算失敗、不再跳第二個分享
    /* 原生分享不可用，換 Web Share */
  }
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
      await navigator.share({ title, text });
      return true;
    }
  } catch {
    /* 使用者取消分享不是錯誤，靜默結束 */
    return true;
  }
  return copyToClipboard(text);
}

function openRecordsTab(): void {
  try {
    window.dispatchEvent(new CustomEvent('ai-company:open-tab', { detail: 'records' }));
  } catch {
    /* 非瀏覽器環境忽略 */
  }
}

function CardShell({
  title,
  copyText,
  children,
}: {
  title: string;
  copyText: string;
  children: ReactNode;
}) {
  const [state, setState] = useState<'idle' | 'ok'>('idle');
  const timer = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (timer.current) window.clearTimeout(timer.current);
    },
    [],
  );
  async function onCopy(): Promise<void> {
    if (await copyToClipboard(copyText)) {
      setState('ok');
      if (timer.current) window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setState('idle'), 1600);
    }
  }
  return (
    <div className="art-card">
      <div className="art-card-head">
        <span className="art-card-title">{title}</span>
        <span className="art-card-actions">
          <button type="button" className="art-btn" onClick={() => void onCopy()}>
            {state === 'ok' ? t('card_copied') : t('card_copy')}
          </button>
          <button
            type="button"
            className="art-btn"
            onClick={() => void shareText(title, copyText)}
          >
            {t('card_share')}
          </button>
          <button type="button" className="art-btn" onClick={openRecordsTab}>
            {t('card_records')}
          </button>
        </span>
      </div>
      {children}
    </div>
  );
}

function BarChartView({ chart }: { chart: BarChart }) {
  return (
    <div className="art-chart" role="img" aria-label={chart.title || t('card_chart')}>
      {chart.points.map((pt, i) => (
        <div className="art-bar-row" key={i}>
          <span className="art-bar-label">{pt.label}</span>
          <span className="art-bar-track">
            <span
              className={'art-bar' + (pt.value < 0 ? ' neg' : '')}
              style={{ width: barWidthPct(pt.value, chart.maxAbs) + '%' }}
            />
          </span>
          <span className="art-bar-value">{pt.display}</span>
        </div>
      ))}
    </div>
  );
}

const TABLE_SHOW_ROWS = 8;
const TABLE_MAX_ROWS = 200;

/** 儲存格：裸網址變「官方連結／連結」按鈕，其餘照 inline 渲染 */
function tableCell(cell: string, head: string): ReactNode[] {
  const official = /官方|官網/.test(head);
  return splitCellLinks(cell).flatMap((part, i) =>
    part.href
      ? [
          <a
            key={'u' + i}
            className="md-cell-link"
            href={part.href}
            target="_blank"
            rel="noreferrer noopener"
          >
            {official ? t('card_official_link') : t('card_link')}
          </a>,
        ]
      : inline(part.text),
  );
}

function TableCard({ block }: { block: Extract<Block, { t: 'table' }> }) {
  const chart = useMemo(() => chartFromTable(block.head, block.rows), [block]);
  const [view, setView] = useState<'table' | 'chart'>('table');
  const [open, setOpen] = useState(false);
  const long = block.rows.length > TABLE_SHOW_ROWS;
  const widths = useMemo(() => tableColumnWidths(block.head, block.rows), [block]);
  const scrollable = widths.reduce((a, b) => a + b, 0) > 340;
  const shownRows = (open ? block.rows : block.rows.slice(0, TABLE_SHOW_ROWS)).slice(
    0,
    TABLE_MAX_ROWS,
  );
  return (
    <CardShell title={t('card_table')} copyText={tableToMarkdown(block.head, block.rows)}>
      {chart ? (
        <div className="art-view-toggle">
          <button
            type="button"
            className={'art-btn' + (view === 'table' ? ' active' : '')}
            onClick={() => setView('table')}
          >
            {t('card_view_table')}
          </button>
          <button
            type="button"
            className={'art-btn' + (view === 'chart' ? ' active' : '')}
            onClick={() => setView('chart')}
          >
            {t('card_view_chart')}
            {chart.title ? ' · ' + chart.title : ''}
          </button>
        </div>
      ) : null}
      {view === 'chart' && chart ? (
        <BarChartView chart={chart} />
      ) : (
        <>
          {scrollable ? (
            <div className="md-table-hint">{t('table_swipe_hint')}</div>
          ) : null}
          <div className={'md-table' + (scrollable ? ' scrollable' : '')}>
            <table style={{ minWidth: widths.reduce((a, b) => a + b, 0) }}>
              <colgroup>
                {widths.map((w, j) => (
                  <col key={j} style={{ width: w }} />
                ))}
              </colgroup>
              <thead>
                <tr>
                  {block.head.map((c, j) => (
                    <th key={j} style={{ textAlign: block.align[j] ?? 'left' }}>
                      {inline(c)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {shownRows.map((row, r) => (
                  <tr key={r}>
                    {row.map((c, j) => (
                      <td key={j} style={{ textAlign: block.align[j] ?? 'left' }}>
                        {tableCell(c, block.head[j] ?? '')}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {block.rows.length > TABLE_MAX_ROWS ? (
            <div className="muted" style={{ fontSize: 12 }}>{t('table_truncated', { n: TABLE_MAX_ROWS })}</div>
          ) : null}
          {long ? (
            <button type="button" className="code-toggle" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
              {open
                ? t('card_collapse')
                : t('card_expand') + '（' + block.rows.length + '）'}
            </button>
          ) : null}
        </>
      )}
    </CardShell>
  );
}

function KvCard({ pairs }: { pairs: KvPair[] }) {
  const chart = useMemo(() => chartFromKv(pairs), [pairs]);
  const [view, setView] = useState<'kv' | 'chart'>('kv');
  return (
    <CardShell title={t('card_kv')} copyText={kvToText(pairs)}>
      {chart ? (
        <div className="art-view-toggle">
          <button
            type="button"
            className={'art-btn' + (view === 'kv' ? ' active' : '')}
            onClick={() => setView('kv')}
          >
            {t('card_kv')}
          </button>
          <button
            type="button"
            className={'art-btn' + (view === 'chart' ? ' active' : '')}
            onClick={() => setView('chart')}
          >
            {t('card_view_chart')}
          </button>
        </div>
      ) : null}
      {view === 'chart' && chart ? (
        <BarChartView chart={chart} />
      ) : (
        <>
          <dl className="art-kv">
            {pairs.slice(0, 40).map((p, i) => (
              <div className="art-kv-row" key={i}>
                <dt>{p.key}</dt>
                <dd>{inline(p.value)}</dd>
              </div>
            ))}
          </dl>
          {pairs.length > 40 ? (
            <div className="muted" style={{ fontSize: 12 }}>{t('kv_more', { n: pairs.length - 40 })}</div>
          ) : null}
        </>
      )}
    </CardShell>
  );
}

function renderBlock(b: Block, idx: number): ReactNode {
  switch (b.t) {
    case 'h': {
      const Tag = ('h' + Math.min(6, b.level + 1)) as 'h2' | 'h3' | 'h4' | 'h5' | 'h6';
      return <Tag key={idx}>{inline(b.text)}</Tag>;
    }
    case 'code':
      return <CodeBlock key={idx} text={b.text} lang={b.lang} />;
    case 'quote':
      return <blockquote key={idx}>{lines(b.text)}</blockquote>;
    case 'hr':
      return <hr key={idx} />;
    case 'ul': {
      // 無縮排的 key-value 清單變重點資訊卡；有縮排層級照原清單
      const kv = b.items.every((it) => it.depth === 0)
        ? kvFromListItems(b.items.map((it) => it.text))
        : null;
      return kv ? <KvCard key={idx} pairs={kv} /> : <ListBlock key={idx} block={b} />;
    }
    case 'ol':
      return <ListBlock key={idx} block={b} />;
    case 'table':
      return <TableCard key={idx} block={b} />;
    default: {
      const kv = kvFromParagraph(b.text);
      return kv ? <KvCard key={idx} pairs={kv} /> : <p key={idx}>{lines(b.text)}</p>;
    }
  }
}

/** 標題章節：點標題收合／展開，預設展開不藏內容 */
function SectionBlock({
  title,
  level,
  blocks,
}: {
  title: string;
  level: number;
  blocks: Block[];
}) {
  const [open, setOpen] = useState(true);
  return (
    <div className="art-section">
      <button
        type="button"
        className={'art-section-head lv' + level}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="art-section-title">{inline(title)}</span>
        <span className="art-section-arrow">{open ? '▾' : '▸'}</span>
      </button>
      {open ? blocks.map((b, i) => renderBlock(b, i)) : null}
    </div>
  );
}

/** 同一 session 已登記的報告雜湊，避免歷史訊息重複渲染時反覆寫索引 */
const registeredReports = new Set<string>();

function MarkdownImpl({
  text,
  artifactSource,
}: {
  text: string;
  /** 給了才把報告型訊息登記 ArtifactBus（串流中不要給，定稿訊息才給） */
  artifactSource?: ArtifactSource;
}) {
  // 換語言時卡片按鈕文字要跟著換（memo 只看 text，這裡訂閱 locale）
  useLocale();
  // 沒有格式的純文字（網站抓回來的、地端小模型寫的）先整理成段落與清單
  const blocks = useMemo(() => parse(beautifyPlain(text)), [text]);

  useEffect(() => {
    if (!artifactSource) return;
    const info = reportInfoOf(text);
    if (!info.isReport) return;
    const locator = 'report:' + artifactSource + ':' + hashText(text);
    if (registeredReports.has(locator)) return;
    // 防抖：訊息還在被改寫（串流收尾、驗證徽章補上）時等它穩定再登記一次
    const timer = window.setTimeout(() => {
      registeredReports.add(locator);
      registerArtifact({
        kind: 'text',
        source: artifactSource,
        tool: 'artifact-card',
        label: info.title || stripInline(text).slice(0, 80),
        locatorType: 'storage-ref',
        locator,
        sizeBytes: text.length,
        mime: 'text/markdown',
      });
    }, 2500);
    return () => window.clearTimeout(timer);
  }, [text, artifactSource]);

  // 標題（#／##）+ 後續區塊組成可收合章節；單一區塊的章節照原樣畫，避免多一層殼
  const nodes: ReactNode[] = [];
  for (let i = 0; i < blocks.length; i += 1) {
    const b = blocks[i];
    if (b.t === 'h' && b.level <= 2) {
      const inner: Block[] = [];
      let j = i + 1;
      while (j < blocks.length && !(blocks[j].t === 'h' && (blocks[j] as { level: number }).level <= b.level)) {
        inner.push(blocks[j]);
        j += 1;
      }
      if (inner.length >= 2) {
        nodes.push(<SectionBlock key={i} title={b.text} level={b.level} blocks={inner} />);
        i = j - 1;
        continue;
      }
    }
    nodes.push(renderBlock(b, i));
  }

  return <div className="md">{nodes}</div>;
}

export const Markdown = memo(MarkdownImpl);

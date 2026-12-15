// 把使用者附上的 PDF、Word(docx)、Excel(xlsx)、PowerPoint(pptx) 抽成純文字給 CEO 讀。
// Office 檔用 fflate 解開 zip 讀 XML；PDF 用 pdfjs-dist。

import { unzipSync, strFromU8 } from 'fflate';

export interface ExtractResult {
  text: string;
  /** 檔案類型的中文名稱 */
  kind: string;
  /** 有資料但抽不到文字（例如掃描式 PDF）時給使用者的提示 */
  warning?: string;
}

function decodeXml(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&amp;/g, '&');
}

function xmlParagraphs(xml: string, paraTag: string): string[] {
  const out: string[] = [];
  const re = new RegExp(`<${paraTag}[^>]*>([\\s\\S]*?)</${paraTag}>`, 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) {
    let inner = m[1];
    inner = inner.replace(/<w:tab\s*\/>/g, '\t').replace(/<w:br\s*\/>/g, '\n');
    const text = decodeXml(inner.replace(/<[^>]+>/g, ''));
    if (text.trim()) out.push(text);
  }
  return out;
}

function textRuns(xml: string): string {
  const parts: string[] = [];
  const re = /<a:t[^>]*>([\s\S]*?)<\/a:t>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) parts.push(decodeXml(m[1]));
  return parts.join('');
}

function pptxParagraphs(xml: string): string[] {
  const out: string[] = [];
  const re = /<a:p[^>]*>([\s\S]*?)<\/a:p>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) {
    const text = textRuns(m[1]).trim();
    if (text) out.push(text);
  }
  return out;
}

function docxText(buf: Uint8Array): string {
  const zip = unzipSync(buf);
  const doc = zip['word/document.xml'];
  if (!doc) return '';
  return xmlParagraphs(strFromU8(doc), 'w:p').join('\n');
}

function xlsxShared(zip: Record<string, Uint8Array>): string[] {
  const f = zip['xl/sharedStrings.xml'];
  if (!f) return [];
  const xml = strFromU8(f);
  const out: string[] = [];
  const re = /<si[^>]*>([\s\S]*?)<\/si>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) {
    const parts: string[] = [];
    const tre = /<t[^>]*>([\s\S]*?)<\/t>/g;
    let tm: RegExpExecArray | null;
    while ((tm = tre.exec(m[1])) !== null) parts.push(decodeXml(tm[1]));
    out.push(parts.join(''));
  }
  return out;
}

function xlsxText(buf: Uint8Array): string {
  const zip = unzipSync(buf);
  const shared = xlsxShared(zip);
  const sheets = Object.keys(zip)
    .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/.test(k))
    .sort((a, b) => {
      const na = parseInt(a.replace(/\D+/g, ''), 10) || 0;
      const nb = parseInt(b.replace(/\D+/g, ''), 10) || 0;
      return na - nb;
    });
  const out: string[] = [];
  for (const sheet of sheets) {
    const xml = strFromU8(zip[sheet]);
    const rows: string[] = [];
    const rowRe = /<row[^>]*>([\s\S]*?)<\/row>/g;
    let rm: RegExpExecArray | null;
    while ((rm = rowRe.exec(xml)) !== null) {
      const cells: string[] = [];
      const cellRe = /<c([^>]*)>([\s\S]*?)<\/c>/g;
      let cm: RegExpExecArray | null;
      while ((cm = cellRe.exec(rm[1])) !== null) {
        const attr = cm[1];
        const inner = cm[2];
        const type = /t="([^"]+)"/.exec(attr)?.[1] || '';
        let val = '';
        if (type === 's') {
          const vm = /<v[^>]*>([\s\S]*?)<\/v>/.exec(inner);
          const idx = vm ? parseInt(vm[1], 10) : -1;
          val = idx >= 0 && idx < shared.length ? shared[idx] : '';
        } else if (type === 'inlineStr') {
          const tm = /<t[^>]*>([\s\S]*?)<\/t>/.exec(inner);
          val = tm ? decodeXml(tm[1]) : '';
        } else if (type === 'b') {
          const vm = /<v[^>]*>([\s\S]*?)<\/v>/.exec(inner);
          val = vm ? (vm[1] === '1' ? 'TRUE' : 'FALSE') : '';
        } else {
          const vm = /<v[^>]*>([\s\S]*?)<\/v>/.exec(inner);
          val = vm ? decodeXml(vm[1]) : '';
        }
        cells.push(val);
      }
      if (cells.some((c) => c.trim())) rows.push(cells.join('\t'));
    }
    if (rows.length) out.push('【工作表 ' + (out.length + 1) + '】\n' + rows.join('\n'));
  }
  return out.join('\n\n');
}

function pptxText(buf: Uint8Array): string {
  const zip = unzipSync(buf);
  const slides = Object.keys(zip)
    .filter((k) => /^ppt\/slides\/slide\d+\.xml$/.test(k))
    .sort((a, b) => {
      const na = parseInt(a.replace(/\D+/g, ''), 10) || 0;
      const nb = parseInt(b.replace(/\D+/g, ''), 10) || 0;
      return na - nb;
    });
  const out: string[] = [];
  slides.forEach((name, i) => {
    const paras = pptxParagraphs(strFromU8(zip[name]));
    if (paras.length) out.push('【第 ' + (i + 1) + ' 頁】\n' + paras.join('\n'));
  });
  return out.join('\n\n');
}

async function pdfText(file: File): Promise<string> {
  const pdfjs = await import('pdfjs-dist');
  const workerUrl = (await import('pdfjs-dist/build/pdf.worker.min.mjs?url')).default;
  pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
  const data = new Uint8Array(await file.arrayBuffer());
  const doc = await pdfjs.getDocument({ data }).promise;
  const pages: string[] = [];
  const maxPages = Math.min(doc.numPages, 80);
  for (let i = 1; i <= maxPages; i++) {
    const page = await doc.getPage(i);
    const content = await page.getTextContent();
    let line = '';
    const lines: string[] = [];
    for (const item of content.items as Array<{ str?: string; hasEOL?: boolean }>) {
      line += item.str || '';
      if (item.hasEOL) {
        lines.push(line);
        line = '';
      }
    }
    if (line) lines.push(line);
    const text = lines.join('\n').trim();
    if (text) pages.push('【第 ' + i + ' 頁】\n' + text);
  }
  try {
    await doc.destroy();
  } catch {
    /* ignore */
  }
  return pages.join('\n\n');
}

/** 依副檔名抽出文字；不支援的類型回傳空字串 */
export async function extractTextFromFile(file: File): Promise<ExtractResult> {
  const name = (file.name || '').toLowerCase();
  if (name.endsWith('.pdf') || file.type === 'application/pdf') {
    const text = await pdfText(file);
    return {
      text,
      kind: 'PDF',
      warning: text.trim() ? undefined : '這份 PDF 抽不到文字（可能是掃描的圖片），請改附圖片讓我看圖。',
    };
  }
  if (name.endsWith('.docx') || file.type.includes('wordprocessingml')) {
    const text = docxText(new Uint8Array(await file.arrayBuffer()));
    return { text, kind: 'Word', warning: text.trim() ? undefined : '這份 Word 文件沒有文字內容。' };
  }
  if (name.endsWith('.xlsx') || file.type.includes('spreadsheetml')) {
    const text = xlsxText(new Uint8Array(await file.arrayBuffer()));
    return { text, kind: 'Excel', warning: text.trim() ? undefined : '這份 Excel 工作表沒有文字內容。' };
  }
  if (name.endsWith('.pptx') || file.type.includes('presentationml')) {
    const text = pptxText(new Uint8Array(await file.arrayBuffer()));
    return { text, kind: 'PowerPoint', warning: text.trim() ? undefined : '這份簡報沒有文字內容。' };
  }
  return { text: '', kind: '' };
}

export function isRichDocFile(file: File): boolean {
  const n = (file.name || '').toLowerCase();
  return /\.(pdf|docx|xlsx|pptx)$/i.test(n) || /pdf|wordprocessingml|spreadsheetml|presentationml/.test(file.type || '');
}

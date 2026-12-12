/**
 * 把沒有格式的純文字整理成 Markdown 的形狀：
 * 網站抓回來的答案、地端小模型吐出來的一大段，都會變成段落、清單與小標題。
 * 已經有 Markdown 結構（標題、表格、程式碼、粗體、引用）的內容原樣不動，避免重複加工。
 */

const CJK = /[⺀-鿿豈-﫿＀-￯　-〿]/;
/** 句子結尾；拿來判斷一行是不是標題、以及把過長的段落切開 */
const END_PUNCT = /[。！？.!?：:；;，,、]$/;

function isRichMarkdown(text: string): boolean {
  return (
    /(^|\n)\s{0,3}(```|#{1,6}\s|>)/.test(text) ||
    /(^|\n)\s{0,3}\|.*\|/.test(text) ||
    /\*\*[^*\n]+\*\*/.test(text)
  );
}

/** 中文之間直接接起來，中英交界才補一個空格 */
function joinText(a: string, b: string): string {
  if (!a) return b;
  if (!b) return a;
  return CJK.test(a.slice(-1)) || CJK.test(b[0]) ? a + b : a + ' ' + b;
}

/** 下一行有字的內容；用來判斷這一行是不是只有標題 */
function nextNonEmpty(lines: string[], from: number): string {
  for (let j = from + 1; j < lines.length; j++) {
    if (lines[j].trim()) return lines[j].trim();
  }
  return '';
}

/** 一大段塞在一起時，依句號切成 2～3 句一段，讀起來才有停頓 */
function splitLongParagraph(text: string): string[] {
  if (text.length <= 240) return [text];
  const sentences = text.match(/[^。！？!?]+[。！？!?]*/g);
  if (!sentences || sentences.length < 3) return [text];
  const chunks: string[] = [];
  let cur = '';
  for (const s of sentences) {
    if (cur && cur.length + s.length > 150) {
      chunks.push(cur.trim());
      cur = '';
    }
    cur += s;
  }
  if (cur.trim()) chunks.push(cur.trim());
  return chunks.length > 1 ? chunks : [text];
}

export function beautifyPlain(text: string): string {
  const src = text.replace(/\r\n?/g, '\n');
  if (!src.trim() || isRichMarkdown(src)) return src;

  const lines = src.split('\n');
  const out: string[] = [];
  let para: string[] = [];

  const flush = () => {
    if (!para.length) return;
    const joined = para.reduce((acc, l) => joinText(acc, l.trim()), '');
    para = [];
    for (const chunk of splitLongParagraph(joined)) out.push(chunk, '');
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) {
      flush();
      continue;
    }

    // 1. 2. 3.／(1)／1、→ 有序清單；短標題（下一行是正文）加粗
    const num = line.match(/^\(?(\d{1,3})[.)、]\s*(.+)$/);
    if (num) {
      flush();
      const body = num[2].trim();
      const nextLine = nextNonEmpty(lines, i);
      const titled = body.length <= 22 && !END_PUNCT.test(body) && nextLine.length > body.length + 10;
      out.push(`${num[1]}. ${titled ? `**${body}**` : body}`.trim());
      continue;
    }

    // 來源那一行獨立成一段，不要黏在最後一個項目後面
    if (/^[（(]?(資料)?來源[:：]/.test(line)) {
      flush();
      // 前面若是清單，要空一行才不會被當成最後一項的續行
      if (out.length && out[out.length - 1] !== '') out.push('');
      out.push(`*${line}*`, '');
      continue;
    }

    // •、·、▪ 等等 → 無序清單；本來就是「- 」的也一起收
    const bullet = line.match(/^[•·▪◦●○\-–—*]\s*(.+)$/);
    if (bullet) {
      flush();
      out.push(`- ${bullet[1]}`.trim());
      continue;
    }

    // 短行、沒有句尾標點、下一行明顯更長 → 當小標題
    const next = nextNonEmpty(lines, i);
    if (line.length <= 22 && !END_PUNCT.test(line) && next.length >= line.length + 10) {
      flush();
      out.push(`### ${line}`, '');
      continue;
    }

    para.push(line);
  }
  flush();

  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

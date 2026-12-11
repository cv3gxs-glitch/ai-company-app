/**
 * 一句話要用哪個能力：先看 /指令，再看有沒有附圖與字詞，最後才交給大腦。
 * 全部是規則，不叫模型判斷，所以是毫秒級、也不會多花點數。
 */

export type ToolName = 'bg' | 'classify' | 'upscale' | 'find' | 'translate' | 'listen' | 'genimage';

export interface RouteResult {
  tool: ToolName | null;
  /** 拿掉指令後剩下的文字（翻一句、生圖都用這個） */
  text: string;
  /** auto＝照網路與設定決定；local／cloud 是使用者這次明確指定 */
  prefer: 'auto' | 'local' | 'cloud';
}

const COMMANDS: Record<string, ToolName | 'local' | 'cloud'> = {
  去背: 'bg',
  去背景: 'bg',
  摳圖: 'bg',
  認圖: 'classify',
  辨識: 'classify',
  放大: 'upscale',
  找圖: 'find',
  翻譯: 'translate',
  聽: 'listen',
  聽打: 'listen',
  生圖: 'genimage',
  畫圖: 'genimage',
  離線: 'local',
  地端: 'local',
  雲端: 'cloud',
};

export function route(text: string, hasImage: boolean): RouteResult {
  const raw = text.trim();
  let prefer: RouteResult['prefer'] = 'auto';
  let tool: ToolName | null = null;
  let body = raw;

  // 1) 開頭的 /指令
  const m = raw.match(/^\/([^\s]+)\s*([\s\S]*)$/);
  if (m) {
    const cmd = m[1];
    const rest = m[2].trim();
    const hit = COMMANDS[cmd] ?? COMMANDS[cmd.replace(/^(幫我|請)/, '')];
    if (hit === 'local' || hit === 'cloud') {
      prefer = hit;
      body = rest;
    } else if (hit) {
      tool = hit;
      body = rest;
    }
  }

  // 2) 句子裡點名要用哪個能力
  if (!tool) {
    if (/用\s*(去背|人像去背)|幫我(去背|去背景)|把背景(拿掉|去掉)|背景變透明/.test(raw)) tool = 'bg';
    else if (/用\s*(認圖|圖片分類)|這是什麼東西|這是什麼圖|幫我辨識|認一下這張/.test(raw)) tool = 'classify';
    else if (/用\s*(放大|超解析)|提高解析度|變清楚一點/.test(raw)) tool = 'upscale';
    else if (/用\s*(找圖|以圖搜圖)|找類似的圖|找相似的圖/.test(raw)) tool = 'find';
  }

  // 3) 有附圖：只在沒有明確點名時，看字詞猜要做什麼
  if (!tool && hasImage) {
    if (/去背|透明背景|摳圖|去背景|remove\s*background/i.test(raw)) tool = 'bg';
    else if (/這是什麼|認一下|辨識|認圖|分析這張|圖片分類/.test(raw)) tool = 'classify';
    else if (/放大|提高解析度|解析度|變清楚/.test(raw)) tool = 'upscale';
    else if (/找相似|找類似|以圖搜圖/.test(raw)) tool = 'find';
  }

  // 4) 沒有附圖時的常用能力
  if (!tool && !hasImage) {
    if (/^(翻譯|翻成|翻一下)/.test(raw)) tool = 'translate';
    else if (/即時(聽|翻譯)|邊聽邊翻|開始聽/.test(raw)) tool = 'listen';
    else if (/幫我(畫|生成|做)一張|生成一張|畫一張|來一張圖|生成圖片|畫個/.test(raw)) tool = 'genimage';
  }

  if (tool === 'translate') {
    body = body.replace(/^(\/)?(翻譯|翻成|翻一下)[:：\s]*/, '').replace(/^(成|為)\s*/, '');
  }

  return { tool, text: body.trim() || raw, prefer };
}

export const TOOL_LABEL: Record<ToolName, string> = {
  bg: '地端 · 人像去背',
  classify: '地端 · 圖片分類',
  upscale: '地端 · 圖片放大（施工中）',
  find: '地端 · 用文字找圖（施工中）',
  translate: '地端 · 離線翻譯',
  listen: '地端 · 即時聽翻譯',
  genimage: '雲端 · 生圖',
};

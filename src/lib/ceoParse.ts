// CEO 純解析／意圖判斷工具（強化階段 5 自 ceoAgent 拆出，邏輯未改）：
// 使用者訊息的 repo／意圖關鍵字判斷、模型 <ceo> 工具指令解析、串流可見文字過濾。
// 全部是純函式（唯一外部相依是 toolRegistry 的工具名單），方便單獨測試。

import { TOOL_NAMES } from './toolRegistry.ts';

export function cleanIncoming(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 40) || '新任務';
}

export function extractExplicitRepo(text: string): string {
  const url = /https?:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)/i.exec(text);
  if (url) return url[1] + '/' + url[2].replace(/\.git$/i, '');
  const kw =
    /(?:丟到|推到|放到|上傳到|傳到|寫到|存到|repo|repository|儲存庫)\s*(?:是|到|在|:|：)?\s*([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/i.exec(
      text,
    );
  if (kw) return kw[1].replace(/\.git$/i, '');
  const bare = /\b([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\b/.exec(text);
  if (bare && /github|repo|儲存庫/i.test(text)) return bare[1].replace(/\.git$/i, '');
  return '';
}

export function extractRepoTarget(text: string, saved: string): string {
  return extractExplicitRepo(text) || saved.trim().replace(/\.git$/i, '');
}

/** 這句話是要做一個「全新的 App」，不是改既有 App */
export function isNewAppIntent(text: string): boolean {
  return /(全新|重新做|重做|從零|另外做|另外寫|新開一[個份]|新做一[個個]|做一[個個]新的|做一[個個]新|建立一[個個]新的|新增一[個個](?:新的)?(?:app|應用)|另一個\s*(?:app|應用)|不要改(?:原本|原來|現在|既有|舊的)|不是要改(?:原本|原來|現有)|不是在.{0,12}(?:裡面)?做新的功能|新的\s*(?:app|應用程式|應用)|create\s+a\s+new\s+app|brand[\s-]?new\s+app|from\s+scratch)/i.test(
    text,
  );
}

export function sanitizeRepoName(raw: unknown): string {
  let s = String(raw ?? '').trim().toLowerCase();
  if (s.includes('/')) s = s.split('/').filter(Boolean).pop() || '';
  return s
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 60);
}

/** 判斷是不是要做／改 App（要動 GitHub repo） */
export function isAppIntent(text: string, savedRepo: string): boolean {
  if (savedRepo && /(?:丟到|推到|推到|放到|上傳到|寫到|存到)\s*[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+/.test(text)) return true;
  if (/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+/i.test(text)) return true;
  const codeVerb = /(做|寫|改|加|新增|修|修復|刪|移除|優化|製作|開發|編譯|推上去|更新|補|加入|設計|建立|架設|弄|實作|實現|固定|設定|改成|換成|變成|處理|關掉|打開|讓)/;
  const tech = /(app|應用程式|應用|程式|程式碼|原始碼|apk|android|安卓|repo|github|程式庫|bug|畫面|介面|按鈕|分頁|功能|版本|編譯|release|部署|網站|簽名|簽章|keystore|jks|gradle|workflow|actions|build)/i;
  if (codeVerb.test(text) && tech.test(text)) return true;
  // 使用者常說「做一個記帳本」「建立一個小工具」沒帶 App 這個字：名詞也算
  const makerVerb = /(做|寫|建立|製作|開發|設計|弄|架|實作|實現|想要?一?[個套款]|需要一?[個套款]|幫我(?:做|寫|建立|製作|開發|設計|弄))/;
  const productNoun = /(記帳本|記帳|小工具|工具|遊戲|網站|系統|平台|計算機|日曆|播放器|聊天室|助理|精靈|清單|筆記本|待辦)/;
  if (makerVerb.test(text) && productNoun.test(text)) return true;
  if (savedRepo && /(debug|修\s*bug|編譯|commit|push|推送|推上去|修好|繼續做|下一步)/i.test(text)) return true;
  return false;
}

/** 執行模式下，這句話是不是在承接前文、要求動手修改目前 App 或 repo */
export function looksLikeRepoAction(text: string, contextText = ''): boolean {
  const action =
    /(要怎麼|怎麼做|怎麼改|如何|幫我|請你|請幫|直接|改|修|固定|設定|加|新增|更新|移除|刪除|換成|變成|弄|處理|關掉|打開|補|實作|做)/;
  const repoTerm =
    /(簽名|簽章|keystore|keystore|jks|gradle|workflow|github\s*actions|apk|release|build|repo|github|android|安卓|程式碼|原始碼|編譯|commit|push|推送|分支|bug|錯誤|版本|檔案)/i;
  if (!action.test(text)) return false;
  if (repoTerm.test(text)) return true;
  const continuation = /(所以|那麼|那要|這樣|這個|這件|繼續|接下來|要怎麼|怎麼做|如何|把它)/;
  return continuation.test(text) && repoTerm.test(contextText);
}

/** 助理模式裡比較重的需求，先出計畫等確認 */
export function needsPlanForAssistant(text: string): boolean {
  return /(影片|動畫|圓桌|下載.{0,8}模型|會議摘要|音檔摘要|批次|大量|多張|完整.{0,6}(報告|分析|簡報)|做.{0,6}(報告|簡報|分析)|研究報告|深入分析|創業計畫|行銷企劃)/i.test(
    text,
  );
}

// ---------------------------------------------------------------------------
// 訊息解析：模型用 <ceo> JSON 陣列呼叫工具
// ---------------------------------------------------------------------------

export interface CeoAction {
  tool: string;
  args: Record<string, unknown>;
}

export interface ParsedResponse {
  actions: CeoAction[];
  prose: string;
  invalid?: string;
  /** ask_user/finish 之後被截斷的終端工具名（後面的動作未執行） */
  truncatedAfterTerminal?: string;
}

// 工具名單一來源：toolRegistry（強化階段 3），不要在這裡手寫清單
const KNOWN_TOOL_NAMES = TOOL_NAMES;
const TOOL_BY_KEY = new Map(KNOWN_TOOL_NAMES.map((n) => [n.replace(/[_\-\s]/g, '').toLowerCase(), n]));

/** 模型偶爾會把工具名寫成 checkrun、readfile 或 camelCase，盡量對回正式名稱 */
export function normalizeToolName(rawName: string): string {
  const raw = rawName.trim();
  if (!raw) return '';
  if (KNOWN_TOOL_NAMES.includes(raw)) return raw;
  const key = raw.replace(/[_\-\s]/g, '').toLowerCase();
  return TOOL_BY_KEY.get(key) || raw;
}

export function stripCeoTagText(text: string): string {
  return text
    .replace(/<ceo>[\s\S]*?<\/ceo>/gi, '')
    .replace(/<ceo>[\s\S]*$/i, '')
    .trim();
}

export function tryJsonParseLoose(raw: string): { ok: true; data: unknown } | { ok: false; error: string } {
  try {
    return { ok: true, data: JSON.parse(raw) as unknown };
  } catch (first) {
    // 模型可能多包了文字或結尾標籤：擷取第一個 [ 或 { 到最後一個 ] 或 } 再試一次
    const starts = [raw.indexOf('['), raw.indexOf('{')].filter((i) => i >= 0);
    if (starts.length > 0) {
      const start = Math.min(...starts);
      const end = Math.max(raw.lastIndexOf(']'), raw.lastIndexOf('}'));
      if (end > start) {
        const cut = raw.slice(start, end + 1);
        try {
          return { ok: true, data: JSON.parse(cut) as unknown };
        } catch {
          /* 繼續回傳原始錯誤 */
        }
      }
    }
    return { ok: false, error: first instanceof Error ? first.message : 'JSON 解析失敗' };
  }
}

/** ask_user / finish 是終端動作：後面的動作一律不執行（v0.50.88） */
export const TERMINAL_TOOLS = new Set(['ask_user', 'finish']);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/**
 * 解析一塊工具 JSON（嚴格，v0.50.88）：每一項必須是 plain object、
 * 有 tool 名、args（若有）必須是 plain object（字串 args 要能 parse 成
 * plain object）。任一項不合格整塊 invalid，不默默丟掉或補 {} 硬跑。
 */
function parseActionBlock(jsonText: string): { actions: CeoAction[] } | { invalid: string } {
  const parsedJson = tryJsonParseLoose(jsonText);
  if (!parsedJson.ok) return { invalid: parsedJson.error };
  const data = parsedJson.data;
  const rawList: unknown[] = Array.isArray(data) ? data : [data];
  const flat: unknown[] = [];
  for (const item of rawList) {
    if (isPlainObject(item) && 'calls' in item) {
      if (!Array.isArray(item.calls)) return { invalid: 'calls 必須是陣列' };
      flat.push(...item.calls);
    } else {
      flat.push(item);
    }
  }
  const actions: CeoAction[] = [];
  for (const item of flat) {
    if (!isPlainObject(item)) return { invalid: '工具指令每一項必須是物件' };
    const tool = normalizeToolName(String(item.tool ?? item.name ?? ''));
    if (!tool) return { invalid: '工具指令缺少 tool 名稱' };
    let args: unknown = item.args ?? item.arguments ?? {};
    if (typeof args === 'string') {
      try {
        args = JSON.parse(args);
      } catch {
        return { invalid: tool + ' 的 args 字串不是有效 JSON' };
      }
    }
    if (!isPlainObject(args)) return { invalid: tool + ' 的 args 必須是物件' };
    actions.push({ tool, args });
  }
  if (actions.length === 0) return { invalid: '區塊裡沒有可用的 tool 呼叫' };
  return { actions };
}

export function parseCeoResponse(raw: string): ParsedResponse {
  const text = raw.trim();
  // 多個 <ceo> 區塊全部解析（v0.50.88）：以前只讀第一塊，後面的被默默丟掉
  const blocks = [...text.matchAll(/<ceo>([\s\S]*?)<\/ceo>/gi)].map((m) => m[1].trim());
  if (blocks.length > 0) {
    const prose = stripCeoTagText(text);
    const actions: CeoAction[] = [];
    for (const block of blocks) {
      const parsed = parseActionBlock(block);
      if ('invalid' in parsed) return { actions: [], prose, invalid: parsed.invalid };
      actions.push(...parsed.actions);
    }
    return finishParse(actions, prose);
  }
  let jsonText = '';
  let prose = text;
  if (/<ceo>/i.test(text)) {
    // 模型漏了結尾 </ceo>：從 <ceo> 之後一路抓到結尾，仍試著解析工具指令
    const open = text.search(/<ceo>/i);
    prose = text.slice(0, open).trim();
    jsonText = text
      .slice(open + 5)
      .replace(/<\/ceo>\s*$/i, '')
      .trim();
    if (jsonText.startsWith('```')) jsonText = jsonText.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
  } else {
    const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
    if (fence && /"tool"/.test(fence[1])) {
      jsonText = fence[1].trim();
      prose = text.replace(fence[0], '').trim();
    } else if (/^\s*[\[{]/.test(text) && /"tool"/.test(text)) {
      jsonText = text;
      prose = '';
    }
  }
  if (!jsonText) {
    if (/<ceo>/i.test(text)) {
      return { actions: [], prose: stripCeoTagText(prose), invalid: '偵測到 <ceo> 區塊但沒有可解析的工具指令' };
    }
    return { actions: [], prose };
  }
  const parsed = parseActionBlock(jsonText);
  if ('invalid' in parsed) return { actions: [], prose: stripCeoTagText(prose), invalid: parsed.invalid };
  return finishParse(parsed.actions, stripCeoTagText(prose));
}

/** 終端動作截斷：ask_user/finish 之後的動作不執行 */
function finishParse(actions: CeoAction[], prose: string): ParsedResponse {
  const terminalIdx = actions.findIndex((a) => TERMINAL_TOOLS.has(a.tool));
  if (terminalIdx >= 0 && terminalIdx < actions.length - 1) {
    return {
      actions: actions.slice(0, terminalIdx + 1),
      prose,
      truncatedAfterTerminal: actions[terminalIdx].tool,
    };
  }
  return { actions, prose };
}

/** 串流時只顯示給使用者看的文字：藏起模型寫給系統的 <ceo> 工具指令 */
export function visibleStreamText(raw: string): string {
  let s = raw.replace(/<ceo>[\s\S]*?<\/ceo>/gi, '');
  const open = s.search(/<ceo>/i);
  if (open >= 0) s = s.slice(0, open);
  // 有些模型會改用 code fence 包工具 JSON，也不要顯示
  s = s.replace(/```(?:json)?[\s\S]*?(?:```|$)/gi, (m) => (/"(?:tool|calls)"/.test(m) ? '' : m));
  // 已經開始打 <ceo 標籤但還沒打完，先藏到整段結束
  s = s.replace(/<c(?:e(?:o)?)?\s*$/i, '');
  return s.trim();
}

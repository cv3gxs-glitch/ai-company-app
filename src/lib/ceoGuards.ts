// CEO 迴圈守衛（v0.50.60 邏輯快贏）：純函式，方便單獨測試。
// 1) 重複動作偵測：tool＋正規化參數指紋，連續 3 次相同就警告＋強制換模型。
// 2) 編譯錯誤指紋：正規化錯誤文字（去路徑/行號/雜訊），重複出現強制換修法/換模型。
// 3) 工具失敗回饋：把 toolRegistry 的 promptLine（正確參數格式）附回給模型。
// 4) ask_user 每任務上限 2 次，超過改請模型合理假設並在總結註明。
// 5) 意圖分類規則優先：明顯案例不打輕量模型分類器，只有模糊案例才呼叫。
import { extractExplicitRepo, isAppIntent, isNewAppIntent, looksLikeRepoAction, needsPlanForAssistant } from './ceoParse';
import { TOOL_DEFS, getToolDef } from './toolRegistry';
// ---------------------------------------------------------------------------
// 指紋：穩定字串化（key 排序、字串空白正規化）＋ FNV-1a hash
// ---------------------------------------------------------------------------
function normalizeValue(v: unknown): unknown {
  if (typeof v === 'string')
    return v.replace(/\s+/g, ' ').trim();
  if (Array.isArray(v))
    return v.map(normalizeValue);
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v as Record<string, unknown>).sort()) {
      const val = normalizeValue((v as Record<string, unknown>)[k]);
      if (val !== undefined && val !== '')
        out[k] = val;
    }
    return out;
  }
  return v;
}
export function stableStringify(v: unknown): string {
  return JSON.stringify(normalizeValue(v)) ?? '';
}
function fnv1a(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}
/** 動作指紋：工具名＋正規化參數（參數順序/多餘空白不影響；內容不同就不同） */
export function actionFingerprint(tool: string, args: Record<string, unknown> | undefined): string {
  const body = stableStringify(args || {});
  return tool + ':' + fnv1a(body) + ':' + body.length;
}
export interface RepeatState {
  fingerprint: string;
  streak: number;
}
export const REPEAT_LIMIT = 3;
/** 餵入下一個動作指紋，回傳新狀態與是否達到連續重複上限 */
export function nextRepeat(prev: RepeatState | null | undefined, fingerprint: string): {
  state: RepeatState;
  repeated: boolean;
} {
  const streak = prev && prev.fingerprint === fingerprint ? prev.streak + 1 : 1;
  return { state: { fingerprint, streak }, repeated: streak >= REPEAT_LIMIT };
}
/** 重複動作警告（注入給下一輪模型的訊息） */
export function repeatWarning(tool: string, streak: number): string {
  return (`重複動作警告：你已經連續 ${streak} 次用完全相同的參數呼叫 ${tool}，結果不會因為重複呼叫而改變。` +
    '系統已強制換一顆模型接手。請先看前面的工具結果，換一個完全不同的方法：' +
    '改參數、改用其他工具、或先查清楚現況再動手；不要再用相同參數呼叫同一個工具。');
}
// ---------------------------------------------------------------------------
// 編譯錯誤指紋：正規化錯誤文字，同一錯誤換行號/路徑仍視為同一個
// ---------------------------------------------------------------------------
export function normalizeCompileError(text: string): string {
  return (text || '')
    .replace(/\x1b\[[0-9;]*m/g, '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => /error|failed|exception|unresolved|type mismatch|conflicting|cannot|expecting/i.test(l))
    .map((l) => l
    .replace(/file:\/\/\S+/gi, 'file://…')
    .replace(/(?:[A-Za-z]:)?(?:\/[\w.@-]+)+\//g, '…/')
    .replace(/:\d+(?::\d+)?\b/g, '')
    .replace(/\b[0-9a-f]{7,40}\b/gi, '…')
    .replace(/\s+/g, ' ')
    .toLowerCase())
    .filter(Boolean)
    .slice(-12)
    .join(' | ')
    .slice(0, 2000);
}
export function compileErrorFingerprint(log: string): string {
  const norm = normalizeCompileError(log);
  if (!norm) {
    const tail = (log || '').replace(/\s+/g, ' ').trim().slice(-500).toLowerCase();
    return 'compile:' + fnv1a(tail) + ':' + tail.length;
  }
  return 'compile:' + fnv1a(norm) + ':' + norm.length;
}
// ---------------------------------------------------------------------------
// 工具失敗回饋：附上正確參數格式（toolRegistry promptLine）
// ---------------------------------------------------------------------------
/** 某工具的正確參數格式一行；promptLine 為空的配對工具從同行說明裡找 */
export function toolFormatLine(name: string): string {
  const def = getToolDef(name);
  if (def?.promptLine)
    return def.promptLine.replace(/^-\s*/, '');
  const paired = TOOL_DEFS.find((d) => d.promptLine.includes(name + '：') || d.promptLine.includes(name + ':'));
  if (paired) {
    const seg = paired.promptLine.split('；').find((s) => s.includes(name));
    if (seg)
      return seg.replace(/^-\s*/, '').trim();
  }
  return name + '：參數格式見系統提示的工具清單，args 必須是 JSON 物件';
}
export const TOOL_FORMAT_MARKER = '正確參數格式：';
/** 失敗訊息＋正確格式；已附過就不重複附 */
export function toolFailureLine(name: string, err: string): string {
  const base = name + ' 失敗：' + err;
  if (base.includes(TOOL_FORMAT_MARKER))
    return base;
  return base + '\n' + TOOL_FORMAT_MARKER + toolFormatLine(name) + '\n請照這個格式修正參數後再試，不要用相同參數重複呼叫。';
}
/**
* 把一整批要回給模型的工具結果裡的「<tool> 失敗：…」逐行補上正確參數格式。
* 只處理開頭就是工具名的失敗行；一般工具結果（tool：\n內容）不動。
*/
export function withToolFailureFeedback(lines: string[]): string[] {
  return lines.map((line) => {
    const m = /^([a-z][a-z0-9_]*) 失敗：([\s\S]*)$/.exec(line);
    if (!m || line.includes(TOOL_FORMAT_MARKER))
      return line;
    return toolFailureLine(m[1], m[2]);
  });
}
/** 工具以文字回報失敗（沒拋錯）時也附格式；看起來是正常結果就不動 */
export function maybeToolFailureText(name: string, text: string): string {
  if (!text || text.includes(TOOL_FORMAT_MARKER))
    return text;
  if (/^(失敗|錯誤|缺少|不認得|還沒有|找不到|沒有|無法|請先|參數)/.test(text.trim())) {
    return text + '\n' + TOOL_FORMAT_MARKER + toolFormatLine(name);
  }
  return text;
}
// ---------------------------------------------------------------------------
// ask_user 上限
// ---------------------------------------------------------------------------
export const ASK_USER_MAX = 2;
export function canAskUser(askedCount: number): boolean {
  return askedCount < ASK_USER_MAX;
}
export function askUserRejectedLine(askedCount: number): string {
  return (`ask_user 被擋下：這個任務已經問過使用者 ${askedCount} 次（上限 ${ASK_USER_MAX} 次），不要再問了。` +
    '請用最合理的假設繼續把任務做完，並在 finish 的 summary 裡逐條註明你做了哪些假設，讓使用者事後能檢查。');
}
// ---------------------------------------------------------------------------
// 意圖分類：關鍵字規則優先，只有模糊案例回 null 交給輕量模型分類器
// ---------------------------------------------------------------------------
export type CeoIntentMode = 'new_app' | 'edit_app' | 'assistant_plan' | 'assistant';
export interface RuleIntent {
  mode: CeoIntentMode;
  confidence: number;
  reason: string;
  source: 'rule';
}
const CONTINUATION_RE = /^(繼續|繼續做|接著做|接下去|好|好的|好啊|可以|沒問題|嗯|嗯嗯|對|是的|ok|okay|yes|go|start|開始|開始做|執行|就這樣|照這樣|照做|請繼續)[!！。.~～\s]*$/i;
const GREETING_RE = /^(你好|您好|哈囉|嗨|hi|hello|hey|早安|午安|晚安|謝謝|感謝|辛苦了|再見|掰掰|bye|thanks|thank you)[!！。.~～\s]*$/i;
/** 明顯要動手的動詞/工具任務字眼：出現就不算純聊天 */
const ACTION_HINT_RE = /(做|寫|改|修|加|新增|建立|製作|開發|畫|生成|翻譯|查|搜尋|提醒|排程|寄|下載|整理|分析|報告|簡報|影片|圓桌|記住|設定|刪除|移除|編譯|push|commit|github|repo|app|apk)/i;
export function classifyIntentByRules(text: string, opts: {
  savedRepo?: string;
  mode?: 'plan' | 'exec';
  recentContext?: string;
} = {}): RuleIntent | null {
  const raw = (text || '').trim();
  if (!raw)
    return null;
  const savedRepo = opts.savedRepo || '';
  const mode = opts.mode || 'plan';
  // 1) 明確 GitHub repo URL／指定 repo：改既有 App（與既有 explicitRepo 行為一致）
  if (extractExplicitRepo(raw)) {
    return { mode: 'edit_app', confidence: 0.95, reason: '訊息含明確 repo', source: 'rule' };
  }
  // 2) 短承接句（繼續/好/ok）：承接前文；執行模式且前文是 repo 動作才當改 App，
  // 其餘當一般助理承接（歷史會帶進去，模型接著聊/接著做）
  if (CONTINUATION_RE.test(raw)) {
    if (mode === 'exec' &&
      savedRepo &&
      (looksLikeRepoAction(raw, opts.recentContext || '') ||
        /(簽名|keystore|gradle|workflow|apk|repo|github|編譯|commit|程式碼|bug)/i.test(opts.recentContext || ''))) {
      return { mode: 'edit_app', confidence: 0.85, reason: '執行模式承接 repo 任務', source: 'rule' };
    }
    return { mode: 'assistant', confidence: 0.9, reason: '短承接句', source: 'rule' };
  }
  // 3) 打招呼/道謝等純聊天短句
  if (GREETING_RE.test(raw)) {
    return { mode: 'assistant', confidence: 0.95, reason: '純聊天短句', source: 'rule' };
  }
  // 4) 明確做全新 App
  if (isNewAppIntent(raw)) {
    return { mode: 'new_app', confidence: 0.9, reason: '明確全新 App', source: 'rule' };
  }
  // 5) 明確改既有 App：祈使句直接走規則；「怎麼改…？」這類問法在規劃模式
  // 可能只是想問方法，交給分類器（維持既有行為）；執行模式一律動手。
  if (isAppIntent(raw, savedRepo)) {
    const questionOnly = /[?？]\s*$/.test(raw) && /(怎麼|如何|為什麼|為何|是什麼|可以嗎|要不要)/.test(raw);
    if (!questionOnly || mode === 'exec') {
      return { mode: 'edit_app', confidence: 0.88, reason: '明確 App 任務', source: 'rule' };
    }
    return null;
  }
  // 6) 明顯重大助理任務（完整報告/簡報/影片…）：先規劃
  if (needsPlanForAssistant(raw)) {
    return { mode: 'assistant_plan', confidence: 0.85, reason: '重大助理任務', source: 'rule' };
  }
  // 7) 純聊天短句：短、沒有動手字眼 → 一般助理，不必打分類器
  const compact = raw.replace(/\s+/g, '');
  if (compact.length <= 24 && !ACTION_HINT_RE.test(raw)) {
    return { mode: 'assistant', confidence: 0.82, reason: '短句純聊天', source: 'rule' };
  }
  // 模糊案例：交給輕量模型分類器
  return null;
}

// ---------------------------------------------------------------------------
// 任務狀態注入（v0.50.61）：每輪把精簡結構化狀態附在工具結果後面，
// 讓換模型／長任務時模型不用從整段歷史重建進度。預算上限固定，
// 且 ceoAgent 會先剝掉歷史裡舊的狀態區塊，只保留最新一份，避免重複膨脹。
// ---------------------------------------------------------------------------
export const TASK_STATE_MARKER = '【任務狀態】';
export const TASK_STATE_BUDGET = 600;
export interface TaskStateInput {
  /** 計畫步驟（沒有計畫給空陣列） */
  steps?: Array<{ title: string; status: string }>;
  /** 已完成動作摘要（舊→新），只取最近幾筆 */
  recentActions?: string[];
  /** 目前卡點／最近一次錯誤 */
  blocker?: string;
  budget?: number;
}
export function buildTaskStateBlock(input: TaskStateInput): string {
  const budget = Math.max(120, input.budget ?? TASK_STATE_BUDGET);
  const lines: string[] = [TASK_STATE_MARKER];
  const steps = input.steps || [];
  if (steps.length) {
    const done = steps.filter((s) => s.status === 'done').length;
    const current = steps.find((s) => s.status === 'doing') || steps.find((s) => s.status !== 'done');
    lines.push(
      `計畫進度：${done}/${steps.length}` +
        (current ? `，目前：${current.title.slice(0, 60)}（${current.status}）` : '，全部完成'),
    );
  } else {
    lines.push('計畫進度：無計畫步驟（直接執行）');
  }
  const recent = (input.recentActions || []).filter(Boolean).slice(-8);
  lines.push('已完成動作：' + (recent.length ? recent.map((a) => a.slice(0, 40)).join('、') : '（尚無）'));
  const blocker = (input.blocker || '').replace(/\s+/g, ' ').trim();
  lines.push('目前卡點：' + (blocker ? blocker.slice(0, 160) : '無'));
  let block = lines.join('\n');
  if (block.length > budget) block = block.slice(0, budget - 1) + '…';
  return block;
}
/** 剝掉一段訊息尾端舊的任務狀態區塊（注入新的一份前先清，避免歷史裡堆很多份） */
export function stripTaskStateBlock(content: string): string {
  const at = content.lastIndexOf('\n\n' + TASK_STATE_MARKER);
  if (at >= 0) return content.slice(0, at);
  return content.startsWith(TASK_STATE_MARKER) ? '' : content;
}

// ---------------------------------------------------------------------------
// 助理模式 finish 自檢（v0.50.61）：finish 前用輕量模型逐項對照原始需求，
// 未完成就退回迴圈補做，最多退 2 次，之後接受但在總結註明未完成項目。
// 簡單短任務跳過自檢省額度：需求去空白 <=30 字、沒有多項目跡象、
// 且實際動作 <=2 次，視為 trivial。
// ---------------------------------------------------------------------------
export const FINISH_CHECK_MAX_BOUNCES = 2;
export const FINISH_CHECK_TRIVIAL_CHARS = 30;
const MULTI_ITEM_RE = /(、|以及|還要|另外|同時|順便|並|然後|接著|之後|第一|第二|1[.、)]|2[.、)]|[-*]\s)/;
export function finishCheckSkipReason(input: {
  requirement: string;
  actionCount: number;
}): string | null {
  const compact = (input.requirement || '').replace(/\s+/g, '');
  if (!compact) return 'no-requirement';
  if (compact.length <= FINISH_CHECK_TRIVIAL_CHARS && !MULTI_ITEM_RE.test(input.requirement) && input.actionCount <= 2)
    return 'trivial';
  return null;
}
export interface FinishCheckResult {
  complete: boolean;
  missing: string[];
}
/** 解析輕量模型回的 JSON；解析不出來回 null（呼叫端照常接受 finish，不擋使用者） */
export function parseFinishCheck(text: string): FinishCheckResult | null {
  const m = /\{[\s\S]*\}/.exec(text || '');
  if (!m) return null;
  try {
    const data = JSON.parse(m[0]) as { complete?: unknown; missing?: unknown };
    const missing = Array.isArray(data.missing)
      ? data.missing.map((x) => String(x).trim()).filter(Boolean).slice(0, 8)
      : [];
    if (typeof data.complete !== 'boolean' && missing.length === 0) return null;
    return { complete: data.complete === true && missing.length === 0, missing };
  } catch {
    return null;
  }
}
export type FinishCheckDecision = 'accept' | 'bounce' | 'accept-with-note';
/** 依已退回次數決定：完整→接受；未完成且未達上限→退回；達上限→接受但註明 */
export function decideFinishCheck(bouncesSoFar: number, check: FinishCheckResult): FinishCheckDecision {
  if (check.complete || check.missing.length === 0) return 'accept';
  return bouncesSoFar < FINISH_CHECK_MAX_BOUNCES ? 'bounce' : 'accept-with-note';
}
/** 退回迴圈時給模型的訊息：列出未完成項目，請補做後再 finish */
export function finishBounceLine(missing: string[], bounce: number): string {
  return (
    `【完成自檢未通過（第 ${bounce}/${FINISH_CHECK_MAX_BOUNCES} 次退回）】` +
    '對照使用者的原始需求，下面項目還沒完成或總結裡沒交代：\n' +
    missing.map((x, i) => `${i + 1}. ${x}`).join('\n') +
    '\n請直接用工具把這些補做完（做不到就照實說明原因），再呼叫 finish 並在 summary 逐項交代。不要重做已經完成的部分。'
  );
}
/** 退回達上限仍未完成時，附在總結後面的註明 */
export function finishIncompleteNote(missing: string[]): string {
  return '\n\n（完成自檢提醒：以下項目可能還沒完成，請你確認：' + missing.join('；') + '）';
}

import { planningCritiquePrompt } from './roundtableLensCore.ts';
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
  /** 難度分級（v0.50.62）：simple/normal/hard */
  tier?: string;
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
  if (input.tier) lines.push('難度分級：' + input.tier);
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
export function decideFinishCheck(bouncesSoFar: number, check: FinishCheckResult, maxBounces: number = FINISH_CHECK_MAX_BOUNCES): FinishCheckDecision {
  if (check.complete || check.missing.length === 0) return 'accept';
  return bouncesSoFar < maxBounces ? 'bounce' : 'accept-with-note';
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

// ---------------------------------------------------------------------------
// 上下文壓縮（v0.50.62）：CEO 歷史超過上限時，不再直接截斷丟棄舊輪次，
// 改用輕量模型把舊輪次壓成結構化摘要（決策／已嘗試方法／產物／卡點／
// 計畫狀態），摘要取代舊輪次、最近輪次原文保留。同一段 span 以內容指紋
// 快取（per task），不重複壓縮；壓縮失敗／逾時／摘要不合格時，呼叫端
// 退回既有 trimHistory 截斷。這裡只放純函式：規劃 span、組 prompt、
// 驗證摘要、套用摘要；實際呼叫模型在 ceoAgent。
// 預算上限：觸發 80k 字、保留尾段約 34k 字、餵給壓縮器的輸入上限 60k 字
// （單則上限 6k）、摘要上限 3k 字、每輪執行最多壓 6 次（ceoAgent 控管）。
// ---------------------------------------------------------------------------
export const COMPRESS_TRIGGER_CHARS = 80000;
export const COMPRESS_KEEP_CHARS = 34000;
export const COMPRESS_KEEP_MIN_MSGS = 8;
export const COMPRESS_MIN_SPAN_CHARS = 24000;
export const COMPRESS_MIN_SPAN_MSGS = 4;
export const COMPRESS_INPUT_CAP = 60000;
export const COMPRESS_MSG_CAP = 6000;
export const COMPRESS_SUMMARY_CAP = 3000;
export const COMPRESS_MAX_PER_RUN = 6;
export const COMPRESS_TIMEOUT_MS = 45000;
export const COMPRESS_SUMMARY_MARKER = '【先前進度摘要（系統壓縮）】';

export interface HistoryMsgLike {
role: string;
content: unknown;
}
function msgText(m: HistoryMsgLike): string {
return typeof m.content === 'string'? m.content: '';
}
export function historyChars(messages: HistoryMsgLike[]): number {
return messages.reduce((n, m) => n + msgText(m).length, 0);
}
/** 不可壓掉的訊息：原始需求（模型要一直看得到） */
export function isProtectedHistoryMsg(m: HistoryMsgLike): boolean {
return msgText(m).includes('【使用者需求】');
}
export interface CompressionPlan {
/** 要壓縮的訊息索引（舊→新，不含受保護訊息） */
spanIndices: number[];
/** 尾段原文起始索引（含）之後全部保留 */
tailStart: number;
/** span 內受保護訊息的索引（移到摘要之後保留原文） */
protectedIndices: number[];
/** span 內容指紋：同一段內容永遠同一個 key，供 per-task 快取 */
spanKey: string;
spanChars: number;
totalChars: number;
}
/** span 指紋：逐則 role＋長度＋全文 hash，內容變了 key 就變 */
export function compressionSpanKey(messages: HistoryMsgLike[], spanIndices: number[]): string {
let acc = '';
for (const i of spanIndices) {
const text = msgText(messages[i]);
acc += messages[i].role + ':' + text.length + ':' + fnv1a(text) + ';';
}
return 'span:' + fnv1a(acc) + ':' + spanIndices.length;
}
/**
* 規劃壓縮：總字數超過觸發上限才需要；尾段保留最近約 keepChars 字
* （至少 keepMinMsgs 則），其餘舊輪次（扣掉受保護訊息）為 span。
* span 太小（壓了也省不了多少）回 null，呼叫端照舊截斷。
*/
export function planHistoryCompression(
messages: HistoryMsgLike[],
opts: { triggerChars?: number; keepChars?: number; keepMinMsgs?: number} = {},
): CompressionPlan | null {
const trigger = opts.triggerChars?? COMPRESS_TRIGGER_CHARS;
const keepChars = opts.keepChars?? COMPRESS_KEEP_CHARS;
const keepMin = opts.keepMinMsgs?? COMPRESS_KEEP_MIN_MSGS;
const totalChars = historyChars(messages);
if (totalChars <= trigger) return null;
if (messages.length <= keepMin + COMPRESS_MIN_SPAN_MSGS) return null;
let tailStart = messages.length;
let kept = 0;
while (tailStart > 0) {
const idx = tailStart - 1;
const len = msgText(messages[idx]).length;
if (messages.length - idx > keepMin && kept + len > keepChars) break;
kept += len;
tailStart = idx;
}
const spanIndices: number[] = [];
const protectedIndices: number[] = [];
let spanChars = 0;
for (let i = 0; i < tailStart; i++) {
if (isProtectedHistoryMsg(messages[i])) {
protectedIndices.push(i);
} else {
spanIndices.push(i);
spanChars += msgText(messages[i]).length;
}
}
if (spanIndices.length < COMPRESS_MIN_SPAN_MSGS || spanChars < COMPRESS_MIN_SPAN_CHARS) return null;
return {
spanIndices,
tailStart,
protectedIndices,
spanKey: compressionSpanKey(messages, spanIndices),
spanChars,
totalChars,
};
}
/** 組餵給壓縮器的輸入：逐則截斷、總量封頂，舊→新；已有摘要會被併入新摘要 */
export function buildCompressionInput(
messages: HistoryMsgLike[],
plan: CompressionPlan,
cap: number = COMPRESS_INPUT_CAP,
): string {
const parts: string[] = [];
let used = 0;
for (const i of plan.spanIndices) {
const m = messages[i];
let text = msgText(m);
if (!text.trim()) continue;
if (text.length > COMPRESS_MSG_CAP) {
const head = Math.floor(COMPRESS_MSG_CAP * 0.6);
text = text.slice(0, head) + '\n…（本則過長，中間省略）…\n' + text.slice(text.length - (COMPRESS_MSG_CAP - head));
}
const line = (m.role === 'user' ? '【使用者／工具結果】\n' : '【助理】\n') + text;
if (used + line.length > cap) {
const remain = cap - used;
if (remain > 400) parts.push(line.slice(0, remain) + '\n…（更早內容因預算省略）');
break;
}
parts.push(line);
used += line.length;
}
return parts.join('\n\n');
}
export const COMPRESSION_SECTIONS = ['決策', '已嘗試', '產物', '卡點', '計畫狀態'] as const;
export function compressionSystemPrompt(): string {
return (
'你是上下文壓縮器。把下面一段 CEO 任務的舊對話輪次壓成結構化摘要，讓接手的模型不用看原文就能繼續。' +
'只輸出摘要本身，不要前言、不要 code fence。必須包含這五個小節（沒有內容就寫「無」）：\n' +
'【決策】已定案的選擇與使用者偏好、限制。\n' +
'【已嘗試】試過的方法與結果，失敗的要寫為什麼失敗，避免重蹈覆轍。\n' +
'【產物】已建立／修改的檔案、commit、產物名稱與路徑。\n' +
'【卡點】尚未解決的錯誤、等待事項、風險。\n' +
'【計畫狀態】計畫步驟做到哪、接下來要做什麼。\n' +
'保留具體名稱、路徑、數字與錯誤訊息關鍵字；不要編造原文沒有的事；總長度控制在 2500 字內。' +
'若原文裡已有【先前進度摘要】，把它的內容併入新摘要，不要遺漏。'
);
}
/** 驗證壓縮摘要：太短、缺小節視為不合格回 null（呼叫端退回截斷）；過長截到上限 */
export function validateCompressionSummary(text: string): string | null {
const clean = (text || '').replace(/^```[a-z]*\n?/i, '').replace(/\n?```$/, '').trim();
if (clean.length < 80) return null;
const hits = COMPRESSION_SECTIONS.filter((s) => clean.includes(s)).length;
if (hits < 3) return null;
return clean.length > COMPRESS_SUMMARY_CAP? clean.slice(0, COMPRESS_SUMMARY_CAP) + '…': clean;
}
/** 套用摘要：摘要訊息＋受保護原文＋尾段原文，取代 span（不改動原陣列） */
export function applyCompression<T extends HistoryMsgLike>(
messages: T[],
plan: CompressionPlan,
summary: string,
): T[] {
const summaryMsg = {
role: 'user',
content:
COMPRESS_SUMMARY_MARKER +
'以下是更早輪次的結構化摘要（原文已壓縮，請視為已發生的事實，不要重做已完成的部分）：\n' +
summary,
} as T;
return [
summaryMsg,
...plan.protectedIndices.map((i) => messages[i]),
...messages.slice(plan.tailStart),
];
}

// ---------------------------------------------------------------------------
// 規劃圓桌（v0.50.62）：重大任務在 propose_plan 之前，先讓 2–3 顆不同
// 模型批評盲點／風險，批評餵進規劃 prompt。只在 new_app 與「大型修改」
// 觸發（設定可關，預設開）；一般修改與助理任務不跑，省額度與時間。
// 大型修改啟發式（isLargeEdit）：計分制，>=3 分算大型——
// 需求長（>=320 字 +3、>=220 字 +2、>=120 字 +1）、多項目（分隔詞 >=3 個 +2、>=2 個 +1）、
// 範圍詞（重構/改版/架構/遷移/同步/登入/付款/權限/離線/全域… 每類 +1，上限 +2）、
// 提到 >=3 個檔案/模組（+1）、跨頁面/全 App（+1）。
// 例：「把按鈕改紅色」0 分不跑；「重構設定頁架構、加同步與通知、
// 所有頁面支援深色模式」>=5 分跑。
// ---------------------------------------------------------------------------
const LARGE_SCOPE_RES: RegExp[] = [
/(重構|改版|大改|全面|整體|架構|重新設計|翻新)/,
/(資料庫|遷移|同步|備份|還原|匯入|匯出)/,
/(登入|帳號|付款|訂閱|權限|金鑰|加密|安全)/,
/(通知|背景|排程|離線|推播|前景服務)/,
/(多語系|國際化|主題|深色模式|無障礙)/,
];
const MULTI_ITEM_WORD_RE = /(、|以及|還要|另外|同時|順便|然後|接著|加上|還有|並且|並|也要)/g;
export function largeEditScore(requirement: string): { score: number; reasons: string[]} {
const raw = requirement || '';
const compact = raw.replace(/\s+/g, '');
const reasons: string[] = [];
let score = 0;
if (compact.length >= 320) {
score += 3;
reasons.push('需求很長（' + compact.length + ' 字）');
} else if (compact.length >= 220) {
score += 2;
reasons.push('需求長（' + compact.length + ' 字）');
} else if (compact.length >= 120) {
score += 1;
reasons.push('需求較長（' + compact.length + ' 字）');
}
const multi = (raw.match(MULTI_ITEM_WORD_RE) || []).length;
if (multi >= 3) {
score += 2;
reasons.push('多項目（' + multi + ' 處）');
} else if (multi >= 2) {
score += 1;
reasons.push('多項目（' + multi + ' 處）');
}
let scopeHits = 0;
for (const re of LARGE_SCOPE_RES) if (re.test(raw)) scopeHits += 1;
if (scopeHits > 0) {
score += Math.min(2, scopeHits);
reasons.push('涉及大範圍主題（' + scopeHits + ' 類）');
}
const files = new Set(raw.match(/[\w./-]+\.(kt|java|ts|tsx|js|gradle|xml|json|md)\b/gi) || []);
if (files.size >= 3) {
score += 1;
reasons.push('提到多個檔案（' + files.size + ' 個）');
}
if (/(所有頁面|每個頁面|全部頁面|全\s*app|整個\s*app|全域|到處都要)/i.test(raw)) {
score += 1;
reasons.push('跨全 App 範圍');
}
return { score, reasons};
}
export const LARGE_EDIT_THRESHOLD = 3;
export function isLargeEdit(requirement: string): boolean {
return largeEditScore(requirement).score >= LARGE_EDIT_THRESHOLD;
}
export const ROUNDTABLE_MAX_PANEL = 3;
export const ROUNDTABLE_TIMEOUT_MS = 40000;
export const ROUNDTABLE_CRITIQUE_CAP = 2400;
/** 圓桌 gating：開關、意圖、大型修改、可用模型數都過才跑 */
export function shouldRunPlanningRoundtable(input: {
intentMode: CeoIntentMode;
requirement: string;
enabled: boolean;
usableModelCount: number;
}): { run: boolean; reason: string} {
if (!input.enabled) return { run: false, reason: '設定已關閉規劃圓桌'};
if (input.intentMode!== 'new_app' && input.intentMode!== 'edit_app')
return { run: false, reason: '非 App 任務不跑規劃圓桌'};
if (input.intentMode === 'edit_app' &&!isLargeEdit(input.requirement))
return { run: false, reason: '一般修改（非大型）不跑規劃圓桌'};
if (input.usableModelCount < 2)
return { run: false, reason: '可用模型少於 2 顆，圓桌批評意義不大'};
return {
run: true,
reason: input.intentMode === 'new_app'? '全新 App': '大型修改（' + largeEditScore(input.requirement).reasons.join('、') + '）',
};
}
export function roundtableCritiqueSystemPrompt(angleIndex: number = 0): string {
// v0.50.77：批評者分工（需求盲點／技術風險／驗證方式），規格在 roundtableLensCore
return planningCritiquePrompt(angleIndex);
}
/** 把多顆模型的批評整理成餵給規劃 prompt 的區塊：去重、封頂 */
export function formatRoundtableCritique(
entries: Array<{ label: string; text: string}>,
cap: number = ROUNDTABLE_CRITIQUE_CAP,
): string {
const seen = new Set<string>();
const blocks: string[] = [];
for (const e of entries) {
const lines = (e.text || '')
.split('\n')
.map((l) => l.trim())
.filter((l) => l.length >= 4)
.filter((l) => {
const key = l.replace(/^[-*•\d.、\s]+/, '').slice(0, 40);
if (seen.has(key)) return false;
seen.add(key);
return true;
})
.slice(0, 5);
if (lines.length) blocks.push('（' + e.label + '）\n' + lines.join('\n'));
}
if (!blocks.length) return '';
const body = blocks.join('\n');
return (
'\n\n【規劃前圓桌批評】規劃前先讓其他模型挑過盲點與風險，請在計畫裡逐項回應：' +
'相關的納入步驟／風險／驗證方式，明顯不適用的可以忽略但不要照單全收。\n' +
(body.length > cap? body.slice(0, cap) + '…': body)
);
}

// ---------------------------------------------------------------------------
// 難度分級（v0.50.62）：simple 直接做（最小迴圈、不加檢查）、
// normal 照既有 plan-execute、hard/high-uncertainty finish 前加一輪反思
// （模型批評自己的成果 vs 原始需求，缺口退回補做）。反思與既有 finish
// 自檢共用同一個檢查點與退回計數，不重複檢查兩次：hard 用反思 prompt、
// normal 助理任務用原本自檢、simple 跳過。分級記入診斷與任務狀態。
// ---------------------------------------------------------------------------
export type DifficultyTier = 'simple' | 'normal' | 'hard';
export const DIFFICULTY_LABELS: Record<DifficultyTier, string> = {
simple: '簡單（直接做）',
normal: '一般（規劃執行）',
hard: '困難／高不確定（完成前反思）',
};
const UNCERTAINTY_RE = /(不確定|研究|比較|評估|最佳|哪種|風險|複雜|整合|遷移|架構|最佳化|效能|相容|疑難|查不出|偶發|有時會)/;
export function classifyDifficulty(input: {
intentMode: CeoIntentMode;
requirement: string;
}): { tier: DifficultyTier; reasons: string[]} {
const raw = input.requirement || '';
const compact = raw.replace(/\s+/g, '');
const reasons: string[] = [];
if (input.intentMode === 'new_app') {
return { tier: 'hard', reasons: ['全新 App，從零建立不確定性高']};
}
if (input.intentMode === 'assistant_plan') {
return { tier: 'hard', reasons: ['重大助理任務（先規劃）']};
}
if (input.intentMode === 'edit_app') {
const large = largeEditScore(raw);
if (large.score >= LARGE_EDIT_THRESHOLD) {
return { tier: 'hard', reasons: ['大型修改：' + large.reasons.join('、')]};
}
if (UNCERTAINTY_RE.test(raw) && compact.length >= 80) {
return { tier: 'hard', reasons: ['修改含高不確定字眼且需求較長']};
}
return { tier: 'normal', reasons: ['一般 App 修改']};
}
// assistant
const multi = (raw.match(MULTI_ITEM_WORD_RE) || []).length;
if (compact.length >= 260 || (multi >= 3 && compact.length >= 120)) {
return { tier: 'hard', reasons: ['助理任務需求長／多項目']};
}
if (UNCERTAINTY_RE.test(raw) && compact.length >= 120) {
return { tier: 'hard', reasons: ['助理任務含高不確定字眼']};
}
if (compact.length <= 60 && multi === 0) {
// 短、單一項目：直接做（最小迴圈）
return { tier: 'simple', reasons: ['短需求、單一項目']};
}
return { tier: 'normal', reasons: ['一般助理任務']};
}
/**
* finish 檢查 gating（反思與自檢共用一個檢查點，避免雙重檢查）：
* - hard：一律反思（助理與 App 都做，App 編譯成功路徑由呼叫端另外觸發一次）
* - normal：維持既有行為（只有助理模式自檢，trivial 跳過）
* - simple：跳過；但實際動作很多（>=8）代表低估難度，升級成一般自檢
*/
export function finishCheckGate(input: {
tier: DifficultyTier;
kind: 'app' | 'assistant';
requirement: string;
actionCount: number;
}): { run: boolean; mode: 'check' | 'reflection'; reason: string} {
if (input.tier === 'hard') return { run: true, mode: 'reflection', reason: 'hard 任務完成前反思'};
if (input.tier === 'simple') {
if (input.actionCount >= 8)
return { run: true, mode: 'check', reason: 'simple 但動作多（' + input.actionCount + '），升級自檢'};
return { run: false, mode: 'check', reason: 'tier-simple'};
}
if (input.kind!== 'assistant') return { run: false, mode: 'check', reason: 'normal-app（編譯結果即驗證）'};
const skip = finishCheckSkipReason({ requirement: input.requirement, actionCount: input.actionCount});
if (skip) return { run: false, mode: 'check', reason: skip};
return { run: true, mode: 'check', reason: 'normal 助理任務自檢'};
}
export function reflectionSystemPrompt(): string {
return (
'你是完成前的反思批評者。這是困難／高不確定任務，請嚴格批評助理自己的成果：' +
'把原始需求逐項拆開，對照總結與已完成動作，找出沒做完、沒驗證、講得太滿（宣稱完成但沒有證據）、' +
'或可能出錯的邊界情況。只回傳一個 JSON，不要有其他文字或 code fence：' +
'{"complete":true或false,"missing":["缺口或未驗證項目"]}。' +
'真的都完成且有交代才給 complete=true；有任何實質缺口就列進 missing（最多 6 項）。不要吹毛求疵格式問題。'
);
}

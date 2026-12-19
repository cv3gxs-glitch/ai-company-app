// 驗證分離核心（v0.50.81）：重要文字產出（報告／計畫／長答覆／hard 任務）
// 交給「與作者不同供應商」的模型，照 checklist 對照原始需求驗證；
// 一般任務維持輕量 finish 自檢、simple 跳過（長產出除外），不雙重檢查。
// 純函式（gate／prompt／解析／退回判定／截斷／徽章／候選排序），
// 實際呼叫模型在 ceoAgent；Node 測試可直接 import（tests/verifier.test.mjs）。
import { rankCandidates, type RankedCandidate, type RouteCandidate} from './modelRouter.ts';

/** 退回上限：與既有 finish 自檢共用同一個計數（ceoAgent 的 ctx.finishBounces），
* 驗證與自檢合計最多退 2 次，不各自計數、不雙重花費。 */
export const VERIFIER_MAX_BOUNCES = 2;
/** 產出達此字數視為長答覆（重要產出），normal／simple 也要驗證 */
export const VERIFIER_LONG_OUTPUT_CHARS = 1200;
/** 餵給驗證模型的輸入總上限（字元）：需求＋證據＋產出合計封頂 */
export const VERIFIER_INPUT_CAP = 9000;
export const VERIFIER_TIMEOUT_MS = 45000;
/** 驗證模型最多試幾顆候選（第一顆失敗換下一顆，仍失敗就 fail-open 交付） */
export const VERIFIER_MAX_ATTEMPTS = 2;

export type VerifierCategory =
| 'completeness'
| 'unsupported_claims'
| 'numbers_dates'
| 'consistency'
| 'format';
export type VerifierSeverity = 'high' | 'medium' | 'low';

export const VERIFIER_CATEGORY_LABELS: Record<VerifierCategory, string> = {
completeness: '完整性',
unsupported_claims: '無依據宣稱',
numbers_dates: '數字／日期',
consistency: '內部一致性',
format: '格式',
};
export const VERIFIER_SEVERITY_LABELS: Record<VerifierSeverity, string> = {
high: '高',
medium: '中',
low: '低',
};

export interface VerifierIssue {
category: VerifierCategory;
severity: VerifierSeverity;
detail: string;
evidence?: string;
}
export interface VerifierVerdict {
verdict: 'pass' | 'issues';
issues: VerifierIssue[];
}

// ---------------------------------------------------------------------------
// Gate：哪些產出要跨模型驗證、哪些維持輕量自檢、哪些跳過
// ---------------------------------------------------------------------------
export type VerifierGateMode = 'verify' | 'light' | 'skip';
export type ImportantKind = 'hard' | 'report' | 'plan' | 'long' | null;

const REPORT_REQ_RE =
/(報告|簡報|研究|分析|評估|比較|調查|企劃|規劃書|計畫書|方案|report|analysis|research|plan\b)/i;
const REPORT_OUT_RE = /(^|\n)\s*(#{1,3}\s|【(結論|摘要|建議|風險|分析|報告|計畫|步驟))/;

export function importantKindOf(input: {
tier: 'simple' | 'normal' | 'hard';
requirement: string;
output: string;
isPlan?: boolean;
planNeeded?: boolean;
}): ImportantKind {
if (input.isPlan) return 'plan';
if (input.tier === 'hard') return 'hard';
if (input.planNeeded) return 'plan';
if (REPORT_REQ_RE.test(input.requirement || '')) return 'report';
const out = input.output || '';
if (out.length >= VERIFIER_LONG_OUTPUT_CHARS) return 'long';
if (out.length >= 600 && REPORT_OUT_RE.test(out)) return 'report';
return null;
}

/**
* 驗證 gate（與既有 finishCheckGate 銜接，ceoAgent 決定最終路徑）：
* - 設定關閉 → light（退回既有自檢／反思行為，不驗證）
* - 重要產出（hard／報告／計畫／長答覆）→ verify（取代自檢，不雙重檢查）
* - simple 且產出不長 → skip
* - 其餘 normal → light（輕量自檢）
*/
export function verifierGate(input: {
enabled: boolean;
tier: 'simple' | 'normal' | 'hard';
kind: 'app' | 'assistant';
requirement: string;
output: string;
isPlan?: boolean;
planNeeded?: boolean;
}): { mode: VerifierGateMode; important: ImportantKind; reason: string} {
const important = importantKindOf(input);
if (!input.enabled) return { mode: 'light', important, reason: '設定已關閉跨模型驗證'};
if (important) return { mode: 'verify', important, reason: '重要產出（' + important + '）跨模型驗證'};
if (input.tier === 'simple') return { mode: 'skip', important: null, reason: 'tier-simple 且產出不長'};
return { mode: 'light', important: null, reason: '一般任務維持輕量自檢'};
}

// ---------------------------------------------------------------------------
// 智慧截斷：頭尾保留＋中段關鍵行（數字／日期／標題／結論），總量封頂
// ---------------------------------------------------------------------------
const KEY_LINE_RE = /(\d|%|結論|建議|風險|步驟|摘要|#{1,3}\s|【)/;
export function truncateSmart(text: string, cap: number): string {
const raw = text || '';
if (raw.length <= cap) return raw;
if (cap < 200) return raw.slice(0, Math.max(0, cap - 1)) + '…';
const headCap = Math.floor(cap * 0.45);
const tailCap = Math.floor(cap * 0.3);
const head = raw.slice(0, headCap);
const tail = raw.slice(raw.length - tailCap);
const middle = raw.slice(headCap, raw.length - tailCap);
const keyBudget = cap - headCap - tailCap - 60;
const keyLines: string[] = [];
let used = 0;
for (const line of middle.split('\n')) {
const t = line.trim();
if (t.length < 4 ||!KEY_LINE_RE.test(t)) continue;
const clipped = t.slice(0, 160);
if (used + clipped.length + 1 > keyBudget) break;
keyLines.push(clipped);
used += clipped.length + 1;
}
const midBlock = keyLines.length
? '\n…（中段省略，以下是中段含數字／日期／標題的關鍵行）…\n' + keyLines.join('\n') + '\n…（接回結尾）…\n'
: '\n…（中段省略）…\n';
const out = head + midBlock + tail;
return out.length > cap? out.slice(0, cap - 1) + '…': out;
}

/** 組餵給驗證模型的輸入：原始需求＋計畫步驟＋已完成動作（證據）＋待驗產出，合計封頂 */
export function buildVerifierInput(input: {
requirement: string;
output: string;
planSteps?: string[];
actions?: string[];
/** 研究階段取得的來源證據（v0.50.86）：驗證者要看得到，才不會把有來源的數字誤判無依據 */
sources?: string;
outputLabel?: string;
cap?: number;
}): string {
const cap = input.cap?? VERIFIER_INPUT_CAP;
const req = truncateSmart((input.requirement || '').trim(), Math.floor(cap * 0.3));
const steps = (input.planSteps || []).filter(Boolean).slice(0, 20);
const actions = (input.actions || []).filter(Boolean).slice(-16);
const evidenceParts: string[] = [];
if (steps.length) evidenceParts.push('【計畫步驟】\n' + steps.map((s) => '- ' + s.slice(0, 120)).join('\n'));
if (actions.length) evidenceParts.push('【已完成動作（證據）】\n' + actions.map((a) => a.slice(0, 120)).join('、'));
if (input.sources && input.sources.trim()) evidenceParts.push(input.sources.trim());
const evidence = truncateSmart(evidenceParts.join('\n\n'), Math.floor(cap * (input.sources ? 0.35 : 0.2)));
const fixed = '【原始需求】\n' + req + (evidence? '\n\n' + evidence: '') +
'\n\n【待驗產出（' + (input.outputLabel || '助理的完成總結／答覆') + '）】\n';
const outCap = Math.max(800, cap - fixed.length);
return fixed + truncateSmart((input.output || '').trim(), outCap);
}

export function verifierSystemPrompt(): string {
return (
'你是獨立驗證者，作者是另一個模型。你的工作不是重寫，而是照 checklist 對照「原始需求」' +
'檢查「待驗產出」，找出實質問題。逐項檢查：\n' +
'1. completeness（完整性）：原始需求每一項是否都做到／答到，有沒有漏項或答非所問。\n' +
'2. unsupported_claims（無依據宣稱）：產出裡的事實宣稱，是否能在原始需求、計畫步驟、已完成動作、「研究階段取得的來源」或「工具硬證據」找到依據；' +
'工具硬證據（FinMind 數據卡、圓桌 FM 事實、編譯成功、檔案存檔）本身就是證明，不需要 URL 或官方說明連結：' +
'與證據卡相同的數字視為有依據（例如本益比、股價淨值比在 FinMind 卡上就是有來源），不要要求補連結；' +
'研究報告的關鍵數字／事實要在句中標來源（機構＋年份、[S編號] 或 [FinMind]）且文末有「資料來源」附錄，' +
'附錄列 URL 或列「FinMind＋資料集＋日期」都合格；數字在證據卡上但句中沒標 [FinMind] 最多算 low 提醒，不要判無依據；' +
'來源與證據裡都沒有的機構數字／預測要指出來；宣稱已完成但證據裡沒有、或把推測講成事實，都算問題。\n' +
'3. numbers_dates（數字／日期）：數字、金額、百分比、日期、版本是否前後一致、與需求及證據卡相符，有沒有明顯算錯或過期；與證據卡不同的數字要指出。\n' +
'4. consistency（內部一致性）：產出內部是否自相矛盾（前後說法、步驟順序、結論與內容對不起來）。' +
'注意：不同指標數值不同不是矛盾——股價與 MA20、MA60、本益比本來就是不同指標、不同數值，禁止拿來互比判不一致；' +
'只有同一指標在產出裡出現兩個衝突的值才算一致性問題。\n' +
'5. format（格式）：是否符合需求指定的格式／結構／長度（沒指定就不挑格式）。\n' +
'只回傳一個 JSON，不要有其他文字或 code fence：' +
'{"verdict":"pass"或"issues","issues":[{"category":"completeness|unsupported_claims|numbers_dates|consistency|format",' +
'"severity":"high|medium|low","detail":"問題是什麼、該怎麼修","evidence":"產出裡的對應片段或證據缺口"}]}。\n' +
'severity：high＝漏做需求／事實錯誤／數字日期錯，會誤導使用者；medium＝部分缺漏或依據不足；low＝小瑕疵不影響使用。' +
'沒有實質問題就 verdict="pass"、issues=[]。不要吹毛求疵，不要要求產出以外的東西，最多列 8 項。'
);
}

// ---------------------------------------------------------------------------
// 解析驗證回覆：容忍 code fence／前後雜訊／中文 severity 與 category 別名
// ---------------------------------------------------------------------------
const CATEGORY_ALIASES: Record<string, VerifierCategory> = {
completeness: 'completeness', complete: 'completeness', missing: 'completeness',
'完整性': 'completeness', '完整': 'completeness', '漏項': 'completeness',
unsupported_claims: 'unsupported_claims', unsupported: 'unsupported_claims', claims: 'unsupported_claims',
'無依據宣稱': 'unsupported_claims', '無依據': 'unsupported_claims', '事實': 'unsupported_claims',
numbers_dates: 'numbers_dates', numbers: 'numbers_dates', dates: 'numbers_dates',
'數字日期': 'numbers_dates', '數字／日期': 'numbers_dates', '數字': 'numbers_dates', '日期': 'numbers_dates',
consistency: 'consistency', '一致性': 'consistency', '內部一致性': 'consistency', '矛盾': 'consistency',
format: 'format', '格式': 'format',
};
const SEVERITY_ALIASES: Record<string, VerifierSeverity> = {
high: 'high', critical: 'high', severe: 'high', '高': 'high', '嚴重': 'high',
medium: 'medium', moderate: 'medium', mid: 'medium', '中': 'medium', '中等': 'medium',
low: 'low', minor: 'low', info: 'low', '低': 'low', '輕微': 'low',
};

function normCategory(v: unknown): VerifierCategory {
const k = String(v?? '').trim().toLowerCase();
return CATEGORY_ALIASES[k] || CATEGORY_ALIASES[String(v?? '').trim()] || 'completeness';
}
function normSeverity(v: unknown): VerifierSeverity {
const k = String(v?? '').trim().toLowerCase();
return SEVERITY_ALIASES[k] || SEVERITY_ALIASES[String(v?? '').trim()] || 'medium';
}

/** 解析驗證 JSON；解析不出來／verdict=issues 卻沒有任何具體問題 → null（呼叫端 fail-open） */
export function parseVerifierVerdict(text: string): VerifierVerdict | null {
const capped = String(text || '').slice(0, 20000).replace(/```(?:json)?/gi, '');
const start = capped.indexOf('{');
if (start < 0) return null;
let depth = 0; let end = -1; let inStr = false; let esc = false;
for (let i = start; i < capped.length; i++) {
const ch = capped[i];
if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
if (ch === '"') inStr = true;
else if (ch === '{') depth++;
else if (ch === '}' && --depth === 0) { end = i; break; }
}
if (end < 0) return null;
const m = [capped.slice(start, end + 1)];
let data: { verdict?: unknown; pass?: unknown; complete?: unknown; issues?: unknown; missing?: unknown};
try {
data = JSON.parse(m[0]) as typeof data;
} catch {
return null;
}
const rawIssues: unknown[] = Array.isArray(data.issues)
? data.issues
: Array.isArray(data.missing)
? data.missing
: [];
const seen = new Set<string>();
const issues: VerifierIssue[] = [];
for (const raw of rawIssues) {
let issue: VerifierIssue | null = null;
if (typeof raw === 'string') {
const detail = raw.trim();
if (detail) issue = { category: 'completeness', severity: 'medium', detail: detail.slice(0, 300)};
} else if (raw && typeof raw === 'object') {
const o = raw as { category?: unknown; severity?: unknown; detail?: unknown; issue?: unknown; evidence?: unknown};
const detail = String(o.detail?? o.issue?? '').trim();
if (detail) {
issue = {
category: normCategory(o.category),
severity: normSeverity(o.severity),
detail: detail.slice(0, 300),
evidence: o.evidence? String(o.evidence).trim().slice(0, 200): undefined,
};
}
}
if (!issue) continue;
const key = issue.category + ':' + issue.detail.slice(0, 60);
if (seen.has(key)) continue;
seen.add(key);
issues.push(issue);
if (issues.length >= 8) break;
}
const v = String(data.verdict?? '').trim().toLowerCase();
const declaredPass = v === 'pass' || v === 'passed' || v === 'ok' || data.pass === true || data.complete === true;
const declaredIssues = v === 'issues' || v === 'fail' || v === 'failed' || data.pass === false || data.complete === false;
if (!declaredPass &&!declaredIssues && issues.length === 0) return null;
if (issues.length === 0) {
// 宣告有問題卻列不出具體問題：不可據此退回，視為無法解析（fail-open）
return declaredIssues? null: { verdict: 'pass', issues: []};
}
return { verdict: 'issues', issues};
}

/** 只有 high／medium 值得退回補做；low 只當提醒註記，不擋交付 */
export function blockingIssues(verdict: VerifierVerdict): VerifierIssue[] {
return verdict.issues.filter((i) => i.severity!== 'low');
}

export type VerifierDecision = 'accept' | 'bounce' | 'accept-with-note';
/** 依共用退回計數決定：無阻擋問題→接受；有且未達上限→退回；達上限→接受但註明 */
export function decideVerifier(
bouncesSoFar: number,
verdict: VerifierVerdict,
maxBounces: number = VERIFIER_MAX_BOUNCES,
): VerifierDecision {
if (blockingIssues(verdict).length === 0) return 'accept';
return bouncesSoFar < maxBounces? 'bounce': 'accept-with-note';
}

export function formatIssueLine(issue: VerifierIssue): string {
return (
'［' + VERIFIER_CATEGORY_LABELS[issue.category] + '・' + VERIFIER_SEVERITY_LABELS[issue.severity] + '］' +
issue.detail + (issue.evidence? '（依據：' + issue.evidence + '）': '')
);
}

/** 退回作者修正時給模型的訊息 */
export function verifierBounceLine(issues: VerifierIssue[], bounce: number, isPlan = false): string {
return (
'【跨模型驗證未通過（第 ' + bounce + '/' + VERIFIER_MAX_BOUNCES + ' 次退回）】' +
'另一家供應商的模型照 checklist（完整性／無依據宣稱／數字日期／一致性／格式）對照原始需求檢查了你的' +
(isPlan? '計畫': '產出') + '，發現以下實質問題：\n' +
issues.map((x, i) => `${i + 1}. ${formatIssueLine(x)}`).join('\n') +
(isPlan
? '\n請修正這些問題後重新用 propose_plan 提出完整計畫（保留沒問題的部分），不要只解釋。'
: '\n請直接修正這些問題再呼叫 finish 並逐項交代，不要重做已經完成的部分。修復方式：' +
'無依據的數字／宣稱——能從研究筆記找到來源就補上句中引用與文末「資料來源」附錄（標題、URL、日期）；' +
'出自 FinMind 數據卡／工具硬證據的數字在句中標 [FinMind] 與日期，附錄列 FinMind 資料集＋日期即可，不用找 URL；' +
'找不到來源就刪掉該數字，或改寫成明標「未經證實」的定性描述，絕不編造來源。漏項就補做、數字日期錯就更正。' +
'若分歧靠你自己修不掉（判斷題、數字互相矛盾），可用 ask_web_ai trigger:\"verifier_unresolved\" 問網頁版 ChatGPT/Gemini 裁決後再修正。')
);
}

// ---------------------------------------------------------------------------
// 驗證徽章（附在 CEO 聊天 finish 訊息尾端）
// ---------------------------------------------------------------------------
export type VerificationStatus = 'pass' | 'issues-accepted' | 'unavailable';
export interface VerificationBadge {
status: VerificationStatus;
/** 驗證模型標籤（unavailable 時可能沒有） */
verifierLabel?: string;
/** 驗證者是否與作者不同供應商 */
differentProvider?: boolean;
/** 提醒註記（low 問題、或達退回上限仍存在的問題） */
notes: string[];
}
export function formatVerificationBadge(badge: VerificationBadge): string {
const who = badge.verifierLabel? '驗證：' + badge.verifierLabel: '';
const cross = badge.differentProvider === true
? '，與作者不同供應商'
: badge.differentProvider === false
? '，同供應商（無其他供應商可用）'
: '';
const head =
badge.status === 'pass'
? '🔎 跨模型驗證：通過' + (who? '（' + who + cross + '）': '')
: badge.status === 'issues-accepted'
? '🔎 跨模型驗證：仍有問題（已達退回上限，照常交付請確認）' + (who? '（' + who + cross + '）': '')
: '🔎 跨模型驗證：未完成（驗證模型不可用，已照常交付）';
const notes = badge.notes.filter(Boolean).slice(0, 8);
return '\n\n' + head + (notes.length? '\n' + notes.map((n) => '・' + n).join('\n'): '');
}

// ---------------------------------------------------------------------------
// 驗證模型選擇：ModelRouter 能力排序＋排除作者供應商（排不到才退同供應商）
// ---------------------------------------------------------------------------
/**
* 把 ModelRouter 排名重排成驗證候選順序：
* 1) 不同供應商且 eligible；2) 不同供應商但備援（冷卻／用途不符等）；
* 3) 同供應商不同模型 eligible；4) 其餘。作者本人（同 id）永遠排除。
*/
export function orderVerifierRanked(
ranked: RankedCandidate[],
author: { provider?: string; id?: string},
): RankedCandidate[] {
const authorProvider = (author.provider || '').toLowerCase();
const pool = ranked.filter((r) =>!r.candidate.paidIsolated && (!author.id || r.candidate.id!== author.id));
const tier = (r: RankedCandidate): number => {
const sameProvider =!!authorProvider &&
(r.candidate.provider || '').toLowerCase() === authorProvider;
if (!sameProvider && r.eligible) return 0;
if (!sameProvider && !r.candidate.paidIsolated) return 1;
if (r.eligible) return 2;
return 3;
};
return pool
.map((r, i) => ({ r, i, t: tier(r)}))
.sort((a, b) => a.t - b.t || a.i - b.i)
.map((x) => x.r);
}

/** 用 ModelRouter（能力排序、general 用途）排驗證候選，並排除作者供應商優先 */
export function rankVerifierCandidates(
candidates: RouteCandidate[],
author: { provider?: string; id?: string},
opts: { estimatedPromptTokens?: number; now?: number} = {},
): RankedCandidate[] {
const ranked = rankCandidates(
candidates,
{ kind: 'general', estimatedPromptTokens: opts.estimatedPromptTokens, reservedOutputTokens: 800},
{ ordering: 'capability', now: opts.now},
);
return orderVerifierRanked(ranked, author);
}

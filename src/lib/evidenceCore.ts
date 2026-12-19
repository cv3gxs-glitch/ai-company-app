// 工具硬證據登記（v0.50.104）：FinMind 數據卡、圓桌 FM 事實、編譯成功、
// 檔案存在這類「程式取得、非模型宣稱」的結果，本身就是證明，不需要 URL。
// 驗證者與來源附錄共用這份登記：卡上數字＝有依據，卡上沒有的仍是無依據。
// 純函式，Node 測試可直接 import（tests/evidence.test.mjs）。
import type { VerifierIssue} from './verifierCore.ts';

export type EvidenceKind = 'finmind' | 'roundtable-fact' | 'compile' | 'file' | 'tool';

export interface ToolEvidence {
/** 證據編號，如 E1（FinMind 卡）／FM3（圓桌事實原編號） */
id: string;
kind: EvidenceKind;
/** 來源標籤，如 FinMind／GitHub Actions */
source: string;
/** 資料集或項目，如 股價／估值（PER/PBR/殖利率） */
dataset?: string;
/** 資料日期（抓得到才填，不猜） */
date?: string;
/** 證據原文一行（截斷） */
detail: string;
/** 證據裡的數字（正規化字串），供程式核對產出數字 */
numbers: string[];
}

const DATE_RE = /(20\d{2})[-/](\d{1,2})[-/](\d{1,2})/;
const NUMBER_RE = /-?\d[\d,]*(?:\.\d+)?%?/g;

/** 數字正規化：去千分位、去尾隨零、% 保留，讓 85.20 與 85.2 視為同一個數 */
export function normalizeNumber(raw: string): string {
const pct = raw.endsWith('%');
const n = Number(raw.replace(/[,%]/g, ''));
if (!Number.isFinite(n)) return raw;
return String(n) + (pct? '%': '');
}

export function numbersIn(text: string): string[] {
const out: string[] = [];
// 先剝日期與指標編號（MA20 的 20、FM2 的 2 不是數據）
const cleaned = String(text || '')
.replace(/20\d{2}[-/]\d{1,2}[-/]\d{1,2}/g, ' ')
.replace(/\b(?:MA|FM|YH|S)\d+\b/gi, ' ');
for (const m of cleaned.matchAll(NUMBER_RE)) {
const v = normalizeNumber(m[0]);
// 純年份／小整數（步驟編號、FM 編號）不當數據核對，避免誤放行
if (/^20\d{2}$/.test(v)) continue;
if (!out.includes(v)) out.push(v);
}
return out;
}

function dateOf(text: string): string | undefined {
const m = DATE_RE.exec(text || '');
return m? `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`: undefined;
}

const FINMIND_DATASETS: Array<[RegExp, string]> = [
[/估值|本益比|股價淨值比/, '估值 PER/PBR/殖利率（TaiwanStockPER）'],
[/三大法人/, '三大法人（TaiwanStockInstitutionalInvestorsBuySell）'],
[/^股價|收盤/, '股價（TaiwanStockPrice）'],
[/融資融券|融資餘額/, '融資融券（TaiwanStockMarginPurchaseShortSale）'],
[/月營收/, '月營收（TaiwanStockMonthRevenue）'],
[/EPS|毛利率|營業利益率/, '財報 EPS/毛利率（TaiwanStockFinancialStatements）'],
[/外資持股/, '外資持股（TaiwanStockShareholding）'],
];

function datasetOf(line: string): string | undefined {
for (const [re, label] of FINMIND_DATASETS) if (re.test(line)) return label;
return undefined;
}

/**
* 從工具結果文字抽硬證據。呼叫端只餵「工具結果」區塊（／
* 系統注入的編譯結果），不餵模型自己的產出，避免自我背書。
*/
export function extractToolEvidence(texts: string[], limit = 40): ToolEvidence[] {
const out: ToolEvidence[] = [];
const seen = new Set<string>();
let seq = 0;
const push = (e: Omit<ToolEvidence, 'id' | 'numbers'> & { id?: string}) => {
const detail = e.detail.trim().slice(0, 400);
if (!detail) return;
const key = e.kind + ':' + detail.slice(0, 120);
if (seen.has(key) || out.length >= limit) return;
seen.add(key);
seq += 1;
out.push({...e, id: e.id || 'E' + seq, detail, numbers: numbersIn(detail)});
};
for (const text of texts || []) {
if (!text) continue;
// 股票代號上下文（數據卡標題），讓附錄能寫是哪一檔
const titleM = /\u3010([^\n\u3010\u3011]{1,40}?) ?數據卡\u3011/.exec(text);
const stockTitle = titleM? titleM[1].trim(): '';
for (const rawLine of text.split('\n')) {
const line = rawLine.trim();
if (!line) continue;
// 1) FinMind 數據卡每一行
if (/^\[FinMind\]/.test(line)) {
push({
kind: 'finmind',
source: 'FinMind' + (stockTitle? '（' + stockTitle + '）': ''),
dataset: datasetOf(line),
date: dateOf(line),
detail: line.replace(/^\[FinMind\]\s*/, ''),
});
continue;
}
// 2) 圓桌事實清單 [FM1]…[FM7]／[YH1]（原生程式抓的，src 已標在行尾）
const factM = /^\[(FM|YH)(\d+)\]\s*(.+)$/.exec(line);
if (factM) {
push({
id: factM[1] + factM[2],
kind: 'roundtable-fact',
source: factM[1] === 'FM'? 'FinMind（圓桌事實 ' + factM[1] + factM[2] + '）': 'Yahoo 行情（圓桌事實 ' + factM[1] + factM[2] + '）',
dataset: datasetOf(line),
date: dateOf(line),
detail: factM[3],
});
continue;
}
// 3) 編譯／Actions 成功（系統注入或工具結果）
if (/【編譯成功|編譯成功[：:，]|Actions 第 \d+ 次編譯成功|workflow.*\bsuccess\b/i.test(line)) {
push({ kind: 'compile', source: 'GitHub Actions 編譯結果', date: dateOf(line), detail: line});
continue;
}
// 4) 檔案／產物存在（工具回報的存檔、commit、產物登記）
if (/(已自動存檔|已存到|檔案已(建立|寫入|儲存)|commit 成功|已推上 GitHub|產物已登記|報告已自動存檔)/.test(line)) {
push({ kind: 'file', source: '工具執行結果', date: dateOf(line), detail: line});
}
}
}
return out;
}

/** 證據裡所有數字的集合（正規化） */
export function evidenceNumberSet(evidence: ToolEvidence[]): Set<string> {
const set = new Set<string>();
for (const e of evidence) for (const n of e.numbers) set.add(n);
return set;
}

/** 給驗證模型的硬證據區塊：明說這是證明、不需要 URL、卡外數字仍無依據 */
export function formatEvidenceForVerifier(evidence: ToolEvidence[]): string {
if (!evidence.length) return '';
const lines = evidence.slice(0, 24).map(
(e) => `[${e.id}] ${e.source}${e.dataset? '・' + e.dataset: ''}${e.date? '（' + e.date + '）': ''}：${e.detail}`,
);
return (
'\u3010工具硬證據（程式取得的證明，不需要 URL）\u3011\n' +
'以下是工具實際抓到／執行出的結果（FinMind 數據卡、圓桌 FM 事實、編譯成功、檔案存檔），本身就是證明：\n' +
lines.join('\n') +
'\n產出裡與上面證據相同的數字／事實視為有依據，不要因為沒有 URL、沒有官方說明連結就判無依據；' +
'附錄列「FinMind＋資料集＋日期」即為合格來源。證據裡沒有的數字仍然是無依據，要指出來。'
);
}

/**
* 來源附錄用的證據條目：FinMind 依資料集彙整一條（資料集＋日期），
* 編譯／檔案證據各一條。回傳不含編號的行文字（編號由附錄組裝時加）。
*/
export function evidenceAppendixLines(evidence: ToolEvidence[]): string[] {
const lines: string[] = [];
const finmind = evidence.filter((e) => e.kind === 'finmind' || (e.kind === 'roundtable-fact' && e.source.startsWith('FinMind')));
if (finmind.length) {
const datasets = [...new Set(finmind.map((e) => e.dataset).filter(Boolean))];
const dates = [...new Set(finmind.map((e) => e.date).filter(Boolean))].sort();
const stock = /FinMind（([^）]+)）/.exec(finmind[0].source)?.[1];
lines.push(
'FinMind' + (stock? '（' + stock + '）': '') + ' 股票數據' +
(datasets.length? '：' + datasets.join('、'): '') +
(dates.length? '（資料日期 ' + dates.join('、') + '）': '') +
' — 由 stock_data 工具程式計算取得，文中標 [FinMind] 的數字出自此數據卡。',
);
}
for (const e of evidence) {
if (e.kind === 'compile' || e.kind === 'file') {
lines.push(e.source + '：' + e.detail.slice(0, 160) + (e.date? '（' + e.date + '）': ''));
}
}
return lines;
}

// ---------------------------------------------------------------------------
// 程式過濾驗證誤判（截圖三種誤判的硬規則，不靠驗證模型自覺）
// ---------------------------------------------------------------------------
const INDICATORS: Array<[RegExp, string]> = [
[/收盤|股價|現價|價格/, 'price'],
[/MA\s?5\b|5\s?日均線/, 'ma5'],
[/MA\s?20\b|20\s?日均線|月線/, 'ma20'],
[/MA\s?60\b|60\s?日均線|季線/, 'ma60'],
[/本益比|P\/?E\b/i, 'per'],
[/股價淨值比|P\/?B\b/i, 'pbr'],
[/殖利率/, 'yield'],
[/EPS/i, 'eps'],
[/融資/, 'margin'],
[/融券/, 'short'],
[/外資/, 'foreign'],
[/投信/, 'trust'],
[/營收/, 'revenue'],
[/毛利率/, 'gross'],
];

function indicatorsIn(text: string): string[] {
const found: string[] = [];
for (const [re, key] of INDICATORS) if (re.test(text) &&!found.includes(key)) found.push(key);
return found;
}

/**
* 過濾掉程式能證明是誤判的驗證問題：
* 1) unsupported/numbers：問題裡提到的數字全部都在硬證據上 → 有依據
* （含「FinMind 沒給 URL／官方說明」這種要求；卡上數字不因缺連結變無依據）。
* 只要有一個數字不在證據上就保留，卡外數字仍要被抓。
* 2) consistency：拿不同指標互比（股價 85.20 vs MA20 79.79 vs MA60 97.14）
* 不是矛盾——不同指標本來就不同值。只有同一指標出現兩個衝突值才算。
*/
export function filterFalseVerifierIssues(
issues: VerifierIssue[],
evidence: ToolEvidence[],
): { kept: VerifierIssue[]; dropped: VerifierIssue[]} {
const kept: VerifierIssue[] = [];
const dropped: VerifierIssue[] = [];
const numSet = evidenceNumberSet(evidence);
for (const issue of issues) {
const text = issue.detail + ' ' + (issue.evidence || '');
if ((issue.category === 'unsupported_claims' || issue.category === 'numbers_dates') && numSet.size) {
const nums = numbersIn(text).filter((n) =>!/^\d{1,2}$/.test(n));
const demandsUrlForFinmind = /FinMind/i.test(text) && /(URL|連結|官方|來源)/.test(text);
if ((nums.length > 0 && nums.every((n) => numSet.has(n))) || (demandsUrlForFinmind && nums.every((n) => numSet.has(n)))) {
dropped.push(issue);
continue;
}
}
if (issue.category === 'consistency') {
const inds = indicatorsIn(text);
// 同一指標被提到兩次以上且帶不同數字 → 可能是真衝突，保留
const sameMetricConflict = INDICATORS.some(([re]) => {
const vals = new Set<string>();
const pairRe = new RegExp('(?:' + re.source + ')[^\\d-]{0,6}(-?\\d[\\d,]*(?:\\.\\d+)?)', 'gi');
for (const mm of text.matchAll(pairRe)) vals.add(normalizeNumber(mm[1]));
return vals.size >= 2;
});
if (inds.length >= 2 &&!sameMetricConflict) {
dropped.push(issue);
continue;
}
}
kept.push(issue);
}
return { kept, dropped};
}

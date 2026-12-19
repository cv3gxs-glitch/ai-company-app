// 報告產物核心（v0.50.86）：長報告／研究產出自動存檔前的純函式判定與加工。
// 解決截圖問題：報告只留在聊天、使用者問「放在哪裡」CEO 才給選項；
// 研究數字沒有來源附錄、驗證徽章列了無依據宣稱卻照常交付。
// 純函式、只依賴 artifactCardCore，Node 測試可直接 import。
import { hashText, reportInfoOf, stripInline} from './artifactCardCore.ts';

export interface ResearchSource {
url: string;
/** 來源標題或上下文片段（工具結果裡 URL 前後的一小段） */
title?: string;
/** 日期字串（工具結果或報告裡能抓到的才填，不猜） */
date?: string;
}

export const REPORT_MIN_CHARS = 800;
const RESEARCH_REQ_RE =
/(報告|簡報|研究|分析|評估|比較|調查|市場|產業|趨勢|企劃|規劃書|report|analysis|research|market)/i;
const SOURCE_SECTION_RE = /(^|\n)\s{0,3}#{1,3}\s*(資料來源|參考來源|來源清單|參考資料|sources?|references?)/i;
const URL_RE = /https?:\/\/[^\s<>"'）)\]】」』，。；、]+/g;

/** 這次需求算不算研究型任務（要強制來源附錄＋逐項引用） */
export function isResearchRequirement(requirement: string): boolean {
return RESEARCH_REQ_RE.test(requirement || '');
}

/**
* 這份產出要不要自動存成報告產物：報告型結構且夠長，或研究需求＋長產出。
* 短答覆、一般聊天不存，避免污染紀錄；App 編譯總結不走這條（呼叫端限定 assistant）。
*/
export function shouldSaveReport(requirement: string, output: string): boolean {
const text = (output || '').trim();
if (text.length < REPORT_MIN_CHARS) return false;
const info = reportInfoOf(text);
if (info.isReport) return true;
return isResearchRequirement(requirement) && text.length >= 1200;
}

export function reportTitleOf(requirement: string, output: string): string {
const info = reportInfoOf(output || '');
const fromReq = stripInline((requirement || '').split('\n')[0] || '').slice(0, 60);
return (info.title && info.title.length >= 4? info.title: fromReq || 'CEO 報告').slice(0, 80);
}

function cleanUrl(u: string): string {
return u.replace(/[.,;:!?]+$/, '');
}

/** 從一段文字（工具結果／研究筆記／報告本身）抽出 URL 來源，去重、上限 30 */
export function extractSources(texts: string[], limit = 30): ResearchSource[] {
const seen = new Set<string>();
const out: ResearchSource[] = [];
for (const text of texts || []) {
if (!text) continue;
for (const m of text.matchAll(URL_RE)) {
const url = cleanUrl(m[0]);
if (!url || seen.has(url)) continue;
// 本機／範例網址不是研究來源
if (/^https?:\/\/(localhost|127\.|example\.|.*\.example\b)/i.test(url)) continue;
seen.add(url);
const idx = m.index?? 0;
const before = text.slice(Math.max(0, idx - 90), idx).replace(/\s+/g, ' ').trim();
const after = text.slice(idx + m[0].length, idx + m[0].length + 60).replace(/\s+/g, ' ').trim();
const dateM = /(20\d{2})[-/年](\d{1,2})(?:[-/月](\d{1,2}))?/.exec(before + ' ' + after);
const title = stripInline(before.split(/[。；\n]/).pop() || '').slice(0, 80);
out.push({
url,
title: title &&!/^https?:/i.test(title)? title: undefined,
date: dateM? dateM[0]: undefined,
});
if (out.length >= limit) return out;
}
}
return out;
}

export function hasSourceAppendix(output: string): boolean {
return SOURCE_SECTION_RE.test(output || '');
}

/**
* 保證研究報告有「資料來源」附錄：已有附錄就只補上附錄裡沒有的來源；
* 沒有附錄就整段補上。來源為空時明寫「未取得可引用來源」，不假裝有。
*/
export function ensureSourceAppendix(
output: string,
sources: ResearchSource[],
/** 工具硬證據附錄條目（v0.50.104）：FinMind 資料集＋日期、編譯結果等，不需要 URL */
evidenceLines: string[] = [],
): string {
const text = (output || '').trimEnd();
const missing = (sources || []).filter((s) => s.url &&!text.includes(s.url));
const missingEvidence = (evidenceLines || []).filter(
(l) => l && !text.includes(l.slice(0, 24)),
);
if (hasSourceAppendix(text)) {
if (!missing.length && !missingEvidence.length) return text;
const base = (sources || []).length;
return (
text + '\n' +
[
...missing.map((s, i) => formatSourceLine(s, base + i)),
...missingEvidence.map((l, i) => `${base + missing.length + i + 1}. ${l}`),
].join('\n')
);
}
const all = [
...(sources || []).map((s, i) => formatSourceLine(s, i)),
...(evidenceLines || []).map((l, i) => `${(sources || []).length + i + 1}. ${l}`),
];
const lines = all.length
? all.join('\n')
: '- （本次研究未取得可引用的網路來源；文中數字視為未經證實，請勿直接引用。）';
return text + '\n\n## 資料來源\n' + lines;
}

function formatSourceLine(s: ResearchSource, i: number): string {
const label = s.title? s.title + ' — ': '';
const date = s.date? '（' + s.date + '）': '';
return `${i + 1}. ${label}${s.url}${date}`;
}

/** 給驗證模型的來源證據區塊：讓它知道研究階段真的查過什麼，避免誤判無依據 */
export function formatSourcesForVerifier(sources: ResearchSource[]): string {
if (!sources.length) return '';
return (
'\u3010研究階段取得的來源（證據）\u3011\n' +
sources
.slice(0, 30)
.map((s, i) => `[S${i + 1}] ${s.title? s.title + ' — ': ''}${s.url}${s.date? '（' + s.date + '）': ''}`)
.join('\n')
);
}

export interface UnsupportedMark {
detail: string;
evidence?: string;
}

/**
* 驗證退回達上限仍有無依據宣稱時：就地標記，不靜默交付。
* evidence 片段能在原文找到就前置 ⚠；找不到的彙整成文末警告段。
*/
export function markUnsupportedClaims(output: string, issues: UnsupportedMark[]): string {
let text = output || '';
const unlocated: UnsupportedMark[] = [];
for (const issue of issues || []) {
const frag = (issue.evidence || '').trim().replace(/^[「『"']|[」』"']$/g, '');
if (frag.length >= 6 && text.includes(frag) &&!text.includes('⚠\u3010\u672a\u7d93\u8b49\u5be6\u3011' + frag)) {
text = text.replace(frag, '⚠\u3010\u672a\u7d93\u8b49\u5be6\u3011' + frag);
} else {
unlocated.push(issue);
}
}
if (unlocated.length) {
text =
text.trimEnd() +
'\n\n> ⚠ **以下宣稱未經證實**（跨模型驗證指出缺乏來源依據，修正後仍無法補上來源，請勿直接引用）：\n' +
unlocated.map((i) => '> - ' + i.detail).join('\n');
}
return text;
}

/** 報告檔名：標題清洗＋日期＋雜湊，避免同名覆蓋 */
export function reportFileName(title: string, markdown: string, at = new Date()): string {
const safe = (title || 'CEO報告')
.replace(/[\\/:*?"<>|#\n\r]/g, ' ')
.replace(/\s+/g, ' ')
.trim()
.slice(0, 40) || 'CEO報告';
const p = (n: number) => String(n).padStart(2, '0');
const stamp =
at.getFullYear() + p(at.getMonth() + 1) + p(at.getDate()) + '-' + p(at.getHours()) + p(at.getMinutes());
return `${safe}-${stamp}-${hashText(markdown)}.md`;
}

/** CEO prompt：報告自動存檔＋研究引用規則（永遠不要問使用者要存哪） */
export const REPORT_SAVE_PROMPT =
'\u3010報告自動存檔\u3011長報告／研究／分析產出由 App 自動存成 Markdown 檔案、加入紀錄（RAG）並登記產物索引，' +
'聊天裡會出現報告卡（可開啟／下載／分享）。你不需要、也不可以問使用者要存到哪裡、要不要存，' +
'更不要提供「存紀錄或下載文字檔」之類的選項；finish 時直接說報告已自動存檔即可。' +
'研究型任務：每個關鍵數字／事實宣稱要在句中標來源（機構名＋年份、[S編號] 或 [FinMind]），' +
'文末必須有「## 資料來源」附錄，逐條列出實際查到的來源標題、URL 與日期；' +
'FinMind 數據卡的數字句中標 [FinMind] 與日期，附錄列 FinMind 資料集＋日期就是合格來源，不用另外找 URL；' +
'查不到來源的數字不要寫，或明寫「未經證實」。絕不編造來源、機構數字或日期。';

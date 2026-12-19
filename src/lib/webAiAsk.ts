// ask_web_ai runtime（v0.50.87）：統計持久化、登入檢查/交接、送出等回答。
// 決策（速度 vs 品質）在 webAiCore.decideWebAi；這裡只執行與記錄。
import { isNative} from './native';
import { parseWebAiHandoff} from './webAiBgCore';
import { decideLoginAction} from './webAiLoginCore';
import { askBrowserAndWait, ensureBrowserInit} from './browserStore';
import { WebAI, SITES} from './webai';
import { recordDiag} from './diagnostics';
import {
decideWebAi,
emptyWebAiStats,
recordWebAiResult,
sanitizeWebAiPrompt,
type Difficulty,
type RoutingPref,
type WebAiDecision,
type WebAiSite,
type WebAiStats,
type WebAiTrigger,
} from './webAiCore';

const STATS_KEY = 'ai_company_webai_stats_v1';

export function loadWebAiStats(): WebAiStats {
try {
const raw = localStorage.getItem(STATS_KEY);
if (!raw) return emptyWebAiStats();
const parsed = JSON.parse(raw) as Partial<WebAiStats>;
const empty = emptyWebAiStats();
return {
chatgpt: {...empty.chatgpt,...(parsed.chatgpt?? {})},
gemini: {...empty.gemini,...(parsed.gemini?? {})},
};
} catch {
return emptyWebAiStats();
}
}

function saveWebAiStats(stats: WebAiStats): void {
try {
localStorage.setItem(STATS_KEY, JSON.stringify(stats));
} catch {
/* 存不下不影響主流程 */
}
}

/** 每任務調用計數（防迴圈，上限在 core） */
const taskUsage = new Map<string, number>();
const siteChains = new Map<string, Promise<unknown>>();
function withSiteMutex<T>(site: string, fn: () => Promise<T>): Promise<T> {
const prev = siteChains.get(site) ?? Promise.resolve();
const run = prev.then(fn, fn);
siteChains.set(site, run.catch(() => undefined));
return run;
}
export function webAiUsedThisTask(taskId?: string): number {
return taskId? taskUsage.get(taskId)?? 0: 0;
}

export interface AskWebAiResult {
text: string;
decision: WebAiDecision;
handoff?: { question: string; reason: string; url: string};
}

export async function askWebAi(opts: {
site: WebAiSite | 'auto';
prompt: string;
reason: string;
trigger: WebAiTrigger;
difficulty: Difficulty;
apiHealth: number;
verifierDisagreement?: boolean;
preference: RoutingPref;
enabled: boolean;
taskId?: string;
signal?: AbortSignal;
stage: (text: string) => void;
/** 大腦備援模式（v0.50.95）：回傳未包裝的原文，讓 CEO 主迴圈照常解析工具格式 */
raw?: boolean;
}): Promise<AskWebAiResult> {
const stats = loadWebAiStats();
const decision = decideWebAi({
trigger: opts.trigger,
difficulty: opts.difficulty,
promptChars: opts.prompt.length,
apiHealth: opts.apiHealth,
verifierDisagreement: opts.verifierDisagreement,
preference: opts.preference,
stats,
site: opts.site,
now: Date.now(),
usedThisTask: webAiUsedThisTask(opts.taskId),
enabled: opts.enabled,
});
const why = decision.reasons.join('；');
if (!decision.invoke ||!decision.site) {
return {
decision,
text:
'系統評估後決定不調用網頁版 AI（' + why + '）。' +
'請用 API 模型完成；若使用者明確要求、API 全掛或驗證未解，再以對應 trigger 呼叫。',
};
}
const site = decision.site;
const siteName = SITES.find((s) => s.id === site)?.name?? site;
// 原子佔額：同步檢查+遞增（中間不 await），平行呼叫不會同時通過上限
if (opts.taskId) {
const used = webAiUsedThisTask(opts.taskId);
if (used >= 2) return { decision, text: '本任務已調用網頁版 AI ' + used + ' 次，達上限。' };
taskUsage.set(opts.taskId, used + 1);
}
const releaseReservation = () => {
if (opts.taskId) taskUsage.set(opts.taskId, Math.max(0, webAiUsedThisTask(opts.taskId) - 1));
};

const clean = sanitizeWebAiPrompt(opts.prompt);
if (clean.blocked) {
releaseReservation();
return {
decision,
text: 'prompt 含大量疑似金鑰/token/密碼，已擋下不送網頁版 AI。請改寫成不含任何憑證的問題再呼叫。',
};
}
if (!isNative()) {
releaseReservation();
return { decision, text: '網頁版 AI 只能在手機 App 裡用（需要登入狀態的 WebView）。'};
}

// 登入檢查（v0.50.105）：頁面未載入不算未登入。等載入重試、
// 近期登入過直接送，只有明確登入牆才交接。
ensureBrowserInit();
const LOGIN_KEY='ai_company_webai_login_v1';
const loadLogin=():Record<string,number>=>{try{return JSON.parse(localStorage.getItem(LOGIN_KEY)||'{}')}catch{return{}}};
const markLogin=()=>{try{const m=loadLogin();m[site]=Date.now();localStorage.setItem(LOGIN_KEY,JSON.stringify(m))}catch{}};
try {
await WebAI.prepare({site}).catch(()=>undefined);
for(let attempt=0;attempt<5;attempt++){
const st=await WebAI.state();
const info=st.sites[site];
const action=decideLoginAction(info,loadLogin()[site]||0,Date.now(),attempt);
if(action==='proceed'){if(info?.loggedIn)markLogin();break;}
if(action==='wait-retry'){await new Promise((res)=>setTimeout(res,2000));continue;}
releaseReservation();
await WebAI.show({ site}).catch(() => undefined);
return {
decision,
text: siteName + ' 網頁版尚未登入，已打開登入頁交給使用者。',
handoff: {
question:
'需要你先登入 ' + siteName + ' 網頁版（' + (opts.reason || 'CEO 評估後需要問網頁版') +
'）。登入完成後回覆「好了」，我會繼續。',
reason: 'webai-login',
url: 'https://' + (SITES.find((s) => s.id === site)?.home?? ''),
},
};
}
} catch {
/* state 讀不到就直接送，失敗會走冷卻與錯誤回報 */
}

opts.stage(
'評估後決定問網頁版 ' + siteName + '（' + (opts.reason || why) +
'，預估約 ' + Math.round(decision.expectedLatencyMs / 1000) + ' 秒）…',
);
let r: Awaited<ReturnType<typeof askBrowserAndWait>>;
try {
r = await withSiteMutex(site, () => askBrowserAndWait(clean.text, site, { timeoutMs: 240000, signal: opts.signal}));
} catch (e) {
if (opts.signal?.aborted) {
releaseReservation();
throw e; // 使用者取消不是站台失敗，不記冷卻
}
throw e;
}
if (opts.signal?.aborted) { releaseReservation(); throw new Error('已取消'); }
const ok = r.ok && r.text.trim().length > 0;
if(ok)markLogin();
const handoffEarly = ok ? null : parseWebAiHandoff(r.error);
if (!handoffEarly) {
saveWebAiStats(recordWebAiResult(loadWebAiStats(), site, ok, r.latencyMs, Date.now()));
}
recordDiag({
category: 'tool',
source: 'ceo.ask_web_ai',
message: siteName + (ok? ' 回答完成': ' 失敗') + '（' + Math.round(r.latencyMs / 1000) + ' 秒）',
meta: { site, trigger: opts.trigger, score: decision.score, threshold: decision.threshold, masked: clean.masked},
});
if (!ok) {
// 登入／驗證牆（v0.50.96）：原生已把 App 拉回前景並打開該站，
// 走既有 handoff 流程等使用者處理完回覆，不記冷卻（不是站台失敗）
const handoff = handoffEarly;
if (handoff) {
releaseReservation();
return {
decision,
text: handoff.message || (siteName + ' 需要你先處理登入／驗證。'),
handoff: {
question:
siteName + ' 網頁版' + (handoff.reason === 'captcha' ? '需要完成驗證' : '需要重新登入') +
'，已打開頁面給你處理。完成後回覆「好了」，我會繼續。',
reason: 'webai-' + handoff.reason,
url: 'https://' + (SITES.find((s) => s.id === site)?.home?? ''),
},
};
}
return {
decision,
text:
'網頁版 ' + siteName + ' 沒有成功回答（' + (r.error || '空回答') +
'），該站進入 10 分鐘冷卻。請改用 API 模型或另一站（site 指定）完成，不要重複呼叫同一站。',
};
}
if (opts.raw) return { decision, text: r.text.trim() };
return {
decision,
text:
'（調用原因：' + (opts.reason || why) +
'；實際等待 ' + Math.round(r.latencyMs / 1000) + ' 秒' +
(clean.masked? '；已遮蔽 ' + clean.masked + ' 處疑似憑證': '') + '）\n' +
r.text.trim() +
'\n（以上是網頁版 AI 的意見，綜合判斷後再回覆使用者；數字宣稱仍需來源，不要照單全收。）',
};
}

/** 設定頁登入捷徑：打開該站 WebView 讓使用者登入 */
export async function showWebAiSite(site: WebAiSite): Promise<void> {
if (!isNative()) return;
ensureBrowserInit();
await WebAI.prepare({ site}).catch(() => undefined);
await WebAI.show({ site}).catch(() => undefined);
}

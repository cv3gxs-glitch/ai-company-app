// CEO 瀏覽器代理（v0.50.65）：browse_web 工具的執行層。
// 背景 WebView（原生 CeoBrowserPlugin，與「網頁 AI」共用同一份 cookie jar，
// 所以登入狀態跨分頁保留）＋ JS 注入 DOM 萃取／點擊／填表。
// 遇到 captcha／登入牆／密碼或付款表單送出時不硬闖：把同一個 WebView
// 顯示出來交給使用者操作（同 session，驗證才有效），CEO 任務暫停等回覆。
// 純邏輯（腳本產生、偵測啟發式）在 ceoBrowserCore.ts。

import { registerPlugin, type PluginListenerHandle} from '@capacitor/core';
import { sleep } from './util';
import { isNative} from './native';
import { recordDiag, recordError} from './diagnostics';
import { makeAbortError} from './appError';
import {
BROWSE_ACTIONS,
READY_STATE_SCRIPT,
buildClickScript,
buildCreateKeyClickScript,
buildExtractScript,
buildFillCodeScript,
buildSignupFillScript,
buildSignupSubmitScript,
buildOnboardingFillScript,
buildOnboardingNextScript,
buildFillScript,
buildScrollScript,
buildSubmitScript,
clampTimeoutMs,
detectCaptcha,
detectLoginWall,
detectPaymentWall,
isBillingClickText,
findElementByText,
formatSnapshot,
parseScriptResult,
snapshotFromRaw,
validateBrowseUrl,
type BrowseAction,
type PageSnapshot,
} from './ceoBrowserCore';
import { detectCsrfError, detectOnboardingPage, deriveUsername } from './providerScoutCore';

interface CeoBrowserPlugin {
open(options: { url: string; timeoutMs?: number}): Promise<{
url: string;
title: string;
timedOut?: boolean;
error?: string;
}>;
eval(options: { script: string}): Promise<{ result: string | null}>;
show(options: { reason?: string}): Promise<{ url: string}>;
hide(): Promise<{ url: string}>;
back(): Promise<{ ok: boolean; url: string}>;
state(): Promise<{ url: string; title: string; canGoBack: boolean; visible: boolean}>;
screenshot(): Promise<{ dataUrl: string; width: number; height: number}>;
stop(): Promise<void>;
addListener(
eventName: 'handoffDone',
listener: (data: { url: string}) => void,
): Promise<PluginListenerHandle>;
}

const CeoBrowser = registerPlugin<CeoBrowserPlugin>('CeoBrowser');

export interface BrowseDeps {
signal?: AbortSignal;
stage: (text: string) => void;
/** TaskMachine 任務 id（診斷登記用） */
taskId?: string;
/** 設定開關（ceoBrowserEnabled） */
enabled: boolean;
/** 產物登記：回傳產物 id 與附註文字（由 ceoTools 提供 addArtifact/artNote） */
addArtifact?: (kind: 'image' | 'text', value: string, label: string) => string;
}

export interface BrowseResult {
text: string;
images?: string[];
/** 需要使用者親自處理（captcha／登入／密碼或付款送出）：CEO 任務暫停等回覆 */
handoff?: { question: string; reason: string; url: string};
/** 付費/預付牆：已停止，不交接使用者 */
paymentWall?: { kind: string; reason: string };
}

let lastSnapshot: PageSnapshot | null = null;
let handoffListenerReady = false;
// 同一個 WebView 只有一個 session：browse 呼叫序列化，避免兩邊同時操作打架
// （注意：這不是地端引擎 mutex，編譯任務永遠不進任何本地鎖）
let browseChain: Promise<unknown> = Promise.resolve();

function ensureHandoffListener(): void {
if (handoffListenerReady ||!isNative()) return;
handoffListenerReady = true;
void CeoBrowser.addListener('handoffDone', (d) => {
recordDiag({
category: 'tool',
source: 'ceoBrowser.handoffDone',
message: '使用者在 CEO 瀏覽器按了完成，交回控制權',
meta: { host: hostOf(d.url || '')},
});
try {
window.dispatchEvent(new CustomEvent('ai-company:browser-handoff-done', { detail: d.url || ''}));
} catch {
/* ignore */
}
}).catch(() => {
handoffListenerReady = false;
});
}

function hostOf(url: string): string {
try {
return new URL(url).hostname;
} catch {
return '';
}
}

/** 原生呼叫加逾時與 abort：abort 時叫原生端 stopLoading，不要讓頁面繼續跑 */
async function nativeCall<T>(p: Promise<T>, timeoutMs: number, signal?: AbortSignal): Promise<T> {
let timer: ReturnType<typeof setTimeout> | undefined;
const timeout = new Promise<never>((_, reject) => {
timer = setTimeout(() => reject(new Error('瀏覽器操作逾時（' + Math.round(timeoutMs / 1000) + ' 秒）')), timeoutMs);
});
const aborted = new Promise<never>((_, reject) => {
if (!signal) return;
if (signal.aborted) reject(makeAbortError());
else
signal.addEventListener(
'abort',
() => {
void CeoBrowser.stop().catch(() => undefined);
reject(makeAbortError());
},
{ once: true},
);
});
try {
return await Promise.race([p, timeout, aborted]);
} finally {
if (timer) clearTimeout(timer);
}
}

async function evalScript(script: string, timeoutMs: number, signal?: AbortSignal) {
const r = await nativeCall(CeoBrowser.eval({ script}), timeoutMs, signal);
return parseScriptResult(r?.result?? null);
}

/** 等頁面大致載入完（readyState complete 或 interactive 後再等一下讓 JS 渲染） */
async function settle(timeoutMs: number, signal?: AbortSignal): Promise<void> {
const deadline = Date.now() + Math.min(timeoutMs, 15000);
let interactiveSince = 0;
while (Date.now() < deadline) {
if (signal?.aborted) throw makeAbortError();
try {
const r = await evalScript(READY_STATE_SCRIPT, 5000, signal);
const rs = String(r?.readyState || '');
if (rs === 'complete') {
await sleep(500, signal);
return;
}
if (rs === 'interactive') {
if (!interactiveSince) interactiveSince = Date.now();
else if (Date.now() - interactiveSince > 2500) return;
}
} catch (e) {
if (signal?.aborted) throw e;
// 頁面切換中 eval 可能失敗，稍等再試
}
await sleep(400, signal);
}
}

async function readSnapshot(deps: BrowseDeps, timeoutMs: number): Promise<PageSnapshot> {
const r = await nativeCall(
CeoBrowser.eval({ script: buildExtractScript()}),
timeoutMs,
deps.signal,
);
const snap = snapshotFromRaw(r?.result?? null);
if (!snap) throw new Error('讀不到頁面內容（WebView 沒有回應，可能還在載入，請稍等再 read）');
if (snap.error) throw new Error('頁面萃取失敗：' + snap.error);
lastSnapshot = snap;
return snap;
}

function handoffQuestion(reason: string, snap: PageSnapshot | null): string {
const where = snap? '「' + (snap.title || snap.url) + '」': '目前頁面';
return (
'我在瀏覽器操作時遇到需要你親自處理的情況：' + reason + '（' + where + '）。\n' +
'我已經把瀏覽器畫面打開了，請你直接在畫面上完成（登入／驗證／確認送出），' +
'完成後按上方「完成，交回 CEO」，再回來回覆我「好了」，我會接著繼續。\n' +
'（登入狀態會保留在 App 裡，之後同一個網站不用再登入。）'
);
}

async function makeHandoff(
reason: string,
snap: PageSnapshot | null,
deps: BrowseDeps,
prefixText: string,
): Promise<BrowseResult> {
const url = snap?.url || lastSnapshot?.url || '';
try {
await nativeCall(CeoBrowser.show({ reason}), 8000, deps.signal);
} catch (e) {
recordError('ceoBrowser.show', e, 'native');
}
recordDiag({
category: 'tool',
source: 'ceoBrowser.handoff',
message: '瀏覽器交給使用者：' + reason,
meta: { host: hostOf(url), taskId: deps.taskId || ''},
});
return {
text:
prefixText +
'\n\n' + reason + '。已把瀏覽器畫面打開交給使用者親自處理，任務暫停；' +
'使用者回覆後，先用 browse_web 的 read 確認頁面狀態再繼續，不要重做已完成的步驟。',
handoff: { question: handoffQuestion(reason, snap), reason, url},
};
}

/** 快照後的牆面檢查：captcha／登入牆回傳交接結果，沒事回 null */
async function wallCheck(
snap: PageSnapshot,
deps: BrowseDeps,
formatted: string,
): Promise<BrowseResult | null> {
const pw = detectPaymentWall(snap);
if (pw.wall) {
recordDiag({category:'tool',source:'ceoBrowser.paymentWall',message:pw.message,meta:{host:hostOf(snap.url),kind:pw.kind,taskId:deps.taskId||''}});
return { text: formatted + '\n\n⛔ ' + pw.message, paymentWall:{kind:pw.kind,reason:pw.reason} };
}
const cap = detectCaptcha(snap);
if (cap.detected) {
return makeHandoff('頁面出現驗證（captcha' + (cap.kind? '：' + cap.kind: '') + '），CEO 不能代解驗證', snap, deps, formatted);
}
const wall = detectLoginWall(snap);
if (wall.wall) {
return makeHandoff('頁面被登入牆擋住（' + wall.reason + '），需要你登入', snap, deps, formatted);
}
return null;
}

function snapshotResult(
snap: PageSnapshot,
deps: BrowseDeps,
lead: string,
): { formatted: string; artifactNote: string} {
const formatted = lead + '\n' + formatSnapshot(snap);
let artifactNote = '';
if (deps.addArtifact) {
try {
artifactNote = deps.addArtifact('text', formatted, '瀏覽器頁面：' + (snap.title || snap.url).slice(0, 50));
} catch {
artifactNote = '';
}
}
return { formatted, artifactNote};
}

async function runBrowseWebInner(
args: Record<string, unknown>,
deps: BrowseDeps,
): Promise<BrowseResult> {
const action = String(args.action || 'read').toLowerCase() as BrowseAction;
if (!BROWSE_ACTIONS.includes(action)) {
return {
text:
'browse_web 不認得 action「' + String(args.action) + '」。可用：' + BROWSE_ACTIONS.join('、') +
'。例：{"action":"open","url":"https://example.com"}',
};
}
if (!deps.enabled) {
return {
text: 'CEO 瀏覽器已在設定裡關閉（設定 → CEO → CEO 瀏覽器）。改用 web_search／web_fetch 查資料，或請使用者開啟。',
};
}
if (!isNative()) {
return { text: 'CEO 瀏覽器只有手機 App 裡能用（需要原生 WebView）。改用 web_fetch 讀公開網頁。'};
}
ensureHandoffListener();
const timeoutMs = clampTimeoutMs(args.timeout_ms?? args.timeoutMs, action === 'open'? 30000: 20000);
const startedAt = Date.now();
const done = (outcome: string, url: string) => {
recordDiag({
category: 'tool',
source: 'ceoBrowser.' + action,
message: 'browse_web ' + action + ' ' + outcome,
meta: { host: hostOf(url), ms: Date.now() - startedAt, taskId: deps.taskId || ''},
});
};

try {
if (action === 'open') {
const v = validateBrowseUrl(String(args.url || ''));
if (!v.ok) return { text: 'browse_web open 拒絕：' + v.error};
deps.stage('開啟網頁：' + hostOf(v.url) + '…');
const r = await nativeCall(CeoBrowser.open({ url: v.url, timeoutMs}), timeoutMs + 5000, deps.signal);
await settle(timeoutMs, deps.signal);
const snap = await readSnapshot(deps, timeoutMs);
const lead =
'已開啟 ' + v.url + (r.timedOut? '（載入逾時，先讀目前畫面）': '') +
(r.error? '（載入有錯誤：' + r.error + '）': '');
const { formatted, artifactNote} = snapshotResult(snap, deps, lead);
done('ok', snap.url);
return (await wallCheck(snap, deps, formatted)) || { text: formatted + artifactNote};
}

if (action === 'read') {
deps.stage('讀取目前頁面…');
const snap = await readSnapshot(deps, timeoutMs);
if (!snap.url || snap.url === 'about:blank') {
return { text: '瀏覽器還沒有開啟任何頁面，請先用 {"action":"open","url":"https://…"}。'};
}
const { formatted, artifactNote} = snapshotResult(snap, deps, '目前頁面內容如下：');
done('ok', snap.url);
return (await wallCheck(snap, deps, formatted)) || { text: formatted + artifactNote};
}

if (action === 'click' || action === 'fill' || action === 'submit') {
const elementId = String(args.elementId?? args.element_id?? args.id?? '').trim();
const text = String(args.text?? args.label?? '').trim();
if (action!== 'submit' &&!elementId &&!text) {
return { text: 'browse_web ' + action + ' 需要 elementId（read 結果裡的 [eN]）或 text（元素文字）。'};
}
// 先用上次快照預檢：敏感欄位／敏感表單送出直接交接，不進頁面亂點
const known = elementId
? lastSnapshot?.elements.find((e) => e.id === elementId)
: lastSnapshot
? findElementByText(lastSnapshot.elements, text)
: null;
if (known && isBillingClickText(known.text, known.href)) {
return { text:'browse_web click 已擋下：這是帳單/預付/付款按鈕，依全免費規則絕不點擊，也不用使用者處理。', paymentWall:{kind:'billing-click',reason:'帳單/預付按鈕'} };
}
if (known?.sensitive) {
return makeHandoff(
'目標是密碼／付款欄位，CEO 不能填寫或操作',
lastSnapshot,
deps,
'browse_web ' + action + ' 被安全規則擋下：[' + known.id + '] 是敏感欄位。',
);
}
let script: string;
if (action === 'click') {
deps.stage('點擊：' + (text || elementId) + '…');
script = buildClickScript({ elementId, text});
} else if (action === 'fill') {
const value = String(args.value?? '');
if (args.value === undefined) return { text: 'browse_web fill 需要 value（要填入的文字）。'};
deps.stage('填入欄位：' + (text || elementId) + '…');
script = buildFillScript({ elementId, text, value});
} else {
deps.stage('送出表單…');
script = buildSubmitScript({ elementId, text});
}
const r = await evalScript(script, timeoutMs, deps.signal);
if (!r) return { text: 'browse_web ' + action + ' 沒有收到頁面回應，請先 read 確認頁面狀態。'};
if (r.blocked === 'payment-wall') {
return { text:'browse_web ' + action + ' 已擋下：' + String(r.error || '帳單/預付/付款按鈕絕不點擊') + '。依全免費規則停止，不用使用者處理。', paymentWall:{kind:'billing-click',reason:String(r.error||'')} };
}
if (r.blocked) {
const reason =
r.blocked === 'payment-form' || r.blocked === 'payment-click'
? '付款/結帳必須由你親自確認'
: r.blocked === 'password-form'
? '表單含密碼欄位，登入送出必須由你親自完成'
: r.blocked === 'file-chooser'
? '檔案上傳需要你親自選檔'
: '目標是密碼／付款欄位，CEO 不能操作';
const snap = lastSnapshot;
return makeHandoff(reason, snap, deps, 'browse_web ' + action + ' 被安全規則擋下：' + String(r.error || reason));
}
if (!r.ok) return { text: 'browse_web ' + action + ' 失敗：' + String(r.error || '未知原因')};
const lead =
action === 'click'
? '已點擊「' + String(r.clicked || text || elementId) + '」。'
: action === 'fill'
? '已填入欄位（值已遮蔽）'
: '已送出表單（' + String(r.via || '') + '）。';
if (action === 'fill') {
// 填表不換頁，不用整頁重讀；但更新快照讓元素編號保持有效
const snap = await readSnapshot(deps, timeoutMs).catch(() => lastSnapshot);
done('ok', snap?.url || '');
if (snap) { const w = await wallCheck(snap, deps, lead + '\n' + formatSnapshot(snap, 3000)); if (w) return w; }
return { text: lead + (snap? '\n' + formatSnapshot(snap, 3000): '')};
}
await settle(timeoutMs, deps.signal);
const snap = await readSnapshot(deps, timeoutMs);
const { formatted, artifactNote} = snapshotResult(snap, deps, lead);
done('ok', snap.url);
return (await wallCheck(snap, deps, formatted)) || { text: formatted + artifactNote};
}

if (action === 'scroll') {
const elementId = String(args.elementId?? args.element_id?? args.id?? '').trim();
const text = String(args.text?? '').trim();
deps.stage('捲動頁面…');
const r = await evalScript(
buildScrollScript({
direction: String(args.direction || 'down'),
amount: Number(args.amount),
elementId,
text,
}),
timeoutMs,
deps.signal,
);
if (!r?.ok) return { text: 'browse_web scroll 失敗：' + String(r?.error || '沒有回應')};
await sleep(600, deps.signal);
const snap = await readSnapshot(deps, timeoutMs);
const { formatted, artifactNote} = snapshotResult(snap, deps, '已捲動，現在看到的內容：');
done('ok', snap.url);
return (await wallCheck(snap, deps, formatted)) || { text: formatted + artifactNote};
}

if (action === 'back') {
deps.stage('回到上一頁…');
const r = await nativeCall(CeoBrowser.back(), timeoutMs, deps.signal);
if (!r.ok) return { text: '瀏覽器沒有上一頁可以回。'};
await settle(timeoutMs, deps.signal);
const snap = await readSnapshot(deps, timeoutMs);
const { formatted, artifactNote} = snapshotResult(snap, deps, '已回到上一頁。');
done('ok', snap.url);
return (await wallCheck(snap, deps, formatted)) || { text: formatted + artifactNote};
}

if (action === 'wait') {
const seconds = Math.min(30, Math.max(0.5, Number(args.seconds) || 3));
deps.stage('等頁面載入（' + seconds + ' 秒）…');
await sleep(seconds * 1000, deps.signal);
await settle(timeoutMs, deps.signal);
const snap = await readSnapshot(deps, timeoutMs);
const { formatted, artifactNote} = snapshotResult(snap, deps, '等了 ' + seconds + ' 秒，目前頁面：');
done('ok', snap.url);
return (await wallCheck(snap, deps, formatted)) || { text: formatted + artifactNote};
}

if (action === 'screenshot') {
deps.stage('擷取瀏覽器畫面…');
const preSnap = await readSnapshot(deps, timeoutMs).catch(() => lastSnapshot);
if (preSnap && (preSnap.hasPassword || preSnap.hasPayment || preSnap.captcha.detected ||
    preSnap.elements.some((e) => e.sensitive))) {
return makeHandoff('目前頁面含密碼/付款/驗證內容，截圖會把敏感畫面送給模型，已擋下', preSnap, deps,
'browse_web screenshot 被安全規則擋下：敏感頁面不截圖。改用 read（文字已遮蔽）或 show 交給使用者。');
}
const r = await nativeCall(CeoBrowser.screenshot(), timeoutMs, deps.signal);
if (!r.dataUrl || r.dataUrl.length < 2000) {
return {
text: '截圖失敗或畫面是空白的（背景 WebView 可能還沒渲染）。先 read 看文字內容，或用 show 把畫面打開給使用者看。',
};
}
let artifactNote = '';
if (deps.addArtifact) {
try {
artifactNote = deps.addArtifact('image', r.dataUrl, '瀏覽器截圖：' + (lastSnapshot?.title || hostOf(lastSnapshot?.url || '')));
} catch {
artifactNote = '';
}
}
done('ok', lastSnapshot?.url || '');
return {
text: '已擷取目前頁面畫面（' + r.width + '×' + r.height + '）。' + artifactNote,
images: [r.dataUrl],
};
}

if (action === 'show') {
const reason = String(args.reason || 'CEO 請你看一下目前頁面並處理').trim();
const snap = lastSnapshot || (await readSnapshot(deps, timeoutMs).catch(() => null));
return makeHandoff(reason, snap, deps, 'browse_web show：把瀏覽器畫面打開給使用者。');
}

// hide
await nativeCall(CeoBrowser.hide(), 8000, deps.signal).catch(() => undefined);
done('ok', lastSnapshot?.url || '');
return { text: '已把瀏覽器畫面收起來（頁面與登入狀態保留，下次 open/read 接著用）。'};
} catch (e) {
if (deps.signal?.aborted) throw makeAbortError();
recordError('ceoBrowser.' + action, e, 'native');
done('error', lastSnapshot?.url || '');
return {
text:
'browse_web ' + action + ' 失敗：' + (e instanceof Error? e.message: String(e)) +
'。可以先 read 確認目前頁面，或改用 web_fetch 讀公開內容。',
};
}
}

export function runBrowseWeb(
args: Record<string, unknown>,
deps: BrowseDeps,
): Promise<BrowseResult> {
const run = browseChain.then(() => runBrowseWebInner(args, deps));
// 鏈上吞掉錯誤，避免一次失敗卡住後面所有 browse 呼叫
browseChain = run.catch(() => undefined);
return run;
}

/** 設定頁「打開 CEO 瀏覽器」按鈕：讓使用者先登入常用網站，之後 CEO 直接用登入狀態 */
export async function showCeoBrowser(): Promise<boolean> {
if (!isNative()) return false;
ensureHandoffListener();
try {
const st = await CeoBrowser.state().catch(() => null);
if (!st ||!st.url || st.url === 'about:blank') {
await CeoBrowser.open({ url: 'https://www.google.com', timeoutMs: 20000}).catch(() => undefined);
}
await CeoBrowser.show({ reason: '手動開啟'});
return true;
} catch (e) {
recordError('ceoBrowser.showManual', e, 'native');
return false;
}
}

// ---------------------------------------------------------------------------
// 供應商註冊受信任助手（v0.50.67）：只給 providerScout 用，不經 browse_web
// 工具參數。填使用者自己的信箱＋系統產生密碼；captcha／付款／簡訊驗證
// 一律交接使用者親自處理，絕不繞過。密碼與 key 不進診斷紀錄。
// ---------------------------------------------------------------------------

export interface SignupStepResult {
  status: 'submitted' | 'captcha' | 'needs-user' | 'error' | 'payment-wall';
  text: string;
  url: string;
  handoff?: { question: string; reason: string; url: string };
}

async function signupSnapshot(deps: BrowseDeps): Promise<PageSnapshot> {
  return readSnapshot(deps, 20000);
}

function snapshotText(snap: PageSnapshot): string {
  return formatSnapshot(snap, 12000);
}

/** 開註冊頁、填信箱/密碼、送出；captcha 或付款牆交接使用者 */
export async function runSignupForm(
  opts: { url: string; email: string; password: string; name?: string },
  deps: BrowseDeps,
): Promise<SignupStepResult> {
  if (!deps.enabled) return { status: 'error', text: 'CEO 瀏覽器已在設定裡關閉。', url: opts.url };
  if (!isNative()) return { status: 'error', text: '註冊流程只有手機 App 裡能用（需要原生 WebView）。', url: opts.url };
  const v = validateBrowseUrl(opts.url);
  if (!v.ok) return { status: 'error', text: '註冊網址不合法：' + v.error, url: opts.url };
  ensureHandoffListener();
  const run = async (): Promise<SignupStepResult> => {
    let csrfRetried = false;
    // CSRF/authenticity token 錯誤：重載頁面重填重送一次，絕不無限迴圈
    for (let attempt = 0; attempt < 2; attempt++) {
      deps.stage(attempt === 0 ? '開啟註冊頁：' + hostOf(v.url) + '…' : '頁面憑證過期，重新載入再填一次…');
      await nativeCall(CeoBrowser.open({ url: v.url, timeoutMs: 30000 }), 35000, deps.signal);
      await settle(30000, deps.signal);
      let snap = await signupSnapshot(deps);
      const pw0 = detectPaymentWall(snap);
      if (pw0.wall) return { status:'payment-wall', text:pw0.message, url:snap.url };
      const cap = detectCaptcha(snap);
      if (cap.detected) {
        const h = await makeHandoff('註冊頁出現驗證（captcha），CEO 不能代解', snap, deps, '註冊流程暫停。');
        return { status: 'captcha', text: h.text, url: snap.url, handoff: h.handoff };
      }
      deps.stage('填寫註冊表單…');
      const fill = await evalScript(
        buildSignupFillScript({ email: opts.email, password: opts.password, name: opts.name, expectedOrigin: new URL(v.url).origin }),
        20000,
        deps.signal,
      );
      if (fill?.blocked === 'origin-mismatch') {
        const h = await makeHandoff('註冊頁跳到不同網域，為保護密碼不自動填寫，請你確認這個頁面', snap, deps, '註冊流程暫停。');
        return { status: 'needs-user', text: h.text, url: snap.url, handoff: h.handoff };
      }
      if (fill?.blocked === 'payment-form') {
        return { status: 'payment-wall', text: '這家需要付費/預付（註冊要求付款資料），依全免費規則已停止申請，不會點帳單/預付，也不用你處理。', url: snap.url };
      }
      if (!fill?.ok) {
        // 可能已登入直接進 onboarding，往下走 onboarding 處理
        if (!detectOnboardingPage(snap.url, snapshotText(snap))) {
          const h = await makeHandoff(
            '註冊表單需要你親自處理（' + String(fill?.error || '找不到信箱欄位') + '）。' +
            '不想申請這家也可以回設定頁按「放棄此供應商」',
            snap, deps, '註冊流程暫停。',
          );
          return { status: 'needs-user', text: h.text, url: snap.url, handoff: h.handoff };
        }
      } else {
        await sleep(600, deps.signal);
        deps.stage('送出註冊…');
        const submit = await evalScript(buildSignupSubmitScript(), 20000, deps.signal);
        if (!submit?.ok) {
          const h = await makeHandoff('找不到註冊送出按鈕，需要你親自點。不想申請這家也可以回設定頁按「放棄此供應商」', snap, deps, '註冊流程暫停。');
          return { status: 'needs-user', text: h.text, url: snap.url, handoff: h.handoff };
        }
        await settle(30000, deps.signal);
        snap = await signupSnapshot(deps);
      }
      const pw2 = detectPaymentWall(snap);
      if (pw2.wall) return { status:'payment-wall', text:pw2.message, url:snap.url };
      const cap2 = detectCaptcha(snap);
      if (cap2.detected) {
        const h = await makeHandoff('送出後出現驗證（captcha），CEO 不能代解', snap, deps, '註冊流程暫停。');
        return { status: 'captcha', text: h.text, url: snap.url, handoff: h.handoff };
      }
      if (detectCsrfError(snapshotText(snap)) && !csrfRetried) {
        csrfRetried = true;
        continue;
      }
      // onboarding/個人檔案頁：合理填 name/username/bio，選填步驟 Skip，最多 3 步
      let onboardingSteps = 0;
      while (detectOnboardingPage(snap.url, snapshotText(snap)) && onboardingSteps < 3) {
        onboardingSteps++;
        deps.stage('填寫個人檔案（onboarding 第 ' + onboardingSteps + ' 步）…');
        await evalScript(
          buildOnboardingFillScript({
            name: opts.name || deriveUsername(opts.email),
            username: deriveUsername(opts.email),
            bio: 'Building AI apps.',
          }),
          20000,
          deps.signal,
        ).catch(() => null);
        await sleep(500, deps.signal);
        const next = await evalScript(buildOnboardingNextScript(), 20000, deps.signal).catch(() => null);
        if (!next?.ok) break;
        await settle(30000, deps.signal);
        snap = await signupSnapshot(deps);
        if (detectCsrfError(snapshotText(snap)) && !csrfRetried) {
          csrfRetried = true;
          deps.stage('個人檔案頁憑證過期，重新載入再填一次…');
          await nativeCall(CeoBrowser.open({ url: snap.url, timeoutMs: 30000 }), 35000, deps.signal);
          await settle(30000, deps.signal);
          snap = await signupSnapshot(deps);
          await evalScript(
            buildOnboardingFillScript({
              name: opts.name || deriveUsername(opts.email),
              username: deriveUsername(opts.email),
              bio: 'Building AI apps.',
            }),
            20000,
            deps.signal,
          ).catch(() => null);
          await sleep(500, deps.signal);
          await evalScript(buildOnboardingNextScript(), 20000, deps.signal).catch(() => null);
          await settle(30000, deps.signal);
          snap = await signupSnapshot(deps);
        }
        if (detectCaptcha(snap).detected) {
          const h = await makeHandoff('個人檔案頁出現驗證（captcha），CEO 不能代解', snap, deps, '註冊流程暫停。');
          return { status: 'captcha', text: h.text, url: snap.url, handoff: h.handoff };
        }
      }
      if (detectOnboardingPage(snap.url, snapshotText(snap)) || detectCsrfError(snapshotText(snap))) {
        const h = await makeHandoff(
          '註冊卡在個人檔案/憑證頁面，重試過仍無法自動完成。請你親自完成這一頁，' +
          '或回設定頁按「放棄此供應商」略過這家',
          snap, deps, '註冊流程暫停。',
        );
        return { status: 'needs-user', text: h.text, url: snap.url, handoff: h.handoff };
      }
      recordDiag({
        category: 'tool',
        source: 'ceoBrowser.signup',
        message: '供應商註冊表單已送出',
        meta: { host: hostOf(snap.url) },
      });
      return { status: 'submitted', text: snapshotText(snap), url: snap.url };
    }
    return { status: 'error', text: '註冊頁憑證錯誤重試後仍失敗，已停止（不無限重試）。可回設定頁按「放棄此供應商」。', url: v.url };
  };
  const chained = browseChain.then(run);
  browseChain = chained.catch(() => undefined);
  return chained;
}

/** 開任意頁並回傳快照文字（驗證連結、keys 頁用） */
export async function browserOpenAndRead(
  url: string,
  deps: BrowseDeps,
): Promise<{ text: string; url: string; captcha: boolean; paymentWall?: boolean; handoff?: SignupStepResult['handoff'] }> {
  const v = validateBrowseUrl(url);
  if (!v.ok) return { text: '網址不合法：' + v.error, url, captcha: false };
  const run = async () => {
    await nativeCall(CeoBrowser.open({ url: v.url, timeoutMs: 30000 }), 35000, deps.signal);
    await settle(30000, deps.signal);
    const snap = await signupSnapshot(deps);
    const pw = detectPaymentWall(snap);
    if (pw.wall) return { text: snapshotText(snap) + '\n⛔ ' + pw.message, url: snap.url, captcha: false, paymentWall: true };
    const cap = detectCaptcha(snap);
    if (cap.detected) {
      const h = await makeHandoff('頁面出現驗證（captcha），CEO 不能代解', snap, deps, '流程暫停。');
      return { text: h.text, url: snap.url, captcha: true, handoff: h.handoff };
    }
    return { text: snapshotText(snap), url: snap.url, captcha: false };
  };
  const chained = browseChain.then(run);
  browseChain = chained.catch(() => undefined);
  return chained;
}

/** 讀目前頁面快照文字 */
export async function browserReadText(deps: BrowseDeps): Promise<{ text: string; url: string; paymentWall?: boolean }> {
  const run = async () => {
    const snap = await signupSnapshot(deps);
    const pw = detectPaymentWall(snap);
    return pw.wall ? { text: snapshotText(snap) + '\n⛔ ' + pw.message, url: snap.url, paymentWall: true } : { text: snapshotText(snap), url: snap.url };
  };
  const chained = browseChain.then(run);
  browseChain = chained.catch(() => undefined);
  return chained;
}

/** 填驗證碼並送出（信箱驗證碼；簡訊碼不會走到這裡，交接使用者） */
export async function browserFillVerificationCode(
  code: string,
  deps: BrowseDeps,
): Promise<{ ok: boolean; text: string; url: string }> {
  const run = async () => {
    const fill = await evalScript(buildFillCodeScript(code), 20000, deps.signal);
    if (!fill?.ok) {
      const snap = await signupSnapshot(deps).catch(() => null);
      return { ok: false, text: String(fill?.error || '填驗證碼失敗'), url: snap?.url || '' };
    }
    await sleep(500, deps.signal);
    await evalScript(buildSignupSubmitScript(), 20000, deps.signal).catch(() => null);
    await settle(30000, deps.signal);
    const snap = await signupSnapshot(deps);
    return { ok: true, text: snapshotText(snap), url: snap.url };
  };
  const chained = browseChain.then(run);
  browseChain = chained.catch(() => undefined);
  return chained;
}

/** 點「建立 API key」類按鈕，回傳新頁面快照文字供萃取 key（原文不記錄） */
export async function browserClickCreateKey(
  deps: BrowseDeps,
): Promise<{ ok: boolean; text: string; url: string; paymentWall?: boolean }> {
  const run = async () => {
    const click = await evalScript(buildCreateKeyClickScript(), 20000, deps.signal);
    if (!click?.ok) {
      const snap = await signupSnapshot(deps).catch(() => null);
      return {
        ok: false,
        text: snap ? snapshotText(snap) : String(click?.error || '找不到建立 key 按鈕'),
        url: snap?.url || '',
      };
    }
    await settle(30000, deps.signal);
    const snap = await signupSnapshot(deps);
    const pw = detectPaymentWall(snap);
    if (pw.wall) return { ok:false, text:snapshotText(snap) + '\n⛔ ' + pw.message, url:snap.url, paymentWall:true };
    return { ok: true, text: snapshotText(snap), url: snap.url };
  };
  const chained = browseChain.then(run);
  browseChain = chained.catch(() => undefined);
  return chained;
}

/** 把瀏覽器打開交給使用者（簡訊驗證/手動完成註冊用） */
export async function browserHandoffToUser(
  reason: string,
  deps: BrowseDeps,
): Promise<{ text: string; url: string; handoff?: SignupStepResult['handoff'] }> {
  const run = async () => {
    const snap = lastSnapshot || (await signupSnapshot(deps).catch(() => null));
    const h = await makeHandoff(reason, snap, deps, '流程暫停，等你處理。');
    return { text: h.text, url: snap?.url || '', handoff: h.handoff };
  };
  const chained = browseChain.then(run);
  browseChain = chained.catch(() => undefined);
  return chained;
}

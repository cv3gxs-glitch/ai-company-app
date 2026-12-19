// 免費 AI API 供應商偵察員（v0.50.67）：定期上網找新的免費 API 供應商，
// 評估後放進晨報與設定頁，使用者按「申請」才走半自動註冊：
// CEO 開註冊頁填使用者自己的信箱＋系統產生密碼、讀 Gmail 驗證信、
// 建 API key 並自動填入設定、觸發模型同步隔離試用。
// 界線：每家一個帳號（註冊表擋重複）、captcha/簡訊交接使用者不繞過、
// 需要綁信用卡的直接跳過。密碼存 Preferences（與金鑰同方式），不進診斷。
// 純邏輯在 providerScoutCore.ts。

import { Preferences} from '@capacitor/preferences';
import { sleep} from './util';
import { recordDiag, recordError} from './diagnostics';
import { backupCorruptValue } from './storageCore';
import { chat} from './llm';
import { loadKeys, loadSettings, saveKeys, PROVIDER_PRESETS, type KeyEntry} from './store';
import { eligibleKeys} from './routeCandidate';
import { fetchPageText, webSearch} from './web';
import { loadGmailCredentials, readGmailRaw, searchGmailRaw, isValidEmail} from './gmail';
import {
browserClickCreateKey,
browserFillVerificationCode,
browserHandoffToUser,
browserOpenAndRead,
browserReadText,
runSignupForm,
type BrowseDeps,
} from './ceoBrowser';
import { syncModels} from './modelSync';
import { upsertScheduleWithId, type ScheduleRecord} from './scheduleStore';
import { createTaskRecord, transitionTask} from './taskMachine';
import {
extractApiKey,
extractVerification,
formatCandidateLine,
generatePassword,
guessEndpoint,
guessKeyPageUrls,
knownProviderKeys,
maskSecrets,
mergeCandidates,
normalizeCandidate,
parseMarkdownProviders,
parseScoutExtraction,
registerBlockReason,
sanitizeRegistry,
transitionCandidate,
candidateUrlInSource,
existingKeyForCandidate,
canonicalProviderName,
senderMatchesCandidate,
validateLlmCandidate,
type CandidateInput,
type CandidateStatus,
type ProviderCandidate,
} from './providerScoutCore';

export {
formatCandidateLine,
type CandidateStatus,
type ProviderCandidate,
} from './providerScoutCore';

// ---------------------------------------------------------------------------
// 設定與註冊表持久化
// ---------------------------------------------------------------------------

export interface ScoutConfig {
enabled: boolean;
/** 0=週日…6=週六 */
weekday: number;
hour: number;
minute: number;
/** 註冊用信箱（空＝用 Gmail 設定信箱） */
email: string;
lastScoutAt: number;
}

export const DEFAULT_SCOUT: ScoutConfig = {
enabled: true,
weekday: 1,
hour: 9,
minute: 0,
email: '',
lastScoutAt: 0,
};

const CONFIG_KEY = 'ai-company-provider-scout-v1';
const REGISTRY_KEY = 'ai-company-provider-registry-v1';
export const SCOUT_SCHEDULE_ID = 'provider-scout-weekly';

export function loadScoutConfig(): ScoutConfig {
let raw: string | null = null;
try {
raw = localStorage.getItem(CONFIG_KEY);
if (raw) {
const p = JSON.parse(raw) as Partial<ScoutConfig>;
return {
enabled: p.enabled!== false,
weekday: Number.isFinite(p.weekday)? Math.min(6, Math.max(0, Math.floor(p.weekday as number))): 1,
hour: Number.isFinite(p.hour)? Math.min(23, Math.max(0, Math.floor(p.hour as number))): 9,
minute: Number.isFinite(p.minute)? Math.min(59, Math.max(0, Math.floor(p.minute as number))): 0,
email: typeof p.email === 'string'? p.email: '',
lastScoutAt: typeof p.lastScoutAt === 'number'? p.lastScoutAt: 0,
};
}
} catch {
if (raw) backupCorruptValue(CONFIG_KEY, raw);
}
return {...DEFAULT_SCOUT};
}

function persistConfig(cfg: ScoutConfig): void {
try {
localStorage.setItem(CONFIG_KEY, JSON.stringify(cfg));
} catch {
/* 存不下就算了 */
}
}

export function saveScoutConfig(cfg: ScoutConfig): ScoutConfig {
const clean: ScoutConfig = {
enabled: cfg.enabled === true,
weekday: Math.min(6, Math.max(0, Math.floor(cfg.weekday) || 0)),
hour: Math.min(23, Math.max(0, Math.floor(cfg.hour) || 0)),
minute: Math.min(59, Math.max(0, Math.floor(cfg.minute) || 0)),
email: (cfg.email || '').trim(),
lastScoutAt: cfg.lastScoutAt > 0? cfg.lastScoutAt: loadScoutConfig().lastScoutAt,
};
persistConfig(clean);
syncScoutSchedule(clean);
return clean;
}

/** 依開關建立/移除每週偵察排程（App 啟動與設定變更時呼叫） */
export function syncScoutSchedule(cfg: ScoutConfig = loadScoutConfig()): ScheduleRecord | null {
try {
if (!cfg.enabled) return upsertScheduleWithId(SCOUT_SCHEDULE_ID, null);
return upsertScheduleWithId(SCOUT_SCHEDULE_ID, {
kind: 'task',
title: '免費 API 供應商偵察',
prompt: '每週搜尋新的免費 AI API 供應商，評估後列進晨報與設定頁等使用者決定申請。',
recurrence: { type: 'weekly', weekday: cfg.weekday, hour: cfg.hour, minute: cfg.minute},
builtin: 'provider-scout',
});
} catch (e) {
recordDiag({
category: 'native',
source: 'providerScout.sync',
message: '偵察排程同步失敗：' + (e instanceof Error? e.message: String(e)).slice(0, 160),
});
return null;
}
}

export function loadRegistry(): ProviderCandidate[] {
let raw: string | null = null;
try {
raw = localStorage.getItem(REGISTRY_KEY);
if (raw) {
const parsed = JSON.parse(raw) as ProviderCandidate[];
if (Array.isArray(parsed)) {
// v0.50.72：既有非 LLM（dev.to）與既有供應商（Cloudflare Workers AI）自動略過
const clean = sanitizeRegistry(parsed.filter((c) => c && c.id && c.name), Date.now());
if (JSON.stringify(clean)!== JSON.stringify(parsed)) saveRegistry(clean);
return clean;
}
if (raw) backupCorruptValue(REGISTRY_KEY, raw);
}
} catch {
if (raw) backupCorruptValue(REGISTRY_KEY, raw);
}
return [];
}

function saveRegistry(list: ProviderCandidate[]): void {
try {
const pinned = list.filter((c) => c.status === 'registered' || c.status === 'dismissed');
const rest = list.filter((c) => c.status !== 'registered' && c.status !== 'dismissed');
localStorage.setItem(REGISTRY_KEY, JSON.stringify([...pinned, ...rest.slice(0, Math.max(0, 200 - pinned.length))]));
} catch {
/* 存不下就算了 */
}
}

export function updateCandidateStatus(
id: string,
to: CandidateStatus,
note?: string,
): ProviderCandidate | null {
const list = loadRegistry();
const idx = list.findIndex((c) => c.id === id);
if (idx < 0) return null;
const next = transitionCandidate(list[idx], to, Date.now(), note);
list[idx] = next;
saveRegistry(list);
return next;
}

export function findCandidate(query: string): ProviderCandidate | null {
const q = (query || '').trim().toLowerCase();
if (!q) return null;
const list = loadRegistry();
return (
list.find((c) => c.id === q) ||
list.find((c) => c.name.toLowerCase() === q) ||
list.find((c) => c.name.toLowerCase().includes(q) || c.host.includes(q)) ||
null
);
}

/** 晨報用：還沒處理的新候選（分數高優先，最多 5 家） */
export function scoutBriefingLines(): string[] {
return loadRegistry()
.filter((c) => c.status === 'new' && c.score > 0)
.slice(0, 5)
.map(formatCandidateLine);
}

// ---------------------------------------------------------------------------
// 偵察：搜尋＋固定來源＋輕量模型評估
// ---------------------------------------------------------------------------

const FIXED_SOURCES: Array<{ label: string; url: string}> = [
{
label: 'free-llm-api-resources 清單',
url: 'https://raw.githubusercontent.com/cheahjs/free-llm-api-resources/main/README.md',
},
{
label: 'awesome-free-llm-apis 清單',
url: 'https://raw.githubusercontent.com/mnfst/awesome-free-llm-apis/main/README.md',
},
];

const SCOUT_QUERIES = [
'new free LLM API provider free tier no credit card 2026',
'free AI API key signup generous free tier OpenAI compatible',
'免費 AI API 供應商 免綁信用卡 免費額度',
];

const EXTRACT_SYSTEM =
'你是免費 AI API 供應商評估器。從下面資料萃取「提供免費 API 額度的 AI 模型供應商」，' +
'只回 JSON 陣列，不要其他文字。每筆格式：' +
'{"name":"供應商名稱","signupUrl":"註冊或官網網址","endpoint":"OpenAI 相容 API 端點（不知道給空字串）",' +
'"freeQuota":"免費額度說明","creditCardRequired":true/false/null,' +
'"openAiCompatible":true/false/null,"notableModels":["模型名"]}。' +
'只列真的提供 LLM 推論 API（chat completions/文字生成模型呼叫）的供應商，必須附 endpoint 或模型名當證據；' +
'絕對不要列社群/部落格/新聞/論壇類網站（例如 dev.to、Forem、Medium、Reddit、NewsAPI），它們的 API 不是 LLM 推論。' +
'不要列清單站本身、或要付費才有 API 的；沒有推論證據就不要列。' +
'網址必須出現在資料裡，不要編造。最多 15 筆，依免費額度慷慨程度排序。';

async function pickLightKeys(): Promise<KeyEntry[]> {
const [keys, settings] = await Promise.all([loadKeys(), loadSettings()]);
return eligibleKeys(keys,
{ kind: 'light', estimatedPromptTokens: 4000, reservedOutputTokens: 1200},
{ speedFirst: true, brainOrder: settings.brainOrder ?? []});
}

async function extractWithLightModel(material: string, signal?: AbortSignal): Promise<CandidateInput[]> {
const keys = await pickLightKeys();
for (const key of keys.slice(0, 3)) {
try {
const res = await chat(
key,
[{ role: 'user', content: material.slice(0, 14000)}],
{ systemPrompt: EXTRACT_SYSTEM, temperature: 0, maxTokens: 1800, signal},
);
const parsed = parseScoutExtraction(res.text);
if (parsed.length) return parsed;
} catch (e) {
if (signal?.aborted) throw e;
/* 換下一顆 */
}
}
return [];
}

export interface ScoutResult {
added: ProviderCandidate[];
registry: ProviderCandidate[];
sourcesOk: string[];
sourcesFailed: string[];
}

let scoutInFlight = false;

/** 跑一次偵察：固定清單＋網路搜尋→輕量模型評估→去重入註冊表 */
export async function runScout(opts: {
stage?: (text: string) => void;
signal?: AbortSignal;
} = {}): Promise<ScoutResult> {
if (scoutInFlight) {
return { added: [], registry: loadRegistry(), sourcesOk: [], sourcesFailed: ['偵察已在進行中']};
}
scoutInFlight = true;
const stage = opts.stage?? (() => undefined);
const sourcesOk: string[] = [];
const sourcesFailed: string[] = [];
try {
const settings = await loadSettings();
const materialParts: string[] = [];
const heuristicInputs: CandidateInput[] = [];

for (const src of FIXED_SOURCES) {
try {
stage('讀取固定清單：' + src.label + '…');
const ctrl = new AbortController();
const timer = setTimeout(() => ctrl.abort(), 20000);
const res = await fetch(src.url, { signal: opts.signal?? ctrl.signal});
clearTimeout(timer);
if (!res.ok) throw new Error('HTTP ' + res.status);
const md = await res.text();
if (!md.trim()) throw new Error('內容為空');
sourcesOk.push(src.label);
materialParts.push('\n' + md.slice(0, 9000));
heuristicInputs.push(...parseMarkdownProviders(md));
} catch (e) {
if (opts.signal?.aborted) throw e;
sourcesFailed.push(src.label);
}
}

for (const q of SCOUT_QUERIES) {
try {
stage('上網搜尋新的免費 API 供應商…');
const hits = await webSearch(q, settings, 6, opts.signal);
if (!hits.length) continue;
sourcesOk.push('搜尋：' + q.slice(0, 30));
materialParts.push(
'\n' +
hits.map((h) => h.title + '\n' + h.url + '\n' + (h.snippet || '')).join('\n---\n'),
);
// 排名靠前的結果頁抓正文補額度資訊
for (const h of hits.slice(0, 2)) {
const text = await fetchPageText(h.url, 2500, opts.signal).catch(() => '');
if (text) materialParts.push('\n' + text);
}
} catch (e) {
if (opts.signal?.aborted) throw e;
sourcesFailed.push('搜尋：' + q.slice(0, 30));
}
}

stage('評估候選供應商…');
let inputs = await extractWithLightModel(materialParts.join('\n\n'), opts.signal);
if (!inputs.length) inputs = heuristicInputs;

const now = Date.now();
const material = materialParts.join('\n\n');
const candidates = inputs
.map((i) => normalizeCandidate(i, '偵察 ' + new Date(now).toLocaleDateString(), now))
.filter((c): c is ProviderCandidate =>!!c)
.filter((c) => candidateUrlInSource(c.signupUrl, material));
const keys = await loadKeys();
const known = knownProviderKeys(
keys.map((k) => ({ label: k.label, baseUrl: k.baseUrl})),
Object.values(PROVIDER_PRESETS).map((p) => p.name),
);
const validCount = candidates.filter((c) => validateLlmCandidate(c).ok).length;
const { registry, added} = mergeCandidates(loadRegistry(), candidates, known, now);
saveRegistry(registry);
const cfg = loadScoutConfig();
persistConfig({...cfg, lastScoutAt: now});
recordDiag({
category: 'tool',
source: 'providerScout.run',
message:
`供應商偵察完成：新增 ${added.length} 家` +
(added.length? '（' + added.map((c) => c.name).slice(0, 5).join('、') + '）': '') +
`，來源成功 ${sourcesOk.length}、失敗 ${sourcesFailed.length}，非 LLM 過濾 ${candidates.length - validCount} 家`,
meta: { added: added.length, failed: sourcesFailed.length},
});
return { added, registry, sourcesOk, sourcesFailed};
} finally {
scoutInFlight = false;
}
}

/** 排程觸發入口：跑偵察，有新候選就浮現在 CEO 對話 */
export async function runScheduledScout(firedAt: number, missed: boolean): Promise<void> {
const taskId = 'scout-run:' + firedAt;
createTaskRecord({
id: taskId,
kind: 'ceo',
label: '免費 API 供應商偵察',
step: missed? '錯過後補跑': '每週偵察觸發',
resumeRef: 'schedule:' + SCOUT_SCHEDULE_ID,
});
transitionTask(taskId, 'running', { step: '搜尋新的免費 API 供應商'});
try {
const r = await runScout();
transitionTask(taskId, 'succeeded', { step: '新增 ' + r.added.length + ' 家候選'});
if (r.added.length) {
const { addCeoMessage, hydrateCeo} = await import('./ceoStore');
await hydrateCeo().catch(() => undefined);
addCeoMessage({
role: 'assistant',
kind: 'note',
text:
'🔎 找到 ' + r.added.length + ' 家新的免費 AI API 供應商：\n' +
r.added.slice(0, 5).map(formatCandidateLine).join('\n') +
'\n到「設定 → AI 模型 → 免費 API 偵察員」按「申請」，我會幫你註冊並自動填好金鑰；不想用的按「略過」。',
});
}
} catch (e) {
transitionTask(taskId, 'failed', { error: e, step: '偵察失敗'});
recordError('providerScout.scheduled', e, 'tool');
throw e;
}
}

// ---------------------------------------------------------------------------
// 半自動註冊
// ---------------------------------------------------------------------------

const PASSWORD_PREFIX = 'scout_provider_password_';

async function loadOrCreatePassword(candidateId: string): Promise<string> {
const key = PASSWORD_PREFIX + candidateId;
try {
const { value} = await Preferences.get({ key});
if (value) return value;
} catch {
/* 讀不到就產生新的 */
}
const password = generatePassword();
await Preferences.set({ key, value: password});
return password;
}

/** 輪詢 Gmail 驗證信（最多約 3 分鐘），回傳連結/碼 */
async function pollVerificationEmail(
candidate: ProviderCandidate,
sinceMs: number,
stage: (t: string) => void,
signal?: AbortSignal,
): Promise<{ link?: string; code?: string; error?: string}> {
const hostWord = candidate.host.split('.')[0] || candidate.name;
for (let attempt = 0; attempt < 12; attempt++) {
if (signal?.aborted) throw new Error('已取消');
stage('等驗證信寄到 Gmail…（第 ' + (attempt + 1) + ' 次檢查）');
const { items, error} = await searchGmailRaw({ query: hostWord, days: 1, limit: 10});
if (error && attempt === 0) return { error};
const fresh = items
.filter((it) => senderMatchesCandidate(it.from || '', candidate))
.filter((it) => it.date >= sinceMs - 5 * 60_000)
.filter((it) => /verif|confirm|activate|welcome|驗證|啟用|註冊/i.test(it.subject + ' ' + it.snippet))
.sort((a, b) => b.date - a.date);
for (const it of fresh.slice(0, 3)) {
const { message} = await readGmailRaw(it.uid);
if (!message) continue;
const info = extractVerification(message.body);
if (info.link || info.code) return info;
}
if (attempt < 11) await sleep(15_000, signal);
}
return {};
}

export interface RegisterResult {
ok: boolean;
text: string;
keys?: KeyEntry[];
handoff?: { question: string; reason: string; url: string};
candidate: ProviderCandidate;
}

/**
* 半自動註冊一家候選供應商。成功：key 自動填入設定＋模型同步隔離試用。
* captcha/簡訊/需要使用者：回 handoff，狀態留在 registering 供續跑（retry）。
*/
let registerChain: Promise<unknown> = Promise.resolve();
export function registerProvider(
candidateId: string,
opts: { stage?: (t: string) => void; signal?: AbortSignal; email?: string} = {},
): Promise<RegisterResult> {
const run = registerChain.then(() => registerProviderInner(candidateId, opts));
registerChain = run.catch(() => undefined);
return run;
}
async function registerProviderInner(
candidateId: string,
opts: { stage?: (t: string) => void; signal?: AbortSignal; email?: string} = {},
): Promise<RegisterResult> {
const stage = opts.stage?? (() => undefined);
let candidate = loadRegistry().find((c) => c.id === candidateId) || findCandidate(candidateId);
if (!candidate) throw new Error('找不到這家候選供應商');
const block = registerBlockReason(candidate);
if (block) {
  if (/內建供應商|付費\/預付/.test(block) && candidate.status !== 'dismissed' && candidate.status !== 'registered') {
    const c = updateCandidateStatus(candidate.id, 'dismissed', block) || candidate;
    return { ok: false, text: block, candidate: c };
  }
  return { ok: false, text: block, candidate};
}
const existingKeys = await loadKeys().catch(() => [] as KeyEntry[]);
if (existingKeyForCandidate(candidate, existingKeys)) {
  const msg = '「' + candidate.name + '」已經有金鑰了（' + canonicalProviderName(candidate.name) + '），不用再申請，已跳過註冊。';
  const c = candidate.status === 'dismissed' || candidate.status === 'registered' ? candidate : (updateCandidateStatus(candidate.id, 'dismissed', msg) || candidate);
  return { ok: false, text: msg, candidate: c };
}

const cfg = loadScoutConfig();
const gmail = await loadGmailCredentials();
const email = (opts.email || cfg.email || gmail.email || '').trim();
if (!isValidEmail(email)) {
return {
ok: false,
text: '還沒有註冊用的信箱。請先在「設定 → AI 模型 → 免費 API 偵察員」填信箱，或先設定 Gmail（驗證信也要靠它收）。',
candidate,
};
}
const settings = await loadSettings();
const deps: BrowseDeps = {
signal: opts.signal,
stage,
enabled: settings.ceoBrowserEnabled!== false,
};

if (candidate.status === 'new') candidate = updateCandidateStatus(candidate.id, 'approved') || candidate;
if (candidate.status === 'failed') candidate = updateCandidateStatus(candidate.id, 'approved') || candidate;
candidate = updateCandidateStatus(candidate.id, 'registering') || candidate;

const taskId = 'scout-register:' + candidate.id + ':' + Date.now();
createTaskRecord({ id: taskId, kind: 'ceo', label: '申請免費 API：' + candidate.name});
transitionTask(taskId, 'running', { step: '開啟註冊頁'});

const fail = (text: string, handoff?: RegisterResult['handoff']): RegisterResult => {
const c = updateCandidateStatus(candidate!.id, 'failed', maskSecrets(text).slice(0, 200)) || candidate!;
transitionTask(taskId, 'failed', { error: maskSecrets(text), step: '註冊未完成'});
recordDiag({
category: 'tool',
source: 'providerScout.register',
message: '供應商註冊未完成：' + candidate!.name + '（' + maskSecrets(text).slice(0, 120) + '）',
});
return { ok: false, text, handoff, candidate: c};
};

const dismissPayment = (text: string): RegisterResult => {
  const msg = /需要付費\/預付/.test(text) ? text : '這家需要付費/預付，依全免費規則已停止申請，不會點帳單/預付，也不用你處理。';
  const c = updateCandidateStatus(candidate!.id, 'dismissed', '需要付費/預付：' + msg.slice(0, 160)) || candidate!;
  transitionTask(taskId, 'failed', { error: msg, step: '需要付費/預付，已略過' });
  recordDiag({ category:'tool', source:'providerScout.paymentWall', message:'供應商需要付費/預付已略過：'+candidate!.name });
  return { ok:false, text:msg, candidate:c };
};
try {
const password = await loadOrCreatePassword(candidate.id);
const startedAt = Date.now();
const resumeStage = candidate.resumeStage;
const setResume = (stageName: 'verify' | 'keys' | undefined) => {
const list = loadRegistry(); const idx = list.findIndex((c) => c.id === candidate!.id);
if (idx >= 0) { list[idx] = { ...list[idx], resumeStage: stageName }; saveRegistry(list); }
};
const signup = resumeStage
? { status: 'submitted' as const, text: '', url: candidate.signupUrl }
: await runSignupForm(
{ url: candidate.signupUrl, email, password, name: email.split('@')[0]},
deps,
);
if (signup.status === 'payment-wall') return dismissPayment(signup.text);
if (signup.status === 'error') return fail(signup.text);
if (signup.status === 'captcha' || signup.status === 'needs-user') {
// 交接使用者處理後，狀態退回 approved 供按「繼續申請」續跑（不重複建帳號：
// 同信箱同密碼重送多數站台會顯示已註冊，之後走 keys 頁萃取）
updateCandidateStatus(candidate.id, 'failed', '等待使用者處理驗證後續跑');
transitionTask(taskId, 'failed', { error: '等待使用者處理', step: '交接使用者'});
return {
ok: false,
text: signup.text + '\n處理完後到設定頁對這家按「繼續申請」，我會接著完成；不想申請了就按「放棄此供應商」。',
handoff: signup.handoff,
candidate: loadRegistry().find((c) => c.id === candidate!.id) || candidate,
};
}

setResume('verify');
// 綁卡複查：註冊後頁面才露出的信用卡牆一樣停
if (/pre-?pay|billing accounts?|go to billing|payment method|credit card|預付|帳單|付款方式|信用卡|綁卡/i.test(signup.text) && /required|switch|set ?up|add|enter|需要|設定|新增|綁定/i.test(signup.text)) {
return dismissPayment('這家需要付費/預付（註冊後出現帳單/預付/付款要求），依全免費規則已停止申請，不會點帳單/預付，也不用你處理。');
}
// 信箱驗證：頁面提示要驗證、或先輪詢看看有沒有驗證信
const pageText = signup.text;
const needsVerify = /verif|confirm your|check your (e-?mail|inbox)|驗證信|確認信箱/i.test(pageText);
const smsWall = /sms|text message|phone number|簡訊|手機號碼驗證/i.test(pageText);
if (smsWall) {
const h = await browserHandoffToUser('這家要求手機簡訊驗證，需要你親自完成', deps);
updateCandidateStatus(candidate.id, 'failed', '等待使用者完成簡訊驗證後續跑');
transitionTask(taskId, 'failed', { error: '等待簡訊驗證', step: '交接使用者'});
return {
ok: false,
text: h.text + '\n完成後到設定頁按「繼續申請」。',
handoff: h.handoff,
candidate: loadRegistry().find((c) => c.id === candidate!.id) || candidate,
};
}
if (needsVerify || gmail.appPassword) {
transitionTask(taskId, 'running', { step: '等 Gmail 驗證信'});
const info = await pollVerificationEmail(candidate, startedAt, stage, opts.signal);
if (info.link) {
stage('打開驗證連結…');
const opened = await browserOpenAndRead(info.link, deps);
if (opened.paymentWall && !extractApiKey(opened.text)) return dismissPayment(opened.text);
if (opened.captcha) {
updateCandidateStatus(candidate.id, 'failed', '驗證連結出現 captcha，等待使用者後續跑');
return { ok: false, text: opened.text, handoff: opened.handoff, candidate};
}
} else if (info.code) {
stage('填入信箱驗證碼…');
await browserFillVerificationCode(info.code, deps);
} else if (needsVerify) {
return fail(
'等了 3 分鐘還沒收到驗證信（或 Gmail 沒設定好）。確認信箱後按「繼續申請」重試；' +
(info.error? 'Gmail 狀態：' + info.error: ''),
);
}
}

// 找 API keys 頁並建立 key
setResume('keys');
transitionTask(taskId, 'running', { step: '建立 API key'});
stage('尋找 API key 頁面…');
let page: { text: string; url: string; paymentWall?: boolean } = await browserReadText(deps).catch(() => ({ text: '', url: ''}));
let apiKey = extractApiKey(page.text);
if (!apiKey && page.paymentWall) return dismissPayment(page.text);
if (!apiKey) {
const clicked = await browserClickCreateKey(deps);
apiKey = extractApiKey(clicked.text);
page = clicked;
if (!apiKey && clicked.paymentWall) return dismissPayment(clicked.text);
}
if (!apiKey) {
for (const url of guessKeyPageUrls(candidate)) {
stage('試開 ' + url + '…');
const opened = await browserOpenAndRead(url, deps);
if (opened.captcha) {
updateCandidateStatus(candidate.id, 'failed', 'keys 頁出現 captcha，等待使用者後續跑');
return { ok: false, text: opened.text, handoff: opened.handoff, candidate};
}
apiKey = extractApiKey(opened.text);
if (!apiKey && opened.paymentWall) return dismissPayment(opened.text);
if (!apiKey) {
const clicked = await browserClickCreateKey(deps);
apiKey = extractApiKey(clicked.text);
if (!apiKey && clicked.paymentWall) return dismissPayment(clicked.text);
}
if (apiKey) break;
}
}
if (!apiKey) {
const h = await browserHandoffToUser(
'帳號可能已建好，但我找不到 API key 頁面。請你在瀏覽器裡找到 API Keys 頁、建立一把 key，' +
'然後把 key 貼到設定頁這家的卡片，或回來叫我繼續',
deps,
);
return fail('找不到 API key，已把瀏覽器打開交給你。', h.handoff);
}

// key 自動填入設定（custom OpenAI 相容條目）＋模型同步隔離試用
const endpoint = guessEndpoint(candidate);
const keys = await loadKeys();
const existing = keys.find(
(k) => k.provider === 'custom' && k.baseUrl === endpoint && k.apiKey === apiKey,
);
let nextKeys = keys;
let entryId = existing?.id || '';
if (!existing) {
const entry: KeyEntry = {
id: 'scout_' + candidate.id,
label: candidate.name,
provider: 'custom',
model: candidate.notableModels[0] || '',
baseUrl: endpoint,
accountId: '',
apiKey,
createdAt: Date.now(),
updatedAt: Date.now(),

autoManaged: true,
quarantine: true,
discoveredAt: Date.now(),
lastSeenAt: Date.now(),
missCount: 0,
};
entryId = entry.id;
nextKeys = [...keys, entry];
}
stage('驗證 API key（/models）…');
try {
const ctrl = new AbortController();
const timer = setTimeout(() => ctrl.abort(), 15000);
const vr = await fetch(endpoint.replace(/\/+$/, '') + '/models', {
headers: { Authorization: 'Bearer ' + apiKey }, signal: ctrl.signal,
});
clearTimeout(timer);
if (!vr.ok) return fail('API key 驗證失敗（/models HTTP ' + vr.status + '），不標記已註冊。確認端點後按「繼續申請」從找 key 階段續跑。');
} catch (e) {
if (opts.signal?.aborted) throw e;
return fail('API key 驗證連不上端點（' + endpoint + '），不標記已註冊。確認端點後按「繼續申請」續跑。');
}
stage('同步這家的模型清單（隔離試用）…');
try {
const synced = await syncModels(nextKeys, { force: true});
if (synced.changed) nextKeys = synced.keys;
} catch (e) {
recordError('providerScout.syncAfterRegister', e, 'tool');
}
await saveKeys(nextKeys, { mergeBase: keys });

const list = loadRegistry();
const idx = list.findIndex((c) => c.id === candidate!.id);
if (idx >= 0) {
list[idx] = {
...transitionCandidate(list[idx], 'registered', Date.now(), '已自動填入金鑰'),
keyEntryId: entryId,
resumeStage: undefined,
endpoint: candidate.endpoint || endpoint,
};
saveRegistry(list);
candidate = list[idx];
}
transitionTask(taskId, 'succeeded', { step: '註冊完成，金鑰已填入'});
recordDiag({
category: 'tool',
source: 'providerScout.register',
message: '供應商註冊完成：' + candidate.name + '，金鑰已自動填入並隔離試用',
meta: { host: candidate.host},
});
return {
ok: true,
text:
'「' + candidate.name + '」註冊完成，API key 已自動填進設定，模型清單同步後先隔離試用，' +
'成功率夠了會自動晉升。登入密碼已存在手機裡（設定頁這家的卡片可查看）。',
keys: nextKeys,
candidate,
};
} catch (e) {
if (opts.signal?.aborted) {
updateCandidateStatus(candidate.id, 'failed', '使用者取消');
transitionTask(taskId, 'cancelled', { step: '使用者取消註冊'});
throw e;
}
return fail('註冊流程失敗：' + maskSecrets(e instanceof Error? e.message: String(e)).slice(0, 200));
}
}

/** 設定頁查看某家註冊密碼（使用者自己的帳號密碼） */
export async function loadProviderPassword(candidateId: string): Promise<string> {
try {
const { value} = await Preferences.get({ key: PASSWORD_PREFIX + candidateId});
return value?? '';
} catch {
return '';
}
}

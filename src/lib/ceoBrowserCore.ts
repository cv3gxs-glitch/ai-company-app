// CEO 瀏覽器代理核心（v0.50.65）：純函式，不碰 Capacitor／全域狀態，
// 方便 Node 直接跑 runtime tests（tests/ceo-browser.test.mjs）。
// 內容：URL 驗證、注入頁面的 DOM 萃取／點擊／填表／送出／捲動腳本產生、
// 登入牆與 captcha 偵測啟發式、付款／密碼表單偵測、快照格式化。
// 實際 WebView 操作在 ceoBrowser.ts，原生外掛 CeoBrowserPlugin.java。
import { redactSecretText } from './secretPatterns.ts';

export interface BrowseElement {
  id: string;
  tag: string;
  type: string;
  text: string;
  href?: string;
  placeholder?: string;
  name?: string;
  autocomplete?: string;
  value?: string;
  checked?: boolean;
  disabled?: boolean;
  formIndex: number;
  /** 這個欄位本身是密碼／付款欄位（值永遠不回傳、CEO 不可填） */
  sensitive?: boolean;
  file?: boolean;
  /** 所在表單含密碼／付款欄位（送出要交給使用者） */
  formSensitive?: boolean;
}

export interface BrowseForm {
  index: number;
  action: string;
  method: string;
  hasPassword: boolean;
  hasPayment: boolean;
  submitTexts: string[];
}

export interface PageSnapshot {
  url: string;
  title: string;
  text: string;
  elements: BrowseElement[];
  forms: BrowseForm[];
  hasPassword: boolean;
  hasPayment: boolean;
  captcha: { detected: boolean; kind: string };
  readyState: string;
  scrollY: number;
  scrollHeight: number;
  innerHeight: number;
  error?: string;
}

export type BrowseAction =
  | 'open'
  | 'read'
  | 'click'
  | 'fill'
  | 'submit'
  | 'scroll'
  | 'back'
  | 'screenshot'
  | 'wait'
  | 'show'
  | 'hide';

export const BROWSE_ACTIONS: BrowseAction[] = [
  'open', 'read', 'click', 'fill', 'submit', 'scroll', 'back', 'screenshot', 'wait', 'show', 'hide',
];

/** 只允許 http/https；沒寫 scheme 的網域自動補 https://；含帳密的網址直接拒絕（釣魚防護） */
export function validateBrowseUrl(input: string): { ok: true; url: string } | { ok: false; error: string } {
  let s = String(input || '').trim();
  if (!s) return { ok: false, error: '缺少 url' };
  if (/\s/.test(s)) return { ok: false, error: '網址不能含空白：' + s.slice(0, 80) };
  if (!/^[a-z][a-z0-9+.-]*:/i.test(s)) {
    // 看起來像網域（有點、或 localhost）就補 https，否則當成搜尋字串拒絕
    if (/^[\w-]+(\.[\w-]+)+([/?#].*)?$/.test(s)) s = 'https://' + s;
    else return { ok: false, error: '不是完整網址（要含網域，例如 example.com 或 https://…）：' + s.slice(0, 80) };
  }
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return { ok: false, error: '網址格式錯誤：' + s.slice(0, 80) };
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return { ok: false, error: '只允許 http/https 網址，拒絕 ' + u.protocol + ' 開頭的網址' };
  }
  if (u.username || u.password) {
    return { ok: false, error: '網址裡含帳號密碼，拒絕開啟（避免釣魚與外洩）' };
  }
  if (!u.hostname) return { ok: false, error: '網址缺少主機名稱' };
  if (isPrivateHost(u.hostname)) return { ok: false, error: '拒絕開啟本機/內網位址（' + u.hostname + '），避免 SSRF 與內網探測' };
  return { ok: true, url: u.toString() };
}

/** localhost／.local／私有與保留 IP */
export function isPrivateHost(hostname: string): boolean {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!h || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true;
  if (h === '::1' || h === '::' || /^fe[89ab]/.test(h) || /^f[cd]/.test(h)) return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (m) { const a = Number(m[1]); const b = Number(m[2]);
    if (a === 0 || a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
        (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127) || a >= 224) return true; }
  return false;
}
// 付款／密碼欄位判定（與注入腳本裡的 SENS_RE 保持一致，改一邊要改兩邊）
export const SENSITIVE_FIELD_RE =
  /(cc-number|cc-csc|cc-exp|cc-name|card[-_ ]?number|cardnum|credit[-_ ]?card|debit[-_ ]?card|cvv|cvc|csc|one[-_ ]?time[-_ ]?code|\botp\b|\bpin\b|iban|bank[-_ ]?account|account[-_ ]?number|routing|swift|ssn|social[-_ ]?security|national[-_ ]?id|identity[-_ ]?card|passport|expir|card[-_ ]?exp|exp[-_ ]?(date|month|year)|信用卡|金融卡|卡號|安全碼|有效期限|到期|驗證碼|一次性密碼|身分證|身份證|證件|護照|銀行帳|提款)/i;

export function isSensitiveFieldMeta(meta: {
  type?: string;
  name?: string;
  id?: string;
  autocomplete?: string;
  placeholder?: string;
  label?: string;
}): boolean {
  if ((meta.type || '').toLowerCase() === 'password') return true;
  const hay = [meta.name, meta.id, meta.autocomplete, meta.placeholder, meta.label]
    .filter(Boolean)
    .join(' ');
  return SENSITIVE_FIELD_RE.test(hay);
}

/** 表單為什麼敏感：'password' | 'payment' | null */
export function sensitiveFormReason(form: BrowseForm | undefined | null): 'password' | 'payment' | null {
  if (!form) return null;
  if (form.hasPayment) return 'payment';
  if (form.hasPassword) return 'password';
  return null;
}

const LOGIN_URL_RE = /(login|log-in|signin|sign-in|auth|oauth|account\/login|登入|會員登入)/i;
const LOGIN_TEXT_RE =
  /(登入|會員登入|請先登入|sign in|log in|login|welcome back|忘記密碼|forgot (your )?password)/i;

/**
 * 登入牆啟發式：有密碼欄位只是必要條件（很多網站頁首就有登入表單但內容可讀），
 * 還要加上網址／標題像登入頁、或正文很短（內容被擋住）才算牆。
 */
export function detectLoginWall(snap: PageSnapshot): { wall: boolean; reason: string } {
  if (!snap.hasPassword) return { wall: false, reason: '' };
  let path = '';
  try {
    const u = new URL(snap.url);
    path = u.pathname + u.search;
  } catch {
    path = snap.url;
  }
  const urlLike = LOGIN_URL_RE.test(path);
  const titleLike = LOGIN_TEXT_RE.test(snap.title || '');
  const textLen = (snap.text || '').trim().length;
  const shortText = textLen < 600;
  const textLike = LOGIN_TEXT_RE.test((snap.text || '').slice(0, 2000));
  if (urlLike && (titleLike || textLike || shortText)) {
    return { wall: true, reason: '網址與內容都像登入頁，且有密碼欄位' };
  }
  if (shortText && (titleLike || textLike)) {
    return { wall: true, reason: '頁面內容很少且有登入表單，內容可能被登入牆擋住' };
  }
  if (urlLike && shortText) {
    return { wall: true, reason: '登入網址且內容很少' };
  }
  return { wall: false, reason: '' };
}


// ---------------------------------------------------------------------------
// 付費/預付牆（v0.50.101）：全免費規則。偵測到 prepay/billing/payment
// method/credit card 要求就停止，絕不點帳單/預付，也不交接使用者困惑處理。
// ---------------------------------------------------------------------------
export interface PaymentWall { wall: boolean; kind: string; reason: string; message: string }
const PAYMENT_NEGATION_RE = /(no|not|without|never)\s+(a\s+)?(credit\s+card|payment|billing|prepay)[^.。\n]{0,40}(required|needed)?|免綁卡|不需要(信用卡|綁卡|付款)|無需(信用卡|綁卡|付款)/gi;
const PAYMENT_WALL_RULES: Array<{kind:string;reason:string;re:RegExp}> = [
 {kind:'prepay',reason:'頁面要求切換/設定預付（prepay）',re:/\bpre-?pay\b|預付|先儲值|儲值後才能|儲值才能/},
 {kind:'billing',reason:'頁面要求帳單帳戶（billing account）',re:/billing accounts?[^.。\n]{0,80}(required|switch|set ?up|add)|required to switch to|go to billing|set ?up billing|add (a )?billing|billing (account|method|information)[^.。\n]{0,40}(required|needed)|設定帳單|新增帳單|需要[^.。\n]{0,20}帳單帳戶/},
 {kind:'payment-method',reason:'頁面要求新增付款方式',re:/payment method[^.。\n]{0,40}(required|needed)|add (a )?payment method|enter payment|付款方式[^.。\n]{0,20}(需要|必填|新增|綁定)|新增付款|綁定付款/},
 {kind:'credit-card',reason:'頁面要求信用卡/綁卡',re:/credit card[^.。\n]{0,40}(required|needed)|add (a )?credit card|enter (your )?card( number)?|信用卡[^.。\n]{0,20}(需要|必填|綁定)|需綁卡|綁信用卡|綁定信用卡/},
 {kind:'paid-plan',reason:'頁面要求付費方案/訂閱',re:/paid plan required|subscription required|upgrade to (a )?(paid|pro)[^.。\n]{0,40}to continue|需要付費|付費方案才能|訂閱後才能|升級付費/},
];
export function detectPaymentWall(input: PageSnapshot | string): PaymentWall {
  const raw = typeof input === 'string' ? input : [input.title,input.url,input.text,...input.elements.map(e=>e.text+' '+(e.href||''))].join('\n');
  const hay = String(raw||'').toLowerCase().replace(PAYMENT_NEGATION_RE,' ').slice(0,20000);
  for (const r of PAYMENT_WALL_RULES) if (r.re.test(hay)) return {wall:true,kind:r.kind,reason:r.reason,message:'這家需要付費/預付（'+r.reason+'），依全免費規則已停止申請，不會點帳單/預付，也不用你處理。'};
  return {wall:false,kind:'',reason:'',message:''};
}
export const BILLING_CLICK_RE = /go to billing|set ?up prepay|switch to prepay|\bbilling\b|\bpre-?pay\b|add payment|payment method|帳單|預付|儲值|綁卡|付款方式/i;
export function isBillingClickText(text:string,href=''):boolean{return BILLING_CLICK_RE.test(String(text||'')+' '+String(href||''));}

export function detectCaptcha(snap: PageSnapshot): { detected: boolean; kind: string } {
  if (snap.captcha && snap.captcha.detected) return snap.captcha;
  const hay = (snap.title + '\n' + (snap.text || '').slice(0, 3000)).toLowerCase();
  if (/are you a robot|verify (that )?you are human|我不是機器人|驗證您是真人|請完成驗證|checking your browser|just a moment/.test(hay)) {
    return { detected: true, kind: 'text' };
  }
  return { detected: false, kind: '' };
}

/** 依文字找元素：完全相同 > 開頭相同 > 包含；跳過停用與敏感欄位 */
export function findElementByText(elements: BrowseElement[], text: string): BrowseElement | null {
  const q = String(text || '').replace(/\s+/g, ' ').trim().toLowerCase();
  if (!q) return null;
  const pool = elements.filter((e) => !e.disabled && !e.sensitive && e.text);
  const norm = (e: BrowseElement) => e.text.replace(/\s+/g, ' ').trim().toLowerCase();
  return (
    pool.find((e) => norm(e) === q) ||
    pool.find((e) => norm(e).startsWith(q)) ||
    pool.find((e) => norm(e).includes(q)) ||
    null
  );
}

export function clampTimeoutMs(v: unknown, fallback: number): number {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(60000, Math.max(3000, Math.round(n)));
}

/** 把快照整理成給模型看的文字：正文＋可互動元素清單（[eN] 編號供 click/fill 用） */
export function formatSnapshot(snap: PageSnapshot, maxText = 8000): string {
  const lines: string[] = [];
  const mask = (t: string) => redactSecretText(String(t || ''), { genericLongToken: true }).text;
  lines.push('目前頁面：' + mask(snap.title || '(無標題)'));
  lines.push('網址：' + mask(snap.url));
  const total = snap.scrollHeight || 0;
  if (total > snap.innerHeight + 40) {
    const pct = Math.min(100, Math.round(((snap.scrollY + snap.innerHeight) / total) * 100));
    lines.push('捲動位置：約 ' + pct + '%（可用 scroll 繼續往下）');
  }
  const pw=detectPaymentWall(snap); if(pw.wall) lines.push('⛔ '+pw.message); else if (snap.hasPayment) lines.push('⚠ 這個頁面有付款欄位：CEO 不能填付款資料或送出付款表單，需要交給使用者。');
  else if (snap.hasPassword) lines.push('⚠ 這個頁面有密碼欄位：CEO 不能填密碼或送出登入表單，需要交給使用者。');
  const body = mask((snap.text || '').trim());
  lines.push('--- 頁面正文 ---');
  lines.push(body ? body.slice(0, maxText) : '(沒有擷取到正文，可能還在載入或需要登入)');
  if (body.length > maxText) lines.push('…(正文截斷，共 ' + body.length + ' 字；scroll 後再 read 看下一段)');
  lines.push('--- 可互動元素（click/fill 用 elementId 或 text） ---');
  if (!snap.elements.length) lines.push('(沒有找到可互動元素)');
  for (const e of snap.elements) {
    let line = '[' + e.id + '] ' + e.tag + (e.type && e.type !== e.tag ? '/' + e.type : '');
    if (e.text) line += '「' + mask(e.text) + '」';
    if (e.placeholder && e.placeholder !== e.text) line += ' placeholder=' + mask(e.placeholder);
    if (e.value) line += ' 目前值=[已遮蔽 ' + e.value.length + ' 字]';
    if (e.checked !== undefined) line += e.checked ? ' 已勾選' : ' 未勾選';
    if (e.href) line += ' → ' + mask(e.href);
    if (e.disabled) line += ' (停用)';
    if (e.sensitive) line += ' (敏感欄位，不可填)';
    else if (e.formSensitive) line += ' (所在表單含密碼/付款，送出要交給使用者)';
    lines.push(line);
  }
  return lines.join('\n');
}

/** Android evaluateJavascript 回傳的是 JSON 編碼字串；腳本本身也回 JSON 字串，解兩層 */
export function parseScriptResult(raw: unknown): Record<string, unknown> | null {
  if (raw === null || raw === undefined) return null;
  let v: unknown = raw;
  for (let i = 0; i < 3 && typeof v === 'string'; i++) {
    const s = v.trim();
    if (!s || s === 'null' || s === 'undefined') return null;
    try {
      v = JSON.parse(s);
    } catch {
      return null;
    }
  }
  if (v && typeof v === 'object') return v as Record<string, unknown>;
  return null;
}

export function snapshotFromRaw(raw: unknown): PageSnapshot | null {
  const o = parseScriptResult(raw);
  if (!o) return null;
  const elements = Array.isArray(o.elements) ? (o.elements as BrowseElement[]) : [];
  const forms = Array.isArray(o.forms) ? (o.forms as BrowseForm[]) : [];
  const captcha = (o.captcha && typeof o.captcha === 'object'
    ? (o.captcha as { detected?: unknown; kind?: unknown })
    : {}) as { detected?: unknown; kind?: unknown };
  return {
    url: String(o.url || ''),
    title: String(o.title || ''),
    text: String(o.text || ''),
    elements,
    forms,
    hasPassword: !!o.hasPassword || forms.some((f) => f.hasPassword),
    hasPayment: !!o.hasPayment || forms.some((f) => f.hasPayment) || elements.some((e) => e.sensitive && e.type !== 'password'),
    captcha: { detected: !!captcha.detected, kind: String(captcha.kind || '') },
    readyState: String(o.readyState || ''),
    scrollY: Number(o.scrollY) || 0,
    scrollHeight: Number(o.scrollHeight) || 0,
    innerHeight: Number(o.innerHeight) || 0,
    error: o.error ? String(o.error) : undefined,
  };
}

// ---------------------------------------------------------------------------
// 注入腳本。注意：這些字串在目標頁面執行，不能用 template literal 插值以外的
// TS 語法；頁面裡的敏感判定正則與上面 SENSITIVE_FIELD_RE 保持一致。
// ---------------------------------------------------------------------------

const PAGE_HELPERS = `
function __vis(el){try{var r=el.getBoundingClientRect();if(r.width<2||r.height<2)return false;var s=getComputedStyle(el);return s.display!=='none'&&s.visibility!=='hidden'&&s.opacity!=='0';}catch(e){return false;}}
function __txt(el){try{var v=el.innerText||el.getAttribute('aria-label')||el.placeholder||el.title||el.value||'';return String(v).replace(/\\s+/g,' ').trim().slice(0,120);}catch(e){return '';}}
var __SENS=/(cc-number|cc-csc|cc-exp|cc-name|card[-_ ]?number|cardnum|credit[-_ ]?card|debit[-_ ]?card|cvv|cvc|csc|one[-_ ]?time[-_ ]?code|\botp\b|\bpin\b|iban|bank[-_ ]?account|account[-_ ]?number|routing|swift|ssn|social[-_ ]?security|national[-_ ]?id|identity[-_ ]?card|passport|expir|card[-_ ]?exp|exp[-_ ]?(date|month|year)|信用卡|金融卡|卡號|安全碼|有效期限|到期|驗證碼|一次性密碼|身分證|身份證|證件|護照|銀行帳|提款)/i;
function __label(el){try{var t='';if(el.id){var lab=document.querySelector('label[for="'+el.id+'"]');if(lab)t+=' '+(lab.textContent||'');}var wrap=el.closest?el.closest('label'):null;if(wrap)t+=' '+(wrap.textContent||'');var lb=el.getAttribute('aria-labelledby');if(lb){lb.split(/\s+/).forEach(function(id){var n=document.getElementById(id);if(n)t+=' '+(n.textContent||'');});}return t;}catch(e){return '';}}
function __sens(el){try{if((el.type||'').toLowerCase()==='password')return true;var hay=[el.name||'',el.id||'',el.getAttribute('autocomplete')||'',el.placeholder||'',el.getAttribute('aria-label')||'',__label(el)].join(' ');return __SENS.test(hay);}catch(e){return false;}}
function __formSens(form){try{var els=form.elements||[];var pw=false,pay=false;for(var i=0;i<els.length;i++){var t=(els[i].type||'').toLowerCase();if(t==='password')pw=true;else if(__sens(els[i]))pay=true;}return {hasPassword:pw,hasPayment:pay};}catch(e){return {hasPassword:false,hasPayment:false};}}
function __find(id,text){var el=null;if(id){el=document.querySelector('[data-ceo-id="'+id+'"]');if(el)return el;}if(text){var q=String(text).replace(/\\s+/g,' ').trim().toLowerCase();var sel='a[href],button,input,textarea,select,[role="button"],[role="link"],summary';var all=document.querySelectorAll(sel);var partial=null;for(var i=0;i<all.length;i++){var c=all[i];if(!__vis(c)||c.disabled||__sens(c))continue;var t=__txt(c).toLowerCase();if(t===q)return c;if(!partial&&t.indexOf(q)>=0)partial=c;}return partial;}return null;}
function __isSubmit(el){try{var t=(el.type||'').toLowerCase();if(t==='submit'||t==='image')return true;if(el.tagName==='BUTTON'&&(!t||t==='submit')&&el.form)return true;return false;}catch(e){return false;}}
`;

export function buildExtractScript(maxText = 12000, maxElements = 120): string {
  return (
    '(function(){try{' +
    PAGE_HELPERS +
    'var MAXT=' + Math.max(1000, Math.min(30000, maxText)) + ';' +
    'var MAXE=' + Math.max(10, Math.min(300, maxElements)) + ';' +
    `
try{var stale=document.querySelectorAll('[data-ceo-id]');for(var si=0;si<stale.length;si++)stale[si].removeAttribute('data-ceo-id');}catch(e){}
var forms=[];var formSensList=[];
for(var fi=0;fi<Math.min(document.forms.length,20);fi++){
  var f=document.forms[fi];var fs=__formSens(f);formSensList.push(fs);
  var submits=[];var fEls=f.elements||[];
  for(var fj=0;fj<fEls.length;fj++){if(__isSubmit(fEls[fj])){var st=__txt(fEls[fj]);if(st)submits.push(st);}}
  forms.push({index:fi,action:String(f.action||'').slice(0,300),method:String(f.method||'get').toLowerCase(),hasPassword:fs.hasPassword,hasPayment:fs.hasPayment,submitTexts:submits.slice(0,5)});
}
var sel='a[href],button,input,textarea,select,[role="button"],[role="link"],summary,[onclick]';
var nodes=document.querySelectorAll(sel);var elements=[];var hasPassword=false;var hasPayment=false;
try{var allIn=document.querySelectorAll('input,textarea,select');
for(var ai=0;ai<allIn.length;ai++){var at=(allIn[ai].type||'').toLowerCase();if(at==='password')hasPassword=true;else if(at!=='hidden'&&__sens(allIn[ai]))hasPayment=true;}
var frames=document.querySelectorAll('iframe');
for(var fi2=0;fi2<frames.length;fi2++){var fsrc=String(frames[fi2].src||'')+' '+String(frames[fi2].title||'');
if(/stripe|paypal|checkout|payment|adyen|braintree|squareup|ecpay|newebpay|linepay|jkopay/i.test(fsrc))hasPayment=true;}
for(var ffi=0;ffi<formSensList.length;ffi++){if(formSensList[ffi].hasPassword)hasPassword=true;if(formSensList[ffi].hasPayment)hasPayment=true;}
}catch(e){}
for(var i=0;i<nodes.length&&elements.length<MAXE;i++){
  var el=nodes[i];var type=(el.type||'').toLowerCase();
  if(type==='hidden')continue;
  if(type==='password')hasPassword=true;
  var sensitive=__sens(el);
  if(sensitive&&type!=='password')hasPayment=true;
  if(!__vis(el))continue;
  var id='e'+(elements.length+1);
  try{el.setAttribute('data-ceo-id',id);}catch(e){}
  var formIndex=-1;var formSensitive=false;
  if(el.form){for(var k=0;k<document.forms.length;k++){if(document.forms[k]===el.form){formIndex=k;break;}}
    if(formIndex>=0&&formSensList[formIndex])formSensitive=formSensList[formIndex].hasPassword||formSensList[formIndex].hasPayment;}
  var item={id:id,tag:el.tagName.toLowerCase(),type:type||el.tagName.toLowerCase(),text:__txt(el),formIndex:formIndex};
  if(el.tagName==='A'&&el.href)item.href=String(el.href).slice(0,300);
  if(el.placeholder)item.placeholder=String(el.placeholder).slice(0,80);
  if(el.name)item.name=String(el.name).slice(0,60);
  var ac=el.getAttribute&&el.getAttribute('autocomplete');if(ac)item.autocomplete=String(ac).slice(0,40);
  if(!sensitive&&(el.tagName==='INPUT'||el.tagName==='TEXTAREA'||el.tagName==='SELECT')&&el.value)
    item.value=String(el.value).slice(0,80);
  if(type==='checkbox'||type==='radio')item.checked=!!el.checked;
  if(el.disabled)item.disabled=true;
  if(sensitive)item.sensitive=true;
  if(type==='file'){item.file=true;item.sensitive=true;}
  if(formSensitive)item.formSensitive=true;
  elements.push(item);
}
var main=document.querySelector('main,article,[role="main"]');
var bodyText='';
try{bodyText=(main&&main.innerText&&main.innerText.trim().length>200)?main.innerText:(document.body?document.body.innerText:'');}catch(e){}
bodyText=String(bodyText||'').replace(/[ \\t]+/g,' ').replace(/\\n{3,}/g,'\\n\\n').trim().slice(0,MAXT);
var captchaKind='';var capDetected=false;
try{var capNodes=document.querySelectorAll('iframe[src*="recaptcha"],iframe[src*="hcaptcha"],iframe[src*="turnstile"],iframe[src*="challenges.cloudflare"],.g-recaptcha,.h-captcha,.cf-turnstile,[data-sitekey]');
for(var ci=0;ci<capNodes.length;ci++){var cn=capNodes[ci];var cls=String(cn.className||'');
if(/grecaptcha-badge/.test(cls))continue;
var csrc=String(cn.src||'');
if(/size=invisible/.test(csrc))continue;
if(!cn.getAttribute('data-sitekey')&&!/bframe|challenge|hcaptcha|turnstile/.test(csrc)&&!/g-recaptcha|h-captcha|cf-turnstile/.test(cls))continue;
if(!__vis(cn))continue;
capDetected=true;var cs=csrc+' '+cls;
captchaKind=/hcaptcha/i.test(cs)?'hcaptcha':/turnstile|cloudflare/i.test(cs)?'turnstile':'recaptcha';break;}
}catch(e){}
return JSON.stringify({url:location.href,title:document.title||'',text:bodyText,elements:elements,forms:forms,
  hasPassword:hasPassword,hasPayment:hasPayment,captcha:{detected:capDetected,kind:captchaKind},
  readyState:document.readyState,scrollY:window.scrollY||0,
  scrollHeight:document.documentElement?document.documentElement.scrollHeight:0,innerHeight:window.innerHeight||0});
}catch(e){return JSON.stringify({error:String(e&&e.message||e),url:location.href,title:document.title||''});}})()`
  );
}

export function buildClickScript(opts: { elementId?: string; text?: string }): string {
  const id = JSON.stringify(String(opts.elementId || ''));
  const text = JSON.stringify(String(opts.text || ''));
  return (
    '(function(){try{' +
    PAGE_HELPERS +
    'var el=__find(' + id + ',' + text + ');' +
    `
if(!el)return JSON.stringify({ok:false,error:'找不到元素（可能頁面已變動，請先 read 重新取得元素清單）'});
if(el.disabled)return JSON.stringify({ok:false,error:'元素是停用狀態'});
if((el.type||'').toLowerCase()==='file')return JSON.stringify({ok:false,blocked:'file-chooser',error:'這是檔案上傳欄位，檔案選擇器必須交給使用者'});
if(__sens(el))return JSON.stringify({ok:false,blocked:'sensitive-field',error:'這是密碼/付款欄位，CEO 不能操作'});
var clickText=__txt(el);
if((__isSubmit(el)||/pay|checkout|付款|結帳/i.test(clickText))&&el.form){var fs=__formSens(el.form);
  if(fs.hasPassword||fs.hasPayment)return JSON.stringify({ok:false,blocked:fs.hasPayment?'payment-form':'password-form',error:'送出按鈕所在的表單含密碼/付款欄位，必須交給使用者親自送出'});}
if(/^(pay|pay now|checkout|confirm payment|place order|付款|結帳|確認付款|送出訂單|立即購買)$/i.test(clickText.trim()))
  return JSON.stringify({ok:false,blocked:'payment-click',error:'這是付款/結帳按鈕，必須交給使用者親自確認'});
var label=__txt(el);var href=el.href?String(el.href).slice(0,300):'';
if(/go to billing|set ?up prepay|switch to prepay|\bbilling\b|\bpre-?pay\b|add payment|payment method|帳單|預付|儲值|綁卡|付款方式/i.test(label+' '+href))return JSON.stringify({ok:false,blocked:'payment-wall',error:'這是帳單/預付/付款按鈕，依全免費規則絕不點擊'});
try{el.scrollIntoView({block:'center'});}catch(e){}
el.click();
return JSON.stringify({ok:true,clicked:label,tag:el.tagName.toLowerCase(),href:href});
}catch(e){return JSON.stringify({ok:false,error:String(e&&e.message||e)});}})()`
  );
}

export function buildFillScript(opts: { elementId?: string; text?: string; value: string }): string {
  const id = JSON.stringify(String(opts.elementId || ''));
  const text = JSON.stringify(String(opts.text || ''));
  const value = JSON.stringify(String(opts.value ?? ''));
  return (
    '(function(){try{' +
    PAGE_HELPERS +
    'var el=__find(' + id + ',' + text + ');var value=' + value + ';' +
    `
if(!el)return JSON.stringify({ok:false,error:'找不到欄位（請先 read 重新取得元素清單）'});
if((el.type||'').toLowerCase()==='file')return JSON.stringify({ok:false,blocked:'file-chooser',error:'檔案上傳欄位必須交給使用者選檔'});
if(__sens(el))return JSON.stringify({ok:false,blocked:'sensitive-field',error:'這是密碼/付款欄位，CEO 不能填寫，必須交給使用者'});
var tag=el.tagName;var type=(el.type||'').toLowerCase();
try{el.focus();}catch(e){}
if(tag==='SELECT'){
  var matched=false;
  for(var i=0;i<el.options.length;i++){var o=el.options[i];
    if(o.value===value||String(o.text).trim()===value){el.selectedIndex=i;matched=true;break;}}
  if(!matched)return JSON.stringify({ok:false,error:'下拉選單裡沒有「'+value+'」這個選項'});
}else if(type==='checkbox'||type==='radio'){
  el.checked=!/^(false|0|no|否|不要|取消)$/i.test(value.trim());
}else if(tag==='INPUT'||tag==='TEXTAREA'||el.isContentEditable){
  if(el.isContentEditable&&tag!=='INPUT'&&tag!=='TEXTAREA'){el.textContent=value;}
  else{
    var proto=tag==='TEXTAREA'?window.HTMLTextAreaElement.prototype:window.HTMLInputElement.prototype;
    var desc=Object.getOwnPropertyDescriptor(proto,'value');
    if(desc&&desc.set)desc.set.call(el,value);else el.value=value;
  }
}else{
  return JSON.stringify({ok:false,error:'這個元素不是可填寫的欄位（'+tag.toLowerCase()+'）'});
}
try{el.dispatchEvent(new Event('input',{bubbles:true}));}catch(e){}
try{el.dispatchEvent(new Event('change',{bubbles:true}));}catch(e){}
try{el.dispatchEvent(new KeyboardEvent('keyup',{bubbles:true}));}catch(e){}
return JSON.stringify({ok:true,value:'[已遮蔽]',label:__txt(el)});
}catch(e){return JSON.stringify({ok:false,error:String(e&&e.message||e)});}})()`
  );
}

export function buildSubmitScript(opts: { elementId?: string; text?: string }): string {
  const id = JSON.stringify(String(opts.elementId || ''));
  const text = JSON.stringify(String(opts.text || ''));
  return (
    '(function(){try{' +
    PAGE_HELPERS +
    'var el=__find(' + id + ',' + text + ');' +
    `
var form=null;
if(el){form=el.form||(el.closest?el.closest('form'):null)||(el.tagName==='FORM'?el:null);}
if(!form&&document.forms.length===1)form=document.forms[0];
if(!form)return JSON.stringify({ok:false,error:'找不到要送出的表單（請用 elementId 指定表單裡的欄位或按鈕）'});
var fs=__formSens(form);
if(fs.hasPassword||fs.hasPayment)
  return JSON.stringify({ok:false,blocked:fs.hasPayment?'payment-form':'password-form',error:'這個表單含密碼/付款欄位，必須交給使用者親自送出'});
var btn=null;var els=form.elements||[];
for(var i=0;i<els.length;i++){if(__isSubmit(els[i])&&!els[i].disabled){btn=els[i];break;}}
if(btn){btn.click();return JSON.stringify({ok:true,via:'submit-button',label:__txt(btn)});}
if(form.requestSubmit){form.requestSubmit();return JSON.stringify({ok:true,via:'requestSubmit'});}
form.submit();
return JSON.stringify({ok:true,via:'form.submit'});
}catch(e){return JSON.stringify({ok:false,error:String(e&&e.message||e)});}})()`
  );
}

export function buildScrollScript(opts: { direction?: string; amount?: number; elementId?: string; text?: string }): string {
  const dir = String(opts.direction || 'down').toLowerCase();
  const amount = Number.isFinite(Number(opts.amount)) ? Math.max(0.1, Math.min(5, Number(opts.amount))) : 0.8;
  const id = JSON.stringify(String(opts.elementId || ''));
  const text = JSON.stringify(String(opts.text || ''));
  return (
    '(function(){try{' +
    PAGE_HELPERS +
    'var el=__find(' + id + ',' + text + ');' +
    `
if(el){el.scrollIntoView({block:'center'});}
else{
  var dy=Math.round(window.innerHeight*` + amount + `);
  if(` + JSON.stringify(dir) + `==='up')window.scrollBy(0,-dy);
  else if(` + JSON.stringify(dir) + `==='top')window.scrollTo(0,0);
  else if(` + JSON.stringify(dir) + `==='bottom')window.scrollTo(0,document.documentElement.scrollHeight);
  else window.scrollBy(0,dy);
}
return JSON.stringify({ok:true,scrollY:window.scrollY||0,scrollHeight:document.documentElement?document.documentElement.scrollHeight:0,innerHeight:window.innerHeight||0});
}catch(e){return JSON.stringify({ok:false,error:String(e&&e.message||e)});}})()`
  );
}

export const READY_STATE_SCRIPT =
  '(function(){try{return JSON.stringify({readyState:document.readyState,url:location.href,title:document.title||""});}catch(e){return JSON.stringify({readyState:"",error:String(e&&e.message||e)});}})()';

// ---------------------------------------------------------------------------
// 供應商註冊專用腳本（v0.50.67）：只由 providerScout 的受信任流程呼叫，
// 不開放給 browse_web 工具參數。填使用者自己的信箱＋系統產生的密碼；
// 付款欄位存在就回報 blocked，絕不填寫；captcha 由呼叫端偵測後交接使用者。
// ---------------------------------------------------------------------------

export function buildSignupFillScript(opts: { email: string; password: string; name?: string; expectedOrigin?: string }): string {
  const email = JSON.stringify(String(opts.email || ''));
  const password = JSON.stringify(String(opts.password || ''));
  const name = JSON.stringify(String(opts.name || ''));
  return (
    '(function(){try{' +
    PAGE_HELPERS +
    'var expectedOrigin=' + JSON.stringify(String(opts.expectedOrigin || '')) + ';if(expectedOrigin&&location.origin!==expectedOrigin)return JSON.stringify({ok:false,blocked:"origin-mismatch",error:"頁面已跳到不同網域，不填密碼"});' +
    'var email=' + email + ';var password=' + password + ';var displayName=' + name + ';' +
    `
function setVal(el,value){
  try{el.focus();}catch(e){}
  var proto=el.tagName==='TEXTAREA'?window.HTMLTextAreaElement.prototype:window.HTMLInputElement.prototype;
  var desc=Object.getOwnPropertyDescriptor(proto,'value');
  if(desc&&desc.set)desc.set.call(el,value);else el.value=value;
  try{el.dispatchEvent(new Event('input',{bubbles:true}));}catch(e){}
  try{el.dispatchEvent(new Event('change',{bubbles:true}));}catch(e){}
  try{el.dispatchEvent(new KeyboardEvent('keyup',{bubbles:true}));}catch(e){}
}
function hint(el){
  return ((el.type||'')+' '+(el.name||'')+' '+(el.id||'')+' '+(el.placeholder||'')+' '+(el.autocomplete||'')+' '+__txt(el)).toLowerCase();
}
var inputs=[].slice.call(document.querySelectorAll('input'));
var hasPayment=false;
for(var i=0;i<inputs.length;i++){
  var h=hint(inputs[i]);
  if(/card|cc-|payment|billing|信用卡/.test(h)&&inputs[i].type!=='hidden')hasPayment=true;
}
if(hasPayment)return JSON.stringify({ok:false,blocked:'payment-form',error:'註冊頁要求付款資料，依規則停止'});
var filled=[];
var emailEl=null,passwordEls=[],nameEl=null;
for(var j=0;j<inputs.length;j++){
  var el=inputs[j];var type=(el.type||'text').toLowerCase();var hh=hint(el);
  if(el.disabled||el.readOnly||type==='hidden')continue;
  if(type==='password'){passwordEls.push(el);continue;}
  if(!emailEl&&(type==='email'||/e-?mail|信箱|郵箱/.test(hh))){emailEl=el;continue;}
  if(!nameEl&&displayName&&/name|username|full.?name|姓名|名稱|使用者/.test(hh)&&type!=='checkbox'){nameEl=el;continue;}
  if(type==='checkbox'&&/agree|terms|privacy|accept|同意|條款/.test(hh)&&!el.checked){
    el.click();filled.push('terms');
  }
}
if(emailEl){setVal(emailEl,email);filled.push('email');}
if(nameEl){setVal(nameEl,displayName);filled.push('name');}
for(var k=0;k<passwordEls.length;k++){setVal(passwordEls[k],password);filled.push('password');}
return JSON.stringify({ok:filled.indexOf('email')>=0,filled:filled,hasPassword:passwordEls.length>0,
  error:filled.indexOf('email')>=0?'':'找不到信箱欄位（可能要用 Google/GitHub 登入）'});
}catch(e){return JSON.stringify({ok:false,error:String(e&&e.message||e)});}})()`
  );
}

export function buildSignupSubmitScript(): string {
  return (
    '(function(){try{' +
    PAGE_HELPERS +
    `
var els=[].slice.call(document.querySelectorAll('button,input[type=submit],a'));
var best=null,bestScore=-1;
for(var i=0;i<els.length;i++){
  var el=els[i];if(el.disabled)continue;
  var t=__txt(el).toLowerCase();var score=-1;
  if(/continue with|sign in with|log in with|google|github|apple|microsoft|facebook|oauth|sso/.test(t))continue;
  if(/sign\\s?up|create account|register|get started|join|註冊|建立帳號|開始使用/.test(t))score=10;
  else if(/continue|next|submit|下一步|繼續|送出/.test(t))score=5;
  if(__isSubmit(el))score+=3;
  if(score>bestScore){bestScore=score;best=el;}
}
if(!best||bestScore<0)return JSON.stringify({ok:false,error:'找不到註冊/送出按鈕'});
try{best.scrollIntoView({block:'center'});}catch(e){}
best.click();
return JSON.stringify({ok:true,clicked:__txt(best)});
}catch(e){return JSON.stringify({ok:false,error:String(e&&e.message||e)});}})()`
  );
}

export function buildFillCodeScript(code: string): string {
  const c = JSON.stringify(String(code || ''));
  return (
    '(function(){try{' +
    PAGE_HELPERS +
    'var code=' + c + ';' +
    `
function setVal(el,value){
  try{el.focus();}catch(e){}
  var proto=window.HTMLInputElement.prototype;
  var desc=Object.getOwnPropertyDescriptor(proto,'value');
  if(desc&&desc.set)desc.set.call(el,value);else el.value=value;
  try{el.dispatchEvent(new Event('input',{bubbles:true}));}catch(e){}
  try{el.dispatchEvent(new Event('change',{bubbles:true}));}catch(e){}
}
var inputs=[].slice.call(document.querySelectorAll('input')).filter(function(el){
  var type=(el.type||'text').toLowerCase();
  return !el.disabled&&type!=='hidden'&&type!=='password'&&type!=='email'&&type!=='checkbox';
});
var singles=inputs.filter(function(el){return (el.maxLength===1);});
if(singles.length>=code.length&&singles.length<=10){
  for(var i=0;i<code.length;i++)setVal(singles[i],code[i]);
  return JSON.stringify({ok:true,via:'digit-boxes'});
}
var target=null;
for(var j=0;j<inputs.length;j++){
  var h=((inputs[j].name||'')+' '+(inputs[j].id||'')+' '+(inputs[j].placeholder||'')+' '+__txt(inputs[j])).toLowerCase();
  if(/code|otp|verif|驗證/.test(h)){target=inputs[j];break;}
}
if(!target&&inputs.length===1)target=inputs[0];
if(!target)return JSON.stringify({ok:false,error:'找不到驗證碼欄位'});
setVal(target,code);
return JSON.stringify({ok:true,via:'single'});
}catch(e){return JSON.stringify({ok:false,error:String(e&&e.message||e)});}})()`
  );
}

export function buildCreateKeyClickScript(): string {
  return (
    '(function(){try{' +
    PAGE_HELPERS +
    `
var els=[].slice.call(document.querySelectorAll('button,a,input[type=button],input[type=submit]'));
var best=null,bestScore=-1;
for(var i=0;i<els.length;i++){
  var el=els[i];if(el.disabled)continue;
  var t=__txt(el).toLowerCase();var score=-1;
  if(/revoke|delete|remove|撤銷|刪除|移除/.test(t))continue;
  if(/create.*(api\\s?)?key|generate.*key|new key|建立.*金鑰|產生.*金鑰|新增.*key/.test(t))score=10;
  else if(/api\\s?keys?|金鑰/.test(t))score=5;
  if(score>bestScore){bestScore=score;best=el;}
}
if(!best||bestScore<0)return JSON.stringify({ok:false,error:'找不到建立 API key 的按鈕'});
try{best.scrollIntoView({block:'center'});}catch(e){}
best.click();
return JSON.stringify({ok:true,clicked:__txt(best),score:bestScore});
}catch(e){return JSON.stringify({ok:false,error:String(e&&e.message||e)});}})()`
  );
}


/** onboarding/個人檔案頁填寫（v0.50.72）：name/username/bio 合理填，選填跳過 */
export function buildOnboardingFillScript(opts: { name: string; username: string; bio: string }): string {
  const name = JSON.stringify(String(opts.name || ''));
  const username = JSON.stringify(String(opts.username || ''));
  const bio = JSON.stringify(String(opts.bio || ''));
  return (
    '(function(){try{' +
    PAGE_HELPERS +
    'var displayName=' + name + ';var username=' + username + ';var bio=' + bio + ';' +
    `
function setVal(el,value){
  if(!value||(el.value&&String(el.value).trim()))return false;
  try{el.focus();}catch(e){}
  var proto=el.tagName==='TEXTAREA'?window.HTMLTextAreaElement.prototype:window.HTMLInputElement.prototype;
  var desc=Object.getOwnPropertyDescriptor(proto,'value');
  if(desc&&desc.set)desc.set.call(el,value);else el.value=value;
  try{el.dispatchEvent(new Event('input',{bubbles:true}));}catch(e){}
  try{el.dispatchEvent(new Event('change',{bubbles:true}));}catch(e){}
  return true;
}
function hint(el){
  var label='';
  try{var lab=el.id?document.querySelector('label[for="'+el.id+'"]'):null;if(lab)label=lab.textContent||'';}catch(e){}
  return ((el.type||'')+' '+(el.name||'')+' '+(el.id||'')+' '+(el.placeholder||'')+' '+label+' '+__txt(el)).toLowerCase();
}
var filled=[];
var els=[].slice.call(document.querySelectorAll('input,textarea'));
for(var i=0;i<els.length;i++){
  var el=els[i];var type=(el.type||'text').toLowerCase();
  if(el.disabled||el.readOnly||type==='hidden'||type==='password'||type==='email'||type==='file'||type==='checkbox')continue;
  var h=hint(el);
  if(/user\s?name|handle|帳號|使用者名稱/.test(h)){if(setVal(el,username))filled.push('username');}
  else if(/\\bbio\\b|about|簡介|自我介紹/.test(h)){if(setVal(el,bio))filled.push('bio');}
  else if(/name|姓名|名稱|display/.test(h)){if(setVal(el,displayName))filled.push('name');}
}
return JSON.stringify({ok:true,filled:filled});
}catch(e){return JSON.stringify({ok:false,error:String(e&&e.message||e)});}})()`
  );
}

/** 點 Skip/Not now/Continue/Next（onboarding 選填步驟） */
export function buildOnboardingNextScript(): string {
  return (
    '(function(){try{' +
    PAGE_HELPERS +
    `
var els=[].slice.call(document.querySelectorAll('button,input[type=submit],a'));
var best=null,bestScore=-1;
for(var i=0;i<els.length;i++){
  var el=els[i];if(el.disabled)continue;
  var t=__txt(el).toLowerCase();var score=-1;
  if(/^(skip|skip for now|not now|later|跳過|稍後再說)$/.test(t.trim()))score=10;
  else if(/continue|next|finish|done|get started|下一步|繼續|完成|開始使用/.test(t))score=8;
  if(__isSubmit(el))score+=2;
  if(score>bestScore){bestScore=score;best=el;}
}
if(!best||bestScore<0)return JSON.stringify({ok:false,error:'找不到 Skip/Continue 按鈕'});
try{best.scrollIntoView({block:'center'});}catch(e){}
best.click();
return JSON.stringify({ok:true,clicked:__txt(best)});
}catch(e){return JSON.stringify({ok:false,error:String(e&&e.message||e)});}})()`
  );
}

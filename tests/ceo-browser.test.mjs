// CEO 瀏覽器（v0.50.65）runtime tests：純邏輯 + 注入腳本在 mock DOM 上實際執行。
// 跑法：node --experimental-transform-types tests/ceo-browser.test.mjs（Node 22+）
// 涵蓋：URL 驗證、DOM 萃取與元素編號、click/fill/submit 腳本、
// 登入牆／captcha 啟發式、密碼／付款表單偵測與阻擋、
// 以及 Cohere 兩顆模型（north-mini-code-1.0／command-a-plus-05-2026）用途標籤。
import assert from 'node:assert/strict';
import {
  buildClickScript,
  buildExtractScript,
  buildFillScript,
  buildScrollScript,
  buildSubmitScript,
  detectCaptcha,
  detectLoginWall,
  findElementByText,
  formatSnapshot,
  isSensitiveFieldMeta,
  parseScriptResult,
  sensitiveFormReason,
  snapshotFromRaw,
  validateBrowseUrl,
} from '../src/lib/ceoBrowserCore.ts';
import { purposesForModel } from '../src/lib/modelRouter.ts';

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log('ok -', name);
}

// ---- URL 驗證 ----
check('validateBrowseUrl 只允許 http/https', () => {
  assert.equal(validateBrowseUrl('https://example.com/a').ok, true);
  assert.equal(validateBrowseUrl('example.com/orders').url, 'https://example.com/orders');
  assert.equal(validateBrowseUrl('javascript:alert(1)').ok, false);
  assert.equal(validateBrowseUrl('file:///etc/passwd').ok, false);
  assert.equal(validateBrowseUrl('intent://scan').ok, false);
  assert.equal(validateBrowseUrl('https://user:pass@example.com/').ok, false);
  assert.equal(validateBrowseUrl('查訂單').ok, false);
  assert.equal(validateBrowseUrl('').ok, false);
});

// ---- 敏感欄位判定 ----
check('isSensitiveFieldMeta 密碼/付款', () => {
  assert.equal(isSensitiveFieldMeta({ type: 'password' }), true);
  assert.equal(isSensitiveFieldMeta({ type: 'text', autocomplete: 'cc-number' }), true);
  assert.equal(isSensitiveFieldMeta({ type: 'text', name: 'cardNumber' }), true);
  assert.equal(isSensitiveFieldMeta({ type: 'text', placeholder: '信用卡卡號' }), true);
  assert.equal(isSensitiveFieldMeta({ type: 'text', name: 'cvv' }), true);
  assert.equal(isSensitiveFieldMeta({ type: 'email', name: 'email' }), false);
  assert.equal(isSensitiveFieldMeta({ type: 'search', placeholder: '搜尋商品' }), false);
});

// ---- 登入牆 / captcha 啟發式 ----
function snap(patch) {
  return {
    url: 'https://example.com/', title: '', text: '', elements: [], forms: [],
    hasPassword: false, hasPayment: false, captcha: { detected: false, kind: '' },
    readyState: 'complete', scrollY: 0, scrollHeight: 1000, innerHeight: 800, ...patch,
  };
}
check('detectLoginWall', () => {
  // 登入頁：密碼欄 + login 網址 + 短內容 => 牆
  assert.equal(detectLoginWall(snap({
    url: 'https://example.com/login', title: '登入', text: '會員登入 忘記密碼', hasPassword: true,
  })).wall, true);
  // 首頁頁首有登入表單但內容豐富 => 不是牆
  assert.equal(detectLoginWall(snap({
    url: 'https://example.com/', title: '首頁', text: '新聞 '.repeat(500), hasPassword: true,
  })).wall, false);
  // 沒密碼欄 => 不是牆
  assert.equal(detectLoginWall(snap({ url: 'https://example.com/login', text: '登入' })).wall, false);
  // 內容被擋（短）+ 登入文字 => 牆
  assert.equal(detectLoginWall(snap({
    url: 'https://example.com/orders', title: '訂單', text: '請先登入', hasPassword: true,
  })).wall, true);
});
check('detectCaptcha', () => {
  assert.equal(detectCaptcha(snap({ captcha: { detected: true, kind: 'recaptcha' } })).detected, true);
  assert.equal(detectCaptcha(snap({ title: 'Just a moment...', text: 'Checking your browser' })).detected, true);
  assert.equal(detectCaptcha(snap({ title: '商品頁', text: '價格 100 元' })).detected, false);
});
check('sensitiveFormReason / findElementByText / formatSnapshot', () => {
  assert.equal(sensitiveFormReason({ hasPayment: true, hasPassword: true }), 'payment');
  assert.equal(sensitiveFormReason({ hasPayment: false, hasPassword: true }), 'password');
  assert.equal(sensitiveFormReason({ hasPayment: false, hasPassword: false }), null);
  const els = [
    { id: 'e1', tag: 'a', type: 'a', text: '訂單詳情', formIndex: -1 },
    { id: 'e2', tag: 'button', type: 'submit', text: '送出', formIndex: 0, formSensitive: true },
    { id: 'e3', tag: 'input', type: 'password', text: '', formIndex: 0, sensitive: true },
  ];
  assert.equal(findElementByText(els, '訂單').id, 'e1');
  assert.equal(findElementByText(els, '不存在'), null);
  const out = formatSnapshot(snap({ title: 'T', text: '內文', elements: els, hasPassword: true }));
  assert.match(out, /\[e1\] a「訂單詳情」/);
  assert.match(out, /敏感欄位，不可填/);
  assert.match(out, /密碼欄位/);
});
check('parseScriptResult 雙層 JSON', () => {
  assert.deepEqual(parseScriptResult(JSON.stringify(JSON.stringify({ ok: true }))), { ok: true });
  assert.equal(parseScriptResult('null'), null);
  assert.equal(parseScriptResult(null), null);
  const s = snapshotFromRaw(JSON.stringify(JSON.stringify({
    url: 'https://x.tw/', title: 'X', text: 'hi', elements: [], forms: [],
    hasPassword: false, hasPayment: false, captcha: { detected: false, kind: '' },
    readyState: 'complete', scrollY: 0, scrollHeight: 10, innerHeight: 10,
  })));
  assert.equal(s.title, 'X');
});

// ---- mock DOM：實際執行注入腳本 ----
class FakeEvent { constructor(type, opts) { this.type = type; this.bubbles = !!(opts && opts.bubbles); } }
class FakeEl {
  constructor(tag, props = {}) {
    this.tagName = tag.toUpperCase();
    this.type = props.type || '';
    this.innerText = props.text || '';
    this.value = props.value || '';
    this.name = props.name || '';
    this.id = props.id || '';
    this.placeholder = props.placeholder || '';
    this.href = props.href || '';
    this.disabled = !!props.disabled;
    this.checked = !!props.checked;
    this.form = props.form || null;
    this.options = props.options || [];
    this.selectedIndex = 0;
    this.attrs = { ...(props.attrs || {}) };
    if (props.autocomplete) this.attrs.autocomplete = props.autocomplete;
    this.clicked = false;
    this.events = [];
    this.isContentEditable = false;
  }
  getBoundingClientRect() { return { width: 100, height: 30 }; }
  getAttribute(k) { return this.attrs[k] ?? null; }
  setAttribute(k, v) { this.attrs[k] = v; }
  click() { this.clicked = true; }
  focus() {}
  scrollIntoView() {}
  dispatchEvent(e) { this.events.push(e.type); return true; }
  closest() { return this.form; }
}
function makePage({ elements, forms, url, title, bodyText }) {
  const byCeoId = () => {
    const map = {};
    for (const el of elements) if (el.attrs['data-ceo-id']) map[el.attrs['data-ceo-id']] = el;
    return map;
  };
  const document = {
    title, readyState: 'complete', forms,
    body: { innerText: bodyText },
    documentElement: { scrollHeight: 2000 },
    querySelectorAll(sel) {
      if (sel.includes('a[href]')) return elements;
      return [];
    },
    querySelector(sel) {
      const m = sel.match(/data-ceo-id="([^"]+)"/);
      if (m) return byCeoId()[m[1]] || null;
      return null; // main/article/captcha 都沒有
    },
  };
  const window = {
    innerHeight: 800, scrollY: 0,
    scrollBy(x, y) { this.scrollY += y; },
    scrollTo(x, y) { this.scrollY = y; },
    HTMLInputElement: class {}, HTMLTextAreaElement: class {},
  };
  // 原生 value setter 描述子（fill 腳本走這條）
  Object.defineProperty(window.HTMLInputElement.prototype, 'value', {
    get() { return this._v || ''; }, set(v) { this._v = v; },
  });
  Object.defineProperty(window.HTMLTextAreaElement.prototype, 'value', {
    get() { return this._v || ''; }, set(v) { this._v = v; },
  });
  const run = (script) => {
    const fn = new Function(
      'document', 'window', 'location', 'getComputedStyle', 'Event', 'KeyboardEvent',
      'return ' + script,
    );
    const raw = fn(document, window, { href: url }, () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
      FakeEvent, FakeEvent);
    return JSON.parse(raw);
  };
  return { run, window };
}

check('DOM 萃取：元素編號、敏感欄位不回值、表單旗標', () => {
  const loginForm = { action: 'https://example.com/login', method: 'post', elements: [] };
  const email = new FakeEl('input', { type: 'email', name: 'email', placeholder: 'Email', form: loginForm });
  const pw = new FakeEl('input', { type: 'password', name: 'password', value: 'secret123', form: loginForm });
  const submit = new FakeEl('button', { type: 'submit', text: '登入', form: loginForm });
  const link = new FakeEl('a', { text: '訂單詳情', href: 'https://example.com/orders/1' });
  const search = new FakeEl('input', { type: 'search', placeholder: '搜尋商品', value: '手機' });
  loginForm.elements = [email, pw, submit];
  const page = makePage({
    elements: [link, search, email, pw, submit], forms: [loginForm],
    url: 'https://example.com/', title: '首頁', bodyText: '歡迎來到商店\n熱門商品',
  });
  const snapOut = page.run(buildExtractScript());
  assert.equal(snapOut.title, '首頁');
  assert.equal(snapOut.hasPassword, true);
  assert.equal(snapOut.elements.length, 5);
  assert.deepEqual(snapOut.elements.map((e) => e.id), ['e1', 'e2', 'e3', 'e4', 'e5']);
  const pwEl = snapOut.elements.find((e) => e.type === 'password');
  assert.equal(pwEl.sensitive, true);
  assert.equal(pwEl.value, undefined); // 密碼值永遠不回傳
  assert.equal(snapOut.elements[1].value, '手機');
  assert.equal(snapOut.forms[0].hasPassword, true);
  assert.deepEqual(snapOut.forms[0].submitTexts, ['登入']);
  assert.equal(submit.attrs['data-ceo-id'], 'e5');

  // click by id / by text
  assert.equal(page.run(buildClickScript({ elementId: 'e1' })).ok, true);
  assert.equal(link.clicked, true);
  // 點登入送出按鈕（密碼表單）=> 擋下交接
  const blocked = page.run(buildClickScript({ elementId: 'e5' }));
  assert.equal(blocked.ok, false);
  assert.equal(blocked.blocked, 'password-form');
  // fill 一般欄位 ok、密碼欄位擋下
  const filled = page.run(buildFillScript({ elementId: 'e2', value: '耳機' }));
  assert.equal(filled.ok, true);
  assert.equal(search._v, '耳機');
  assert.ok(search.events.includes('input') && search.events.includes('change'));
  const fillPw = page.run(buildFillScript({ elementId: 'e4', value: 'x' }));
  assert.equal(fillPw.ok, false);
  assert.equal(fillPw.blocked, 'sensitive-field');
  // submit 密碼表單擋下
  const sub = page.run(buildSubmitScript({ elementId: 'e3' }));
  assert.equal(sub.ok, false);
  assert.equal(sub.blocked, 'password-form');
});

check('付款表單：偵測與送出阻擋；一般表單可送出', () => {
  const payForm = { action: 'https://shop.example.com/pay', method: 'post', elements: [] };
  const card = new FakeEl('input', { type: 'text', name: 'cardNumber', autocomplete: 'cc-number', value: '4242', form: payForm });
  const payBtn = new FakeEl('button', { type: 'submit', text: '確認付款', form: payForm });
  payForm.elements = [card, payBtn];
  const page = makePage({
    elements: [card, payBtn], forms: [payForm],
    url: 'https://shop.example.com/checkout', title: '結帳', bodyText: '結帳頁',
  });
  const snapOut = page.run(buildExtractScript());
  assert.equal(snapOut.hasPayment, true);
  assert.equal(snapOut.elements[0].sensitive, true);
  assert.equal(snapOut.elements[0].value, undefined); // 卡號不回傳
  assert.equal(page.run(buildSubmitScript({})).blocked, 'payment-form');
  assert.equal(page.run(buildClickScript({ text: '確認付款' })).blocked, 'payment-form');

  const okForm = { action: 'https://example.com/search', method: 'get', elements: [] };
  const q = new FakeEl('input', { type: 'search', name: 'q', form: okForm });
  const go = new FakeEl('button', { type: 'submit', text: '搜尋', form: okForm });
  okForm.elements = [q, go];
  const page2 = makePage({
    elements: [q, go], forms: [okForm],
    url: 'https://example.com/', title: '搜尋', bodyText: '搜尋頁',
  });
  page2.run(buildExtractScript());
  assert.equal(page2.run(buildFillScript({ text: '搜尋', value: 'test' })).ok, false); // text 找到的是按鈕不是欄位
  assert.equal(page2.run(buildFillScript({ elementId: 'e1', value: '手機' })).ok, true);
  const submitted = page2.run(buildSubmitScript({ elementId: 'e1' }));
  assert.equal(submitted.ok, true);
  assert.equal(go.clicked, true);
  const scrolled = page2.run(buildScrollScript({ direction: 'down', amount: 0.8 }));
  assert.equal(scrolled.ok, true);
  assert.equal(scrolled.scrollY, 640);
});

// ---- Cohere 兩顆模型用途（v0.50.65 核對）----
check('Cohere 用途以 model id 為準', () => {
  // 寫程式專家：north-mini-code-1.0 鎖死 coding，不論掛哪個 provider 條目
  assert.deepEqual(purposesForModel('cohereCode', 'north-mini-code-1.0', false), ['coding']);
  assert.deepEqual(purposesForModel('cohere', 'north-mini-code-1.0', false), ['coding']);
  assert.deepEqual(purposesForModel('custom', 'north-mini-code-1.0', false), ['coding']);
  // 一般模型：command-a-plus-05-2026 進 chat/general/planning/light/roundtable，不進 coding
  const cmd = purposesForModel('cohere', 'command-a-plus-05-2026', false);
  for (const t of ['chat', 'general', 'planning', 'light', 'roundtable']) assert.ok(cmd.includes(t), t);
  assert.ok(!cmd.includes('coding'));
  // command 填進 cohereCode 條目也照 model id 判定，不被 provider 鎖成 coding
  const cmd2 = purposesForModel('cohereCode', 'command-a-plus-05-2026', false);
  assert.ok(cmd2.includes('general') && cmd2.includes('planning') && !cmd2.includes('coding'));
  // 舊 fallback 型號 command-a-03-2025 同家族
  assert.ok(purposesForModel('cohere', 'command-a-03-2025', false).includes('planning'));
  // 沒填模型名稱：cohereCode 條目預設 north-mini-code，維持 coding
  assert.deepEqual(purposesForModel('cohereCode', '', false), ['coding']);
});

console.log('\n全部通過：' + passed + ' 組');

// v0.50.101 付費/預付牆
{
  const { detectPaymentWall, isBillingClickText, buildClickScript } = await import('../src/lib/ceoBrowserCore.ts');
  const shot = 'You have one or more billing accounts that are required to switch to prepay. Switch now to avoid service interruption. Go to Billing API Keys Create API key Billing tier Set up prepay Tier 1';
  const w = detectPaymentWall(shot);
  assert(w.wall && w.kind === 'prepay', 'AI Studio prepay banner detected');
  assert(/需要付費\/預付/.test(w.message) && /不用你處理/.test(w.message), 'clear Chinese payment message');
  assert(detectPaymentWall('Add a payment method to continue').wall, 'payment method wall');
  assert(detectPaymentWall('Credit card required to start').wall, 'credit card wall');
  assert(!detectPaymentWall('Free tier, no credit card required. Billing FAQ').wall, 'no-credit-card negation not wall');
  assert(isBillingClickText('Go to Billing') && isBillingClickText('Set up prepay') && !isBillingClickText('Create API key'), 'billing click detection');
  assert(buildClickScript({text:'Go to Billing'}).includes('payment-wall'), 'click script blocks billing');
  console.log('payment-wall ok');
}

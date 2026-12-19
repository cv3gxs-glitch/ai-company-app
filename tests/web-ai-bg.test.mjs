// 網頁版 AI 背景執行（v0.50.96）：登入／驗證牆分類、handoff 解析、電池引導。
// 跑法：node --experimental-transform-types tests/web-ai-bg.test.mjs
import assert from 'node:assert/strict';
import {
  batteryGuidanceState,
  classifyWebAiBlock,
  parseWebAiHandoff,
} from '../src/lib/webAiBgCore.ts';

let passed = 0;
function check(name, fn) { fn(); passed += 1; console.log('ok -', name); }

check('登入牆網址分類為 login', () => {
  assert.equal(classifyWebAiBlock('https://accounts.google.com/signin/v2/identifier', ''), 'login');
  assert.equal(classifyWebAiBlock('https://auth.openai.com/log-in', ''), 'login');
  assert.equal(classifyWebAiBlock('https://chatgpt.com/auth/login', ''), 'login');
});

check('驗證牆網址與字樣分類為 captcha', () => {
  assert.equal(classifyWebAiBlock('https://challenges.cloudflare.com/turnstile', ''), 'captcha');
  assert.equal(classifyWebAiBlock('https://chatgpt.com/', 'Please verify you are human'), 'captcha');
  assert.equal(classifyWebAiBlock('https://gemini.google.com/app', '請確認您是人類'), 'captcha');
});

check('正常對話頁不誤判（回答提到登入也不算）', () => {
  assert.equal(classifyWebAiBlock('https://chatgpt.com/c/abc', '登入功能的做法是…'), null);
  assert.equal(classifyWebAiBlock('https://gemini.google.com/app/xyz', '這是回答內容'), null);
  assert.equal(classifyWebAiBlock('', ''), null);
});

check('handoff 錯誤解析', () => {
  assert.deepEqual(parseWebAiHandoff('handoff:login:ChatGPT 需要重新登入'),
    { reason: 'login', message: 'ChatGPT 需要重新登入' });
  assert.deepEqual(parseWebAiHandoff('handoff:captcha:Gemini 需要完成驗證'),
    { reason: 'captcha', message: 'Gemini 需要完成驗證' });
  assert.equal(parseWebAiHandoff('等太久沒有回答'), null);
  assert.equal(parseWebAiHandoff(undefined), null);
  assert.equal(parseWebAiHandoff('handoff:other:x'), null);
});

check('電池白名單引導狀態', () => {
  assert.equal(batteryGuidanceState(true), 'allowed');
  assert.equal(batteryGuidanceState(false), 'restricted');
  assert.equal(batteryGuidanceState(null), 'unknown');
  assert.equal(batteryGuidanceState(undefined), 'unknown');
});

console.log(`\n${passed} passed`);

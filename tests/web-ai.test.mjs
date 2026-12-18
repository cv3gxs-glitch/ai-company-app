// ask_web_ai（v0.50.87）：速度 vs 品質決策、硬觸發、統計/冷卻、祕密遮蔽。
// 跑法：node --experimental-transform-types tests/web-ai.test.mjs
import assert from 'node:assert/strict';
import {
  decideWebAi, emptyWebAiStats, recordWebAiResult, pickWebAiSite, sanitizeWebAiPrompt,
} from '../src/lib/webAiCore.ts';

let passed = 0;
function check(name, fn) { fn(); passed += 1; console.log('ok -', name); }
const base = {
  trigger: 'quality', difficulty: 'hard', promptChars: 2000, apiHealth: 0.85,
  preference: 'balanced', stats: emptyWebAiStats(), site: 'auto',
  now: 1000000, usedThisTask: 0, enabled: true,
};

check('硬觸發必問（速度模式也問）', () => {
  for (const trigger of ['explicit', 'api_down', 'verifier_unresolved']) {
    const d = decideWebAi({ ...base, trigger, difficulty: 'simple', preference: 'speed' });
    assert.equal(d.invoke, true, trigger);
  }
});

check('簡單題永遠不問', () => {
  assert.equal(decideWebAi({ ...base, difficulty: 'simple', preference: 'quality' }).invoke, false);
});

check('難題+均衡值得問；一般題+均衡不問', () => {
  assert.equal(decideWebAi(base).invoke, true); // hard40+中長10=50 >= 50
  assert.equal(decideWebAi({ ...base, difficulty: 'normal', promptChars: 500 }).invoke, false);
});

check('品質偏好門檻低、速度偏好幾乎不問', () => {
  const normal = { ...base, difficulty: 'normal', promptChars: 2000 }; // 15+10=25
  assert.equal(decideWebAi({ ...normal, preference: 'quality' }).invoke, false); // 25<30
  assert.equal(decideWebAi({ ...normal, preference: 'quality', trigger: 'second_opinion' }).invoke, true); // +15=40>=30
  assert.equal(decideWebAi({ ...base, preference: 'speed' }).invoke, false); // 50<85
  assert.equal(decideWebAi({ ...base, preference: 'speed', apiHealth: 0.2, verifierDisagreement: true }).invoke, true); // 40+10+25+25=100
});

check('API 健康差/驗證分歧加分', () => {
  const d = decideWebAi({ ...base, difficulty: 'normal', promptChars: 500, apiHealth: 0.3, verifierDisagreement: true });
  assert.equal(d.invoke, true); // 15+25+25=65>=50
});

check('每任務上限 2 次、關閉設定不問', () => {
  assert.equal(decideWebAi({ ...base, usedThisTask: 2 }).invoke, false);
  assert.equal(decideWebAi({ ...base, trigger: 'explicit', enabled: false }).invoke, false);
});

check('統計 EMA/成功率/失敗冷卻與選站', () => {
  let st = emptyWebAiStats();
  st = recordWebAiResult(st, 'chatgpt', true, 90000, 1000);
  assert.equal(st.chatgpt.latencyEmaMs, 90000);
  st = recordWebAiResult(st, 'chatgpt', true, 60000, 2000);
  assert.equal(Math.round(st.chatgpt.latencyEmaMs), 81000);
  st = recordWebAiResult(st, 'chatgpt', false, 5000, 3000);
  assert.ok(st.chatgpt.cooldownUntil > 3000);
  assert.equal(pickWebAiSite(st, 'auto', 4000), 'gemini'); // chatgpt 冷卻中改選 gemini
  assert.equal(pickWebAiSite(st, 'chatgpt', 4000), null);
  const d = decideWebAi({ ...base, stats: st, site: 'chatgpt', now: 4000, trigger: 'explicit' });
  assert.equal(d.invoke, false); // 指定站冷卻中不硬送
});

check('預估延遲越長門檻越高', () => {
  let st = emptyWebAiStats();
  st = recordWebAiResult(st, 'chatgpt', true, 180000, 1000);
  st = recordWebAiResult(st, 'gemini', true, 180000, 1000);
  const d = decideWebAi({ ...base, stats: st });
  assert.ok(d.threshold > 50);
  assert.equal(d.invoke, false); // 50 分 < 50+60
});

check('祕密遮蔽與擋下', () => {
  const r = sanitizeWebAiPrompt('key is sk-abcdefgh12345678 and token=abc123xyz 請分析');
  assert.equal(r.masked, 2);
  assert.ok(!r.text.includes('sk-abcdefgh'));
  assert.equal(r.blocked, false);
  const many = sanitizeWebAiPrompt(Array(6).fill('token=abc123xyz').join(' '));
  assert.equal(many.blocked, true);
  assert.equal(sanitizeWebAiPrompt('一般問題，沒有憑證').masked, 0);
});

console.log(`\n${passed} passed`);

// 菁英名單制（v0.50.85）：每家≤6 主力、變體合併、跨家同模型留 2 家、備援 fallback。
// 跑法：node --experimental-transform-types tests/elite-roster.test.mjs
import assert from 'node:assert/strict';
import { applyEliteRoster, baseModelKey } from '../src/lib/eliteRosterCore.ts';
import { rankCandidates } from '../src/lib/modelRouter.ts';

let passed = 0;
function check(name, fn) { fn(); passed += 1; console.log('ok -', name); }
const entry = (id, provider, model, extra = {}) => ({
  id, label: provider, provider, model, baseUrl: 'https://x', apiKey: 't', createdAt: 1, autoManaged: true, ...extra,
});

check('baseModelKey：變體/org/:free/日期合併', () => {
  assert.equal(baseModelKey('meta-llama/llama-3.3-70b-instruct'), 'llama-3.3-70b');
  assert.equal(baseModelKey('llama-3.3-70b-versatile'), 'llama-3.3-70b');
  assert.equal(baseModelKey('@cf/meta/llama-3.3-70b-instruct-fp8'), 'llama-3.3-70b');
  assert.equal(baseModelKey('qwen/qwen3-32b:free'), 'qwen3-32b');
  assert.notEqual(baseModelKey('llama-3.1-70b'), baseModelKey('llama-3.3-70b'));
});

check('每家上限 6 主力、其餘備援', () => {
  const models = ['alpha-235b','bravo-120b','charlie-70b','delta-32b','echo-24b','foxtrot-14b','golf-8b','hotel-7b','india-3b','juliet-1b'];
  const keys = models.map((m, i) => entry('k' + i, 'nvidia', 'nvidia/' + m));
  const r = applyEliteRoster(keys);
  assert.equal(r.active, 6);
  assert.equal(r.reserve, 4);
});

check('用途覆蓋：coding/vision 專家不被一般模型擠掉', () => {
  const keys = [
    entry('a', 'cohere', 'command-a-plus-05-2026'),
    entry('b', 'cohere', 'command-r-plus-08-2024'),
    entry('c', 'cohere', 'command-r-08-2024'),
    entry('d', 'cohere', 'command-a-vision-07-2025', { vision: true }),
    entry('e', 'cohere', 'north-mini-code-1.0'),
    entry('f', 'cohere', 'c4ai-aya-expanse-32b'),
    entry('g', 'cohere', 'command-light'),
    entry('h', 'cohere', 'command-nightly'),
  ];
  const r = applyEliteRoster(keys);
  const active = r.keys.filter((k) => k.roster === 'active').map((k) => k.model);
  assert.ok(active.includes('north-mini-code-1.0'), active.join(','));
  assert.ok(active.includes('command-a-vision-07-2025'), active.join(','));
  assert.ok(r.active <= 6);
});

check('同基礎模型跨供應商只留 2 家', () => {
  const keys = [
    entry('1', 'groq', 'llama-3.3-70b-versatile'),
    entry('2', 'cloudflare', '@cf/meta/llama-3.3-70b-instruct-fp8'),
    entry('3', 'nvidia', 'meta/llama-3.3-70b-instruct'),
    entry('4', 'openrouter', 'meta-llama/llama-3.3-70b-instruct:free'),
  ];
  const stats = new Map([
    ['1', { successRate: 1, samples: 10, avgLatencyMs: 800 }],
    ['2', { successRate: 0.9, samples: 10, avgLatencyMs: 1500 }],
    ['3', { successRate: 0.5, samples: 10, avgLatencyMs: 3000 }],
    ['4', { successRate: 0.4, samples: 10, avgLatencyMs: 4000 }],
  ]);
  const r = applyEliteRoster(keys, new Set(), stats);
  assert.equal(r.active, 2);
  assert.equal(r.reserve, 2);
  assert.deepEqual(r.keys.filter((k) => k.roster === 'active').map((k) => k.id).sort(), ['1', '2']);
});

check('手動/釘選永遠主力、不受上限', () => {
  const keys = Array.from({ length: 8 }, (_, i) => entry('k' + i, 'groq', ['alpha','bravo','charlie','delta','echo','foxtrot','golf','hotel'][i] + '-70b'));
  keys[7].manualModel = true;
  const r = applyEliteRoster(keys, new Set(['k6']));
  assert.equal(r.keys.find((k) => k.id === 'k7').roster, 'active');
  assert.equal(r.keys.find((k) => k.id === 'k6').roster, 'active');
});

check('付費隔離不參與名單、冪等', () => {
  const keys = [entry('1', 'groq', 'a-70b'), entry('2', 'groq', 'b-70b', { paidIsolated: true })];
  const r1 = applyEliteRoster(keys);
  assert.equal(r1.paid, 1);
  assert.equal(r1.keys.find((k) => k.id === '2').roster, undefined);
  const r2 = applyEliteRoster(r1.keys);
  assert.deepEqual(r2.keys, r1.keys);
});

check('挑戰者：贏不過現任進備援、用途空缺才進主力', () => {
  const incumbents = Array.from({ length: 6 }, (_, i) =>
    entry('i' + i, 'nvidia', ['alpha','bravo','charlie','delta','echo','foxtrot'][i] + '-120b'));
  const stats = new Map(incumbents.map((k) => [k.id, { successRate: 1, samples: 10, avgLatencyMs: 1000 }]));
  const weak = entry('new', 'nvidia', 'weak-new-3b', { quarantine: true });
  const r = applyEliteRoster([...incumbents, weak], new Set(), stats);
  assert.equal(r.keys.find((k) => k.id === 'new').roster, 'reserve');
  // 用途空缺：只有一般模型時 coding 挑戰者進主力
  const r2 = applyEliteRoster([
    entry('g', 'cohere', 'command-a-plus-05-2026'),
    entry('c', 'cohere', 'north-mini-code-1.0', { quarantine: true }),
  ]);
  assert.equal(r2.keys.find((k) => k.id === 'c').roster, 'active');
});

check('路由：備援主力可用時不排、全冷卻時 fallback', () => {
  const active = { id: 'a', provider: 'groq', model: 'llama-3.3-70b', stats: { samples: 3, avgLatencyMs: 1000, successRate: 1 } };
  const reserve = { id: 'r', provider: 'nvidia', model: 'nemotron-70b', reserve: true, stats: { samples: 3, avgLatencyMs: 500, successRate: 1 } };
  let ranked = rankCandidates([reserve, active], { kind: 'chat' });
  assert.equal(ranked[0].candidate.id, 'a');
  assert.equal(ranked.find((x) => x.candidate.id === 'r').eligible, false);
  const cooled = { ...active, stats: { ...active.stats, cooldownUntil: Date.now() + 60000 } };
  ranked = rankCandidates([reserve, cooled], { kind: 'chat' });
  assert.equal(ranked.find((x) => x.candidate.id === 'r').eligible, true);
});

check('保證名額 v0.50.111：sim pass＋先驗≥78 一般模型必定主力，擠掉最低分非保護者', () => {
  // 5 顆手動保護＋1 顆弱主力占滿 6 名額，deepseek-flash 本來進不了
  const protectedModels = ['alpha-120b', 'bravo-120b', 'charlie-120b', 'delta-120b', 'echo-120b'];
  const keys = [
    ...protectedModels.map((m, i) => entry('p' + i, 'openrouter', 'x/' + m, { manualModel: true })),
    entry('weak', 'openrouter', 'meta-llama/llama-3.3-70b-instruct'),
    entry('flash', 'openrouter', 'deepseek/deepseek-v4-flash'),
  ];
  const gateOf = () => 'active';
  const simStatusOf = (k) => (k.id === 'flash' ? 'pass' : 'none');
  // 弱模型靠實測統計墊高名單分、占走最後名額，flash 本來被擠到備援
  const stats = new Map([['weak', { successRate: 1, samples: 10, avgLatencyMs: 500, healthScore: 100 }]]);
  const r = applyEliteRoster(keys, new Set(), stats, { gateOf, simStatusOf });
  assert.equal(r.keys.find((k) => k.id === 'flash').roster, 'active', JSON.stringify(r.keys.map((k) => [k.id, k.roster, k.rosterReason])));
  assert.equal(r.keys.find((k) => k.id === 'weak').roster, 'reserve');
  assert.match(r.keys.find((k) => k.id === 'weak').rosterReason, /保證主力/);
  assert.equal(r.active, 6); // cap 6 不破
  for (let i = 0; i < 5; i++) assert.equal(r.keys.find((k) => k.id === 'p' + i).roster, 'active');
});

check('保證名額門檻：sim 未 pass 或先驗 <78 不保證（gemini-flash-lite 68 不擠人）', () => {
  const protectedModels = ['alpha-120b', 'bravo-120b', 'charlie-120b', 'delta-120b', 'echo-120b', 'foxtrot-120b'];
  const mk = (extra) => [
    ...protectedModels.map((m, i) => entry('p' + i, 'openrouter', 'x/' + m, { manualModel: true })),
    entry('cand', 'openrouter', extra.model),
  ];
  const gateOf = () => 'active';
  // 先驗 80 但 sim fail：不保證
  let r = applyEliteRoster(mk({ model: 'deepseek/deepseek-v4-flash' }), new Set(), new Map(),
    { gateOf, simStatusOf: () => 'fail' });
  assert.equal(r.keys.find((k) => k.id === 'cand').roster, 'reserve');
  // sim pass 但先驗 68：不保證
  r = applyEliteRoster(mk({ model: 'google/gemini-2.5-flash-lite' }), new Set(), new Map(),
    { gateOf, simStatusOf: () => 'pass' });
  assert.equal(r.keys.find((k) => k.id === 'cand').roster, 'reserve');
  assert.equal(r.active, 6);
  // sim pass＋先驗 80 但同家 6 顆全保護、無非保護者可擠：保護與 cap 優先
  r = applyEliteRoster(mk({ model: 'deepseek/deepseek-v4-flash' }), new Set(), new Map(),
    { gateOf, simStatusOf: () => 'pass' });
  assert.equal(r.keys.find((k) => k.id === 'cand').roster, 'reserve');
  assert.equal(r.active, 6);
  for (let i = 0; i < 6; i++) assert.equal(r.keys.find((k) => k.id === 'p' + i).roster, 'active');
});

console.log(`\n${passed} passed`);

// 大腦清單跟著驗證結果走（v0.50.100）：fixture 鏡像使用者截圖
// （CF gpt-oss-20b 71 分排第一、command-r 舊世代當大腦、Groq 120b/20b）。
// 跑法：node --experimental-transform-types tests/brain-tier.test.mjs
import assert from 'node:assert/strict';
import { classifyBrainTiers, classifyBrainTier } from '../src/lib/brainTierCore.ts';

let passed = 0;
function check(name, fn) { fn(); passed += 1; console.log('ok -', name); }
const key = (id, provider, model, extra = {}) => ({ id, provider, model, roster: 'active', ...extra });
const verified = () => ({ verifyStatus: 'verified', verifyGate: 'active' });

const screenshot = [
  key('cf20', 'cloudflare', '@cf/openai/gpt-oss-20b'),
  key('cf120', 'cloudflare', '@cf/openai/gpt-oss-120b'),
  key('cr', 'cohere', 'command-r-08-2024'),
  key('crp', 'cohere', 'command-r-plus-08-2024'),
  key('ca', 'cohere', 'command-a-03-2025'),
  key('g120', 'groq', 'openai/gpt-oss-120b'),
  key('g20', 'groq', 'openai/gpt-oss-20b'),
];
const health = { cf20: 95, cf120: 80, cr: 75, crp: 75, ca: 70, g120: 85, g20: 90 };
const verdicts = classifyBrainTiers(screenshot, {
  evidenceOf: (k) => ({ ...verified(), healthScore: health[k.id] }),
});

check('120b 排在 20b 前面（參數規模入分、小模型封頂）', () => {
  assert.ok(verdicts.get('cf120').score > verdicts.get('cf20').score, JSON.stringify([...verdicts.values()]));
  assert.ok(verdicts.get('cf20').score <= 60);
  assert.ok(verdicts.get('g120').score > verdicts.get('g20').score);
});
check('command-a 在場時 command-r 舊世代不當大腦', () => {
  assert.equal(verdicts.get('ca').tier, 'brain');
  assert.equal(verdicts.get('cr').tier, 'worker');
  assert.equal(verdicts.get('cr').reason, 'older-series');
  assert.equal(verdicts.get('crp').tier, 'worker');
});
check('備援庫不當大腦', () => {
  const v = classifyBrainTier({ id: 'x', provider: 'groq', model: 'openai/gpt-oss-120b', roster: 'reserve', ...verified() });
  assert.equal(v.tier, 'worker');
  assert.equal(v.reason, 'reserve');
});
check('未驗證不當大腦', () => {
  const v = classifyBrainTier({ id: 'x', provider: 'cohere', model: 'command-a-03-2025', roster: 'active', verifyStatus: 'unverified', verifyGate: 'reserve' });
  assert.equal(v.tier, 'worker');
  assert.equal(v.reason, 'unverified');
});
check('同系列舊版降工人（llama-3.1 vs 3.3 70b）', () => {
  const vs = classifyBrainTiers([
    key('old', 'groq', 'llama-3.1-70b-versatile'),
    key('new', 'groq', 'llama-3.3-70b-versatile'),
  ], { evidenceOf: verified });
  assert.equal(vs.get('new').tier, 'brain');
  assert.equal(vs.get('old').tier, 'worker');
  assert.equal(vs.get('old').reason, 'older-series');
});
check('同基礎模型跨供應商大腦只留最佳 2 家', () => {
  const vs = classifyBrainTiers([
    key('a', 'cloudflare', '@cf/openai/gpt-oss-120b'),
    key('b', 'groq', 'openai/gpt-oss-120b'),
    key('c', 'openrouter', 'openai/gpt-oss-120b'),
  ], { evidenceOf: (k) => ({ ...verified(), healthScore: { a: 90, b: 80, c: 50 }[k.id] }) });
  const brains = [...vs.values()].filter((v) => v.tier === 'brain');
  assert.equal(brains.length, 2, JSON.stringify([...vs.values()]));
  assert.equal(vs.get('c').reason, 'duplicate');
});
check('小模型 exceptional 證據可放寬封頂但仍不超大模型', () => {
  const v = classifyBrainTier({ id: 'x', provider: 'cloudflare', model: '@cf/openai/gpt-oss-20b', roster: 'active', healthScore: 95, successCount: 20, failureCount: 2, ...verified() });
  assert.ok(v.score <= 66 && v.score > 60, String(v.score));
});
check('釘選可覆蓋備援/舊系列，付費不可', () => {
  const vs = classifyBrainTiers([key('cr', 'cohere', 'command-r-08-2024'), key('ca', 'cohere', 'command-a-03-2025')],
    { pinnedIds: ['cr'], evidenceOf: verified });
  assert.equal(vs.get('cr').tier, 'brain');
  const paid = classifyBrainTier({ id: 'p', provider: 'cohere', model: 'command-a-03-2025', paidIsolated: true, manualPinned: true, ...verified() });
  assert.equal(paid.tier, 'worker');
});

console.log(`brain-tier: ${passed} passed`);

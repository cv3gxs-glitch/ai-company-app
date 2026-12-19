// 付費模型隔離（v0.50.83）：非免費直接隔離不試用。
// 跑法：node --experimental-transform-types tests/paid-models.test.mjs
import assert from 'node:assert/strict';
import { classifyDiscoveredModel, isPaymentErrorText, shouldIsolateFromHistory } from '../src/lib/paidModelCore.ts';
import { mergeDiscovered } from '../src/lib/modelSyncCore.ts';
import { rankCandidates } from '../src/lib/modelRouter.ts';

let passed = 0;
function check(name, fn) { fn(); passed += 1; console.log('ok -', name); }

check('價格大於 0 直接付費', () => {
  assert.equal(classifyDiscoveredModel('openrouter', 'a/b', false).verdict, 'paid');
  assert.equal(classifyDiscoveredModel('openrouter', 'a/b:free', true).verdict, 'free');
  assert.equal(classifyDiscoveredModel('openrouter', 'a/b').verdict, 'paid');
});
check('無免費層供應商付費、免費層供應商免費', () => {
  assert.equal(classifyDiscoveredModel('openai', 'gpt-x').verdict, 'paid');
  assert.equal(classifyDiscoveredModel('anthropic', 'claude-x').verdict, 'paid');
  assert.equal(classifyDiscoveredModel('groq', 'llama-x').verdict, 'free');
  assert.equal(classifyDiscoveredModel('nvidia', 'nvidia/nemotron-x').verdict, 'free');
});
check('Gemini 只 flash 免費、custom 未知隔離', () => {
  assert.equal(classifyDiscoveredModel('gemini', 'gemini-3-flash').verdict, 'free');
  assert.equal(classifyDiscoveredModel('gemini', 'gemini-3-pro').verdict, 'paid');
  assert.equal(classifyDiscoveredModel('custom', 'some-model').verdict, 'unknown');
  assert.equal(classifyDiscoveredModel('custom', 'some-model:free').verdict, 'free');
});
check('付費錯誤判定', () => {
  assert.equal(isPaymentErrorText('HTTP 402', 402), true);
  assert.equal(isPaymentErrorText('insufficient balance'), true);
  assert.equal(isPaymentErrorText('餘額不足'), true);
  assert.equal(isPaymentErrorText('rate limit exceeded', 429), false);
  assert.equal(isPaymentErrorText('quota exceeded', 429), false);
});
check('歷史清理判定', () => {
  assert.equal(shouldIsolateFromHistory({ successCount: 0, failureCount: 2, lastError: 'insufficient credit' }), true);
  assert.equal(shouldIsolateFromHistory({ successCount: 1, failureCount: 2, lastError: 'insufficient credit' }), false);
  assert.equal(shouldIsolateFromHistory({ successCount: 0, failureCount: 2, lastError: 'timeout' }), false);
});

const src = { id: 'k1', label: 'OpenRouter', provider: 'openrouter', model: 'a/b:free', baseUrl: 'https://openrouter.ai/api/v1', apiKey: 't', createdAt: 1 };
check('merge：付費新模型隔離不試用、免費才加入試用', () => {
  const r = mergeDiscovered([src], src, [
    { id: 'a/b:free', free: true },
    { id: 'c/paid-model', free: false },
    { id: 'd/free-model:free', free: true },
  ], 1000);
  const paid = r.keys.find((k) => k.model === 'c/paid-model');
  assert.equal(paid.paidIsolated, true);
  assert.equal(paid.quarantine, undefined);
  assert.deepEqual(r.paidIsolated, ['c/paid-model']);
  const free = r.keys.find((k) => k.model === 'd/free-model:free');
  assert.equal(free.quarantine, true);
  assert.equal(free.paidIsolated, undefined);
});
check('merge：既有付費條目隔離、手動付費也隔離不試用（v0.50.88）', () => {
  const existing = { ...src, id: 'k2', model: 'c/paid-model', autoManaged: true };
  const manual = { ...src, id: 'k3', model: 'e/paid2', manualModel: true };
  const r = mergeDiscovered([src, existing, manual], src, [
    { id: 'a/b:free', free: true }, { id: 'c/paid-model', free: false }, { id: 'e/paid2', free: false },
  ], 1000);
  assert.equal(r.keys.find((k) => k.id === 'k2').paidIsolated, true);
  const m = r.keys.find((k) => k.id === 'k3');
  assert.equal(m.paidIsolated, true);
  assert.equal(m.paidWarning, undefined);
});
check('router：付費隔離不自動路由', () => {
  const ranked = rankCandidates([
    { id: 'paid', provider: 'openai', model: 'gpt-x', paidIsolated: true, priority: 0 },
    { id: 'free', provider: 'groq', model: 'llama-x', priority: 1 },
  ], { kind: 'general' }, { ordering: 'priority' });
  assert.equal(ranked[0].candidate.id, 'free');
  assert.equal(ranked.find((r) => r.candidate.id === 'paid').eligible, false);
});

console.log(`\n${passed} passed`);

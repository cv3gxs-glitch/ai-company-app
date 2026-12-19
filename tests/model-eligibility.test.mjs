// 模型清單單一真相（v0.50.102）：進口閘門＋單一資格集合＋垃圾遷移。
// 截圖 fixture：同步新增 42 顆含 nv-embedqa、健康探測含專家、
// 寫程式選單含翻譯/aya/vision、Groq gpt-oss-120b 被標付費隔離、名稱重複。
import assert from 'node:assert/strict';
import { intakeVerdict, eligibleGeneralKeys, eligibleKeysForPurpose, pruneIneligibleEntries, modelDisplayLabel } from '../src/lib/modelEligibilityCore.ts';
import { mergeDiscovered } from '../src/lib/modelSyncCore.ts';
import { modalityForModel } from '../src/lib/modelSeriesCore.ts';
import { purposesForModel } from '../src/lib/modelRouter.ts';

let passed = 0;
function check(name, fn) { fn(); passed += 1; console.log('ok -', name); }

check('embedding 名稱漏判修復：nv-embedqa 是 embedding、用途空', () => {
  assert.equal(modalityForModel('nvidia/llama-3.2-nv-embedqa-1b-v1'), 'embedding');
  assert.deepEqual(purposesForModel('nvidia', 'nvidia/llama-3.2-nv-embedqa-1b-v1'), []);
});

check('進口閘門：只加免費文字，付費/未知/非文字/不相容略過', () => {
  assert.equal(intakeVerdict('nvidia', 'nvidia/llama-3.2-nv-embedqa-1b-v1').reason, 'non-text');
  assert.equal(intakeVerdict('nvidia', 'nvidia/nemotron-3-ultra-550b-a55b').reason, 'paid'); // ultra 推定付費（v0.50.103）
  assert.equal(intakeVerdict('openai', 'gpt-5.2').reason, 'paid');
  assert.equal(intakeVerdict('custom', 'some-model').reason, 'unknown-free');
  assert.equal(intakeVerdict('agnes', 'agnes-sys1-1.0').reason, 'incompatible');
  assert.equal(intakeVerdict('cohere', 'north-mini-code-1.0').specialist, 'coding');
  assert.equal(intakeVerdict('cohere', 'north-small-translate-1.0').specialist, 'light');
});

const nvSrc = { id: 'nv', label: 'NVIDIA', provider: 'nvidia', model: 'nvidia/nemotron-3.5-lightning-30b-a3b', baseUrl: 'https://integrate.api.nvidia.com/v1', apiKey: 't', createdAt: 1 };
check('同步截圖 fixture：embedqa 不加、免費文字才加、略過有原因', () => {
  const r = mergeDiscovered([nvSrc], nvSrc, [
    { id: 'nvidia/nemotron-3.5-lightning-30b-a3b' },
    { id: 'nvidia/llama-3.2-nv-embedqa-1b-v1' },
    { id: 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning' },
    { id: 'nvidia/nemotron-3-ultra-550b-a55b' },
  ], 1000);
  assert.ok(!r.keys.some((k) => k.model.includes('embedqa')));
  assert.deepEqual(r.skipped.map((x) => x.reason).sort(), ['non-text', 'paid']);
  assert.ok(!r.added.includes('nvidia/nemotron-3-ultra-550b-a55b'));
});

check('專家池上限：每家每類最多 2 顆', () => {
  const src = { id: 'co', label: 'Cohere', provider: 'cohere', model: 'command-a-03-2025', baseUrl: 'https://api.cohere.com/compatibility/v1', apiKey: 't', createdAt: 1 };
  const r = mergeDiscovered([src], src, [
    { id: 'command-a-03-2025' },
    { id: 'north-small-translate-1.0' },
    { id: 'command-a-translate-08-2025' },
    { id: 'c4ai-aya-expanse-32b' },
  ], 1000);
  const light = r.keys.filter((k) => purposesForModel(k.provider, k.model).join() === 'light');
  assert.equal(light.length, 2);
  assert.ok(r.skipped.some((x) => x.reason === 'specialist-cap'));
});

function entry(id, provider, model, extra = {}) {
  return { id, label: provider + ' · ' + model.split('/').pop(), provider, model, baseUrl: 'https://x/v1', apiKey: 't', createdAt: 1, roster: 'active', ...extra };
}
const now = Date.now();
const verified = (provider, model) => ({ key: provider + ':' + model, provider, model, status: 'verified', verifiedAt: now, lastAttemptAt: now, latencyMs: 1000, detail: '', source: 'probe' });

check('單一資格集合：一般/探測只含已驗證一般主力，專家不進', () => {
  const keys = [
    entry('a', 'cohere', 'command-a-plus-05-2026'),
    entry('b', 'cohere', 'north-small-translate-1.0'),
    entry('c', 'cohere', 'c4ai-aya-expanse-32b'),
    entry('d', 'cohere', 'command-a-vision-07-2025'),
    entry('e', 'cohere', 'north-mini-code-1.0'),
    entry('f', 'groq', 'openai/gpt-oss-120b', { paidIsolated: true }),
    entry('g', 'agnes', 'agnes-3.0-flash', { roster: 'reserve' }),
  ];
  const byKey = {};
  for (const k of keys) byKey[k.provider + ':' + k.model] = verified(k.provider, k.model);
  // 健康探測/大腦/自動挑模型共用：只有 command-a-plus
  assert.deepEqual(eligibleGeneralKeys(keys, byKey, { tier: 'active', now }).map((k) => k.id), ['a']);
  // 寫程式候選（v0.50.110 放寬）：coding 專家＋已驗證主力一般模型，
  // 翻譯/vision 專家仍排除
  assert.deepEqual(eligibleKeysForPurpose(keys, 'coding', byKey, { tier: 'active', now }).map((k) => k.id), ['a', 'e']);
  // 看圖選單（routable）：vision 專家＋能看圖的一般模型，不含翻譯/coding
  const visionIds = eligibleKeysForPurpose(keys, 'vision', byKey, { tier: 'routable', now }).map((k) => k.id);
  assert.ok(visionIds.includes('d') && !visionIds.includes('b') && !visionIds.includes('e'));
});

check('垃圾遷移：自動 embed/付費移除，手動保留，專家超額修剪', () => {
  const keys = [
    entry('a', 'nvidia', 'nvidia/llama-3.2-nv-embedqa-1b-v1', { autoManaged: true }),
    entry('b', 'openrouter', 'c/paid', { autoManaged: true, paidIsolated: true }),
    entry('c', 'openrouter', 'd/paid-manual', { manualModel: true, paidIsolated: true }),
    entry('d', 'cohere', 'command-a-03-2025', { autoManaged: true }),
    entry('e', 'cohere', 'north-small-translate-1.0', { autoManaged: true }),
    entry('f', 'cohere', 'command-a-translate-08-2025', { autoManaged: true }),
    entry('g', 'cohere', 'c4ai-aya-expanse-32b', { autoManaged: true }),
  ];
  const r = pruneIneligibleEntries(keys);
  const ids = r.keys.map((k) => k.id);
  assert.ok(!ids.includes('a') && !ids.includes('b'));
  assert.ok(ids.includes('c') && ids.includes('d'));
  assert.equal(r.keys.filter((k) => purposesForModel(k.provider, k.model).join() === 'light').length, 2);
});

check('顯示名稱去重：label 已含模型名不重複', () => {
  assert.equal(
    modelDisplayLabel({ label: 'Cohere · north-small-translate-1.0', model: 'north-small-translate-1.0' }),
    'Cohere · north-small-translate-1.0',
  );
  assert.equal(modelDisplayLabel({ label: 'Groq', model: 'openai/gpt-oss-120b' }), 'Groq · openai/gpt-oss-120b');
  assert.equal(modelDisplayLabel({ label: 'Agnes · agnes-3.0-flash', model: 'agnes-3.0-flash' }), 'Agnes · agnes-3.0-flash');
});

console.log(`\n${passed} passed`);

// 大腦分層（v0.50.95）：brain/worker 分類、專家硬規則、釘選、黏性輪替、圓桌主席。
// 跑法：node --experimental-transform-types tests/brain-tier.test.mjs
import assert from 'node:assert/strict';
import {
  classifyBrainTier,
  classifyBrainTiers,
  filterBrains,
  nextIndexWithinTier,
  rotateWithinTier,
  specialistKindOf,
} from '../src/lib/brainTierCore.ts';
import { assignRoles, presetLenses } from '../src/lib/roundtableLensCore.ts';

let passed = 0;
function check(name, fn) { fn(); passed += 1; console.log('ok -', name); }
const v = (provider, model, extra = {}) =>
  classifyBrainTier({ id: provider + ':' + model, provider, model, ...extra });

check('強模型是大腦：command-a-plus / deepseek / gemini-2.5 / qwen3-235b', () => {
  assert.equal(v('cohere', 'command-a-plus-05-2026').tier, 'brain');
  assert.equal(v('openrouter', 'deepseek/deepseek-chat-v3-0324:free').tier, 'brain');
  assert.equal(v('gemini', 'gemini-2.5-flash').tier, 'brain');
  assert.equal(v('openrouter', 'qwen/qwen3-235b-a22b:free').tier, 'brain');
  assert.equal(v('groq', 'llama-3.3-70b-versatile').tier, 'brain');
  // Agnes flash 先驗被 flash 拉到 48：工人（證據好可升級，見下方歷史/健康測試）
  assert.equal(v('agnes', 'agnes-3.0-flash').tier, 'worker');
  assert.equal(v('agnes', 'agnes-3.0-flash', { healthScore: 100, successCount: 20, failureCount: 1 }).tier, 'brain');
});

check('專家永遠工人：coding-only / aya / 翻譯 / OCR', () => {
  assert.equal(v('cohere', 'north-mini-code-1.0').tier, 'worker');
  assert.equal(v('cohere', 'north-mini-code-1.0').reason, 'specialist');
  assert.equal(v('cohere', 'c4ai-aya-expanse-32b').tier, 'worker');
  assert.equal(v('custom', 'nllb-200-distilled-600m').tier, 'worker');
  assert.equal(v('custom', 'seamless-m4t-v2').tier, 'worker');
  assert.equal(v('custom', 'paddleocr-vl').tier, 'worker');
  assert.equal(v('custom', 'qwen2.5-coder-32b-instruct').tier, 'worker');
  assert.ok(specialistKindOf('cohere', 'c4ai-aya-expanse-32b'));
});

check('小模型永遠工人：mini/nano/lite/small/小參數/flash-lite', () => {
  for (const [p, m] of [
    ['gemini', 'gemini-2.5-flash-lite'],
    ['openai', 'gpt-4o-mini'],
    ['nvidia', 'nvidia/nemotron-3-nano-30b-a3b'],
    ['custom', 'mistral-small-24b-instruct'],
    ['groq', 'llama-3.1-8b-instant'],
    ['cloudflare', '@cf/meta/llama-3.2-3b-instruct'],
    ['cohere', 'command-light'],
    ['custom', 'phi-4-mini-instruct'],
  ]) {
    assert.equal(v(p, m).tier, 'worker', m);
    assert.equal(v(p, m).reason, 'specialist', m);
  }
});

check('手動釘選覆蓋專家/小模型；付費與非文字釘選也不當大腦', () => {
  assert.equal(v('cohere', 'c4ai-aya-expanse-32b', { manualPinned: true }).tier, 'brain');
  assert.equal(v('cohere', 'c4ai-aya-expanse-32b', { manualPinned: true }).reason, 'pinned');
  assert.equal(v('gemini', 'gemini-2.5-flash-lite', { manualPinned: true }).tier, 'brain');
  const paid = v('openai', 'gpt-5', { manualPinned: true, paidIsolated: true });
  assert.equal(paid.tier, 'worker');
  assert.equal(paid.reason, 'paid');
  const nontext = v('custom', 'text-embedding-3-large', { manualPinned: true });
  assert.equal(nontext.tier, 'worker');
  assert.equal(nontext.reason, 'nontext');
});

check('健康探測：太差降工人、被降權降工人、好探測幫忙升級', () => {
  // 先驗夠強但工具呼叫探測爛 → 工人
  assert.equal(v('cohere', 'command-a-plus-05-2026', { healthScore: 30 }).tier, 'worker');
  assert.equal(v('cohere', 'command-a-plus-05-2026', { healthScore: 30 }).reason, 'health');
  assert.equal(v('cohere', 'command-a-plus-05-2026', { healthDemoted: true }).tier, 'worker');
  // 未知型號先驗 55 未達門檻，好探測 +6 升級大腦
  assert.equal(v('custom', 'some-new-model-x').tier, 'worker');
  assert.equal(v('custom', 'some-new-model-x', { healthScore: 100 }).tier, 'brain');
  // 沒探測不獎不罰
  assert.equal(v('custom', 'some-new-model-x', { healthScore: null }).score, 55);
});

check('成功歷史：成功率太低降工人、好紀錄加分', () => {
  const bad = v('cohere', 'command-a-plus-05-2026', { successCount: 2, failureCount: 18 });
  assert.equal(bad.tier, 'worker');
  assert.equal(bad.reason, 'history');
  // 樣本太少不硬降
  assert.equal(v('cohere', 'command-a-plus-05-2026', { successCount: 0, failureCount: 3 }).tier, 'brain');
  // 未知型號靠好紀錄升級
  assert.equal(v('custom', 'some-new-model-x', { successCount: 20, failureCount: 1 }).tier, 'brain');
});

check('批次分類 + filterBrains 只留大腦、順序不變', () => {
  const keys = [
    { id: 'a', provider: 'cohere', model: 'c4ai-aya-expanse-32b' },
    { id: 'b', provider: 'cohere', model: 'command-a-plus-05-2026' },
    { id: 'c', provider: 'gemini', model: 'gemini-2.5-flash-lite' },
    { id: 'd', provider: 'groq', model: 'llama-3.3-70b-versatile' },
  ];
  const verdicts = classifyBrainTiers(keys);
  assert.deepEqual(filterBrains(keys, verdicts).map((k) => k.id), ['b', 'd']);
  // 釘選 aya 後它也進大腦清單
  const pinned = classifyBrainTiers(keys, { pinnedIds: ['a'] });
  assert.deepEqual(filterBrains(keys, pinned).map((k) => k.id), ['a', 'b', 'd']);
});

check('大腦黏性：offset 輪替只在大腦清單內轉，不轉到工人', () => {
  const brains = [{ id: 'b1' }, { id: 'b2' }, { id: 'b3' }];
  for (let offset = -7; offset <= 7; offset++) {
    const rotated = rotateWithinTier(brains, offset);
    assert.deepEqual([...rotated.map((k) => k.id)].sort(), ['b1', 'b2', 'b3']);
  }
  assert.deepEqual(rotateWithinTier(brains, 1).map((k) => k.id), ['b2', 'b3', 'b1']);
  assert.deepEqual(rotateWithinTier([], 3), []);
  assert.deepEqual(rotateWithinTier([{ id: 'x' }], 5).map((k) => k.id), ['x']);
});

check('大腦黏性：advance 只在大腦清單內前進', () => {
  const brains = [{ id: 'b1' }, { id: 'b2' }, { id: 'b3' }];
  assert.equal(brains[nextIndexWithinTier(brains, 'b1')].id, 'b2');
  assert.equal(brains[nextIndexWithinTier(brains, 'b3')].id, 'b1');
  // 現任不在清單（例如舊游標指到工人）→ 從 fallback 位置的下一顆大腦開始
  assert.equal(brains[nextIndexWithinTier(brains, 'worker-1', 0)].id, 'b2');
  assert.equal(nextIndexWithinTier([], 'b1'), -1);
  assert.equal(nextIndexWithinTier([{ id: 'only' }], 'only'), 0);
});

check('圓桌主席只從大腦挑：最強工人也不能當主席', () => {
  const lenses = presetLenses('decision', 'general');
  const models = [
    { id: 'worker-strong', provider: 'x', capability: 99, brain: false },
    { id: 'brain-1', provider: 'y', capability: 80, brain: true },
    { id: 'brain-2', provider: 'z', capability: 75, brain: true },
    { id: 'w2', provider: 'w', capability: 60, brain: false },
    { id: 'w3', provider: 'v', capability: 55, brain: false },
    { id: 'w4', provider: 'u', capability: 50, brain: false },
  ];
  const { chairModelId } = assignRoles(lenses, models);
  assert.equal(chairModelId, 'brain-1');
});

check('圓桌主席：沒有大腦時退回最強者（不能沒主席）；沒給 brain 旗標行為不變', () => {
  const lenses = presetLenses('decision', 'general');
  const noBrain = [
    { id: 'a', provider: 'x', capability: 90, brain: false },
    { id: 'b', provider: 'y', capability: 80, brain: false },
    { id: 'c', provider: 'z', capability: 70, brain: false },
    { id: 'd', provider: 'w', capability: 60, brain: false },
    { id: 'e', provider: 'v', capability: 50, brain: false },
  ];
  assert.equal(assignRoles(lenses, noBrain).chairModelId, 'a');
  const legacy = noBrain.map(({ brain, ...rest }) => rest);
  assert.equal(assignRoles(lenses, legacy).chairModelId, 'a');
});

console.log(`\n${passed} passed`);

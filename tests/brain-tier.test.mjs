// 大腦清單跟著驗證結果走（v0.50.100）：fixture 鏡像使用者截圖
// （CF gpt-oss-20b 71 分排第一、command-r 舊世代當大腦、Groq 120b/20b）。
// 跑法：node --experimental-transform-types tests/brain-tier.test.mjs
import assert from 'node:assert/strict';
import { classifyBrainTiers, classifyBrainTier } from '../src/lib/brainTierCore.ts';

let passed = 0;
function check(name, fn) { fn(); passed += 1; console.log('ok -', name); }
const key = (id, provider, model, extra = {}) => ({ id, provider, model, roster: 'active', ...extra });
const verified = () => ({ verifyStatus: 'verified', verifyGate: 'active', simStatus: 'pass' });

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
  // v0.50.111：command-r 先驗 60 未達先驗門檻 65，先被 below 擋下
  // （舊世代 demote 只處理已成大腦者，理由不再是 older-series）
  assert.equal(verdicts.get('cr').reason, 'below');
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
  ], { evidenceOf: () => ({ ...verified(), healthScore: 85 }) });
  assert.equal(vs.get('new').tier, 'brain');
  assert.equal(vs.get('old').tier, 'worker');
  assert.equal(vs.get('old').reason, 'older-series');
});
check('同基礎模型跨供應商大腦只留最佳 2 家', () => {
  const vs = classifyBrainTiers([
    key('a', 'cloudflare', '@cf/openai/gpt-oss-120b'),
    key('b', 'groq', 'openai/gpt-oss-120b'),
    key('c', 'openrouter', 'openai/gpt-oss-120b'),
  ], { evidenceOf: (k) => ({ ...verified(), healthScore: { a: 90, b: 80, c: 70 }[k.id] }) });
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

// v0.50.111 截圖 fixture：laguna-xs/Agnes 被當大腦、gemini-flash-lite/
// deepseek-flash 不是。自動大腦＝sim pass＋調整後先驗≥65＋綜合≥70＋
// 驗證閘門 active＋一般用途＋非真專家。
const brainInput = (provider, model, extra = {}) => ({
  id: provider + ':' + model, provider, model, roster: 'active', ...verified(), ...extra,
});

check('截圖 fixture：laguna-xs(55)/Agnes(58) sim 過＋健康滿分也不自動當大腦', () => {
  const laguna = classifyBrainTier(brainInput('openrouter', 'poolside/laguna-xs.2:free',
    { healthScore: 100, successCount: 20, failureCount: 0 }));
  assert.equal(laguna.capabilityPrior, 55);
  assert.equal(laguna.tier, 'worker');
  assert.equal(laguna.reason, 'below');
  const agnes = classifyBrainTier(brainInput('agnes', 'agnes-3.0-flash',
    { healthScore: 100, successCount: 20, failureCount: 0 }));
  assert.equal(agnes.capabilityPrior, 58);
  assert.ok(agnes.score >= 70, '綜合分衝到 70 仍被先驗門檻擋：' + agnes.score);
  assert.equal(agnes.tier, 'worker');
  assert.equal(agnes.reason, 'below');
});

check('截圖 fixture：gemini-flash-lite(68) sim pass＋健康補到綜合≥70 可當大腦', () => {
  const v = classifyBrainTier(brainInput('gemini', 'gemini-2.5-flash-lite', { healthScore: 85 }));
  assert.equal(v.capabilityPrior, 68);
  assert.equal(v.specialist, null); // flash-lite 不是硬專家
  assert.equal(v.tier, 'brain', JSON.stringify(v));
  // 先驗過但綜合未達 70（無健康/歷史證據）仍工人
  const bare = classifyBrainTier(brainInput('gemini', 'gemini-2.5-flash-lite'));
  assert.equal(bare.tier, 'worker');
  assert.equal(bare.reason, 'below');
});

check('截圖 fixture：deepseek-flash(80)/gemini-flash(80) sim pass 可當大腦', () => {
  assert.equal(classifyBrainTier(brainInput('deepseek', 'deepseek-v4-flash')).tier, 'brain');
  assert.equal(classifyBrainTier(brainInput('gemini', 'gemini-2.5-flash')).tier, 'brain');
});

check('自動大腦硬門檻：sim 未 pass／驗證閘門非 active（含未提供）都不當', () => {
  const base = brainInput('deepseek', 'deepseek-v4-flash');
  for (const simStatus of ['fail', 'none', 'untested', 'skipped', undefined]) {
    const v = classifyBrainTier({ ...base, simStatus });
    assert.equal(v.tier, 'worker', String(simStatus));
    assert.equal(v.reason, 'sim', String(simStatus));
  }
  for (const verifyGate of ['reserve', 'blocked', undefined]) {
    const v = classifyBrainTier({ ...base, verifyGate });
    assert.equal(v.tier, 'worker', String(verifyGate));
    assert.equal(v.reason, 'unverified', String(verifyGate));
  }
});

check('真專家硬擋、大小詞不硬擋：coding/vision/翻譯/≤14b/nano 工人，mini 靠先驗擋', () => {
  assert.equal(classifyBrainTier(brainInput('cohere', 'north-mini-code-1.0')).reason, 'specialist');
  assert.equal(classifyBrainTier(brainInput('cohere', 'command-a-vision-07-2025')).tier, 'worker');
  assert.equal(classifyBrainTier(brainInput('cohere', 'command-a-translate-08-2025')).tier, 'worker');
  assert.equal(classifyBrainTier(brainInput('openrouter', 'qwen/qwen3-14b')).reason, 'specialist');
  assert.equal(classifyBrainTier(brainInput('gemini', 'gemini-nano')).reason, 'specialist');
  const mini = classifyBrainTier(brainInput('openai', 'gpt-5-mini', { healthScore: 100 }));
  assert.equal(mini.specialist, null);
  assert.equal(mini.tier, 'worker'); // 先驗 52 擋
  assert.equal(mini.reason, 'below');
});

check('釘選覆蓋先驗/sim/專家，付費與非文字釘選也不行', () => {
  assert.equal(classifyBrainTier({ ...brainInput('agnes', 'agnes-3.0-flash'),
    simStatus: 'none', verifyGate: 'reserve', manualPinned: true }).tier, 'brain');
  assert.equal(classifyBrainTier({ ...brainInput('cohere', 'north-mini-code-1.0'),
    manualPinned: true }).tier, 'brain');
  assert.equal(classifyBrainTier({ ...brainInput('agnes', 'agnes-3.0-flash'),
    manualPinned: true, paidIsolated: true }).tier, 'worker');
  assert.equal(classifyBrainTier({ ...brainInput('agnes', 'agnes-image-2.5-flash'),
    manualPinned: true }).tier, 'worker');
});

console.log(`brain-tier: ${passed} passed`);

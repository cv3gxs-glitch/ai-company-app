// 路由偏好（v0.50.71）runtime tests：速度／均衡／品質權重、手動順序與
// pinned/quarantine 不被偏好覆蓋、能力先驗。
// 跑法：node --experimental-transform-types tests/routing.test.mjs
import assert from 'node:assert/strict';
import { capabilityPriorForModel, isSimCandidateModel, purposesForModel, rankCandidates } from '../src/lib/modelRouter.ts';
import { compareVersions, modalityForModel, seriesKey, splitSeries } from '../src/lib/modelSeriesCore.ts';

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log('ok -', name);
}

const fastWeak = {
  id: 'fast-weak', provider: 'groq', model: 'llama-3.1-8b-instant',
  capabilityScore: 40, stats: { samples: 5, avgLatencyMs: 800, successRate: 1 },
};
const slowStrong = {
  id: 'slow-strong', provider: 'anthropic', model: 'claude-opus-4',
  capabilityScore: 95, stats: { samples: 5, avgLatencyMs: 6000, successRate: 1 },
};
const mid = {
  id: 'mid', provider: 'gemini', model: 'gemini-2.5-flash',
  capabilityScore: 70, stats: { samples: 5, avgLatencyMs: 2000, successRate: 1 },
};
const all = [slowStrong, mid, fastWeak];
const ids = (ranked) => ranked.map((r) => r.candidate.id);

check('速度偏好：實測最快排第一', () => {
  assert.deepEqual(ids(rankCandidates(all, { kind: 'chat' }, { preference: 'speed' })),
    ['fast-weak', 'mid', 'slow-strong']);
});

check('品質偏好：能力最強排第一（延遲只作 tie-break）', () => {
  assert.deepEqual(ids(rankCandidates(all, { kind: 'chat' }, { preference: 'quality' })),
    ['slow-strong', 'mid', 'fast-weak']);
});

check('均衡偏好：快而夠強者勝過最快但弱、也勝過最強但慢', () => {
  // mid: 2000*(1-70/250)=1440；fast-weak: 800*(1-40/250)=672 → fast 仍第一
  // 用更接近的延遲驗證能力折扣能翻盤
  const a = { ...fastWeak, id: 'a', stats: { samples: 5, avgLatencyMs: 1500, successRate: 1 } };
  const b = { ...mid, id: 'b', capabilityScore: 90, stats: { samples: 5, avgLatencyMs: 1800, successRate: 1 } };
  assert.deepEqual(ids(rankCandidates([a, b], { kind: 'chat' }, { preference: 'speed' })), ['a', 'b']);
  assert.deepEqual(ids(rankCandidates([a, b], { kind: 'chat' }, { preference: 'balanced' })), ['b', 'a']);
});

check('手動順序（ordering priority）不被偏好覆蓋', () => {
  const manual = [
    { ...slowStrong, priority: 0 },
    { ...fastWeak, priority: 1 },
  ];
  assert.deepEqual(
    ids(rankCandidates(manual, { kind: 'chat' }, { ordering: 'priority', preference: 'speed' })),
    ['slow-strong', 'fast-weak'],
  );
});

check('pinned 在品質排序排最前、quarantine 在各偏好都降權', () => {
  const pinned = { ...fastWeak, id: 'pinned', pinned: true, capabilityScore: 50 };
  const rankedQ = rankCandidates([slowStrong, pinned], { kind: 'coding' }, { ordering: 'capability' });
  assert.equal(rankedQ[0].candidate.id, 'pinned');
  const q = { ...fastWeak, id: 'new-model', quarantine: true };
  for (const preference of ['speed', 'balanced', 'quality']) {
    const ranked = rankCandidates([q, mid], { kind: 'chat' }, { preference });
    assert.equal(ranked[ranked.length - 1].candidate.id, 'new-model', preference);
  }
});

check('成功率懲罰在速度與均衡都生效', () => {
  const flaky = { ...fastWeak, id: 'flaky', stats: { samples: 10, avgLatencyMs: 500, successRate: 0.5 } };
  const steady = { ...mid, id: 'steady', stats: { samples: 10, avgLatencyMs: 900, successRate: 1 } };
  for (const preference of ['speed', 'balanced']) {
    assert.equal(rankCandidates([flaky, steady], { kind: 'chat' }, { preference })[0].candidate.id, 'steady', preference);
  }
});

check('能力先驗：旗艦 > 中階 > 小模型', () => {
  assert.ok(capabilityPriorForModel('anthropic', 'claude-opus-4') > capabilityPriorForModel('gemini', 'gemini-2.5-pro'));
  assert.ok(capabilityPriorForModel('gemini', 'gemini-2.5-pro') > capabilityPriorForModel('groq', 'llama-3.1-8b-instant'));
  assert.ok(capabilityPriorForModel('cohere', 'north-mini-code-1.0') >= 80);
});


check('能力先驗 v0.50.111：flash/lite 錨定 token 先於家族分（截圖 fixture）', () => {
  assert.equal(capabilityPriorForModel('deepseek', 'deepseek-v4-flash'), 80);
  assert.equal(capabilityPriorForModel('gemini', 'gemini-2.5-flash'), 80);
  assert.equal(capabilityPriorForModel('gemini', 'gemini-flash-latest'), 80);
  assert.equal(capabilityPriorForModel('gemini', 'gemini-2.5-flash-lite'), 68);
  assert.equal(capabilityPriorForModel('gemini', 'gemini-flash-lite-latest'), 68);
  assert.equal(capabilityPriorForModel('openrouter', 'some-flash-lite'), 52);
  assert.equal(capabilityPriorForModel('openai', 'gpt-5-mini'), 52); // mini 先於 gpt-5 家族
  assert.equal(capabilityPriorForModel('agnes', 'agnes-3.0-flash'), 58);
  assert.equal(capabilityPriorForModel('openrouter', 'poolside/laguna-xs.2:free'), 55);
  assert.equal(capabilityPriorForModel('custom', 'totally-unknown-model'), 55);
  assert.equal(capabilityPriorForModel('custom', 'minimax-m3.1-flash'), 55); // minimax 不含 max token
});

check('能力先驗 v0.50.111：移除 provider 地板/封頂', () => {
  assert.equal(capabilityPriorForModel('anthropic', 'unknown-model'), 55);
  assert.equal(capabilityPriorForModel('openai', 'unknown-model'), 55);
  assert.equal(capabilityPriorForModel('groq', 'llama-3.3-70b-versatile'), 66); // 不再 cap 62
  assert.equal(capabilityPriorForModel('groq', 'openai/gpt-oss-120b'), 66);
  assert.equal(capabilityPriorForModel('openrouter', 'openai/gpt-oss-120b'), 66); // 同模型同先驗
});

check('用途標籤 v0.50.111：gemini 不再被誤判 mini，planning/coding 恢復', () => {
  const flash = purposesForModel('gemini', 'gemini-2.5-flash');
  assert.ok(flash.includes('planning') && flash.includes('coding') && flash.includes('general'), flash.join(','));
  const lite = purposesForModel('gemini', 'gemini-2.5-flash-lite');
  assert.ok(lite.includes('general') && lite.includes('light'));
  assert.ok(!lite.includes('planning') && !lite.includes('coding'), lite.join(','));
  const ds = purposesForModel('deepseek', 'deepseek-v4-flash');
  assert.ok(ds.includes('planning') && ds.includes('coding') && ds.includes('general'), ds.join(','));
});

check('sim 候選 v0.50.111：一般＋先驗≥60，不看 roster', () => {
  assert.equal(isSimCandidateModel('gemini', 'gemini-2.5-flash-lite'), true); // 68
  assert.equal(isSimCandidateModel('deepseek', 'deepseek-v4-flash'), true); // 80
  assert.equal(isSimCandidateModel('agnes', 'agnes-3.0-flash'), false); // 58
  assert.equal(isSimCandidateModel('openrouter', 'poolside/laguna-xs.2:free'), false); // 55
  assert.equal(isSimCandidateModel('cohere', 'north-mini-code-1.0'), false); // coding 專家
  assert.equal(isSimCandidateModel('cohere', 'command-a-vision-07-2025'), false); // vision 專家
  assert.equal(isSimCandidateModel('cohere', 'command-a-03-2025'), true); // 78
});

const agnesList = [
  'agnes-image-2.0', 'agnes-image-2.1', 'agnes-image-2.5-flash',
  'agnes-2.5-flash', 'agnes-3.0-flash', 'agnes-2.5-pro', 'agnes-3.0-pro',
  'agnes-video-2.0', 'agnes-video-2.5',
];

check('Agnes 系列分組：同系列只留最新，pro/flash 分開', () => {
  assert.equal(seriesKey('agnes', 'agnes-image-2.0'), seriesKey('agnes', 'agnes-image-2.5-flash'));
  assert.equal(seriesKey('agnes', 'agnes-2.5-flash'), seriesKey('agnes', 'agnes-3.0-flash'));
  assert.notEqual(seriesKey('agnes', 'agnes-3.0-flash'), seriesKey('agnes', 'agnes-3.0-pro'));
  const { newest, older } = splitSeries(agnesList.map((model) => ({ provider: 'agnes', model })));
  assert.deepEqual(newest.map((e) => e.model).sort(),
    ['agnes-3.0-flash', 'agnes-3.0-pro', 'agnes-image-2.5-flash', 'agnes-video-2.5']);
  assert.equal(older.length, 5);
  assert.ok(compareVersions('agnes-3.0-flash', 'agnes-2.5-flash') > 0);
  assert.ok(compareVersions('command-a-plus-05-2026', 'command-a-plus-03-2025') > 0);
  assert.ok(compareVersions('gemini-flash-latest', 'gemini-3-flash') > 0);
});

check('模態標籤：agnes image/video 不進文字路由', () => {
  assert.equal(modalityForModel('agnes-image-2.5-flash'), 'image');
  assert.equal(modalityForModel('agnes-video-2.5'), 'video');
  assert.equal(modalityForModel('agnes-3.0-flash'), 'text');
  assert.deepEqual(purposesForModel('agnes', 'agnes-image-2.5-flash', true), []);
  assert.deepEqual(purposesForModel('agnes', 'agnes-video-2.5', true), []);
  assert.ok(purposesForModel('agnes', 'agnes-3.0-flash', true).includes('chat'));
  const ranked = rankCandidates(
    agnesList.map((model, i) => ({ id: model, provider: 'agnes', model, priority: i })),
    { kind: 'chat' }, { ordering: 'priority' },
  );
  const eligible = ranked.filter((r) => r.eligible).map((r) => r.candidate.model);
  assert.deepEqual(eligible.sort(), ['agnes-3.0-flash', 'agnes-3.0-pro']);
});

check('舊版備援：最新版冷卻/失敗時舊版啟用，手動舊版照用', () => {
  const now = 1_700_000_000_000;
  const mk = (model, extra = {}) => ({ id: model, provider: 'agnes', model, priority: 0, ...extra });
  const healthy = rankCandidates(
    [mk('agnes-2.5-flash'), mk('agnes-3.0-flash')], { kind: 'chat' }, { now },
  );
  assert.equal(healthy.find((r) => r.candidate.model === 'agnes-2.5-flash').eligible, false);
  const cooling = rankCandidates(
    [mk('agnes-2.5-flash'), mk('agnes-3.0-flash', { stats: { cooldownUntil: now + 60000 } })],
    { kind: 'chat' }, { now },
  );
  assert.equal(cooling.find((r) => r.candidate.model === 'agnes-2.5-flash').eligible, true);
  const failed = rankCandidates(
    [mk('agnes-2.5-flash'), mk('agnes-3.0-flash', { quarantine: true, stats: { samples: 5, successRate: 0.2 } })],
    { kind: 'chat' }, { now },
  );
  assert.equal(failed.find((r) => r.candidate.model === 'agnes-2.5-flash').eligible, true);
  const manual = rankCandidates(
    [mk('agnes-2.5-flash', { manual: true }), mk('agnes-3.0-flash')], { kind: 'chat' }, { now },
  );
  assert.equal(manual.find((r) => r.candidate.model === 'agnes-2.5-flash').eligible, true);
  const pinned = rankCandidates(
    [mk('agnes-2.5-flash', { pinned: true }), mk('agnes-3.0-flash')], { kind: 'chat' }, { now },
  );
  assert.equal(pinned.find((r) => r.candidate.model === 'agnes-2.5-flash').eligible, true);
});

console.log('\n' + passed + ' passed');

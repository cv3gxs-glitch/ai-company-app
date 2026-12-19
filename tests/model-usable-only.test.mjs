// 只顯示可用（v0.50.103）：廢除備援/付費隔離、墓碑、Gemini 保證名額、
// Pro 推定付費。截圖 fixture：Gemini 主力0備援16、NVIDIA 備援22、
// Cloudflare 備援23、Agnes 3.0 Pro 疑似付費。
import assert from 'node:assert/strict';
import { classifyDiscoveredModel, freeEvidenceOf, isPremiumTierName } from '../src/lib/paidModelCore.ts';
import { trimChallengerQueue, MAX_CHALLENGER_PER_PROVIDER, intakeVerdict } from '../src/lib/modelEligibilityCore.ts';
import { applyEliteRoster } from '../src/lib/eliteRosterCore.ts';
import { mergeDiscovered } from '../src/lib/modelSyncCore.ts';
import { tombstoneKeyOf } from '../src/lib/modelTombstoneCore.ts';
import { isWorkerModel, isGeneralModel } from '../src/lib/modelEligibilityCore.ts';
import { providerRosterCounts } from '../src/lib/brainOrderCore.ts';

let passed = 0;
function check(name, fn) { fn(); passed += 1; console.log('ok -', name); }
const now = Date.now();
function entry(id, provider, model, extra = {}) {
  return { id, label: provider + ' · ' + model, provider, model, baseUrl: 'https://x/v1', apiKey: 't', createdAt: 1, autoManaged: true, ...extra };
}
const rec = (provider, model, status) => ({
  key: provider + ':' + model, provider, model, status,
  verifiedAt: status === 'verified' ? now : 0, lastAttemptAt: now, latencyMs: 900, detail: '', source: 'probe',
});

check('Pro/高階推定付費：Agnes 3.0 Pro 無免費證據不加入，價格0才放行', () => {
  assert.equal(isPremiumTierName('agnes-3.0-pro'), true);
  assert.equal(isPremiumTierName('agnes-3.0-flash'), false);
  assert.equal(classifyDiscoveredModel('agnes', 'agnes-3.0-pro').verdict, 'paid');
  assert.equal(classifyDiscoveredModel('agnes', 'agnes-3.0-pro', true).verdict, 'free');
  assert.equal(classifyDiscoveredModel('nvidia', 'nvidia/nemotron-3-ultra-550b-a55b').verdict, 'paid');
  assert.equal(freeEvidenceOf('agnes', 'agnes-3.0-pro'), 'none');
  assert.equal(freeEvidenceOf('agnes', 'agnes-3.0-flash'), 'free-tier');
  assert.equal(freeEvidenceOf('gemini', 'gemini-2.5-flash'), 'free-tier');
  assert.equal(freeEvidenceOf('openrouter', 'x/y:free'), 'free-marker');
  assert.equal(intakeVerdict('agnes', 'agnes-3.0-pro').add, false);
  assert.equal(classifyDiscoveredModel('anthropic', 'claude-opus-4').verdict, 'paid');
  assert.equal(freeEvidenceOf('groq', 'llama-3.1-8b-instant'), 'free-tier'); // 已知免費供應商小階
  assert.equal(freeEvidenceOf('custom', 'some-model'), 'none'); // 未知供應商無證據不加
  assert.equal(intakeVerdict('custom', 'some-model').add, false);
});

check('挑戰者佇列上限：Gemini 備援16/NVIDIA 22 只留最好的6顆，flash優先', () => {
  const keys = [];
  for (let i = 0; i < 16; i++) keys.push(entry('g' + i, 'gemini', 'gemini-old-' + i));
  keys.push(entry('gflash', 'gemini', 'gemini-2.5-flash'));
  for (let i = 0; i < 22; i++) keys.push(entry('n' + i, 'nvidia', 'nvidia/model-' + i));
  const r = trimChallengerQueue(keys, new Set(), {}, now);
  const gem = r.keys.filter((k) => k.provider === 'gemini');
  const nv = r.keys.filter((k) => k.provider === 'nvidia');
  assert.equal(gem.length, MAX_CHALLENGER_PER_PROVIDER);
  assert.equal(nv.length, MAX_CHALLENGER_PER_PROVIDER);
  assert.ok(gem.some((k) => k.model === 'gemini-2.5-flash'), '新版 flash 必須留在挑戰者佇列優先驗證');
  assert.ok(r.removed.length >= 25);
});

check('實測不通過直接刪除：paid/incompatible/timeout 自動條目刪、手動保留', () => {
  const keys = [
    entry('a', 'agnes', 'agnes-3.0-pro'),
    entry('b', 'agnes', 'agnes-sys1-1.0'),
    entry('c', 'nvidia', 'nvidia/slow-model'),
    entry('d', 'agnes', 'agnes-3.0-flash'),
    entry('e', 'agnes', 'agnes-manual-pro', { manualModel: true, autoManaged: false }),
  ];
  const byKey = {};
  for (const [p, m, s] of [
    ['agnes', 'agnes-3.0-pro', 'paid'],
    ['agnes', 'agnes-sys1-1.0', 'incompatible'],
    ['nvidia', 'nvidia/slow-model', 'timeout'],
    ['agnes', 'agnes-3.0-flash', 'verified'],
    ['agnes', 'agnes-manual-pro', 'paid'],
  ]) byKey[p + ':' + m] = rec(p, m, s);
  const r = trimChallengerQueue(keys, new Set(), byKey, now);
  assert.deepEqual(r.keys.map((k) => k.id).sort(), ['d', 'e']);
});

check('Gemini 保證名額：flash 驗證通過必定主力，整家主力不為0', () => {
  // 同基礎模型跨家去重＋名額競爭下，Gemini 唯一已驗證一般模型被擠備援的情境
  const keys = [
    entry('g1', 'gemini', 'gemini-2.5-flash', { roster: 'reserve' }),
    entry('c1', 'cloudflare', '@cf/openai/gpt-oss-120b'),
    entry('c2', 'cloudflare', '@cf/openai/gpt-oss-20b'),
    entry('q1', 'groq', 'openai/gpt-oss-120b'),
  ];
  const byKey = {};
  for (const k of keys) byKey[k.provider + ':' + k.model] = rec(k.provider, k.model, 'verified');
  const gateOf = (k) => (byKey[k.provider + ':' + k.model]?.status === 'verified' ? 'active' : 'reserve');
  const r = applyEliteRoster(keys, new Set(), new Map(), { gateOf });
  assert.equal(r.keys.find((k) => k.id === 'g1').roster, 'active');
});

check('墓碑擋重新加入：同步略過墓碑模型並計原因', () => {
  const src = entry('src', 'agnes', 'agnes-3.0-flash');
  const r = mergeDiscovered([src], src, [
    { id: 'agnes-3.0-flash' },
    { id: 'agnes-2.5-flash' },
  ], now, new Set(), undefined, { tombstonedModels: new Set(['agnes-2.5-flash']) });
  assert.ok(!r.keys.some((k) => k.model === 'agnes-2.5-flash'));
  assert.ok(r.skipped.some((x) => x.reason === 'tombstone'));
  assert.equal(tombstoneKeyOf('Agnes', 'agnes-3.0-pro'), 'agnes:agnes-3.0-pro');
});

check('主力/工人定義：一般模型主力、專家工人，計數 主力n·工人n', () => {
  assert.equal(isGeneralModel({ provider: 'cohere', model: 'command-a-03-2025' }), true);
  assert.equal(isWorkerModel({ provider: 'cohere', model: 'command-a-03-2025' }), false);
  assert.equal(isWorkerModel({ provider: 'cohere', model: 'north-mini-code-1.0' }), true);
  assert.equal(isWorkerModel({ provider: 'cohere', model: 'north-small-translate-1.0' }), true);
  assert.equal(isWorkerModel({ provider: 'cohere', model: 'command-a-vision-07-2025' }), true);
  const group = [
    entry('m', 'cohere', 'command-a-03-2025', { roster: 'active' }),
    entry('w', 'cohere', 'north-mini-code-1.0', { roster: 'active' }),
    entry('u', 'cohere', 'command-a-plus-05-2026', { roster: 'reserve' }),
  ];
  const byKey = {
    'cohere:command-a-03-2025': rec('cohere', 'command-a-03-2025', 'verified'),
    'cohere:north-mini-code-1.0': rec('cohere', 'north-mini-code-1.0', 'verified'),
  };
  const c = providerRosterCounts(group, byKey, now);
  assert.equal(c.active, 1);
  assert.equal(c.worker, 1);
});

console.log(`\n${passed} passed`);

// 模型清單跟著驗證結果走（v0.50.99）：brainOrder 修剪、主力上限 6、
// 供應商計數口徑。fixture 鏡像使用者截圖的舊清單（translate/aya/vision/
// 舊 command-r 混在「自動挑模型」清單、Agnes 主力 9、NVIDIA 主力 7）。
// 跑法：node --experimental-transform-types tests/model-list.test.mjs
import assert from 'node:assert/strict';
import { pruneBrainOrder, providerRosterCounts, isBrainOrderEligible } from '../src/lib/brainOrderCore.ts';
import { applyEliteRoster } from '../src/lib/eliteRosterCore.ts';
import { purposesForModel } from '../src/lib/modelRouter.ts';
import { verifyKeyOf } from '../src/lib/modelVerifyCore.ts';

let passed = 0;
function check(name, fn) { fn(); passed += 1; console.log('ok -', name); }
const entry = (id, provider, model, extra = {}) => ({
  id, label: provider + ' · ' + model, provider, model,
  baseUrl: 'https://x', apiKey: 't', createdAt: 1, autoManaged: true,
  roster: 'active', ...extra,
});
const NOW = 1_700_000_000_000;
const rec = (provider, model, status) => ({
  key: verifyKeyOf(provider, model), provider, model, status,
  verifiedAt: status === 'verified' ? NOW - 1000 : 0,
  lastAttemptAt: NOW - 1000, latencyMs: 900, detail: '', source: 'probe',
});
const byKeyOf = (list) => Object.fromEntries(list.map((r) => [r.key, r]));

check('翻譯/aya/OCR 專家用途只剩 light（command-a-translate 不漏 general）', () => {
  assert.deepEqual(purposesForModel('cohere', 'command-a-translate-08-2025'), ['light']);
  assert.deepEqual(purposesForModel('cohere', 'north-small-translate-1.0'), ['light']);
  assert.deepEqual(purposesForModel('cohere', 'c4ai-aya-expanse-32b'), ['light']);
  assert.deepEqual(purposesForModel('cohere', 'tiny-aya-earth'), ['light']);
  assert.deepEqual(purposesForModel('cohere', 'c4ai-aya-vision-32b'), ['vision']);
});

check('截圖清單遷移：專家/舊版/未驗證全移除，倖存順序不變，新驗證 append', () => {
  const keys = [
    entry('agnes-main', 'agnes', 'agnes-3.0-flash'),
    entry('cohere-main', 'cohere', 'command-a-plus-05-2026'),
    entry('groq-main', 'groq', 'llama-3.3-70b-versatile'),
    entry('nvidia-main', 'nvidia', 'nvidia/nemotron-3-super-120b'),
    entry('cf-main', 'cloudflare', '@cf/meta/llama-3.3-70b-instruct-fp8-fast'),
    entry('tr1', 'cohere', 'north-small-translate-1.0'),
    entry('aya1', 'cohere', 'c4ai-aya-expanse-32b'),
    entry('vis1', 'cohere', 'c4ai-aya-vision-32b'),
    entry('reason1', 'cohere', 'command-a-reasoning-08-2025', { roster: 'reserve' }),
    entry('tr2', 'cohere', 'command-a-translate-08-2025'),
    entry('vis2', 'cohere', 'command-a-vision-07-2025'),
    entry('old1', 'cohere', 'command-r-08-2024', { roster: 'reserve' }),
    entry('old2', 'cohere', 'command-r-plus-08-2024', { roster: 'reserve' }),
    entry('old3', 'cohere', 'command-r7b-12-2024', { roster: 'reserve' }),
    entry('old4', 'cohere', 'command-r7b-arabic-02-2025', { roster: 'reserve' }),
    entry('aya2', 'cohere', 'tiny-aya-earth'),
    entry('agnes-old', 'agnes', 'agnes-2.5-flash', { roster: 'reserve' }),
    entry('new-verified', 'groq', 'openai/gpt-oss-120b'),
    entry('unverified', 'nvidia', 'nvidia/minimax-m3.1-flash'),
  ];
  const verified = ['agnes-main', 'cohere-main', 'groq-main', 'nvidia-main', 'cf-main', 'new-verified'];
  const byKey = byKeyOf(
    keys
      .filter((k) => verified.includes(k.id))
      .map((k) => rec(k.provider, k.model, 'verified')),
  );
  // 截圖的手動排序（供應商條目＋地端＋一串 Cohere 專家/舊版）
  const order = [
    'agnes-main', 'cohere-main', 'groq-main', 'nvidia-main', 'local', 'cf-main',
    'tr1', 'aya1', 'vis1', 'reason1', 'tr2', 'vis2', 'old1', 'old2', 'old3',
    'old4', 'aya2', 'agnes-old', 'unverified', 'ghost-id',
  ];
  const r = pruneBrainOrder(order, keys, byKey, { now: NOW });
  assert.deepEqual(r.order, [
    'agnes-main', 'cohere-main', 'groq-main', 'nvidia-main', 'local', 'cf-main',
    'new-verified',
  ]);
  assert.equal(r.removed.length, 14);
  assert.deepEqual(r.appended, ['new-verified']);
  assert.ok(r.changed);
  // 冪等：再修剪一次不變
  const r2 = pruneBrainOrder(r.order, keys, byKey, { now: NOW });
  assert.equal(r2.changed, false);
  assert.equal(r2.removed.length, 0);
});

check('付費/不相容/金鑰錯誤移除並註明原因；自動模式（空清單）不擅自轉手動', () => {
  const keys = [
    entry('paid1', 'agnes', 'agnes-3.0-pro', { paidIsolated: true }),
    entry('sys1', 'agnes', 'agnes-sys1-1.0'),
    entry('auth1', 'groq', 'llama-3.1-8b-instant'),
  ];
  const byKey = byKeyOf([
    rec('agnes', 'agnes-sys1-1.0', 'incompatible'),
    rec('groq', 'llama-3.1-8b-instant', 'auth'),
  ]);
  const r = pruneBrainOrder(['paid1', 'sys1', 'auth1'], keys, byKey, { now: NOW });
  assert.deepEqual(r.order, []);
  assert.deepEqual(r.removed.map((x) => x.reason), ['付費隔離', '端點不相容', '金鑰錯誤']);
  assert.equal(pruneBrainOrder([], keys, byKey, { now: NOW }).changed, false);
  assert.equal(isBrainOrderEligible(keys[1], byKey, NOW), false);
});

check('每家主力上限 6 硬執行：釘選也算在內（截圖 Agnes 9 / NVIDIA 7 不再發生）', () => {
  const models = ['alpha-235b', 'bravo-120b', 'charlie-70b', 'delta-32b', 'echo-24b',
    'foxtrot-14b', 'golf-8b', 'hotel-7b', 'india-3b'];
  const keys = models.map((m, i) => entry('k' + i, 'agnes', m, { roster: undefined }));
  const protectedIds = new Set(keys.map((k) => k.id)); // 全部釘選也不能超上限
  const r = applyEliteRoster(keys, protectedIds);
  assert.equal(r.active, 6);
  assert.equal(r.reserve, 3);
  const demoted = r.keys.filter((k) => k.roster === 'reserve');
  assert.ok(demoted.every((k) => /上限（6）/.test(k.rosterReason || '')), JSON.stringify(demoted));
});

check('驗證閘門：未驗證不當主力、已驗證才進（gateOf 提供時）', () => {
  const keys = [
    entry('v1', 'groq', 'llama-3.3-70b-versatile', { roster: undefined }),
    entry('u1', 'groq', 'openai/gpt-oss-120b', { roster: undefined }),
    entry('b1', 'groq', 'qwen/qwen3-32b', { roster: undefined }),
  ];
  const gateOf = (k) => (k.id === 'v1' ? 'active' : k.id === 'b1' ? 'blocked' : 'reserve');
  const r = applyEliteRoster(keys, new Set(), new Map(), { gateOf });
  const byId = Object.fromEntries(r.keys.map((k) => [k.id, k]));
  assert.equal(byId.v1.roster, 'active');
  assert.equal(byId.u1.roster, 'reserve');
  assert.match(byId.u1.rosterReason, /尚未驗證/);
  assert.equal(byId.b1.roster, 'reserve');
  assert.match(byId.b1.rosterReason, /驗證不通過/);
});

check('供應商計數：主力只算已驗證、付費含驗證發現、其餘備援', () => {
  const group = [
    entry('a', 'agnes', 'agnes-3.0-flash'),
    entry('b', 'agnes', 'agnes-3.0-pro'), // 驗證發現付費牆、條目未標記
    entry('c', 'agnes', 'agnes-2.5-flash'), // 未驗證，不算主力
    entry('d', 'agnes', 'agnes-sys1-1.0'), // 不相容，備援
    entry('e', 'agnes', 'agnes-image-2.5-flash', { paidIsolated: true }),
  ];
  const byKey = byKeyOf([
    rec('agnes', 'agnes-3.0-flash', 'verified'),
    rec('agnes', 'agnes-3.0-pro', 'paid'),
    rec('agnes', 'agnes-sys1-1.0', 'incompatible'),
  ]);
  assert.deepEqual(providerRosterCounts(group, byKey, NOW), { active: 1, worker: 0, reserve: 2, paid: 2 });
});

console.log(`\n${passed} passed`);

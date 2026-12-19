// 付費永不自動路由回歸測試（v0.50.88）：單一可路由規則＋每個入口都過濾。
// 跑法：node --experimental-transform-types tests/paid-routing.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  isRoutableKey,
  paidIsolatedMessage,
  protectedIdsFor,
  routableKeys,
} from '../src/lib/paidModelCore.ts';
import { mergeDiscovered } from '../src/lib/modelSyncCore.ts';
import { dedupeKeyEntries } from '../src/lib/keyDedupeCore.ts';
import { rankCandidates } from '../src/lib/modelRouter.ts';

let passed = 0;
function check(name, fn) { fn(); passed += 1; console.log('ok -', name); }

const free = { id: 'free', label: 'Groq', provider: 'groq', model: 'llama-x', baseUrl: 'https://x', apiKey: 'k', createdAt: 1 };
const paid = { ...free, id: 'paid', label: 'Paid', provider: 'openai', model: 'gpt-x', paidIsolated: true, paidReason: '清單價格大於 0' };

check('單一可路由規則：付費隔離/缺金鑰/缺模型都不可路由', () => {
  assert.equal(isRoutableKey(free), true);
  assert.equal(isRoutableKey(paid), false);
  assert.equal(isRoutableKey({ ...free, apiKey: '' }), false);
  assert.equal(isRoutableKey({ ...free, model: '' }), false);
  assert.equal(isRoutableKey(null), false);
  assert.deepEqual(routableKeys([paid, free]).map((k) => k.id), ['free']);
  assert.match(paidIsolatedMessage(paid), /不試用/);
});

check('protectedIds 只有 manualModel＋ceoCodingModel，brainOrder 不算', () => {
  const keys = [
    { id: 'a', manualModel: true },
    { id: 'b' },
    { id: 'c' },
  ];
  // b 在 brainOrder 裡也不保護（舊行為整串保護會殺菁英名單與付費隔離）
  assert.deepEqual([...protectedIdsFor(keys, 'key:c')].sort(), ['a', 'c']);
  assert.deepEqual([...protectedIdsFor(keys, '')], ['a']);
});

check('router：付費隔離 manual/pinned 也不可路由', () => {
  for (const extra of [{ manual: true }, { pinned: true }, {}]) {
    const ranked = rankCandidates([
      { id: 'paid', provider: 'openai', model: 'gpt-x', paidIsolated: true, priority: 0, ...extra },
      { id: 'free', provider: 'groq', model: 'llama-x', priority: 1 },
    ], { kind: 'general' }, { ordering: 'priority' });
    assert.equal(ranked.find((r) => r.candidate.id === 'paid').eligible, false);
    assert.equal(ranked[0].candidate.id, 'free');
  }
});

check('router：付費新版不擋免費舊版', () => {
  const ranked = rankCandidates([
    { id: 'new-paid', provider: 'groq', model: 'llama-3.3-70b', paidIsolated: true, priority: 0 },
    { id: 'old-free', provider: 'groq', model: 'llama-3.1-70b', priority: 1 },
  ], { kind: 'general' }, { ordering: 'priority' });
  assert.equal(ranked.find((r) => r.candidate.id === 'old-free').eligible, true);
});

check('modelSync：付費預設模型直接隔離、不加入試用（無預設豁免）', () => {
  const src = { id: 'k1', label: 'OpenAI', provider: 'openai', model: 'gpt-5.1-mini', baseUrl: 'https://api.openai.com/v1', apiKey: 't', createdAt: 1 };
  const r = mergeDiscovered([src], src, [
    { id: 'gpt-5.1-mini' },
    { id: 'gpt-5.2' },
  ], 1000, new Set(), { name: 'OpenAI', model: 'gpt-5.1-mini' });
  const preset = r.keys.find((k) => k.id === 'k1');
  assert.equal(preset.paidIsolated, true);
  assert.equal(r.added.length, 0);
  assert.ok(r.keys.every((k) => k.paidIsolated || !k.quarantine));
});

check('modelSync：受保護（manual/釘選）付費一樣隔離', () => {
  const src = { id: 'k1', label: 'OR', provider: 'openrouter', model: 'a/b:free', baseUrl: 'https://openrouter.ai/api/v1', apiKey: 't', createdAt: 1 };
  const manual = { ...src, id: 'k2', model: 'c/paid', manualModel: true };
  const r = mergeDiscovered([src, manual], src, [
    { id: 'a/b:free', free: true }, { id: 'c/paid', free: false },
  ], 1000, new Set(['k2']));
  assert.equal(r.keys.find((k) => k.id === 'k2').paidIsolated, true);
});

check('dedupe：手動合併不解除付費隔離', () => {
  const a = { ...free, id: 'a', manualModel: true };
  const b = { ...free, id: 'b', paidIsolated: true, autoManaged: true };
  const r = dedupeKeyEntries([a, b]);
  assert.equal(r.keys.length, 1);
  assert.equal(r.keys[0].paidIsolated, true);
  assert.equal(r.keys[0].manualModel, true);
});

// 每個自動入口都必須走單一可路由規則（原始碼回歸防線：
// 這些模組有副作用無法在 Node 直接載入，用來源檢查守住入口不漏）
const ENTRY_SOURCES = [
  ['平行子代理 assignKeys', 'src/lib/parallel.ts', /routableTextKeys\(ctx\.keys\)/],
  ['偵察員 pickLightKeys', 'src/lib/providerScout.ts', /eligibleKeys\(keys/],
  ['記憶萃取 pickLightKeys', 'src/lib/memoryExtract.ts', /eligibleKeys\(/],
  ['能力探測 probe（單一資格集合）', 'src/lib/failureLearning.ts', /eligibleGeneralKeys/],
  ['聊天大腦 brains', 'src/lib/brains.ts', /routableTextKeys\(keys\)/],
  ['聊天手動付費誠實訊息', 'src/lib/brains.ts', /paidIsolatedMessage\(key\)/],
  ['對話生圖 fallback', 'src/lib/tools.ts', /isRoutableKey\(k\)/],
  ['CEO 生圖/翻譯/圓桌', 'src/lib/ceoTools.ts', /routableTextKeys\(keys\)/],
  ['生圖直連防線', 'src/lib/web.ts', /paidIsolated/],
  ['圓桌頁送出（單一資格集合）', 'src/pages/RoundtablePage.tsx', /eligibleKeysForPurpose/],
  ['CEO usableKeys', 'src/lib/ceoAgent.ts', /routableKeys\(keys\)/],
  ['CEO locked 付費不試用', 'src/lib/ceoAgent.ts', /paidIsolatedMessage\(named\)/],
  ['llm.chat 最後防線', 'src/lib/llm.ts', /entry\.paidIsolated && !opts\.allowPaidManual/],
  ['llm 生圖最後防線', 'src/lib/llm.ts', /entry\.paidIsolated && !opts\.allowPaidManual/],
  ['modelSync 探測排除付費', 'src/lib/modelSync.ts', /!k\.paidIsolated && k\.autoManaged/],
];
for (const [name, path, re] of ENTRY_SOURCES) {
  check('入口防線：' + name, () => {
    const srcText = readFileSync(new URL('../' + path, import.meta.url), 'utf8');
    assert.match(srcText, re);
  });
}

check('入口防線：沒有任何入口把 allowPaidManual 傳給自動路徑', () => {
  for (const path of [
    'src/lib/parallel.ts', 'src/lib/providerScout.ts', 'src/lib/ceoAgent.ts',
    'src/lib/ceoTools.ts', 'src/lib/tools.ts', 'src/lib/chatStore.ts',
    'src/lib/failureLearning.ts', 'src/lib/modelSync.ts', 'src/pages/RoundtablePage.tsx',
    'src/pages/SettingsPage.tsx',
  ]) {
    const srcText = readFileSync(new URL('../' + path, import.meta.url), 'utf8');
    assert.ok(!srcText.includes('allowPaidManual'), path + ' 不應傳 allowPaidManual');
  }
});

console.log(`\n${passed} passed`);

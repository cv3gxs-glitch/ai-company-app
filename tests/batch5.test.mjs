// Batch 5（v0.50.92）runtime tests：router 死鎖、用途/vision、grouping、
// elite、付費判定、分頁截斷、i18n parity/used-key、util。
// 跑法：node --experimental-transform-types tests/batch5.test.mjs
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import {
  budgetKeyFor,
  diversifyRanked,
  purposesForModel,
  rankCandidates,
  tpmBudgetFor,
  visionForModel,
} from '../src/lib/modelRouter.ts';
import { entryGroupKey } from '../src/lib/keyDedupeCore.ts';
import { applyEliteRoster } from '../src/lib/eliteRosterCore.ts';
import { isPaymentErrorText } from '../src/lib/paidModelCore.ts';
import { mergeDiscovered, parseModelList, parseModelListPage } from '../src/lib/modelSyncCore.ts';
import { addDaysLocal, capMap, capSet, makeId, startOfDayLocal, stripDataUrl } from '../src/lib/util.ts';

let passed = 0;
function check(name, fn) { fn(); passed += 1; console.log('ok -', name); }
const cand = (id, model, extra = {}) => ({
  id, provider: 'groq', model, capabilityScore: 70,
  stats: { samples: 5, avgLatencyMs: 1000, successRate: 1 }, ...extra,
});
const eligibleIds = (ranked) => ranked.filter((r) => r.eligible).map((r) => r.candidate.id);

check('router 死鎖：主力舊版 + 備援新版，舊版可用不被備援擋', () => {
  const oldActive = cand('old', 'llama-3.1-70b-versatile');
  const newReserve = cand('new', 'llama-3.3-70b-versatile', { reserve: true });
  const ranked = rankCandidates([oldActive, newReserve], { kind: 'chat' });
  assert.ok(eligibleIds(ranked).includes('old'), JSON.stringify(ranked.map((r) => [r.candidate.id, r.eligible, r.reasons])));
});

check('router 死鎖：主力超 TPM 時備援可上', () => {
  const oldActive = cand('old', 'llama-3.1-70b-versatile', { baseUrl: 'https://api.groq.com/openai/v1' });
  const reserve = cand('res', 'qwen3-32b', { provider: 'nvidia', reserve: true });
  const ranked = rankCandidates([oldActive, reserve], { kind: 'chat', estimatedPromptTokens: 7000, reservedOutputTokens: 2000 });
  assert.ok(eligibleIds(ranked).includes('res'));
  assert.ok(!eligibleIds(ranked).includes('old'));
});

check('router：主力舊版不被超預算的新版擋', () => {
  const oldActive = cand('old', 'llama-3.1-70b-versatile', { provider: 'nvidia' });
  const newActive = cand('new', 'llama-3.3-70b-versatile', { baseUrl: 'https://api.groq.com/openai/v1' });
  const ranked = rankCandidates([oldActive, newActive], { kind: 'chat', estimatedPromptTokens: 7000, reservedOutputTokens: 2000 });
  assert.ok(eligibleIds(ranked).includes('old'));
});

check('router：全部備援時最新版可用', () => {
  const a = cand('a', 'llama-3.1-70b-versatile', { reserve: true });
  const b = cand('b', 'llama-3.3-70b-versatile', { reserve: true });
  const ranked = rankCandidates([a, b], { kind: 'chat' });
  assert.ok(eligibleIds(ranked).length >= 1);
});

check('diversifyRanked 負分：同供應商重複被罰、不被獎勵', () => {
  const mk = (id, provider, score) => ({
    candidate: cand(id, 'm-' + id, { provider }), eligible: true, score,
    inCooldown: false, purposeMismatch: false, visionMismatch: false, overBudget: false, reasons: [],
  });
  const out = diversifyRanked([mk('a', 'groq', -100), mk('b', 'groq', -99), mk('c', 'nvidia', -90)]);
  assert.equal(out[1].candidate.id, 'c');
});

check('用途：org 前綴剝除、lite/mini 移除 planning/coding', () => {
  assert.ok(purposesForModel('cohere', 'cohere/command-a-plus-05-2026').includes('general'));
  const lite = purposesForModel('gemini', 'gemini-2.5-flash-lite');
  assert.ok(lite.includes('light') && !lite.includes('planning') && !lite.includes('coding'), lite.join(','));
  const mini = purposesForModel('openai', 'openai/gpt-5-mini');
  assert.ok(!mini.includes('planning') && !mini.includes('coding'), mini.join(','));
});

check('visionForModel：依 model id 判定', () => {
  assert.equal(visionForModel('cohere', 'cohere/command-a-vision-07-2025'), true);
  assert.equal(visionForModel('groq', 'llama-3.3-70b-versatile'), false);
  assert.equal(visionForModel('gemini', 'gemini-2.5-flash'), true);
  assert.equal(visionForModel('custom', 'some-unknown-model'), null);
});

check('Groq 預算依 baseUrl、budgetKey 用 hostname', () => {
  assert.ok(tpmBudgetFor('custom', 'https://api.groq.com/openai/v1'));
  assert.equal(tpmBudgetFor('groq', 'https://example.com/v1'), null);
  assert.equal(budgetKeyFor('custom', 'https://API.Groq.com/openai/v1'), 'api.groq.com');
});

check('entryGroupKey：不含明文金鑰、多帳號分開、cohereCode 併 cohere', () => {
  const a = { provider: 'groq', baseUrl: 'https://api.groq.com/openai/v1', apiKey: 'secret-key-123' };
  const b = { ...a, apiKey: 'other-key-456' };
  assert.ok(!entryGroupKey(a).includes('secret-key-123'));
  assert.notEqual(entryGroupKey(a), entryGroupKey(b));
  assert.equal(
    entryGroupKey({ provider: 'cohereCode', baseUrl: 'https://api.cohere.ai/compatibility/v1', apiKey: 'k' }),
    entryGroupKey({ provider: 'cohere', baseUrl: 'https://api.cohere.ai/compatibility/v1', apiKey: 'k' }),
  );
});

const entry = (id, provider, model, extra = {}) => ({
  id, label: provider, provider, model, baseUrl: 'https://x', apiKey: 't', createdAt: 1, autoManaged: true, ...extra,
});

check('elite：多帳號同 provider 各自有額度', () => {
  const models = ['alpha-235b','bravo-120b','charlie-70b','delta-32b','echo-24b','foxtrot-14b','golf-8b'];
  const keys = [
    ...models.map((m, i) => entry('a' + i, 'nvidia', 'nvidia/' + m, { apiKey: 'key-a' })),
    ...models.map((m, i) => entry('b' + i, 'nvidia', 'nvidia/' + m, { apiKey: 'key-b' })),
  ];
  const r = applyEliteRoster(keys);
  assert.equal(r.active, 12);
});

check('elite：非 pool 條目清掉舊 roster', () => {
  const keys = [entry('x', 'groq', 'whisper-large-v3', { roster: 'active', rosterReason: 'old' })];
  const r = applyEliteRoster(keys);
  assert.equal(r.keys[0].roster, undefined);
});

check('付費：價格優先於 :free、強訊號才算付費牆', () => {
  const list = parseModelList('openrouter', {
    data: [
      { id: 'x/model:free', pricing: { prompt: '0.001', completion: '0' } },
      { id: 'y/model', pricing: { prompt: '0', completion: '0', request: '0' } },
      { id: 'z/model:free' },
    ],
  });
  assert.equal(list.find((m) => m.id.startsWith('x/')).free, false);
  assert.equal(list.find((m) => m.id.startsWith('y/')).free, true);
  assert.equal(list.find((m) => m.id.startsWith('z/')).free, true);
  assert.equal(isPaymentErrorText('insufficient quota, try again later'), false);
  assert.equal(isPaymentErrorText('insufficient balance'), true);
  assert.equal(isPaymentErrorText('rate limit exceeded'), false);
  assert.equal(isPaymentErrorText('', 402), true);
});

check('分頁：has_more/last_id、Cloudflare result_info', () => {
  const p1 = parseModelListPage('groq', { data: [{ id: 'a' }], has_more: true, last_id: 'a' });
  assert.equal(p1.truncated, true);
  assert.equal(p1.nextCursor, 'a');
  const p2 = parseModelListPage('cloudflare', {
    result: [{ name: '@cf/meta/llama-3.3-70b-instruct-fp8-fast', task: { name: 'Text Generation' } }],
    result_info: { page: 1, total_pages: 3 },
  });
  assert.equal(p2.truncated, true);
  assert.equal(p2.nextCursor, '2');
});

check('截斷清單不計 miss、不移除', () => {
  const source = entry('src', 'groq', 'openai/gpt-oss-120b', { baseUrl: 'https://api.groq.com/openai/v1', apiKey: 'test' });
  const auto = { ...source, id: 'auto1', model: 'old-model', demoted: false, missCount: 2 };
  const r = mergeDiscovered([source, auto], source, [{ id: 'openai/gpt-oss-120b' }], 1000, new Set(), undefined, { truncated: true });
  assert.ok(r.keys.some((k) => k.id === 'auto1' && !k.demoted));
  assert.deepEqual(r.removed, []);
});

check('util：addDaysLocal 跨月、cap、makeId、stripDataUrl', () => {
  const jan31 = new Date(2026, 0, 31, 12, 0).getTime();
  const feb1 = new Date(addDaysLocal(jan31, 1));
  assert.equal(feb1.getMonth(), 1);
  assert.equal(feb1.getDate(), 1);
  assert.equal(feb1.getHours(), 12);
  assert.equal(new Date(startOfDayLocal(jan31)).getHours(), 0);
  const set = new Set(['a', 'b', 'c']);
  capSet(set, 2);
  assert.deepEqual([...set], ['b', 'c']);
  const map = new Map([['a', 1], ['b', 2], ['c', 3]]);
  capMap(map, 2);
  assert.deepEqual([...map.keys()], ['b', 'c']);
  assert.ok(makeId('x_').startsWith('x_'));
  assert.equal(stripDataUrl('data:image/png;base64,AAA'), 'AAA');
  assert.equal(stripDataUrl('https://example.com/a,b'), 'https://example.com/a,b');
});

check('i18n：8 表 parity、used key 存在、無孤兒', () => {
  const locales = ['zh-Hant', 'zh-Hans', 'en', 'ja', 'ko', 'th', 'vi', 'id'];
  const tables = {};
  for (const loc of locales) {
    const text = readFileSync(new URL('../src/lib/i18n/' + loc + '.ts', import.meta.url), 'utf8');
    tables[loc] = new Set([...text.matchAll(/^\s{2}([a-z0-9_]+):/gm)].map((m) => m[1]));
  }
  const base = tables['zh-Hant'];
  for (const loc of locales) {
    assert.deepEqual([...tables[loc]].sort(), [...base].sort(), loc + ' parity');
  }
  let src = '';
  let srcAll = '';
  const walk = (dir) => {
    for (const name of readdirSync(dir, { withFileTypes: true })) {
      const path = dir + '/' + name.name;
      if (name.isDirectory()) { if (!path.includes('/i18n')) walk(path); }
      else if (/\.(ts|tsx)$/.test(name.name)) {
        const text = readFileSync(path, 'utf8');
        srcAll += text;
        if (name.name !== 'tools.ts') src += text; // tools.ts 有本地 t helper
      }
    }
  };
  walk(new URL('../src', import.meta.url).pathname);
  const used = new Set([...src.matchAll(/\bt\('([a-z0-9_]+)'/g)].map((m) => m[1]));
  for (const key of used) { if (key.endsWith('_')) continue; assert.ok(base.has(key), 'missing i18n key: ' + key); }
  const dyn = ['artifact_kind_', 'artifact_source_', 'wd_', 'mem_cat_', 'goal_status_', 'ui_font_', 'routing_', 'brief_enable_'];
  for (const key of base) {
    assert.ok(srcAll.includes(key) || dyn.some((p) => key.startsWith(p)), 'orphan i18n key: ' + key);
  }
});

console.log(`\n${passed} passed`);

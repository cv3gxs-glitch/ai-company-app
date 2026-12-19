// v0.50.110：驗證硬逾時/取消、寫程式候選放寬（主力一般模型進、專家排除）
import assert from 'node:assert/strict';
import { withHardTimeout, isVerifyCancelled } from '../src/lib/modelVerifyCore.ts';
import { eligibleKeysForPurpose } from '../src/lib/modelEligibilityCore.ts';
import { purposeAllowed, purposesForModel } from '../src/lib/modelRouter.ts';

let passed = 0;
async function check(name, fn) { await fn(); passed += 1; console.log('ok -', name); }

await check('硬逾時：底層不理 abort 也強制放棄（卡最後一顆修復）', async () => {
  const started = Date.now();
  await assert.rejects(
    withHardTimeout(() => new Promise(() => {}), 60),
    /探測逾時/,
  );
  assert.ok(Date.now() - started < 1000);
});

await check('停止驗證：外部 signal 立刻取消', async () => {
  const ctl = new AbortController();
  const p = withHardTimeout(() => new Promise(() => {}), 60_000, ctl.signal);
  ctl.abort();
  await assert.rejects(p, (e) => isVerifyCancelled(e));
});

await check('正常完成不受硬逾時影響', async () => {
  assert.equal(await withHardTimeout(async () => '好', 1000), '好');
});

const now = Date.now();
const key = (id, provider, model, extra = {}) => ({
  id, provider, model, label: provider + ' ' + model,
  apiKey: 'k', baseUrl: 'https://example.com/v1', roster: 'active', ...extra,
});
const verified = (provider, model) => ({
  key: provider + ':' + model, provider, model, status: 'verified',
  verifiedAt: now, lastAttemptAt: now, latencyMs: 500, detail: '', source: 'probe', simStatus: 'pass',
});
const keys = [
  key('g1', 'gemini', 'gemini-flash-lite-latest'),
  key('c1', 'cohere', 'command-a-plus-05-2026'),
  key('n1', 'cohere', 'north-mini-code-1.0'),
  key('t1', 'cohere', 'command-a-translate-08-2025'),
  key('v1', 'cohere', 'command-a-vision-07-2025'),
  key('a1', 'agnes', 'agnes-3.0-flash'),
];
const byKey = Object.fromEntries(keys.map((k) => [k.provider + ':' + k.model, verified(k.provider, k.model)]));

await check('寫程式候選放寬：Gemini flash/command-a/Agnes 主力進、north-mini 專家進', () => {
  const ids = eligibleKeysForPurpose(keys, 'coding', byKey, { tier: 'active', now }).map((k) => k.id);
  assert.ok(ids.includes('g1'), 'gemini flash 應進 coding 候選: ' + ids);
  assert.ok(ids.includes('c1'), 'command-a 應進 coding 候選: ' + ids);
  assert.ok(ids.includes('a1'), 'agnes 主力應進 coding 候選: ' + ids);
  assert.ok(ids.includes('n1'), 'north-mini-code 專家應進: ' + ids);
});

await check('翻譯/vision 專家仍排除 coding', () => {
  const ids = eligibleKeysForPurpose(keys, 'coding', byKey, { tier: 'active', now }).map((k) => k.id);
  assert.ok(!ids.includes('t1') && !ids.includes('v1'), ids.join(','));
  assert.equal(purposeAllowed(purposesForModel('cohere', 'command-a-translate-08-2025'), 'coding'), false);
  assert.equal(purposeAllowed(purposesForModel('cohere', 'command-a-vision-07-2025'), 'coding'), false);
  assert.equal(purposeAllowed(purposesForModel('gemini', 'gemini-flash-lite-latest'), 'coding'), true);
  // north-mini-code 仍寫程式專用，不進一般
  assert.deepEqual(purposesForModel('cohere', 'north-mini-code-1.0'), ['coding']);
});

console.log(`verify-timeout-coding: ${passed} passed`);

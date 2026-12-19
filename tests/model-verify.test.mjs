// 免費模型實測驗證（v0.50.98）：分類、資格、專家漏修、路由硬擋。
import assert from 'node:assert/strict';
import {
  classifyVerifyError,
  isIncompatibleModelName,
  isVisionSpecialistName,
  summarizeVerify,
  verifyDue,
  verifyGateOf,
} from '../src/lib/modelVerifyCore.ts';
import { purposesForModel, rankCandidates } from '../src/lib/modelRouter.ts';
import { classifyBrainTier, specialistKindOf } from '../src/lib/brainTierCore.ts';

let passed = 0;
function check(name, fn) { fn(); passed += 1; console.log('ok -', name); }
const DAY = 86_400_000;
const now = 1_800_000_000_000;
const rec = (status, ageDays = 0) => ({
  key: 'p:m', provider: 'p', model: 'm', status,
  verifiedAt: status === 'verified' ? now - ageDays * DAY : 0,
  lastAttemptAt: now - ageDays * DAY, latencyMs: 1000, detail: '', source: 'probe',
});

check('sys/systemone 型號名稱判定不相容', () => {
  assert.equal(isIncompatibleModelName('agnes-sys1-1.0'), true);
  assert.equal(isIncompatibleModelName('agnes-3.0-pro'), false);
  assert.deepEqual(purposesForModel('agnes', 'agnes-sys1-1.0'), []);
});

check('vision 專家只做看圖，不進 general', () => {
  assert.equal(isVisionSpecialistName('command-a-vision-07-2025'), true);
  assert.equal(isVisionSpecialistName('gemini-2.5-flash'), false);
  assert.deepEqual(purposesForModel('cohere', 'command-a-vision-07-2025', true), ['vision']);
  assert.equal(specialistKindOf('cohere', 'command-a-vision-07-2025'), '看圖專家');
  const v = classifyBrainTier({ id: 'x', provider: 'cohere', model: 'command-a-vision-07-2025', verifyGate: 'active', verifyStatus: 'verified' });
  assert.equal(v.tier, 'worker');
});

check('錯誤分類：付費/不相容/金鑰/逾時/其他', () => {
  assert.equal(classifyVerifyError('HTTP 402 payment required', 402).status, 'paid');
  assert.equal(classifyVerifyError('模型 agnes-sys1-1.0 是 System One 模型，請使用 /v1/systemone', 400).status, 'incompatible');
  assert.equal(classifyVerifyError('bad request', 400).status, 'incompatible');
  assert.equal(classifyVerifyError('invalid api key', 401).status, 'auth');
  assert.equal(classifyVerifyError('回應逾時（太久沒有新內容）').status, 'timeout');
  assert.equal(classifyVerifyError('rate limit', 429).status, 'error');
});

check('資格：已驗證主力、未驗證/逾時備援、不相容/金鑰擋、過期備援', () => {
  assert.equal(verifyGateOf(rec('verified', 3), now), 'active');
  assert.equal(verifyGateOf(rec('verified', 20), now), 'reserve');
  assert.equal(verifyGateOf(undefined, now), 'reserve');
  assert.equal(verifyGateOf(rec('timeout'), now), 'reserve');
  assert.equal(verifyGateOf(rec('incompatible'), now), 'blocked');
  assert.equal(verifyGateOf(rec('auth'), now), 'blocked');
  assert.equal(verifyGateOf(rec('paid'), now), 'blocked');
});

check('到期：未驗證要測、已驗證一週重驗、定案不重打、失敗一天後', () => {
  assert.equal(verifyDue(undefined, now), true);
  assert.equal(verifyDue(rec('verified', 3), now), false);
  assert.equal(verifyDue(rec('verified', 8), now), true);
  assert.equal(verifyDue(rec('paid', 30), now), false);
  assert.equal(verifyDue(rec('incompatible', 30), now), false);
  assert.equal(verifyDue(rec('error', 0), now), false);
  assert.equal(verifyDue(rec('error', 2), now), true);
  assert.equal(verifyDue(rec('verified', 1), now, true), true);
});

check('未驗證不當大腦，已驗證強模型可當大腦', () => {
  const base = { id: 'x', provider: 'nvidia', model: 'minimax-m3.1-flash' };
  assert.equal(classifyBrainTier({ ...base, verifyGate: 'reserve', verifyStatus: 'unverified' }).tier, 'worker');
  const strong = classifyBrainTier({ id: 'y', provider: 'cohere', model: 'command-a-plus-05-2026', verifyGate: 'active', verifyStatus: 'verified', simStatus: 'pass' });
  assert.equal(strong.tier, 'brain');
});

check('路由：不相容硬擋、未驗證備援有主力時不路由、全備援時啟用', () => {
  const cand = (id, extra) => ({ id, provider: 'p', model: id, purposes: ['general'], stats: { samples: 3, avgLatencyMs: 1000, successRate: 1 }, ...extra });
  const ranked = rankCandidates([
    cand('good', { verifyStatus: 'verified' }),
    cand('sys', { verifyStatus: 'incompatible' }),
    cand('new', { verifyStatus: 'unverified', reserve: true }),
  ], { kind: 'general' }, { now });
  const byId = Object.fromEntries(ranked.map((r) => [r.candidate.id, r]));
  assert.equal(byId.good.eligible, true);
  assert.equal(byId.sys.eligible, false);
  assert.equal(byId.new.eligible, false);
  const allReserve = rankCandidates([
    cand('new', { verifyStatus: 'unverified', reserve: true }),
  ], { kind: 'general' }, { now });
  assert.equal(allReserve[0].eligible, true);
});

check('彙總計數', () => {
  const byKey = { 'p:a': rec('verified'), 'p:b': rec('timeout') };
  const s = summarizeVerify([{ provider: 'p', model: 'a' }, { provider: 'p', model: 'b' }, { provider: 'p', model: 'c' }], byKey);
  assert.deepEqual([s.verified, s.timeout, s.unverified], [1, 1, 1]);
});

console.log(`model-verify: ${passed} passed`);

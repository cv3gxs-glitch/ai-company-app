// 真實情境測試（v0.50.109）：CEO 模擬提示/解析、錯誤分類、
// 模擬不過不當大腦/主力、產物片段清理。
import assert from 'node:assert/strict';
import { buildCeoSimPrompt, classifyModelFailure, isTransientSimFailure, judgeCeoSimReply } from '../src/lib/modelSimCore.ts';
import { effectiveSimStatus, verifyDue, verifyGateOf } from '../src/lib/modelVerifyCore.ts';
import { classifyBrainTier } from '../src/lib/brainTierCore.ts';
import { cleanArtifactRecords, isFragmentArtifact } from '../src/lib/artifactCleanupCore.ts';

let passed = 0;
function check(name, fn) { fn(); passed += 1; console.log('ok -', name); }
const DAY = 86_400_000;
const now = 1_800_000_000_000;
const rec = (extra = {}) => ({
  key: 'gemini:gemini-2.5-flash', provider: 'gemini', model: 'gemini-2.5-flash',
  status: 'verified', verifiedAt: now, lastAttemptAt: now, latencyMs: 900,
  detail: '', source: 'probe', ...extra,
});

check('CEO 模擬提示是長提示＋工具清單＋規則＋格式要求', () => {
  const { systemPrompt, userPrompt } = buildCeoSimPrompt();
  assert.ok(systemPrompt.length > 3000, 'system prompt 應數千字，實際 ' + systemPrompt.length);
  assert.match(systemPrompt, /web_search/);
  assert.match(systemPrompt, /<ceo>/);
  assert.match(userPrompt, /湖口/);
});

check('模擬回覆解析：照格式過、聊天式/壞 JSON/空回覆不過', () => {
  assert.equal(judgeCeoSimReply('<ceo>[{"tool":"web_search","args":{"query":"湖口景點"}}]</ceo>').ok, true);
  assert.equal(judgeCeoSimReply('湖口有老街和好客文創園區').ok, false);
  assert.equal(judgeCeoSimReply('<ceo>[{tool:web_search}]</ceo>').ok, false);
  assert.equal(judgeCeoSimReply('').ok, false);
  assert.equal(judgeCeoSimReply('<ceo>[{"tool":"不存在的工具","args":{}}]</ceo>').ok, false);
});

check('錯誤分類：429/404/400/空回覆給中文原因', () => {
  assert.match(classifyModelFailure('rate limit', 429).reasonZh, /429 額度/);
  assert.equal(classifyModelFailure('model not found', 404).status, 'incompatible');
  assert.match(classifyModelFailure('bad request', 400).reasonZh, /400/);
  assert.match(classifyModelFailure('reasoning_empty').reasonZh, /回空/);
  assert.match(classifyModelFailure('timeout').reasonZh, /逾時/);
});

check('基本過模擬不過：不進主力（gate reserve）、不當大腦', () => {
  assert.equal(verifyGateOf(rec({ simStatus: 'pass' }), now), 'active');
  assert.equal(verifyGateOf(rec({ simStatus: 'fail' }), now), 'reserve');
  const base = {
    id: 'x', provider: 'gemini', model: 'gemini-2.5-flash',
    verifyGate: 'active', verifyStatus: 'verified',
  };
  // flash 先驗低，用 command-a-plus 驗大腦門檻路徑
  const strong = { ...base, provider: 'cohere', model: 'command-a-plus-05-2026' };
  assert.equal(classifyBrainTier({ ...strong, simStatus: 'pass' }).tier, 'brain');
  const fail = classifyBrainTier({ ...strong, simStatus: 'fail', simDetail: '429 額度' });
  assert.equal(fail.tier, 'worker');
  assert.equal(fail.reason, 'sim');
  assert.equal(classifyBrainTier({ ...strong, simStatus: 'none' }).tier, 'worker');
});

check('模擬到期：主力候選沒測過立刻測、失敗一天後重測、通過不重測', () => {
  assert.equal(verifyDue(rec(), now, false, true), true);
  assert.equal(verifyDue(rec({ simStatus: 'pass', simAt: now }), now, false, true), false);
  assert.equal(verifyDue(rec({ simStatus: 'fail', simAt: now }), now, false, true), false);
  assert.equal(verifyDue(rec({ simStatus: 'fail', simAt: now - 2 * DAY }), now, false, true), true);
  assert.equal(verifyDue(rec(), now, false, false), false); // 非主力候選不因模擬到期
});

check('sim 暫時性失敗 v0.50.111：429/逾時/413 是 untested 不是 fail', () => {
  assert.equal(isTransientSimFailure(classifyModelFailure('rate limit', 429)), true);
  assert.equal(isTransientSimFailure(classifyModelFailure('探測逾時（30 秒無回應）')), true);
  assert.equal(isTransientSimFailure(classifyModelFailure('context length exceeded', 413)), true);
  assert.equal(isTransientSimFailure(classifyModelFailure('bad request', 400)), false);
  // untested：gate 不降備援、大腦仍需 pass、1 小時後重測（不等 fail 的一天）
  assert.equal(verifyGateOf(rec({ simStatus: 'untested', simDetail: '429 額度' }), now), 'active');
  assert.equal(verifyDue(rec({ simStatus: 'untested', simAt: now }), now, false, true), false);
  assert.equal(verifyDue(rec({ simStatus: 'untested', simAt: now - 2 * 3_600_000 }), now, false, true), true);
  const strong = {
    id: 'x', provider: 'deepseek', model: 'deepseek-v4-flash',
    verifyGate: 'active', verifyStatus: 'verified',
  };
  const untested = classifyBrainTier({ ...strong, simStatus: 'untested', simDetail: '429 額度用完' });
  assert.equal(untested.tier, 'worker');
  assert.match(untested.detail, /未測成/);
  assert.equal(classifyBrainTier({ ...strong, simStatus: 'pass' }).tier, 'brain');
});

check('舊 sim fail 紀錄遷移：detail 是 429/逾時/413 視同 untested', () => {
  assert.equal(effectiveSimStatus({ simStatus: 'fail', simDetail: '429 額度用完或限流' }), 'untested');
  assert.equal(effectiveSimStatus({ simStatus: 'fail', simDetail: '逾時（太久沒有回覆）' }), 'untested');
  assert.equal(effectiveSimStatus({ simStatus: 'fail', simDetail: '請求太長，超過上限' }), 'untested');
  assert.equal(effectiveSimStatus({ simStatus: 'fail', simDetail: '沒照工具格式回覆' }), 'fail');
  assert.equal(verifyGateOf(rec({ simStatus: 'fail', simDetail: '429 額度' }), now), 'active');
  assert.equal(verifyGateOf(rec({ simStatus: 'fail', simDetail: '沒照工具格式回覆' }), now), 'reserve');
});

check('產物片段判定：章節卡/網頁內容是碎片，報告/圖片/圓桌保留', () => {
  assert.equal(isFragmentArtifact({ kind: 'text', source: 'ceo', tool: 'artifact-card', label: '主要景點' }), true);
  assert.equal(isFragmentArtifact({ kind: 'text', source: 'ceo', label: '網頁內容：https://example.com' }), true);
  assert.equal(isFragmentArtifact({ kind: 'text', source: 'ceo', label: 'OCR 辨識結果' }), true);
  assert.equal(isFragmentArtifact({ kind: 'text', source: 'ceo', tool: 'report-autosave', label: '湖口景點' }), false);
  assert.equal(isFragmentArtifact({ kind: 'image', source: 'ceo', label: '圖' }), false);
  assert.equal(isFragmentArtifact({ kind: 'text', source: 'roundtable', label: '台股' }), false);
  assert.equal(isFragmentArtifact({ kind: 'apk', source: 'build', label: 'APK' }), false);
});

check('產物清理：截圖情境碎片全清、報告去重留檔案版', () => {
  const mk = (id, extra) => ({
    id, kind: 'text', createdAt: now, source: 'ceo', label: id,
    locatorType: 'storage-ref', locator: 'ref:' + id, ...extra,
  });
  const cleaned = cleanArtifactRecords([
    mk('a', { tool: 'artifact-card', label: '主要景點' }),
    mk('b', { tool: 'report-autosave', label: '主要景點', taskId: 't1' }),
    mk('c', { label: '網頁內容：https://fullfenblog.tw/hukou/' }),
    mk('d', { tool: 'artifact-card', label: '員林市' }),
    mk('e', { tool: 'report-autosave', label: '主要景點', taskId: 't1', locatorType: 'file', locator: 'file:///report.md' }),
    mk('f', { kind: 'image', label: '景點圖' }),
  ]);
  assert.deepEqual(cleaned.map((r) => r.id).sort(), ['e', 'f']);
});

console.log(`model-sim: ${passed} passed`);

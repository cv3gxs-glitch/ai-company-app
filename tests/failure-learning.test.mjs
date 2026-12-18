// 失敗學習＋模型能力健康（v0.50.79）runtime tests：注意事項推導／去重／到期／
// 注入預算、探測評分（JSON／格式／工具）、連敗降權與恢復、節流、router 健康權重。
// 跑法：node --experimental-transform-types tests/failure-learning.test.mjs
import assert from 'node:assert/strict';
import {
  applyProbeOutcome,
  combineProbeScore,
  deriveCautionNotes,
  emptyHealth,
  formatCautionPrompt,
  healthCapabilityDelta,
  healthLatencyFactor,
  isTransientProbeError,
  mergeCautionNotes,
  probeDue,
  scoreJsonProbe,
  scoreToolProbe,
  CAUTION_EXPIRY_MS,
  CAUTION_MAX_NOTES,
  CAUTION_PROMPT_BUDGET,
} from '../src/lib/failureLearningCore.ts';
import { rankCandidates } from '../src/lib/modelRouter.ts';

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log('ok -', name);
}

const NOW = 1_800_000_000_000;
const DAY = 86_400_000;
const diag = (over) => ({
  t: NOW - DAY,
  category: 'rate_limit',
  source: 'llm.chat',
  message: '429 rate limit',
  meta: { provider: 'groq', model: 'llama-3.1-8b-instant', task: 'chat' },
  ...over,
});

check('模型×任務失敗 >=3 推導注意事項，<3 不推導', () => {
  assert.equal(deriveCautionNotes([diag(), diag()], [], NOW).length, 0);
  const notes = deriveCautionNotes([diag(), diag(), diag()], [], NOW);
  assert.equal(notes.length, 1);
  assert.equal(notes[0].kind, 'model-task');
  assert.equal(notes[0].count, 3);
  assert.match(notes[0].text, /groq\/llama-3\.1-8b-instant/);
  assert.match(notes[0].text, /限流/);
  assert.equal(notes[0].expiresAt, notes[0].lastSeen + CAUTION_EXPIRY_MS);
});

check('不同任務分開計、舊紀錄（>14天）與使用者取消不計', () => {
  const entries = [
    diag(), diag(),
    diag({ meta: { provider: 'groq', model: 'llama-3.1-8b-instant', task: 'coding' } }),
    diag({ t: NOW - 20 * DAY }), diag({ t: NOW - 20 * DAY }), diag({ t: NOW - 20 * DAY }),
    diag({ category: 'user_cancel' }), diag({ category: 'user_cancel' }), diag({ category: 'user_cancel' }),
  ];
  assert.equal(deriveCautionNotes(entries, [], NOW).length, 0);
});

check('工具參數錯誤 >=2 推導；非參數工具錯誤不推導', () => {
  const param = (tool) => ({
    t: NOW - DAY, category: 'tool', source: 'ceo.tool.' + tool,
    message: '缺少必填參數 path', meta: { tool, param: true },
  });
  const other = {
    t: NOW - DAY, category: 'tool', source: 'ceo.tool.web_fetch',
    message: '連線失敗', meta: { tool: 'web_fetch', param: false },
  };
  const notes = deriveCautionNotes([param('write_file'), param('write_file'), other, other, other], [], NOW);
  assert.equal(notes.length, 1);
  assert.equal(notes[0].kind, 'tool-param');
  assert.match(notes[0].text, /write_file/);
});

check('重複動作與慢模型推導', () => {
  const repeat = {
    t: NOW - DAY, category: 'tool', source: 'ceo.repeat-action',
    message: '連續 3 次相同參數呼叫 edit_file', meta: { tool: 'edit_file', streak: 3 },
  };
  const perf = [0, 1, 2].map((i) => ({
    name: '模型呼叫', ms: 30_000, at: NOW - DAY - i * 1000, detail: 'SlowModel',
  }));
  const notes = deriveCautionNotes([repeat, repeat], perf, NOW);
  assert.deepEqual(notes.map((n) => n.kind).sort(), ['model-slow', 'tool-repeat']);
});

check('合併去重：同 key 一條、firstSeen 取最早、到期往後延', () => {
  const derived1 = deriveCautionNotes([diag(), diag(), diag()], [], NOW);
  const later = NOW + 5 * DAY;
  const derived2 = deriveCautionNotes(
    [diag({ t: later - DAY }), diag({ t: later - DAY }), diag({ t: later - DAY }), diag({ t: later - DAY })],
    [], later,
  );
  const merged = mergeCautionNotes(derived1, derived2, later);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].count, 4);
  assert.equal(merged[0].firstSeen, derived1[0].firstSeen);
  assert.equal(merged[0].expiresAt, derived2[0].lastSeen + CAUTION_EXPIRY_MS);
});

check('過期注意事項清掉、未再推導的保留到到期、上限 12 條', () => {
  const mk = (i, expiresAt) => ({
    id: 'k' + i, key: 'k' + i, kind: 'model-task', text: '注意 ' + i,
    count: 3, firstSeen: NOW - DAY, lastSeen: NOW - DAY, expiresAt,
  });
  const expired = mk(99, NOW - 1);
  const alive = mk(1, NOW + DAY);
  assert.deepEqual(mergeCautionNotes([expired, alive], [], NOW).map((n) => n.key), ['k1']);
  const many = Array.from({ length: 20 }, (_, i) => mk(i, NOW + DAY));
  assert.equal(mergeCautionNotes(many, [], NOW).length, CAUTION_MAX_NOTES);
});

check('注入預算 600 字：整行取捨、不超預算、過期不注入', () => {
  const notes = Array.from({ length: 12 }, (_, i) => ({
    id: 'k' + i, key: 'k' + i, kind: 'model-task',
    text: '第 ' + i + ' 條注意事項，內容刻意寫長一點來測試預算截斷行為是否整行取捨不切半句。',
    count: 12 - i, firstSeen: NOW - DAY, lastSeen: NOW - DAY, expiresAt: NOW + DAY,
  }));
  const text = formatCautionPrompt(notes, NOW);
  assert.ok(text.length <= CAUTION_PROMPT_BUDGET, 'len=' + text.length);
  assert.match(text, /失敗學習注意事項/);
  assert.equal(formatCautionPrompt(notes.map((n) => ({ ...n, expiresAt: NOW - 1 })), NOW), '');
  assert.equal(formatCautionPrompt([], NOW), '');
});

check('JSON 探測評分：正確／fence 扣格式／值錯誤／非 JSON', () => {
  assert.deepEqual(scoreJsonProbe('{"ok":true,"answer":7}'), { json: true, format: true });
  assert.deepEqual(scoreJsonProbe('```json\n{"ok":true,"answer":7}\n```'), { json: true, format: false });
  assert.deepEqual(scoreJsonProbe('好的：{"ok":true,"answer":7}'), { json: false, format: false });
  assert.deepEqual(scoreJsonProbe('{"ok":true,"answer":8}'), { json: false, format: false });
  assert.deepEqual(scoreJsonProbe('{"ok":true,"answer":7,"extra":1}'), { json: true, format: false });
  assert.deepEqual(scoreJsonProbe(''), { json: false, format: false });
});

check('工具探測與總分：40+30+30', () => {
  assert.equal(scoreToolProbe([{ name: 'probe_ping', args: { n: 7 } }]), true);
  assert.equal(scoreToolProbe([{ name: 'probe_ping', args: { n: 8 } }]), false);
  assert.equal(scoreToolProbe([{ name: 'other', args: { n: 7 } }]), false);
  assert.equal(scoreToolProbe(undefined), false);
  assert.equal(combineProbeScore('{"ok":true,"answer":7}', [{ name: 'probe_ping', args: { n: 7 } }]).score, 100);
  assert.equal(combineProbeScore('{"ok":true,"answer":7}', undefined).score, 70);
  assert.equal(combineProbeScore('亂回', [{ name: 'probe_ping', args: { n: 7 } }]).score, 30);
  assert.equal(combineProbeScore('亂回', undefined).score, 0);
});

check('暫時性錯誤判定：限流／逾時／金鑰不算能力失敗', () => {
  assert.equal(isTransientProbeError('HTTP 429 rate limit'), true);
  assert.equal(isTransientProbeError('請求逾時'), true);
  assert.equal(isTransientProbeError('401 unauthorized api key'), true);
  assert.equal(isTransientProbeError('400 tools not supported'), false);
  assert.equal(isTransientProbeError('invalid parameter'), false);
});

check('連續 3 次能力失敗降權、>=80 恢復、EMA 更新', () => {
  let r = emptyHealth('groq', 'm1');
  r = applyProbeOutcome(r, 30, NOW);
  assert.equal(r.score, 30);
  assert.equal(r.demoted, false);
  r = applyProbeOutcome(r, 30, NOW + DAY);
  assert.equal(r.demoted, false);
  r = applyProbeOutcome(r, 30, NOW + 2 * DAY);
  assert.equal(r.consecutiveFail, 3);
  assert.equal(r.demoted, true);
  r = applyProbeOutcome(r, 100, NOW + 3 * DAY);
  assert.equal(r.demoted, false);
  assert.equal(r.consecutiveFail, 0);
  assert.equal(r.score, 65); // EMA: 30*0.5+100*0.5
  assert.equal(r.probes, 4);
});

check('最近 3 次平均 <50 也降權（不需連敗）', () => {
  let r = emptyHealth('groq', 'm2');
  r = applyProbeOutcome(r, 0, NOW);
  r = applyProbeOutcome(r, 70, NOW + DAY); // 非連敗
  assert.equal(r.demoted, false);
  r = applyProbeOutcome(r, 30, NOW + 2 * DAY); // 平均 33 <50
  assert.equal(r.demoted, true);
});

check('探測節流：一週內不到期、手動 force 到期、從未探測到期', () => {
  const r = { ...emptyHealth('groq', 'm3'), lastProbeAt: NOW };
  assert.equal(probeDue(r, NOW + 6 * DAY), false);
  assert.equal(probeDue(r, NOW + 7 * DAY), true);
  assert.equal(probeDue(r, NOW + DAY, true), true);
  assert.equal(probeDue(undefined, NOW), true);
});

check('健康權重：能力調整與延遲倍率', () => {
  assert.equal(healthCapabilityDelta(null), 0);
  assert.equal(healthCapabilityDelta(100), 6);
  assert.equal(healthCapabilityDelta(10), -12);
  assert.equal(healthLatencyFactor(null), 1);
  assert.equal(healthLatencyFactor(30), 1.6);
  assert.equal(healthLatencyFactor(60), 1.25);
  assert.equal(healthLatencyFactor(90), 0.92);
});

check('router 健康權重：低健康分在能力與速度排序都往後', () => {
  const healthy = {
    id: 'healthy', provider: 'gemini', model: 'gemini-2.5-flash',
    capabilityScore: 70, healthScore: 95,
    stats: { samples: 5, avgLatencyMs: 2000, successRate: 1 },
  };
  const sick = {
    id: 'sick', provider: 'groq', model: 'llama-3.1-8b-instant',
    capabilityScore: 70, healthScore: 20,
    stats: { samples: 5, avgLatencyMs: 2000, successRate: 1 },
  };
  const cap = rankCandidates([sick, healthy], { kind: 'general' }, { preference: 'quality' });
  assert.equal(cap[0].candidate.id, 'healthy');
  const spd = rankCandidates([sick, healthy], { kind: 'chat' }, { preference: 'speed' });
  assert.equal(spd[0].candidate.id, 'healthy');
  // 沒健康分的模型不受影響（不獎不罰）：同條件照原順序 tie-break
  const unknown = { ...sick, id: 'unknown', healthScore: null };
  const base = rankCandidates([unknown, healthy], { kind: 'chat' }, { preference: 'speed' });
  assert.ok(base[0].score <= base[1].score);
});

console.log('\n' + passed + ' passed');

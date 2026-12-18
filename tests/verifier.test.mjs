// 驗證分離（v0.50.81）runtime tests：checklist 解析、供應商排除、
// 退回上限（共用計數）、skip 規則、智慧截斷、徽章。
// 跑法：node --experimental-transform-types tests/verifier.test.mjs
import assert from 'node:assert/strict';
import {
  VERIFIER_INPUT_CAP,
  VERIFIER_MAX_BOUNCES,
  blockingIssues,
  buildVerifierInput,
  decideVerifier,
  formatVerificationBadge,
  importantKindOf,
  orderVerifierRanked,
  parseVerifierVerdict,
  rankVerifierCandidates,
  truncateSmart,
  verifierBounceLine,
  verifierGate,
  verifierSystemPrompt,
} from '../src/lib/verifierCore.ts';

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log('ok -', name);
}

// ---- checklist 解析 ----
check('解析：pass 無問題', () => {
  const v = parseVerifierVerdict('{"verdict":"pass","issues":[]}');
  assert.deepEqual(v, { verdict: 'pass', issues: [] });
});
check('解析：issues 含 category/severity/evidence，code fence 與雜訊容忍', () => {
  const v = parseVerifierVerdict(
    '檢查結果如下：\n```json\n{"verdict":"issues","issues":[' +
      '{"category":"numbers_dates","severity":"high","detail":"金額前後不一致","evidence":"前面寫 1000、後面寫 1200"},' +
      '{"category":"format","severity":"low","detail":"標題層級不一"}]}\n```',
  );
  assert.equal(v.verdict, 'issues');
  assert.equal(v.issues.length, 2);
  assert.equal(v.issues[0].category, 'numbers_dates');
  assert.equal(v.issues[0].severity, 'high');
  assert.match(v.issues[0].evidence, /1200/);
});
check('解析：中文 category/severity 別名', () => {
  const v = parseVerifierVerdict(
    '{"verdict":"issues","issues":[{"category":"無依據宣稱","severity":"嚴重","detail":"宣稱已寄出但無證據"}]}',
  );
  assert.equal(v.issues[0].category, 'unsupported_claims');
  assert.equal(v.issues[0].severity, 'high');
});
check('解析：pass 卻列了問題 → 以問題為準；字串 issue 與 missing 欄位相容', () => {
  const v = parseVerifierVerdict('{"verdict":"pass","missing":["漏了第二項需求"]}');
  assert.equal(v.verdict, 'issues');
  assert.equal(v.issues[0].category, 'completeness');
  assert.equal(v.issues[0].severity, 'medium');
});
check('解析：去重、封頂 8、空 detail 丟棄', () => {
  const issues = Array.from({ length: 12 }, (_, i) => ({
    category: 'consistency', severity: 'medium', detail: '問題' + i,
  }));
  issues.push({ category: 'consistency', severity: 'medium', detail: '問題0' });
  issues.push({ category: 'format', severity: 'low', detail: '  ' });
  const v = parseVerifierVerdict(JSON.stringify({ verdict: 'issues', issues }));
  assert.equal(v.issues.length, 8);
});
check('解析：無法解析／宣告有問題卻無具體問題 → null（fail-open）', () => {
  assert.equal(parseVerifierVerdict('我覺得還可以'), null);
  assert.equal(parseVerifierVerdict('{"verdict":"issues","issues":[]}'), null);
  assert.equal(parseVerifierVerdict(''), null);
  assert.equal(parseVerifierVerdict('{"foo":1}'), null);
});
check('prompt：五項 checklist 與 JSON 規格齊全', () => {
  const p = verifierSystemPrompt();
  for (const k of ['completeness', 'unsupported_claims', 'numbers_dates', 'consistency', 'format']) {
    assert.ok(p.includes(k), k);
  }
  assert.match(p, /"verdict"/);
});

// ---- 退回上限（共用計數） ----
check('退回：high/medium 退回、達上限 2 接受註明、low 不擋', () => {
  const bad = parseVerifierVerdict(
    '{"verdict":"issues","issues":[{"category":"completeness","severity":"high","detail":"漏項"}]}',
  );
  assert.equal(decideVerifier(0, bad), 'bounce');
  assert.equal(decideVerifier(1, bad), 'bounce');
  assert.equal(decideVerifier(2, bad), 'accept-with-note');
  assert.equal(decideVerifier(5, bad), 'accept-with-note');
  const lowOnly = parseVerifierVerdict(
    '{"verdict":"issues","issues":[{"category":"format","severity":"low","detail":"小瑕疵"}]}',
  );
  assert.equal(blockingIssues(lowOnly).length, 0);
  assert.equal(decideVerifier(0, lowOnly), 'accept');
  assert.equal(decideVerifier(0, { verdict: 'pass', issues: [] }), 'accept');
  assert.equal(VERIFIER_MAX_BOUNCES, 2);
});
check('退回訊息：含分類、嚴重度與次數', () => {
  const line = verifierBounceLine(
    [{ category: 'numbers_dates', severity: 'high', detail: '日期寫錯', evidence: '2026-13-01' }],
    1,
  );
  assert.match(line, /1\/2/);
  assert.match(line, /數字／日期/);
  assert.match(line, /2026-13-01/);
});

// ---- skip / gate 規則 ----
const gate = (over) => verifierGate({
  enabled: true, tier: 'normal', kind: 'assistant',
  requirement: '幫我整理一下', output: '整理好了。', ...over,
});
check('gate：hard／計畫／報告需求／長答覆 → verify', () => {
  assert.equal(gate({ tier: 'hard' }).mode, 'verify');
  assert.equal(gate({ isPlan: true }).important, 'plan');
  assert.equal(gate({ planNeeded: true }).mode, 'verify');
  assert.equal(gate({ requirement: '幫我做一份市場分析報告' }).important, 'report');
  assert.equal(gate({ output: 'x'.repeat(1500) }).important, 'long');
  assert.equal(gate({ output: '## 結論\n' + '內容'.repeat(400) }).mode, 'verify');
});
check('gate：simple 短產出跳過、simple 長產出仍驗證', () => {
  assert.equal(gate({ tier: 'simple', requirement: '現在幾點', output: '三點。' }).mode, 'skip');
  assert.equal(gate({ tier: 'simple', output: 'x'.repeat(2000) }).mode, 'verify');
});
check('gate：normal 一般任務維持輕量自檢；設定關閉不驗證', () => {
  assert.equal(gate({}).mode, 'light');
  assert.equal(gate({ kind: 'app', requirement: '把按鈕改紅色', output: '改好了' }).mode, 'light');
  assert.equal(gate({ enabled: false, tier: 'hard' }).mode, 'light');
});
check('importantKindOf：hard 優先於長度、計畫優先', () => {
  assert.equal(importantKindOf({ tier: 'hard', requirement: '', output: 'x'.repeat(3000) }), 'hard');
  assert.equal(importantKindOf({ tier: 'normal', requirement: '', output: '', isPlan: true }), 'plan');
  assert.equal(importantKindOf({ tier: 'normal', requirement: '你好', output: '你好' }), null);
});

// ---- 供應商排除（ModelRouter 排序） ----
const cand = (id, provider, model, extra = {}) => ({
  id, provider, model, label: provider + '/' + model,
  purposes: ['chat', 'general', 'planning', 'light', 'roundtable'], ...extra,
});
check('排除：不同供應商排最前，作者本人永遠排除', () => {
  const ranked = rankVerifierCandidates(
    [
      cand('a1', 'gemini', 'gemini-2.5-pro'),
      cand('a2', 'gemini', 'gemini-2.5-flash'),
      cand('b1', 'groq', 'llama-3.3-70b'),
      cand('c1', 'cohere', 'command-a-plus-05-2026'),
    ],
    { provider: 'gemini', id: 'a1' },
  );
  assert.ok(!ranked.some((r) => r.candidate.id === 'a1'));
  assert.notEqual(ranked[0].candidate.provider, 'gemini');
  // 同供應商（a2）排在所有不同供應商之後
  const idxA2 = ranked.findIndex((r) => r.candidate.id === 'a2');
  assert.ok(ranked.slice(0, idxA2).every((r) => r.candidate.provider !== 'gemini'));
});
check('排除：只有同供應商可用時退同供應商不同模型', () => {
  const ranked = rankVerifierCandidates(
    [cand('a1', 'gemini', 'gemini-2.5-pro'), cand('a2', 'gemini', 'gemini-2.5-flash')],
    { provider: 'gemini', id: 'a1' },
  );
  assert.equal(ranked.length, 1);
  assert.equal(ranked[0].candidate.id, 'a2');
});
check('排除：冷卻中的不同供應商仍排在同供應商 eligible 之前（備援序）', () => {
  const now = Date.now();
  const ranked = rankVerifierCandidates(
    [
      cand('a1', 'gemini', 'gemini-2.5-pro'),
      cand('a2', 'gemini', 'gemini-2.5-flash'),
      cand('b1', 'groq', 'llama-3.3-70b', { stats: { cooldownUntil: now + 60000 } }),
    ],
    { provider: 'gemini', id: 'a1' },
    { now },
  );
  assert.deepEqual(ranked.map((r) => r.candidate.id), ['b1', 'a2']);
  assert.equal(ranked[0].eligible, false);
});
check('orderVerifierRanked：作者供應商未知時照原排名（只排除本人）', () => {
  const ranked = rankVerifierCandidates(
    [cand('a1', 'gemini', 'gemini-2.5-pro'), cand('b1', 'groq', 'llama-3.3-70b')],
    { id: 'a1' },
  );
  assert.deepEqual(ranked.map((r) => r.candidate.id), ['b1']);
});

// ---- 智慧截斷 ----
check('截斷：短文不動；長文封頂且保留頭尾與中段數字行', () => {
  assert.equal(truncateSmart('短', 100), '短');
  const middle = Array.from({ length: 200 }, (_, i) => '一般敘述第' + i + '行沒有重點').join('\n');
  const text = '開頭結論在這裡\n' + middle + '\n關鍵數字：營收 12345 元，日期 2026-12-18\n' +
    middle + '\n結尾建議在這裡';
  const out = truncateSmart(text, 1200);
  assert.ok(out.length <= 1200, String(out.length));
  assert.match(out, /開頭結論/);
  assert.match(out, /結尾建議/);
});
check('輸入組裝：需求＋步驟＋動作＋產出合計封頂', () => {
  const input = buildVerifierInput({
    requirement: '需求'.repeat(3000),
    output: '產出內容，數字 999。'.repeat(2000),
    planSteps: Array.from({ length: 30 }, (_, i) => '步驟' + i + '（done）'),
    actions: Array.from({ length: 30 }, (_, i) => 'tool_' + i),
  });
  assert.ok(input.length <= VERIFIER_INPUT_CAP, String(input.length));
  assert.match(input, /原始需求/);
  assert.match(input, /計畫步驟/);
  assert.match(input, /已完成動作/);
  assert.match(input, /待驗產出/);
});

// ---- 徽章 ----
check('徽章：通過／仍有問題／未完成三種狀態', () => {
  assert.match(
    formatVerificationBadge({ status: 'pass', verifierLabel: 'Cohere Command', differentProvider: true, notes: [] }),
    /跨模型驗證：通過（驗證：Cohere Command，與作者不同供應商）/,
  );
  assert.match(
    formatVerificationBadge({ status: 'issues-accepted', verifierLabel: 'Groq', differentProvider: false, notes: ['［完整性・高］漏項'] }),
    /仍有問題.*同供應商[\s\S]*漏項/,
  );
  assert.match(
    formatVerificationBadge({ status: 'unavailable', notes: [] }),
    /未完成（驗證模型不可用，已照常交付）/,
  );
});

console.log(`\n${passed} passed`);

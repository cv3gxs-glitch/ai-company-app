// CEO 資料安全回歸測試（v0.50.88）：checkpoint 合併/身分、產物上限、
// run 配對、commit 衝突、delete/append 判定、工具指令嚴格解析。
// 跑法：node --experimental-transform-types tests/ceo-safety.test.mjs
import assert from 'node:assert/strict';
import {
  appendReadFailureAction,
  artifactEntryViolation,
  artifactSizeViolation,
  checkpointFingerprint,
  commitConflicts,
  deleteStagedDecision,
  knownBuildWorkflow,
  matchBuildRun,
  mergeCheckpoint,
  validateCheckpointIdentity,
} from '../src/lib/ceoSafetyCore.ts';
import { parseCeoResponse } from '../src/lib/ceoParse.ts';

let passed = 0;
function check(name, fn) { fn(); passed += 1; console.log('ok -', name); }

const baseCp = {
  stagedWrites: { 'a.ts': 'aaa' },
  stagedDeletes: [],
  filesTouched: ['a.ts'],
  selfChecked: false,
  repo: 'me/app',
  baseHeadSha: 'abc123',
};

check('checkpoint 合併：persist 不洗掉提問暫停的對話/狀態', () => {
  const old = mergeCheckpoint(null, {
    ...baseCp,
    messages: [{ role: 'user', content: 'hi' }],
    mode: 'exec',
    state: { iterations: 3 },
  });
  const merged = mergeCheckpoint(old, {
    stagedWrites: { 'a.ts': 'bbb', 'b.ts': 'ccc' },
    stagedDeletes: [],
    filesTouched: ['b.ts'],
    selfChecked: true,
    stagedSnapshot: true,
  });
  assert.deepEqual(merged.messages, [{ role: 'user', content: 'hi' }]);
  assert.equal(merged.mode, 'exec');
  assert.deepEqual(merged.state, { iterations: 3 });
  assert.equal(merged.repo, 'me/app');
  assert.equal(merged.baseHeadSha, 'abc123');
  assert.equal(merged.stagedWrites['a.ts'], 'bbb');
  assert.equal(merged.selfChecked, true);
  assert.equal(merged.stagedSnapshot, undefined);
});

check('checkpoint 合併：增量 delete 勝過舊 write、新 write 勝過舊 delete', () => {
  const old = mergeCheckpoint(null, { ...baseCp, stagedWrites: { 'a.ts': '1', 'b.ts': '2' }, stagedDeletes: ['c.ts'] });
  const m1 = mergeCheckpoint(old, { stagedWrites: { 'c.ts': 'new' }, stagedDeletes: ['a.ts'], filesTouched: [], selfChecked: false });
  assert.equal(m1.stagedWrites['a.ts'], undefined);
  assert.equal(m1.stagedWrites['c.ts'], 'new');
  assert.deepEqual(m1.stagedDeletes, ['a.ts']);
});

check('checkpoint 身分驗證：repo 對不上/指紋竄改丟棄，舊版放行', () => {
  const cp = mergeCheckpoint(null, baseCp);
  assert.equal(cp.fingerprint, checkpointFingerprint(cp));
  assert.equal(validateCheckpointIdentity(cp, 'me/app').ok, true);
  assert.equal(validateCheckpointIdentity(cp, 'me/other').ok, false);
  const tampered = { ...cp, stagedWrites: { 'a.ts': 'evil' } };
  assert.equal(validateCheckpointIdentity(tampered, 'me/app').ok, false);
  const legacy = { stagedWrites: {}, stagedDeletes: [], filesTouched: [], selfChecked: false };
  assert.equal(validateCheckpointIdentity(legacy, 'me/app').ok, true);
});

check('產物上限：artifact bytes/entries/單檔/總量', () => {
  assert.equal(artifactSizeViolation(1024), null);
  assert.match(artifactSizeViolation(100 * 1048576), /超過上限/);
  assert.match(artifactSizeViolation(0, 100 * 1048576), /超過上限/);
  assert.equal(artifactEntryViolation({ name: 'a.png', originalSize: 1024 }, { entries: 0, totalBytes: 0 }), null);
  assert.match(artifactEntryViolation({ name: 'a', originalSize: 1 }, { entries: 1000, totalBytes: 0 }), /檔案超過/);
  assert.match(artifactEntryViolation({ name: 'big', originalSize: 20 * 1048576 }, { entries: 0, totalBytes: 0 }), /單檔上限/);
  assert.match(artifactEntryViolation({ name: 'a', originalSize: 10 * 1048576 }, { entries: 0, totalBytes: 90 * 1048576 }), /總大小超過/);
});

check('knownBuildWorkflow：build.yml 優先、唯一一支、多支只認 build 命名', () => {
  assert.equal(knownBuildWorkflow(['.github/workflows/probe.yml', '.github/workflows/build.yml']), '.github/workflows/build.yml');
  assert.equal(knownBuildWorkflow(['.github/workflows/ci.yml']), '.github/workflows/ci.yml');
  assert.equal(knownBuildWorkflow(['.github/workflows/probe.yml', '.github/workflows/release.yml']), null);
  assert.equal(knownBuildWorkflow([]), null);
});

check('matchBuildRun：path+event+head_sha 全對才配，其他 workflow 同 sha 不誤配', () => {
  const runs = [
    { id: 1, head_sha: 'sha1', head_branch: 'main', event: 'push', path: '.github/workflows/probe.yml', name: 'probe' },
    { id: 2, head_sha: 'sha1', head_branch: 'main', event: 'schedule', path: '.github/workflows/build.yml', name: 'build-apk' },
    { id: 3, head_sha: 'sha2', head_branch: 'main', event: 'push', path: '.github/workflows/build.yml', name: 'build-apk' },
    { id: 4, head_sha: 'sha1', head_branch: 'main', event: 'workflow_dispatch', path: '.github/workflows/build.yml', name: 'build-apk' },
  ];
  const opts = { branch: 'main', headSha: 'sha1', workflowPaths: ['.github/workflows/build.yml', '.github/workflows/probe.yml'] };
  assert.equal(matchBuildRun(runs, opts)?.id, 4);
  assert.equal(matchBuildRun(runs.slice(0, 3), opts), null);
  // 沒有 path 時用名稱配
  const noPath = [{ id: 9, head_sha: 'sha1', head_branch: 'main', event: 'push', name: 'build-apk' }];
  assert.equal(matchBuildRun(noPath, opts)?.id, 9);
});

check('commitConflicts：遠端動到同一檔才衝突', () => {
  const base = { 'a.ts': '1', 'b.ts': '2', 'c.ts': '3' };
  const remote = { 'a.ts': '1', 'b.ts': 'CHANGED', 'd.ts': '4' };
  assert.deepEqual(commitConflicts(['a.ts'], base, remote), []);
  assert.deepEqual(commitConflicts(['a.ts', 'b.ts'], base, remote), ['b.ts']);
  assert.deepEqual(commitConflicts(['c.ts'], base, remote), ['c.ts']); // 遠端刪了要改的檔
  assert.deepEqual(commitConflicts(['d.ts'], base, remote), ['d.ts']); // 遠端新增同名檔
  assert.deepEqual(commitConflicts(['new.ts'], base, remote), []);
});

check('delete 判定：暫存編輯 base 檔要排入 stagedDeletes', () => {
  assert.equal(deleteStagedDecision({ hasStagedWrite: true, inBase: true, inTree: true }), 'staged-delete');
  assert.equal(deleteStagedDecision({ hasStagedWrite: true, inBase: false, inTree: true }), 'remove-staged');
  assert.equal(deleteStagedDecision({ hasStagedWrite: false, inBase: true, inTree: true }), 'staged-delete');
  assert.equal(deleteStagedDecision({ hasStagedWrite: false, inBase: false, inTree: false }), 'missing');
});

check('append 判定：只有 404 當新檔，其餘中止', () => {
  assert.equal(appendReadFailureAction(404), 'new-file');
  assert.equal(appendReadFailureAction(500), 'abort');
  assert.equal(appendReadFailureAction(403), 'abort');
  assert.equal(appendReadFailureAction(undefined), 'abort');
});

check('parse：多個 <ceo> 區塊全部解析', () => {
  const r = parseCeoResponse(
    '先讀檔 <ceo>[{"tool":"read_file","args":{"path":"a.ts"}}]</ceo> 再改 <ceo>[{"tool":"edit_file","args":{"path":"a.ts","edits":[]}}]</ceo>',
  );
  assert.equal(r.invalid, undefined);
  assert.deepEqual(r.actions.map((a) => a.tool), ['read_file', 'edit_file']);
  assert.ok(!r.prose.includes('<ceo>'));
});

check('parse：args 必須 plain object，否則 invalid 不硬跑', () => {
  for (const bad of [
    '<ceo>[{"tool":"read_file","args":["a.ts"]}]</ceo>',
    '<ceo>[{"tool":"read_file","args":"not json"}]</ceo>',
    '<ceo>[{"tool":"read_file","args":42}]</ceo>',
    '<ceo>[{"args":{"path":"a.ts"}}]</ceo>',
    '<ceo>["read_file"]</ceo>',
    '<ceo>[{"tool":"read_file","args":{"path":"a.ts"}},{"tool":"write_file","args":[]}]</ceo>',
  ]) {
    const r = parseCeoResponse(bad);
    assert.ok(r.invalid, bad);
    assert.equal(r.actions.length, 0);
  }
  const ok = parseCeoResponse('<ceo>[{"tool":"read_file","args":"{\\"path\\":\\"a.ts\\"}"}]</ceo>');
  assert.equal(ok.invalid, undefined);
  assert.deepEqual(ok.actions[0].args, { path: 'a.ts' });
});

check('parse：ask_user/finish 是終端，後面的動作截斷', () => {
  const r = parseCeoResponse(
    '<ceo>[{"tool":"write_file","args":{"path":"a","content":"x"}},{"tool":"finish","args":{"summary":"done"}},{"tool":"commit","args":{}}]</ceo>',
  );
  assert.deepEqual(r.actions.map((a) => a.tool), ['write_file', 'finish']);
  assert.equal(r.truncatedAfterTerminal, 'finish');
  const r2 = parseCeoResponse(
    '<ceo>[{"tool":"ask_user","args":{"question":"?"}},{"tool":"write_file","args":{"path":"a","content":"x"}}]</ceo>',
  );
  assert.deepEqual(r2.actions.map((a) => a.tool), ['ask_user']);
});

console.log(`\n${passed} passed`);

// 同步合併／墓碑（v0.50.89）runtime tests：刪除不復活、較新條目勝墓碑、
// 白名單新 key 預設排除、空值清空同步、指紋穩定、背景 saveKeys 合併、
// 診斷遮蔽。跑法：node --experimental-transform-types tests/sync-merge.test.mjs
import assert from 'node:assert/strict';
import {
  applyTombstones,
  fieldTombstoneId,
  isTombstoned,
  mergeTombstones,
  pruneTombstones,
  tombstoneHash,
} from '../src/lib/tombstoneCore.ts';
import {
  isBackupLocalKey,
  isBackupPrefKey,
  mergePrefValue,
  planPrefRestore,
  stableStringify,
  stripVolatileForFingerprint,
} from '../src/lib/backupCore.ts';
import { dedupeKeyEntries, mergeKeysForSave } from '../src/lib/keyDedupeCore.ts';
import { redactSecrets } from '../src/lib/diagnostics.ts';

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log('ok -', name);
}

check('墓碑勝過舊條目、較新條目勝墓碑', () => {
  const tombs = [{ kind: 'memory', id: 'm1', deletedAt: 1000 }];
  assert.equal(isTombstoned(tombs, 'memory', 'm1', 500), true);
  assert.equal(isTombstoned(tombs, 'memory', 'm1', 1000), true);
  assert.equal(isTombstoned(tombs, 'memory', 'm1', 1500), false); // 刪後重建/編輯
  assert.equal(isTombstoned(tombs, 'goal', 'm1', 500), false); // kind 不同
  const kept = applyTombstones(
    [{ id: 'm1', updatedAt: 500 }, { id: 'm2', updatedAt: 500 }],
    tombs, 'memory', (x) => x.id, (x) => x.updatedAt,
  );
  assert.deepEqual(kept.map((x) => x.id), ['m2']);
});

check('墓碑 identity hash 比對（id 不同、identity 相同也刪）', () => {
  const tombs = [{ kind: 'goal', id: 'g-old', deletedAt: 1000, identity: tombstoneHash('買車') }];
  assert.equal(isTombstoned(tombs, 'goal', 'g-new', 500, '買車'), true);
  assert.equal(isTombstoned(tombs, 'goal', 'g-new', 500, '買房'), false);
  // 墓碑不存原文
  assert.ok(!JSON.stringify(tombs).includes('買車'));
});

check('墓碑 90 天 TTL 與合併去重', () => {
  const now = 100 * 24 * 60 * 60 * 1000;
  const old = { kind: 'key', id: 'k1', deletedAt: now - 91 * 24 * 60 * 60 * 1000 };
  const fresh = { kind: 'key', id: 'k2', deletedAt: now - 1000 };
  assert.deepEqual(pruneTombstones([old, fresh], now).map((t) => t.id), ['k2']);
  const merged = mergeTombstones(
    [{ kind: 'key', id: 'k2', deletedAt: now - 2000 }],
    [fresh], now,
  );
  assert.equal(merged.length, 1);
  assert.equal(merged[0].deletedAt, now - 1000);
});

check('欄位墓碑 id 穩定且不含原文', () => {
  const a = fieldTombstoneId('ai_company_ceo_memory_v1', 'repo.notes', '秘密筆記');
  const b = fieldTombstoneId('ai_company_ceo_memory_v1', 'repo.notes', '秘密筆記');
  assert.equal(a, b);
  assert.ok(!a.includes('秘密'));
});

check('白名單：未登記新 key 預設不進包、_corrupt/_bak 不進', () => {
  assert.equal(isBackupPrefKey('ai_company_brand_new_feature_v1', true), false);
  assert.equal(isBackupPrefKey('ai_company_settings_v1', true), true);
  assert.equal(isBackupPrefKey('ai_company_settings_v1_corrupt', true), false);
  assert.equal(isBackupPrefKey('ai_company_ceo_chat_v1_bak', true), false);
  assert.equal(isBackupLocalKey('ai-company-tombstones-v1'), true);
  assert.equal(isBackupLocalKey('ai-company-unknown-v1'), false);
  assert.equal(isBackupLocalKey('ai-company-memory-extract-pending-v1'), false);
});

check('空值清空同步：preferred 空字串/空陣列勝', () => {
  // 純量 pref 明確清空
  assert.equal(mergePrefValue('ai_company_ceo_active_group_v1', '', 'group-1'), '');
  // 陣列 pref 清空後 other 的舊條目不復活（墓碑再擋一層）
  const merged = JSON.parse(mergePrefValue(
    'ai_company_ceo_chat_v1',
    JSON.stringify([{ id: 'a', updatedAt: 200 }]),
    JSON.stringify([{ id: 'a', updatedAt: 100 }, { id: 'b', updatedAt: 100 }]),
    [{ kind: 'ceo-conversation', id: 'b', deletedAt: 150 }],
  ));
  assert.deepEqual(merged.map((m) => m.id), ['a']);
});

check('還原 merge 遠端勝、replace 寫空值並刪缺席 key', () => {
  const local = { ai_company_settings_v1: '{"theme":"dark"}', ai_company_chat_v1: '[{"id":"x"}]' };
  const remote = { ai_company_settings_v1: '{"theme":"light"}', ai_company_chat_v1: '' };
  const merge = planPrefRestore(local, remote, 'merge', true);
  assert.equal(JSON.parse(merge.set.ai_company_settings_v1).theme, 'light');
  const replace = planPrefRestore(local, { ai_company_settings_v1: '{"theme":"light"}' }, 'replace', true);
  assert.ok(replace.remove.includes('ai_company_chat_v1'));
});

check('指紋：key 順序無關、揮發欄位不影響', () => {
  assert.equal(stableStringify({ b: 1, a: { d: 2, c: 3 } }), stableStringify({ a: { c: 3, d: 2 }, b: 1 }));
  const a = stripVolatileForFingerprint({ exportedAt: 1, items: [{ id: 'x', lastSeenAt: 5, lastUsedAt: 9, v: 1 }] });
  const b = stripVolatileForFingerprint({ exportedAt: 999, items: [{ id: 'x', lastSeenAt: 50, lastUsedAt: 90, v: 1 }] });
  assert.equal(stableStringify(a), stableStringify(b));
});

check('背景 saveKeys 合併：使用者新增保留、刪除不復活、編輯勝', () => {
  const base = [
    { id: 'k1', label: 'A', provider: 'p', model: 'm', baseUrl: 'u', apiKey: 'x', createdAt: 1, updatedAt: 10 },
    { id: 'k2', label: 'B', provider: 'p', model: 'm2', baseUrl: 'u', apiKey: 'y', createdAt: 1, updatedAt: 10 },
  ];
  // 背景流程 next：改了 k1 model、刪 k2、新增 k3
  const next = [
    { ...base[0], model: 'm-new', updatedAt: 20 },
    { id: 'k3', label: 'C', provider: 'p', model: 'm3', baseUrl: 'u', apiKey: 'z', createdAt: 2, updatedAt: 20 },
  ];
  // 使用者期間：改了 k1 label、刪了 k2、新增 k4
  const current = [
    { ...base[0], label: 'A-改', updatedAt: 15 },
    { id: 'k4', label: 'D', provider: 'p', model: 'm4', baseUrl: 'u', apiKey: 'w', createdAt: 2, updatedAt: 15 },
  ];
  const merged = mergeKeysForSave(base, next, current);
  const byId = Object.fromEntries(merged.map((k) => [k.id, k]));
  assert.deepEqual(Object.keys(byId).sort(), ['k1', 'k3', 'k4']);
  assert.equal(byId.k1.label, 'A-改'); // 使用者編輯勝
  assert.equal(byId.k1.model, 'm-new'); // 背景流程更新保留
});

check('key dedupe 合併 updatedAt 取最大', () => {
  const entries = [
    { id: 'k1', label: 'A', provider: 'cohere', model: 'm', baseUrl: 'https://x', apiKey: 'same', createdAt: 1, updatedAt: 100 },
    { id: 'k2', label: 'A2', provider: 'cohereCode', model: 'm', baseUrl: 'https://x', apiKey: 'same', createdAt: 2, updatedAt: 300 },
  ];
  const { keys, removed } = dedupeKeyEntries(entries);
  assert.equal(removed, 1);
  assert.equal(keys.length, 1);
  assert.equal(keys[0].updatedAt, 300);
});

check('診斷遮蔽：JSON apiKey、?key=、中文密碼、Gmail app password', () => {
  assert.ok(!redactSecrets('{"apiKey": "sk-live-123456"}').includes('sk-live'));
  assert.ok(!redactSecrets('https://x.test/v1?key=AIzaSySecret123&alt=json').includes('AIzaSySecret'));
  assert.ok(!redactSecrets('密碼是 hunter2secret').includes('hunter2secret'));
  assert.ok(!redactSecrets('gmail app password abcd efgh ijkl mnop').includes('abcd efgh'));
  assert.ok(!redactSecrets('Authorization: Bearer abcdefghijklmnop').includes('abcdefghijklmnop'));
  // 一般錯誤訊息不被誤傷
  assert.ok(redactSecrets('密碼不正確，請重試').includes('密碼不正確'));
});

console.log(`\n${passed} passed`);

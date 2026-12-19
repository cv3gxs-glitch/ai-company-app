// 備份與同步（v0.50.69 建立、v0.50.70 Drive 移除）runtime tests：key 過濾（token 永不進包、
// 金鑰開關）、媒體剝除、gzip 往返與舊格式相容、還原合併／覆蓋計畫、
// 舊 Drive 殘留清理判定、備份包往返。
// 跑法：node --experimental-transform-types tests/backup.test.mjs
import assert from 'node:assert/strict';
import {
  isLegacyDrivePrefKey,
  SYNC_PASSPHRASE_PREF_KEY,
  gunzipToText,
  gzipText,
  isBackupPrefKey,
  isGzipBytes,
  mergePrefValue,
  planPrefRestore,
  stripLargeMedia,
  stripMediaFromPrefValue,
} from '../src/lib/backupCore.ts';

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log('ok -', name);
}

check('GitHub token 永遠不進備份包（開關開也一樣）', () => {
  assert.equal(isBackupPrefKey('ai_company_gh_token_v1', true), false);
  assert.equal(isBackupPrefKey('ai_company_gh_token_v1', false), false);
});

check('Drive 連線與訂閱狀態不進包', () => {
  assert.equal(isBackupPrefKey('ai_company_gdrive_v1', true), false);
  assert.equal(isBackupPrefKey('ai_company_backup_meta_v1', true), false);
  assert.equal(isBackupPrefKey('ai_company_paid_until_v1', true), false);
  assert.equal(isBackupPrefKey('ai_company_trial_v1', true), false);
});

check('金鑰類只在 includeKeys 時進包', () => {
  for (const k of ['ai_company_keys_v1', 'ai_company_finmind_v1', 'gmail_app_password_v1', 'scout_provider_password_x']) {
    assert.equal(isBackupPrefKey(k, true), true, k);
    assert.equal(isBackupPrefKey(k, false), false, k);
  }
});

check('一般使用者資料進包（設定／對話／排序）', () => {
  for (const k of ['ai_company_settings_v1', 'ai_company_chat_v1', 'ai_company_ceo_chat_v1', 'ai_company_ceo_memory_v1', 'gmail_email_v1']) {
    assert.equal(isBackupPrefKey(k, false), true, k);
  }
  assert.equal(isBackupPrefKey('some_other_app_key', true), false);
});

check('大型媒體本體剝除、文字保留', () => {
  const big = 'data:image/png;base64,' + 'A'.repeat(60_000);
  const { value, stripped } = stripLargeMedia({ img: big, note: 'hello', list: [big, 'x'] });
  assert.equal(stripped, 2);
  assert.equal(value.note, 'hello');
  assert.ok(!String(value.img).startsWith('data:'));
});

check('pref 字串值剝媒體（JSON 內）', () => {
  const raw = JSON.stringify([{ id: '1', image: 'data:image/jpeg;base64,' + 'B'.repeat(60_000), text: 'hi' }]);
  const { value, stripped } = stripMediaFromPrefValue(raw);
  assert.equal(stripped, 1);
  const parsed = JSON.parse(value);
  assert.equal(parsed[0].text, 'hi');
  assert.ok(parsed[0].image.length < 100);
  // 小值原樣
  assert.deepEqual(stripMediaFromPrefValue('{"a":1}'), { value: '{"a":1}', stripped: 0 });
});

check('gzip 往返 + 舊版未壓縮明文相容', () => {
  const text = JSON.stringify({ hello: '世界'.repeat(1000) });
  const gz = gzipText(text);
  assert.equal(isGzipBytes(gz), true);
  assert.ok(gz.length < text.length);
  assert.equal(gunzipToText(gz), text);
  assert.equal(gunzipToText(new TextEncoder().encode(text)), text);
});

check('陣列型 pref 合併：聯集去重、同 id 取較新', () => {
  const local = JSON.stringify([{ id: 'a', updatedAt: 200, v: 'local' }, { id: 'b', updatedAt: 100 }]);
  const remote = JSON.stringify([{ id: 'a', updatedAt: 100, v: 'remote' }, { id: 'c', updatedAt: 100 }]);
  const merged = JSON.parse(mergePrefValue('ai_company_ceo_chat_v1', local, remote));
  assert.equal(merged.length, 3);
  assert.equal(merged.find((m) => m.id === 'a').v, 'local');
});

check('物件型 pref 合併：preferred（操作來源）勝、缺欄用另一邊補、陣列不聯集', () => {
  // mergePrefValue(key, preferred, other)：下載還原時 preferred=遠端、上傳時 preferred=本機
  const preferred = JSON.stringify({ theme: 'dark', brainOrder: ['k1'], repo: { notes: ['n1'] } });
  const other = JSON.stringify({ theme: 'light', fontScale: 1.08, repo: { notes: ['n2'], summary: 's' } });
  const merged = JSON.parse(mergePrefValue('ai_company_settings_v1', preferred, other));
  assert.equal(merged.theme, 'dark');
  assert.equal(merged.fontScale, 1.08);
  // 設定類陣列以 preferred 為準（刪除才同步得出去），不再聯集復活
  assert.deepEqual(merged.repo.notes, ['n1']);
  assert.equal(merged.repo.summary, 's');
  // preferred 空陣列＝明確清空，勝過 other
  const cleared = JSON.parse(mergePrefValue('ai_company_settings_v1',
    JSON.stringify({ brainOrder: [] }), JSON.stringify({ brainOrder: ['k1'] })));
  assert.deepEqual(cleared.brainOrder, []);
});

check('還原計畫 merge：只寫有變的、token 不寫回', () => {
  const local = { ai_company_settings_v1: '{"theme":"dark"}', ai_company_chat_v1: '[]' };
  const remote = {
    ai_company_settings_v1: '{"theme":"light","fontScale":1.08}',
    ai_company_gh_token_v1: 'SECRET-TOKEN',
    ai_company_keys_v1: '[{"id":"k1"}]',
  };
  const plan = planPrefRestore(local, remote, 'merge', true);
  assert.ok(!('ai_company_gh_token_v1' in plan.set));
  assert.ok('ai_company_keys_v1' in plan.set);
  // 下載還原 merge：遠端（操作來源）勝，本機舊值不再蓋掉遠端
  assert.equal(JSON.parse(plan.set.ai_company_settings_v1).theme, 'light');
  assert.equal(JSON.parse(plan.set.ai_company_settings_v1).fontScale, 1.08);
  assert.deepEqual(plan.remove, []);
  // includeKeys=false 時金鑰不還原
  const plan2 = planPrefRestore(local, remote, 'merge', false);
  assert.ok(!('ai_company_keys_v1' in plan2.set));
});

check('還原計畫 replace：備份沒有的本機 key 刪掉', () => {
  const local = { ai_company_settings_v1: '{"a":1}', ai_company_chat_v1: '[1]', ai_company_gh_token_v1: 'T' };
  const remote = { ai_company_settings_v1: '{"a":2}' };
  const plan = planPrefRestore(local, remote, 'replace', true);
  assert.deepEqual(plan.remove, ['ai_company_chat_v1']);
  assert.equal(plan.set.ai_company_settings_v1, '{"a":2}');
  assert.ok(!plan.remove.includes('ai_company_gh_token_v1'));
});

check('舊 Drive 殘留 key 判定（啟動清理＋永不進包）', () => {
  assert.equal(isLegacyDrivePrefKey('ai_company_gdrive_v1'), true);
  assert.equal(isLegacyDrivePrefKey('ai_company_backup_meta_v1'), true);
  assert.equal(isLegacyDrivePrefKey('ai_company_settings_v1'), false);
  assert.equal(isLegacyDrivePrefKey('ai_company_gh_token_v1'), false);
  assert.equal(isBackupPrefKey('ai_company_gdrive_v1', true), false);
  assert.equal(isBackupPrefKey('ai_company_backup_meta_v1', true), false);
});

check('備份密碼永遠不進包、還原不寫回也不刪本機密碼（v0.50.71）', () => {
  assert.equal(SYNC_PASSPHRASE_PREF_KEY, 'ai_company_sync_passphrase_v1');
  assert.equal(isBackupPrefKey(SYNC_PASSPHRASE_PREF_KEY, true), false);
  assert.equal(isBackupPrefKey(SYNC_PASSPHRASE_PREF_KEY, false), false);
  const local = { [SYNC_PASSPHRASE_PREF_KEY]: 'my-pass', ai_company_settings_v1: '{"a":1}' };
  const remote = { [SYNC_PASSPHRASE_PREF_KEY]: 'evil-pass', ai_company_settings_v1: '{"a":2}' };
  for (const mode of ['merge', 'replace']) {
    const plan = planPrefRestore(local, remote, mode, true);
    assert.ok(!(SYNC_PASSPHRASE_PREF_KEY in plan.set), mode);
    assert.ok(!plan.remove.includes(SYNC_PASSPHRASE_PREF_KEY), mode);
  }
});

check('備份包往返：過濾＋剝媒體＋gzip＋還原計畫', () => {
  const allPrefs = {
    ai_company_settings_v1: JSON.stringify({ brainOrder: ['k1'], ceoCodingModel: 'key:k1' }),
    ai_company_chat_v1: JSON.stringify([{ id: 'm1', text: 'hi', image: 'data:image/png;base64,' + 'C'.repeat(60_000) }]),
    ai_company_keys_v1: JSON.stringify([{ id: 'k1', apiKey: 'sk-test' }]),
    ai_company_gh_token_v1: 'ghp_secret',
    ai_company_gdrive_v1: '{"refreshToken":"x"}',
  };
  for (const includeKeys of [true, false]) {
    const prefs = {};
    for (const [k, v] of Object.entries(allPrefs)) {
      if (isBackupPrefKey(k, includeKeys)) prefs[k] = stripMediaFromPrefValue(v).value;
    }
    const payload = { version: 2, prefs, keys: includeKeys ? [{ id: 'k1' }] : undefined };
    const restored = JSON.parse(gunzipToText(gzipText(JSON.stringify(payload))));
    assert.ok(!('ai_company_gh_token_v1' in restored.prefs));
    assert.ok(!('ai_company_gdrive_v1' in restored.prefs));
    assert.equal('ai_company_keys_v1' in restored.prefs, includeKeys);
    assert.ok(!restored.prefs.ai_company_chat_v1.includes('CCCC'));
    const plan = planPrefRestore({}, restored.prefs, 'merge', includeKeys);
    assert.ok(Object.keys(plan.set).length >= 2);
  }
});

console.log(`\n${passed} passed`);

// 專案記憶 → 長期記憶遷移（v0.50.75）runtime tests：去重、分段不遺失、主題冪等。
// 跑法：node --experimental-transform-types tests/project-memory-migration.test.mjs
import assert from 'node:assert/strict';
import { chunkText, hasMigratableContent, planProjectMemoryMigration } from '../src/lib/projectMemoryMigrationCore.ts';

let passed = 0;
function check(name, fn) { fn(); passed += 1; console.log('ok -', name); }

check('慣例與筆記逐條遷移，跨 repo 內容相同只留一條', () => {
  const out = planProjectMemoryMigration([
    { repo: 'me/app', conventions: ['編譯前切公開'], notes: ['地端不能編譯'] },
    { repo: 'me/other', conventions: ['編譯前切公開 '], notes: [] },
  ]);
  assert.equal(out.length, 2);
  assert.ok(out.every((e) => e.category === 'decisions'));
  assert.ok(out[0].subject.includes('app'));
});

check('長地圖分段且內容不遺失、每段在長期記憶上限內', () => {
  const map = Array.from({ length: 40 }, (_, i) => `- 核心檔案${i}：用途說明文字`).join('\n');
  const out = planProjectMemoryMigration([{ repo: 'me/app', projectMapText: map }]);
  assert.ok(out.length > 1);
  assert.ok(out.every((e) => e.text.length <= 300));
  const joined = out.map((e) => e.text).join('\n');
  for (let i = 0; i < 40; i++) assert.ok(joined.includes('核心檔案' + i), 'missing ' + i);
  assert.ok(out[0].subject.includes('(1/'));
});

check('重跑規劃主題相同（upsert 冪等去重）', () => {
  const mem = [{ repo: 'me/app', conventions: ['規則甲'], lastSummary: '上次完成乙' }];
  const a = planProjectMemoryMigration(mem);
  const b = planProjectMemoryMigration(mem);
  assert.deepEqual(a.map((e) => e.subject), b.map((e) => e.subject));
});

check('空記憶不產生條目、hasMigratableContent 正確', () => {
  assert.deepEqual(planProjectMemoryMigration([{ repo: 'me/app', notes: ['  '] }]), []);
  assert.equal(hasMigratableContent({ repo: 'x' }), false);
  assert.equal(hasMigratableContent({ repo: 'x', lastSummary: '有' }), true);
});

check('chunkText 無空白長字串硬切不遺失', () => {
  const s = '字'.repeat(700);
  const parts = chunkText(s);
  assert.equal(parts.join(''), s);
  assert.ok(parts.every((p) => p.length <= 260));
});

console.log(`\n${passed} passed`);

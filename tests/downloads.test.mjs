import assert from 'node:assert/strict';
import { sanitizeDownloadName, datedDownloadName } from '../src/lib/downloadsCore.ts';

assert.equal(sanitizeDownloadName('a/b\\c:d*e?f"g<h>i|j.md'), 'a b c d e f g h i j.md');
assert.equal(sanitizeDownloadName(''), 'ai-company-file');
assert.equal(sanitizeDownloadName('..'), 'ai-company-file');
assert.ok(sanitizeDownloadName('x'.repeat(200) + '.md').length <= 120);
assert.ok(sanitizeDownloadName('x'.repeat(200) + '.md').endsWith('.md'));
const at = new Date(2026, 11, 19, 12, 55);
assert.equal(datedDownloadName('彰化一日遊報告', 'md', at), '彰化一日遊報告-20261219-1255.md');
assert.equal(datedDownloadName('舊報告.md', '.md', at), '舊報告-20261219-1255.md');
assert.equal(datedDownloadName('', 'wav', at), 'CEO報告-20261219-1255.wav');
console.log('downloads ok');

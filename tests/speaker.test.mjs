import assert from 'node:assert/strict';
import {
  mergeSpeakerSegments,
  cosineSimilarity,
  speakerStats,
  speakerStatsLine,
} from '../src/lib/speakerCore.ts';

// 同講者相鄰（間隔 0.5s）合併、太短的丟掉、前後補 0.15s
const merged = mergeSpeakerSegments(
  [
    { start: 1.0, end: 3.0, speaker: 0 },
    { start: 3.5, end: 5.0, speaker: 0 },
    { start: 5.2, end: 5.45, speaker: 1 }, // 0.25s 太短
    { start: 6.0, end: 8.0, speaker: 1 },
    { start: 20.0, end: 21.0, speaker: 0 },
  ],
  30,
);
assert.equal(merged.length, 3);
assert.equal(merged[0].speaker, 0);
assert.ok(Math.abs(merged[0].start - 0.85) < 1e-9);
assert.ok(Math.abs(merged[0].end - 5.15) < 1e-9);
assert.equal(merged[1].speaker, 1);
// 短段先跟同講者下一段合併（5.2–8.0），補邊後 5.05
assert.ok(Math.abs(merged[1].start - 5.05) < 1e-9);
assert.equal(merged[2].speaker, 0);

// 補邊不超過總長、不小於 0；不同講者重疊保留
const edge = mergeSpeakerSegments(
  [
    { start: 0, end: 2, speaker: 0 },
    { start: 1.5, end: 4, speaker: 1 },
    { start: 9.5, end: 10, speaker: 0 },
  ],
  10,
);
assert.equal(edge.length, 3);
assert.equal(edge[0].start, 0);
assert.equal(edge[2].end, 10);

// 餘弦：同向 1、垂直 0、長度不同 -1
assert.ok(Math.abs(cosineSimilarity([1, 0], [2, 0]) - 1) < 1e-9);
assert.ok(Math.abs(cosineSimilarity([1, 0], [0, 1])) < 1e-9);
assert.equal(cosineSimilarity([1], [1, 2]), -1);
assert.equal(cosineSimilarity([], []), -1);
assert.ok(cosineSimilarity([0.6, 0.8], [0.6, 0.8]) > 0.55);

// 講者統計：endMs 優先，缺了用下一行估
const stats = speakerStats([
  { t: 0, endMs: 60000, speaker: 0, speakerName: '我' },
  { t: 60000, endMs: 90000, speaker: 1, speakerName: '講者2' },
  { t: 90000, speaker: 0, speakerName: '我' },
  { t: 100000, text: 'no speaker' },
]);
assert.equal(stats.length, 2);
assert.equal(stats[0].name, '我');
assert.equal(Math.round(stats[0].seconds), 70);
assert.equal(stats[0].lines, 2);
assert.equal(speakerStatsLine(stats), '我 1:10 · 講者2 0:30');

console.log('speaker ok');

// 工具硬證據（v0.50.104）：FinMind 就是證明的一種——
// 截圖三誤判回歸：股價 vs MA 判矛盾、FinMind 要求 URL、PER/PBR 沒標來源。
import assert from 'node:assert/strict';
import {
evidenceAppendixLines,
extractToolEvidence,
applyProgrammaticCheck,
programmaticCheck,
normalizeNumber,
} from '../src/lib/evidenceCore.ts';
import { ensureSourceAppendix} from '../src/lib/reportArtifactCore.ts';

let passed = 0;
function check(name, fn) {
fn();
passed += 1;
console.log('ok -', name);
}

const TOOL_TEXT = [
'\u3010工具結果\u3011',
'stock_data：\u3010範例股（1234） 數據卡\u3011來源 FinMind，以下數字皆為程式計算。',
'[FinMind] 股價（2026-12-18）：收盤 85.20，單日 +1.20%、20 日 +3.40%；MA5 84.10、MA20 79.79、MA60 97.14；近一年區間 60.00～110.00。',
'[FinMind] 估值（2026-12-18）：本益比 5.44、股價淨值比 1.37、殖利率 4.20%。',
'[FM2] 三大法人買賣超（至 2026-12-18，張）：外資 5 日 1,234（FinMind，2026-12-18）',
'\u3010編譯成功：第 42 次，有產物要檢查\u3011',
'報告已自動存檔：「範例」— Downloads/範例.md',
].join('\n');

check('抽證據：FinMind 卡逐行＋FM 事實＋編譯＋檔案，帶資料集與日期', () => {
const ev = extractToolEvidence([TOOL_TEXT]);
assert.ok(ev.some((e) => e.kind === 'finmind' && /股價/.test(e.dataset) && e.date === '2026-12-18'));
assert.ok(ev.some((e) => e.kind === 'finmind' && /估值/.test(e.dataset)));
assert.ok(ev.some((e) => e.id === 'FM2' && e.kind === 'roundtable-fact'));
assert.ok(ev.some((e) => e.kind === 'compile'));
assert.ok(ev.some((e) => e.kind === 'file'));
assert.ok(ev[0].numbers.includes('85.2'));
});

check('數字正規化：85.20＝85.2、千分位去除', () => {
assert.equal(normalizeNumber('85.20'), '85.2');
assert.equal(normalizeNumber('1,234'), '1234');
});

check('程式檢查：股價 vs MA 不同指標不判矛盾、卡上數字不標註', () => {
const ev = extractToolEvidence([TOOL_TEXT]);
const out = '收盤 85.20，MA20 79.79，MA60 97.14，本益比 5.44、股價淨值比 1.37 [FinMind]。';
const c = programmaticCheck(out, ev);
assert.equal(c.conflicts.length, 0);
assert.equal(c.offCardNumbers.length, 0);
assert.equal(applyProgrammaticCheck(out, ev), out);
});

check('程式檢查：同指標衝突＋卡外數字標註、不退回', () => {
const ev = extractToolEvidence([TOOL_TEXT]);
const out = '收盤 85.20，後面又寫收盤 92.00，目標價 150.00。';
const c = programmaticCheck(out, ev);
assert.ok(c.conflicts.length >= 1);
assert.ok(c.offCardNumbers.includes('150'));
assert.match(applyProgrammaticCheck(out, ev), /未經證實/);
});

check('程式檢查：時間區間結束早於開始', () => {
const c = programmaticCheck('行程 18:00-09:00 結束', []);
assert.equal(c.badTimeRanges.length, 1);
});

check('附錄：FinMind 資料集＋日期一條，不需要 URL；已有附錄只補缺的', () => {
const ev = extractToolEvidence([TOOL_TEXT]);
const lines = evidenceAppendixLines(ev);
assert.ok(lines.some((l) => /FinMind/.test(l) && /估值/.test(l) && /2026-12-18/.test(l)));
const out = ensureSourceAppendix('# 分析\n收盤 85.20 [FinMind]。', [], lines);
assert.match(out, /## 資料來源/);
assert.match(out, /FinMind/);
assert.doesNotMatch(out, /未取得可引用的網路來源/);
const again = ensureSourceAppendix(out, [], lines);
assert.equal(again, out);
});

console.log(`evidence: ${passed} passed`);

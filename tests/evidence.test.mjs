// 工具硬證據（v0.50.104）：FinMind 就是證明的一種——
// 截圖三誤判回歸：股價 vs MA 判矛盾、FinMind 要求 URL、PER/PBR 沒標來源。
import assert from 'node:assert/strict';
import {
evidenceAppendixLines,
extractToolEvidence,
filterFalseVerifierIssues,
formatEvidenceForVerifier,
normalizeNumber,
} from '../src/lib/evidenceCore.ts';
import { ensureSourceAppendix} from '../src/lib/reportArtifactCore.ts';
import { verifierSystemPrompt} from '../src/lib/verifierCore.ts';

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
assert.match(formatEvidenceForVerifier(ev), /不需要 URL/);
assert.match(formatEvidenceForVerifier(ev), /85\.2/);
});

check('數字正規化：85.20＝85.2、千分位去除', () => {
assert.equal(normalizeNumber('85.20'), '85.2');
assert.equal(normalizeNumber('1,234'), '1234');
});

check('截圖誤判1：股價 85.20 vs MA20 79.79 vs MA60 97.14 不是一致性矛盾', () => {
const ev = extractToolEvidence([TOOL_TEXT]);
const { kept, dropped} = filterFalseVerifierIssues(
[{
category: 'consistency', severity: 'high',
detail: '內部不一致：股價 85.20 與 MA20 79.79、MA60 97.14 互相矛盾',
evidence: '收盤 85.20、MA20 79.79、MA60 97.14',
}],
ev,
);
assert.equal(kept.length, 0);
assert.equal(dropped.length, 1);
});

check('真矛盾保留：同一指標兩個衝突值', () => {
const ev = extractToolEvidence([TOOL_TEXT]);
const { kept} = filterFalseVerifierIssues(
[{ category: 'consistency', severity: 'high', detail: '收盤價前面寫 85.20、後面寫 92.00，收盤價不一致'}],
ev,
);
assert.equal(kept.length, 1);
});

check('截圖誤判2：FinMind 數字要求 URL/官方說明 → 過濾', () => {
const ev = extractToolEvidence([TOOL_TEXT]);
const { kept} = filterFalseVerifierIssues(
[{
category: 'unsupported_claims', severity: 'high',
detail: 'FinMind 數據沒有提供 URL 或官方說明連結，85.20 無法查證',
}],
ev,
);
assert.equal(kept.length, 0);
});

check('截圖誤判3：PER 5.44 PBR 1.37 在卡上 → 有依據，沒標來源不判無依據', () => {
const ev = extractToolEvidence([TOOL_TEXT]);
const { kept} = filterFalseVerifierIssues(
[{
category: 'unsupported_claims', severity: 'medium',
detail: '本益比 5.44、股價淨值比 1.37 未標示來源',
}],
ev,
);
assert.equal(kept.length, 0);
});

check('卡外數字仍抓：不在證據上的數字保留問題', () => {
const ev = extractToolEvidence([TOOL_TEXT]);
const { kept} = filterFalseVerifierIssues(
[
{ category: 'unsupported_claims', severity: 'high', detail: '目標價 150.00 沒有來源'},
{ category: 'numbers_dates', severity: 'high', detail: '本益比寫 5.44 但目標價 150.00 無依據'},
],
ev,
);
assert.equal(kept.length, 2);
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

check('驗證 prompt：硬證據是證明、不同指標不互比', () => {
const p = verifierSystemPrompt();
assert.match(p, /工具硬證據/);
assert.match(p, /不需要 URL/);
assert.match(p, /不同指標數值不同不是矛盾/);
assert.match(p, /同一指標/);
});

console.log(`evidence: ${passed} passed`);

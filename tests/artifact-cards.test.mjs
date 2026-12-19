// Artifact 互動卡片（v0.50.82）runtime tests：表格／KV／長條圖解析、
// 數字儲存格、報告辨識、複製文字。跑法：node --experimental-transform-types tests/artifact-cards.test.mjs
import assert from 'node:assert/strict';
import {
  barWidthPct,
  chartFromKv,
  chartFromTable,
  chartToText,
  hashText,
  kvFromListItems,
  kvFromParagraph,
  kvToText,
  parseNumberCell,
  reportInfoOf,
  splitCellLinks,
  stripInline,
  tableColumnWidths,
  tableToMarkdown,
} from '../src/lib/artifactCardCore.ts';

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log('ok -', name);
}

check('數字：千分位／%／貨幣／萬億／括號負數', () => {
  assert.equal(parseNumberCell('1,234'), 1234);
  assert.equal(parseNumberCell('12.5%'), 12.5);
  assert.equal(parseNumberCell('NT$ 3,000'), 3000);
  assert.equal(parseNumberCell('**2.5萬**'), 25000);
  assert.equal(parseNumberCell('1.2億'), 120000000);
  assert.equal(parseNumberCell('(1,200)'), -1200);
  assert.equal(parseNumberCell('-45'), -45);
  assert.equal(parseNumberCell('300元'), 300);
});
check('數字：日期／時間／範圍／文字不猜', () => {
  assert.equal(parseNumberCell('2026-12-18'), null);
  assert.equal(parseNumberCell('10:30'), null);
  assert.equal(parseNumberCell('10-20'), null);
  assert.equal(parseNumberCell('約 100'), null);
  assert.equal(parseNumberCell('很高'), null);
  assert.equal(parseNumberCell(''), null);
});
check('表格長條圖：第一個數字欄、標籤取首欄', () => {
  const c = chartFromTable(
    ['項目', '金額', '備註'],
    [
      ['甲', '100', 'x'],
      ['乙', '300', 'y'],
      ['丙', '200', 'z'],
    ],
  );
  assert.equal(c.title, '金額');
  assert.deepEqual(c.points.map((p) => p.value), [100, 300, 200]);
  assert.equal(c.maxAbs, 300);
});
check('表格長條圖：純文字表／同值／太少列回 null', () => {
  assert.equal(chartFromTable(['A', 'B'], [['x', '好'], ['y', '差']]), null);
  assert.equal(chartFromTable(['A', 'B'], [['x', '5'], ['y', '5']]), null);
  assert.equal(chartFromTable(['A', 'B'], [['x', '5']]), null);
  assert.equal(chartFromTable(['A'], [['x'], ['y']]), null);
});
check('表格長條圖：70% 門檻，雜訊列跳過', () => {
  const c = chartFromTable(
    ['月', '營收'],
    [
      ['1月', '10萬'],
      ['2月', '20萬'],
      ['3月', '—'],
      ['4月', '40萬'],
    ],
  );
  assert.equal(c.points.length, 3);
  assert.equal(
    chartFromTable(['月', '營收'], [['1月', '10'], ['2月', '—'], ['3月', '—']]),
    null,
  );
});
check('KV 清單：粗體鍵與全形冒號', () => {
  const kv = kvFromListItems(['**價格**：100 元', '重量：2 kg', '保固：1 年']);
  assert.deepEqual(kv, [
    { key: '價格', value: '100 元' },
    { key: '重量', value: '2 kg' },
    { key: '保固', value: '1 年' },
  ]);
});
check('KV 清單：一般句子／太少項不誤判', () => {
  assert.equal(kvFromListItems(['先去買菜', '再回家煮飯', '最後洗碗']), null);
  assert.equal(kvFromListItems(['價格：100', '重量：2']), null);
  assert.equal(kvFromListItems(['https://example.com', 'a：1', 'b：2', 'c：3'])?.length, 3);
});
check('KV 段落逐行', () => {
  const kv = kvFromParagraph('名稱：測試\n版本：1.0\n狀態：完成');
  assert.equal(kv.length, 3);
  assert.equal(kvFromParagraph('這是一段一般文字。\n第二行也只是敘述。\n第三行。'), null);
});
check('KV 數字長條圖', () => {
  const c = chartFromKv([
    { key: '甲', value: '30%' },
    { key: '乙', value: '70%' },
  ]);
  assert.deepEqual(c.points.map((p) => p.value), [30, 70]);
  assert.equal(chartFromKv([{ key: '甲', value: '好' }, { key: '乙', value: '差' }]), null);
});
check('複製文字：表格 markdown／KV／圖表', () => {
  assert.match(tableToMarkdown(['A', 'B'], [['1', '2']]), /\| A \| B \|\n\| --- \| --- \|\n\| 1 \| 2 \|/);
  assert.equal(kvToText([{ key: '甲', value: '1' }]), '甲：1');
  assert.match(chartToText({ title: '金額', maxAbs: 2, points: [{ label: '甲', value: 2, display: '2' }] }), /金額\n甲：2/);
});
check('報告辨識：表格或長文+標題才算，code fence 不算', () => {
  assert.equal(reportInfoOf('短答覆').isReport, false);
  assert.equal(reportInfoOf('| A | B |\n| --- | --- |\n| 1 | 2 |').isReport, true);
  assert.equal(reportInfoOf('# 報告\n' + '內容'.repeat(250)).isReport, true);
  assert.equal(reportInfoOf('```\n# 不是標題\n| a | b |\n| - | - |\n```').isReport, false);
  assert.equal(reportInfoOf('# 我的報告\n內文').title, '我的報告');
});
check('雜湊穩定、條寬封頂保底', () => {
  assert.equal(hashText('abc'), hashText('abc'));
  assert.notEqual(hashText('abc'), hashText('abd'));
  assert.equal(barWidthPct(50, 100), 50);
  assert.equal(barWidthPct(1, 10000), 2);
  assert.equal(barWidthPct(-200, 100), 100);
  assert.equal(barWidthPct(5, 0), 0);
});
check('stripInline 去標記留文字', () => {
  assert.equal(stripInline('**粗** 與 `code` 與 [連結](https://x)'), '粗 與 code 與 連結');
});

console.log(`\n${passed} passed`);

check('表格欄寬：首欄96、長文字寬、數字窄、連結欄', () => {
  const w = tableColumnWidths(
    ['景點', '特色', '交通方式', '官方連結', '票價'],
    [['湖口老街', '約 300 公尺紅磚羅馬巴洛克街屋，含三元宮與天主堂，可吃在地小吃', '距離台鐵湖口車站較遠，可搭公路客運或幸福巴士前往', 'https://example.com/a', '100']],
  );
  assert.equal(w[0], 96);
  assert.ok(w[1] >= 172 && w[2] >= 172);
  assert.equal(w[3], 112);
  assert.equal(w[4], 92);
  assert.ok(w.reduce((a, b) => a + b, 0) > 340);
});

check('儲存格裸網址拆成連結、不顯示整串', () => {
  const parts = splitCellLinks('https://example.com/x?sno=0（新竹網：https://example.com/y）');
  assert.deepEqual(parts.filter((p) => p.href).map((p) => p.href), [
    'https://example.com/x?sno=0',
    'https://example.com/y',
  ]);
  assert.ok(parts.some((p) => p.text.includes('新竹網')));
  assert.deepEqual(splitCellLinks('免費入場'), [{ text: '免費入場' }]);
});

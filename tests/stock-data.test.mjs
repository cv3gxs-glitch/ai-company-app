// 股票數據卡（v0.50.78）runtime tests
// 跑法：node --experimental-transform-types tests/stock-data.test.mjs
import assert from 'node:assert/strict';
import { buildStockCard, detectStock, parseSymbolArg } from '../src/lib/stockDataCore.ts';

let passed = 0;
function check(name, fn) { fn(); passed += 1; console.log('ok -', name); }

check('名稱偵測', () => {
  assert.deepEqual(detectStock('台積電可以買嗎'), { symbol: '2330', name: '台積電' });
  assert.equal(detectStock('鴻海跟廣達誰好').symbol, '2317');
});
check('代號需股票語境，年份不誤判', () => {
  assert.equal(detectStock('2330 股票分析').symbol, '2330');
  assert.equal(detectStock('2026 年計畫'), null);
  assert.equal(detectStock('買了 1234 元的東西'), null);
  assert.equal(detectStock('0050 可以買嗎').symbol, '0050');
});
check('工具參數解析', () => {
  assert.equal(parseSymbolArg('2330').symbol, '2330');
  assert.equal(parseSymbolArg('台積電').symbol, '2330');
  assert.equal(parseSymbolArg(''), null);
});

const price = Array.from({ length: 260 }, (_, i) => ({
  date: '2026-01-' + String((i % 28) + 1).padStart(2, '0'),
  close: 100 + i, Trading_Volume: 10000000,
}));
price[259].date = '2026-12-17';
const inst = [];
for (let d = 1; d <= 25; d++) {
  const date = '2026-11-' + String(d).padStart(2, '0');
  inst.push({ date, name: 'Foreign_Investor', buy: 2000000, sell: 1000000 });
  inst.push({ date, name: 'Investment_Trust', buy: 500000, sell: 1000000 });
  inst.push({ date, name: 'Dealer_self', buy: 0, sell: 100000 });
}
const revenue = [];
for (let i = 0; i < 14; i++) {
  revenue.push({ date: 'x', revenue_year: 2025 + Math.floor((10 + i) / 12), revenue_month: ((10 + i) % 12) + 1, revenue: 100e8 * (i + 1) });
}
const card = buildStockCard({ symbol: '2330', name: '台積電' }, {
  price, inst,
  per: [{ date: '2026-12-17', PER: 25.5, PBR: 6.1, dividend_yield: 2.3 }],
  margin: [
    { date: '2026-11-20', MarginPurchaseTodayBalance: 20000000, ShortSaleTodayBalance: 1000000 },
    { date: '2026-12-17', MarginPurchaseTodayBalance: 30000000, ShortSaleTodayBalance: 2000000 },
  ],
  revenue,
  financials: [
    { date: '2026-03-31', type: 'EPS', value: 10 },
    { date: '2026-06-30', type: 'EPS', value: 11 },
    { date: '2026-09-30', type: 'EPS', value: 12 },
    { date: '2026-12-31', type: 'EPS', value: 13 },
    { date: '2026-12-31', type: 'Revenue', value: 1000 },
    { date: '2026-12-31', type: 'GrossProfit', value: 550 },
    { date: '2026-12-31', type: 'OperatingIncome', value: 420 },
  ],
  shareholding: [
    { date: '2026-11-20', ForeignInvestmentSharesRatio: 70 },
    { date: '2026-12-17', ForeignInvestmentSharesRatio: 71.5 },
  ],
}, ['外資持股測試失敗']);

check('股價計算 MA/區間/漲幅', () => {
  assert.ok(card.includes('收盤 359.00'));
  assert.ok(card.includes('MA5 357.00'));
  assert.ok(card.includes('近一年區間 110.00～359.00'));
  assert.ok(card.includes('[FinMind]'));
});
check('法人以交易日分組（5 日外資 = 5,000 張）', () => {
  assert.ok(card.includes('外資 5 日 5,000、20 日 20,000'));
  assert.ok(card.includes('投信 5 日 -2,500'));
});
check('估值/融資融券/營收/EPS/持股', () => {
  assert.ok(card.includes('本益比 25.50'));
  assert.ok(card.includes('融資餘額 30,000 張'));
  assert.ok(card.includes('融券餘額 2,000 張'));
  assert.ok(card.includes('YoY +'));
  assert.ok(card.includes('近四季合計約 46.00 元'));
  assert.ok(card.includes('毛利率 55.0%'));
  assert.ok(card.includes('外資持股（2026-12-17）：71.50%'));
});
check('失敗清單明示', () => {
  assert.ok(card.includes('本次抓不到的資料：外資持股測試失敗'));
  const empty = buildStockCard({ symbol: '9999', name: '' }, {}, ['股價']);
  assert.ok(empty.includes('不要編造數字'));
});

console.log(passed + ' passed');

// 股票資料卡核心（v0.50.78）：純函式，偵測台股代號/名稱 + 用 FinMind 原始列
// 確定性計算數據卡。模型只能引用卡上數字，卡上沒有的不准編。

export type Row = Record<string, unknown>;

export interface StockRef { symbol: string; name: string}

/** 常見台股名稱 → 代號（名稱偵測第一層；查不到再用 TaiwanStockInfo 全表） */
export const COMMON_STOCKS: Record<string, string> = {
台積電: '2330', 鴻海: '2317', 聯發科: '2454', 台達電: '2308', 中華電: '2412',
富邦金: '2881', 國泰金: '2882', 中信金: '2891', 玉山金: '2884', 兆豐金: '2886',
聯電: '2303', 日月光: '3711', 廣達: '2382', 緯創: '3231', 技嘉: '2376',
華碩: '2357', 宏碁: '2353', 台塑: '1301', 南亞: '1303', 中鋼: '2002',
長榮: '2603', 陽明: '2609', 萬海: '2615', 統一: '1216', 食品: '1216',
大立光: '3008', 研華: '2395', 瑞昱: '2379', 聯詠: '3034', 智邦: '2345',
世芯: '3661', 緯穎: '6669', 奇鋐: '3017', 雙鴻: '3324', 創意: '3443',
力積電: '6770', 群創: '3481', 友達: '2409', 欣興: '3037', 南電: '8046',
景碩: '3189', 健鼎: '3044', 台光電: '2383', 金像電: '2368', 臻鼎: '4958',
中華車: '2204', 裕隆: '2201', 和泰車: '2207', 台泥: '1101', 亞泥: '1102',
遠傳: '4904', 台灣大: '3045', 中華航空: '2610', 華航: '2610', 長榮航: '2618',
元大金: '2885', 第一金: '2892', 合庫金: '5880', 凱基金: '2883', 永豐金: '2890',
台新金: '2887', 新光金: '2888', 開發金: '2883', 國票金: '2889', 彰銀: '2801',
'0050': '0050', '0056': '0056', '00878': '00878', '00919': '00919', '00929': '00929',
};

const STOCK_CONTEXT_RE = /(股|投資|買進|賣出|法人|外資|投信|融資|營收|本益比|殖利率|EPS|eps|行情|漲|跌|停損|停利|進場|出場|加碼|減碼|持有|配息|除息|財報|籌碼|技術面|基本面|目標價|可以買|值得)/;

/**
* 從文字偵測台股：名稱命中直接回；4 碼數字需有股票語境（避免年份/金額誤判），
* 00 開頭 ETF 代號（0050 等 4-6 碼）同樣要語境。CEO 工具明確傳 symbol 時走 parseSymbolArg。
*/
export function detectStock(text: string): StockRef | null {
const s = String(text || '');
let best: StockRef | null = null;
for (const [name, symbol] of Object.entries(COMMON_STOCKS)) {
if (/^\d+$/.test(name)) continue;
if (s.includes(name) && (!best || name.length > best.name.length)) best = { symbol, name};
}
if (best) return best;
if (!STOCK_CONTEXT_RE.test(s)) return null;
const m = s.match(/(?<!\d)(00\d{2,4}|[1-9]\d{3})(?!\d)/);
if (!m) return null;
const v = m[1];
if (v.length === 4 &&!v.startsWith('00')) {
const n = Number(v);
if (n >= 1900 && n <= 2099) return null;
}
return { symbol: v, name: ''};
}

/** CEO 工具參數：代號或名稱都收 */
export function parseSymbolArg(raw: string): StockRef | null {
const s = String(raw || '').trim();
if (!s) return null;
if (/^(00\d{2,4}|[1-9]\d{3,5})$/.test(s)) return { symbol: s, name: ''};
for (const [name, symbol] of Object.entries(COMMON_STOCKS)) {
if (name === s) return { symbol, name};
}
const d = detectStock(s + ' 股票');
return d;
}

function num(r: Row, k: string): number {
const v = Number(r?.[k]);
return Number.isFinite(v)? v: 0;
}
function fmt(n: number, d = 2): string {
return n.toLocaleString('zh-TW', { minimumFractionDigits: d, maximumFractionDigits: d});
}
function fmt0(n: number): string { return Math.round(n).toLocaleString('zh-TW');}
function pct(n: number): string { return (n >= 0? '+': '') + fmt(n, 2) + '%';}
function avgLast(vals: number[], n: number): number {
const s = vals.slice(-n);
return s.length? s.reduce((a, b) => a + b, 0) / s.length: 0;
}

export interface StockDatasets {
price?: Row[]; inst?: Row[]; per?: Row[]; margin?: Row[];
revenue?: Row[]; financials?: Row[]; shareholding?: Row[];
}
export const DATASET_LABELS: Record<keyof StockDatasets, string> = {
price: '股價', inst: '三大法人', per: '估值(PER/PBR/殖利率)', margin: '融資融券',
revenue: '月營收', financials: '財報(EPS)', shareholding: '外資持股',
};

/** 用各資料集原始列組數據卡（每行帶日期與 [FinMind] 標籤）。failed 列出抓不到的資料集。 */
export function buildStockCard(ref: StockRef, data: StockDatasets, failed: string[] = []): string {
const lines: string[] = [];
const title = ref.name? `${ref.name}（${ref.symbol}）`: ref.symbol;
lines.push(`來源 FinMind，以下數字皆為程式計算，引用時標 [FinMind] 與日期；卡上沒有的數字不准推測或編造。`);

const price = (data.price?? []).filter((r) => num(r, 'close') > 0);
if (price.length) {
const closes = price.map((r) => num(r, 'close'));
const vols = price.map((r) => num(r, 'Trading_Volume'));
const last = closes[closes.length - 1];
const lastDate = String(price[price.length - 1].date?? '');
const chg = (n: number) => closes.length > n? pct((last / closes[closes.length - 1 - n] - 1) * 100): '資料不足';
const yr = closes.slice(-250);
const hi52 = Math.max(...yr); const lo52 = Math.min(...yr);
const pos = hi52 > lo52? Math.round(((last - lo52) / (hi52 - lo52)) * 100): 0;
lines.push(`[FinMind] 股價（${lastDate}）：收盤 ${fmt(last)}，單日 ${chg(1)}、5 日 ${chg(5)}、20 日 ${chg(20)}、60 日 ${chg(60)}；MA5 ${fmt(avgLast(closes, 5))}、MA20 ${fmt(avgLast(closes, 20))}、MA60 ${fmt(avgLast(closes, 60))}；近一年區間 ${fmt(lo52)}～${fmt(hi52)}，目前位於區間 ${pos}% 處；5 日均量 ${fmt0(avgLast(vols, 5) / 1000)} 張、20 日均量 ${fmt0(avgLast(vols, 20) / 1000)} 張。`);
}

const inst = data.inst?? [];
if (inst.length) {
// 以「日期」分組算近 N 個交易日（舊版以列數算，一天三列會算錯）
const dates = [...new Set(inst.map((r) => String(r.date?? '')))].sort();
const sumNet = (match: (name: string) => boolean, days: number) => {
const keep = new Set(dates.slice(-days));
return inst.filter((r) => keep.has(String(r.date?? '')) && match(String(r.name?? '')))
.reduce((a, r) => a + num(r, 'buy') - num(r, 'sell'), 0) / 1000;
};
const foreign = (n: string) => n.includes('Foreign_Investor') || n.includes('Foreign_Dealer_Self');
const trust = (n: string) => n.includes('Investment_Trust');
const dealer = (n: string) => n.includes('Dealer_self') || n.includes('Dealer_Hedging');
const lastDate = dates[dates.length - 1]?? '';
lines.push(`[FinMind] 三大法人買賣超（至 ${lastDate}，張）：外資 5 日 ${fmt0(sumNet(foreign, 5))}、20 日 ${fmt0(sumNet(foreign, 20))}；投信 5 日 ${fmt0(sumNet(trust, 5))}、20 日 ${fmt0(sumNet(trust, 20))}；自營商 5 日 ${fmt0(sumNet(dealer, 5))}、20 日 ${fmt0(sumNet(dealer, 20))}。`);
}

const per = data.per?? [];
if (per.length) {
const row = per[per.length - 1];
lines.push(`[FinMind] 估值（${String(row.date?? '')}）：本益比 ${fmt(num(row, 'PER'))}、股價淨值比 ${fmt(num(row, 'PBR'))}、殖利率 ${fmt(num(row, 'dividend_yield'))}%。`);
}

const margin = data.margin?? [];
if (margin.length) {
const last = margin[margin.length - 1];
const prev = margin[Math.max(0, margin.length - 21)];
const bal = num(last, 'MarginPurchaseTodayBalance') / 1000;
const prevBal = num(prev, 'MarginPurchaseTodayBalance') / 1000;
const short = num(last, 'ShortSaleTodayBalance') / 1000;
const prevShort = num(prev, 'ShortSaleTodayBalance') / 1000;
lines.push(`[FinMind] 融資融券（${String(last.date?? '')}）：融資餘額 ${fmt0(bal)} 張（20 交易日前 ${fmt0(prevBal)} 張，${bal >= prevBal? '增': '減'} ${fmt0(Math.abs(bal - prevBal))} 張）；融券餘額 ${fmt0(short)} 張（20 交易日前 ${fmt0(prevShort)} 張）。`);
}

const rev = [...(data.revenue?? [])].sort((a, b) =>
(num(a, 'revenue_year') * 100 + num(a, 'revenue_month')) - (num(b, 'revenue_year') * 100 + num(b, 'revenue_month')));
if (rev.length) {
const last = rev[rev.length - 1];
const prevM = rev[rev.length - 2];
const prevY = rev.find((r) => num(r, 'revenue_year') === num(last, 'revenue_year') - 1
&& num(r, 'revenue_month') === num(last, 'revenue_month'));
const r = num(last, 'revenue');
const mom = prevM && num(prevM, 'revenue') > 0? pct((r / num(prevM, 'revenue') - 1) * 100): '資料不足';
const yoy = prevY && num(prevY, 'revenue') > 0? pct((r / num(prevY, 'revenue') - 1) * 100): '資料不足';
const cum = rev.slice(-12).reduce((a, x) => a + num(x, 'revenue'), 0);
lines.push(`[FinMind] 月營收（${num(last, 'revenue_year')}/${num(last, 'revenue_month')}）：${fmt(r / 1e8, 1)} 億元，MoM ${mom}、YoY ${yoy}；近 12 個月累計 ${fmt(cum / 1e8, 1)} 億元。`);
}

const fin = data.financials?? [];
if (fin.length) {
const byType = (type: string) => fin.filter((r) => String(r.type?? '') === type)
.sort((a, b) => String(a.date).localeCompare(String(b.date)));
const eps = byType('EPS');
if (eps.length) {
const last4 = eps.slice(-4);
const ttm = last4.reduce((a, r) => a + num(r, 'value'), 0);
const last = eps[eps.length - 1];
lines.push(`[FinMind] EPS（單季，至 ${String(last.date?? '')}）：最近一季 ${fmt(num(last, 'value'))} 元，近四季合計約 ${fmt(ttm)} 元（各季 ${last4.map((r) => fmt(num(r, 'value'))).join(' / ')}）。`);
}
const revQ = byType('Revenue'); const gp = byType('GrossProfit'); const oi = byType('OperatingIncome');
if (revQ.length && gp.length) {
const r = num(revQ[revQ.length - 1], 'value');
const g = num(gp[gp.length - 1], 'value');
const o = oi.length? num(oi[oi.length - 1], 'value'): 0;
if (r > 0) lines.push(`[FinMind] 最新一季毛利率 ${fmt((g / r) * 100, 1)}%${oi.length? `、營業利益率 ${fmt((o / r) * 100, 1)}%`: ''}（${String(revQ[revQ.length - 1].date?? '')}）。`);
}
}

const sh = data.shareholding?? [];
if (sh.length) {
const last = sh[sh.length - 1];
const prev = sh[Math.max(0, sh.length - 21)];
const ratio = num(last, 'ForeignInvestmentSharesRatio');
if (ratio > 0) {
lines.push(`[FinMind] 外資持股（${String(last.date?? '')}）：${fmt(ratio)}%（約 20 交易日前 ${fmt(num(prev, 'ForeignInvestmentSharesRatio'))}%）。`);
}
}

if (failed.length) lines.push(`（本次抓不到的資料：${failed.join('、')}，分析時請註明缺口，不要用猜的補。）`);
if (lines.length <= (failed.length ? 2 : 1)) lines.push('（FinMind 這次沒有抓到任何數據，請明說資料不足，不要編造數字。）');
return lines.join('\n');
}

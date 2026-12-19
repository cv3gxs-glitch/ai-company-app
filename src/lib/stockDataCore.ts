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
長榮: '2603', 陽明: '2609', 萬海: '2615', 統一企業: '1216', 統一超: '2912',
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
* 歧義名稱：日常用語也常見（統一發票、長榮航空、陽明山、萬海…），
* 必須同時有股票語境才算命中，避免聊天誤注入數據卡。
*/
const AMBIGUOUS_NAMES = new Set(['統一', '統一超', '長榮', '長榮航', '中華航空', '華航', '陽明', '萬海', '台塑', '南亞', '中鋼', '華碩', '宏碁', '技嘉', '研華', '友達', '群創', '裕隆', '彰銀', '遠傳', '台灣大']);
const AMBIGUOUS_ALIASES: Record<string, string> = { 統一: '1216' };

/**
* 從文字偵測台股（可多檔，最多 3 檔）：名稱命中回；歧義名稱需股票語境；
* 4 碼數字需有股票語境（避免年份/金額誤判），00 開頭 ETF（0050 等）同樣要語境。
* CEO 工具明確傳 symbol 時走 parseSymbolArg。
*/
export function detectStocks(text: string, max = 3): StockRef[] {
const s = String(text || '');
const hasCtx = STOCK_CONTEXT_RE.test(s);
const found: Array<StockRef & { at: number }> = [];
const seen = new Set<string>();
const consider = (name: string, symbol: string) => {
  const at = s.indexOf(name);
  if (at < 0 || seen.has(symbol)) return;
  if (AMBIGUOUS_NAMES.has(name) && !hasCtx) return;
  // 「統一發票/統一超商」不是統一企業；「長榮航」已由較長名稱優先處理
  if (name === '統一' && /統一(發票|超商|超|編號|規格|格式)/.test(s)) return;
  seen.add(symbol);
  found.push({ symbol, name, at });
};
for (const [name, symbol] of Object.entries(COMMON_STOCKS)) {
  if (/^\d+$/.test(name)) continue;
  consider(name, symbol);
}
for (const [name, symbol] of Object.entries(AMBIGUOUS_ALIASES)) consider(name, symbol);
// 名稱重疊時留較長者（長榮航 vs 長榮、統一企業 vs 統一）
const kept = found.filter((f) => !found.some((g) => g !== f && g.name.length > f.name.length
  && f.at >= g.at && f.at + f.name.length <= g.at + g.name.length));
kept.sort((a, b) => a.at - b.at || b.name.length - a.name.length);
const out: StockRef[] = kept.slice(0, max).map(({ symbol, name }) => ({ symbol, name }));
if (out.length >= max || !hasCtx) return out;
const re = /(?<!\d)(00\d{2,4}|[1-9]\d{3})(?!\d)/g;
let m: RegExpExecArray | null;
while ((m = re.exec(s)) && out.length < max) {
  const v = m[1];
  if (v.length === 4 && !v.startsWith('00')) {
    const n = Number(v);
    if (n >= 1900 && n <= 2099) continue;
  }
  if (!out.some((r) => r.symbol === v)) out.push({ symbol: v, name: '' });
}
return out;
}

export function detectStock(text: string): StockRef | null {
  return detectStocks(text, 1)[0] ?? null;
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
lines.push(`【${title} 數據卡】來源 FinMind，以下數字皆為程式計算，引用時標 [FinMind] 與日期；卡上沒有的數字不准推測或編造。`);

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
const ma = (n: number) => closes.length >= n ? `MA${n} ${fmt(avgLast(closes, n))}` : `MA${closes.length}（資料不足 ${n} 日） ${fmt(avgLast(closes, n))}`;
const vma = (n: number) => vols.length >= n ? `${n} 日均量 ${fmt0(avgLast(vols, n) / 1000)} 張` : `${vols.length} 日均量（資料不足 ${n} 日） ${fmt0(avgLast(vols, n) / 1000)} 張`;
const rangeLabel = yr.length >= 250 ? '近一年區間' : `近 ${yr.length} 個交易日區間（資料不足一年）`;
lines.push(`[FinMind] 股價（${lastDate}）：收盤 ${fmt(last)}，單日 ${chg(1)}、5 日 ${chg(5)}、20 日 ${chg(20)}、60 日 ${chg(60)}；${ma(5)}、${ma(20)}、${ma(60)}；${rangeLabel} ${fmt(lo52)}～${fmt(hi52)}，目前位於區間 ${pos}% 處；${vma(5)}、${vma(20)}。`);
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
const d5 = Math.min(5, dates.length); const d20 = Math.min(20, dates.length);
const instNote = dates.length < 20 ? `（資料只有 ${dates.length} 個交易日）` : '';
lines.push(`[FinMind] 三大法人買賣超（至 ${lastDate}，張）${instNote}：外資 ${d5} 日 ${fmt0(sumNet(foreign, 5))}、${d20} 日 ${fmt0(sumNet(foreign, 20))}；投信 ${d5} 日 ${fmt0(sumNet(trust, 5))}、${d20} 日 ${fmt0(sumNet(trust, 20))}；自營商 ${d5} 日 ${fmt0(sumNet(dealer, 5))}、${d20} 日 ${fmt0(sumNet(dealer, 20))}。`);
}

const per = data.per?? [];
if (per.length) {
const row = per[per.length - 1];
const perV = num(row, 'PER'); const pbrV = num(row, 'PBR'); const yldV = num(row, 'dividend_yield');
lines.push(`[FinMind] 估值（${String(row.date?? '')}）：本益比 ${perV > 0 ? fmt(perV) : 'n/a（EPS 非正）'}、股價淨值比 ${pbrV > 0 ? fmt(pbrV) : 'n/a'}、殖利率 ${yldV >= 0 ? fmt(yldV) + '%' : 'n/a'}。`);
}

const margin = data.margin?? [];
if (margin.length) {
const last = margin[margin.length - 1];
const prev = margin[Math.max(0, margin.length - 21)];
const bal = num(last, 'MarginPurchaseTodayBalance') / 1000;
const prevBal = num(prev, 'MarginPurchaseTodayBalance') / 1000;
const short = num(last, 'ShortSaleTodayBalance') / 1000;
const prevShort = num(prev, 'ShortSaleTodayBalance') / 1000;
const back = Math.min(20, margin.length - 1);
lines.push(`[FinMind] 融資融券（${String(last.date?? '')}）：融資餘額 ${fmt0(bal)} 張（${back} 交易日前 ${fmt0(prevBal)} 張，${bal >= prevBal? '增': '減'} ${fmt0(Math.abs(bal - prevBal))} 張）；融券餘額 ${fmt0(short)} 張（${back} 交易日前 ${fmt0(prevShort)} 張）。`);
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
const cumMonths = Math.min(12, rev.length);
const cum = rev.slice(-12).reduce((a, x) => a + num(x, 'revenue'), 0);
lines.push(`[FinMind] 月營收（${num(last, 'revenue_year')}/${num(last, 'revenue_month')}）：${fmt(r / 1e8, 1)} 億元，MoM ${mom}、YoY ${yoy}；近 ${cumMonths} 個月累計 ${fmt(cum / 1e8, 1)} 億元。`);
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
lines.push(`[FinMind] EPS（單季，至 ${String(last.date?? '')}）：最近一季 ${fmt(num(last, 'value'))} 元，近 ${last4.length} 季合計約 ${fmt(ttm)} 元（各季 ${last4.map((r) => fmt(num(r, 'value'))).join(' / ')}）。`);
}
// 毛利率/營益率必須同季對齊：取 Revenue/GrossProfit 共同的最新日期，OperatingIncome 同日才用
const revQ = byType('Revenue'); const gp = byType('GrossProfit'); const oi = byType('OperatingIncome');
const gpByDate = new Map(gp.map((r) => [String(r.date ?? ''), r]));
const oiByDate = new Map(oi.map((r) => [String(r.date ?? ''), r]));
const aligned = [...revQ].reverse().find((r) => gpByDate.has(String(r.date ?? '')));
if (aligned) {
const d = String(aligned.date ?? '');
const r = num(aligned, 'value');
const g = num(gpByDate.get(d)!, 'value');
const oiRow = oiByDate.get(d);
if (r > 0) lines.push(`[FinMind] 最新一季毛利率 ${fmt((g / r) * 100, 1)}%${oiRow ? `、營業利益率 ${fmt((num(oiRow, 'value') / r) * 100, 1)}%` : ''}（${d}）。`);
}
}

const sh = data.shareholding?? [];
if (sh.length) {
const last = sh[sh.length - 1];
const prev = sh[Math.max(0, sh.length - 21)];
const ratio = num(last, 'ForeignInvestmentSharesRatio');
if (ratio > 0) {
lines.push(`[FinMind] 外資持股（${String(last.date?? '')}）：${fmt(ratio)}%（約 ${Math.min(20, sh.length - 1)} 交易日前 ${fmt(num(prev, 'ForeignInvestmentSharesRatio'))}%）。`);
}
}

if (failed.length) lines.push(`（本次抓不到的資料：${failed.join('、')}，分析時請註明缺口，不要用猜的補。）`);
if (lines.length <= (failed.length ? 2 : 1)) lines.push('（FinMind 這次沒有抓到任何數據，請明說資料不足，不要編造數字。）');
return lines.join('\n');
}

// FinMind 抓取層（v0.50.78）：CEO stock_data 工具與聊天自動注入共用。
// token 可選（沒填也能抓，額度較低）；結果快取 localStorage 4 小時，省免費額度；
// 單一資料集失敗不擋其他，失敗清單寫進數據卡。
import { loadFinmind } from './store';
import {
  buildStockCard, DATASET_LABELS, detectStock, detectStocks, parseSymbolArg,
  type Row, type StockDatasets, type StockRef,
} from './stockDataCore';

const CACHE_KEY = 'ai_company_stock_cache_v1';
const TTL_MS = 4 * 60 * 60 * 1000;

interface CacheEntry { at: number; card: string; ttl?: number }
const FAILED_TTL_MS = 10 * 60 * 1000; // 有資料集失敗：短快取，別把缺口凍結 4 小時
function readCache(): Record<string, CacheEntry> {
  try { return JSON.parse(localStorage.getItem(CACHE_KEY) || '{}') as Record<string, CacheEntry>; }
  catch { return {}; }
}
function writeCache(symbol: string, card: string, ttl: number = TTL_MS): void {
  try {
    const all = readCache();
    all[symbol] = { at: Date.now(), card, ttl };
    const keys = Object.keys(all).sort((a, b) => all[b].at - all[a].at).slice(0, 20);
    const trimmed: Record<string, CacheEntry> = {};
    for (const k of keys) trimmed[k] = all[k];
    localStorage.setItem(CACHE_KEY, JSON.stringify(trimmed));
  } catch { /* 快取寫失敗不影響功能 */ }
}

function daysAgo(n: number): string {
  const d = new Date(Date.now() - n * 86400000);
  return d.toISOString().slice(0, 10);
}

async function finmind(token: string, dataset: string, dataId: string, start: string, signal?: AbortSignal): Promise<Row[]> {
  const url = 'https://api.finmindtrade.com/api/v4/data?dataset=' + encodeURIComponent(dataset)
    + '&data_id=' + encodeURIComponent(dataId) + '&start_date=' + encodeURIComponent(start)
    + (token ? '&token=' + encodeURIComponent(token) : '');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  const onAbort = () => ctrl.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    const o = (await res.json()) as { status?: number; msg?: string; data?: Row[] };
    if (o.status !== 200) throw new Error('FinMind ' + dataset + ' ' + String(o.status) + ' ' + String(o.msg ?? '').slice(0, 60));
    return Array.isArray(o.data) ? o.data : [];
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

/** 名稱不在常見表時，用 TaiwanStockInfo 全表對照（快取 7 天，只存名稱→代號對照） */
async function resolveName(token: string, text: string, signal?: AbortSignal): Promise<StockRef | null> {
  const key = 'ai_company_stock_info_v1';
  let map: Record<string, string> | null = null;
  try {
    const raw = JSON.parse(localStorage.getItem(key) || 'null') as { at: number; map: Record<string, string> } | null;
    if (raw && Date.now() - raw.at < 7 * 86400000) map = raw.map;
  } catch { map = null; }
  if (!map) {
    const rows = await finmind(token, 'TaiwanStockInfo', '', '2000-01-01', signal);
    map = {};
    for (const r of rows) {
      const name = String(r.stock_name ?? ''); const id = String(r.stock_id ?? '');
      if (name && id && !(name in map)) map[name] = id;
    }
    try { localStorage.setItem(key, JSON.stringify({ at: Date.now(), map })); } catch { /* ignore */ }
  }
  let best: StockRef | null = null;
  const hasCtx = /股|投資|買進|賣出|法人|外資|營收|本益比|殖利率|行情|財報|籌碼|可以買|值得/.test(text);
  for (const [name, symbol] of Object.entries(map)) {
    // 全表名稱很多是日常詞（食品、統一…）：2 字名稱必須有股票語境
    if (name.length < 2 || (name.length === 2 && !hasCtx)) continue;
    if (text.includes(name) && (!best || name.length > best.name.length)) {
      best = { symbol, name };
    }
  }
  return best;
}

const PLAN: { key: keyof StockDatasets; dataset: string; startDays: number }[] = [
  { key: 'price', dataset: 'TaiwanStockPrice', startDays: 400 },
  { key: 'inst', dataset: 'TaiwanStockInstitutionalInvestorsBuySell', startDays: 45 },
  { key: 'per', dataset: 'TaiwanStockPER', startDays: 30 },
  { key: 'margin', dataset: 'TaiwanStockMarginPurchaseShortSale', startDays: 45 },
  { key: 'revenue', dataset: 'TaiwanStockMonthRevenue', startDays: 800 },
  { key: 'financials', dataset: 'TaiwanStockFinancialStatements', startDays: 800 },
  { key: 'shareholding', dataset: 'TaiwanStockShareholding', startDays: 45 },
];

/** 抓一檔股票的完整數據卡（快取優先）。ref 可給代號/名稱/整句話。 */
export async function fetchStockCard(input: string, signal?: AbortSignal): Promise<string> {
  let ref = parseSymbolArg(input) ?? detectStock(input);
  const token = await loadFinmind().catch(() => '');
  if (!ref) ref = await resolveName(token, input, signal).catch(() => null);
  if (!ref) return '找不到對應的台股代號。請給股票代號（例如 2330）或完整股票名稱。';

  const cached = readCache()[ref.symbol];
  if (cached && Date.now() - cached.at < (cached.ttl ?? TTL_MS)) return cached.card;

  const data: StockDatasets = {};
  const failed: string[] = [];
  await Promise.all(PLAN.map(async (p) => {
    try {
      const rows = await finmind(token, p.dataset, ref!.symbol, daysAgo(p.startDays), signal);
      if (rows.length) data[p.key] = rows;
      else failed.push(DATASET_LABELS[p.key]);
    } catch {
      failed.push(DATASET_LABELS[p.key]);
    }
  }));
  const card = buildStockCard(ref, data, failed);
  // 空卡（沒股價）不快取；有失敗資料集只短快取，恢復後很快能重抓
  if (data.price) writeCache(ref.symbol, card, failed.length ? FAILED_TTL_MS : TTL_MS);
  return card;
}

/** 聊天自動注入：偵測到台股才抓，抓不到回空字串不擋回答 */
export async function stockCardForChat(text: string, signal?: AbortSignal): Promise<string> {
  const refs = detectStocks(text, 3);
  if (!refs.length) return '';
  const cards = await Promise.all(refs.map(async (ref) => {
    try {
      const card = await fetchStockCard(ref.name ? `${ref.name} ${ref.symbol}` : ref.symbol, signal);
      return card.startsWith('找不到') ? '' : card;
    } catch {
      return '';
    }
  }));
  return cards.filter(Boolean).join('\n\n');
}

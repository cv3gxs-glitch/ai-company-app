package com.cubelv.aicompany;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLDecoder;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * 圓桌研究階段用到的外部資料：網路搜尋、Google 新聞 RSS、FinMind、Yahoo 行情。
 * 全部是免金鑰（FinMind 除外），只取標題、摘要、日期與必要的數字。
 */
public final class RoundtableData {

    private static final String UA =
            "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Mobile Safari/537.36";

    private RoundtableData() {
    }

    public static class Item {
        public final String title;
        public final String source;
        public final String date;
        /** 原文網址：報告最後的參考網址要能直接點開 */
        public final String url;

        Item(String title, String source, String date, String url) {
            this.title = title;
            this.source = source;
            this.date = date;
            this.url = url == null ? "" : url;
        }
    }

    /* ------------------------------------------------------------ 搜尋 */

    /** DuckDuckGo 網頁版；解析不到就回空清單，由呼叫端改用新聞 RSS。 */
    public static List<Item> duckDuckGo(String q, int max) {
        List<Item> out = new ArrayList<>();
        try {
            String html = get("https://html.duckduckgo.com/html/?q=" + enc(q));
            Pattern pa = Pattern.compile(
                    "<a[^>]+class=\"result__a\"[^>]*href=\"([^\"]+)\"[^>]*>(.*?)</a>",
                    Pattern.DOTALL);
            Pattern ps = Pattern.compile(
                    "class=\"result__snippet\"[^>]*>(.*?)</(?:a|div|td)>",
                    Pattern.DOTALL);
            Matcher ma = pa.matcher(html);
            Matcher ms = ps.matcher(html);
            List<String> snippets = new ArrayList<>();
            while (ms.find()) snippets.add(clean(ms.group(1)));
            int i = 0;
            while (ma.find() && out.size() < max) {
                String href = ma.group(1);
                int u = href.indexOf("uddg=");
                if (u >= 0) {
                    String tail = href.substring(u + 5);
                    int amp = tail.indexOf('&');
                    if (amp >= 0) tail = tail.substring(0, amp);
                    href = URLDecoder.decode(tail, "UTF-8");
                }
                String title = clean(ma.group(2));
                if (title.isEmpty()) {
                    i++;
                    continue;
                }
                String host = hostOf(href);
                String snip = i < snippets.size() ? snippets.get(i) : "";
                // 摘要接到標題後面一起當成一條事實，長度先砍到 120 字
                String t = title + (snip.isEmpty() ? "" : "｜" + cut(snip, 120));
                out.add(new Item(t, host, today(), href));
                i++;
            }
        } catch (Exception ignored) {
        }
        return out;
    }

    /** Google 新聞 RSS：中文標題、來源與日期都拆得出來。 */
    public static List<Item> googleNews(String q, int max) {
        List<Item> out = new ArrayList<>();
        try {
            String url = "https://news.google.com/rss/search?q=" + enc(q)
                    + "&hl=zh-TW&gl=TW&ceid=TW:zh-Hant";
            String xml = get(url);
            Pattern pi = Pattern.compile("<item>(.*?)</item>", Pattern.DOTALL);
            Matcher mi = pi.matcher(xml);
            while (mi.find() && out.size() < max) {
                String block = mi.group(1);
                String title = tag(block, "title");
                String source = tag(block, "source");
                String pub = tag(block, "pubDate");
                String link = tag(block, "link");
                title = clean(title);
                if (title.isEmpty()) continue;
                // Google 新聞標題尾巴常是「 - 媒體名」
                if (!source.isEmpty() && title.endsWith(" - " + source)) {
                    title = title.substring(0, title.length() - source.length() - 3);
                }
                out.add(new Item(title, source.isEmpty() ? "Google 新聞" : clean(source), dateOf(pub), link));
            }
        } catch (Exception ignored) {
        }
        return out;
    }

    /* ------------------------------------------------------------ FinMind */

    // FinMind 快取（v0.50.78）：省免費額度，一般資料 4 小時、股票全表 7 天
    private static final Map<String, Object[]> FM_CACHE = new LinkedHashMap<>();

    /** FinMind v4 資料集；token 可選（沒填額度較低但能抓）；status 不是 200 就丟錯。 */
    public static JSONArray finmind(String token, String dataset, String dataId, String startDate)
            throws Exception {
        return finmind(token, dataset, dataId, startDate, false);
    }

    /** bypassCache=true 給 finmindTest 用：測 token 不能吃快取假裝成功 */
    public static JSONArray finmind(String token, String dataset, String dataId, String startDate,
                                    boolean bypassCache) throws Exception {
        String cacheKey = dataset + "|" + dataId + "|" + startDate;
        long ttl = "TaiwanStockInfo".equals(dataset) ? 7L * 86400000L : 4L * 3600000L;
        if (!bypassCache) {
            synchronized (FM_CACHE) {
                Object[] hit = FM_CACHE.get(cacheKey);
                if (hit != null && System.currentTimeMillis() - (Long) hit[0] < ttl) {
                    return (JSONArray) hit[1];
                }
            }
        }
        String url = "https://api.finmindtrade.com/api/v4/data?dataset=" + enc(dataset)
                + "&data_id=" + enc(dataId) + "&start_date=" + enc(startDate)
                + (token == null || token.trim().isEmpty() ? "" : "&token=" + enc(token.trim()));
        String body = get(url);
        JSONObject o = new JSONObject(body);
        int status = o.optInt("status", 0);
        if (status != 200) {
            throw new Exception("FinMind " + dataset + " 回應 " + status + "：" + cut(o.optString("msg"), 80));
        }
        JSONArray data = o.optJSONArray("data");
        if (data == null) data = new JSONArray();
        // 空結果不快取（可能是暫時抓不到，凍結 4 小時會一直缺資料）
        if (data.length() == 0) return data;
        synchronized (FM_CACHE) {
            FM_CACHE.put(cacheKey, new Object[]{System.currentTimeMillis(), data});
            while (FM_CACHE.size() > 40) {
                FM_CACHE.remove(FM_CACHE.keySet().iterator().next());
            }
        }
        return data;
    }

    /** 股票名稱對代號：抓一次全表，呼叫端自己決定要不要快取。 */
    public static String nameToId(String token, String topic) throws Exception {
        JSONArray all = finmind(token, "TaiwanStockInfo", "", "2000-01-01");
        String best = "";
        int bestLen = 0;
        for (int i = 0; i < all.length(); i++) {
            JSONObject row = all.optJSONObject(i);
            if (row == null) continue;
            String name = row.optString("stock_name", "");
            String id = row.optString("stock_id", "");
            if (name.isEmpty() || id.isEmpty() || name.length() < 2) continue;
            // 日常詞名稱（食品、統一…）不在全表比對裡命中，避免一般題誤抓行情
            if (name.equals("食品") || name.equals("統一") || name.equals("大盤")) continue;
            if (topic.contains(name) && name.length() > bestLen) {
                best = id;
                bestLen = name.length();
            }
        }
        return best;
    }

    /* ------------------------------------------------------------ Yahoo */

    /**
     * Yahoo 免費行情：回 {symbol, close, ma5, ma20, hi20, lo20, vol5, lastDate}。
     * 台股先試 .TW 再試 .TWO；抓不到就丟錯。
     */
    public static JSONObject yahooChart(String symbol) throws Exception {
        String[] tails = {".TW", ".TWO"};
        Exception last = null;
        for (String tail : tails) {
            try {
                String url = "https://query1.finance.yahoo.com/v8/finance/chart/"
                        + enc(symbol + tail) + "?range=3mo&interval=1d";
                JSONObject o = new JSONObject(get(url));
                JSONObject chart = o.optJSONObject("chart");
                JSONArray result = chart == null ? null : chart.optJSONArray("result");
                if (result == null || result.length() == 0) throw new Exception("沒有行情");
                JSONObject r = result.getJSONObject(0);
                JSONObject quote = r.getJSONObject("indicators").getJSONArray("quote").getJSONObject(0);
                JSONArray close = quote.optJSONArray("close");
                JSONArray vol = quote.optJSONArray("volume");
                JSONArray ts = r.optJSONArray("timestamp");
                List<Double> closes = new ArrayList<>();
                List<Double> vols = new ArrayList<>();
                for (int i = 0; i < (close == null ? 0 : close.length()); i++) {
                    if (close.isNull(i)) continue;
                    closes.add(close.getDouble(i));
                    if (vol != null && i < vol.length() && !vol.isNull(i)) vols.add(vol.getDouble(i));
                }
                if (closes.isEmpty()) throw new Exception("沒有收盤價");
                JSONObject out = new JSONObject();
                out.put("symbol", symbol + tail);
                out.put("close", closes.get(closes.size() - 1));
                out.put("ma5", avg(closes, 5));
                out.put("ma20", avg(closes, 20));
                int from = Math.max(0, closes.size() - 20);
                double hi = -Double.MAX_VALUE, lo = Double.MAX_VALUE;
                for (int i = from; i < closes.size(); i++) {
                    hi = Math.max(hi, closes.get(i));
                    lo = Math.min(lo, closes.get(i));
                }
                out.put("hi20", hi);
                out.put("lo20", lo);
                out.put("vol5", avg(vols, 5));
                if (ts != null && ts.length() > 0) {
                    Date d = new Date(ts.getLong(ts.length() - 1) * 1000L);
                    out.put("lastDate", new SimpleDateFormat("yyyy-MM-dd", Locale.TAIWAN).format(d));
                }
                return out;
            } catch (Exception e) {
                last = e;
            }
        }
        throw last == null ? new Exception("Yahoo 沒有資料") : last;
    }

    /* ------------------------------------------------------------ HTTP */

    public static String get(String url) throws Exception {
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        c.setConnectTimeout(15000);
        c.setReadTimeout(25000);
        c.setRequestProperty("User-Agent", UA);
        c.setRequestProperty("Accept-Language", "zh-TW,zh;q=0.9,en;q=0.6");
        try {
            int code = c.getResponseCode();
            InputStream in = code / 100 == 2 ? c.getInputStream() : c.getErrorStream();
            String body = readAll(in);
            if (code / 100 != 2) throw new Exception("HTTP " + code + "：" + cut(body, 120));
            return body;
        } finally {
            c.disconnect();
        }
    }

    public static String postJson(String url, String auth, String json) throws Exception {
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        c.setConnectTimeout(20000);
        c.setReadTimeout(150000);
        c.setRequestMethod("POST");
        c.setDoOutput(true);
        c.setRequestProperty("Content-Type", "application/json; charset=utf-8");
        if (auth != null && !auth.isEmpty()) c.setRequestProperty("Authorization", "Bearer " + auth);
        c.setRequestProperty("User-Agent", UA);
        try {
            OutputStream os = c.getOutputStream();
            os.write(json.getBytes(StandardCharsets.UTF_8));
            os.flush();
            os.close();
            int code = c.getResponseCode();
            InputStream in = code / 100 == 2 ? c.getInputStream() : c.getErrorStream();
            String body = readAll(in);
            if (code / 100 != 2) throw new Exception("HTTP " + code + "：" + cut(body, 160));
            return body;
        } finally {
            c.disconnect();
        }
    }

    private static String readAll(InputStream in) throws Exception {
        if (in == null) return "";
        BufferedReader r = new BufferedReader(new InputStreamReader(in, StandardCharsets.UTF_8));
        StringBuilder sb = new StringBuilder();
        String line;
        while ((line = r.readLine()) != null) sb.append(line).append('\n');
        r.close();
        return sb.toString();
    }

    /* ------------------------------------------------------------ 小工具 */

    private static String enc(String s) {
        try {
            return URLEncoder.encode(s, "UTF-8");
        } catch (Exception e) {
            return s;
        }
    }

    private static String clean(String html) {
        if (html == null) return "";
        String s = html.replaceAll("<[^>]+>", " ");
        s = s.replace("&nbsp;", " ").replace("&amp;", "&").replace("&lt;", "<")
                .replace("&gt;", ">").replace("&quot;", "\"").replace("&#39;", "'");
        return s.replaceAll("\\s+", " ").trim();
    }

    private static String tag(String block, String name) {
        Matcher m = Pattern.compile("<" + name + "[^>]*>(.*?)</" + name + ">", Pattern.DOTALL)
                .matcher(block);
        return m.find() ? clean(m.group(1)) : "";
    }

    private static String hostOf(String url) {
        try {
            String host = new URL(url).getHost();
            return host == null ? "" : host.replaceFirst("^www\\.", "");
        } catch (Exception e) {
            return "";
        }
    }

    private static String dateOf(String pubDate) {
        if (pubDate == null || pubDate.isEmpty()) return today();
        String[] formats = {"EEE, dd MMM yyyy HH:mm:ss zzz", "EEE, dd MMM yyyy HH:mm:ss Z",
                "yyyy-MM-dd'T'HH:mm:ss'Z'", "yyyy-MM-dd"};
        for (String f : formats) {
            try {
                Date d = new SimpleDateFormat(f, Locale.ENGLISH).parse(pubDate.trim());
                if (d != null) return new SimpleDateFormat("yyyy-MM-dd", Locale.TAIWAN).format(d);
            } catch (Exception ignored) {
            }
        }
        return today();
    }

    public static String today() {
        return new SimpleDateFormat("yyyy-MM-dd", Locale.TAIWAN).format(new Date());
    }

    private static String cut(String s, int n) {
        if (s == null) return "";
        return s.length() <= n ? s : s.substring(0, n) + "…";
    }

    private static double avg(List<Double> xs, int n) {
        if (xs.isEmpty()) return 0;
        int from = Math.max(0, xs.size() - n);
        double sum = 0;
        int c = 0;
        for (int i = from; i < xs.size(); i++) {
            sum += xs.get(i);
            c++;
        }
        return c == 0 ? 0 : Math.round(sum / c * 100.0) / 100.0;
    }

    /** 去重：同一個標題只留一筆。 */
    public static List<Item> dedupe(List<Item> items, int max) {
        Map<String, Item> seen = new LinkedHashMap<>();
        for (Item it : items) {
            String key = it.title.length() > 18 ? it.title.substring(0, 18) : it.title;
            if (!seen.containsKey(key)) seen.put(key, it);
            if (seen.size() >= max) break;
        }
        return new ArrayList<>(seen.values());
    }
}

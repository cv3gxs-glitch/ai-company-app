package com.cubelv.aicompany;

import android.content.Context;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Calendar;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * 圓桌 V2：研究 → 獨立 → 交叉質疑 → 重評 → 裁決。
 * 跑在自己的背景執行緒，由 RoundtableService 撐住前景狀態，App 關掉也會跑完。
 *
 * 幾個刻意的設計，都是為了免費模型：
 * - 獨立輪看不到彼此的答案，避免附和。
 * - 交叉輪只餵別人的核心觀點摘要，省上下文。
 * - 每席共同核心＋專屬交付物，缺兩項以上退回重寫一次；模型綁角色全場固定。
 * - 證據表、共同來源風險、停止判斷都用手寫規則算，不叫模型算。
 */
public class RoundtableEngine {

    private static final String TAG = "Roundtable";
    private static RoundtableEngine INSTANCE;

    public static synchronized RoundtableEngine get(Context ctx) {
        if (INSTANCE == null) INSTANCE = new RoundtableEngine(ctx.getApplicationContext());
        return INSTANCE;
    }

    // v0.50.76：共同格式縮到核心觀點＋信心程度，其餘是每席專屬交付物
    // （角色定義由前端 roundtableLensCore 傳入，單一規格來源）。
    private static final String BASE_RULE =
            "你是一場多 AI 圓桌討論的與會者。你的任務不是附和別人，是把話講清楚、講有依據。\n"
                    + "鐵律：\n"
                    + "- 只用資料卡裡的事實；卡上沒有的數字不要編，真的缺就寫「資料不足」。\n"
                    + "- 不准用「因人而異」「自行評估」帶過。\n"
                    + "- 一律繁體中文，不要簡體字。\n"
                    + "- 只輸出下面指定的項目，不要前言，也不要結尾的客套。不要寫別席負責的內容。\n"
                    + "共同項目（每席都要）：\n"
                    + "1. 核心觀點：（一句話講你的結論）\n"
                    + "2. 信心程度：（高／中／低＋一句理由）\n";

    private final Context app;
    private final RoundtableStore store;
    private final Set<String> cancelled = Collections.synchronizedSet(new HashSet<String>());
    private final Map<String, Long> cooldown = Collections.synchronizedMap(new HashMap<String, Long>());
    /** run/rewrite/translate 共用同一把原子守衛，免得重寫/翻譯跟討論同時改同一份任務檔 */
    private final java.util.concurrent.atomic.AtomicBoolean busy =
            new java.util.concurrent.atomic.AtomicBoolean(false);
    /** 每顆模型一把 semaphore：平行席位綁到同一顆時序列化，不要同時打爆免費額度 */
    private final Map<String, java.util.concurrent.Semaphore> modelSems =
            Collections.synchronizedMap(new HashMap<String, java.util.concurrent.Semaphore>());

    private static class AskResult {
        final String text;
        final String model;
        AskResult(String text, String model) {
            this.text = text;
            this.model = model;
        }
    }
    private LocalLlm localLlm;

    private RoundtableEngine(Context ctx) {
        app = ctx;
        store = new RoundtableStore(ctx);
    }

    /* ============================================================ 任務建立 */

    public boolean isBusy() {
        return busy.get();
    }

    public String create(String topic, String mode, boolean web, boolean useLocal,
                         JSONArray models, String finmind, int maxRounds) throws Exception {
        return create(topic, mode, web, useLocal, models, finmind, maxRounds, "auto", null, "");
    }

    public String create(String topic, String mode, boolean web, boolean useLocal,
                         JSONArray models, String finmind, int maxRounds,
                         String preset, JSONArray roles, String chairModelId) throws Exception {
        String id = "rt_" + System.currentTimeMillis() + "_" + Integer.toHexString((int) (Math.random() * 0xffff));
        JSONObject t = new JSONObject();
        t.put("id", id);
        t.put("topic", topic);
        t.put("mode", "quick".equals(mode) ? "quick" : "full");
        t.put("web", web);
        t.put("useLocal", useLocal);
        t.put("finmind", finmind == null ? "" : finmind);
        t.put("models", models == null ? new JSONArray() : models);
        t.put("maxRounds", Math.max(1, Math.min(2, maxRounds)));
        t.put("preset", preset != null && (preset.equals("auto") || preset.equals("decision")
                || preset.equals("investment") || preset.equals("productTech")
                || preset.equals("research")) ? preset : "auto");
        if (roles != null) t.put("roles", roles);
        t.put("chairModelId", chairModelId == null ? "" : chairModelId);
        t.put("state", "queued");
        t.put("step", "排隊中");
        t.put("progress", 0);
        t.put("createdAt", System.currentTimeMillis());
        t.put("turns", new JSONArray());
        JSONObject meta = new JSONObject();
        meta.put("calls", 0);
        meta.put("swaps", 0);
        meta.put("sources", 0);
        t.put("meta", meta);
        store.save(t);
        return id;
    }

    public void run(final String id) {
        // 同時只跑一場；重複呼叫（服務重啟、雙擊）直接忽略，不要動到正在跑的那場
        if (!busy.compareAndSet(false, true)) return;
        debateRound = 0;
        cooldown.clear();
        modelSems.clear();
        new Thread(new Runnable() {
            @Override
            public void run() {
                try {
                    execute(id);
                } catch (Throwable e) {
                    Log.e(TAG, "roundtable crashed", e);
                    // execute 任何出口都要收服務，不要留殭屍前景通知
                    RoundtableService.finish(app, "圓桌討論失敗");
                } finally {
                    cancelled.remove(id);
                    busy.set(false);
                    if (localLlm != null) {
                        try {
                            localLlm.close();
                        } catch (Throwable ignored) {
                        }
                        localLlm = null;
                    }
                }
            }
        }, "roundtable-worker").start();
    }

    public void cancel(String id) {
        cancelled.add(id);
    }

    public JSONObject status(String id) throws Exception {
        return loadChecked(id);
    }

    public JSONArray history() {
        JSONArray arr = store.list();
        for (int i = 0; i < arr.length(); i++) {
            JSONObject row = arr.optJSONObject(i);
            if (row == null) continue;
            String st = row.optString("state", "");
            if (terminal(st)) continue;
            String id = row.optString("id", "");
            boolean live = (busy.get() || RoundtableService.isRunning())
                    && id.equals(RoundtableService.currentTaskId());
            if (!live && "queued".equals(st)
                    && System.currentTimeMillis() - row.optLong("createdAt", 0) < 90000L) continue;
            if (live) continue;
            // App 在討論途中被關掉：這場不會再跑了，標成中斷，不要一直卡在「進行中」
            try {
                JSONObject t = store.load(id);
                if (!terminal(t.optString("state", ""))) {
                    t.put("state", "failed");
                    t.put("step", "中斷");
                    t.put("error", "App 在討論途中被關掉，這場沒有跑完。可以重新開始一次。");
                    t.put("finishedAt", System.currentTimeMillis());
                    store.save(t);
                }
                row.put("state", "failed");
            } catch (Exception ignored) {
            }
        }
        return arr;
    }

    private JSONObject loadChecked(String id) throws Exception {
        JSONObject t = store.load(id);
        String st = t.optString("state", "");
        if (!terminal(st)) {
            if (!liveOrGrace(t, id)) {
                t.put("state", "failed");
                t.put("step", "中斷");
                t.put("error", "App 在討論途中被關掉，這場沒有跑完。可以重新開始一次。");
                t.put("finishedAt", System.currentTimeMillis());
                store.save(t);
            }
        }
        return t;
    }

    /** queued 寬限：剛建立、服務還沒起來的前 90 秒不要誤標失敗 */
    private boolean liveOrGrace(JSONObject t, String id) {
        if ((busy.get() || RoundtableService.isRunning())
                && id.equals(RoundtableService.currentTaskId())) return true;
        return "queued".equals(t.optString("state", ""))
                && System.currentTimeMillis() - t.optLong("createdAt", 0) < 90000L;
    }

    private static boolean terminal(String st) {
        return "done".equals(st) || "failed".equals(st) || "cancelled".equals(st);
    }

    public void delete(String id) {
        if (id.equals(RoundtableService.currentTaskId()) && RoundtableService.isRunning()) return;
        store.delete(id);
    }

    /* ============================================================ 主流程 */

    private void execute(String id) throws Exception {
        JSONObject t;
        try {
            t = store.load(id);
        } catch (Throwable e) {
            RoundtableService.finish(app, "圓桌討論失敗：讀不到任務");
            throw e instanceof Exception ? (Exception) e : new Exception(e);
        }
        if ("done".equals(t.optString("state"))) {
            RoundtableService.finish(app, "圓桌討論完成");
            return;
        }
        try {
            t.put("state", "research");
            t.put("startedAt", System.currentTimeMillis());
            step(t, "研究資料：網路搜尋與行情", 4);
            Research rs = research(t);
            t.put("research", rs.toJson());
            JSONObject meta = meta(t);
            meta.put("sources", rs.sources.length());
            save(t);
            emit(t);

            t.put("state", "independent");
            step(t, "獨立分析", 22);
            List<Role> roles = roles(t);
            if (roles.isEmpty()) throw new Exception("沒有可用的發言角色");
            independent(t, roles, rs.text);

            boolean full = "full".equals(t.optString("mode", "full"));
            if (full) {
                int maxRounds = t.optInt("maxRounds", 2);
                int round = 1;
                while (true) {
                    checkCancel(id);
                    t.put("state", "debate");
                    step(t, "交叉質疑（第 " + round + " 輪）", 42 + (round - 1) * 16);
                    debate(t, roles);
                    checkCancel(id);
                    t.put("state", "reevaluate");
                    step(t, "重新評估（第 " + round + " 輪）", 52 + (round - 1) * 16);
                    boolean reevaluated = reevaluate(t, roles);
                    boolean changed = reevaluated;
                    if (!changed) {
                        t.put("stopReason", "這一輪沒有任何結論改變，也沒有新證據");
                        break;
                    }
                    if (round >= maxRounds) {
                        t.put("stopReason", "已達設定的最多 " + maxRounds + " 輪");
                        break;
                    }
                    round++;
                }
            } else {
                t.put("stopReason", "快速版：兩席獨立分析後直接裁決");
            }

            checkCancel(id);
            step(t, "整理證據", 76);
            String evidence = evidence(t);
            t.put("evidence", evidence);

            t.put("state", "verdict");
            step(t, "主席裁決", 84);
            String report = verdict(t, rs.text, evidence);
            t.put("verdict", report);

            JSONObject m = meta(t);
            m.put("elapsedSec", (System.currentTimeMillis() - t.optLong("startedAt")) / 1000);
            t.put("state", "done");
            t.put("step", "完成");
            t.put("progress", 100);
            t.put("finishedAt", System.currentTimeMillis());
            save(t);
            emit(t);
            RoundtableService.finish(app, "圓桌討論完成");
        } catch (Cancelled c) {
            t.put("state", "cancelled");
            t.put("step", "已取消");
            t.put("finishedAt", System.currentTimeMillis());
            save(t);
            emit(t);
            RoundtableService.finish(app, "圓桌討論已取消");
        } catch (Throwable e) {
            Log.e(TAG, "roundtable failed", e);
            t.put("state", "failed");
            t.put("step", "失敗");
            String msg = e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage();
            t.put("error", msg);
            try {
                meta(t).put("lastErrorClass",
                        e instanceof Exception ? classifyError((Exception) e) : "other");
            } catch (Exception ignored) {
            }
            t.put("finishedAt", System.currentTimeMillis());
            try {
                save(t);
                emit(t);
            } catch (Exception ignored) {
            }
            RoundtableService.finish(app, "圓桌討論失敗：" + msg);
        }
    }

    /* ============================================================ 研究階段 */

    private static class Research {
        JSONArray facts = new JSONArray();
        JSONArray sources = new JSONArray();
        String text = "";
        /** 畫面顯示的乾淨卡片：只有五段內容，不含編號、來源名稱與日期 */
        String card = "";
        String symbol = "";
        String topicType = "general";
        String specialist = "";

        JSONObject toJson() throws Exception {
            JSONObject o = new JSONObject();
            o.put("facts", facts);
            o.put("sources", sources);
            o.put("text", text);
            o.put("card", card);
            o.put("symbol", symbol);
            o.put("topicType", topicType);
            o.put("specialist", specialist);
            return o;
        }
    }

    private Research research(JSONObject t) throws Exception {
        String topic = t.optString("topic", "");
        boolean web = t.optBoolean("web", true);
        String fm = t.optString("finmind", "");
        Research r = new Research();
        r.topicType = topicType(topic);
        r.specialist = specialistFor(r.topicType);

        checkCancel(t.optString("id"));
        String symbol = findSymbol(topic);
        if (symbol.isEmpty()) symbol = commonSymbolFor(topic);
        // 全表名稱比對只在投資題/有股票語境時跑：一般題不要誤抓行情、也省一次全表下載
        if (symbol.isEmpty() && ("investment".equals(r.topicType) || hasStockContext(topic))) {
            try {
                symbol = RoundtableData.nameToId(fm, topic);
            } catch (Exception ignored) {
            }
        }
        r.symbol = symbol;

        // 1) 網路：先 DuckDuckGo，不足再用 Google 新聞
        checkCancel(t.optString("id"));
        if (web) {
            step(t, "網路搜尋：" + cut(topic, 20), 7);
            List<RoundtableData.Item> items = new ArrayList<>();
            try {
                items.addAll(RoundtableData.duckDuckGo(topic, 4));
            } catch (Exception ignored) {
            }
            if (items.size() < 5) {
                try {
                    items.addAll(RoundtableData.googleNews(topic, 5));
                } catch (Exception ignored) {
                }
            }
            List<RoundtableData.Item> picked = RoundtableData.dedupe(items, 5);
            int n = 1;
            for (RoundtableData.Item it : picked) {
                JSONObject f = new JSONObject();
                f.put("no", "網" + n);
                f.put("text", it.title);
                f.put("src", it.source);
                f.put("date", it.date);
                if (it.url != null && !it.url.isEmpty()) f.put("url", it.url);
                r.facts.put(f);
                r.sources.put(f);
                n++;
            }
        }

        // 2) 台股：FinMind 優先，失敗或沒金鑰就 Yahoo
        checkCancel(t.optString("id"));
        if (!symbol.isEmpty()) {
            step(t, "抓行情與籌碼：" + symbol, 12);
            boolean ok = false;
            try {
                finmindPack(t, r, fm, symbol);
                ok = true;
            } catch (Exception e) {
                addFact(r, "資料", "FinMind 這次抓不到（" + cut(e.getMessage(), 60) + "），改用 Yahoo 免費行情。",
                        "FinMind", RoundtableData.today());
            }
            if (!ok) {
                try {
                    yahooPack(r, symbol);
                } catch (Exception e) {
                    addFact(r, "資料", "行情抓不到（" + cut(e.getMessage(), 60) + "），這一場只能靠新聞摘要。",
                            "Yahoo", RoundtableData.today());
                }
            }
        }

        // 3) 資訊卡
        checkCancel(t.optString("id"));
        step(t, "整理共同資訊卡", 18);
        StringBuilder factText = new StringBuilder();
        for (int i = 0; i < r.facts.length(); i++) {
            JSONObject f = r.facts.optJSONObject(i);
            if (f == null) continue;
            factText.append("[").append(f.optString("no")).append("] ")
                    .append(f.optString("text"))
                    .append("（").append(f.optString("src")).append("，")
                    .append(f.optString("date")).append("）\n");
        }
        String sys = "你是圓桌的研究員。只根據下面給的資料整理一張共同資訊卡，不要新增資料、不要評論。\n"
                + "輸出五段，標題照抄：\n問題定義：\n範圍：\n時間基準：\n關鍵事實：（逐條寫成完整句子）\n資料缺口：\n"
                + "關鍵事實不要標編號、不要寫來源名稱與日期，直接寫事實本身。\n"
                + "繁體中文，300 字內。";
        String user = "題目：" + topic + "\n\n資料：\n" + factText;
        String card = null;
        try {
            card = ask(t, sys, user, "research").text;
        } catch (Exception ignored) {
        }
        StringBuilder plainFacts = new StringBuilder();
        for (int i = 0; i < r.facts.length(); i++) {
            JSONObject f = r.facts.optJSONObject(i);
            if (f == null) continue;
            plainFacts.append("- ").append(f.optString("text")).append("\n");
        }
        if (card == null || card.trim().length() < 40) {
            card = "問題定義：" + topic + "\n範圍：只依下面列出的資料回答，資料以外不下判斷。\n時間基準："
                    + RoundtableData.today() + "\n關鍵事實：\n" + plainFacts + "資料缺口："
                    + (r.facts.length() == 0 ? "這次沒有抓到任何外部資料，結論只能當初步看法。" : "沒有抓到完整的一手資料，數字請以原始來源為準。");
        }
        r.card = stripSources(card);
        if (!symbol.isEmpty()) {
            String nm = commonNameFor(symbol);
            String title = "【" + (nm.isEmpty() ? symbol : nm + "（" + symbol + "）") + " 資料卡】\n";
            if (!r.card.startsWith("【")) r.card = title + r.card;
        }
        // 完整版（含來源與編號）只餵給各角色與主席核對，畫面不顯示
        r.text = r.card + "\n\n資料清單：\n" + factText;
        return r;
    }

    private static String startDaysAgo(int days) {
        Calendar cal = Calendar.getInstance();
        cal.add(Calendar.DAY_OF_YEAR, -days);
        return new SimpleDateFormat("yyyy-MM-dd", Locale.TAIWAN).format(cal.getTime());
    }

    private static String pct(double v) {
        return (v >= 0 ? "+" : "") + fmt2(v) + "%";
    }

    /** FinMind 數據包（v0.50.78）：7 個資料集、程式計算、部分失敗明示缺口不吞掉。 */
    /** 7 個 FinMind 資料集平行抓（4 線），取消時不等全部跑完 */
    private Map<String, JSONArray> finmindFetchAll(String token, String symbol, String taskId)
            throws Exception {
        final String[][] plan = {
                {"TaiwanStockPrice", "400"}, {"TaiwanStockInstitutionalInvestorsBuySell", "45"},
                {"TaiwanStockPER", "30"}, {"TaiwanStockMarginPurchaseShortSale", "45"},
                {"TaiwanStockMonthRevenue", "800"}, {"TaiwanStockFinancialStatements", "800"},
                {"TaiwanStockShareholding", "45"},
        };
        ExecutorService pool = Executors.newFixedThreadPool(4);
        try {
            Map<String, Future<JSONArray>> futs = new LinkedHashMap<>();
            for (String[] row : plan) {
                final String ds = row[0];
                final int days = Integer.parseInt(row[1]);
                futs.put(ds, pool.submit(new Callable<JSONArray>() {
                    @Override
                    public JSONArray call() throws Exception {
                        return RoundtableData.finmind(token, ds, symbol, startDaysAgo(days));
                    }
                }));
            }
            Map<String, JSONArray> out = new HashMap<>();
            for (Map.Entry<String, Future<JSONArray>> e : futs.entrySet()) {
                checkCancel(taskId);
                try {
                    out.put(e.getKey(), e.getValue().get());
                } catch (Exception ex) {
                    if (ex.getCause() instanceof Cancelled) throw (Cancelled) ex.getCause();
                    out.put(e.getKey(), null);
                }
            }
            checkCancel(taskId);
            return out;
        } finally {
            pool.shutdownNow();
        }
    }

    private static JSONArray ds(Map<String, JSONArray> all, String name) throws Exception {
        JSONArray a = all.get(name);
        if (a == null) throw new Exception("fetch failed");
        return a;
    }

    private void finmindPack(JSONObject t, Research r, String token, String symbol) throws Exception {
        List<String> failed = new ArrayList<>();
        Map<String, JSONArray> all = finmindFetchAll(token, symbol, t.optString("id"));

        JSONArray price = ds(all, "TaiwanStockPrice");
        if (price.length() == 0) throw new Exception("FinMind 沒有股價資料");
        List<Double> closes = new ArrayList<>();
        List<Double> vols = new ArrayList<>();
        String lastDate = "";
        for (int i = 0; i < price.length(); i++) {
            JSONObject row = price.optJSONObject(i);
            if (row == null || row.optDouble("close", 0) <= 0) continue;
            closes.add(row.optDouble("close", 0));
            vols.add(row.optDouble("Trading_Volume", 0));
            lastDate = row.optString("date", lastDate);
        }
        if (closes.isEmpty()) throw new Exception("FinMind 沒有股價資料");
        double last = last(closes);
        java.util.function.IntFunction<String> chg = n -> closes.size() > n
                ? pct((last / closes.get(closes.size() - 1 - n) - 1) * 100) : "資料不足";
        int fromYr = Math.max(0, closes.size() - 250);
        double hi = -Double.MAX_VALUE, lo = Double.MAX_VALUE;
        for (int i = fromYr; i < closes.size(); i++) {
            hi = Math.max(hi, closes.get(i));
            lo = Math.min(lo, closes.get(i));
        }
        int pos = hi > lo ? (int) Math.round((last - lo) / (hi - lo) * 100) : 0;
        java.util.function.IntFunction<String> ma = n -> closes.size() >= n
                ? "MA" + n + " " + fmt2(avg(closes, n))
                : "MA" + closes.size() + "（資料不足 " + n + " 日） " + fmt2(avg(closes, n));
        String rangeLabel = closes.size() - fromYr >= 250 ? "近一年區間"
                : "近 " + (closes.size() - fromYr) + " 個交易日區間（資料不足一年）";
        addFact(r, "FM1", symbol + " 收盤 " + fmt2(last) + "（" + lastDate + "），單日 " + chg.apply(1)
                        + "、5 日 " + chg.apply(5) + "、20 日 " + chg.apply(20) + "、60 日 " + chg.apply(60)
                        + "；" + ma.apply(5) + "、" + ma.apply(20)
                        + "、" + ma.apply(60) + "；" + rangeLabel + " " + fmt2(lo) + "～" + fmt2(hi)
                        + "，位於區間 " + pos + "% 處；" + Math.min(5, vols.size()) + " 日均量 " + fmt0(avg(vols, 5) / 1000)
                        + " 張、" + Math.min(20, vols.size()) + " 日均量 " + fmt0(avg(vols, 20) / 1000) + " 張。",
                "FinMind", lastDate);

        try {
            JSONArray inst = ds(all, "TaiwanStockInstitutionalInvestorsBuySell");
            if (inst.length() == 0) throw new Exception("empty");
            // 以日期分組算近 N 個交易日（舊版以列數算，一天三列會把天數算錯）
            java.util.TreeSet<String> dates = new java.util.TreeSet<>();
            for (int i = 0; i < inst.length(); i++) {
                JSONObject row = inst.optJSONObject(i);
                if (row != null) dates.add(row.optString("date", ""));
            }
            List<String> dateList = new ArrayList<>(dates);
            java.util.function.BiFunction<String, Integer, Double> sumNet = (kind, days) -> {
                java.util.Set<String> keep = new java.util.HashSet<>(
                        dateList.subList(Math.max(0, dateList.size() - days), dateList.size()));
                double sum = 0;
                for (int i = 0; i < inst.length(); i++) {
                    JSONObject row = inst.optJSONObject(i);
                    if (row == null || !keep.contains(row.optString("date", ""))) continue;
                    String name = row.optString("name", "");
                    boolean hit = kind.equals("foreign")
                            ? name.contains("Foreign_Investor") || name.contains("Foreign_Dealer_Self")
                            : kind.equals("trust") ? name.contains("Investment_Trust")
                            : name.contains("Dealer_self") || name.contains("Dealer_Hedging");
                    if (hit) sum += row.optDouble("buy", 0) - row.optDouble("sell", 0);
                }
                return sum / 1000;
            };
            int d5 = Math.min(5, dateList.size());
            int d20 = Math.min(20, dateList.size());
            addFact(r, "FM2", "三大法人買賣超（至 " + dateList.get(dateList.size() - 1) + "，張）"
                            + (dateList.size() < 20 ? "（資料只有 " + dateList.size() + " 個交易日）" : "")
                            + "：外資 " + d5 + " 日 "
                            + fmt0(sumNet.apply("foreign", 5)) + "、" + d20 + " 日 " + fmt0(sumNet.apply("foreign", 20))
                            + "；投信 " + d5 + " 日 " + fmt0(sumNet.apply("trust", 5)) + "、" + d20 + " 日 "
                            + fmt0(sumNet.apply("trust", 20)) + "；自營商 " + d5 + " 日 " + fmt0(sumNet.apply("dealer", 5))
                            + "、" + d20 + " 日 " + fmt0(sumNet.apply("dealer", 20)) + "。",
                    "FinMind", dateList.get(dateList.size() - 1));
        } catch (Exception e) {
            failed.add("三大法人");
        }

        try {
            JSONArray per = ds(all, "TaiwanStockPER");
            if (per.length() == 0) throw new Exception("empty");
            JSONObject row = per.optJSONObject(per.length() - 1);
            double perV = row.optDouble("PER", 0);
            double pbrV = row.optDouble("PBR", 0);
            double yldV = row.optDouble("dividend_yield", 0);
            addFact(r, "FM3", "估值（" + row.optString("date") + "）：本益比 "
                            + (perV > 0 ? fmt2(perV) : "n/a（EPS 非正）")
                            + "、股價淨值比 " + (pbrV > 0 ? fmt2(pbrV) : "n/a") + "、殖利率 "
                            + (yldV >= 0 ? fmt2(yldV) + "%" : "n/a") + "。",
                    "FinMind", row.optString("date"));
        } catch (Exception e) {
            failed.add("估值");
        }

        try {
            JSONArray margin = ds(all, "TaiwanStockMarginPurchaseShortSale");
            if (margin.length() == 0) throw new Exception("empty");
            JSONObject lastRow = margin.optJSONObject(margin.length() - 1);
            JSONObject prev = margin.optJSONObject(Math.max(0, margin.length() - 21));
            double bal = lastRow.optDouble("MarginPurchaseTodayBalance", 0) / 1000;
            double prevBal = prev.optDouble("MarginPurchaseTodayBalance", 0) / 1000;
            double sh = lastRow.optDouble("ShortSaleTodayBalance", 0) / 1000;
            double prevSh = prev.optDouble("ShortSaleTodayBalance", 0) / 1000;
            int back = Math.min(20, margin.length() - 1);
            addFact(r, "FM4", "融資融券（" + lastRow.optString("date") + "）：融資餘額 " + fmt0(bal)
                            + " 張（" + back + " 交易日前 " + fmt0(prevBal) + " 張，" + (bal >= prevBal ? "增" : "減")
                            + " " + fmt0(Math.abs(bal - prevBal)) + " 張）；融券餘額 " + fmt0(sh)
                            + " 張（" + back + " 交易日前 " + fmt0(prevSh) + " 張）。",
                    "FinMind", lastRow.optString("date"));
        } catch (Exception e) {
            failed.add("融資融券");
        }

        try {
            JSONArray rev = ds(all, "TaiwanStockMonthRevenue");
            if (rev.length() == 0) throw new Exception("empty");
            List<JSONObject> rows = new ArrayList<>();
            for (int i = 0; i < rev.length(); i++) {
                JSONObject row = rev.optJSONObject(i);
                if (row != null) rows.add(row);
            }
            rows.sort((a, b) -> Integer.compare(
                    a.optInt("revenue_year") * 100 + a.optInt("revenue_month"),
                    b.optInt("revenue_year") * 100 + b.optInt("revenue_month")));
            JSONObject lastRow = rows.get(rows.size() - 1);
            double rv = lastRow.optDouble("revenue", 0);
            String mom = "資料不足", yoy = "資料不足";
            if (rows.size() > 1 && rows.get(rows.size() - 2).optDouble("revenue", 0) > 0) {
                mom = pct((rv / rows.get(rows.size() - 2).optDouble("revenue", 0) - 1) * 100);
            }
            for (JSONObject row : rows) {
                if (row.optInt("revenue_year") == lastRow.optInt("revenue_year") - 1
                        && row.optInt("revenue_month") == lastRow.optInt("revenue_month")
                        && row.optDouble("revenue", 0) > 0) {
                    yoy = pct((rv / row.optDouble("revenue", 0) - 1) * 100);
                }
            }
            double cum = 0;
            for (int i = Math.max(0, rows.size() - 12); i < rows.size(); i++) {
                cum += rows.get(i).optDouble("revenue", 0);
            }
            addFact(r, "FM5", "月營收（" + lastRow.optInt("revenue_year") + "/" + lastRow.optInt("revenue_month")
                            + "）：" + fmt2(rv / 1e8) + " 億元，MoM " + mom + "、YoY " + yoy
                            + "；近 " + Math.min(12, rows.size()) + " 個月累計 " + fmt2(cum / 1e8) + " 億元。",
                    "FinMind", lastRow.optString("date"));
        } catch (Exception e) {
            failed.add("月營收");
        }

        try {
            JSONArray fin = ds(all, "TaiwanStockFinancialStatements");
            if (fin.length() == 0) throw new Exception("empty");
            List<JSONObject> eps = new ArrayList<>();
            Map<String, JSONObject> revByDate = new HashMap<>();
            Map<String, JSONObject> gpByDate = new HashMap<>();
            Map<String, JSONObject> oiByDate = new HashMap<>();
            for (int i = 0; i < fin.length(); i++) {
                JSONObject row = fin.optJSONObject(i);
                if (row == null) continue;
                String type = row.optString("type", "");
                String d = row.optString("date", "");
                if (type.equals("EPS")) eps.add(row);
                else if (type.equals("Revenue")) revByDate.put(d, row);
                else if (type.equals("GrossProfit")) gpByDate.put(d, row);
                else if (type.equals("OperatingIncome")) oiByDate.put(d, row);
            }
            // 毛利率/營益率必須同季對齊：取 Revenue/GrossProfit 共同的最新日期
            JSONObject revQ = null, gp = null, oi = null;
            List<String> finDates = new ArrayList<>(revByDate.keySet());
            Collections.sort(finDates);
            for (int i = finDates.size() - 1; i >= 0; i--) {
                String d = finDates.get(i);
                if (gpByDate.containsKey(d)) {
                    revQ = revByDate.get(d);
                    gp = gpByDate.get(d);
                    oi = oiByDate.get(d);
                    break;
                }
            }
            if (eps.isEmpty()) throw new Exception("empty");
            eps.sort((a, b) -> a.optString("date").compareTo(b.optString("date")));
            double ttm = 0;
            StringBuilder each = new StringBuilder();
            for (int i = Math.max(0, eps.size() - 4); i < eps.size(); i++) {
                ttm += eps.get(i).optDouble("value", 0);
                if (each.length() > 0) each.append(" / ");
                each.append(fmt2(eps.get(i).optDouble("value", 0)));
            }
            JSONObject lastEps = eps.get(eps.size() - 1);
            StringBuilder text = new StringBuilder("EPS（單季，至 " + lastEps.optString("date") + "）：最近一季 "
                    + fmt2(lastEps.optDouble("value", 0)) + " 元，近 " + Math.min(4, eps.size()) + " 季合計約 " + fmt2(ttm)
                    + " 元（各季 " + each + "）。");
            if (revQ != null && gp != null && revQ.optDouble("value", 0) > 0) {
                text.append("最新一季毛利率 ")
                        .append(fmt2(gp.optDouble("value", 0) / revQ.optDouble("value", 0) * 100)).append("%");
                if (oi != null) {
                    text.append("、營業利益率 ")
                            .append(fmt2(oi.optDouble("value", 0) / revQ.optDouble("value", 0) * 100)).append("%");
                }
                text.append("。");
            }
            addFact(r, "FM6", text.toString(), "FinMind", lastEps.optString("date"));
        } catch (Exception e) {
            failed.add("財報(EPS)");
        }

        try {
            JSONArray sh = ds(all, "TaiwanStockShareholding");
            if (sh.length() == 0) throw new Exception("empty");
            JSONObject lastRow = sh.optJSONObject(sh.length() - 1);
            JSONObject prev = sh.optJSONObject(Math.max(0, sh.length() - 21));
            double ratio = lastRow.optDouble("ForeignInvestmentSharesRatio", 0);
            if (ratio <= 0) throw new Exception("empty");
            addFact(r, "FM7", "外資持股（" + lastRow.optString("date") + "）：" + fmt2(ratio)
                            + "%（約 " + Math.min(20, sh.length() - 1) + " 交易日前 " + fmt2(prev.optDouble("ForeignInvestmentSharesRatio", 0)) + "%）。",
                    "FinMind", lastRow.optString("date"));
        } catch (Exception e) {
            failed.add("外資持股");
        }

        if (!failed.isEmpty()) {
            addFact(r, "FM0", "FinMind 本次抓不到的資料：" + String.join("、", failed)
                            + "。分析時請註明缺口，卡上沒有的數字不准推測或編造。",
                    "FinMind", RoundtableData.today());
        }
    }

    private void yahooPack(Research r, String symbol) throws Exception {
        JSONObject y = RoundtableData.yahooChart(symbol);
        addFact(r, "YH1", symbol + " 收盤 " + fmt2(y.optDouble("close")) + "（"
                        + y.optString("lastDate") + "）；5 日均 " + fmt2(y.optDouble("ma5"))
                        + "、20 日均 " + fmt2(y.optDouble("ma20")) + "；20 日區間 "
                        + fmt2(y.optDouble("lo20")) + "～" + fmt2(y.optDouble("hi20"))
                        + "；5 日均量 " + fmt0(y.optDouble("vol5") / 1000) + " 張。",
                "Yahoo 行情", y.optString("lastDate"));
    }

    private void addFact(Research r, String no, String text, String src, String date) throws Exception {
        JSONObject f = new JSONObject();
        f.put("no", no);
        f.put("text", text);
        f.put("src", src);
        f.put("date", date);
        r.facts.put(f);
        r.sources.put(f);
    }

    /* ============================================================ 角色 */

    private static class Role {
        final String id;
        final String name;
        final String lens;
        final List<String> items = new ArrayList<>();
        final String deliverable;
        final String challenge;
        final boolean devil;
        final String modelId;

        Role(String id, String name, String lens, String[] items,
             String deliverable, String challenge, boolean devil, String modelId) {
            this.id = id;
            this.name = name;
            this.lens = lens;
            if (items != null) for (String it : items) this.items.add(it);
            this.deliverable = deliverable == null ? "" : deliverable;
            this.challenge = challenge == null ? "" : challenge;
            this.devil = devil;
            this.modelId = modelId == null ? "" : modelId;
        }

        String systemPrompt() {
            StringBuilder sb = new StringBuilder(BASE_RULE);
            sb.append("你負責的角度（").append(name).append("）：").append(lens).append("\n");
            sb.append("你的專屬交付物（接在共同項目之後，標題照抄）：\n");
            int n = 3;
            for (String it : items) sb.append(n++).append(". ").append(it).append("：\n");
            if (!deliverable.isEmpty()) sb.append(deliverable).append("\n");
            sb.append("整則 250 到 380 字。");
            return sb.toString();
        }

        List<String> requiredItems() {
            List<String> req = new ArrayList<>();
            req.add("核心觀點");
            req.add("信心程度");
            req.addAll(items);
            return req;
        }
    }

    private static Role lensRole(String id) {
        if ("evidence".equals(id)) return new Role(id, "依據",
                "只講事實、數據、來源與前提條件。每一個判斷都要指出它來自哪一條資料；沒有根據的地方直接說沒有根據。",
                new String[]{"主張與來源對照", "資料缺口"},
                "「主張與來源對照」逐條寫主張→來源編號（如 [網1]），沒有來源的主張標「無來源」；「資料缺口」列還缺什麼才能定案。不要寫風險清單或行動步驟。",
                "專查引用：別人引用的編號真的存在嗎、數字跟資料卡對得上嗎、主張有沒有超出證據能支撐的範圍。", false, "");
        if ("risk".equals(id)) return new Role(id, "風險",
                "指出最可能出錯的地方、代價與不可逆的後果，並說清楚什麼情況下會變糟。優先找被忽略的下行風險。",
                new String[]{"失敗情境", "觸發條件與代價"},
                "「失敗情境」寫最可能怎麼失敗；「觸發條件與代價」寫什麼情況會觸發、代價多大、能不能挽回。不要重述事實整理或給行動清單。",
                "專查下行：別人的結論在什麼情況下會翻車、代價被低估了多少、哪一步不可逆。", false, "");
        if ("action".equals(id)) return new Role(id, "落地",
                "給出可以真的執行的下一步，要具體到明天就能做；同時說清楚什麼情況下不該做。",
                new String[]{"下一步", "停損與不做條件"},
                "「下一步」寫明天就能做的具體動作（誰、做什麼、做到什麼程度）；「停損與不做條件」寫什麼訊號出現就停、什麼情況下根本不該做。不要重述事實或風險分析。",
                "專查可執行性：別人的建議真的做得到嗎、成本與時間估計合理嗎、第一步是什麼。", false, "");
        if ("devil".equals(id)) return new Role(id, "反方",
                "你的任務是推翻前提：假設主流結論是錯的，提出最有力的替代解釋，指出大家的共識可能錯在哪。不要為了反對而反對，要給得出理由。",
                new String[]{"前提質疑", "替代解釋"},
                "「前提質疑」指出題目或共識裡最可疑的假設；「替代解釋」給出另一個同樣能解釋現有資料的說法，以及怎麼分辨哪個對。",
                "專打前提：別人的論點建立在什麼未驗證的假設上，拿掉那個假設結論還成立嗎。", true, "");
        return null;
    }

    private List<Role> roles(JSONObject t) {
        String topic = t.optString("topic", "");
        String type = topicType(topic);
        boolean full = "full".equals(t.optString("mode", "full"));
        List<Role> list = new ArrayList<>();
        JSONArray given = t.optJSONArray("roles");
        if (given != null && given.length() > 0) {
            // 前端 roundtableLensCore 的規格（單一來源），含綁定模型；先驗證再用
            Set<String> seenIds = new HashSet<>();
            for (int i = 0; i < given.length() && list.size() < 6; i++) {
                JSONObject r = given.optJSONObject(i);
                if (r == null) continue;
                String rid = r.optString("id", "").trim();
                String rname = r.optString("name", "").trim();
                if (rid.isEmpty() || rname.isEmpty() || !seenIds.add(rid)) continue;
                JSONArray items = r.optJSONArray("items");
                List<String> cleanItems = new ArrayList<>();
                if (items != null) {
                    for (int j = 0; j < items.length() && cleanItems.size() < 4; j++) {
                        String it = items.optString(j, "").trim();
                        if (!it.isEmpty()) cleanItems.add(it);
                    }
                }
                list.add(new Role(rid, rname,
                        cut(r.optString("lens", ""), 600),
                        cleanItems.toArray(new String[0]),
                        cut(r.optString("deliverable", ""), 600),
                        cut(r.optString("challenge", ""), 600),
                        r.optBoolean("devil", false),
                        r.optString("modelId", "")));
            }
            if (list.size() < 2) list.clear(); // 不合格就走下面預設組
        }
        if (list.isEmpty()) {
            // 後備（舊任務／沒傳規格）：完整版永遠四席，一般題第四席是反方
            if (!full) {
                list.add(lensRole("evidence"));
                list.add(lensRole("risk"));
            } else {
                list.add(lensRole("evidence"));
                list.add(lensRole("risk"));
                list.add(lensRole("action"));
                Role sp = specialistRole(type);
                list.add(sp != null ? sp : lensRole("devil"));
            }
        }
        try {
            meta(t).put("topicType", type);
            meta(t).put("specialist", specialistFor(type));
            JSONArray names = new JSONArray();
            for (Role r : list) names.put(r.name);
            meta(t).put("roleNames", names);
        } catch (Exception ignored) {
        }
        return list;
    }

    private static String specialistFor(String type) {
        if ("investment".equals(type)) return "籌碼與估值";
        if ("legal".equals(type)) return "法條適用";
        if ("marketing".equals(type)) return "受眾與訊息";
        if ("product".equals(type)) return "使用者需求";
        if ("tech".equals(type)) return "可行性與成本";
        if ("health".equals(type)) return "健康證據";
        if ("career".equals(type)) return "職涯市場";
        if ("finance".equals(type)) return "財務規劃";
        return "";
    }

    private static Role specialistRole(String type) {
        if ("investment".equals(type)) return new Role("specialist-investment", "籌碼與估值",
                "從籌碼與估值看：法人動向、融資增減、均線位置、本益比與殖利率。說明現在的價格是貴還是便宜，以及憑什麼這樣判斷；資料不足就直接說缺什麼。",
                new String[]{"籌碼面", "估值判斷"},
                "「籌碼面」寫法人／融資／均線訊號；「估值判斷」寫貴或便宜與依據，缺資料就明說缺什麼。",
                "專查籌碼與估值：別人的進出場理由跟籌碼訊號一致嗎，估值假設合理嗎。", false, "");
        if ("legal".equals(type)) return new Role("specialist-legal", "法條適用",
                "從法條適用看：可能涉及哪一條法律、構成要件是什麼、舉證責任在誰身上、時效多久。每一條都要寫出條號與依據；沒把握就標「需要法扶或律師確認」。",
                new String[]{"可能法條", "舉證與時效"},
                "「可能法條」寫條號與構成要件；「舉證與時效」寫誰舉證、期限多久。",
                "專查法條：別人的法律判斷條號對嗎，構成要件真的成立嗎。", false, "");
        if ("marketing".equals(type)) return new Role("specialist-marketing", "受眾與訊息",
                "從受眾與訊息看：這是要給誰看的、他們的痛點是什麼、訊息該用什麼切入點、走哪個渠道。要具體到一句可以直接用的文案或做法。",
                new String[]{"受眾與痛點", "訊息與渠道"},
                "「受眾與痛點」寫給誰、痛什麼；「訊息與渠道」給一句可直接用的文案或做法與渠道。",
                "專查受眾：別人的訊息真的打中受眾嗎，渠道選對了嗎。", false, "");
        if ("product".equals(type)) return new Role("specialist-product", "使用者需求",
                "從使用者需求看：誰會用、什麼情境下用、現在的替代方案是什麼、哪裡最痛。優先講使用者體驗與取捨，不要講功能清單。",
                new String[]{"使用者與情境", "痛點與取捨"},
                "「使用者與情境」寫誰在什麼時候用；「痛點與取捨」寫最痛的一點與該犧牲什麼。",
                "專查使用者：別人的方案真的解決痛點嗎，還是做給自己看的。", false, "");
        if ("tech".equals(type)) return new Role("specialist-tech", "可行性與成本",
                "從可行性與成本看：技術上做不做得成、代價多少、維護成本、失敗的話怎麼退。能給出替代方案就給。",
                new String[]{"可行性", "成本與退路"},
                "「可行性」寫做不做得成與關鍵難點；「成本與退路」寫代價、維護負擔與失敗時怎麼退。",
                "專查可行性：別人的做法成本被低估了嗎，有沒有更便宜的替代路徑。", false, "");
        if ("health".equals(type)) return new Role("specialist-health", "健康證據",
                "從健康證據看：主張有沒有研究支持、效果大小、副作用與禁忌、什麼情況該就醫而不是自己處理。不做診斷，不開藥。",
                new String[]{"證據強度", "風險與就醫時機"},
                "「證據強度」寫研究支持程度與效果大小；「風險與就醫時機」寫副作用、禁忌與該看醫生的訊號。",
                "專查健康主張：別人的說法有研究支持嗎，有沒有忽略禁忌。", false, "");
        if ("career".equals(type)) return new Role("specialist-career", "職涯市場",
                "從職涯市場看：市場需求、技能可轉移性、機會成本、時間窗。講清楚這一步對三到五年後的選項是加分還是扣分。",
                new String[]{"市場與機會成本", "長期選項影響"},
                "「市場與機會成本」寫需求與放棄了什麼；「長期選項影響」寫對未來選項的影響。",
                "專查職涯假設：別人的判斷有市場證據嗎，機會成本算進去了嗎。", false, "");
        if ("finance".equals(type)) return new Role("specialist-finance", "財務規劃",
                "從財務規劃看：現金流、緊急預備金、負債成本、保險缺口、稅務。先講安全邊際，再講報酬。",
                new String[]{"現金流與安全邊際", "負債與保障缺口"},
                "「現金流與安全邊際」寫收支與預備金是否足夠；「負債與保障缺口」寫負債成本與保險缺口。",
                "專查財務假設：別人的計畫安全邊際夠嗎，壞情況撐得住嗎。", false, "");
        return null;
    }

    /** 多標籤計分：命中關鍵字越多分數越高，不再先到先贏（與前端 classifyTopic 同規則）。 */
    private static String topicType(String q) {
        String[][] table = {
                {"investment", "股票", "股價", "買進", "賣出", "台積", "大盤", "ETF", "持股", "財報", "營收", "法人", "技術面", "進場", "停損", "殖利率", "本益比", "台股", "美股", "投資"},
                {"legal", "法律", "法條", "提告", "合約", "勞基", "判決", "賠償", "侵權", "繼承", "罰款", "訴訟"},
                {"health", "健康", "症狀", "藥", "醫生", "醫院", "減肥", "飲食", "運動", "睡眠", "疫苗", "血壓", "血糖", "疼痛"},
                {"career", "職涯", "轉職", "工作", "面試", "履歷", "升遷", "離職", "薪水", "求職", "職缺"},
                {"finance", "財務規劃", "預算", "存錢", "貸款", "房貸", "保險", "退休", "緊急預備金", "負債", "記帳"},
                {"marketing", "行銷", "受眾", "文案", "廣告", "品牌", "貼文", "轉換率", "曝光", "社群經營"},
                {"product", "產品", "功能", "使用者", "需求", "介面", "App", "網站", "服務流程", "體驗"},
                {"tech", "技術", "架構", "程式", "效能", "系統", "API", "伺服器", "資料庫", "部署"},
        };
        String best = "general";
        int bestScore = 0;
        for (String[] row : table) {
            int score = 0;
            for (int i = 1; i < row.length; i++) if (q.contains(row[i])) score++;
            if (score > bestScore) {
                bestScore = score;
                best = row[0];
            }
        }
        return best;
    }

    private static boolean has(String q, String... words) {
        for (String w : words) if (q.contains(w)) return true;
        return false;
    }

    /* ============================================================ 各階段 */

    /** 一輪並行跑所有席位（盲評不變：同輪互看不到），結果照席位順序入檔。 */
    private List<AskResult> runParallel(final JSONObject t, final List<Role> roles,
                                     final List<String> systems, final List<String> users,
                                     final String stage) throws Exception {
        int threads = Math.max(1, Math.min(4, roles.size()));
        ExecutorService pool = Executors.newFixedThreadPool(threads);
        try {
            List<Future<AskResult>> futures = new ArrayList<>();
            for (int i = 0; i < roles.size(); i++) {
                final int idx = i;
                futures.add(pool.submit(new Callable<AskResult>() {
                    @Override
                    public AskResult call() throws Exception {
                        return askLens(t, roles.get(idx), systems.get(idx), users.get(idx), stage);
                    }
                }));
            }
            List<AskResult> out = new ArrayList<>();
            int failed = 0;
            Exception lastFail = null;
            for (int i = 0; i < futures.size(); i++) {
                try {
                    out.add(futures.get(i).get());
                } catch (Exception e) {
                    Throwable cause = e.getCause() == null ? e : e.getCause();
                    if (cause instanceof Cancelled) throw (Cancelled) cause;
                    // 單席失敗降級：這一席明示缺席，其餘照常，不要整場陪葬
                    failed++;
                    lastFail = cause instanceof Exception ? (Exception) cause : new Exception(cause);
                    out.add(new AskResult("1. 核心觀點：（這一席的模型這次失敗，缺席）\n"
                            + "2. 信心程度：低（沒有產出，裁決時請忽略這一席）", ""));
                }
            }
            if (failed >= roles.size()) {
                throw lastFail == null ? new Exception("所有席位都失敗了") : lastFail;
            }
            return out;
        } finally {
            pool.shutdownNow();
        }
    }

    private void independent(JSONObject t, List<Role> roles, String card) throws Exception {
        String topic = t.optString("topic", "");
        step(t, "獨立分析（" + roles.size() + " 席並行）", 22);
        List<String> systems = new ArrayList<>();
        List<String> users = new ArrayList<>();
        for (Role role : roles) {
            systems.add(role.systemPrompt());
            users.add("題目：" + topic + "\n\n共同資訊卡：\n" + card
                    + "\n\n其他與會者這一輪看不到你的發言，請完整寫出你的判斷。");
        }
        List<AskResult> texts = runParallel(t, roles, systems, users, "independent");
        for (int i = 0; i < roles.size(); i++) addTurn(t, "independent", roles.get(i).name, texts.get(i).text, texts.get(i).model);
    }

    private int debateRound = 0;

    private void debate(JSONObject t, List<Role> roles) throws Exception {
        String topic = t.optString("topic", "");
        debateRound++;
        Map<String, String> core = lastCore(t);
        boolean hasDevil = false;
        for (Role r : roles) if (r.devil) hasDevil = true;
        // 沒有反方席（專家題）時，質疑輪輪流指定一席當魔鬼代言人
        int devilIdx = hasDevil ? -1 : (debateRound - 1) % roles.size();
        step(t, "交叉質疑（各席依透鏡分工）", 42);
        List<String> systems = new ArrayList<>();
        List<String> users = new ArrayList<>();
        for (int i = 0; i < roles.size(); i++) {
            Role role = roles.get(i);
            StringBuilder others = new StringBuilder();
            for (Map.Entry<String, String> e : core.entrySet()) {
                if (e.getKey().equals(role.name)) continue;
                others.append("【").append(e.getKey()).append("】").append(cut(e.getValue(), 120)).append("\n");
            }
            String sys = role.systemPrompt()
                    + "\n現在是交叉質疑。你的分工：" + role.challenge
                    + "\n不要重複你自己的發言，針對別人的論點依你的分工找漏洞。";
            if (i == devilIdx) {
                sys += "\n這一輪你兼任魔鬼代言人：專門推翻大家的前提與共識，提出替代解釋。";
            }
            systems.add(sys);
            users.add("題目：" + topic + "\n\n你的原始核心觀點：\n" + cut(core.get(role.name), 160)
                    + "\n\n其他人的核心觀點：\n" + others
                    + "\n請至少指名回應兩個人的具體句子：同意哪一點、反對哪一點、憑什麼。");
        }
        List<AskResult> texts = runParallel(t, roles, systems, users, "debate");
        for (int i = 0; i < roles.size(); i++) addTurn(t, "debate", roles.get(i).name, texts.get(i).text, texts.get(i).model);
    }

    /**
     * 回傳「這一輪有沒有人真的改變結論」：以明確的「結論變化：有」標記為準，
     * 且核心觀點文字要真的不同；只出現「修正」等字眼不算，避免假分歧跑滿第二輪。
     */
    private boolean reevaluate(JSONObject t, List<Role> roles) throws Exception {
        String topic = t.optString("topic", "");
        Map<String, String> before = new HashMap<>();
        JSONArray turns = t.optJSONArray("turns");
        if (turns != null) {
            for (int i = 0; i < turns.length(); i++) {
                JSONObject row = turns.optJSONObject(i);
                if (row != null && "independent".equals(row.optString("stage"))) {
                    before.put(row.optString("role"), coreOf(row.optString("text")));
                }
            }
        }
        Map<String, String> core = lastCore(t);
        step(t, "重新評估", 52);
        List<String> systems = new ArrayList<>();
        List<String> users = new ArrayList<>();
        for (Role role : roles) {
            StringBuilder others = new StringBuilder();
            for (Map.Entry<String, String> e : core.entrySet()) {
                if (e.getKey().equals(role.name)) continue;
                others.append("【").append(e.getKey()).append("】").append(cut(e.getValue(), 120)).append("\n");
            }
            systems.add(role.systemPrompt()
                    + "\n現在是重新評估。不准只寫「同意以上」。最後多寫一行「結論變化：有」或「結論變化：無」。");
            users.add("題目：" + topic + "\n\n你上一輪的核心觀點：\n" + cut(core.get(role.name), 160)
                    + "\n\n其他人的質疑：\n" + others
                    + "\n請回答：你有沒有改變結論？改變了就寫改了什麼、為什麼；沒改就寫為什麼這些質疑不成立。"
                    + "\n最後一行寫「結論變化：有」或「結論變化：無」，照實寫。");
        }
        List<AskResult> texts = runParallel(t, roles, systems, users, "reevaluate");
        boolean changed = false;
        for (int i = 0; i < roles.size(); i++) {
            String text = texts.get(i).text;
            addTurn(t, "reevaluate", roles.get(i).name, text, texts.get(i).model);
            boolean marked = text.contains("結論變化：有") || text.contains("結論變化:有");
            String oldCore = before.get(roles.get(i).name);
            String newCore = coreOf(text);
            boolean reallyDifferent = oldCore == null
                    || !oldCore.replaceAll("\\s", "").equals(newCore.replaceAll("\\s", ""));
            if (marked && reallyDifferent) changed = true;
        }
        return changed;
    }

    /** 立場變化紀錄＋未被回答的質疑，餵給主席（不再只看最後一輪）。 */
    private String stanceLog(JSONObject t) {
        JSONArray turns = t.optJSONArray("turns");
        if (turns == null) return "";
        Map<String, String> firstCore = new LinkedHashMap<>();
        Map<String, String> lastCoreMap = new LinkedHashMap<>();
        Map<String, String> reevalText = new HashMap<>();
        List<String[]> challenges = new ArrayList<>();
        for (int i = 0; i < turns.length(); i++) {
            JSONObject row = turns.optJSONObject(i);
            if (row == null) continue;
            String role = row.optString("role");
            String stage = row.optString("stage");
            String text = row.optString("text");
            if ("independent".equals(stage) && !firstCore.containsKey(role)) {
                firstCore.put(role, coreOf(text));
            }
            lastCoreMap.put(role, coreOf(text));
            if ("debate".equals(stage)) challenges.add(new String[]{role, cut(coreOf(text), 100)});
            if ("reevaluate".equals(stage)) reevalText.put(role, text);
        }
        StringBuilder sb = new StringBuilder();
        sb.append("立場變化紀錄：\n");
        for (Map.Entry<String, String> e : firstCore.entrySet()) {
            String now = lastCoreMap.get(e.getKey());
            boolean moved = now != null
                    && !e.getValue().replaceAll("\\s", "").equals(now.replaceAll("\\s", ""));
            sb.append("- ").append(e.getKey()).append(moved ? "（有移動）" : "（未移動）")
                    .append("：最初「").append(cut(e.getValue(), 80)).append("」");
            if (moved) sb.append(" → 現在「").append(cut(now, 80)).append("」");
            sb.append("\n");
        }
        List<String> unanswered = new ArrayList<>();
        for (String[] ch : challenges) {
            boolean answered = false;
            for (Map.Entry<String, String> e : reevalText.entrySet()) {
                if (!e.getKey().equals(ch[0]) && e.getValue().contains(ch[0])) answered = true;
            }
            if (!answered) unanswered.add(ch[0] + " 的質疑「" + ch[1] + "」");
        }
        if (!unanswered.isEmpty()) {
            sb.append("未被回答的質疑（裁決時要處理或明說為什麼不處理）：\n");
            for (String u : unanswered) sb.append("- ").append(u).append("\n");
        }
        return sb.toString();
    }

    /**
     * 主席裁決：優先由排在最前面的模型寫，分兩段生成避免長文被截斷，
     * 八段不全或不到 800 字就自動重寫，最多三次。
     */
    private String verdict(JSONObject t, String card, String evidence) throws Exception {
        String topic = t.optString("topic", "");
        JSONArray turns = t.optJSONArray("turns");
        Map<String, String> finalView = lastText(turns);
        StringBuilder views = new StringBuilder();
        for (Map.Entry<String, String> e : finalView.entrySet()) {
            views.append("【").append(e.getKey()).append("】\n").append(cut(e.getValue(), 420)).append("\n\n");
        }
        String base = "題目：" + topic + "\n\n共同資訊卡：\n" + card
                + "\n\n各角色最終發言：\n" + views
                + "\n\n" + stanceLog(t)
                + "\n證據整理：\n" + evidence;
        String sysAE = "你是這場圓桌的主席。根據資料卡、各角色最終發言與證據整理，寫最終報告的前五段。\n"
                + "只寫下面五段，標題照抄、依序輸出，不要寫 F、G、H：\n"
                + "A. 已確認事實\nB. 共同觀點\nC. 分歧\nD. 尚未解決的問題\nE. 主要風險與不確定性\n"
                + "規則：\n"
                + "- 資料卡沒有的數字不要寫；需要的話寫「缺這個數字」。\n"
                + "- C 段要寫出誰跟誰不同、不同在哪一句，並引用立場變化紀錄：誰移動了、為什麼。\n"
                + "- D 段要包含未被回答的質疑。\n"
                + "- 每一段至少 120 字，A~E 合計至少 500 字。\n"
                + "- 一律繁體中文，不要簡體字，不要前言與結尾客套。";
        String sysFH = "你是這場圓桌的主席，正在延續同一份最終報告。這次只寫最後三段。\n"
                + "只寫下面三段，標題照抄、依序輸出，前面的段不要再重寫：\n"
                + "F. 綜合結論\nG. 建議採取的行動\nH. 後續驗證方式\n"
                + "規則：\n"
                + "- F 段要講清楚選這個結論、不選另一個的理由，並寫明信心程度（高／中／低＋理由）。\n"
                + "- G 段要寫誰、什麼時候、做到什麼程度。\n"
                + "- H 段要寫去哪裡查什麼，並明寫「推翻條件：」什麼證據出現就推翻這個結論。\n"
                + "- F 段至少 150 字，G 段至少 150 字，H 段至少 100 字。\n"
                + "- 一律繁體中文，不要簡體字。";
        String problem = "";
        for (int attempt = 1; attempt <= 3; attempt++) {
            try {
                checkCancel(t.optString("id"));
                String fix = attempt == 1 ? "" : "\n\n上一版不合格：" + problem
                        + "。請補齊八段並寫長：每一段至少 120 字，全文至少 800 字。";
                String ae = askStrong(t, sysAE, base + fix, "verdict", 2600).text;
                String fh = askStrong(t, sysFH, base + fix
                        + "\n\n前面已寫好的段落（不要重複，只要接著寫 F、G、H）：\n" + cut(ae, 1600), "verdict", 1800).text;
                String out = joinReport(ae, fh);
                problem = reportProblem(out);
                if (problem.isEmpty()) return out;
            } catch (Cancelled c) {
                throw c;
            } catch (Exception e) {
                problem = "模型呼叫失敗：" + (e.getMessage() == null ? "" : e.getMessage());
            }
        }
        try {
            meta(t).put("verdictFallback", problem);
        } catch (Exception ignored) {
        }
        return fallbackReport(t, finalView, problem);
    }

    /** 把兩段輸出接起來：同一段重複出現時只留第一次，照 A~H 排好 */
    private static String joinReport(String ae, String fh) {
        String[] labels = {"A", "B", "C", "D", "E", "F", "G", "H"};
        String all = ae + "\n\n" + fh;
        Map<String, StringBuilder> map = new LinkedHashMap<>();
        Set<String> seen = new HashSet<>();
        String cur = null;
        for (String line : all.split("\n")) {
            String s = line.trim();
            String head = null;
            for (String L : labels) {
                if (s.startsWith(L + ".") || s.startsWith(L + "．") || s.startsWith(L + "、")) {
                    head = L;
                    break;
                }
            }
            if (head != null) {
                if (seen.contains(head)) {
                    cur = null;
                    continue;
                }
                seen.add(head);
                cur = head;
                map.put(head, new StringBuilder());
                String rest = s.substring(2).trim();
                if (!rest.isEmpty()) map.get(head).append(rest).append("\n");
            } else if (cur != null) {
                map.get(cur).append(line).append("\n");
            }
        }
        StringBuilder out = new StringBuilder();
        for (String L : labels) {
            StringBuilder b = map.get(L);
            if (b == null || b.toString().trim().isEmpty()) continue;
            out.append(L).append(". ").append(b.toString().trim()).append("\n\n");
        }
        return out.toString().trim();
    }

    /** 裁決驗收：八段齊全、每段至少 60 字、全文至少 800 字；回空字串代表過關 */
    private static String reportProblem(String out) {
        if (out == null || out.trim().isEmpty()) return "沒有輸出";
        String[] labels = {"A", "B", "C", "D", "E", "F", "G", "H"};
        Map<String, Integer> lens = new LinkedHashMap<>();
        StringBuilder cur = null;
        String curL = null;
        for (String line : out.split("\n")) {
            String s = line.trim();
            String head = null;
            for (String L : labels) {
                if (s.startsWith(L + ".") || s.startsWith(L + "．") || s.startsWith(L + "、")) {
                    head = L;
                    break;
                }
            }
            if (head != null) {
                if (cur != null && curL != null) lens.put(curL, cur.toString().replaceAll("\\s", "").length());
                cur = new StringBuilder();
                curL = head;
                cur.append(s.substring(2).trim());
            } else if (cur != null) {
                cur.append(s);
            }
        }
        if (cur != null && curL != null) lens.put(curL, cur.toString().replaceAll("\\s", "").length());
        List<String> missing = new ArrayList<>();
        for (String L : labels) if (!lens.containsKey(L)) missing.add(L);
        if (!missing.isEmpty()) return "缺少 " + join(missing) + " 段";
        List<String> tooShort = new ArrayList<>();
        int total = 0;
        for (String L : labels) {
            int n = lens.get(L);
            total += n;
            if (n < 60) tooShort.add(L + " 段（" + n + " 字）");
        }
        if (!tooShort.isEmpty()) return "這些段太短：" + join(tooShort);
        if (total < 800) return "全文只有 " + total + " 字，未達 800 字";
        return "";
    }

    /**
     * 裁決專用的模型呼叫：照設定的順序優先，失敗才換下一顆；
     * 全部都在冷卻時等到最早恢復再試，不直接放棄。
     */
    /** 候選順序：指定 id 第一，其餘雲端依能力分數降冪，地端最後。 */
    private List<JSONObject> orderedModels(JSONObject t, String firstId) {
        JSONArray models = t.optJSONArray("models");
        List<JSONObject> cloud = new ArrayList<>();
        List<JSONObject> local = new ArrayList<>();
        JSONObject first = null;
        if (models != null) {
            for (int i = 0; i < models.length(); i++) {
                JSONObject m = models.optJSONObject(i);
                if (m == null) continue;
                if (firstId != null && firstId.equals(m.optString("id"))) first = m;
                else if ("local".equals(m.optString("provider"))) local.add(m);
                else cloud.add(m);
            }
        }
        Collections.sort(cloud, new java.util.Comparator<JSONObject>() {
            @Override
            public int compare(JSONObject a, JSONObject b) {
                int tier = Integer.compare(modelTier(a), modelTier(b));
                if (tier != 0) return tier;
                return Double.compare(b.optDouble("capability", 55), a.optDouble("capability", 55));
            }
        });
        List<JSONObject> out = new ArrayList<>();
        // 指定模型若是 reserve/quarantine 且有別的可用，不要讓它當第一順位/主席
        if (first != null && (modelTier(first) == 0 || cloud.isEmpty()
                || modelTier(cloud.get(0)) > 0)) {
            out.add(first);
            out.addAll(cloud);
        } else {
            out.addAll(cloud);
            if (first != null) out.add(first);
        }
        out.addAll(local);
        return out;
    }

    private static int modelTier(JSONObject m) {
        if (m.optBoolean("quarantine", false)) return 2;
        if (m.optBoolean("reserve", false)) return 1;
        return 0;
    }

    /** 錯誤分類（診斷用）：rate_limit/auth/network/timeout/empty/other */
    private static String classifyError(Exception e) {
        String m = (e.getMessage() == null ? "" : e.getMessage()).toLowerCase(Locale.ROOT);
        if (m.contains("429") || m.contains("rate") || m.contains("quota") || m.contains("tpm")) return "rate_limit";
        if (m.contains("401") || m.contains("403") || m.contains("unauthorized") || m.contains("api key")) return "auth";
        if (m.contains("timeout") || m.contains("timed out")) return "timeout";
        if (m.contains("空") || m.contains("empty")) return "empty";
        if (m.contains("http") || m.contains("connect") || m.contains("network")) return "network";
        return "other";
    }

    private AskResult askStrong(JSONObject t, String sys, String user, String stage, int maxTokens) throws Exception {
        // 主席＝前端指定的綜合最強模型（chairModelId），不是清單第一顆（最快的）
        List<JSONObject> ordered = orderedModels(t, t.optString("chairModelId", ""));
        if (ordered.isEmpty()) throw new Exception("沒有可用的模型，先到設定填金鑰");
        int n = ordered.size();
        Exception last = null;
        long deadline = System.currentTimeMillis() + 90000;
        while (System.currentTimeMillis() < deadline) {
            checkCancel(t.optString("id"));
            for (int i = 0; i < n; i++) {
                JSONObject m = ordered.get(i);
                String key = m.optString("id", "");
                Long cool = cooldown.get(key);
                if (cool != null && cool > System.currentTimeMillis()) continue;
                String label = m.optString("label", m.optString("model", "模型"));
                java.util.concurrent.Semaphore sem = modelSem(key);
                boolean acquired = false;
                try {
                    acquired = sem.tryAcquire(90, java.util.concurrent.TimeUnit.SECONDS);
                    if (!acquired) throw new Exception(label + " 忙碌中（同模型序列化等待逾時）");
                    String out;
                    if ("local".equals(m.optString("provider"))) {
                        out = localChat(sys, user);
                        label = "地端 " + m.optString("model", "Gemma");
                    } else {
                        out = httpChat(m, sys, user, maxTokens);
                    }
                    if (out == null || out.trim().isEmpty()) throw new Exception("空回覆");
                    synchronized (t) {
                        JSONObject meta = meta(t);
                        meta.put("calls", meta.optInt("calls") + 1);
                        meta.put("chairModel", label);
                    }
                    save(t);
                    return new AskResult(normalize(out), label);
                } catch (Cancelled c) {
                    throw c;
                } catch (Exception e) {
                    last = e;
                    cooldown.put(key, System.currentTimeMillis() + 60000);
                    logSwap(t, stage, label, e);
                } finally {
                    if (acquired) sem.release();
                }
            }
            long soonest = Long.MAX_VALUE;
            for (int i = 0; i < n; i++) {
                Long cool = cooldown.get(ordered.get(i).optString("id", ""));
                if (cool != null) soonest = Math.min(soonest, cool);
            }
            long wait = soonest == Long.MAX_VALUE ? 5000 : Math.max(1500, soonest - System.currentTimeMillis() + 500);
            Thread.sleep(Math.min(wait, 30000));
        }
        throw last == null ? new Exception("所有模型都在冷卻，裁決沒能完成") : last;
    }

    private void logSwap(JSONObject t, String stage, String label, Exception e) {
        try {
          synchronized (t) {
            JSONObject meta = meta(t);
            meta.put("swaps", meta.optInt("swaps") + 1);
            JSONArray log = meta.optJSONArray("swapLog");
            if (log == null) log = new JSONArray();
            JSONObject row = new JSONObject();
            row.put("at", System.currentTimeMillis());
            row.put("stage", stage);
            row.put("model", label);
            row.put("error", cut(e.getMessage(), 120));
            row.put("errorClass", classifyError(e));
            log.put(row);
            while (log.length() > 50) log.remove(0);
            meta.put("swapLog", log);
          }
        } catch (Exception ignored) {
        }
    }

    /** 只重寫主席裁決：各角色發言不動，適合裁決太短或失敗時重跑 */
    public JSONObject rewriteVerdict(String id) throws Exception {
        if (!busy.compareAndSet(false, true)) {
            throw new Exception("討論還在進行中，結束後再重寫裁決");
        }
        try {
            JSONObject t = store.load(id);
            if (t == null) throw new Exception("找不到這場討論");
            if (!terminal(t.optString("state", ""))) throw new Exception("這場還沒跑完，等它結束再重寫");
            JSONObject research = t.optJSONObject("research");
            // 用完整版 research.text（含來源清單），不是畫面用的乾淨 card
            String card = research == null ? ""
                    : research.optString("text", research.optString("card", ""));
            String evidence = t.optString("evidence", "");
            String report = verdict(t, card, evidence);
            synchronized (t) {
                t.put("verdict", report);
                t.put("finishedAt", System.currentTimeMillis());
                t.remove("translations"); // 舊翻譯對應舊裁決，清掉重翻
            }
            save(t);
            emit(t);
            return t;
        } finally {
            busy.set(false);
        }
    }

    private String fallbackReport(JSONObject t, Map<String, String> finalView, String why) throws Exception {
        StringBuilder sb = new StringBuilder();
        sb.append("A. 已確認事實\n");
        JSONObject research = t.optJSONObject("research");
        JSONArray facts = research == null ? null : research.optJSONArray("facts");
        if (facts != null && facts.length() > 0) {
            for (int i = 0; i < facts.length(); i++) {
                JSONObject f = facts.optJSONObject(i);
                if (f != null) sb.append("- [").append(f.optString("no")).append("] ")
                        .append(f.optString("text")).append("\n");
            }
        } else {
            sb.append("- 這次沒有抓到外部資料。\n");
        }
        sb.append("\nB. 共同觀點\n系統整合版：這次沒有取得合格的模型裁決（")
                .append(why == null || why.isEmpty() ? "模型都失敗" : why)
                .append("）。下面是各角色最後一次發言的核心觀點。\n\n");
        for (Map.Entry<String, String> e : finalView.entrySet()) {
            sb.append("【").append(e.getKey()).append("】").append(cut(e.getValue(), 300)).append("\n\n");
        }
        sb.append("C. 分歧\n（系統整合版未涵蓋，請看上面各角色發言自行比對。）\n\n");
        sb.append("D. 尚未解決的問題\n（系統整合版未涵蓋，請看上面各角色發言。）\n\n");
        sb.append("E. 主要風險與不確定性\n這份是系統整合版，不是模型寫的裁決，結論請當參考。\n\n");
        sb.append("F. 綜合結論\n（系統整合版未涵蓋，可稍後按「重寫裁決」再試一次。）\n\n");
        sb.append("G. 建議採取的行動\n把上面角色發言裡最具體的下一步挑出來做，先做代價最小的那一項。\n\n");
        sb.append("H. 後續驗證方式\n把關鍵數字回到原始來源核對，或再跑一次完整版圓桌。\n");
        return sb.toString();
    }

    /* ============================================================ 證據整理 */

    private String evidence(JSONObject t) throws Exception {
        JSONArray turns = t.optJSONArray("turns");
        Map<String, String> finals = lastText(turns);
        Map<String, Integer> srcUse = new HashMap<>();
        StringBuilder sb = new StringBuilder();
        List<String> noSrc = new ArrayList<>();
        Pattern p = Pattern.compile("\\[(網|FM|YH)(\\d+)\\]");
        for (Map.Entry<String, String> e : finals.entrySet()) {
            Matcher m = p.matcher(e.getValue());
            Set<String> mine = new HashSet<>();
            while (m.find()) mine.add(m.group(0));
            if (mine.isEmpty()) {
                noSrc.add(e.getKey());
            } else {
                for (String s : mine) srcUse.put(s, srcUse.getOrDefault(s, 0) + 1);
            }
            sb.append("- ").append(e.getKey()).append("：")
                    .append(mine.isEmpty() ? "沒有附來源編號" : "引用 " + mine.toString())
                    .append("\n");
        }
        if (!noSrc.isEmpty()) {
            sb.append("- 未附來源的角色：").append(join(noSrc)).append("（這些人的數字要打折看）\n");
        }
        int half = Math.max(2, (finals.size() + 1) / 2);
        boolean shared = false;
        for (Map.Entry<String, Integer> e : srcUse.entrySet()) {
            if (e.getValue() >= half) {
                sb.append("- 共同來源風險：").append(e.getKey()).append(" 被 ")
                        .append(e.getValue()).append(" 個人同時引用，大家可能看的是同一篇。\n");
                shared = true;
            }
        }
        if (!shared) sb.append("- 目前沒有半數以上的人集中在同一個來源。\n");
        // 證據驗真：引用編號必須真的存在於資料卡，關鍵數字必須能在卡上找到
        Set<String> validIds = new HashSet<>();
        StringBuilder cardText = new StringBuilder();
        JSONObject research = t.optJSONObject("research");
        JSONArray facts = research == null ? null : research.optJSONArray("facts");
        if (facts != null) {
            for (int i = 0; i < facts.length(); i++) {
                JSONObject f = facts.optJSONObject(i);
                if (f == null) continue;
                validIds.add("[" + f.optString("no") + "]");
                cardText.append(f.optString("text")).append("\n");
            }
        }
        // 只驗 facts 原始資料：research.text/card 是模型整理過的，拿它驗等於自己驗自己
        Set<Double> factNums = new HashSet<>();
        Matcher fm = Pattern.compile("-?\\d[\\d,]*(\\.\\d+)?").matcher(cardText.toString());
        while (fm.find()) {
            try {
                factNums.add(Math.round(Double.parseDouble(fm.group(0).replace(",", "")) * 100.0) / 100.0);
            } catch (Exception ignored) {
            }
        }
        Pattern numPat = Pattern.compile("(-?\\d[\\d,]*(\\.\\d+)?)\\s*(%|％|億|萬|千|元|倍|張)?");
        for (Map.Entry<String, String> e : finals.entrySet()) {
            Matcher m = p.matcher(e.getValue());
            Set<String> fake = new HashSet<>();
            while (m.find()) if (!validIds.contains(m.group(0))) fake.add(m.group(0));
            if (!fake.isEmpty()) {
                sb.append("- ⚠ ").append(e.getKey()).append(" 引用了不存在的來源編號 ")
                        .append(fake.toString()).append("（疑似編造，該發言的數字不可信）\n");
            }
            Matcher nm = numPat.matcher(e.getValue());
            Set<String> unverified = new HashSet<>();
            while (nm.find()) {
                String unit = nm.group(3) == null ? "" : nm.group(3);
                if (unit.isEmpty()) continue;
                double v;
                try {
                    v = Double.parseDouble(nm.group(1).replace(",", ""));
                } catch (Exception ex) {
                    continue;
                }
                // 單位正規化：1.5億=15000萬=150000000；容許四捨五入誤差 1%
                double[] cands = {v, v * 1e8, v * 1e4, v * 1e3, v / 1e4, v / 1e8};
                boolean ok = false;
                for (double c : cands) {
                    for (double fn : factNums) {
                        if (fn == 0) continue;
                        if (Math.abs(c - fn) <= Math.max(0.51, Math.abs(fn) * 0.01)) {
                            ok = true;
                            break;
                        }
                    }
                    if (ok) break;
                }
                if (!ok) unverified.add(nm.group(0).replaceAll("\\s", ""));
            }
            if (!unverified.isEmpty()) {
                sb.append("- ⚠ ").append(e.getKey()).append(" 的數字在資料卡上找不到：")
                        .append(unverified.toString()).append("（未驗證）\n");
            }
        }
        return sb.toString();
    }

    /* ============================================================ 模型呼叫（綁角色＋失敗換人） */

    private AskResult ask(JSONObject t, String sys, String user, String stage) throws Exception {
        return ask(t, sys, user, stage, 1100);
    }

    /** 無綁定呼叫（研究卡、翻譯）：雲端能力序，地端最後，不再輪替漂移。 */
    private AskResult ask(JSONObject t, String sys, String user, String stage, int maxTokens) throws Exception {
        return askOrdered(t, orderedModels(t, ""), sys, user, stage, maxTokens);
    }

    /** 綁角色呼叫：綁定模型優先，失敗冷卻後才換人（換人有紀錄）。 */
    private AskResult askBound(JSONObject t, Role role, String sys, String user, String stage) throws Exception {
        List<JSONObject> ordered = orderedModels(t, role.modelId);
        // 地端只准落地席（或快速版）；其他席位把地端移到最後備援
        boolean localAllowed = "action".equals(role.id) || "quick".equals(t.optString("mode", "full"));
        if (!localAllowed) {
            List<JSONObject> cloudFirst = new ArrayList<>();
            List<JSONObject> locals = new ArrayList<>();
            for (JSONObject m : ordered) {
                if ("local".equals(m.optString("provider"))) locals.add(m);
                else cloudFirst.add(m);
            }
            cloudFirst.addAll(locals);
            ordered = cloudFirst;
        }
        return askOrdered(t, ordered, sys, user, stage, 1100);
    }

    private java.util.concurrent.Semaphore modelSem(String key) {
        synchronized (modelSems) {
            java.util.concurrent.Semaphore sem = modelSems.get(key);
            if (sem == null) {
                sem = new java.util.concurrent.Semaphore(1);
                modelSems.put(key, sem);
            }
            return sem;
        }
    }

    private AskResult askOrdered(JSONObject t, List<JSONObject> ordered, String sys, String user,
                              String stage, int maxTokens) throws Exception {
        if (ordered.isEmpty()) throw new Exception("沒有可用的模型，先到設定填金鑰");
        Exception last = null;
        long deadline = System.currentTimeMillis() + 120000;
        while (true) {
            boolean anyTried = false;
            long soonest = Long.MAX_VALUE;
            for (JSONObject m : ordered) {
                checkCancel(t.optString("id"));
                String key = m.optString("id", "");
                Long cool = cooldown.get(key);
                if (cool != null && cool > System.currentTimeMillis()) {
                    soonest = Math.min(soonest, cool);
                    continue;
                }
                anyTried = true;
                String label = m.optString("label", m.optString("model", "模型"));
                java.util.concurrent.Semaphore sem = modelSem(key);
                boolean acquired = false;
                try {
                    acquired = sem.tryAcquire(90, java.util.concurrent.TimeUnit.SECONDS);
                    if (!acquired) throw new Exception(label + " 忙碌中（同模型序列化等待逾時）");
                    String out;
                    if ("local".equals(m.optString("provider"))) {
                        out = localChat(sys, user);
                        label = "地端 " + m.optString("model", "Gemma");
                    } else {
                        out = httpChat(m, sys, user, maxTokens);
                    }
                    if (out == null || out.trim().isEmpty()) throw new Exception("空回覆");
                    synchronized (t) {
                        JSONObject meta = meta(t);
                        meta.put("calls", meta.optInt("calls") + 1);
                    }
                    save(t);
                    return new AskResult(normalize(out), label);
                } catch (Cancelled c) {
                    throw c;
                } catch (Exception e) {
                    last = e;
                    cooldown.put(key, System.currentTimeMillis() + 60000);
                    soonest = Math.min(soonest, System.currentTimeMillis() + 60000);
                    logSwap(t, stage, label, e);
                } finally {
                    if (acquired) sem.release();
                }
            }
            // 全部都在冷卻（或剛全失敗）：等到最早恢復再試，不要整席直接失敗
            if (System.currentTimeMillis() >= deadline) break;
            long wait = soonest == Long.MAX_VALUE ? 5000
                    : Math.max(1000, soonest - System.currentTimeMillis() + 500);
            // auth 類錯誤等再久也不會好，直接失敗換席降級
            if (anyTried && last != null && "auth".equals(classifyError(last))) break;
            if (!anyTried || last != null) {
                long until = System.currentTimeMillis() + Math.min(wait, 65000);
                while (System.currentTimeMillis() < until) {
                    checkCancel(t.optString("id"));
                    Thread.sleep(Math.min(1000, Math.max(1, until - System.currentTimeMillis())));
                }
                continue;
            }
            break;
        }
        throw last == null ? new Exception("所有模型都在冷卻，這一席沒能完成") : last;
    }

    private String httpChat(JSONObject m, String sys, String user) throws Exception {
        return httpChat(m, sys, user, 1100);
    }

    private String httpChat(JSONObject m, String sys, String user, int maxTokens) throws Exception {
        String base = m.optString("baseUrl", "").replaceAll("/+$", "");
        String apiKey = m.optString("apiKey", "");
        String model = m.optString("model", "");
        String label = m.optString("label", model);
        if (base.isEmpty() || apiKey.isEmpty() || model.isEmpty()) {
            throw new Exception(label + " 沒有填完整");
        }
        JSONObject body = new JSONObject();
        body.put("model", model);
        JSONArray msgs = new JSONArray();
        JSONObject sysMsg = new JSONObject();
        sysMsg.put("role", "system");
        sysMsg.put("content", sys);
        msgs.put(sysMsg);
        JSONObject userMsg = new JSONObject();
        userMsg.put("role", "user");
        userMsg.put("content", user);
        msgs.put(userMsg);
        body.put("messages", msgs);
        body.put("temperature", 0.6);
        body.put("max_tokens", maxTokens);
        String resp = RoundtableData.postJson(base + "/chat/completions", apiKey, body.toString());
        JSONObject o = new JSONObject(resp);
        JSONArray choices = o.optJSONArray("choices");
        if (choices == null || choices.length() == 0) throw new Exception(label + " 沒有回覆");
        JSONObject msg = choices.getJSONObject(0).optJSONObject("message");
        String text = msg == null ? "" : msg.optString("content", "");
        if (text == null || text.trim().isEmpty()) {
            throw new Exception(label + " 回空內容");
        }
        return text;
    }

    private synchronized String localChat(String sys, String user) throws Exception {
        File dir = new File(app.getFilesDir(), "models");
        File model = new File(dir, "gemma-4-E2B-it.litertlm");
        if (!model.exists()) throw new Exception("地端模型還沒下載");
        if (localLlm == null) localLlm = new LocalLlm();
        localLlm.prepare(model.getAbsolutePath(), dir.getAbsolutePath(), sys, 4096);
        LocalLlm.Out out = localLlm.chat(user, null, null);
        if (out.getText() == null || out.getText().trim().isEmpty()) throw new Exception("地端模型沒有回話");
        return out.getText();
    }

    /* ============================================================ 透鏡格式守門 */

    private AskResult askLens(JSONObject t, Role role, String sys, String user, String stage) throws Exception {
        AskResult res = askBound(t, role, sys, user, stage);
        if (looksLikeEcho(res.text)) {
            res = askBound(t, role, sys, user + "\n\n（上一次你把指令複述出來了，請直接寫你的分析。）", stage);
        }
        List<String> missing = missingItems(res.text, role.requiredItems());
        if (missing.size() >= 2) {
            AskResult again = askBound(t, role, sys, user + "\n\n上一次缺了：" + join(missing)
                    + "。請重寫，指定項目都要有，每項最多三句。", stage);
            if (!looksLikeEcho(again.text) && missingItems(again.text, role.requiredItems()).size() < missing.size()) {
                res = again;
            }
        }
        List<String> still = missingItems(res.text, role.requiredItems());
        String out = res.text;
        if (still.size() >= 2) out = out + "\n（格式不全：缺 " + join(still) + "）";
        return new AskResult(out, res.model);
    }

    private static List<String> missingItems(String text, List<String> required) {
        List<String> missing = new ArrayList<>();
        for (String item : required) {
            if (!text.contains(item)) missing.add(item);
        }
        return missing;
    }

    private static boolean looksLikeEcho(String text) {
        if (text == null) return true;
        int hits = 0;
        if (text.contains("你是一場多 AI 圓桌")) hits++;
        if (text.contains("共同項目（每席都要）")) hits++;
        if (text.contains("鐵律：")) hits++;
        return hits >= 2;
    }

    private Map<String, String> lastCore(JSONObject t) {
        Map<String, String> out = new HashMap<>();
        JSONArray turns = t.optJSONArray("turns");
        if (turns == null) return out;
        for (int i = 0; i < turns.length(); i++) {
            JSONObject row = turns.optJSONObject(i);
            if (row == null) continue;
            out.put(row.optString("role"), coreOf(row.optString("text")));
        }
        return out;
    }

    private Map<String, String> lastText(JSONArray turns) {
        Map<String, String> out = new HashMap<>();
        if (turns == null) return out;
        for (int i = 0; i < turns.length(); i++) {
            JSONObject row = turns.optJSONObject(i);
            if (row == null) continue;
            out.put(row.optString("role"), row.optString("text"));
        }
        return out;
    }

    private static String coreOf(String text) {
        if (text == null) return "";
        int i = text.indexOf("核心觀點");
        if (i < 0) return cut(text, 140);
        int start = text.indexOf('：', i);
        if (start < 0) start = text.indexOf(':', i);
        if (start < 0) start = i + 4;
        String rest = text.substring(start + 1);
        int end = rest.length();
        String[] heads = {"信心程度", "事實依據", "主張與來源對照", "失敗情境", "下一步",
                "前提質疑", "證據品質", "使用者與情境", "可行性", "籌碼面", "可能法條",
                "受眾與痛點", "證據強度", "市場與機會成本", "現金流與安全邊際"};
        for (String h : heads) {
            int at = rest.indexOf(h);
            if (at >= 0 && at < end) end = at;
        }
        return cut(rest.substring(0, Math.min(end, 160)).trim(), 160);
    }

    /* ============================================================ 存檔與進度 */

    private void step(JSONObject t, String text, int pct) throws Exception {
        synchronized (t) {
            t.put("step", text);
            t.put("progress", pct);
            t.put("state", currentState(t));
        }
        save(t);
        emit(t);
        RoundtableService.update(app, text, pct);
    }

    private static String currentState(JSONObject t) {
        String s = t.optString("state", "research");
        return s;
    }

    private void addTurn(JSONObject t, String stage, String role, String text, String model) throws Exception {
      synchronized (t) {
        JSONArray turns = t.optJSONArray("turns");
        if (turns == null) turns = new JSONArray();
        JSONObject row = new JSONObject();
        row.put("stage", stage);
        row.put("role", role);
        row.put("text", text);
        row.put("model", model == null ? "" : model);
        row.put("at", System.currentTimeMillis());
        turns.put(row);
        t.put("turns", turns);
        save(t);
        emit(t);
      }
    }

    private JSONObject meta(JSONObject t) throws Exception {
        JSONObject m = t.optJSONObject("meta");
        if (m == null) {
            m = new JSONObject();
            t.put("meta", m);
        }
        return m;
    }

    private void save(JSONObject t) {
      synchronized (t) {
        try {
            store.save(t);
        } catch (Exception e) {
            Log.e(TAG, "save failed", e);
        }
      }
    }

    private void emit(JSONObject t) {
        try {
            // 單一鎖：平行席位改 meta 時，emit 的序列化不能讀到一半
            synchronized (t) {
                LocalModelPlugin.emitRoundtable(t);
            }
        } catch (Throwable ignored) {
        }
    }

    private void checkCancel(String id) throws Cancelled {
        if (cancelled.contains(id)) throw new Cancelled();
    }

    private static class Cancelled extends Exception {
    }

    /* ============================================================ 雜項 */

    private static final Pattern STOCK_CTX = Pattern.compile(
            "股|投資|買進|賣出|法人|外資|投信|融資|營收|本益比|殖利率|EPS|eps|行情|漲|跌|停損|停利|進場|出場|加碼|減碼|持有|配息|除息|財報|籌碼|技術面|基本面|目標價|可以買|值得|ETF");

    private static boolean hasStockContext(String topic) {
        return topic != null && STOCK_CTX.matcher(topic).find();
    }

    /** 與 TS detectStock 同規則：代號/ETF 都要股票語境，年份排除 */
    private static String findSymbol(String topic) {
        if (!hasStockContext(topic)) return "";
        Matcher m = Pattern.compile("(?<!\\d)(00\\d{2,4}|[1-9]\\d{3})(?!\\d)").matcher(topic);
        while (m.find()) {
            String v = m.group(1);
            if (v.length() == 4 && !v.startsWith("00")) {
                int n = Integer.parseInt(v);
                if (n >= 1900 && n <= 2099) continue;
            }
            return v;
        }
        return "";
    }

    private static final String[][] COMMON_NAMES = {
            {"台積電", "2330"}, {"鴻海", "2317"}, {"聯發科", "2454"}, {"台達電", "2308"},
            {"中華電", "2412"}, {"富邦金", "2881"}, {"國泰金", "2882"}, {"中信金", "2891"},
            {"聯電", "2303"}, {"廣達", "2382"}, {"緯創", "3231"}, {"大立光", "3008"},
            {"長榮航", "2618"}, {"中華航空", "2610"}, {"統一企業", "1216"}, {"統一超", "2912"},
    };

    private static String commonNameFor(String symbol) {
        for (String[] pair : COMMON_NAMES) if (pair[1].equals(symbol)) return pair[0];
        return "";
    }

    private static String commonSymbolFor(String topic) {
        String best = "";
        int bestLen = 0;
        for (String[] pair : COMMON_NAMES) {
            if (topic.contains(pair[0]) && pair[0].length() > bestLen) {
                best = pair[1];
                bestLen = pair[0].length();
            }
        }
        return best;
    }

    private static String cut(String s, int n) {
        if (s == null) return "";
        return s.length() <= n ? s : s.substring(0, n) + "…";
    }

    /** 畫面上的共同資訊卡不顯示來源：拿掉 [網1]、[FM1]、[YH1] 這類編號 */
    private static String stripSources(String text) {
        if (text == null) return "";
        return text.replaceAll("\\s*\\[(網|FM|YH)\\d+\\]", "").trim();
    }

    private static String join(List<String> xs) {
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < xs.size(); i++) {
            if (i > 0) sb.append("、");
            sb.append(xs.get(i));
        }
        return sb.toString();
    }

    private static double last(List<Double> xs) {
        return xs.isEmpty() ? 0 : xs.get(xs.size() - 1);
    }

    private static double avg(List<Double> xs, int n) {
        if (xs == null || xs.isEmpty()) return 0;
        int from = Math.max(0, xs.size() - n);
        double sum = 0;
        int c = 0;
        for (int i = from; i < xs.size(); i++) {
            sum += xs.get(i);
            c++;
        }
        return c == 0 ? 0 : sum / c;
    }

    private static String fmt2(double v) {
        return String.format(Locale.TAIWAN, "%.2f", v);
    }

    private static String fmt0(double v) {
        return String.format(Locale.TAIWAN, "%.0f", v);
    }

    /* ============================================================ 簡體轉繁 */

    private static final Map<Character, Character> S2T = new HashMap<>();
    private static final String[][] PAIRS = {
            {"爱", "愛"}, {"罢", "罷"}, {"备", "備"}, {"贝", "貝"}, {"笔", "筆"}, {"毕", "畢"},
            {"边", "邊"}, {"变", "變"}, {"标", "標"}, {"别", "別"}, {"宾", "賓"}, {"补", "補"},
            {"财", "財"}, {"采", "採"}, {"参", "參"}, {"产", "產"}, {"长", "長"}, {"场", "場"},
            {"车", "車"}, {"称", "稱"}, {"诚", "誠"}, {"础", "礎"}, {"处", "處"}, {"传", "傳"},
            {"纯", "純"}, {"词", "詞"}, {"从", "從"}, {"错", "錯"}, {"达", "達"}, {"带", "帶"},
            {"单", "單"}, {"担", "擔"}, {"当", "當"}, {"导", "導"}, {"灯", "燈"}, {"敌", "敵"},
            {"电", "電"}, {"调", "調"}, {"东", "東"}, {"动", "動"}, {"断", "斷"}, {"对", "對"},
            {"队", "隊"}, {"儿", "兒"}, {"发", "發"}, {"费", "費"}, {"风", "風"}, {"复", "複"},
            {"负", "負"}, {"该", "該"}, {"个", "個"}, {"给", "給"}, {"关", "關"}, {"观", "觀"},
            {"规", "規"}, {"过", "過"}, {"还", "還"}, {"汉", "漢"}, {"号", "號"}, {"护", "護"},
            {"画", "畫"}, {"话", "話"}, {"怀", "懷"}, {"欢", "歡"}, {"环", "環"}, {"换", "換"},
            {"机", "機"}, {"积", "積"}, {"极", "極"}, {"计", "計"}, {"记", "記"}, {"际", "際"},
            {"价", "價"}, {"间", "間"}, {"检", "檢"}, {"见", "見"}, {"将", "將"}, {"节", "節"},
            {"结", "結"}, {"进", "進"}, {"经", "經"}, {"剧", "劇"}, {"据", "據"}, {"决", "決"},
            {"觉", "覺"}, {"开", "開"}, {"课", "課"}, {"库", "庫"}, {"块", "塊"}, {"来", "來"},
            {"历", "歷"}, {"联", "聯"}, {"两", "兩"}, {"疗", "療"}, {"临", "臨"}, {"领", "領"},
            {"论", "論"}, {"络", "絡"}, {"买", "買"}, {"卖", "賣"}, {"满", "滿"}, {"没", "沒"},
            {"门", "門"}, {"们", "們"}, {"难", "難"}, {"脑", "腦"}, {"内", "內"}, {"农", "農"},
            {"齐", "齊"}, {"气", "氣"}, {"钱", "錢"}, {"强", "強"}, {"亲", "親"}, {"轻", "輕"},
            {"请", "請"}, {"区", "區"}, {"权", "權"}, {"让", "讓"}, {"热", "熱"}, {"认", "認"},
            {"软", "軟"}, {"伤", "傷"}, {"设", "設"}, {"谁", "誰"}, {"师", "師"}, {"时", "時"},
            {"实", "實"}, {"识", "識"}, {"书", "書"}, {"术", "術"}, {"数", "數"}, {"双", "雙"},
            {"说", "說"}, {"虽", "雖"}, {"随", "隨"}, {"台", "台"}, {"态", "態"}, {"体", "體"},
            {"条", "條"}, {"铁", "鐵"}, {"听", "聽"}, {"图", "圖"}, {"团", "團"}, {"围", "圍"},
            {"为", "為"}, {"务", "務"}, {"现", "現"}, {"线", "線"}, {"项", "項"}, {"写", "寫"},
            {"许", "許"}, {"选", "選"}, {"学", "學"}, {"压", "壓"}, {"验", "驗"}, {"业", "業"},
            {"页", "頁"}, {"应", "應"}, {"优", "優"}, {"语", "語"}, {"预", "預"}, {"员", "員"},
            {"远", "遠"}, {"运", "運"}, {"杂", "雜"}, {"张", "張"}, {"证", "證"}, {"执", "執"},
            {"质", "質"}, {"种", "種"}, {"众", "眾"}, {"专", "專"}, {"转", "轉"}, {"装", "裝"},
            {"资", "資"}, {"总", "總"}, {"组", "組"}, {"结", "結"}
    };
    private static final String[][] WORDS = {
            {"软件", "軟體"}, {"硬件", "硬體"}, {"视频", "影片"}, {"音频", "音訊"},
            {"信息", "資訊"}, {"网络", "網路"}, {"数据", "資料"}, {"用户", "使用者"},
            {"质量", "品質"}, {"项目", "專案"}, {"运营", "營運"}, {"优化", "優化"},
            {"默认", "預設"}, {"后台", "後台"}, {"登录", "登入"}, {"保存", "儲存"},
            {"加载", "載入"}, {"打印", "列印"}, {"文档", "文件"}, {"菜单", "選單"},
            {"设置", "設定"}, {"界面", "介面"}, {"鼠标", "滑鼠"}, {"键盘", "鍵盤"},
            {"粘贴", "貼上"}, {"复制", "複製"}, {"删除", "刪除"}, {"创建", "建立"},
            {"搜索", "搜尋"}, {"支持", "支援"}, {"程序", "程式"}, {"硬盘", "硬碟"},
            {"内存", "記憶體"}, {"芯片", "晶片"}, {"服务器", "伺服器"}, {"数据库", "資料庫"},
            {"缓存", "快取"}, {"账号", "帳號"}, {"密码", "密碼"}, {"注册", "註冊"},
            {"发送", "送出"}, {"通讯", "通訊"}, {"链接", "連結"}, {"页面", "頁面"},
            {"点击", "點擊"}, {"按钮", "按鈕"}, {"窗口", "視窗"}, {"标签", "標籤"},
            {"文件夹", "資料夾"}, {"下载", "下載"}, {"上传", "上傳"}, {"应用", "應用"}
    };

    /* ============================================================ 跟隨介面語系翻譯 */

    private static String langName(String code) {
        if ("zh-Hans".equals(code)) return "簡體中文";
        if ("zh-HK".equals(code)) return "繁體中文（香港用語）";
        if ("en".equals(code)) return "English";
        if ("ja".equals(code)) return "日本語";
        if ("ko".equals(code)) return "韓語";
        if ("th".equals(code)) return "泰語";
        if ("vi".equals(code)) return "越南語";
        if ("id".equals(code)) return "印尼語";
        return "繁體中文";
    }

    /**
     * 把一場討論翻成指定語系。翻過就存進任務檔，之後切回同一個語系直接拿，不重翻。
     * 討論一律以繁體中文產出（九項格式與守門都靠中文標題），顯示時才翻譯。
     */
    public JSONObject translate(String id, String lang) throws Exception {
        JSONObject t = store.load(id);
        if (t == null) throw new Exception("找不到這場討論");
        String base = t.optString("lang", "zh-Hant");
        JSONObject all = t.optJSONObject("translations");
        if (all == null) all = new JSONObject();
        JSONObject out = new JSONObject(t.toString());
        if (lang == null || lang.isEmpty() || lang.equals(base)) {
            out.put("viewLang", base);
            return out;
        }
        JSONObject tr = all.optJSONObject(lang);
        if (tr == null) {
            if (!busy.compareAndSet(false, true)) {
                throw new Exception("討論還在進行中，結束後再切換語言");
            }
            try {
            tr = new JSONObject();
            String name = langName(lang);
            String verdict = t.optString("verdict", "");
            if (!verdict.isEmpty()) tr.put("verdict", translateLong(t, verdict, name));
            JSONObject research = t.optJSONObject("research");
            if (research != null) {
                // 只翻畫面看得到的乾淨卡片；來源清單不顯示也不翻
                String text = research.optString("card", research.optString("text", ""));
                if (!text.isEmpty()) tr.put("researchText", translateLong(t, text, name));
            }
            JSONArray turns = t.optJSONArray("turns");
            JSONArray tt = new JSONArray();
            for (int i = 0; turns != null && i < turns.length(); i++) {
                JSONObject x = turns.optJSONObject(i);
                tt.put(x == null ? "" : translateChunk(t, x.optString("text", ""), name));
            }
            tr.put("turns", tt);
            synchronized (t) {
                all.put(lang, tr);
                t.put("translations", all);
            }
            store.save(t);
            } finally {
                busy.set(false);
            }
        }
        out.put("translations", all);
        out.put("translation", tr);
        out.put("viewLang", lang);
        return out;
    }

    private String translateChunk(JSONObject t, String text, String target) throws Exception {
        if (text == null || text.trim().isEmpty()) return "";
        String sys = "你是專業翻譯。把使用者給的內容翻成" + target
                + "。保留原意、數字、專有名詞，以及 [網1]、[FM1] 這種來源編號；只輸出譯文，不要任何說明。";
        return ask(t, sys, text, "translate", 1800).text;
    }

    /** 長段落依空行切開逐段翻，避免超過單次輸出上限。 */
    private String translateLong(JSONObject t, String text, String langName) throws Exception {
        String[] paras = text.split("\n\n");
        StringBuilder out = new StringBuilder();
        StringBuilder buf = new StringBuilder();
        for (String p : paras) {
            if (buf.length() > 0 && buf.length() + p.length() > 700) {
                out.append(translateChunk(t, buf.toString(), langName)).append("\n\n");
                buf.setLength(0);
            }
            if (buf.length() > 0) buf.append("\n\n");
            buf.append(p);
        }
        if (buf.length() > 0) out.append(translateChunk(t, buf.toString(), langName));
        return out.toString().trim();
    }

    static {
        for (String[] p : PAIRS) S2T.put(p[0].charAt(0), p[1].charAt(0));
    }

    private static String normalize(String text) {
        if (text == null) return "";
        String s = text;
        for (String[] w : WORDS) s = s.replace(w[0], w[1]);
        StringBuilder sb = new StringBuilder(s.length());
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            Character t = S2T.get(c);
            sb.append(t == null ? c : t);
        }
        return sb.toString().trim();
    }
}

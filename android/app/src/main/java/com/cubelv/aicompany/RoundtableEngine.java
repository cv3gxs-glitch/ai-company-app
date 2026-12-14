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
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * 圓桌 V2：研究 → 獨立 → 交叉質疑 → 重評 → 裁決。
 * 跑在自己的背景執行緒，由 RoundtableService 撐住前景狀態，App 關掉也會跑完。
 *
 * 幾個刻意的設計，都是為了免費模型：
 * - 獨立輪看不到彼此的答案，避免附和。
 * - 交叉輪只餵別人的核心觀點摘要，省上下文。
 * - 每則固定九項，缺兩項以上退回重寫一次。
 * - 證據表、共同來源風險、停止判斷都用手寫規則算，不叫模型算。
 */
public class RoundtableEngine {

    private static final String TAG = "Roundtable";
    private static RoundtableEngine INSTANCE;

    public static synchronized RoundtableEngine get(Context ctx) {
        if (INSTANCE == null) INSTANCE = new RoundtableEngine(ctx.getApplicationContext());
        return INSTANCE;
    }

    private static final String BASE_RULE =
            "你是一場多 AI 圓桌討論的與會者。你的任務不是附和別人，是把話講清楚、講有依據。\n"
                    + "鐵律：\n"
                    + "- 只用資料卡裡的事實；卡上沒有的數字不要編，真的缺就寫「資料不足」。\n"
                    + "- 不准用「因人而異」「自行評估」帶過。\n"
                    + "- 一律繁體中文，不要簡體字。\n"
                    + "- 只輸出下面九項，不要前言，也不要結尾的客套。\n"
                    + "輸出格式（每一項一到兩句，整則 250 到 320 字）：\n"
                    + "1. 問題理解：\n2. 核心觀點：\n3. 事實依據：\n4. 推論邏輯：\n"
                    + "5. 其他可能解釋：\n6. 反方觀點：\n7. 風險與限制：\n8. 信心程度：\n9. 驗證方法：\n";

    private static final String[] ITEMS = {
            "問題理解", "核心觀點", "事實依據", "推論邏輯", "其他可能解釋",
            "反方觀點", "風險與限制", "信心程度", "驗證方法"
    };

    private final Context app;
    private final RoundtableStore store;
    private final Set<String> cancelled = Collections.synchronizedSet(new HashSet<String>());
    private final Map<String, Long> cooldown = new HashMap<>();
    private volatile boolean busy = false;
    private int cursor = 0;
    private String lastModel = "";
    private LocalLlm localLlm;

    private RoundtableEngine(Context ctx) {
        app = ctx;
        store = new RoundtableStore(ctx);
    }

    /* ============================================================ 任務建立 */

    public boolean isBusy() {
        return busy;
    }

    public String create(String topic, String mode, boolean web, boolean useLocal,
                         JSONArray models, String finmind, int maxRounds) throws Exception {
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
        if (busy) return;
        busy = true;
        cursor = 0;
        cooldown.clear();
        lastModel = "";
        new Thread(new Runnable() {
            @Override
            public void run() {
                try {
                    execute(id);
                } catch (Throwable e) {
                    Log.e(TAG, "roundtable crashed", e);
                } finally {
                    busy = false;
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
            boolean live = (busy || RoundtableService.isRunning())
                    && id.equals(RoundtableService.currentTaskId());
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
            boolean live = (busy || RoundtableService.isRunning())
                    && id.equals(RoundtableService.currentTaskId());
            if (!live) {
                t.put("state", "failed");
                t.put("step", "中斷");
                t.put("error", "App 在討論途中被關掉，這場沒有跑完。可以重新開始一次。");
                t.put("finishedAt", System.currentTimeMillis());
                store.save(t);
            }
        }
        return t;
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
        JSONObject t = store.load(id);
        if ("done".equals(t.optString("state"))) return;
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
                t.put("stopReason", "快速版：只做獨立分析後直接裁決");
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

        String symbol = findSymbol(topic);
        if (symbol.isEmpty() && !fm.isEmpty()) {
            try {
                symbol = RoundtableData.nameToId(fm, topic);
            } catch (Exception ignored) {
            }
        }
        r.symbol = symbol;

        // 1) 網路：先 DuckDuckGo，不足再用 Google 新聞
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
        if (!symbol.isEmpty()) {
            step(t, "抓行情與籌碼：" + symbol, 12);
            boolean ok = false;
            if (!fm.isEmpty()) {
                try {
                    finmindPack(r, fm, symbol);
                    ok = true;
                } catch (Exception e) {
                    addFact(r, "資料", "FinMind 這次抓不到（" + cut(e.getMessage(), 60) + "），改用 Yahoo 免費行情。",
                            "FinMind", RoundtableData.today());
                }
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
            card = ask(t, sys, user, "research");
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
        // 完整版（含來源與編號）只餵給各角色與主席核對，畫面不顯示
        r.text = r.card + "\n\n資料清單：\n" + factText;
        return r;
    }

    private void finmindPack(Research r, String token, String symbol) throws Exception {
        Calendar cal = Calendar.getInstance();
        cal.add(Calendar.DAY_OF_YEAR, -140);
        String start = new SimpleDateFormat("yyyy-MM-dd", Locale.TAIWAN).format(cal.getTime());

        JSONArray price = RoundtableData.finmind(token, "TaiwanStockPrice", symbol, start);
        if (price.length() == 0) throw new Exception("FinMind 沒有股價資料");
        List<Double> closes = new ArrayList<>();
        List<Double> vols = new ArrayList<>();
        String lastDate = "";
        for (int i = 0; i < price.length(); i++) {
            JSONObject row = price.optJSONObject(i);
            if (row == null) continue;
            closes.add(row.optDouble("close", 0));
            vols.add(row.optDouble("Trading_Volume", 0));
            lastDate = row.optString("date", lastDate);
        }
        int from60 = Math.max(0, closes.size() - 60);
        List<Double> c60 = closes.subList(from60, closes.size());
        int from20 = Math.max(0, c60.size() - 20);
        double hi = -Double.MAX_VALUE, lo = Double.MAX_VALUE;
        for (int i = from20; i < c60.size(); i++) {
            hi = Math.max(hi, c60.get(i));
            lo = Math.min(lo, c60.get(i));
        }
        addFact(r, "FM1", symbol + " 收盤 " + fmt2(last(c60)) + "（" + lastDate + "）；5 日均 "
                + fmt2(avg(c60, 5)) + "、20 日均 " + fmt2(avg(c60, 20)) + "；20 日區間 "
                + fmt2(lo) + "～" + fmt2(hi) + "；5 日均量 " + fmt0(avg(vols, 5) / 1000) + " 張。",
                "FinMind", lastDate);

        try {
            JSONArray inst = RoundtableData.finmind(token, "TaiwanStockInstitutionalInvestorsBuySell", symbol, start);
            double foreign5 = 0, foreign20 = 0, trust5 = 0, trust20 = 0;
            int n = inst.length();
            for (int i = 0; i < n; i++) {
                JSONObject row = inst.optJSONObject(i);
                if (row == null) continue;
                String name = row.optString("name", "");
                double net = row.optDouble("buy", 0) - row.optDouble("sell", 0);
                boolean f = name.contains("Foreign_Investor") || name.contains("Foreign_Dealer_Self");
                boolean tr = name.contains("Investment_Trust");
                int back = n - i;
                if (f) {
                    if (back <= 5) foreign5 += net;
                    foreign20 += net;
                }
                if (tr) {
                    if (back <= 5) trust5 += net;
                    trust20 += net;
                }
            }
            addFact(r, "FM2", "三大法人：外資近 5 日 " + fmt0(foreign5 / 1000) + " 張、近 20 日 "
                            + fmt0(foreign20 / 1000) + " 張；投信近 5 日 " + fmt0(trust5 / 1000)
                            + " 張、近 20 日 " + fmt0(trust20 / 1000) + " 張（買賣超）。",
                    "FinMind", RoundtableData.today());
        } catch (Exception ignored) {
        }

        try {
            JSONArray per = RoundtableData.finmind(token, "TaiwanStockPER", symbol, start);
            if (per.length() > 0) {
                JSONObject row = per.optJSONObject(per.length() - 1);
                if (row != null) {
                    addFact(r, "FM3", "估值：" + row.optString("date") + " 本益比 "
                                    + fmt2(row.optDouble("PER", 0)) + "、股價淨值比 "
                                    + fmt2(row.optDouble("PBR", 0)) + "、殖利率 "
                                    + fmt2(row.optDouble("dividend_yield", 0)) + "%。",
                            "FinMind", row.optString("date"));
                }
            }
        } catch (Exception ignored) {
        }

        try {
            JSONArray margin = RoundtableData.finmind(token, "TaiwanStockMarginPurchaseShortSale", symbol, start);
            if (margin.length() > 0) {
                JSONObject lastRow = margin.optJSONObject(margin.length() - 1);
                if (lastRow != null) {
                    double bal = lastRow.optDouble("MarginPurchaseTodayBalance", 0);
                    JSONObject prev = margin.optJSONObject(Math.max(0, margin.length() - 21));
                    double prevBal = prev == null ? bal : prev.optDouble("MarginPurchaseTodayBalance", bal);
                    addFact(r, "FM4", "融資餘額 " + fmt0(bal / 1000) + " 張，20 個交易日前 "
                                    + fmt0(prevBal / 1000) + " 張（" + (bal >= prevBal ? "增加" : "減少")
                                    + " " + fmt0(Math.abs(bal - prevBal) / 1000) + " 張）。",
                            "FinMind", lastRow.optString("date"));
                }
            }
        } catch (Exception ignored) {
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
        final String name;
        final String lens;

        Role(String name, String lens) {
            this.name = name;
            this.lens = lens;
        }
    }

    private List<Role> roles(JSONObject t) {
        String topic = t.optString("topic", "");
        String type = topicType(topic);
        List<Role> list = new ArrayList<>();
        list.add(new Role("依據", "只講事實、數據、來源與前提條件。每一個判斷都要指出它來自哪一條資料；沒有根據的地方直接說沒有根據。"));
        list.add(new Role("風險", "指出最可能出錯的地方、代價與不可逆的後果，並說清楚什麼情況下會變糟。優先找被忽略的下行風險。"));
        list.add(new Role("落地", "給出可以真的執行的下一步，要具體到明天就能做；同時說清楚什麼情況下不該做。"));
        boolean full = "full".equals(t.optString("mode", "full"));
        if (full) {
            Role sp = specialistRole(type);
            if (sp != null) list.add(sp);
        }
        try {
            meta(t).put("topicType", type);
            meta(t).put("specialist", specialistFor(type));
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
        return "";
    }

    private static Role specialistRole(String type) {
        if ("investment".equals(type)) {
            return new Role("籌碼與估值", "從籌碼與估值看：法人動向、融資增減、均線位置、本益比與殖利率。"
                    + "說明現在的價格是貴還是便宜，以及憑什麼這樣判斷；資料不足就直接說缺什麼。");
        }
        if ("legal".equals(type)) {
            return new Role("法條適用", "從法條適用看：可能涉及哪一條法律、構成要件是什麼、舉證責任在誰身上、時效多久。"
                    + "每一條都要寫出條號與依據；沒把握就標「需要法扶或律師確認」。");
        }
        if ("marketing".equals(type)) {
            return new Role("受眾與訊息", "從受眾與訊息看：這是要給誰看的、他們的痛點是什麼、訊息該用什麼切入點、走哪個渠道。"
                    + "要具體到一句可以直接用的文案或做法。");
        }
        if ("product".equals(type)) {
            return new Role("使用者需求", "從使用者需求看：誰會用、什麼情境下用、現在的替代方案是什麼、哪裡最痛。"
                    + "優先講使用者體驗與取捨，不要講功能清單。");
        }
        if ("tech".equals(type)) {
            return new Role("可行性與成本", "從可行性與成本看：技術上做不做得成、代價多少、維護成本、失敗的話怎麼退。"
                    + "能給出替代方案就給。");
        }
        return null;
    }

    private static String topicType(String q) {
        if (has(q, "股票", "股價", "買進", "賣出", "台積", "大盤", "ETF", "投資", "持股",
                "財報", "營收", "法人", "技術面", "進場", "停損", "殖利率", "本益比", "台股", "美股")) {
            return "investment";
        }
        if (has(q, "法律", "法條", "提告", "合約", "罰", "勞基", "判決", "賠償", "侵權", "繼承")) {
            return "legal";
        }
        if (has(q, "行銷", "受眾", "文案", "廣告", "品牌", "貼文", "轉換率", "曝光")) {
            return "marketing";
        }
        if (has(q, "產品", "功能", "使用者", "需求", "介面", "App", "網站", "服務流程")) {
            return "product";
        }
        if (has(q, "技術", "架構", "程式", "效能", "系統", "API", "伺服器", "資料庫")) {
            return "tech";
        }
        return "general";
    }

    private static boolean has(String q, String... words) {
        for (String w : words) if (q.contains(w)) return true;
        return false;
    }

    /* ============================================================ 各階段 */

    private void independent(JSONObject t, List<Role> roles, String card) throws Exception {
        String topic = t.optString("topic", "");
        for (int i = 0; i < roles.size(); i++) {
            Role role = roles.get(i);
            step(t, "獨立分析：" + role.name, 22 + (int) (12.0 * i / roles.size()));
            String sys = BASE_RULE + "\n你負責的角度：" + role.lens;
            String user = "題目：" + topic + "\n\n共同資訊卡：\n" + card
                    + "\n\n其他與會者這一輪看不到你的發言，請完整寫出你的判斷。";
            String text = askNine(t, sys, user);
            addTurn(t, "independent", role.name, text);
        }
    }

    private void debate(JSONObject t, List<Role> roles) throws Exception {
        String topic = t.optString("topic", "");
        Map<String, String> core = lastCore(t);
        for (int i = 0; i < roles.size(); i++) {
            Role role = roles.get(i);
            step(t, "交叉質疑：" + role.name, 42);
            StringBuilder others = new StringBuilder();
            for (Map.Entry<String, String> e : core.entrySet()) {
                if (e.getKey().equals(role.name)) continue;
                others.append("【").append(e.getKey()).append("】").append(cut(e.getValue(), 120)).append("\n");
            }
            String sys = BASE_RULE + "\n你負責的角度：" + role.lens
                    + "\n現在是交叉質疑：不要重複你自己的發言，針對別人的論點找漏洞、反例與被忽略的風險。";
            String user = "題目：" + topic + "\n\n你的原始核心觀點：\n" + cut(core.get(role.name), 160)
                    + "\n\n其他人的核心觀點：\n" + others
                    + "\n請至少指名回應兩個人的具體句子：同意哪一點、反對哪一點、憑什麼。";
            String text = askNine(t, sys, user);
            addTurn(t, "debate", role.name, text);
        }
    }

    /** 回傳「這一輪有沒有人改變結論」；沒有任何改變就該停。 */
    private boolean reevaluate(JSONObject t, List<Role> roles) throws Exception {
        String topic = t.optString("topic", "");
        Map<String, String> core = lastCore(t);
        boolean changed = false;
        for (int i = 0; i < roles.size(); i++) {
            Role role = roles.get(i);
            step(t, "重新評估：" + role.name, 52);
            StringBuilder others = new StringBuilder();
            for (Map.Entry<String, String> e : core.entrySet()) {
                if (e.getKey().equals(role.name)) continue;
                others.append("【").append(e.getKey()).append("】").append(cut(e.getValue(), 120)).append("\n");
            }
            String sys = BASE_RULE + "\n你負責的角度：" + role.lens
                    + "\n現在是重新評估。不准只寫「同意以上」。";
            String user = "題目：" + topic + "\n\n你上一輪的核心觀點：\n" + cut(core.get(role.name), 160)
                    + "\n\n其他人的質疑：\n" + others
                    + "\n請回答：你有沒有改變結論？改變了就寫改了什麼、為什麼；沒改就寫為什麼這些質疑不成立。"
                    + "\n如果你認為還需要查一個具體的數字或消息才能定案，寫在「驗證方法」裡。";
            String text = askNine(t, sys, user);
            addTurn(t, "reevaluate", role.name, text);
            String low = text;
            if (low.contains("改變") || low.contains("修正") || low.contains("調整")
                    || low.contains("改為") || low.contains("不再") || low.contains("撤回")) {
                changed = true;
            }
        }
        return changed;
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
                + "\n\n證據整理：\n" + evidence;
        String sysAE = "你是這場圓桌的主席。根據資料卡、各角色最終發言與證據整理，寫最終報告的前五段。\n"
                + "只寫下面五段，標題照抄、依序輸出，不要寫 F、G、H：\n"
                + "A. 已確認事實\nB. 共同觀點\nC. 分歧\nD. 尚未解決的問題\nE. 主要風險與不確定性\n"
                + "規則：\n"
                + "- 資料卡沒有的數字不要寫；需要的話寫「缺這個數字」。\n"
                + "- C 段要寫出誰跟誰不同、不同在哪一句。\n"
                + "- 每一段至少 120 字，A~E 合計至少 500 字。\n"
                + "- 一律繁體中文，不要簡體字，不要前言與結尾客套。";
        String sysFH = "你是這場圓桌的主席，正在延續同一份最終報告。這次只寫最後三段。\n"
                + "只寫下面三段，標題照抄、依序輸出，前面的段不要再重寫：\n"
                + "F. 綜合結論\nG. 建議採取的行動\nH. 後續驗證方式\n"
                + "規則：\n"
                + "- F 段要講清楚選這個結論、不選另一個的理由。\n"
                + "- G 段要寫誰、什麼時候、做到什麼程度。\n"
                + "- H 段要寫去哪裡查什麼、什麼結果算推翻這個結論。\n"
                + "- F 段至少 150 字，G 段至少 150 字，H 段至少 100 字。\n"
                + "- 一律繁體中文，不要簡體字。";
        String problem = "";
        for (int attempt = 1; attempt <= 3; attempt++) {
            try {
                checkCancel(t.optString("id"));
                String fix = attempt == 1 ? "" : "\n\n上一版不合格：" + problem
                        + "。請補齊八段並寫長：每一段至少 120 字，全文至少 800 字。";
                String ae = askStrong(t, sysAE, base + fix, "verdict", 2600);
                String fh = askStrong(t, sysFH, base + fix
                        + "\n\n前面已寫好的段落（不要重複，只要接著寫 F、G、H）：\n" + cut(ae, 1600), "verdict", 1800);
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
    private String askStrong(JSONObject t, String sys, String user, String stage, int maxTokens) throws Exception {
        JSONArray models = t.optJSONArray("models");
        if (models == null || models.length() == 0) throw new Exception("沒有可用的模型，先到設定填金鑰");
        int n = models.length();
        Exception last = null;
        long deadline = System.currentTimeMillis() + 90000;
        while (System.currentTimeMillis() < deadline) {
            checkCancel(t.optString("id"));
            for (int i = 0; i < n; i++) {
                JSONObject m = models.getJSONObject(i);
                String key = m.optString("id", "");
                Long cool = cooldown.get(key);
                if (cool != null && cool > System.currentTimeMillis()) continue;
                String label = m.optString("label", m.optString("model", "模型"));
                try {
                    String out;
                    if ("local".equals(m.optString("provider"))) {
                        out = localChat(sys, user);
                        label = "地端 " + m.optString("model", "Gemma");
                    } else {
                        out = httpChat(m, sys, user, maxTokens);
                    }
                    if (out == null || out.trim().isEmpty()) throw new Exception("空回覆");
                    lastModel = label;
                    JSONObject meta = meta(t);
                    meta.put("calls", meta.optInt("calls") + 1);
                    save(t);
                    Thread.sleep(700);
                    return normalize(out);
                } catch (Cancelled c) {
                    throw c;
                } catch (Exception e) {
                    last = e;
                    cooldown.put(key, System.currentTimeMillis() + 60000);
                    logSwap(t, stage, label, e);
                }
            }
            long soonest = Long.MAX_VALUE;
            for (int i = 0; i < n; i++) {
                Long cool = cooldown.get(models.getJSONObject(i).optString("id", ""));
                if (cool != null) soonest = Math.min(soonest, cool);
            }
            long wait = soonest == Long.MAX_VALUE ? 5000 : Math.max(1500, soonest - System.currentTimeMillis() + 500);
            Thread.sleep(Math.min(wait, 30000));
        }
        throw last == null ? new Exception("所有模型都在冷卻，裁決沒能完成") : last;
    }

    private void logSwap(JSONObject t, String stage, String label, Exception e) {
        try {
            JSONObject meta = meta(t);
            meta.put("swaps", meta.optInt("swaps") + 1);
            JSONArray log = meta.optJSONArray("swapLog");
            if (log == null) log = new JSONArray();
            JSONObject row = new JSONObject();
            row.put("at", System.currentTimeMillis());
            row.put("stage", stage);
            row.put("model", label);
            row.put("error", cut(e.getMessage(), 120));
            log.put(row);
            meta.put("swapLog", log);
        } catch (Exception ignored) {
        }
    }

    /** 只重寫主席裁決：各角色發言不動，適合裁決太短或失敗時重跑 */
    public JSONObject rewriteVerdict(String id) throws Exception {
        if (busy) throw new Exception("討論還在進行中，結束後再重寫裁決");
        JSONObject t = store.load(id);
        if (t == null) throw new Exception("找不到這場討論");
        if (!terminal(t.optString("state", ""))) throw new Exception("這場還沒跑完，等它結束再重寫");
        JSONObject research = t.optJSONObject("research");
        String card = research == null ? "" : research.optString("card", research.optString("text", ""));
        String evidence = t.optString("evidence", "");
        String report = verdict(t, card, evidence);
        t.put("verdict", report);
        t.put("finishedAt", System.currentTimeMillis());
        save(t);
        emit(t);
        return t;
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
        return sb.toString();
    }

    /* ============================================================ 模型呼叫（輪替＋自動換顆） */

    private String ask(JSONObject t, String sys, String user, String stage) throws Exception {
        return ask(t, sys, user, stage, 1100);
    }

    private String ask(JSONObject t, String sys, String user, String stage, int maxTokens) throws Exception {
        JSONArray models = t.optJSONArray("models");
        if (models == null || models.length() == 0) throw new Exception("沒有可用的模型，先到設定填金鑰");
        int n = models.length();
        int attempts = 0;
        Exception last = null;
        while (attempts < n * 2) {
            checkCancel(t.optString("id"));
            JSONObject m = models.getJSONObject(cursor % n);
            cursor++;
            String key = m.optString("id", "");
            Long cool = cooldown.get(key);
            if (cool != null && cool > System.currentTimeMillis()) {
                attempts++;
                continue;
            }
            String label = m.optString("label", m.optString("model", "模型"));
            try {
                String out;
                if ("local".equals(m.optString("provider"))) {
                    out = localChat(sys, user);
                    label = "地端 " + m.optString("model", "Gemma");
                } else {
                    out = httpChat(m, sys, user, maxTokens);
                }
                if (out == null || out.trim().isEmpty()) throw new Exception("空回覆");
                lastModel = label;
                JSONObject meta = meta(t);
                meta.put("calls", meta.optInt("calls") + 1);
                save(t);
                // 免費額度通常一分鐘幾十次；每兩次呼叫之間喘一下，避免 429
                Thread.sleep(700);
                return normalize(out);
            } catch (Cancelled c) {
                throw c;
            } catch (Exception e) {
                last = e;
                cooldown.put(key, System.currentTimeMillis() + 60000);
                try {
                    JSONObject meta = meta(t);
                    meta.put("swaps", meta.optInt("swaps") + 1);
                    JSONArray log = meta.optJSONArray("swapLog");
                    if (log == null) log = new JSONArray();
                    JSONObject row = new JSONObject();
                    row.put("at", System.currentTimeMillis());
                    row.put("stage", stage);
                    row.put("model", label);
                    row.put("error", cut(e.getMessage(), 120));
                    log.put(row);
                    meta.put("swapLog", log);
                } catch (Exception ignored) {
                }
                attempts++;
            }
        }
        throw last == null ? new Exception("所有模型都失敗了") : last;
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

    private String localChat(String sys, String user) throws Exception {
        File dir = new File(app.getFilesDir(), "models");
        File model = new File(dir, "gemma-4-E2B-it.litertlm");
        if (!model.exists()) throw new Exception("地端模型還沒下載");
        if (localLlm == null) localLlm = new LocalLlm();
        localLlm.prepare(model.getAbsolutePath(), dir.getAbsolutePath(), sys, 4096);
        LocalLlm.Out out = localLlm.chat(user, null, null);
        if (out.getText() == null || out.getText().trim().isEmpty()) throw new Exception("地端模型沒有回話");
        return out.getText();
    }

    /* ============================================================ 九項格式 */

    private String askNine(JSONObject t, String sys, String user) throws Exception {
        String out = ask(t, sys, user, t.optString("state", ""));
        if (looksLikeEcho(out)) {
            out = ask(t, sys, user + "\n\n（上一次你把指令複述出來了，請直接寫你的九項分析。）", t.optString("state", ""));
        }
        List<String> missing = missingItems(out);
        if (missing.size() >= 2) {
            String again = ask(t, sys, user + "\n\n上一次缺了：" + join(missing)
                    + "。請重寫，九項都要有，每項最多兩句。", t.optString("state", ""));
            if (!looksLikeEcho(again) && missingItems(again).size() < missing.size()) out = again;
        }
        List<String> still = missingItems(out);
        if (still.size() >= 2) out = out + "\n（格式不全：缺 " + join(still) + "）";
        return out;
    }

    private static List<String> missingItems(String text) {
        List<String> missing = new ArrayList<>();
        for (String item : ITEMS) {
            if (!text.contains(item)) missing.add(item);
        }
        return missing;
    }

    private static boolean looksLikeEcho(String text) {
        if (text == null) return true;
        int hits = 0;
        if (text.contains("你是一場多 AI 圓桌")) hits++;
        if (text.contains("輸出格式（每一項")) hits++;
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
        int end = rest.indexOf("事實依據");
        if (end < 0) end = Math.min(rest.length(), 160);
        return cut(rest.substring(0, end).trim(), 160);
    }

    /* ============================================================ 存檔與進度 */

    private void step(JSONObject t, String text, int pct) throws Exception {
        t.put("step", text);
        t.put("progress", pct);
        t.put("state", currentState(t));
        save(t);
        emit(t);
        RoundtableService.update(app, text, pct);
    }

    private static String currentState(JSONObject t) {
        String s = t.optString("state", "research");
        return s;
    }

    private void addTurn(JSONObject t, String stage, String role, String text) throws Exception {
        JSONArray turns = t.optJSONArray("turns");
        if (turns == null) turns = new JSONArray();
        JSONObject row = new JSONObject();
        row.put("stage", stage);
        row.put("role", role);
        row.put("text", text);
        row.put("model", lastModel);
        row.put("at", System.currentTimeMillis());
        turns.put(row);
        t.put("turns", turns);
        save(t);
        emit(t);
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
        try {
            store.save(t);
        } catch (Exception e) {
            Log.e(TAG, "save failed", e);
        }
    }

    private void emit(JSONObject t) {
        try {
            LocalModelPlugin.emitRoundtable(t);
        } catch (Throwable ignored) {
        }
    }

    private void checkCancel(String id) throws Cancelled {
        if (cancelled.contains(id)) throw new Cancelled();
    }

    private static class Cancelled extends Exception {
    }

    /* ============================================================ 雜項 */

    private static String findSymbol(String topic) {
        Matcher m = Pattern.compile("(?<!\\d)([1-9]\\d{3})(?!\\d)").matcher(topic);
        while (m.find()) {
            int v = Integer.parseInt(m.group(1));
            // 排除年份與常見非股票數字
            if (v >= 1900 && v <= 2099) continue;
            return m.group(1);
        }
        return "";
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
        if (busy) throw new Exception("討論還在進行中，結束後再切換語言");
        JSONObject tr = all.optJSONObject(lang);
        if (tr == null) {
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
            all.put(lang, tr);
            t.put("translations", all);
            store.save(t);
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
        return ask(t, sys, text, "translate", 1800);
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

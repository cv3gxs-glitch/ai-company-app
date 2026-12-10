package com.cubelv.aicompany;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.graphics.Color;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.util.Base64;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;

import androidx.core.content.FileProvider;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * 三個網路 AI 的網頁版視窗。
 *
 * 每個站一個 WebView，使用者在裡面登入；送出時把同一句話填進輸入框、按下送出，
 * 再從畫面把最新回答讀回來。三家可以同時送，也可以只送目前這一家。
 *
 * 送出時三個視窗一定要「可見」——被隱藏的 WebView，Android 會把裡面的 JS 節流，
 * 回答不會跑也讀不到。所以上面蓋一層不透明的處理中畫面，底下照樣在跑。
 */
@CapacitorPlugin(name = "WebAI")
public class WebAIPlugin extends Plugin {

    /** 一般 Chrome 手機版的識別碼：帶 wv 的話 Google 會擋登入 */
    private static final String UA =
            "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 "
                    + "(KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";

    private static final String[] SITES = {"chatgpt", "gemini", "deepseek"};
    private static final long POLL_MS = 1500L;
    private static final long TIMEOUT_MS = 180000L;
    private static final int MAX_POLLS = 120;
    private static final int RESEND_AFTER_POLLS = 6;

    private final Map<String, WebView> views = new HashMap<>();
    private final Map<String, Boolean> pageReady = new HashMap<>();
    private final Handler ui = new Handler(Looper.getMainLooper());

    private FrameLayout container;
    private LinearLayout webHolder;
    private TextView titleView;

    private FrameLayout overlay;
    private final Map<String, TextView> ovRows = new HashMap<>();
    private TextView ovSub;

    private String shown = "chatgpt";
    private AskState askState;

    private Uri attachUri;
    private String attachName = "";

    private static class AskState {
        final String rid;
        final int total;
        final Set<String> finished = new HashSet<>();

        AskState(String rid, int total) {
            this.rid = rid;
            this.total = total;
        }
    }

    // ---------------------------------------------------------------- 站點設定

    private String urlOf(String site) {
        if ("gemini".equals(site)) return "https://gemini.google.com/app";
        if ("deepseek".equals(site)) return "https://chat.deepseek.com/";
        return "https://chatgpt.com/";
    }

    private String labelOf(String site) {
        if ("gemini".equals(site)) return "Gemini";
        if ("deepseek".equals(site)) return "DeepSeek";
        return "ChatGPT";
    }

    private String stateText(String state) {
        if ("queued".equals(state)) return "排隊中…";
        if ("running".equals(state)) return "正在輸入…";
        if ("sent".equals(state)) return "已送出，等回答…";
        if ("done".equals(state)) return "完成";
        if ("error".equals(state)) return "沒有完成";
        return "";
    }

    // ---------------------------------------------------------------- 版面

    private int dp(int v) {
        return (int) (v * getActivity().getResources().getDisplayMetrics().density + 0.5f);
    }

    private int statusBarHeight(Activity act) {
        int id = act.getResources().getIdentifier("status_bar_height", "dimen", "android");
        return id > 0 ? act.getResources().getDimensionPixelSize(id) : dp(24);
    }

    private void ensureContainer() {
        if (container != null) return;
        Activity act = getActivity();
        ViewGroup root = act.findViewById(android.R.id.content);

        container = new FrameLayout(act);
        container.setBackgroundColor(Color.WHITE);
        container.setLayoutParams(new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        container.setVisibility(View.GONE);

        LinearLayout col = new LinearLayout(act);
        col.setOrientation(LinearLayout.VERTICAL);
        col.setLayoutParams(new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        col.setBackgroundColor(Color.WHITE);

        LinearLayout bar = new LinearLayout(act);
        bar.setOrientation(LinearLayout.HORIZONTAL);
        bar.setGravity(Gravity.CENTER_VERTICAL);
        bar.setBackgroundColor(Color.parseColor("#15151A"));
        int pad = dp(10);
        // App 本身已經讓開狀態列了，這裡只要一行文字的高度
        bar.setPadding(pad, dp(4), pad, dp(4));

        Button done = new Button(act);
        done.setText("完成");
        done.setAllCaps(false);
        done.setTextColor(Color.WHITE);
        done.setTextSize(14f);
        done.setBackgroundColor(Color.TRANSPARENT);
        done.setPadding(dp(4), 0, dp(10), 0);
        done.setMinWidth(0);
        done.setMinimumWidth(0);
        done.setMinHeight(0);
        done.setMinimumHeight(0);
        done.setOnClickListener(v -> {
            if (container != null) container.setVisibility(View.GONE);
            CookieManager.getInstance().flush();
            JSObject o = new JSObject();
            o.put("closed", true);
            notifyListeners("ui", o);
        });
        bar.addView(done, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, dp(32)));

        titleView = new TextView(act);
        titleView.setText("");
        titleView.setTextColor(Color.WHITE);
        titleView.setTextSize(14f);
        titleView.setGravity(Gravity.CENTER_VERTICAL);
        bar.addView(titleView, new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        Button reload = new Button(act);
        reload.setText("重新載入");
        reload.setAllCaps(false);
        reload.setTextColor(Color.parseColor("#B9C6FF"));
        reload.setTextSize(13f);
        reload.setBackgroundColor(Color.TRANSPARENT);
        reload.setPadding(dp(6), 0, dp(2), 0);
        reload.setMinWidth(0);
        reload.setMinimumWidth(0);
        reload.setMinHeight(0);
        reload.setMinimumHeight(0);
        reload.setOnClickListener(v -> {
            WebView wv = views.get(shown);
            if (wv != null) {
                pageReady.put(shown, false);
                wv.loadUrl(urlOf(shown));
            }
        });
        bar.addView(reload, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, dp(32)));

        webHolder = new LinearLayout(act);
        webHolder.setOrientation(LinearLayout.VERTICAL);
        webHolder.setLayoutParams(new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));

        col.addView(bar);
        col.addView(webHolder);

        overlay = buildOverlay(act);

        container.addView(col);
        container.addView(overlay);
        root.addView(container);
    }

    /** 送出時蓋在網頁上面的處理中畫面：看不到三個網頁擠在一起，只看到進度 */
    private FrameLayout buildOverlay(Activity act) {
        FrameLayout ov = new FrameLayout(act);
        ov.setBackgroundColor(Color.parseColor("#0F0F12"));
        ov.setVisibility(View.GONE);
        ov.setLayoutParams(new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        LinearLayout box = new LinearLayout(act);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setGravity(Gravity.CENTER);
        FrameLayout.LayoutParams boxLp = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        boxLp.gravity = Gravity.CENTER;
        boxLp.leftMargin = dp(28);
        boxLp.rightMargin = dp(28);
        box.setLayoutParams(boxLp);

        TextView title = new TextView(act);
        title.setText("正在發送");
        title.setTextColor(Color.WHITE);
        title.setTextSize(20f);
        title.setGravity(Gravity.CENTER);
        box.addView(title);

        ovSub = new TextView(act);
        ovSub.setText("三家同時跑，好了會自動收起");
        ovSub.setTextColor(Color.parseColor("#8A8A96"));
        ovSub.setTextSize(13f);
        ovSub.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams subLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        subLp.topMargin = dp(8);
        box.addView(ovSub, subLp);

        for (String s : SITES) {
            TextView row = new TextView(act);
            row.setText(labelOf(s) + " · 排隊中…");
            row.setTextColor(Color.parseColor("#C9C9D4"));
            row.setTextSize(15f);
            row.setGravity(Gravity.CENTER);
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            lp.topMargin = dp(14);
            box.addView(row, lp);
            ovRows.put(s, row);
        }

        ov.addView(box);
        return ov;
    }

    private void layoutViews(boolean multi) {
        for (String s : SITES) {
            WebView wv = views.get(s);
            if (wv == null) continue;
            boolean show = multi || s.equals(shown);
            wv.setVisibility(show ? View.VISIBLE : View.GONE);
        }
    }

    private void attach(String site) {
        ensureContainer();
        for (String s : SITES) ensureView(s);
        shown = site;
        if (titleView != null) titleView.setText(labelOf(site));
        layoutViews(false);
    }

    // ---------------------------------------------------------------- WebView

    @SuppressLint("SetJavaScriptEnabled")
    private WebView createView(final String site) {
        Activity act = getActivity();
        WebView wv = new WebView(act);
        WebSettings s = wv.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setUseWideViewPort(true);
        s.setLoadWithOverviewMode(true);
        s.setSupportZoom(false);
        s.setBuiltInZoomControls(false);
        s.setDisplayZoomControls(false);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setUserAgentString(UA);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE);
        s.setCacheMode(WebSettings.LOAD_DEFAULT);

        CookieManager cm = CookieManager.getInstance();
        cm.setAcceptCookie(true);
        cm.setAcceptThirdPartyCookies(wv, true);

        wv.setLayoutParams(new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));
        wv.setBackgroundColor(Color.WHITE);
        wv.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return false;
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                pageReady.put(site, true);
            }
        });
        wv.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView webView, ValueCallback<Uri[]> callback,
                                             FileChooserParams params) {
                // 我們自己有準備好的附件就直接餵給網站；沒有就交回系統處理，
                // 讓使用者照平常那樣在網頁裡自己選檔。
                if (attachUri != null) {
                    callback.onReceiveValue(new Uri[]{ attachUri });
                    return true;
                }
                return false;
            }
        });
        return wv;
    }

    private WebView ensureView(String site) {
        WebView wv = views.get(site);
        if (wv != null) return wv;
        ensureContainer();
        wv = createView(site);
        views.put(site, wv);
        pageReady.put(site, false);
        webHolder.addView(wv);
        wv.loadUrl(urlOf(site));
        return wv;
    }

    // ---------------------------------------------------------------- 前端方法

    @PluginMethod
    public void prepare(PluginCall call) {
        final String site = call.getString("site", "chatgpt");
        getActivity().runOnUiThread(() -> ensureView(site));
        call.resolve();
    }

    @PluginMethod
    public void show(PluginCall call) {
        final String site = call.getString("site", "chatgpt");
        getActivity().runOnUiThread(() -> {
            attach(site);
            if (overlay != null) overlay.setVisibility(View.GONE);
            container.setVisibility(View.VISIBLE);
        });
        call.resolve();
    }

    @PluginMethod
    public void hide(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            if (container != null) container.setVisibility(View.GONE);
            CookieManager.getInstance().flush();
        });
        call.resolve();
    }

    @PluginMethod
    public void reset(PluginCall call) {
        final String site = call.getString("site", "chatgpt");
        getActivity().runOnUiThread(() -> {
            WebView wv = ensureView(site);
            pageReady.put(site, false);
            wv.loadUrl(urlOf(site));
        });
        call.resolve();
    }

    /** 清除三家網站的登入狀態（換帳號用） */
    @PluginMethod
    public void logout(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            CookieManager cm = CookieManager.getInstance();
            cm.removeAllCookies(null);
            cm.flush();
            for (String s : SITES) {
                WebView wv = views.get(s);
                if (wv != null) {
                    pageReady.put(s, false);
                    wv.loadUrl(urlOf(s));
                }
            }
        });
        call.resolve();
    }

    /** 三家目前的網址與載入狀態，設定頁用來顯示「已登入／未登入」 */
    @PluginMethod
    public void state(PluginCall call) {
        final JSObject out = new JSObject();
        getActivity().runOnUiThread(() -> {
            JSObject list = new JSObject();
            for (String s : SITES) {
                WebView wv = views.get(s);
                JSObject it = new JSObject();
                String url = wv == null ? "" : String.valueOf(wv.getUrl());
                it.put("url", url);
                it.put("ready", Boolean.TRUE.equals(pageReady.get(s)));
                it.put("loggedIn", url != null && !url.isEmpty()
                        && !url.contains("login") && !url.contains("accounts.google.com/signin"));
                list.put(s, it);
            }
            out.put("sites", list);
            call.resolve(out);
        });
    }

    /** 準備要附給網站的檔案（前端讀好 base64 傳進來） */
    @PluginMethod
    public void setAttachment(PluginCall call) {
        final String name = call.getString("name", "attach");
        final String b64 = call.getString("base64", "");
        if (b64 == null || b64.isEmpty()) {
            call.reject("沒有檔案內容");
            return;
        }
        try {
            byte[] bytes = Base64.decode(b64, Base64.DEFAULT);
            File dir = new File(getActivity().getCacheDir(), "attach");
            if (!dir.exists() && !dir.mkdirs()) throw new RuntimeException("建立資料夾失敗");
            File f = new File(dir, name.replaceAll("[^A-Za-z0-9._-]", "_"));
            FileOutputStream fos = new FileOutputStream(f);
            fos.write(bytes);
            fos.close();
            attachUri = FileProvider.getUriForFile(
                    getActivity(), getActivity().getPackageName() + ".fileprovider", f);
            attachName = name;
            JSObject o = new JSObject();
            o.put("ok", true);
            o.put("name", attachName);
            call.resolve(o);
        } catch (Exception e) {
            call.reject("檔案存不下來：" + e.getMessage());
        }
    }

    @PluginMethod
    public void clearAttachment(PluginCall call) {
        attachUri = null;
        attachName = "";
        call.resolve();
    }

    /**
     * 送出：only 有值就只送那一家，空白就三家一起送。
     */
    @PluginMethod
    public void ask(PluginCall call) {
        final String text = call.getString("text", "");
        final String rid = call.getString("requestId", String.valueOf(System.currentTimeMillis()));
        final String only = call.getString("only", "");
        final boolean forceSingle = Boolean.TRUE.equals(call.getBoolean("forceSingle", false));
        final boolean image = Boolean.TRUE.equals(call.getBoolean("image", false));
        if (text == null || text.trim().isEmpty()) {
            call.reject("沒有內容");
            return;
        }
        final List<String> targets = new ArrayList<>();
        if (forceSingle) {
            // 生圖、附檔這類「網站自己的功能」一律只作用在目前這一家
            String t = (only != null && !only.isEmpty() && Arrays.asList(SITES).contains(only)) ? only : shown;
            targets.add(t);
        } else if (only != null && !only.isEmpty() && Arrays.asList(SITES).contains(only)) {
            targets.add(only);
        } else {
            targets.addAll(Arrays.asList(SITES));
        }

        getActivity().runOnUiThread(() -> {
            ensureContainer();
            askState = new AskState(rid, targets.size());
            for (String s : SITES) {
                TextView row = ovRows.get(s);
                if (row != null) {
                    row.setVisibility(targets.contains(s) ? View.VISIBLE : View.GONE);
                    row.setText(labelOf(s) + " · 排隊中…");
                }
            }
            attach(targets.get(0));
            layoutViews(targets.size() > 1);
            if (titleView != null) titleView.setText(targets.size() > 1 ? "三家同時送出" : labelOf(targets.get(0)));
            if (ovSub != null) {
                ovSub.setText(targets.size() > 1
                        ? "三家同時跑，好了會自動收起"
                        : "只送給 " + labelOf(targets.get(0)) + "，好了會自動收起");
            }
            if (overlay != null) overlay.setVisibility(View.VISIBLE);
            container.setVisibility(View.VISIBLE);
            for (String site : targets) {
                // ChatGPT 的編輯器不接受程式塞字，改用它支援的網址直接帶問題過去；
                // 有附件時才退回填字流程（網址帶不了檔案）
                if ("chatgpt".equals(site) && attachUri == null) {
                    startAskByUrl(site, text, rid);
                } else {
                    startAsk(site, text, rid, image);
                }
            }
        });
        JSObject o = new JSObject();
        o.put("started", true);
        o.put("count", targets.size());
        call.resolve(o);
    }

    /** 回報這家現在停在哪、輸入框與送出鍵找不找得到，用來看它卡在哪一步 */
    @PluginMethod
    public void diagnose(PluginCall call) {
        final String site = call.getString("site", "chatgpt");
        getActivity().runOnUiThread(() -> {
            final WebView wv = ensureView(site);
            String js = "(function(){try{"
                    + "var qs=" + inputSelectors(site) + ";var inputs=0;"
                    + "for(var i=0;i<qs.length;i++){inputs+=document.querySelectorAll(qs[i]).length;}"
                    + "var named=[];var all=document.querySelectorAll('button,[role=\"button\"]');"
                    + "for(var j=0;j<all.length;j++){var a=all[j].getAttribute('aria-label')||'';"
                    + "var d=all[j].getAttribute('data-testid')||'';"
                    + "if(a||d){named.push((a||d).slice(0,24));}if(named.length>=10)break;}"
                    + "var rs=" + readSelectors(site) + ";var msgs=0;"
                    + "for(var k=0;k<rs.length;k++){var c=document.querySelectorAll(rs[k]).length;if(c>0){msgs=c;break;}}"
                    + "return JSON.stringify({url:location.href,title:document.title,"
                    + "inputs:inputs,msgs:msgs,buttons:named,ready:document.readyState});"
                    + "}catch(e){return JSON.stringify({err:String(e)});}})()";
            wv.evaluateJavascript(js, raw -> {
                JSObject o = new JSObject();
                o.put("site", site);
                o.put("raw", unquote(raw));
                call.resolve(o);
            });
        });
    }

    // ---------------------------------------------------------------- 送出流程

    /** ChatGPT 專用：用它自己的 ?q= 網址，等於開一個新對話並自動送出，不需要模擬輸入 */
    private void startAskByUrl(final String site, final String text, final String rid) {
        final WebView wv = ensureView(site);
        notifyState(rid, site, "running", "");
        try {
            String url = urlOf(site) + "?q=" + java.net.URLEncoder.encode(text, "UTF-8");
            pageReady.put(site, false);
            wv.loadUrl(url);
        } catch (Exception e) {
            notifyState(rid, site, "error", "打不開：" + e.getMessage());
            markFinished(site);
            return;
        }
        ui.postDelayed(new Runnable() {
            int tries = 0;
            boolean sentState = false;

            @Override
            public void run() {
                if (Boolean.TRUE.equals(pageReady.get(site))) {
                    if (!sentState) {
                        sentState = true;
                        notifyState(rid, site, "sent", "");
                    }
                    if (tries++ >= 6) {
                        poll(site, wv, rid, "", 0, System.currentTimeMillis(), 0, 0, 0, false);
                        return;
                    }
                } else if (tries++ > 60) {
                    notifyState(rid, site, "error", "頁面一直沒載入完成");
                    markFinished(site);
                    return;
                }
                ui.postDelayed(this, 500);
            }
        }, 900);
    }

    private void startAsk(final String site, final String text, final String rid, final boolean image) {
        final WebView wv = ensureView(site);
        if (Boolean.TRUE.equals(pageReady.get(site))) {
            beforeFill(site, wv, text, rid, image);
            return;
        }
        ui.postDelayed(new Runnable() {
            int tries = 0;

            @Override
            public void run() {
                if (Boolean.TRUE.equals(pageReady.get(site))) {
                    beforeFill(site, wv, text, rid, image);
                } else if (tries++ > 60) {
                    notifyState(rid, site, "error", "頁面載入逾時，請按「開啟」看看");
                    markFinished(site);
                } else {
                    ui.postDelayed(this, 500);
                }
            }
        }, 600);
    }

    /**
     * 生圖：不點它任何選單，直接把要求送出去（亂點選單反而會打亂流程）。
     * 附件：直接點頁面上那個選檔案的元素，比在選單裡找上傳項目可靠得多。
     */
    private void beforeFill(final String site, final WebView wv, final String text,
                            final String rid, final boolean image) {
        if (image || attachUri == null) {
            doFill(site, wv, text, rid);
            return;
        }
        wv.evaluateJavascript(fileInputJs(), r0 -> {
            final String res = unquote(r0);
            if ("clicked".equals(res)) {
                ui.postDelayed(() -> doFill(site, wv, text, rid), 2600L);
                return;
            }
            // 頁面上沒有現成的選檔案元素，才退回「＋ → 選單」
            wv.evaluateJavascript(attachOpenJs(site), r1 -> ui.postDelayed(
                    () -> wv.evaluateJavascript(attachPickJs(), r2 -> ui.postDelayed(
                            () -> doFill(site, wv, text, rid), 2600L)),
                    1100L));
        });
    }

    /** 頁面上那個隱藏的「選檔案」元素，點它就會跳出檔案選擇器 */
    private String fileInputJs() {
        return "(function(){try{"
                + "var F=document.querySelectorAll('input[type=file]');"
                + "if(!F.length)return 'nofile';"
                + "var f=F[F.length-1];"
                + "try{f.click();}catch(e){"
                + "f.dispatchEvent(new MouseEvent('click',{bubbles:true,cancelable:true,view:window}));}"
                + "return 'clicked';}catch(e){return 'err';}})()";
    }

    private void doFill(final String site, final WebView wv, final String text, final String rid) {
        notifyState(rid, site, "running", "");
        // 視窗被進度畫面蓋著時，元素常常拿不到焦點，字就打不進去
        wv.requestFocus();
        wv.evaluateJavascript(readJs(site), raw -> {
            final int baseline = countOf(unquote(raw));
            // Gemini 認「先清空、再插入」這一種；其他站用全選覆蓋
            final boolean legacy = "gemini".equals(site);
            wv.evaluateJavascript(fillJs(site, text, legacy), raw2 -> {
                final String rawRes = unquote(raw2);
                String code = "err";
                int filled = 0;
                boolean focused = false;
                try {
                    JSONObject jo = new JSONObject(rawRes);
                    code = jo.optString("r", "err");
                    filled = jo.optInt("len", 0);
                    focused = jo.optBoolean("active", false);
                } catch (Exception e) {
                    code = rawRes;
                }
                if (!"ok".equals(code)) {
                    notifyState(rid, site, "error",
                            "字填不進去（填入 " + filled + " 字、焦點 " + (focused ? "有" : "沒有")
                                    + "），這家請按「開啟」自己打");
                    markFinished(site);
                    return;
                }
                ui.postDelayed(() -> wv.evaluateJavascript(sendJs(site), raw3 -> {
                    final String r3 = unquote(raw3);
                    if ("nofield".equals(r3)) {
                        notifyState(rid, site, "error", "找不到輸入框，請按「開啟」確認已登入");
                        markFinished(site);
                        return;
                    }
                    notifyState(rid, site, "sent", "");
                    poll(site, wv, rid, text, baseline, System.currentTimeMillis(), 0, 0, 0, false);
                }), 800L);
            });
        });
    }

    private void poll(final String site, final WebView wv, final String rid, final String text,
                      final int baseline, final long startAt, final int lastLen, final int stable,
                      final int polls, final boolean resent) {
        if (System.currentTimeMillis() - startAt > TIMEOUT_MS) {
            notifyState(rid, site, "error", "等太久沒有回答，請按「開啟」自己看");
            markFinished(site);
            return;
        }
        if (polls > MAX_POLLS) {
            notifyState(rid, site, "error", "讀不到回答，請按「開啟」自己看");
            markFinished(site);
            return;
        }
        wv.evaluateJavascript(readJs(site), raw -> {
            final String u = unquote(raw);
            int count = 0;
            String t = "";
            int len = 0;
            String imgsJson = "";
            try {
                JSONObject o = new JSONObject(u);
                count = o.optInt("count", 0);
                t = o.optString("text", "");
                len = o.optInt("len", t.length());
                JSONArray ia = o.optJSONArray("images");
                if (ia != null) imgsJson = ia.toString();
            } catch (Exception ignored) {
                /* 這輪還沒好 */
            }

            final boolean needResend = !resent && polls >= RESEND_AFTER_POLLS && count <= baseline;
            if (needResend) {
                // 送了卻沒動靜：重新填一次字再按送出（只按送出鍵沒用，字可能根本沒進去）
                wv.evaluateJavascript(fillJs(site, text, "gemini".equals(site)), null);
                ui.postDelayed(() -> wv.evaluateJavascript(sendJs(site), null), 700L);
            }
            final boolean retried = resent || needResend;

            // 還停在「正在思考」這種字樣，或字數一直跳，都算還沒講完
            final boolean notReady = len < 4
                    || t.contains("正在思考") || t.contains("Thinking") || t.contains("Thought for")
                    || t.contains("思考中") || t.contains("搜尋中") || t.contains("Searching")
                    || t.contains("停止生成") || t.contains("Stop generating");
            final int newStable = (!notReady && lastLen > 0 && Math.abs(len - lastLen) <= 3) ? stable + 1 : 0;

            if (count > baseline && !notReady && newStable >= 2) {
                notifyResult(rid, site, t, imgsJson);
                notifyState(rid, site, "done", "");
                markFinished(site);
                return;
            }
            final int nextLen = len;
            final int nextStable = count > baseline ? newStable : 0;
            ui.postDelayed(
                    () -> poll(site, wv, rid, text, baseline, startAt, nextLen, nextStable,
                            polls + 1, retried),
                    POLL_MS);
        });
    }

    private void markFinished(String site) {
        if (askState == null) return;
        askState.finished.add(site);
        if (askState.finished.size() < askState.total) return;
        askState = null;
        ui.postDelayed(() -> {
            if (overlay != null) overlay.setVisibility(View.GONE);
            if (container != null) container.setVisibility(View.GONE);
            if (titleView != null) titleView.setText("");
            CookieManager.getInstance().flush();
        }, 1500);
    }

    private void notifyState(String rid, String site, String state, String message) {
        TextView row = ovRows.get(site);
        if (row != null) row.setText(labelOf(site) + " · " + stateText(state));

        JSObject o = new JSObject();
        o.put("requestId", rid);
        o.put("site", site);
        o.put("state", state);
        o.put("message", message == null ? "" : message);
        notifyListeners("progress", o);
    }

    private void notifyResult(String rid, String site, String text, String imagesJson) {
        JSObject o = new JSObject();
        o.put("requestId", rid);
        o.put("site", site);
        o.put("text", text == null ? "" : text);
        if (imagesJson != null && !imagesJson.isEmpty() && !"[]".equals(imagesJson)) {
            try {
                o.put("images", new JSONArray(imagesJson));
            } catch (Exception ignored) {
                /* 圖片格式不對就只給文字 */
            }
        }
        notifyListeners("result", o);
    }

    // ---------------------------------------------------------------- 注入的腳本

    private static String unquote(String raw) {
        if (raw == null) return "";
        String s = raw.trim();
        if ("null".equals(s)) return "";
        if (s.startsWith("\"")) {
            try {
                return new JSONArray("[" + s + "]").getString(0);
            } catch (Exception e) {
                return s;
            }
        }
        return s;
    }

    private static int countOf(String json) {
        try {
            return new JSONObject(json).optInt("count", 0);
        } catch (Exception e) {
            return 0;
        }
    }

    private String inputSelectors(String site) {
        if ("gemini".equals(site)) {
            return "['rich-textarea div[contenteditable=\"true\"]',"
                    + "'div.ql-editor[contenteditable=\"true\"]',"
                    + "'textarea[aria-label]','div[contenteditable=\"true\"]','textarea']";
        }
        if ("deepseek".equals(site)) {
            return "['textarea#chat-input','textarea[placeholder]','textarea',"
                    + "'div[contenteditable=\"true\"]']";
        }
        return "['#prompt-textarea','div[contenteditable=\"true\"].ProseMirror',"
                + "'textarea[placeholder]','div[contenteditable=\"true\"]','textarea']";
    }

    /**
     * 填字。ChatGPT 的輸入框是它自己的編輯器，先把內容清空會把它打亂、
     * 之後打的字它就不認，所以改成「全選 → 直接輸入」，不清空。
     * 填完一定要回報實際進去的字數，填不進去就不要假裝送出。
     */
    private String fillJs(String site, String text, boolean legacy) {
        String q = JSONObject.quote(text);
        return "(function(t){try{var s=" + inputSelectors(site) + ";var el=null;"
                + "for(var i=0;i<s.length;i++){var c=document.querySelector(s[i]);if(c){el=c;break;}}"
                + "if(!el)return JSON.stringify({r:'nofield',len:0,active:false});"
                + "try{el.click();}catch(e0){}"
                + "el.focus();"
                + "var active=(document.activeElement===el);"
                + "if(el.tagName==='TEXTAREA'||el.tagName==='INPUT'){"
                + "var proto=el.tagName==='TEXTAREA'?window.HTMLTextAreaElement.prototype:window.HTMLInputElement.prototype;"
                + "var setter=Object.getOwnPropertyDescriptor(proto,'value').set;"
                + "setter.call(el,t);"
                + "el.dispatchEvent(new Event('input',{bubbles:true}));"
                + "el.dispatchEvent(new Event('change',{bubbles:true}));"
                + "var L0=(el.value||'').length;"
                + "return JSON.stringify({r:L0>0?'ok':'empty',len:L0,active:active});}"
                + "function typed(){return ((el.innerText||el.textContent||'').trim()).length;}"
                + (legacy
                    // Gemini 認這一種：先清空、游標放最後、再插入（0.5.1～0.6.3 就是這樣成功的）
                    ? "try{el.textContent='';}catch(e1){try{el.innerHTML='';}catch(e2){}}"
                      + "var r0=document.createRange();r0.selectNodeContents(el);r0.collapse(false);"
                      + "var s0=window.getSelection();s0.removeAllRanges();s0.addRange(r0);"
                      + "try{document.execCommand('insertText',false,t);}catch(e3){}"
                      + "if(typed()<1){try{el.textContent=t;}catch(e4){}}"
                      + "try{el.dispatchEvent(new InputEvent('input',{bubbles:true,data:t,inputType:'insertText'}));}catch(e5){}"
                    // 其他站：全選後覆蓋
                    : "var sel=window.getSelection();var r=document.createRange();"
                      + "r.selectNodeContents(el);sel.removeAllRanges();sel.addRange(r);"
                      + "try{document.execCommand('insertText',false,t);}catch(e1){}"
                      + "if(typed()<1){try{var dt=new DataTransfer();dt.setData('text/plain',t);"
                      + "el.dispatchEvent(new ClipboardEvent('paste',{clipboardData:dt,bubbles:true,cancelable:true}));}catch(e2){}}"
                      + "if(typed()<1){try{el.textContent=t;"
                      + "el.dispatchEvent(new InputEvent('input',{bubbles:true,data:t,inputType:'insertText'}));}catch(e3){}}")
                + "var N=typed();"
                + "return JSON.stringify({r:N>0?'ok':'empty',len:N,active:(document.activeElement===el)});"
                + "}catch(e){return JSON.stringify({r:'err',msg:String(e),len:0,active:false});}})(" + q + ")";
    }

    /**
     * 送出：先按名字認送出鍵（Gemini、ChatGPT 的送出鈕都有名字），
     * 認不到才看「離輸入框右下角最近」那顆，最後才模擬 Enter。
     * 只看位置的話，Gemini 會被點到旁邊的按鈕而送不出去。
     */
    private String sendJs(String site) {
        String findBox = "var s=" + inputSelectors(site) + ";var el=null;"
                + "for(var i=0;i<s.length;i++){var c=document.querySelector(s[i]);if(c){el=c;break;}}"
                + "if(!el)return 'nofield';"
                + "var r=el.getBoundingClientRect();"
                + "var all=document.querySelectorAll('button,[role=\"button\"],div[role=\"button\"]');"
                + "var named=null,near=null,nearD=1e9;"
                + "for(var j=0;j<all.length;j++){var b=all[j];var br=b.getBoundingClientRect();"
                + "if(br.width<12||br.height<12)continue;"
                + "var cx=br.left+br.width/2,cy=br.top+br.height/2;"
                + "if(cy<r.top-40||cy>r.bottom+40)continue;"
                + "var nm=((b.getAttribute('aria-label')||'')+' '+(b.getAttribute('data-testid')||'')"
                + "+' '+(b.getAttribute('title')||'')).toLowerCase();"
                + "if(!named&&!b.disabled&&/send|submit|傳送|送出|發送/.test(nm)){named=b;}"
                + "if(cx<r.right-r.width*0.55)continue;"
                + "var d=Math.abs(cx-(r.right-16))+Math.abs(cy-(r.bottom-16));"
                + "if(d<nearD){nearD=d;near=b;}}"
                + "if(named){named.click();return 'named';}"
                + "if(near&&nearD<180){near.click();return 'near';}";
        String enter = "el.focus();"
                + "['keydown','keypress','keyup'].forEach(function(k){"
                + "el.dispatchEvent(new KeyboardEvent(k,{key:'Enter',code:'Enter',keyCode:13,which:13,bubbles:true,cancelable:true}));});"
                + "return 'enter';";
        return "(function(){" + findBox + enter + "})()";
    }

    /** 第一步：點輸入框左邊那顆＋／迴紋針，把上傳選單叫出來 */
    private String attachOpenJs(String site) {
        return "(function(){try{var s=" + inputSelectors(site) + ";var el=null;"
                + "for(var i=0;i<s.length;i++){var c=document.querySelector(s[i]);if(c){el=c;break;}}"
                + "if(!el)return 'nofield';var r=el.getBoundingClientRect();"
                + "var all=document.querySelectorAll('button,[role=\"button\"],div[role=\"button\"]');"
                + "var best=null,bestD=1e9;"
                + "for(var j=0;j<all.length;j++){var b=all[j];var br=b.getBoundingClientRect();"
                + "if(br.width<12||br.height<12)continue;"
                + "var cx=br.left+br.width/2,cy=br.top+br.height/2;"
                + "if(cy<r.top-20||cy>r.bottom+20)continue;"
                + "if(cx>r.left+r.width*0.45)continue;"
                + "var d=Math.abs(cx-r.left)+Math.abs(cy-(r.top+r.height/2));"
                + "if(d<bestD){bestD=d;best=b;}}"
                + "if(best&&bestD<200){best.click();return 'clicked';}"
                + "return 'nobutton';}catch(e){return 'err';}})()";
    }

    /** 第二步：在跳出來的選單裡點「上傳照片／檔案」那一項 */
    private String attachPickJs() {
        return "(function(){try{"
                + "var all=document.querySelectorAll('[role=\"menuitem\"],[role=\"menuitemcheckbox\"],"
                + "button,[role=\"button\"],li,a,div[tabindex],[data-test-id]');"
                + "var best=null;"
                + "for(var i=0;i<all.length;i++){var b=all[i];var br=b.getBoundingClientRect();"
                + "if(br.width<10||br.height<10)continue;"
                + "var txt=((b.innerText||b.textContent||'')+' '+(b.getAttribute('aria-label')||'')).toLowerCase();"
                + "if(/上傳|照片|相片|檔案|圖片|upload|photo|file|image|attach|camera|相機/.test(txt)){best=b;break;}}"
                + "if(best){best.click();return 'picked';}"
                + "return 'nomenu';}catch(e){return 'err';}})()";
    }

    /** 第二步（生圖）：在選單裡點網站自己的「生成圖片／建立圖片」 */
    private String imagePickJs() {
        return "(function(){try{"
                + "var all=document.querySelectorAll('[role=\"menuitem\"],[role=\"menuitemcheckbox\"],"
                + "button,[role=\"button\"],li,a,div[tabindex],[data-test-id]');"
                + "var best=null;"
                + "for(var i=0;i<all.length;i++){var b=all[i];var br=b.getBoundingClientRect();"
                + "if(br.width<10||br.height<10)continue;"
                + "var txt=((b.innerText||b.textContent||'')+' '+(b.getAttribute('aria-label')||'')).toLowerCase();"
                + "if(/建立圖片|生成圖片|產生圖片|畫一張|create image|generate image|imagine/.test(txt)){best=b;break;}}"
                + "if(best){best.click();return 'picked';}"
                + "return 'nomenu';}catch(e){return 'err';}})()";
    }

    /**
     * 讀回答：先找標記回答的區塊，找不到就退到「對話裡最後一則有內容的訊息」。
     * ChatGPT 的畫面改版過好幾次，靠 class 名稱很容易整組失效，靠位置比較穩。
     */
    private String readSelectors(String site) {
        if ("gemini".equals(site)) {
            // Gemini 的 model-response 裡面包了思考過程與「Gemini 說了」標籤，
            // 直接讀整塊會抓到那些字，所以先找回答本體（.markdown）。
            return "['model-response .markdown','message-content .markdown',"
                    + "'model-response','message-content','.model-response-text']";
        }
        if ("deepseek".equals(site)) {
            return "['div[class*=\"ds-markdown\"]','div[class*=\"markdown\"]','.markdown']";
        }
        return "['[data-message-author-role=\"assistant\"]',"
                + "'article[data-testid^=\"conversation-turn\"]','article','div.markdown']";
    }

    /**
     * 讀回答：最後一則的內容先複製一份，把按鈕、圖示、螢幕閱讀器專用字全刪掉再取文字。
     * 不刪的話，「複製／讚／倒讚」這些字一直變，永遠判定成「還沒講完」。
     */
    private String readJs(String site) {
        return "(function(){try{var s=" + readSelectors(site) + ";var nodes=null;"
                + "for(var i=0;i<s.length;i++){var f=document.querySelectorAll(s[i]);if(f&&f.length){nodes=f;break;}}"
                + "var n=nodes?nodes.length:0;var t='';var imgs=[];"
                + "if(n){var last=nodes[n-1];var c=last.cloneNode(true);"
                + "var junk=c.querySelectorAll('button,svg,[aria-hidden=\"true\"],mat-icon,.mat-icon,"
                + "[class*=\"thought\"],[class*=\"Thought\"],[class*=\"reasoning\"],[class*=\"Reasoning\"],"
                + "[class*=\"thinking\"],[class*=\"Thinking\"]');"
                + "for(var k=junk.length-1;k>=0;k--){if(junk[k].parentNode)junk[k].parentNode.removeChild(junk[k]);}"
                + "t=(c.innerText||c.textContent||'').replace(/\\s+/g,' ').trim();"
                + "t=t.replace(/Gemini 說了|Gemini said|顯示思考過程|隱藏思考過程|Show thinking|Hide thinking/g,'').trim();"
                + "var im=last.querySelectorAll('img');"
                + "for(var q=0;q<im.length;q++){var src=im[q].currentSrc||im[q].src||'';"
                + "if(src.indexOf('https://')===0||src.indexOf('data:image')===0){imgs.push(src);}}}"
                + "return JSON.stringify({count:n,text:t,len:t.length,images:imgs.slice(-2)});"
                + "}catch(e){return JSON.stringify({count:0,text:'',len:0,images:[]});}})()";
    }
}

package com.cubelv.aicompany;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.graphics.Color;
import android.os.Handler;
import android.os.Looper;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.HashMap;
import java.util.Map;

/**
 * 三個網路 AI 的網頁版視窗。
 * 各自一個 WebView 疊在 App 上面，使用者在裡面自己登入；
 * 送出時把同一句話填進三家的輸入框、按下送出，再從畫面上把最新回答讀回來。
 */
@CapacitorPlugin(name = "WebAI")
public class WebAIPlugin extends Plugin {

    /** 一般 Chrome 手機版的識別碼：帶 wv 的話 Google 會直接擋掉登入 */
    private static final String UA =
            "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 "
                    + "(KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";

    private static final String[] SITES = {"chatgpt", "gemini", "deepseek"};
    private static final long POLL_MS = 1500L;
    private static final long TIMEOUT_MS = 180000L;

    private final Map<String, WebView> views = new HashMap<>();
    private final Map<String, Boolean> pageReady = new HashMap<>();
    private final Handler ui = new Handler(Looper.getMainLooper());

    private FrameLayout container;
    private FrameLayout webHolder;
    private TextView titleView;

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

    // ---------------------------------------------------------------- 生命週期

    private int dp(int v) {
        return (int) (v * getActivity().getResources().getDisplayMetrics().density + 0.5f);
    }

    @SuppressLint("SetJavaScriptEnabled")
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
        bar.setPadding(pad, dp(6) + statusBarHeight(act), pad, dp(6));

        Button done = new Button(act);
        done.setText("完成");
        done.setAllCaps(false);
        done.setTextColor(Color.parseColor("#FFFFFF"));
        done.setBackgroundColor(Color.TRANSPARENT);
        done.setPadding(dp(6), dp(2), dp(10), dp(2));
        done.setOnClickListener(v -> {
            if (container != null) container.setVisibility(View.GONE);
            CookieManager.getInstance().flush();
            JSObject o = new JSObject();
            o.put("closed", true);
            notifyListeners("ui", o);
        });
        bar.addView(done, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        titleView = new TextView(act);
        titleView.setText("");
        titleView.setTextColor(Color.parseColor("#FFFFFF"));
        titleView.setTextSize(15f);
        LinearLayout.LayoutParams titleLp = new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        titleView.setLayoutParams(titleLp);
        titleView.setGravity(Gravity.CENTER_VERTICAL);
        bar.addView(titleView);

        Button reload = new Button(act);
        reload.setText("重新載入");
        reload.setAllCaps(false);
        reload.setTextColor(Color.parseColor("#B9C6FF"));
        reload.setBackgroundColor(Color.TRANSPARENT);
        reload.setPadding(dp(8), dp(2), dp(6), dp(2));
        reload.setOnClickListener(v -> {
            WebView wv = views.get(currentSite());
            if (wv != null) {
                pageReady.put(currentSite(), false);
                wv.loadUrl(urlOf(currentSite()));
            }
        });
        bar.addView(reload, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        webHolder = new FrameLayout(act);
        webHolder.setLayoutParams(new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));

        col.addView(bar);
        col.addView(webHolder);
        container.addView(col);
        root.addView(container);
    }

    private int statusBarHeight(Activity act) {
        int id = act.getResources().getIdentifier("status_bar_height", "dimen", "android");
        return id > 0 ? act.getResources().getDimensionPixelSize(id) : dp(24);
    }

    private String shown = "chatgpt";

    private String currentSite() {
        return shown;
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

        wv.setLayoutParams(new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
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

    private void attach(String site) {
        ensureContainer();
        for (String s : SITES) {
            WebView wv = views.get(s);
            if (wv != null) wv.setVisibility(s.equals(site) ? View.VISIBLE : View.GONE);
        }
        shown = site;
        titleView.setText(labelOf(site));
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
            ensureView(site);
            attach(site);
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

    /** 一次把同一句話送給三家 */
    @PluginMethod
    public void ask(PluginCall call) {
        final String text = call.getString("text", "");
        final String rid = call.getString("requestId", String.valueOf(System.currentTimeMillis()));
        if (text == null || text.trim().isEmpty()) {
            call.reject("沒有內容");
            return;
        }
        getActivity().runOnUiThread(() -> {
            for (String site : SITES) startAsk(site, text, rid);
        });
        JSObject o = new JSObject();
        o.put("started", true);
        call.resolve(o);
    }

    // ---------------------------------------------------------------- 送出流程

    private void startAsk(final String site, final String text, final String rid) {
        final WebView wv = ensureView(site);
        if (Boolean.TRUE.equals(pageReady.get(site))) {
            doFill(site, wv, text, rid);
            return;
        }
        ui.postDelayed(new Runnable() {
            int tries = 0;

            @Override
            public void run() {
                if (Boolean.TRUE.equals(pageReady.get(site))) {
                    doFill(site, wv, text, rid);
                } else if (tries++ > 60) {
                    notifyState(rid, site, "error", "頁面載入逾時，請按「開啟」看看");
                } else {
                    ui.postDelayed(this, 500);
                }
            }
        }, 600);
    }

    private void doFill(final String site, final WebView wv, final String text, final String rid) {
        notifyState(rid, site, "running", "");
        wv.evaluateJavascript(readJs(site), raw -> {
            final int baseline = countOf(unquote(raw));
            wv.evaluateJavascript(fillJs(site, text), raw2 -> {
                final String r = unquote(raw2);
                if (!"ok".equals(r)) {
                    notifyState(rid, site, "error",
                            "找不到輸入框（" + r + "），請按「開啟」確認已登入");
                    return;
                }
                ui.postDelayed(() -> wv.evaluateJavascript(sendJs(site), raw3 -> {
                    final String r3 = unquote(raw3);
                    if ("nofield".equals(r3) || "nobutton".equals(r3)) {
                        notifyState(rid, site, "error", "送不出去（" + r3 + "）");
                        return;
                    }
                    notifyState(rid, site, "sent", "");
                    poll(site, wv, rid, baseline, System.currentTimeMillis(), "", 0, 0);
                }), 600L);
            });
        });
    }

    private void poll(final String site, final WebView wv, final String rid, final int baseline,
                      final long startAt, final String lastText, final int stable, final int polls) {
        if (System.currentTimeMillis() - startAt > TIMEOUT_MS) {
            notifyState(rid, site, "error", "等太久沒有回答，請按「開啟」自己看");
            return;
        }
        if (polls > 120) {
            notifyState(rid, site, "error", "讀不到回答，請按「開啟」自己看");
            return;
        }
        wv.evaluateJavascript(readJs(site), raw -> {
            final String u = unquote(raw);
            int count = 0;
            String t = "";
            try {
                JSONObject o = new JSONObject(u);
                count = o.optInt("count", 0);
                t = o.optString("text", "");
            } catch (Exception ignored) {
                /* 解析不到就當這一輪還沒好 */
            }
            final int newStable = (t.length() > 2 && t.equals(lastText)) ? stable + 1 : 0;
            if (count > baseline && newStable >= 2) {
                notifyResult(rid, site, t);
                notifyState(rid, site, "done", "");
                return;
            }
            final String next = t;
            ui.postDelayed(() -> poll(site, wv, rid, baseline, startAt, next, newStable, polls + 1), POLL_MS);
        });
    }

    private void notifyState(String rid, String site, String state, String message) {
        JSObject o = new JSObject();
        o.put("requestId", rid);
        o.put("site", site);
        o.put("state", state);
        o.put("message", message == null ? "" : message);
        notifyListeners("progress", o);
    }

    private void notifyResult(String rid, String site, String text) {
        JSObject o = new JSObject();
        o.put("requestId", rid);
        o.put("site", site);
        o.put("text", text == null ? "" : text);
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
                    + "'div[contenteditable=\"true\"]','textarea']";
        }
        if ("deepseek".equals(site)) {
            return "['textarea#chat-input','textarea','div[contenteditable=\"true\"]']";
        }
        return "['#prompt-textarea','div[contenteditable=\"true\"].ProseMirror',"
                + "'div[contenteditable=\"true\"]','textarea']";
    }

    private String fillJs(String site, String text) {
        String q = JSONObject.quote(text);
        return "(function(t){try{var s=" + inputSelectors(site) + ";var el=null;"
                + "for(var i=0;i<s.length;i++){var c=document.querySelector(s[i]);if(c){el=c;break;}}"
                + "if(!el)return 'nofield';el.focus();"
                + "if(el.tagName==='TEXTAREA'||el.tagName==='INPUT'){"
                + "var proto=el.tagName==='TEXTAREA'?window.HTMLTextAreaElement.prototype:window.HTMLInputElement.prototype;"
                + "var setter=Object.getOwnPropertyDescriptor(proto,'value').set;setter.call(el,t);"
                + "el.dispatchEvent(new Event('input',{bubbles:true}));"
                + "}else{el.innerHTML='';var r=document.createRange();r.selectNodeContents(el);r.collapse(true);"
                + "var sel=window.getSelection();sel.removeAllRanges();sel.addRange(r);"
                + "document.execCommand('insertText',false,t);"
                + "el.dispatchEvent(new InputEvent('input',{bubbles:true,data:t,inputType:'insertText'}));}"
                + "return 'ok';}catch(e){return 'err:'+(e&&e.message?e.message:'unknown');}})(" + q + ")";
    }

    private String sendJs(String site) {
        if ("deepseek".equals(site)) {
            return "(function(){var el=document.querySelector('textarea#chat-input')"
                    + "||document.querySelector('textarea');if(!el)return 'nofield';el.focus();"
                    + "['keydown','keypress','keyup'].forEach(function(k){"
                    + "el.dispatchEvent(new KeyboardEvent(k,{key:'Enter',code:'Enter',keyCode:13,which:13,bubbles:true,cancelable:true}));});"
                    + "return 'enter';})()";
        }
        return "(function(){var b=document.querySelector('button[data-testid=\"send-button\"]')"
                + "||document.querySelector('button[aria-label*=\"Send\"]')"
                + "||document.querySelector('button[aria-label*=\"傳送\"]')"
                + "||document.querySelector('button[aria-label*=\"送\"]');"
                + "if(b&&!b.disabled){b.click();return 'clicked';}"
                + "var el=document.querySelector('div[contenteditable=\"true\"]')||document.querySelector('textarea');"
                + "if(el){el.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',code:'Enter',keyCode:13,which:13,bubbles:true}));return 'enter';}"
                + "return 'nobutton';})()";
    }

    private String readSelectors(String site) {
        if ("gemini".equals(site)) {
            return "['model-response','message-content','.model-response-text']";
        }
        if ("deepseek".equals(site)) {
            return "['.ds-markdown','div[class*=\"markdown\"]','.markdown']";
        }
        return "['[data-message-author-role=\"assistant\"]']";
    }

    private String readJs(String site) {
        return "(function(){try{var s=" + readSelectors(site) + ";var nodes=null;"
                + "for(var i=0;i<s.length;i++){var f=document.querySelectorAll(s[i]);if(f&&f.length){nodes=f;break;}}"
                + "var n=nodes?nodes.length:0;var t='';if(n){var last=nodes[n-1];t=(last.innerText||last.textContent||'');}"
                + "return JSON.stringify({count:n,text:t});}catch(e){return JSON.stringify({count:0,text:''});}})()";
    }
}

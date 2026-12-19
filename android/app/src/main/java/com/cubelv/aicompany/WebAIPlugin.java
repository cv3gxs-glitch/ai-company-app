package com.cubelv.aicompany;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.AlertDialog;
import android.app.DownloadManager;
import android.content.ClipData;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.provider.MediaStore;
import android.util.Base64;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.WebStorage;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;
import androidx.core.content.FileProvider;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStream;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * 網路 AI（ChatGPT 與 Gemini）的網頁版視窗。
 *
 * 每個站一個 WebView，使用者在裡面登入；送出時把同一句話填進輸入框、按下送出，
 * 再從畫面把最新回答讀回來。可以同時送，也可以只送目前這一家。
 *
 * 送出時所有視窗一定要「可見」——被隱藏的 WebView，Android 會把裡面的 JS 節流，
 * 回答不會跑也讀不到。所以上面蓋一層不透明的處理中畫面，底下照樣在跑。
 */
@CapacitorPlugin(name = "WebAI")
public class WebAIPlugin extends Plugin {

    /** 一般 Chrome 手機版的識別碼：帶 wv 的話 Google 會擋登入 */
    private static final String UA =
            "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 "
                    + "(KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";

    private static final String[] SITES = {"chatgpt", "gemini"};
    private static final long POLL_MS = 800L;
    private static final long TIMEOUT_MS = 180000L;
    private static final int MAX_POLLS = 120;
    private static final int RESEND_AFTER_POLLS = 6;

    private final Map<String, WebView> views = new HashMap<>();
    private final Map<String, Boolean> pageReady = new HashMap<>();
    private final Handler ui = new Handler(Looper.getMainLooper());

    private FrameLayout container;
    private LinearLayout webHolder;
    private LinearLayout topBar;
    private TextView titleView;

    private FrameLayout overlay;
    private final Map<String, TextView> ovRows = new HashMap<>();
    private TextView ovSub;
    private TextView ovTitle;

    private String shown = "chatgpt";
    private AskState askState;
    /** ask 並發守衛：同一時間只准一場，免得 askState 被第二場覆蓋、結果串話 */
    private final java.util.concurrent.atomic.AtomicBoolean askBusy =
            new java.util.concurrent.atomic.AtomicBoolean(false);
    private static java.lang.ref.WeakReference<WebAIPlugin> instanceRef;

    private static volatile String pendingHandoffSite = null;

    @Override
    public void load() {
        instanceRef = new java.lang.ref.WeakReference<>(this);
        String site = pendingHandoffSite;
        if (site != null) {
            pendingHandoffSite = null;
            ui.postDelayed(() -> showSite(site), 600L);
        }
    }

    /** 交接通知／拉回前景時打開該站頁面讓使用者處理（冷啟動先記著，load 後補開） */
    public static void showSiteFromHandoff(String site) {
        if (site == null || !Arrays.asList(SITES).contains(site)) return;
        WebAIPlugin p = instanceRef == null ? null : instanceRef.get();
        if (p == null) {
            pendingHandoffSite = site;
            return;
        }
        p.ui.post(() -> p.showSite(site));
    }

    private void showSite(String site) {
        try {
            attach(site);
            if (overlay != null) overlay.setVisibility(View.GONE);
            restoreStage();
            container.setVisibility(View.VISIBLE);
        } catch (Throwable ignored) {
        }
    }

    /** MainActivity 返回鍵：WebAI 容器開著時先處理（網頁後退→收容器），回 true 表示吃掉 */
    public static boolean handleBack() {
        WebAIPlugin p = instanceRef == null ? null : instanceRef.get();
        if (p == null || p.container == null || p.container.getVisibility() != View.VISIBLE) return false;
        if (p.askState != null) return true; // 送出中不讓返回打斷
        WebView wv = p.views.get(p.shown);
        if (wv != null && wv.canGoBack()) {
            wv.goBack();
            return true;
        }
        p.container.setVisibility(View.GONE);
        CookieManager.getInstance().flush();
        JSObject o = new JSObject();
        o.put("closed", true);
        p.notifyListeners("ui", o);
        return true;
    }

    @Override
    protected void handleOnPause() {
        super.handleOnPause();
        // 容器沒開時暫停網頁計時器省電；送出中不暫停（回答會被節流）。
        // 背景模式（v0.50.96）更要主動 resume：App 切背景／關螢幕時
        // 前景服務＋wake lock＋原生輪詢讓回答繼續跑完。
        if (askState == null) {
            for (WebView wv : views.values()) {
                try { wv.onPause(); } catch (Throwable ignored) { }
            }
        } else {
            for (WebView wv : views.values()) {
                try { wv.onResume(); } catch (Throwable ignored) { }
                try { wv.resumeTimers(); } catch (Throwable ignored) { }
            }
            if (askState.background) {
                WebAiService.start(getContext(), labelOf(askState.targets.isEmpty()
                        ? shown : askState.targets.get(0)));
            }
        }
    }

    @Override
    protected void handleOnResume() {
        super.handleOnResume();
        for (WebView wv : views.values()) {
            try { wv.onResume(); } catch (Throwable ignored) { }
        }
    }

    @Override
    protected void handleOnDestroy() {
        try {
            if (pendingFileCb != null) {
                pendingFileCb.onReceiveValue(null);
                pendingFileCb = null;
            }
            askState = null;
            askBusy.set(false);
            try { WebAiService.stop(getContext(), "", ""); } catch (Throwable ignored) { }
            for (WebView wv : views.values()) {
                try {
                    wv.stopLoading();
                    wv.removeJavascriptInterface("WebAINative");
                    wv.setWebViewClient(new WebViewClient());
                    wv.setWebChromeClient(new WebChromeClient());
                    if (wv.getParent() instanceof ViewGroup) {
                        ((ViewGroup) wv.getParent()).removeView(wv);
                    }
                    wv.destroy();
                } catch (Throwable ignored) {
                }
            }
            views.clear();
            pageReady.clear();
            if (container != null && container.getParent() instanceof ViewGroup) {
                ((ViewGroup) container.getParent()).removeView(container);
            }
            container = null;
            webHolder = null;
            topBar = null;
            overlay = null;
            if (instanceRef != null && instanceRef.get() == this) instanceRef = null;
        } catch (Throwable ignored) {
        }
        super.handleOnDestroy();
    }

    /** 允許在 WebAI WebView 內導航的 host（站點本體＋登入流程）；其餘丟外部瀏覽器 */
    private static boolean allowedHost(String site, String host) {
        if (host == null) return false;
        String h = host.toLowerCase(java.util.Locale.ROOT);
        if ("gemini".equals(site)) {
            return h.equals("gemini.google.com") || h.equals("accounts.google.com")
                    || h.equals("myaccount.google.com") || h.endsWith(".google.com")
                    || h.equals("accounts.youtube.com");
        }
        return h.equals("chatgpt.com") || h.endsWith(".chatgpt.com")
                || h.equals("auth.openai.com") || h.endsWith(".openai.com")
                || h.equals("accounts.google.com") || h.equals("appleid.apple.com")
                || h.equals("login.microsoftonline.com") || h.equals("login.live.com")
                || h.equals("challenges.cloudflare.com");
    }

    private static String hostOfUrl(String url) {
        try {
            return url == null ? null : Uri.parse(url).getHost();
        } catch (Exception e) {
            return null;
        }
    }

    /** 下載過程中發生的事，給「檢查」畫面看：按了沒、走哪條路、存成功還是失敗 */
    private final List<String> dlLog = new ArrayList<>();

    /** 每一家上一次交回 App 的內容摘要：文字幾個字、圖片幾張多大 */
    private final Map<String, String> lastResult = new HashMap<>();

    /** 每一次送出等了多久、判定成生圖還是普通問答、網站有沒有忙過（給「檢查」看） */
    private final Map<String, String> lastWait = new HashMap<>();

    /** 上一次用第幾招送出、輸入框最後剩幾個字（給「檢查」看） */
    private final Map<String, String> lastSend = new HashMap<>();

    /**
     * 使用者從「紀錄」挑了一段舊對話：這家之後送出的話要接著留在那段對話裡，
     * 不能再用「開新對話」的方式送出。值是那段對話的網址。
     */
    private final Map<String, String> pinnedConv = new HashMap<>();

    private Uri attachUri;
    private String attachName = "";
    private String attachMime = "image/jpeg";
    /** 直接塞進網頁檔案欄位用的內容（不必經過系統選擇器） */
    private String attachB64 = "";

    /** 網頁裡按「附加檔案」時，系統選擇器的請求代號 */
    public static final int REQ_FILE = 0x5A11;
    /** 系統選擇器還沒回來的那個回呼，一定要確實交回去，不然之後再點會沒反應 */
    private static ValueCallback<Uri[]> pendingFileCb;

    private static class AskState {
        final String rid;
        final int total;
        final Set<String> finished = new HashSet<>();
        /** v0.50.96 背景模式（ask_web_ai）：離屏 WebView＋前景服務，不蓋處理中畫面 */
        final boolean background;
        final List<String> targets;
        final Set<String> succeeded = new HashSet<>();
        boolean cancelled = false;
        boolean handoff = false;

        AskState(String rid, int total) {
            this(rid, total, false, new ArrayList<>());
        }

        AskState(String rid, int total, boolean background, List<String> targets) {
            this.rid = rid;
            this.total = total;
            this.background = background;
            this.targets = targets;
        }
    }

    // ---------------------------------------------------------------- 站點設定

    private String urlOf(String site) {
        if ("gemini".equals(site)) return "https://gemini.google.com/app";
        return "https://chatgpt.com/";
    }

    private String labelOf(String site) {
        if ("gemini".equals(site)) return "Gemini";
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
        topBar = bar;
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
        titleView.setOnClickListener(v -> switchSite());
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

        // 「檢查」：把這個網頁當下真正看得到的東西列出來，出問題時一眼就知道卡在哪
        Button inspect = new Button(act);
        inspect.setText("檢查");
        inspect.setAllCaps(false);
        inspect.setTextColor(Color.parseColor("#B9C6FF"));
        inspect.setTextSize(13f);
        inspect.setBackgroundColor(Color.TRANSPARENT);
        inspect.setPadding(dp(6), 0, dp(2), 0);
        inspect.setMinWidth(0);
        inspect.setMinimumWidth(0);
        inspect.setMinHeight(0);
        inspect.setMinimumHeight(0);
        inspect.setOnClickListener(v -> runInspect(shown));
        bar.addView(inspect, new LinearLayout.LayoutParams(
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

    /** 送出時蓋在網頁上面的處理中畫面：看不到多個網頁擠在一起，只看到進度 */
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
        ovTitle = title;
        box.addView(title);

        ovSub = new TextView(act);
        ovSub.setText("全部同時跑，好了會自動收起");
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
        if (titleView != null) titleView.setText(labelOf(site) + "  ⇄");
        layoutViews(false);
        // ChatGPT 平常是用網址帶問題送出的，回來時先回首頁，
        // 左邊的對話紀錄才載得進來
        if ("chatgpt".equals(site) && !pinnedConv.containsKey(site)) {
            WebView wv = views.get(site);
            String cur = wv == null ? "" : String.valueOf(wv.getUrl());
            if (cur.contains("?q=")) {
                pageReady.put(site, false);
                wv.loadUrl("https://chatgpt.com/");
            }
        }
    }

    // ---------------------------------------------------------------- WebView

    @SuppressLint("SetJavaScriptEnabled")
    private WebView createView(final String site) {
        Activity act = getActivity();
        WebView wv = new SwipeWebView(act, this::switchSite);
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
        s.setSupportMultipleWindows(false);
        s.setJavaScriptCanOpenWindowsAutomatically(false);
        s.setUserAgentString(UA);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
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
                String url = request.getUrl() == null ? "" : request.getUrl().toString();
                if (url.startsWith("about:") || url.startsWith("data:") || url.startsWith("blob:")) return false;
                if (url.startsWith("https://") && allowedHost(site, hostOfUrl(url))) return false;
                // 白名單外（或 http）：不讓它在帶 JS 介面的 WebView 裡跑，丟外部瀏覽器
                try {
                    Intent i = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
                    i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    view.getContext().startActivity(i);
                } catch (Exception ignored) {
                }
                return true;
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                pageReady.put(site, true);
                // 網頁自己用 JS 做的下載（暫存檔）不會經過系統下載，得在這裡攔住
                view.evaluateJavascript(downloadHookJs(), null);
            }
        });
        // 網頁把下載內容交回 App 的唯一通道
        wv.addJavascriptInterface(new Object() {
            @JavascriptInterface
            public void save(String dataUrl, String name) {
                final String d = dataUrl;
                final String n = name;
                // JS 介面任何 origin 都叫得到：先回 UI thread 核對目前主框架 host 在白名單內，
                // 大小/副檔名檢查後才在背景 thread 解碼存檔（不要卡 UI、不要無上限吃記憶體）
                ui.post(() -> {
                    try {
                        WebView cur = views.get(site);
                        if (cur == null || !allowedHost(site, hostOfUrl(cur.getUrl()))) {
                            dlog("網頁內存檔被擋：origin 不在白名單");
                            return;
                        }
                        if (d == null || !d.startsWith("data:")) return;
                        if (d.length() > 28_000_000) { // 約 21MB 上限
                            toast("檔案太大，沒有存下來");
                            return;
                        }
                        int comma = d.indexOf(',');
                        if (comma < 0) return;
                        String mime = "image/jpeg";
                        int semi = d.indexOf(';');
                        if (semi > 5 && semi < comma) mime = d.substring(5, semi);
                        if (!allowedSaveMime(mime)) {
                            dlog("網頁內存檔被擋：mime " + mime);
                            return;
                        }
                        final String mimeF = mime;
                        final String b64 = d.substring(comma + 1);
                        new Thread(() -> {
                            try {
                                byte[] bytes = Base64.decode(b64, Base64.DEFAULT);
                                if (bytes.length > 21 * 1024 * 1024) return;
                                String fn = safeName(n, mimeF);
                                saveDownload(bytes, fn, mimeF);
                                dlog("網頁內存檔：" + fn + " " + bytes.length + " bytes");
                                ui.post(() -> toast("已存到手機的「下載」資料夾：" + fn));
                            } catch (Exception ignored) {
                                /* 存不下來就算了 */
                            }
                        }, "webai-save").start();
                    } catch (Exception ignored) {
                        /* 存不下來就算了 */
                    }
                });
            }
        }, "WebAINative");
        // 網頁裡按下載時由我們接手：暫存檔（blob）要就地讀出來才存得到
        wv.setDownloadListener((url, userAgent, contentDisposition, mimeType, contentLength) ->
                handleDownload(wv, site, url, mimeType, contentDisposition));
        wv.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView webView, ValueCallback<Uri[]> callback,
                                             FileChooserParams params) {
                // 這裡一定要接住並把結果交回去。
                // 回 false 在 WebView 等於「這個程式不處理」，而 WebView 自己又沒有內建選擇器，
                // 結果就是網頁裡按了附加檔案完全沒反應，而且那個回呼沒清掉之後再點也一樣。
                final Activity act = getActivity();

                if (attachUri != null) {
                    // 我們已經幫使用者準備好檔案（＋ → 附加檔案），直接交給網站
                    Uri u = attachUri;
                    attachUri = null;
                    try {
                        act.grantUriPermission(act.getPackageName(), u,
                                Intent.FLAG_GRANT_READ_URI_PERMISSION);
                    } catch (Exception ignored) {
                        /* 授權失敗就算了，下面還是交給它 */
                    }
                    callback.onReceiveValue(new Uri[]{ u });
                    return true;
                }

                // 沒有預先準備的檔案：交給系統的檔案選擇器，讓使用者自己選
                if (pendingFileCb != null) {
                    try {
                        pendingFileCb.onReceiveValue(null);
                    } catch (Exception ignored) {
                        /* 舊的作廢 */
                    }
                    pendingFileCb = null;
                }
                pendingFileCb = callback;
                try {
                    Intent i = new Intent(Intent.ACTION_GET_CONTENT);
                    i.addCategory(Intent.CATEGORY_OPENABLE);
                    ArrayList<String> mimes = new ArrayList<>();
                    String[] types = params == null ? null : params.getAcceptTypes();
                    if (types != null) {
                        for (String t : types) {
                            if (t != null && t.contains("/")) mimes.add(t);
                        }
                    }
                    if (mimes.size() == 1) {
                        i.setType(mimes.get(0));
                    } else {
                        i.setType("*/*");
                        if (!mimes.isEmpty()) {
                            i.putExtra(Intent.EXTRA_MIME_TYPES, mimes.toArray(new String[0]));
                        }
                    }
                    if (params != null && params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE) {
                        i.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                    }
                    act.startActivityForResult(i, REQ_FILE);
                } catch (Exception e) {
                    pendingFileCb = null;
                    callback.onReceiveValue(null);
                }
                return true;
            }

            @Override
            public void onPermissionRequest(final PermissionRequest request) {
                final Activity act = getActivity();
                boolean audio = false;
                for (String r : request.getResources()) {
                    if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(r)) audio = true;
                }
                if (!audio) {
                    request.deny();
                    return;
                }
                if (ContextCompat.checkSelfPermission(act, Manifest.permission.RECORD_AUDIO)
                        == PackageManager.PERMISSION_GRANTED) {
                    request.grant(new String[]{PermissionRequest.RESOURCE_AUDIO_CAPTURE});
                } else {
                    request.deny();
                    ActivityCompat.requestPermissions(act,
                            new String[]{Manifest.permission.RECORD_AUDIO}, 9021);
                    toast("請允許麥克風，再按一次語音輸入");
                }
            }
        });
        return wv;
    }

    /** 換另一家（ChatGPT ↔ Gemini）；左右滑或點頂部標題都走這裡 */
    private void switchSite() {
        if (SITES.length < 2) return;
        int idx = 0;
        for (int i = 0; i < SITES.length; i++) {
            if (SITES[i].equals(shown)) idx = i;
        }
        attach(SITES[(idx + 1) % SITES.length]);
        if (container != null) container.setVisibility(View.VISIBLE);
    }

    /** 從畫面左右兩側往內滑就換站，中間滑動留給網頁自己 */
    private static class SwipeWebView extends WebView {
        private final Runnable onSwipe;
        private float downX;
        private float downY;
        private boolean tracking;
        private boolean consumed;

        SwipeWebView(Context context, Runnable onSwipe) {
            super(context);
            this.onSwipe = onSwipe;
        }

        /**
         * 用 dispatchTouchEvent 而不是 onTouchEvent：網頁裡有些元素（影片、可拖曳元件、
         * 輸入框）會把觸控事件吃掉，onTouchEvent 有時收不到，左右兩邊就只剩一邊有感。
         * 這裡用螢幕座標判斷，兩側都能用，中間的滑動照常交給網頁。
         */
        @Override
        public boolean dispatchTouchEvent(MotionEvent e) {
            switch (e.getActionMasked()) {
                case MotionEvent.ACTION_DOWN:
                    downX = e.getRawX();
                    downY = e.getRawY();
                    tracking = true;
                    consumed = false;
                    break;
                case MotionEvent.ACTION_MOVE: {
                    if (!tracking || consumed) break;
                    float dx = e.getRawX() - downX;
                    float dy = Math.abs(e.getRawY() - downY);
                    int w = getRootView().getWidth();
                    if (w <= 0) w = getWidth();
                    boolean edge = downX < w * 0.25f || downX > w * 0.75f;
                    if (edge && Math.abs(dx) > 90 && dy < 80) {
                        consumed = true;
                        tracking = false;
                        // 告訴網頁這一指被取消了，不然它會以為還按著
                        try {
                            MotionEvent cancel = MotionEvent.obtain(e);
                            cancel.setAction(MotionEvent.ACTION_CANCEL);
                            super.dispatchTouchEvent(cancel);
                            cancel.recycle();
                        } catch (Throwable ignored) {
                        }
                        onSwipe.run();
                        return true;
                    }
                    break;
                }
                case MotionEvent.ACTION_UP:
                case MotionEvent.ACTION_CANCEL:
                    tracking = false;
                    if (consumed) return true;
                    break;
                default:
                    break;
            }
            return super.dispatchTouchEvent(e);
        }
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
            restoreStage();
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

    /** 清除所有網站的登入狀態（換帳號用） */
    @PluginMethod
    public void logout(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            CookieManager cm = CookieManager.getInstance();
            cm.removeAllCookies(null);
            cm.flush();
            // DOM storage 盡量只清這兩站的 origin（WebStorage 支援 deleteOrigin）
            try {
                WebStorage ws = WebStorage.getInstance();
                for (String origin : new String[]{
                        "https://chatgpt.com", "https://auth.openai.com",
                        "https://gemini.google.com", "https://accounts.google.com"}) {
                    ws.deleteOrigin(origin);
                }
            } catch (Throwable ignored) {
            }
            pinnedConv.clear();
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

    /** 各站目前的網址與載入狀態，設定頁用來顯示「已登入／未登入」 */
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

    /**
     * 系統檔案選擇器回來時由 MainActivity 轉進來：
     * 把使用者選到的檔案交回給等著的網頁。回傳 true 表示這個請求是我們的。
     */
    public static boolean deliverActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode != REQ_FILE) return false;
        ValueCallback<Uri[]> cb = pendingFileCb;
        pendingFileCb = null;
        if (cb == null) return true;
        if (resultCode != Activity.RESULT_OK || data == null) {
            cb.onReceiveValue(null);
            return true;
        }
        ArrayList<Uri> out = new ArrayList<>();
        ClipData clip = data.getClipData();
        if (clip != null) {
            for (int i = 0; i < clip.getItemCount(); i++) {
                Uri u = clip.getItemAt(i).getUri();
                if (u != null) out.add(u);
            }
        } else if (data.getData() != null) {
            out.add(data.getData());
        }
        cb.onReceiveValue(out.isEmpty() ? null : out.toArray(new Uri[0]));
        return true;
    }

    /** 準備要附給網站的檔案（前端讀好 base64 傳進來） */
    @PluginMethod
    public void setAttachment(PluginCall call) {
        final String name = call.getString("name", "attach");
        final String mime = call.getString("mime", "image/jpeg");
        final String b64 = call.getString("base64", "");
        if (b64 == null || b64.isEmpty()) {
            call.reject("沒有檔案內容");
            return;
        }
        // base64 一條字串塞進網頁會吃掉記憶體，太大就別走這條路
        if (b64.length() > 11000000) {
            call.reject("這個檔案太大（超過 8MB），請換小一點的");
            return;
        }
        try {
            byte[] bytes = Base64.decode(b64, Base64.DEFAULT);
            File dir = new File(getActivity().getCacheDir(), "attach");
            if (!dir.exists() && !dir.mkdirs()) throw new RuntimeException("建立資料夾失敗");
            File f = new File(dir, name.replaceAll("[^A-Za-z0-9._\\-]", "_"));
            FileOutputStream fos = new FileOutputStream(f);
            fos.write(bytes);
            fos.close();
            attachUri = FileProvider.getUriForFile(
                    getActivity(), getActivity().getPackageName() + ".fileprovider", f);
            attachName = name;
            attachMime = (mime == null || mime.isEmpty()) ? "image/jpeg" : mime;
            attachB64 = b64;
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
        attachB64 = "";
        call.resolve();
    }

    // ---------------------------------------------------------------- 下載

    /**
     * 網頁裡按下載。
     * WebView 自己不會存檔，所以一定要接住；而且 Gemini 的下載多半是瀏覽器內的暫存檔
     * （blob:），那種連系統下載器也抓不到，得先在網頁裡讀成資料再寫進手機。
     */
    private void handleDownload(final WebView wv, final String site, final String url,
                                final String mime, final String disposition) {
        if (url == null) return;
        final String dmime = (mime == null || mime.isEmpty()) ? "image/jpeg" : mime;
        final String name = fileNameFrom(disposition, dmime);
        dlog("系統攔到：" + url.substring(0, Math.min(url.length(), 20)) + "… " + name);

        if (url.startsWith("data:")) {
            try {
                int comma = url.indexOf(',');
                byte[] bytes = Base64.decode(url.substring(comma + 1), Base64.DEFAULT);
                String fn = safeName(name, dmime);
                saveDownload(bytes, fn, dmime);
                dlog("資料網址存好：" + fn + " " + bytes.length + " bytes");
                toast("已存到手機的「下載」資料夾：" + fn);
            } catch (Exception e) {
                dlog("資料網址解不開：" + e.getMessage());
            }
            return;
        }
        if (url.startsWith("blob:")) {
            // blob:null 是「沒有來源」的暫存檔，頁面和 App 都讀不到內容（Gemini 的下載就是這種）。
            // 這種情況改存畫面上那張原圖，結果一樣是原尺寸的檔。
            if (url.startsWith("blob:null")) {
                dlog("無來源暫存檔：改存畫面上最大的圖");
                savePageImage(wv, name);
                return;
            }
            wv.evaluateJavascript("window.__webaiDl='';'1'", null);
            wv.evaluateJavascript(blobFetchJs(url), null);
            pollDownload(wv, name, dmime, 0);
            return;
        }
        // 一般網址：自己抓。系統下載器在拿不到登入狀態時會「說成功、檔案卻是空的」，
        // 自己抓才看得到到底有沒有拿到東西，也才存得進手機的下載資料夾。
        downloadHttpAsync(url, name, dmime);
    }

    /** 自己抓檔案（帶登入狀態），存進手機的下載資料夾，成功失敗都給一句提示 */
    private void downloadHttpAsync(final String url, final String name, final String mime) {
        final String cookie = CookieManager.getInstance().getCookie(url);
        new Thread(() -> {
            String fail = null;
            String saved = null;
            try {
                java.net.HttpURLConnection c = (java.net.HttpURLConnection)
                        new java.net.URL(url).openConnection();
                c.setRequestProperty("User-Agent", UA);
                if (cookie != null && !cookie.isEmpty()) c.setRequestProperty("Cookie", cookie);
                c.setInstanceFollowRedirects(true);
                c.setConnectTimeout(20000);
                c.setReadTimeout(60000);
                c.connect();
                int code = c.getResponseCode();
                if (code < 200 || code >= 300) throw new Exception("HTTP " + code);
                java.io.ByteArrayOutputStream bos = new java.io.ByteArrayOutputStream();
                java.io.InputStream is = c.getInputStream();
                byte[] buf = new byte[8192];
                int n;
                while ((n = is.read(buf)) > 0) bos.write(buf, 0, n);
                is.close();
                byte[] bytes = bos.toByteArray();
                if (bytes.length == 0) throw new Exception("檔案是空的");
                String nm = safeName(name, mime);
                saveDownload(bytes, nm, mime);
                saved = nm;
                dlog("自己抓成功：" + nm + " " + bytes.length + " bytes");
            } catch (Exception e) {
                fail = e.getMessage() == null ? "抓不到檔案" : e.getMessage();
                dlog("自己抓失敗：" + fail);
            }
            final String okName = saved;
            final String why = fail;
            ui.post(() -> {
                if (okName != null) toast("已存到手機的「下載」資料夾：" + okName);
                else toast("下載沒成功：" + why);
            });
        }).start();
    }

    /** 把畫面上最大的那張圖用原尺寸存進下載資料夾 */
    private void savePageImage(final WebView wv, String name) {
        final String fn = name.endsWith(".jpg") ? name : name + ".jpg";
        wv.evaluateJavascript(pageImageSaveJs(fn), raw -> {
            String res = unquote(raw);
            if ("noimg".equals(res)) {
                dlog("畫面上找不到大圖");
                ui.post(() -> toast("下載沒接到：這張圖網頁鎖住了，畫面也找不到"));
            } else if ("err".equals(res)) {
                dlog("畫面取圖失敗");
                ui.post(() -> toast("下載沒接到：取圖失敗"));
            } else {
                dlog("改存畫面原圖：" + fn + " " + res);
            }
        });
    }

    private void toast(String msg) {
        try {
            Toast.makeText(getActivity(), msg, Toast.LENGTH_LONG).show();
        } catch (Exception ignored) {
            /* 沒有畫面就安靜 */
        }
    }

    private void pollDownload(final WebView wv, final String name, final String mime, final int tries) {
        ui.postDelayed(() -> wv.evaluateJavascript("String(window.__webaiDl||'')", raw -> {
            final String r = unquote(raw);
            if (r != null && r.startsWith("data:")) {
                try {
                    int comma = r.indexOf(',');
                    byte[] bytes = Base64.decode(r.substring(comma + 1), Base64.DEFAULT);
                    saveDownload(bytes, name, mime);
                    dlog("暫存檔存好：" + name + " " + bytes.length + " bytes");
                    toast("已存到手機的「下載」資料夾：" + name);
                } catch (Exception e) {
                    dlog("暫存檔解不開：" + e.getMessage());
                }
                return;
            }
            if (tries < 40) {
                pollDownload(wv, name, mime, tries + 1);
            } else {
                dlog("暫存檔讀取逾時");
            }
        }), 250L);
    }

    private String blobFetchJs(String url) {
        return "(function(){try{fetch(" + JSONObject.quote(url) + ",{credentials:'include'})"
                + ".then(function(r){return r.blob();})"
                + ".then(function(b){var fr=new FileReader();"
                + "fr.onload=function(){window.__webaiDl=fr.result;};"
                + "fr.onerror=function(){window.__webaiDl='';};"
                + "fr.readAsDataURL(b);})"
                + ".catch(function(){window.__webaiDl='';});"
                + "return 'started';}catch(e){return 'err';}})()";
    }

    /**
     * 在網頁裡攔下載。
     * Gemini 這類網頁是用 JS 產生暫存檔再自己按一下連結，這種完全不會經過
     * WebView 的下載事件，只能在頁面裡把點擊接住、把內容讀出來交給 App。
     */
    private String downloadHookJs() {
        return "(function(){try{"
                + "if(window.__webaiDlHook)return 'ok';window.__webaiDlHook=1;"
                + "window.__webaiLog=window.__webaiLog||[];"
                + "function log(k,v){try{var a=window.__webaiLog;"
                + "a.push(k+' · '+String(v).slice(0,60));if(a.length>40)a.shift();}catch(e){}}"
                + "function take(a){try{if(a.__webaiTaken)return false;a.__webaiTaken=1;"
                + "var href=a.href||a.getAttribute('href')||'';"
                + "if(href.indexOf('blob:')!==0&&href.indexOf('data:')!==0)return false;"
                + "var name=a.getAttribute('download')||'ai-download';"
                + "log('接到下載',href.slice(0,24)+' '+name);"
                + "if(href.indexOf('data:')===0){"
                + "log('直接給內容',href.length+' chars');"
                + "if(window.WebAINative)window.WebAINative.save(href,name);return true;}"
                + "fetch(href).then(function(r){return r.blob();}).then(function(b){"
                + "log('讀到暫存檔',b.size+' bytes');"
                + "var fr=new FileReader();"
                + "fr.onload=function(){if(window.WebAINative)window.WebAINative.save(fr.result,name);"
                + "else log('沒有橋接','save 叫不到');};"
                + "fr.onerror=function(){log('轉檔失敗','FileReader');};"
                + "fr.readAsDataURL(b);"
                + "}).catch(function(e){log('讀不到暫存檔',String(e).slice(0,30));});"
                + "return true;}catch(err){log('接手出錯',String(err).slice(0,30));return false;}}"
                // 一、頁面上真正的點擊（包括網頁自己派送的）
                + "document.addEventListener('click',function(e){try{"
                + "var t=e.target;var a=(t&&t.closest)?t.closest('a[download]'):null;"
                + "if(!a)return;var h=a.href||a.getAttribute('href')||'';"
                + "if(h.indexOf('blob:')!==0&&h.indexOf('data:')!==0){log('一般網址',h.slice(0,40));return;}"
                + "if(take(a)){e.preventDefault();e.stopPropagation();}"
                + "}catch(err){}},true);"
                // 二、程式自己按的那一下（Gemini 多半是這條，不會有人真的點）
                + "try{var oc=HTMLAnchorElement.prototype.click;"
                + "HTMLAnchorElement.prototype.click=function(){"
                + "try{if(this.hasAttribute&&this.hasAttribute('download')&&take(this))return;"
                + "}catch(e){log('假點擊出錯',String(e).slice(0,30));}"
                + "return oc.apply(this,arguments);};}catch(e){}"
                // 三、用新視窗開暫存檔
                + "try{var ow=window.open;window.open=function(u){"
                + "try{if(u&&(String(u).indexOf('blob:')===0||String(u).indexOf('data:')===0)){"
                + "var a=document.createElement('a');a.href=String(u);a.download='ai-download';"
                + "if(take(a))return null;}}catch(e){}"
                + "return ow.apply(window,arguments);};}catch(e){}"
                + "log('攔截已裝','v2');"
                + "return 'ok';}catch(e){return 'err';}})()";
    }

    private static boolean allowedSaveMime(String mime) {
        if (mime == null) return false;
        String m = mime.toLowerCase(java.util.Locale.ROOT);
        return m.startsWith("image/") || m.startsWith("video/") || m.startsWith("audio/")
                || m.equals("application/pdf") || m.startsWith("text/");
    }

    private String safeName(String n, String mime) {
        String base = (n == null || n.trim().isEmpty()) ? "ai-download" : n.trim();
        base = base.replaceAll("[\\\\/:*?\"<>|]", "_");
        // 副檔名白名單：網頁給的 .apk/.html/.js 等一律換成依 mime 的安全副檔名
        int dot = base.lastIndexOf('.');
        if (dot > 0) {
            String ext = base.substring(dot + 1).toLowerCase(java.util.Locale.ROOT);
            java.util.Set<String> ok = new java.util.HashSet<>(Arrays.asList(
                    "jpg", "jpeg", "png", "webp", "gif", "mp4", "mov", "mp3", "wav", "m4a", "pdf", "txt", "md"));
            if (ok.contains(ext)) return base;
            base = base.substring(0, dot);
        }
        String ext = ".jpg";
        if ("image/png".equals(mime)) ext = ".png";
        else if ("image/webp".equals(mime)) ext = ".webp";
        else if ("application/pdf".equals(mime)) ext = ".pdf";
        else if (mime != null && mime.startsWith("video/")) ext = ".mp4";
        else if (mime != null && mime.startsWith("audio/")) ext = ".mp3";
        return base + ext;
    }

    /** 存到手機的「下載」資料夾，事後在檔案管理員找得到 */
    private void saveDownload(byte[] bytes, String name, String mime) {
        if (bytes == null || bytes.length == 0) return;
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                ContentValues v = new ContentValues();
                v.put(MediaStore.MediaColumns.DISPLAY_NAME, name);
                v.put(MediaStore.MediaColumns.MIME_TYPE, mime);
                v.put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
                Uri uri = getActivity().getContentResolver()
                        .insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, v);
                if (uri != null) {
                    OutputStream os = getActivity().getContentResolver().openOutputStream(uri);
                    if (os != null) {
                        os.write(bytes);
                        os.close();
                    }
                }
            } else {
                File dir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS);
                if (!dir.exists() && !dir.mkdirs()) return;
                File f = new File(dir, name);
                FileOutputStream fos = new FileOutputStream(f);
                fos.write(bytes);
                fos.close();
            }
        } catch (Exception ignored) {
            /* 沒權限就只留網頁上的那份 */
        }
    }

    private String fileNameFrom(String disposition, String mime) {
        String ext = ".jpg";
        if ("image/png".equals(mime)) ext = ".png";
        else if ("image/webp".equals(mime)) ext = ".webp";
        else if ("application/pdf".equals(mime)) ext = ".pdf";
        else if (mime != null && mime.startsWith("video/")) ext = ".mp4";
        else if (mime != null && mime.startsWith("audio/")) ext = ".mp3";
        if (disposition != null) {
            int i = disposition.indexOf("filename=");
            if (i >= 0) {
                String n = disposition.substring(i + 9).replace("\"", "").trim();
                int semi = n.indexOf(';');
                if (semi > 0) n = n.substring(0, semi);
                if (n.length() > 0) return n;
            }
        }
        return "ai-image-" + System.currentTimeMillis() + ext;
    }

    // ---------------------------------------------------------------- 送出

    /**
     * 這句話是不是在叫 AI 生圖。
     * 使用者不會照固定說法打，所以除了常見句型，
     * 只要「圖／圖片／插畫…」和「生成／畫／做／設計…」一起出現就當生圖。
     */
    private static boolean looksLikeImage(String t) {
        if (t == null) return false;
        String s = t.toLowerCase();
        String[] keys = {
                "生成圖片", "生成一張", "產生圖片", "產生一張", "畫一張", "畫一幅", "畫個",
                "幫我畫", "幫我生成", "繪製", "插畫", "生圖", "來一張圖", "做一張圖",
                "設計一張", "generate an image", "create an image", "draw an image", "draw me",
                "make an image", "make a picture", "image of", "picture of", "imagine"
        };
        for (String k : keys) {
            if (s.contains(k)) return true;
        }
        final boolean subject = s.contains("圖") || s.contains("海報") || s.contains("貼圖")
                || s.contains("桌布") || s.contains("照片") || s.contains("image")
                || s.contains("picture") || s.contains("drawing");
        final boolean action = s.contains("生成") || s.contains("畫") || s.contains("做")
                || s.contains("設計") || s.contains("給我") || s.contains("來一張")
                || s.contains("generate") || s.contains("draw") || s.contains("make")
                || s.contains("create");
        return subject && action;
    }

    /**
     * 送出：only 有值就只送那一家，空白就全部一起送。
     */
    @PluginMethod
    public void ask(PluginCall call) {
        final String text = call.getString("text", "");
        final String rid = call.getString("requestId", String.valueOf(System.currentTimeMillis()));
        final String only = call.getString("only", "");
        final boolean forceSingle = Boolean.TRUE.equals(call.getBoolean("forceSingle", false));
        // 使用者常常是直接在輸入框打「請幫我生成一張圖片：…」就按發送，
        // 這種不會帶 image 旗標，所以從句子自己判斷，不然永遠不會去把圖抓回來
        final boolean image = Boolean.TRUE.equals(call.getBoolean("image", false))
                || looksLikeImage(text);
        // v0.50.96：ask_web_ai 走背景模式（離屏＋前景服務），手動發送維持原畫面
        final boolean background = Boolean.TRUE.equals(call.getBoolean("background", false));
        if (text == null || text.trim().isEmpty()) {
            call.reject("沒有內容");
            return;
        }
        if (!askBusy.compareAndSet(false, true)) {
            call.reject("上一場還在送出中，等它完成再送");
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
            askState = new AskState(rid, targets.size(), background, new ArrayList<>(targets));
            // 看門狗：任何一站沒走到 markFinished，4 分鐘後也要釋放，別把 ask 鎖死；
            // 背景模式還要把錯誤交回 CEO 並收掉前景服務，不能只默默釋放
            ui.postDelayed(() -> {
                if (askState != null && rid.equals(askState.rid)) {
                    if (askState.background) {
                        cancelAskLocked("等太久沒有回答（背景逾時），已停止這次網頁版 AI 調用。");
                    } else {
                        askState = null;
                        askBusy.set(false);
                        hideStage();
                    }
                }
            }, 240000L);
            for (String s : SITES) {
                TextView row = ovRows.get(s);
                if (row != null) {
                    row.setVisibility(targets.contains(s) ? View.VISIBLE : View.GONE);
                    row.setText(labelOf(s) + " · 排隊中…");
                }
            }
            attach(targets.get(0));
            layoutViews(targets.size() > 1);
            if (background) {
                // 離屏舞台：同一個 WebView（共享 cookie／登入）全尺寸保持 VISIBLE
                // 讓 renderer 不節流，但 alpha 0 且不吃觸控，使用者照常操作 App；
                // 切背景／關螢幕後由 WebAiService 前景服務＋wake lock＋心跳撐住。
                offscreenStage();
                WebAiService.start(getContext(), labelOf(targets.get(0)));
                for (String site : targets) {
                    WebView wv = views.get(site);
                    if (wv != null) {
                        try { wv.onResume(); } catch (Throwable ignored) { }
                        try { wv.resumeTimers(); } catch (Throwable ignored) { }
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                            try {
                                wv.setRendererPriorityPolicy(
                                        WebView.RENDERER_PRIORITY_IMPORTANT, false);
                            } catch (Throwable ignored) { }
                        }
                    }
                }
            } else {
                restoreStage();
                if (titleView != null) titleView.setText(targets.size() > 1 ? "同時送出" : labelOf(targets.get(0)));
                if (ovSub != null) {
                    ovSub.setText(targets.size() > 1
                            ? "全部同時跑，好了會自動收起"
                            : "只送給 " + labelOf(targets.get(0)) + "，好了會自動收起");
                }
                if (overlay != null) overlay.setVisibility(View.VISIBLE);
                container.setVisibility(View.VISIBLE);
            }
            for (String site : targets) {
                // ChatGPT 的編輯器不接受程式塞字，改用它支援的網址直接帶問題過去；
                // 有附件時才退回填字流程（網址帶不了檔案）。
                // 從「紀錄」挑了舊對話之後，要留在那段對話裡接著問，不能再開新對話。
                if ("chatgpt".equals(site) && attachUri == null && !pinnedConv.containsKey(site)) {
                    startAskByUrl(site, text, rid, image);
                } else if ("chatgpt".equals(site) && pinnedConv.containsKey(site)) {
                    startAskPinned(site, text, rid, image);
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

    // ---------------------------------------------------------------- 紀錄（網站自己的對話）

    /** 收起「處理中」那一層；有送出流程正在跑時不要動它 */
    private void hideStage() {
        if (askState != null) return;
        if (overlay != null) overlay.setVisibility(View.GONE);
        restoreStage();
        if (container != null) container.setVisibility(View.GONE);
        if (titleView != null) titleView.setText("");
        if (ovTitle != null) ovTitle.setText("正在發送");
        if (ovSub != null) ovSub.setText("好了會自動收起");
        for (String x : SITES) {
            TextView row = ovRows.get(x);
            if (row != null) row.setVisibility(View.VISIBLE);
        }
    }

    /**
     * 背景模式離屏舞台（v0.50.96）：容器全尺寸 VISIBLE（renderer 不節流、
     * DOM 排版與點擊座標正常），但 alpha 0、不吃觸控、不搶焦點，
     * 使用者看到與操作到的仍是底下的 App。
     */
    private void offscreenStage() {
        ensureContainer();
        if (overlay != null) overlay.setVisibility(View.GONE);
        if (topBar != null) topBar.setVisibility(View.INVISIBLE);
        container.setAlpha(0f);
        container.setClickable(false);
        container.setFocusable(false);
        container.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS);
        for (WebView wv : views.values()) {
            wv.setClickable(false);
            wv.setFocusable(false);
            wv.setFocusableInTouchMode(false);
        }
        container.setVisibility(View.VISIBLE);
    }

    /** 還原舞台外觀（手動開啟、交接、收尾時）；不改 visibility，由呼叫端決定 */
    private void restoreStage() {
        if (container == null) return;
        if (topBar != null) topBar.setVisibility(View.VISIBLE);
        container.setAlpha(1f);
        container.setClickable(true);
        container.setFocusable(true);
        container.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_AUTO);
        for (WebView wv : views.values()) {
            wv.setClickable(true);
            wv.setFocusable(true);
            wv.setFocusableInTouchMode(true);
        }
    }

    /** WebAiService 每秒心跳：喚醒目標 WebView 的 timers（背景／關螢幕不被節流） */
    public static void heartbeatBackground() {
        WebAIPlugin p = instanceRef == null ? null : instanceRef.get();
        if (p == null || p.askState == null || !p.askState.background) return;
        for (String site : p.askState.targets) {
            WebView wv = p.views.get(site);
            if (wv == null) continue;
            try { wv.onResume(); } catch (Throwable ignored) { }
            try { wv.resumeTimers(); } catch (Throwable ignored) { }
        }
    }

    /** 通知列「停止」／前景服務逾時：取消進行中的背景 ask，錯誤交回 CEO */
    public static void cancelBackgroundAsk() {
        WebAIPlugin p = instanceRef == null ? null : instanceRef.get();
        if (p == null) return;
        p.ui.post(() -> {
            if (p.askState != null && p.askState.background) {
                p.cancelAskLocked("已從通知列停止這次網頁版 AI 調用。");
            }
        });
    }

    /** 取消整場 ask（UI 執行緒）：未完成的站以錯誤收尾，走正常 markFinished 收尾 */
    private void cancelAskLocked(String message) {
        AskState st = askState;
        if (st == null || st.cancelled) return;
        st.cancelled = true;
        for (String site : new ArrayList<>(st.targets)) {
            if (!st.finished.contains(site)) {
                notifyState(st.rid, site, "error", message);
                markFinished(site);
            }
        }
        if (st.targets.isEmpty()) {
            askState = null;
            askBusy.set(false);
            restoreStage();
            if (container != null) container.setVisibility(View.GONE);
            WebAiService.stop(getContext(), "", "");
        }
    }

    /**
     * 登入／驗證牆偵測（v0.50.96）：回 "login"／"captcha"／null。
     * 只認網址落在登入／挑戰頁，或頁面出現明確的驗證字樣，
     * 避免把回答內容裡提到「登入」誤判成交接。
     */
    private static String classifyBlock(String url, String text) {
        String u = url == null ? "" : url.toLowerCase(java.util.Locale.ROOT);
        if (u.contains("challenges.cloudflare.com") || u.contains("/cdn-cgi/challenge")
                || u.contains("recaptcha") || u.contains("hcaptcha")) {
            return "captcha";
        }
        if (u.contains("accounts.google.com/signin") || u.contains("accounts.google.com/v3/signin")
                || u.contains("auth.openai.com") || u.contains("login.microsoftonline.com")
                || u.contains("appleid.apple.com/auth") || u.contains("/auth/login")
                || u.contains("/login")) {
            return "login";
        }
        String t = text == null ? "" : text;
        String low = t.toLowerCase(java.util.Locale.ROOT);
        if (low.contains("verify you are human") || low.contains("confirm you are human")
                || t.contains("確認您是人類") || t.contains("確認你是人類")
                || t.contains("我不是機器人") || low.contains("i'm not a robot")
                || low.contains("unusual activity") && low.contains("verify")) {
            return "captcha";
        }
        return null;
    }

    /**
     * 需要使用者處理時交接（v0.50.96）：把 App 拉回前景、直接打開該站頁面，
     * 錯誤訊息帶 handoff: 前綴，CEO 層據此走既有 handoff 流程等使用者回覆。
     */
    private void handoffToUser(String site, String rid, String reason) {
        if (askState != null && rid.equals(askState.rid)) askState.handoff = true;
        String label = labelOf(site);
        String what = "captcha".equals(reason) ? "需要完成驗證" : "需要重新登入";
        WebAiService.bringToForeground(getContext(), site, reason, label);
        ui.post(() -> {
            try {
                attach(site);
                if (overlay != null) overlay.setVisibility(View.GONE);
                restoreStage();
                container.setVisibility(View.VISIBLE);
            } catch (Throwable ignored) {
            }
        });
        notifyState(rid, site, "error",
                "handoff:" + reason + ":" + label + " " + what + "，已打開頁面交給使用者處理。");
        markFinished(site);
    }

    /** 短暫把網頁顯示出來（被藏起來的網頁 JS 會被節流，點選單、讀清單都會失敗） */
    private void showStage(String title, String sub) {
        ensureContainer();
        restoreStage();
        layoutViews(false);
        if (titleView != null) titleView.setText(title);
        if (ovTitle != null) ovTitle.setText(title);
        if (ovSub != null) ovSub.setText(sub);
        for (String x : SITES) {
            TextView row = ovRows.get(x);
            if (row != null) row.setVisibility(View.GONE);
        }
        if (overlay != null) overlay.setVisibility(View.VISIBLE);
        if (container != null) container.setVisibility(View.VISIBLE);
    }

    /**
     * 按「紀錄」：讀這家網站自己的對話清單。
     * 先把它的側邊清單打開、等它載入，再讀連結；讀完按 Esc 收起來。
     */
    @PluginMethod
    public void history(PluginCall call) {
        final String site = call.getString("site", "chatgpt");
        getActivity().runOnUiThread(() -> {
            final WebView wv = ensureView(site);
            shown = site;
            showStage(labelOf(site), "讀取對話清單…");
            wv.evaluateJavascript(openDrawerJs(site), r0 -> {
                dlog("開啟對話清單 → " + unquote(r0));
                ui.postDelayed(() -> wv.evaluateJavascript(readHistoryJs(site), raw -> {
                    JSObject o = new JSObject();
                    o.put("site", site);
                    int count = 0;
                    try {
                        JSONObject jo = new JSONObject(unquote(raw));
                        JSONArray items = jo.optJSONArray("items");
                        o.put("items", items == null ? new JSONArray() : items);
                        count = items == null ? 0 : items.length();
                    } catch (Exception e) {
                        o.put("items", new JSONArray());
                    }
                    dlog("讀到 " + count + " 段對話");
                    call.resolve(o);
                    wv.evaluateJavascript(closeDrawerJs(), null);
                    ui.postDelayed(WebAIPlugin.this::hideStage, 400L);
                }), 1600L);
            });
        });
    }

    /** 使用者在「紀錄」挑了一段對話：切過去，之後的發送接著留在那段對話裡 */
    @PluginMethod
    public void openConversation(PluginCall call) {
        final String site = call.getString("site", "chatgpt");
        final String url = call.getString("url", "");
        if (url == null || url.trim().isEmpty()) {
            call.reject("沒有網址");
            return;
        }
        getActivity().runOnUiThread(() -> {
            final WebView wv = ensureView(site);
            shown = site;
            showStage(labelOf(site), "切換對話…");
            pinnedConv.put(site, url);
            pageReady.put(site, false);
            wv.loadUrl(url);
            JSObject o = new JSObject();
            o.put("ok", true);
            call.resolve(o);
            ui.postDelayed(new Runnable() {
                int tries = 0;

                @Override
                public void run() {
                    if (Boolean.TRUE.equals(pageReady.get(site)) || tries++ > 20) {
                        ui.postDelayed(WebAIPlugin.this::hideStage, 700L);
                        return;
                    }
                    ui.postDelayed(this, 500);
                }
            }, 1000L);
        });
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

    // ---------------------------------------------------------------- 檢查（現場資料）

    /** 下載過程的紀錄：每做一步就留一行，出問題時看得到走到哪 */
    private void dlog(String s) {
        try {
            String t = new java.text.SimpleDateFormat("HH:mm:ss", java.util.Locale.TAIWAN)
                    .format(new java.util.Date());
            dlLog.add(t + " " + s);
            while (dlLog.size() > 20) dlLog.remove(0);
        } catch (Exception ignored) {
            /* 紀錄失敗不影響下載 */
        }
    }

    /** 按右上「檢查」：把這個網頁當下真正看得到的東西列出來 */
    private void runInspect(String site) {
        WebView wv = views.get(site);
        if (wv == null) return;
        wv.evaluateJavascript(probeJs(site), raw -> {
            StringBuilder sb = new StringBuilder(formatProbe(unquote(raw)));
            String snd = lastSend.get(site);
            if (snd != null && !snd.isEmpty()) {
                sb.append("\n── 上一次送出方式 ──\n").append(snd).append('\n');
            }
            String wait = lastWait.get(site);
            if (wait != null && !wait.isEmpty()) {
                sb.append("\n── 上一次送出 ──\n").append(wait).append('\n');
            }
            String last = lastResult.get(site);
            if (last != null && !last.isEmpty()) {
                sb.append("\n── 上一次交回 App ──\n").append(last).append('\n');
            }
            sb.append("\n── 動作紀錄 ──\n");
            if (dlLog.isEmpty()) {
                sb.append("（還沒有任何送出或下載動作）");
            } else {
                for (String l : dlLog) sb.append(l).append('\n');
            }
            final String body = sb.toString();
            ui.post(() -> showDialog("檢查 · " + labelOf(site), body));
        });
    }

    private void showDialog(String title, String text) {
        Activity act = getActivity();
        if (act == null) return;
        TextView tv = new TextView(act);
        tv.setText(text);
        tv.setTextSize(12f);
        tv.setPadding(dp(16), dp(8), dp(16), dp(8));
        tv.setTextIsSelectable(true);
        ScrollView sv = new ScrollView(act);
        sv.addView(tv);
        new AlertDialog.Builder(act)
                .setTitle(title)
                .setView(sv)
                .setPositiveButton("關", null)
                .show();
    }

    /** 在網頁裡量一次現況：輸入框、送出鈕、回覆區塊、圖片、攔截與橋接有沒有活著 */
    private String probeJs(String site) {
        return "(function(){try{"
                + "var o={url:String(location.href).slice(0,90),"
                + "hook:!!window.__webaiDlHook,bridge:!!window.WebAINative};"
                + "var s=" + inputSelectors(site) + ";var el=null,si=-1;"
                + "for(var i=0;i<s.length;i++){var c=document.querySelector(s[i]);"
                + "if(c){el=c;si=i;break;}}"
                + "o.input=si;o.inputLen=-1;"
                + "if(el){o.inputLen=(el.tagName==='TEXTAREA'||el.tagName==='INPUT')"
                + "?(el.value||'').length:((el.innerText||el.textContent||'').trim()).length;}"
                + "var all=document.querySelectorAll('button,[role=\"button\"]');var sb=null;"
                + "for(var j=0;j<all.length;j++){var b=all[j];"
                + "var nm=((b.getAttribute('aria-label')||'')+' '+(b.getAttribute('data-testid')||'')"
                + "+' '+(b.getAttribute('title')||'')+' '+(b.getAttribute('class')||'')"
                + "+' '+(b.innerText||b.textContent||'')).toLowerCase();"
                + "if(/send|submit|傳送|送出|發送/.test(nm)){sb=b;break;}}"
                + "o.sendBtn=sb?(String(sb.getAttribute('aria-label')||sb.getAttribute('data-testid')"
                + "||sb.innerText||'?')).trim().slice(0,30)"
                + "+(sb.disabled?'（不可按）':'（可按）'):'沒有';"
                // 輸入框附近有哪些按鈕、叫什麼名字：送出鈕叫什麼一眼就看到
                + "var nb=[];if(el){var rr=el.getBoundingClientRect();"
                + "for(var q=0;q<all.length&&nb.length<6;q++){var bq=all[q];"
                + "var rq=bq.getBoundingClientRect();"
                + "if(rq.width<10||rq.height<10)continue;"
                + "if(rq.top>rr.bottom+140||rq.bottom<rr.top-140)continue;"
                + "var nq=String(bq.getAttribute('aria-label')||bq.getAttribute('data-testid')"
                + "||bq.getAttribute('title')||'').slice(0,18);"
                + "nb.push((nq||'(無名)')+' @'+Math.round(rq.left)+','+Math.round(rq.top)"
                + "+' '+Math.round(rq.width)+'x'+Math.round(rq.height));}}"
                + "o.btns=nb;"
                + "var ts=" + turnSelectors(site) + ";o.turns=0;"
                + "for(var k=0;k<ts.length;k++){var f=document.querySelectorAll(ts[k]);"
                + "if(f&&f.length){o.turns=f.length;o.turnSel=ts[k];break;}}"
                + "var rs=" + readSelectors(site) + ";o.msgs=0;"
                + "for(var k2=0;k2<rs.length;k2++){var g=document.querySelectorAll(rs[k2]);"
                + "if(g&&g.length){o.msgs=g.length;o.readSel=rs[k2];break;}}"
                + "var im=document.querySelectorAll('img');var big=[];"
                + "for(var z=0;z<im.length;z++){var e=im[z];var r=e.getBoundingClientRect();"
                + "var w=Math.max(e.naturalWidth||0,Math.round(r.width));"
                + "var h=Math.max(e.naturalHeight||0,Math.round(r.height));"
                + "if(Math.max(w,h)<120)continue;"
                + "big.push({w:w,h:h,u:String(e.currentSrc||e.src||'').slice(0,44)});}"
                + "big.sort(function(a,b){return b.w*b.h-a.w*a.h;});"
                + "o.imgN=im.length;o.big=big.slice(0,5);"
                + "o.log=(window.__webaiLog||[]).slice(-10);"
                + "return JSON.stringify(o);}catch(e){return JSON.stringify({err:String(e)});}})()";
    }

    /** 把 probeJs 的結果排成人看得懂的一段字 */
    private String formatProbe(String raw) {
        StringBuilder sb = new StringBuilder();
        try {
            JSONObject o = new JSONObject(raw);
            if (o.has("err")) return "讀不到頁面：" + o.optString("err");
            sb.append("網址：").append(o.optString("url")).append('\n');
            int input = o.optInt("input", -1);
            int ilen = o.optInt("inputLen", -1);
            sb.append("輸入框：").append(input < 0 ? "沒找到" : "找到（第 " + (input + 1) + " 條規則）")
                    .append(input < 0 ? "" : "，裡面 " + ilen + " 字").append('\n');
            sb.append("送出鈕：").append(o.optString("sendBtn", "沒有")).append('\n');
            JSONArray btns = o.optJSONArray("btns");
            if (btns != null && btns.length() > 0) {
                sb.append("輸入框附近的按鈕：\n");
                for (int i = 0; i < btns.length(); i++) {
                    sb.append("　").append(btns.optString(i, "")).append('\n');
                }
            }
            sb.append("回覆區塊：").append(o.optInt("turns", 0)).append(" 則")
                    .append(o.optString("turnSel", "").isEmpty() ? "（沒有規則命中）"
                            : "（用 " + o.optString("turnSel") + "）").append('\n');
            sb.append("讀文字的區塊：").append(o.optInt("msgs", 0)).append(" 則")
                    .append(o.optString("readSel", "").isEmpty() ? "（沒有規則命中）"
                            : "（用 " + o.optString("readSel") + "）").append('\n');
            sb.append("網頁攔截：").append(o.optBoolean("hook") ? "有" : "沒有")
                    .append("　存檔橋接：").append(o.optBoolean("bridge") ? "有" : "沒有").append('\n');
            sb.append("頁面圖片：").append(o.optInt("imgN", 0)).append(" 張（大的列在下面）\n");
            JSONArray big = o.optJSONArray("big");
            if (big == null || big.length() == 0) {
                sb.append("　（沒有大張的圖）\n");
            } else {
                for (int i = 0; i < big.length(); i++) {
                    JSONObject b = big.optJSONObject(i);
                    if (b == null) continue;
                    sb.append("　").append(b.optInt("w")).append("×").append(b.optInt("h"))
                            .append("　").append(b.optString("u")).append('\n');
                }
            }
            JSONArray log = o.optJSONArray("log");
            if (log != null && log.length() > 0) {
                sb.append("── 網頁裡的紀錄 ──\n");
                for (int i = 0; i < log.length(); i++) sb.append(log.optString(i, "")).append('\n');
            }
        } catch (Exception e) {
            return "檢查失敗：" + e.getMessage() + "\n原始：" + raw;
        }
        return sb.toString();
    }

    /** 卡片上的「存原圖」：拿網頁裡的原始網址，抓原尺寸的檔存進下載資料夾 */
    @PluginMethod
    public void saveRemote(PluginCall call) {
        final String url = call.getString("url", "");
        final String name = call.getString("name", "ai-original");
        if (url == null || url.isEmpty()) {
            call.reject("沒有圖片的網址");
            return;
        }
        dlog("存原圖：" + url.substring(0, Math.min(url.length(), 24)) + "…");
        JSObject o = new JSObject();
        o.put("started", true);
        call.resolve(o);
        try {
            if (url.startsWith("data:")) {
                int comma = url.indexOf(',');
                byte[] bytes = Base64.decode(url.substring(comma + 1), Base64.DEFAULT);
                String fn = safeName(name, "image/jpeg");
                saveDownload(bytes, fn, "image/jpeg");
                dlog("資料網址存好：" + fn + " " + bytes.length + " bytes");
                toast("已存到手機的「下載」資料夾：" + fn);
                return;
            }
            downloadHttpAsync(url, name, "image/jpeg");
        } catch (Throwable t) {
            dlog("存原圖失敗：" + t);
            toast("原圖存不下來：" + (t.getMessage() == null ? "出錯了" : t.getMessage()));
        }
    }

    /**
     * 卡片上的「存原圖」：存網站給的原尺寸檔。
     * 一定要在畫面執行緒做——WebView 從別條執行緒叫會直接讓 App 當掉。
     */
    @PluginMethod
    public void savePage(PluginCall call) {
        final String want = call.getString("site", shown);
        final String name = call.getString("name", "ai-image-" + System.currentTimeMillis());
        final String url = call.getString("url", "");
        final String s = Arrays.asList(SITES).contains(want) ? want : shown;
        final WebView wv = views.get(s);
        if (wv == null) {
            call.reject("這個網頁還沒開");
            return;
        }
        dlog("存原圖（" + s + "）：" + (url == null || url.isEmpty()
                ? "畫面上最大的圖" : url.substring(0, Math.min(url.length(), 24)) + "…"));
        JSObject o = new JSObject();
        o.put("started", true);
        call.resolve(o);
        getActivity().runOnUiThread(() -> {
            try {
                saveRawImage(wv, url, name);
            } catch (Throwable t) {
                dlog("存原圖失敗：" + t);
                toast("原圖存不下來：" + (t.getMessage() == null ? "出錯了" : t.getMessage()));
            }
        });
    }

    /** 原尺寸存檔：https 直接抓檔；頁面內的 blob／data 分塊搬回 App */
    private void saveRawImage(final WebView wv, final String url, final String name) {
        if (url != null && url.startsWith("https://")) {
            downloadHttpAsync(url, name, "image/jpeg");
            return;
        }
        wv.evaluateJavascript(rawGrabJs(url), r -> {
            final String res = unquote(r);
            dlog("原圖讀取 → " + res);
            if ("noimg".equals(res) || "err".equals(res)) {
                toast("原圖抓不回來，改存畫面上那張");
                savePageImage(wv, stripImageExt(name) + ".jpg");
                return;
            }
            pullRaw(wv, stripImageExt(name), 0);
        });
    }

    private static String stripImageExt(String name) {
        if (name == null || name.isEmpty()) return "ai-image-" + System.currentTimeMillis();
        String n = name.replaceAll("\\.(jpg|jpeg|png|webp)$", "");
        return n.isEmpty() ? "ai-image-" + System.currentTimeMillis() : n;
    }

    private static String extForMime(String mime) {
        if (mime == null) return ".jpg";
        String m = mime.toLowerCase();
        if (m.contains("png")) return ".png";
        if (m.contains("webp")) return ".webp";
        if (m.contains("gif")) return ".gif";
        return ".jpg";
    }

    /** 等網頁把原檔讀成資料（最長 60 秒），好了就開始分塊搬 */
    private void pullRaw(final WebView wv, final String base, final int tries) {
        wv.evaluateJavascript("(function(){try{var r=window.__webaiRaw||{ready:0,mime:'',d:''};"
                        + "return JSON.stringify({ready:r.ready||0,mime:r.mime||'',"
                        + "len:String(r.d||'').length});}catch(e){return JSON.stringify({ready:-1});}})()",
                raw -> {
                    int ready = 0;
                    String mime = "image/jpeg";
                    int len = 0;
                    try {
                        JSONObject o = new JSONObject(unquote(raw));
                        ready = o.optInt("ready", 0);
                        mime = o.optString("mime", "image/jpeg");
                        len = o.optInt("len", 0);
                    } catch (Exception ignored) {
                        /* 還沒好 */
                    }
                    if (ready == 1 && len > 0) {
                        pullChunk(wv, base, mime, len, 0, new StringBuilder(len + 1024));
                        return;
                    }
                    if (ready < 0 || tries >= 120) {
                        dlog("原圖讀不到：" + (ready < 0 ? "失敗" : "逾時"));
                        toast("原圖抓不回來，改存畫面上那張");
                        savePageImage(wv, base + ".jpg");
                        return;
                    }
                    ui.postDelayed(() -> pullRaw(wv, base, tries + 1), 500L);
                });
    }

    /** 分塊搬：一次搬 20 萬字，避免好幾 MB 的字串一口氣跨過橋造成記憶體爆掉 */
    private static final int RAW_CHUNK = 200000;

    private void pullChunk(final WebView wv, final String base, final String mime,
                           final int total, final int at, final StringBuilder sb) {
        final int end = Math.min(total, at + RAW_CHUNK);
        wv.evaluateJavascript("window.__webaiRaw.d.slice(" + at + "," + end + ")", raw -> {
            try {
                sb.append(unquote(raw));
            } catch (Throwable ignored) {
                /* 這段沒拿到就少一段，最後解碼會失敗，會走提示 */
            }
            if (end < total) {
                pullChunk(wv, base, mime, total, end, sb);
                return;
            }
            try {
                final String data = sb.toString();
                final int comma = data.indexOf(',');
                if (comma < 0) throw new Exception("資料不完整");
                byte[] bytes = Base64.decode(data.substring(comma + 1), Base64.DEFAULT);
                if (bytes.length == 0) throw new Exception("檔案是空的");
                final String fn = safeName(base + extForMime(mime),
                        (mime == null || mime.isEmpty()) ? "image/jpeg" : mime);
                saveDownload(bytes, fn, (mime == null || mime.isEmpty()) ? "image/jpeg" : mime);
                dlog("原圖存好：" + fn + " " + bytes.length + " bytes");
                toast("已存到手機的「下載」資料夾：" + fn);
            } catch (Throwable t) {
                dlog("原圖解碼失敗：" + t);
                toast("原圖存不下來，改存畫面上那張");
                savePageImage(wv, base + ".jpg");
            }
        });
    }

    /** 卡片上的「帶回畫面」：把網頁當下看得到的畫面截成一張圖交回去 */
    @PluginMethod
    public void snapshot(PluginCall call) {
        final String want = call.getString("site", shown);
        final String s = Arrays.asList(SITES).contains(want) ? want : shown;
        getActivity().runOnUiThread(() -> {
            ensureContainer();
            final WebView wv = ensureView(s);
            shown = s;
            if (titleView != null) titleView.setText(labelOf(s));
            if (ovTitle != null) ovTitle.setText("把畫面收成圖");
            if (ovSub != null) ovSub.setText("一下就好");
            for (String x : SITES) {
                TextView row = ovRows.get(x);
                if (row != null) row.setVisibility(View.GONE);
            }
            layoutViews(false);
            // 截圖要畫得出東西，視窗必須真的在畫面上排好
            container.setVisibility(View.VISIBLE);
            if (overlay != null) overlay.setVisibility(View.VISIBLE);
            wv.requestFocus();
            ui.postDelayed(() -> {
                try {
                    int vw = wv.getWidth();
                    int vh = wv.getHeight();
                    if (vw <= 0 || vh <= 0) throw new Exception("畫面還沒排好");
                    Bitmap full = Bitmap.createBitmap(vw, vh, Bitmap.Config.ARGB_8888);
                    wv.draw(new Canvas(full));
                    Bitmap out = full;
                    int max = Math.max(vw, vh);
                    if (max > 1200) {
                        float sc = 1200f / max;
                        out = Bitmap.createScaledBitmap(full,
                                Math.max(1, Math.round(vw * sc)),
                                Math.max(1, Math.round(vh * sc)), true);
                    }
                    ByteArrayOutputStream bos = new ByteArrayOutputStream();
                    out.compress(Bitmap.CompressFormat.JPEG, 88, bos);
                    String b64 = Base64.encodeToString(bos.toByteArray(), Base64.NO_WRAP);
                    JSObject o = new JSObject();
                    o.put("dataUrl", "data:image/jpeg;base64," + b64);
                    call.resolve(o);
                } catch (Throwable t) {
                    call.reject("畫面抓不到：" + t.getMessage());
                } finally {
                    if (overlay != null) overlay.setVisibility(View.GONE);
                    if (container != null) container.setVisibility(View.GONE);
                    if (ovTitle != null) ovTitle.setText("正在發送");
                    if (ovSub != null) ovSub.setText("好了會自動收起");
                    for (String x : SITES) {
                        TextView row = ovRows.get(x);
                        if (row != null) row.setVisibility(View.VISIBLE);
                    }
                }
            }, 450L);
        });
    }

    // ---------------------------------------------------------------- 送出流程

    /** ChatGPT 專用：用它自己的 ?q= 網址，等於開一個新對話並自動送出，不需要模擬輸入 */
    private void startAskByUrl(final String site, final String text, final String rid,
                               final boolean image) {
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
                        // 新版 ChatGPT 用網址帶問題只會把字放進輸入框、不會自己送出，
                        // 所以在這裡確認字還在不在，還有一律按一次送出
                        ensureSentByUrl(site, wv, rid, text, 0, image);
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

    /**
     * 用網址把問題帶過去之後，確認真的送出了。
     * 輸入框裡還有字＝只放進去、沒有送出，就按一次送出鍵；最多試三次。
     */
    private void ensureSentByUrl(final String site, final WebView wv, final String rid,
                                 final String question, final int attempt, final boolean image) {
        wv.evaluateJavascript(composerLenJs(site), raw -> {
            int len = -1;
            try {
                len = Integer.parseInt(unquote(raw).trim());
            } catch (Exception ignored) {
                /* 讀不到就當作已經送出 */
            }
            if (len > 0 && attempt < 4) {
                // 換一招再試：按鈕 → Enter → 右下角那顆 → 表單送出
                wv.evaluateJavascript(sendJs(site, attempt), r -> {
                    dlog("送出第 " + (attempt + 1) + " 招 → " + unquote(r));
                    notifyState(rid, site, "sent", "");
                    ui.postDelayed(() -> ensureSentByUrl(site, wv, rid, question, attempt + 1, image), 2200L);
                });
                return;
            }
            // 把問句帶進讀取流程：整理答案時才知道要把它從開頭去掉
            startPoll(site, wv, rid, question == null ? "" : question, 0, 0, image);
        });
    }

    /**
     * 舊對話的送法：不換頁，直接在這段對話的輸入框裡填字送出，
     * 之後的回答就接在同一段對話下面。
     */
    private void startAskPinned(final String site, final String text, final String rid,
                                final boolean image) {
        final WebView wv = ensureView(site);
        ui.postDelayed(new Runnable() {
            int tries = 0;

            @Override
            public void run() {
                if (Boolean.TRUE.equals(pageReady.get(site))) {
                    fillAndSendPinned(site, wv, text, rid, image, 0);
                } else if (tries++ > 60) {
                    notifyState(rid, site, "error", "頁面載入逾時，請按「開啟」看看");
                    markFinished(site);
                } else {
                    ui.postDelayed(this, 500);
                }
            }
        }, 600);
    }

    private void fillAndSendPinned(final String site, final WebView wv, final String text,
                                   final String rid, final boolean image, final int attempt) {
        notifyState(rid, site, "running", "");
        wv.requestFocus();
        wv.evaluateJavascript(readJs(site), raw -> {
            int bt = 0;
            int bi = 0;
            try {
                JSONObject b = new JSONObject(unquote(raw));
                bt = b.optInt("turns", 0);
                bi = b.optInt("imgN", 0);
            } catch (Exception ignored) {
                /* 讀不到就當 0 */
            }
            final int baseTurns = bt;
            final int baseImgs = bi;
            wv.evaluateJavascript(fillJs(site, text, "gemini".equals(site)), raw2 -> {
                final String rawRes = unquote(raw2);
                String code = "err";
                int filled = 0;
                try {
                    JSONObject jo = new JSONObject(rawRes);
                    code = jo.optString("r", "err");
                    filled = jo.optInt("len", 0);
                } catch (Exception e) {
                    code = rawRes;
                }
                if (!"ok".equals(code)) {
                    // 編輯器可能還沒準備好：再試兩次，真的不行才說清楚
                    if (attempt < 2) {
                        ui.postDelayed(
                                () -> fillAndSendPinned(site, wv, text, rid, image, attempt + 1),
                                900L);
                        return;
                    }
                    notifyState(rid, site, "error",
                            "這段對話的輸入框塞不進字（填入 " + filled + " 字），"
                                    + "請按「開啟 " + labelOf(site) + "」自己打");
                    markFinished(site);
                    return;
                }
                sendInPinned(site, wv, rid, text, baseTurns, baseImgs, image, 0);
            });
        });
    }

    /** 確認字真的送出去：輸入框還有字就換下一招按送出，四招都用過就照樣開始等回答 */
    private void sendInPinned(final String site, final WebView wv, final String rid,
                              final String text, final int baseTurns, final int baseImgs,
                              final boolean image, final int attempt) {
        wv.evaluateJavascript(composerLenJs(site), raw -> {
            int len = -1;
            try {
                len = Integer.parseInt(unquote(raw).trim());
            } catch (Exception ignored) {
                /* 讀不到就當作已經送出 */
            }
            if (len > 0 && attempt < 4) {
                wv.evaluateJavascript(sendJs(site, attempt), r -> {
                    dlog("舊對話送出第 " + (attempt + 1) + " 招 → " + unquote(r));
                    ui.postDelayed(() -> sendInPinned(site, wv, rid, text, baseTurns, baseImgs,
                            image, attempt + 1), 1800L);
                });
                return;
            }
            notifyState(rid, site, "sent", "");
            startPoll(site, wv, rid, text, baseTurns, baseImgs, image);
        });
    }

    /** 輸入框裡現在有幾個字（-1 是找不到輸入框） */
    private String composerLenJs(String site) {
        return "(function(){try{var s=" + inputSelectors(site) + ";var el=null;"
                + "for(var i=0;i<s.length;i++){var c=document.querySelector(s[i]);if(c){el=c;break;}}"
                + "if(!el)return '-1';"
                + "var v=(el.tagName==='TEXTAREA'||el.tagName==='INPUT')?(el.value||'').length"
                + ":((el.innerText||el.textContent||'').trim()).length;"
                + "return String(v);}catch(e){return '-1';}})()";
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
        if (image || attachUri == null || attachB64 == null || attachB64.isEmpty()) {
            doFill(site, wv, text, rid, image);
            return;
        }
        // 先直接把檔案的內容塞進網頁的檔案欄位（不必經過系統選擇器，最穩），
        // 塞不進去才退回「點頁面上的檔案元素 → 系統選擇器」。
        injectFile(wv, ok -> {
            if (ok) {
                ui.postDelayed(() -> doFill(site, wv, text, rid, image), 2400L);
                return;
            }
            wv.evaluateJavascript(fileInputJs(), r0 -> {
                final String res = unquote(r0);
                if ("clicked".equals(res)) {
                    ui.postDelayed(() -> doFill(site, wv, text, rid, image), 2600L);
                    return;
                }
                // 頁面上沒有現成的選檔案元素，才退回「＋ → 選單」
                wv.evaluateJavascript(attachOpenJs(site), r1 -> ui.postDelayed(
                        () -> wv.evaluateJavascript(attachPickJs(), r2 -> ui.postDelayed(
                                () -> doFill(site, wv, text, rid, image), 2600L)),
                        1100L));
            });
        });
    }

    private interface InjectCb {
        void done(boolean ok);
    }

    /**
     * 把附件直接塞進網頁的檔案欄位：base64 太長，一條一條接上去，
     * 最後做成 File 物件、設定到 input 再觸發 change，網站就會當成自己選了檔案。
     */
    private void injectFile(final WebView wv, final InjectCb cb) {
        final String b64 = attachB64;
        if (b64 == null || b64.isEmpty()) {
            cb.done(false);
            return;
        }
        wv.evaluateJavascript("window.__webaiB64='';'1'", null);
        final int chunk = 180000;
        final int[] pos = { 0 };
        ui.post(new Runnable() {
            @Override
            public void run() {
                if (pos[0] >= b64.length()) {
                    wv.evaluateJavascript(injectCommitJs(), r -> cb.done("ok".equals(unquote(r))));
                    return;
                }
                int end = Math.min(b64.length(), pos[0] + chunk);
                String part = b64.substring(pos[0], end);
                pos[0] = end;
                wv.evaluateJavascript("window.__webaiB64+=" + JSONObject.quote(part) + ";'1'", null);
                ui.postDelayed(this, 50L);
            }
        });
    }

    private String injectCommitJs() {
        return "(function(){try{"
                + "var b64=window.__webaiB64||'';if(!b64)return 'empty';"
                + "var bin=atob(b64),n=bin.length,arr=new Uint8Array(n);"
                + "for(var i=0;i<n;i++)arr[i]=bin.charCodeAt(i);"
                + "var name=" + JSONObject.quote(attachName == null ? "attach" : attachName) + ";"
                + "var mime=" + JSONObject.quote(attachMime == null ? "image/jpeg" : attachMime) + ";"
                + "var file=new File([arr],name,{type:mime});"
                + "var dt=new DataTransfer();dt.items.add(file);"
                + "var ins=document.querySelectorAll('input[type=file]');"
                + "if(!ins.length)return 'nofile';"
                + "var family=mime.split('/')[0];var lname=String(name).toLowerCase();"
                + "var ext=lname.indexOf('.')>=0?lname.slice(lname.lastIndexOf('.')):'';"
                + "var pick=null,best=-1;"
                + "for(var j=0;j<ins.length;j++){var el=ins[j];if(el.disabled)continue;"
                + "var ac=String(el.getAttribute('accept')||'').toLowerCase();var sc=0;"
                + "if(!ac)sc=3;else{var ts=ac.split(',');"
                + "for(var ti=0;ti<ts.length;ti++){var tk=ts[ti].replace(/^\\s+|\\s+$/g,'');"
                + "if(!tk)continue;if(tk==='*/*')sc=Math.max(sc,3);"
                + "else if(tk===String(mime).toLowerCase())sc=Math.max(sc,6);"
                + "else if(tk.charAt(tk.length-1)==='*'&&tk.split('/')[0]===family)sc=Math.max(sc,4);"
                + "else if(ext&&tk===ext)sc=Math.max(sc,6);"
                + "else if(ext&&tk.indexOf('/')===0&&tk.slice(1).split('.')[0]===ext.slice(1))sc=Math.max(sc,5);}}"
                + "if(sc>best){best=sc;pick=el;}}"
                + "if(!pick||best<0)pick=ins[ins.length-1];"
                + "try{pick.files=dt.files;}catch(e){return 'setfail';}"
                + "pick.dispatchEvent(new Event('input',{bubbles:true}));"
                + "pick.dispatchEvent(new Event('change',{bubbles:true}));"
                + "window.__webaiB64='';"
                + "return 'ok';}catch(e){return 'err';}})()";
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

    private void doFill(final String site, final WebView wv, final String text, final String rid,
                        final boolean image) {
        notifyState(rid, site, "running", "");
        // 視窗被進度畫面蓋著時，元素常常拿不到焦點，字就打不進去
        wv.requestFocus();
        wv.evaluateJavascript(readJs(site), raw -> {
            // 送出前先記住「現在有幾則回覆、幾張圖」，之後才知道是不是多了新的
            int bt = 0;
            int bi = 0;
            try {
                JSONObject b = new JSONObject(unquote(raw));
                bt = b.optInt("turns", 0);
                bi = b.optInt("imgN", 0);
            } catch (Exception ignored) {
                /* 讀不到就當 0 */
            }
            final int baseTurns = bt;
            final int baseImgs = bi;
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
                // 填完再回頭看一眼：網站如果把字清掉（輸入框改版），就不要假裝送出
                // Gemini 的輸入框是 Angular 元件，字打完要等它把送出鈕變可按，所以多等一下
                final long waitFill = "gemini".equals(site) ? 900L : 500L;
                ui.postDelayed(() -> wv.evaluateJavascript(composerLenJs(site), rawLen -> {
                    int clen = -1;
                    try {
                        clen = Integer.parseInt(unquote(rawLen).trim());
                    } catch (Exception ignored) {
                        /* 讀不到就照常往下送 */
                    }
                    if (clen == 0) {
                        notifyState(rid, site, "error",
                                "字打進去了、但網站馬上把它清掉，請按「開啟 "
                                        + labelOf(site) + "」自己打一次");
                        markFinished(site);
                        return;
                    }
                    sendVerify(site, wv, rid, text, baseTurns, baseImgs, image, 0);
                }), waitFill);
            });
        });
    }

    /**
     * 送出之後一定要回頭確認輸入框真的清空，才算送出去。
     * 還有字就換下一招；六招都試過還送不出去就明說，不再假裝已送出。
     */
    private void sendVerify(final String site, final WebView wv, final String rid,
                            final String text, final int baseTurns, final int baseImgs,
                            final boolean image, final int strategy) {
        if (strategy == 7) {
            // 最後一招：網頁連「原生 Enter」都不理，就照真正的手指去點那顆按鈕——
            // 由手機直接把觸控事件送進瀏覽器，網站分得出這不是程式造的
            String rect = "(function(){try{var s=" + inputSelectors(site) + ";var el=null;"
                    + "for(var i=0;i<s.length;i++){var c=document.querySelector(s[i]);if(c){el=c;break;}}"
                    + "if(!el)return 'nofield';"
                    + "var r=el.getBoundingClientRect();"
                    + "var all=document.querySelectorAll('button,[role=\"button\"],div[role=\"button\"]');"
                    + "var best=null;"
                    + "for(var j=0;j<all.length;j++){var b=all[j];var br=b.getBoundingClientRect();"
                    + "if(br.width<12||br.height<12)continue;"
                    + "var cy=br.top+br.height/2;"
                    + "if(cy<r.top-40||cy>r.bottom+40)continue;"
                    + "var nm=((b.getAttribute('aria-label')||'')+' '+(b.getAttribute('data-testid')||'')"
                    + "+' '+(b.getAttribute('title')||'')).toLowerCase();"
                    + "if(/send|submit|傳送|送出|發送/.test(nm)){best=b;break;}}"
                    + "if(!best){var bx=-1e9;"
                    + "for(var k=0;k<all.length;k++){var b2=all[k];var br2=b2.getBoundingClientRect();"
                    + "if(br2.width<12||br2.height<12)continue;"
                    + "var cy2=br2.top+br2.height/2;"
                    + "if(cy2<r.top-40||cy2>r.bottom+40)continue;"
                    + "if(br2.left>bx){bx=br2.left;best=b2;}}}"
                    + "if(!best)return 'nobutton';"
                    + "var bb=best.getBoundingClientRect();"
                    + "return JSON.stringify({x:(bb.left+bb.width/2),y:(bb.top+bb.height/2),"
                    + "w:bb.width,h:bb.height,vw:window.innerWidth,vh:window.innerHeight});"
                    + "}catch(e){return 'err';}})()";
            wv.evaluateJavascript(rect, raw -> {
                String s = unquote(raw);
                float px = 0, py = 0;
                try {
                    JSONObject o = new JSONObject(s);
                    px = (float) o.optDouble("x", -1);
                    py = (float) o.optDouble("y", -1);
                } catch (Exception e) {
                    px = -1;
                }
                dlog("送出第 8 招 → native-tap（" + (px < 0 ? "找不到按鈕" : (int) px + "," + (int) py) + "）");
                if (px < 0) {
                    notifyState(rid, site, "error",
                            "試了 8 種送出方式，訊息送不出去，請按「開啟 "
                                    + labelOf(site) + "」自己按送出");
                    markFinished(site);
                    return;
                }
                float dens = wv.getResources().getDisplayMetrics().density;
                final float tapX = px * dens;
                final float tapY = py * dens;
                long t0 = System.currentTimeMillis();
                try {
                    wv.requestFocus();
                    MotionEvent down = MotionEvent.obtain(t0, t0, MotionEvent.ACTION_DOWN,
                            tapX, tapY, 0);
                    wv.dispatchTouchEvent(down);
                    down.recycle();
                    ui.postDelayed(() -> {
                        long t1 = System.currentTimeMillis();
                        try {
                            MotionEvent up = MotionEvent.obtain(t0, t1 + 40,
                                    MotionEvent.ACTION_UP, tapX, tapY, 0);
                            wv.dispatchTouchEvent(up);
                            up.recycle();
                        } catch (Throwable ignored) {
                        }
                    }, 90L);
                } catch (Throwable ignored) {
                }
                ui.postDelayed(() -> checkAfterSend(site, wv, rid, text, baseTurns, baseImgs,
                        image, strategy, "native-tap"), 1900L);
            });
            return;
        }
        if (strategy == 6) {
            // 最後一招：由手機原生送一個「真的」Enter 給網頁。網頁裡自己造的按鍵事件
            // 可能被網站擋掉，原生這一顆不會。先把輸入框重新對焦，再送按下與放開。
            String focus = "(function(){try{var s=" + inputSelectors(site) + ";var el=null;"
                    + "for(var i=0;i<s.length;i++){var c=document.querySelector(s[i]);if(c){el=c;break;}}"
                    + "if(el){el.focus();return 'ok';}return 'nofield';}catch(e){return 'err';}})()";
            wv.evaluateJavascript(focus, r -> {
                dlog("送出第 7 招 → native-enter（" + unquote(r) + "）");
                wv.requestFocus();
                long now = System.currentTimeMillis();
                try {
                    wv.dispatchKeyEvent(new KeyEvent(now, now, KeyEvent.ACTION_DOWN,
                            KeyEvent.KEYCODE_ENTER, 0));
                    wv.dispatchKeyEvent(new KeyEvent(now, now + 20, KeyEvent.ACTION_UP,
                            KeyEvent.KEYCODE_ENTER, 0));
                } catch (Throwable ignored) {
                    /* 送不出去就照下面的確認流程處理 */
                }
                ui.postDelayed(() -> checkAfterSend(site, wv, rid, text, baseTurns, baseImgs,
                        image, strategy, "native-enter"), 1800L);
            });
            return;
        }
        wv.evaluateJavascript(sendJs(site, strategy), r -> {
            final String res = unquote(r);
            if ("nofield".equals(res)) {
                notifyState(rid, site, "error", "找不到輸入框，請按「開啟」確認已登入");
                markFinished(site);
                return;
            }
            dlog("送出第 " + (strategy + 1) + " 招 → " + res);
            ui.postDelayed(() -> checkAfterSend(site, wv, rid, text, baseTurns, baseImgs, image,
                    strategy, res), 1800L);
        });
    }

    /** 送出之後回頭看輸入框有沒有清空；還有字就換下一招 */
    private void checkAfterSend(final String site, final WebView wv, final String rid,
                                final String text, final int baseTurns, final int baseImgs,
                                final boolean image, final int strategy, final String res) {
        wv.evaluateJavascript(composerLenJs(site), raw -> {
            int left = -1;
            try {
                left = Integer.parseInt(unquote(raw).trim());
            } catch (Exception ignored) {
                /* 讀不到就當作已送出 */
            }
            lastSend.put(site, "第 " + (strategy + 1) + " 招（" + res + "）、輸入框剩 "
                    + (left < 0 ? "?" : left + " 字"));
            if (left <= 0) {
                notifyState(rid, site, "sent", "");
                startPoll(site, wv, rid, text, baseTurns, baseImgs, image);
                return;
            }
            if (strategy < 7) {
                sendVerify(site, wv, rid, text, baseTurns, baseImgs, image, strategy + 1);
                return;
            }
            notifyState(rid, site, "error",
                    "試了 8 種送出方式，輸入框還有字——訊息送不出去，請按「開啟 "
                            + labelOf(site) + "」自己按送出");
            markFinished(site);
        });
    }

    /** 一次送出期間要記住的東西：上一輪讀到多少字、幾張圖，才判斷得出「已經講完了」 */
    private static class PollState {
        final String site;
        final WebView wv;
        final String rid;
        final String text;
        final int baseTurns;
        final int baseImgs;
        final boolean isImage;
        final long startAt = System.currentTimeMillis();

        int lastLen;
        int stable;
        int stableAll;
        int lastImgN;
        int stableImg;
        int polls;
        int busyCount;
        boolean wantImgSeen;
        boolean resent;
        boolean sawImage;
        boolean flatSeen;
        String lastImgKey = "";
        String lastText = "";
        String lastImages = "[]";

        PollState(String site, WebView wv, String rid, String text,
                  int baseTurns, int baseImgs, boolean isImage) {
            this.site = site;
            this.wv = wv;
            this.rid = rid;
            this.text = text;
            this.baseTurns = baseTurns;
            this.baseImgs = baseImgs;
            this.isImage = isImage;
            this.lastImgN = baseImgs;
        }
    }

    private void startPoll(String site, WebView wv, String rid, String text,
                           int baseTurns, int baseImgs, boolean isImage) {
        poll(new PollState(site, wv, rid, text, baseTurns, baseImgs, isImage));
    }

    private void poll(final PollState st) {
        // 已取消／已交接／換場：停止輪詢，遲到的結果不要蓋掉錯誤收尾
        if (askState == null || !st.rid.equals(askState.rid)
                || askState.cancelled || askState.finished.contains(st.site)) {
            return;
        }
        if (System.currentTimeMillis() - st.startAt > TIMEOUT_MS || st.polls > MAX_POLLS) {
            // 等太久了：只要中間已經讀到東西，就當作完成，不要讓使用者一直看它在跑
            if (st.lastLen > 0 || st.lastImgN > st.baseImgs) {
                finish(st, st.lastText, st.lastImages);
            } else {
                diagPage(st);
            }
            return;
        }
        st.wv.evaluateJavascript(readJs(st.site), raw -> {
            int turns = 0;
            int imgN = 0;
            int len = 0;
            String t = "";
            String imgsJson = "[]";
            String imgKey = "";
            String urlNow = "";
            boolean flatImg = false;
            boolean siteBusy = false;
            try {
                JSONObject o = new JSONObject(unquote(raw));
                turns = o.optInt("turns", 0);
                imgN = o.optInt("imgN", 0);
                t = o.optString("text", "");
                len = o.optInt("len", t.length());
                siteBusy = o.optBoolean("busy", false);
                imgKey = o.optString("imgKey", "");
                flatImg = o.optBoolean("flat", false);
                urlNow = o.optString("url", "");
                JSONArray ia = o.optJSONArray("images");
                if (ia != null) imgsJson = ia.toString();
            } catch (Exception ignored) {
                /* 這輪還沒好 */
            }

            // 登入／驗證牆（v0.50.96）：送出後被導到登入或挑戰頁、且沒有新回答，
            // 不要空等到逾時——拉回前景交接使用者，CEO 走既有 handoff 流程。
            // 等幾輪再判定，避開送出當下的短暫跳轉。
            if (st.polls >= 3 && turns <= st.baseTurns) {
                String block = classifyBlock(urlNow, t);
                if (block != null) {
                    handoffToUser(st.site, st.rid, block);
                    return;
                }
            }
            final boolean newTurn = turns > st.baseTurns;
            final boolean newImg = imgN > st.baseImgs;
            // 「正在使用 Nano Banana 3 生成圖片」這種是狀態提示，不是答案
            final String low = t.toLowerCase();
            final boolean genBusy = len < 80 && (t.contains("正在使用")
                    || t.contains("正在生成") || t.contains("Nano Banana")
                    || t.contains("Imagen")
                    || low.contains("generating image") || low.contains("creating image"));
            // 還停在「正在思考」這種字樣就算還沒講完；網站自己說還在忙也算
            final boolean thinking = siteBusy
                    || t.contains("正在思考") || t.contains("Thinking")
                    || t.contains("Thought for") || t.contains("思考中")
                    || t.contains("正在回應") || t.contains("正在回覆")
                    || t.contains("停止回應") || t.contains("停止串流")
                    || t.contains("搜尋中") || t.contains("Searching")
                    || t.contains("停止生成") || t.contains("Stop generating")
                    || low.contains("chatgpt is responding")
                    || genBusy;
            final boolean textReady = newTurn && len >= 4 && !thinking;

            // 這一句到底是不是在生圖：除了送出時的判斷，AI 回覆自己講到「生成圖片／畫好了」
            // 也算，這樣使用者直接打字按發送也接得住
            final boolean wantImg = st.isImage || looksLikeImage(t);
            if (wantImg) st.wantImgSeen = true;

            final int nextStable = (textReady && st.lastLen > 0
                    && Math.abs(len - st.lastLen) <= 3) ? st.stable + 1 : 0;
            // 圖片指紋（網址）連續兩輪不再變，就當它畫完了。
            // 只看張數會被 Gemini 的佔位圖騙：佔位圖換成真圖時張數一樣是 1。
            final boolean newSig = !imgKey.equals(st.lastImgKey);
            final int nextStableImg = (newImg && !newSig) ? st.stableImg + 1 : 0;

            // 生圖只認「真的圖」：要有一張不模糊（不是佔位圖）、指紋穩定的圖，
            // 而且至少等 9 秒；網站還在忙時要多穩定兩輪才收。
            final boolean textDone = textReady && nextStable >= 2 && !wantImg;
            final boolean imgDone = newImg && !flatImg && nextStableImg >= 2
                    && st.polls >= 6 && (!siteBusy || nextStableImg >= 4);

            // 整個頁面結構都認不出來（ChatGPT 常見）：只要整頁文字穩定不再變，就當它講完了
            final int stableAll = (len > 0 && len == st.lastLen) ? st.stableAll + 1 : 0;
            final boolean blindDone = !wantImg && st.baseTurns == 0 && len > 40
                    && stableAll >= 4 && st.polls >= 6 && !thinking;

            // 生圖：等滿 120 秒（80 輪）還沒圖才開始考慮收手；網站還在忙就延到 150 秒
            final boolean imageGiveUp = wantImg && !newImg
                    && ((st.polls >= 80 && !siteBusy) || st.polls >= 100);

            if (textDone || imgDone || blindDone || imageGiveUp) {
                finish(st, t, imgsJson);
                return;
            }

            // 送了卻沒動靜：重新填一次字再按送出。
            // 生圖不重送，同一句送兩次會生出兩張圖；用網址送出的那種沒有原文可填，也不能重送。
            final boolean needResend = !st.resent && !wantImg
                    && st.text != null && !st.text.isEmpty()
                    && st.polls >= RESEND_AFTER_POLLS && turns <= st.baseTurns;
            if (needResend) {
                st.wv.evaluateJavascript(fillJs(st.site, st.text, "gemini".equals(st.site)), null);
                ui.postDelayed(() -> st.wv.evaluateJavascript(sendJs(st.site), null), 700L);
            }
            st.resent = st.resent || needResend;
            if (siteBusy) st.busyCount++;
            if (imgN > st.baseImgs) {
                st.flatSeen = flatImg;
                st.sawImage = true;
            }
            st.lastImgKey = imgKey;
            st.lastLen = len;
            st.stable = nextStable;
            st.stableAll = stableAll;
            st.lastImgN = imgN;
            st.stableImg = nextStableImg;
            st.lastText = t;
            st.lastImages = imgsJson;
            st.polls++;
            ui.postDelayed(() -> poll(st), POLL_MS);
        });
    }

    /** 「正在使用 Nano Banana 3 生成圖片」這種只是狀態，不該當成回答顯示 */
    private String cleanAnswer(String t) {
        return cleanAnswer(t, "");
    }

    /**
     * 把讀到的文字清成真正的回答：
     * 網站的介面字（「Gemini 和 Gemini 的對話」「你說了」「Gemini 說了」…）
     * 與使用者自己問的那一句都要剔掉，不然卡片上會是一段看起來像回答的雜訊。
     */
    private String cleanAnswer(String t, String question) {
        if (t == null) return "";
        String s = t.trim();
        if (s.isEmpty()) return "";
        if (s.length() < 80) {
            String low = s.toLowerCase();
            if (s.contains("Nano Banana") || low.contains("generating image")
                    || low.contains("creating image")) {
                return "";
            }
        }
        String[] junk = {
                "Gemini 和 Gemini 的對話", "Gemini 和 Gemini 對話",
                "你說了", "Gemini 說了", "Gemini said", "You said",
                "你說：", "你說:", "ChatGPT 說：", "ChatGPT 說:", "ChatGPT said", "You said:",
                "Gemini 是 AI，有時可能會出錯。", "Gemini is AI and can make mistakes.",
                "ChatGPT 可能會出錯。請查證重要資訊。", "ChatGPT 可能會出錯。", "請查證重要資訊。",
                "ChatGPT can make mistakes. Check important info.", "ChatGPT 正在回應", "最新回覆",
                "顯示思考過程", "隱藏思考過程", "Show thinking", "Hide thinking",
                "你也可以", "You can also", "顯示更多", "Show more",
                "這則回覆有幫助嗎", "Was this helpful"
        };
        for (String j : junk) s = s.replace(j, " ");
        // 「正在使用 Nano Banana 3 生成圖片」這種狀態句
        s = s.replaceAll("正在使用[^。！？]{0,40}生成圖片", " ");
        s = s.replaceAll("正在生成[^。！？]{0,20}圖片", " ");
        // ChatGPT 在回答後面接的免費版升級提示：從這段開始整段切掉，不是回答內容
        s = s.replaceAll("(?s)你目前使用的是\\s*ChatGPT\\s*(?:免費版|免费版).*$", " ");
        s = s.replaceAll("(?i)(?s)you[’']?re (?:currently )?using ChatGPT (?:Free|Plus).*$", " ");
        s = s.replaceAll("(?i)(?s)upgrade (?:to|for) (?:ChatGPT )?Plus.*$", " ");
        s = s.replaceAll("(?s)升級即可使用[^。！？]{0,80}.*$", " ");
        s = s.replaceAll("(?s)升級方案[^。！？]{0,80}.*$", " ");
        s = s.replaceAll("\\s+", " ").trim();
        // 整頁讀取時可能會含到使用者自己問的那句（常見是一開頭）
        // 只去掉開頭那段，避免回答中間剛好講到同樣的字被誤刪
        if (question != null) {
            String q = question.trim();
            if (q.length() >= 2) {
                if (s.startsWith(q)) {
                    s = s.substring(q.length()).trim();
                } else if (q.length() > 12 && s.startsWith(q.substring(0, 12))) {
                    s = s.substring(12).trim();
                }
            }
        }
        s = s.replaceAll("^[，。、：;,.\\s]+", "").trim();
        // 短回答（例如「2」）也算答案，只有清完真的沒字才當作沒讀到
        return s.isEmpty() ? "" : s;
    }

    /** 講完了：有圖就先在網頁裡轉成 App 看得到的格式，再交回去 */
    private void finish(final PollState st, final String text, final String imagesJson) {
        lastWait.put(st.site, "等了 " + st.polls + " 輪（約 " + (st.polls * POLL_MS / 1000)
                + " 秒）、判定 " + ((st.isImage || st.wantImgSeen) ? "生圖" : "一般問答")
                + "、網站忙碌 " + (st.busyCount > 0 ? st.busyCount + " 輪" : "沒有")
                + "、圖 " + (!st.sawImage ? "沒看到"
                        : (st.flatSeen ? "只看到佔位圖（一片色）" : "有真圖")));
        final String shown = cleanAnswer(text, st.text);
        if (imagesJson == null || imagesJson.isEmpty() || "[]".equals(imagesJson)) {
            // 一張圖都沒找到：生圖，或整段文字清完根本不像回答（只抓到網站介面字）→ 直接截畫面
            if (st.isImage || shown == null || shown.isEmpty()) {
                shotImage(st, shown == null ? "" : shown, 0);
                return;
            }
            notifyResult(st.rid, st.site, shown, "");
            notifyState(st.rid, st.site, "done", "");
            markFinished(st.site);
            return;
        }
        st.wv.evaluateJavascript(grabImagesJs(imagesJson), r -> waitImages(st, shown, 0, imagesJson));
    }

    /**
     * 最後一招：把畫面截下來。
     * 生圖的圖不管是用什麼格式存在網頁裡，只要畫面上看得到就截得到，
     * 不受跨網域、格式或暫存檔的限制。先把那張圖捲到看得見的位置再截。
     */
    private void shotImage(final PollState st, final String text, final int tries) {
        st.wv.evaluateJavascript(shotRectJs(), raw -> {
            int x = 0;
            int y = 0;
            int w = 0;
            int h = 0;
            double dpr = 1;
            try {
                JSONObject o = new JSONObject(unquote(raw));
                x = o.optInt("x", 0);
                y = o.optInt("y", 0);
                w = o.optInt("w", 0);
                h = o.optInt("h", 0);
                dpr = o.optDouble("dpr", 1);
            } catch (Exception ignored) {
                /* 讀不到位置 */
            }
            if (w < 16 || h < 16) {
                if (tries >= 6) {
                    // 連一張圖都定位不到（圖可能藏在網頁元件裡）：捲到最下面，把整個畫面截下來
                    st.wv.evaluateJavascript(scrollBottomJs(), null);
                    ui.postDelayed(() -> wholeShot(st, text), 900L);
                    return;
                }
                ui.postDelayed(() -> shotImage(st, text, tries + 1), 900L);
                return;
            }
            final int fx = x;
            final int fy = y;
            final int fw = w;
            final int fh = h;
            final double fd = dpr <= 0 ? 1 : dpr;
            // 等捲動到位再截
            ui.postDelayed(() -> cropShot(st, text, fx, fy, fw, fh, fd), 700L);
        });
    }

    /** 最後最後一招：整個畫面截下來，圖一定在裡面 */
    private void wholeShot(final PollState st, final String text) {
        try {
            final int vw = st.wv.getWidth();
            final int vh = st.wv.getHeight();
            if (vw <= 0 || vh <= 0) {
                diagImages(st, text);
                return;
            }
            Bitmap full = Bitmap.createBitmap(vw, vh, Bitmap.Config.ARGB_8888);
            st.wv.draw(new Canvas(full));
            Bitmap out = full;
            int max = Math.max(vw, vh);
            if (max > 1000) {
                float sc = 1000f / max;
                out = Bitmap.createScaledBitmap(full,
                        Math.max(1, Math.round(vw * sc)), Math.max(1, Math.round(vh * sc)), true);
            }
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            out.compress(Bitmap.CompressFormat.JPEG, 85, bos);
            String b64 = Base64.encodeToString(bos.toByteArray(), Base64.NO_WRAP);
            notifyResult(st.rid, st.site, text,
                    "[\"data:image/jpeg;base64," + b64 + "\"]", "這是生圖當下的整個畫面，圖在裡面。");
            notifyState(st.rid, st.site, "done", "");
            markFinished(st.site);
        } catch (Throwable t) {
            diagImages(st, text);
        }
    }

    private void cropShot(final PollState st, final String text, int x, int y, int w, int h, double dpr) {
        try {
            final int vw = st.wv.getWidth();
            final int vh = st.wv.getHeight();
            if (vw <= 0 || vh <= 0) {
                diagImages(st, text);
                return;
            }
            Bitmap full = Bitmap.createBitmap(vw, vh, Bitmap.Config.ARGB_8888);
            st.wv.draw(new Canvas(full));

            int cx = (int) Math.round(x * dpr);
            int cy = (int) Math.round(y * dpr);
            int cw = (int) Math.round(w * dpr);
            int ch = (int) Math.round(h * dpr);
            cx = Math.max(0, Math.min(cx, vw - 1));
            cy = Math.max(0, Math.min(cy, vh - 1));
            cw = Math.max(1, Math.min(cw, vw - cx));
            ch = Math.max(1, Math.min(ch, vh - cy));

            Bitmap crop = Bitmap.createBitmap(full, cx, cy, cw, ch);
            int max = Math.max(cw, ch);
            if (max > 1000) {
                float sc = 1000f / max;
                crop = Bitmap.createScaledBitmap(crop,
                        Math.max(1, Math.round(cw * sc)), Math.max(1, Math.round(ch * sc)), true);
            }
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            crop.compress(Bitmap.CompressFormat.JPEG, 85, bos);
            String b64 = Base64.encodeToString(bos.toByteArray(), Base64.NO_WRAP);
            notifyResult(st.rid, st.site, text,
                    "[\"data:image/jpeg;base64," + b64 + "\"]", "這張是把畫面截下來的。");
            notifyState(st.rid, st.site, "done", "");
            markFinished(st.site);
        } catch (Throwable t) {
            diagImages(st, text);
        }
    }

    /** 捲到對話最下面（生圖的圖一定在最後面） */
    private String scrollBottomJs() {
        return "(function(){try{var m=document.querySelector('main');"
                + "if(m)m.scrollTop=m.scrollHeight;"
                + "var t=document.scrollingElement||document.documentElement;"
                + "window.scrollTo(0,t.scrollHeight);return 'ok';}catch(e){return 'err';}})()";
    }

    /**
     * 找出畫面上最大的那塊「圖」，捲到中間，回報它的位置。
     * 不只找 img：Gemini 這種用網頁元件、畫布或背景圖畫上去的也要算進來，
     * 不然會一路退到「整個網頁截圖」，連輸入框都截進去。
     */
    private String shotRectJs() {
        return "(function(){try{var best=null,bestA=0;"
                + "var consider=function(e){try{"
                + "if(!e||!e.getBoundingClientRect)return;"
                + "var r=e.getBoundingClientRect();var w=r.width,h=r.height;"
                + "if(w<150||h<150)return;"
                + "var cls=String(e.className||'')+' '+String((e.getAttribute?e.getAttribute('alt'):'')||'');"
                + "if(/avatar|icon|logo|favicon|emoji/i.test(cls))return;"
                + "var a=w*h;if(a>bestA){bestA=a;best=e;}}catch(x){}};"
                + "var scan=function(root,depth){if(!root||depth>3||!root.querySelectorAll)return;"
                + "var q=root.querySelectorAll('img,canvas,picture,[style*=\"background-image\"]');"
                + "for(var i=0;i<q.length;i++)consider(q[i]);"
                + "var all=root.querySelectorAll('*');var lim=Math.min(all.length,3000);"
                + "for(var k=0;k<lim;k++){if(all[k].shadowRoot)scan(all[k].shadowRoot,depth+1);}};"
                + "scan(document,0);"
                + "if(!best)return JSON.stringify({x:0,y:0,w:0,h:0,dpr:1});"
                + "try{best.scrollIntoView({block:'center'});}catch(e){}"
                + "var r2=best.getBoundingClientRect();"
                + "return JSON.stringify({x:Math.round(r2.left),y:Math.round(r2.top),"
                + "w:Math.round(r2.width),h:Math.round(r2.height),"
                + "dpr:(window.devicePixelRatio||1)});"
                + "}catch(e){return JSON.stringify({x:0,y:0,w:0,h:0,dpr:1});}})()";
    }

    /**
     * 等到最後什麼都沒讀到：把「當下頁面上看得到的東西」交回去。
     * 有文字就直接當答案（至少使用者讀得到），沒有就附上頁面狀況讓下一版好修。
     */
    private void diagPage(final PollState st) {
        st.wv.evaluateJavascript(
                "(function(){try{var b=document.body?document.body.innerText:'';"
                        + "b=b.replace(/\\n{3,}/g,'\\n\\n').trim();"
                        + "return JSON.stringify({u:String(location.href).slice(0,80),"
                        + "t:String(document.title||'').slice(0,40),"
                        + "n:b.length,x:b.slice(-1500)});}"
                        + "catch(e){return JSON.stringify({u:'',t:'',n:0,x:''});}})()",
                raw -> {
                    String url = "";
                    String title = "";
                    String body = "";
                    int n = 0;
                    try {
                        JSONObject o = new JSONObject(unquote(raw));
                        url = o.optString("u", "");
                        title = o.optString("t", "");
                        body = o.optString("x", "");
                        n = o.optInt("n", 0);
                    } catch (Exception ignored) {
                        /* 連頁面都讀不到 */
                    }
                    String shown = cleanAnswer(body);
                    if (shown != null && shown.length() >= 20) {
                        notifyResult(st.rid, st.site, shown, "",
                                "這是網頁上直接看到的最後一段文字，不是從對話框讀到的。");
                        notifyState(st.rid, st.site, "done", "");
                    } else {
                        notifyState(st.rid, st.site, "error",
                                "等太久沒有回答，請按「開啟」自己看。"
                                        + "（頁面：" + title + "｜字數 " + n + "｜" + url + "）");
                    }
                    markFinished(st.site);
                });
    }

    /** 抓不到圖時的回報：頁面上有幾張圖、多大、網址開頭是什麼 */
    private void diagImages(final PollState st, final String text) {
        st.wv.evaluateJavascript(
                "(function(){try{var a=document.querySelectorAll('img');var o=[];"
                        + "for(var i=0;i<a.length&&o.length<4;i++){var e=a[i];"
                        + "var w=e.naturalWidth||0,h=e.naturalHeight||0;"
                        + "if(w>0&&h>0&&Math.max(w,h)<200)continue;"
                        + "o.push(w+'x'+h+' '+(e.currentSrc||e.src||'').slice(0,48));}"
                        + "return JSON.stringify({n:a.length,l:o});}"
                        + "catch(e){return JSON.stringify({n:0,l:[]});}})()",
                raw -> {
                    String note = "這次沒抓到圖片。";
                    try {
                        JSONObject o = new JSONObject(unquote(raw));
                        int n = o.optInt("n", 0);
                        JSONArray l = o.optJSONArray("l");
                        StringBuilder sb = new StringBuilder();
                        sb.append("這次沒抓到圖片（頁面共 ").append(n).append(" 張）。");
                        if (l != null && l.length() > 0) {
                            sb.append(" 可能是：");
                            for (int i = 0; i < l.length() && i < 3; i++) {
                                if (i > 0) sb.append("；");
                                sb.append(l.optString(i, ""));
                            }
                        }
                        note = sb.toString();
                    } catch (Exception ignored) {
                        /* 就用預設那句 */
                    }
                    notifyResult(st.rid, st.site, text, "", note);
                    notifyState(st.rid, st.site, "done", "");
                    markFinished(st.site);
                });
    }

    private void waitImages(final PollState st, final String text, final int tries,
                            final String urlsJson) {
        st.wv.evaluateJavascript(
                "JSON.stringify({done:!!window.__webaiImgDone,"
                        + "imgs:(window.__webaiImgs||[]).filter(function(x){return !!x;})})",
                raw -> {
                    boolean done = false;
                    String imgs = "[]";
                    try {
                        JSONObject o = new JSONObject(unquote(raw));
                        done = o.optBoolean("done", false);
                        JSONArray a = o.optJSONArray("imgs");
                        if (a != null) imgs = a.toString();
                    } catch (Exception ignored) {
                        /* 還沒好 */
                    }
                    // 大張的圖轉檔比較慢，最多等 40 秒
                    if (done || tries >= 133) {
                        if ("[]".equals(imgs)) {
                            if (st.isImage) {
                                // 生圖：至少把畫面上那張圖截回來，不交空白
                                shotImage(st, text, 0);
                                return;
                            }
                            // 非生圖卻一張都轉不出來：絕不交空白，說清楚是文字還是圖沒帶回
                            final String note = (text == null || text.trim().isEmpty())
                                    ? "這次沒讀到內容。按右上「檢查」看它卡在哪一步。"
                                    : "回答裡的圖轉不回 App，文字已帶回。";
                            notifyResult(st.rid, st.site, text, "", note, urlsJson);
                            notifyState(st.rid, st.site, "done", "");
                            markFinished(st.site);
                            return;
                        }
                        notifyResult(st.rid, st.site, text, imgs, "", urlsJson);
                        notifyState(st.rid, st.site, "done", "");
                        markFinished(st.site);
                        return;
                    }
                    ui.postDelayed(() -> waitImages(st, text, tries + 1, urlsJson), 300L);
                });
    }

    private void markFinished(String site) {
        if (askState == null) {
            askBusy.set(false);
            return;
        }
        if (askState.finished.contains(site)) return; // 遲到的重複收尾不重發通知
        askState.finished.add(site);
        if (askState.finished.size() < askState.total) return;
        final boolean background = askState.background;
        final boolean handoff = askState.handoff;
        final boolean anyOk = !askState.succeeded.isEmpty();
        final String label = labelOf(askState.targets.isEmpty() ? site : askState.targets.get(0));
        askState = null;
        askBusy.set(false);
        if (background) {
            // 背景模式收尾（v0.50.96）：收前景服務＋完成通知；
            // 交接時不發完成通知、也不收起登入／驗證頁面。
            if (handoff) {
                WebAiService.stop(getContext(), "", "");
            } else {
                WebAiService.stop(getContext(),
                        label + (anyOk ? " 回答完成" : " 沒有完成"),
                        anyOk ? "CEO 已收到回答並繼續處理。" : "打開 App 看 CEO 的下一步處理。");
            }
        }
        ui.postDelayed(() -> {
            if (overlay != null) overlay.setVisibility(View.GONE);
            if (!handoff) {
                restoreStage();
                if (container != null) container.setVisibility(View.GONE);
            }
            if (titleView != null) titleView.setText("");
            CookieManager.getInstance().flush();
        }, handoff ? 0L : 1500L);
    }

    private void notifyState(String rid, String site, String state, String message) {
        if (askState != null && rid.equals(askState.rid) && "done".equals(state)) {
            askState.succeeded.add(site);
        }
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
        notifyResult(rid, site, text, imagesJson, "");
    }

    private void notifyResult(String rid, String site, String text, String imagesJson, String note) {
        notifyResult(rid, site, text, imagesJson, note, "[]");
    }

    private void notifyResult(String rid, String site, String text, String imagesJson, String note,
                              String urlsJson) {
        // 取消／交接後遲到的結果不交回，避免蓋掉錯誤收尾
        if (askState != null && rid.equals(askState.rid)
                && (askState.cancelled || askState.finished.contains(site))) {
            return;
        }
        JSObject o = new JSObject();
        o.put("requestId", rid);
        o.put("site", site);
        o.put("text", text == null ? "" : text);
        if (note != null && !note.isEmpty()) o.put("note", note);
        int nimg = 0;
        long bytes = 0;
        if (imagesJson != null && !imagesJson.isEmpty() && !"[]".equals(imagesJson)) {
            try {
                JSONArray ia = new JSONArray(imagesJson);
                o.put("images", ia);
                nimg = ia.length();
                for (int i = 0; i < ia.length(); i++) {
                    String s = ia.optString(i, "");
                    bytes += s.length();
                }
            } catch (Exception ignored) {
                /* 圖片格式不對就只給文字 */
            }
        }
        lastResult.put(site, "文字 " + (text == null ? 0 : text.length()) + " 字、圖片 " + nimg
                + " 張" + (nimg > 0 ? "（合計約 " + (bytes / 1024) + " KB）" : "")
                + (note != null && !note.isEmpty() ? "、備註：" + note : ""));
        // 這幾張圖在網頁裡的原始網址：卡片上的「存原圖」用得到（原始尺寸、不是截圖）
        if (urlsJson != null && !urlsJson.isEmpty() && !"[]".equals(urlsJson)) {
            try {
                o.put("imageUrls", new JSONArray(urlsJson));
            } catch (Exception ignored) {
                /* 網址不完整就不給 */
            }
        }
        notifyListeners("result", o);
    }

    // ---------------------------------------------------------------- 注入的腳本

    /** 點開網站左邊的對話清單。先認名字，再退到「畫面上最左上角那顆小按鈕」 */
    private String openDrawerJs(String site) {
        String hint = "chatgpt".equals(site)
                ? "['[data-testid=\"history-button\"]','#history-button',"
                        + "'[data-testid=\"sidebar-button\"]']"
                : "[]";
        return "(function(){try{"
                + "var re=/歷史|紀錄|記錄|對話|側邊|選單|history|menu|sidebar|chats/i;"
                + "var noNew=/新|new|create|新增|建立/i;"
                + "var all=document.querySelectorAll('button,[role=\"button\"],a');"
                + "var best=null,bd=1e9;"
                + "for(var i=0;i<all.length;i++){var b=all[i];var br=b.getBoundingClientRect();"
                + "if(br.width<16||br.height<16||br.width>90||br.height>90)continue;"
                + "if(br.left>120)continue;"
                + "var nm=((b.getAttribute('aria-label')||'')+' '+(b.getAttribute('title')||'')"
                + "+' '+(b.getAttribute('data-testid')||'')).toLowerCase();"
                + "if(noNew.test(nm))continue;"
                + "if(!re.test(nm))continue;"
                + "var d=br.left+br.top;if(d<bd){bd=d;best=b;}}"
                + "var hint=" + hint + ";"
                + "for(var k=0;k<hint.length&&!best;k++){var q=document.querySelector(hint[k]);"
                + "if(q){var qr=q.getBoundingClientRect();if(qr.width>8)best=q;}}"
                + "if(!best){"
                // 最後一招：畫面上最左上角那顆小按鈕，多半就是選單
                + "for(var j=0;j<all.length;j++){var c=all[j];var cr=c.getBoundingClientRect();"
                + "if(cr.width<18||cr.height<18||cr.width>70||cr.height>70)continue;"
                + "if(cr.left>90||cr.top>150)continue;"
                + "var cn=((c.getAttribute('aria-label')||'')+' '+(c.getAttribute('title')||'')).toLowerCase();"
                + "if(noNew.test(cn))continue;"
                + "var dd=cr.left+cr.top;if(dd<bd){bd=dd;best=c;}}"
                + "}"
                + "if(best){try{best.click();return 'clicked';}catch(e){}}"
                + "return 'none';}catch(e){return 'err';}})()";
    }

    /** 讀出清單裡每一段對話的標題與網址（各家對話網址長得不一樣） */
    private String readHistoryJs(String site) {
        String pat = "chatgpt".equals(site) ? "(\\/c\\/[0-9a-zA-Z])"
                : "gemini".equals(site) ? "(\\/app\\/[0-9a-zA-Z])"
                : "(\\/prompt\\/[0-9a-zA-Z]|\\/chat\\/[0-9a-zA-Z])";
        return "(function(){try{"
                + "var re=new RegExp(" + JSONObject.quote(pat) + ");"
                + "var seen={},out=[];"
                + "var as=document.querySelectorAll('a[href]');"
                + "for(var i=0;i<as.length;i++){var a=as[i];var h=a.getAttribute('href')||'';"
                + "if(!re.test(h))continue;"
                + "var u;try{u=new URL(a.href,location.href).href;}catch(e){continue;}"
                + "if(seen[u])continue;"
                + "var t=((a.innerText||a.textContent||'')+' '+(a.getAttribute('aria-label')||'')"
                + "+' '+(a.getAttribute('title')||'')).replace(/\\s+/g,' ').trim();"
                + "if(!t)continue;"
                + "if(t.length>80)t=t.slice(0,80);"
                + "seen[u]=1;out.push({t:t,h:u});}"
                // 萬一網站改用按鈕而不是連結：退一步讀側欄裡看起來像對話的項目
                + "if(out.length===0){"
                + "var nav=document.querySelectorAll('nav a[href],[role=\"navigation\"] a[href]');"
                + "for(var j=0;j<nav.length&&out.length<30;j++){var b=nav[j];"
                + "var t2=(b.innerText||b.textContent||'').replace(/\\s+/g,' ').trim();"
                + "if(t2.length<4||t2.length>80)continue;"
                + "var u2;try{u2=new URL(b.getAttribute('href')||'',location.href).href;}"
                + "catch(e){continue;}"
                + "if(u2===location.href||seen[u2])continue;seen[u2]=1;out.push({t:t2,h:u2});}"
                + "}"
                + "return JSON.stringify({count:out.length,items:out.slice(0,30)});"
                + "}catch(e){return JSON.stringify({count:0,items:[],err:String(e)});}})()";
    }

    /** 讀完把清單收起來，畫面回到使用者原本在的地方 */
    private String closeDrawerJs() {
        return "(function(){try{"
                + "var ev=new KeyboardEvent('keydown',{key:'Escape',code:'Escape',"
                + "keyCode:27,which:27,bubbles:true,cancelable:true});"
                + "document.dispatchEvent(ev);"
                + "(document.activeElement||document.body).dispatchEvent(ev);"
                + "return 'ok';}catch(e){return 'err';}})()";
    }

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
                      // Gemini 是 Angular 元件：先告訴它「要插字了」，它的送出鈕才會跟著可按
                      + "try{el.dispatchEvent(new InputEvent('beforeinput',{bubbles:true,cancelable:true,"
                      + "data:t,inputType:'insertText'}));}catch(e2b){}"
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
        return sendJs(site, 0);
    }

    /**
     * 送出，四種招數輪流試（由 ensureSentByUrl 按結果換下一招）：
     * 0 認名字的那顆（中英文都認）→ 1 在輸入框按 Enter → 2 找最靠右下角的那顆 → 3 請表單送出。
     */
    private String sendJs(final String site, final int strategy) {
        String box = "var s=" + inputSelectors(site) + ";var el=null;"
                + "for(var i=0;i<s.length;i++){var c=document.querySelector(s[i]);if(c){el=c;break;}}"
                + "if(!el)return 'nofield';"
                + "var r=el.getBoundingClientRect();"
                + "var all=document.querySelectorAll('button,[role=\"button\"],div[role=\"button\"]');";
        if (strategy == 1) {
            return "(function(){" + box
                    + "el.focus();"
                    + "['keydown','keypress','keyup'].forEach(function(k){"
                    + "el.dispatchEvent(new KeyboardEvent(k,{key:'Enter',code:'Enter',"
                    + "keyCode:13,which:13,bubbles:true,cancelable:true}));});"
                    + "return 'enter';})()";
        }
        if (strategy == 2) {
            return "(function(){" + box
                    + "var best=null,bestD=1e9;"
                    + "for(var j=0;j<all.length;j++){var b=all[j];var br=b.getBoundingClientRect();"
                    + "if(br.width<12||br.height<12)continue;"
                    + "var cx=br.left+br.width/2,cy=br.top+br.height/2;"
                    + "if(cy<r.top-60||cy>r.bottom+60)continue;"
                    + "var d=Math.abs(cx-(r.right-16))+Math.abs(cy-(r.bottom-16));"
                    + "if(d<bestD){bestD=d;best=b;}}"
                    + "if(best&&bestD<400){best.click();return 'near2';}"
                    + "return 'nobutton';})()";
        }
        if (strategy == 3) {
            return "(function(){" + box
                    + "var f=el.closest?el.closest('form'):null;"
                    + "if(f){try{if(f.requestSubmit){f.requestSubmit();}"
                    + "else{f.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));}"
                    + "return 'submit';}catch(e){}}"
                    + "return 'noform';})()";
        }
        if (strategy == 4) {
            // 有些站的送出是一顆沒有文字的箭頭圖示：跟輸入框同一排、最右邊那顆就是它
            return "(function(){" + box
                    + "var best=null,bx=-1e9;"
                    + "for(var j=0;j<all.length;j++){var b=all[j];var br=b.getBoundingClientRect();"
                    + "if(br.width<12||br.height<12)continue;"
                    + "var cy=br.top+br.height/2;"
                    + "if(cy<r.top-14||cy>r.bottom+14)continue;"
                    + "if(br.left<r.left-40)continue;"
                    + "if(br.left>bx){bx=br.left;best=b;}}"
                    + "if(best){best.click();return 'rightmost';}"
                    + "return 'nosend';})()";
        }
        if (strategy == 5) {
            // 有些網站只認真正的指標事件：click() 沒有反應，就照手指按下去的順序整串送一遍
            return "(function(){" + box
                    + "var best=null;"
                    + "for(var j=0;j<all.length;j++){var b=all[j];var br=b.getBoundingClientRect();"
                    + "if(br.width<12||br.height<12)continue;"
                    + "var cy=br.top+br.height/2;"
                    + "if(cy<r.top-40||cy>r.bottom+40)continue;"
                    + "var nm=((b.getAttribute('aria-label')||'')+' '+(b.getAttribute('data-testid')||'')"
                    + "+' '+(b.getAttribute('title')||'')).toLowerCase();"
                    + "if(/send|submit|傳送|送出|發送/.test(nm)){best=b;break;}}"
                    + "if(!best){for(var k=0;k<all.length;k++){var b2=all[k];var br2=b2.getBoundingClientRect();"
                    + "if(br2.width<12||br2.height<12)continue;"
                    + "var cy2=br2.top+br2.height/2;"
                    + "if(cy2<r.top-40||cy2>r.bottom+40)continue;"
                    + "if(br2.left>r.right-48){best=b2;break;}}}"
                    + "if(!best)return 'nobutton';"
                    + "el.focus();"
                    + "var bb=best.getBoundingClientRect();"
                    + "var cx=bb.left+bb.width/2,cy3=bb.top+bb.height/2;"
                    + "function ev(T,btns){try{return new T('mouse',{bubbles:true,cancelable:true,composed:true,"
                    + "clientX:cx,clientY:cy3,button:0,buttons:btns});}catch(e){return null;}}"
                    + "try{best.dispatchEvent(ev(PointerEvent,1));}catch(e0){}"
                    + "try{best.dispatchEvent(ev(MouseEvent,1));}catch(e1){}"
                    + "try{best.dispatchEvent(ev(PointerEvent,0));}catch(e2){}"
                    + "try{best.dispatchEvent(ev(MouseEvent,0));}catch(e3){}"
                    + "try{best.dispatchEvent(ev(MouseEvent,0));}catch(e4){}"
                    + "return 'pointer';})()";
        }
        // 兩家都認中英文線索：Gemini 的送出鈕 aria-label 是「傳送訊息」、class 是 send-button、
        // 圖示是 mat-icon 的 send 連字，任何一個對到都算，不再只認英文
        final String nameRe = "/send|submit|傳送|送出|發送/";
        return "(function(){" + box
                + "var named=null,near=null,nearD=1e9;"
                + "for(var j=0;j<all.length;j++){var b=all[j];var br=b.getBoundingClientRect();"
                + "if(br.width<12||br.height<12)continue;"
                + "var cx=br.left+br.width/2,cy=br.top+br.height/2;"
                + "if(cy<r.top-40||cy>r.bottom+40)continue;"
                + "var nm=((b.getAttribute('aria-label')||'')+' '+(b.getAttribute('data-testid')||'')"
                + "+' '+(b.getAttribute('title')||'')+' '+(b.getAttribute('class')||'')"
                + "+' '+(b.innerText||b.textContent||'')).toLowerCase();"
                + "if(!named&&!b.disabled&&" + nameRe + ".test(nm)){named=b;}"
                // 麥克風、語音鍵不能當送出：Gemini 沒字時同一格就是麥克風
                + "if(b.disabled||/(麥克風|語音|mic|voice)/.test(nm))continue;"
                + "if(cx<r.right-r.width*0.55)continue;"
                + "var d=Math.abs(cx-(r.right-16))+Math.abs(cy-(r.bottom-16));"
                + "if(d<nearD){nearD=d;near=b;}}"
                + "if(named){named.click();return 'named';}"
                + "if(near&&nearD<180){near.click();return 'near';}"
                + "return 'nobutton';})()";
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
        // ChatGPT 的畫面改版過很多次，這裡多準備幾種寫法。
        // 只認助手回覆本體：markdown 區塊、助手訊息，不再退到整個 article（會把使用者的話和介面字一起讀進來）
        return "['[data-message-author-role=\"assistant\"]',"
                + "'[data-turn=\"assistant\"]',"
                + "'[data-message-author-role=\"assistant\"] .markdown',"
                + "'div.markdown','div[class*=\"markdown\"]']";
    }

    /**
     * 讀回答：最後一則的內容先複製一份，把按鈕、圖示、螢幕閱讀器專用字全刪掉再取文字。
     * 不刪的話，「複製／讚／倒讚」這些字一直變，永遠判定成「還沒講完」。
     */
    /**
     * 算「有幾則回覆」用的選擇器，比讀文字的寬鬆。
     * 生圖那種回覆不一定有 .markdown 這一層，用讀文字的選擇器會整則看不到。
     */
    private String turnSelectors(String site) {
        if ("gemini".equals(site)) {
            return "['model-response','message-content','.conversation-container']";
        }
        return "['[data-message-author-role=\"assistant\"]',"
                + "'[data-turn=\"assistant\"]',"
                + "'div.markdown','div[class*=\"markdown\"]']";
    }

    /**
     * 讀回答：最後一則的內容先複製一份，把按鈕、圖示、螢幕閱讀器專用字全刪掉再取文字。
     * 不刪的話，「複製／讚／倒讚」這些字一直變，永遠判定成「還沒講完」。
     *
     * 圖片：Gemini 生在網頁裡的圖是 blob: 開頭（瀏覽器內的暫存圖），
     * 只認 https 的話會整張漏掉，所以 blob、data、https 都收；
     * 太小的（頭像、圖示）與大頭貼網址濾掉。
     */
    private String readJs(String site) {
        return "(function(){try{"
                // 回合數（寬鬆）
                + "var ts=" + turnSelectors(site) + ";var tn=null;"
                + "for(var i=0;i<ts.length;i++){var f=document.querySelectorAll(ts[i]);if(f&&f.length){tn=f;break;}}"
                + "var turns=tn?tn.length:0;"
                // 文字（精準）
                + "var ss=" + readSelectors(site) + ";var nodes=null;"
                + "for(var j=0;j<ss.length;j++){var g=document.querySelectorAll(ss[j]);if(g&&g.length){nodes=g;break;}}"
                + "var n=nodes?nodes.length:0;"
                + "var box=null;if(n){box=nodes[n-1];}else if(turns){box=tn[turns-1];}"
                + "var t='';"
                + "if(box){var c=box.cloneNode(true);"
                + "var junk=c.querySelectorAll('button,svg,[aria-hidden=\"true\"],mat-icon,.mat-icon,"
                + "[class*=\"sr-only\"],[class*=\"visually-hidden\"],[class*=\"screen-reader\"],"
                + "[class*=\"thought\"],[class*=\"Thought\"],[class*=\"reasoning\"],[class*=\"Reasoning\"],"
                + "[class*=\"thinking\"],[class*=\"Thinking\"]');"
                + "for(var k=junk.length-1;k>=0;k--){if(junk[k].parentNode)junk[k].parentNode.removeChild(junk[k]);}"
                + "t=(c.innerText||c.textContent||'').replace(/\\s+/g,' ').trim();"
                + "t=t.replace(/Gemini 說了|Gemini said|ChatGPT 說：|ChatGPT 說:|ChatGPT said:?|你說：|你說:|You said:?|顯示思考過程|隱藏思考過程|Show thinking|Hide thinking/g,'').trim();}"
                // 這一則真的沒有文字（純圖片回覆）時，改讀整個回合
                + "if(!t&&turns){try{var c2=tn[turns-1].cloneNode(true);"
                + "var j2=c2.querySelectorAll('button,svg,[aria-hidden=\"true\"],[class*=\"sr-only\"],[class*=\"visually-hidden\"],[class*=\"thought\"]');"
                + "for(var m=j2.length-1;m>=0;m--){if(j2[m].parentNode)j2[m].parentNode.removeChild(j2[m]);}"
                + "t=(c2.innerText||c2.textContent||'').replace(/\\s+/g,' ').trim();"
                + "t=t.replace(/Gemini 說了|Gemini said|ChatGPT 說：|ChatGPT 說:|ChatGPT said:?|你說：|你說:|You said:?/g,'').trim();}catch(e6){}}"
                // 整個結構都對不上：最後退到整頁文字，但只取最後一段回答後面，不要把使用者的話和介面字全倒出來
                + "if(!t){try{var m3=document.querySelector('main')||document.body;"
                + "if(m3){var c3=m3.cloneNode(true);"
                + "var j3=c3.querySelectorAll('button,svg,nav,header,aside,form,textarea,[aria-hidden=\"true\"],[class*=\"sr-only\"],[class*=\"visually-hidden\"],[class*=\"screen-reader\"]');"
                + "for(var q3=j3.length-1;q3>=0;q3--){if(j3[q3].parentNode)j3[q3].parentNode.removeChild(j3[q3]);}"
                + "var ft=(c3.innerText||'').replace(/\\s+/g,' ').trim();"
                + "var mk=ft.match(/ChatGPT 說：|ChatGPT 說:|ChatGPT said:|Gemini 說了|Gemini said/);"
                + "if(mk&&mk.index>=0)ft=ft.slice(mk.index+mk[0].length);"
                + "if(ft.length>0)t=ft.slice(-1500);}}catch(e8){}}"
                // 這些是網站的介面字（建議提示），不是回答；留著會變成假答案
                + "if(t){var NO=['你也可以','You can also','顯示更多','Show more',"
                + "'這則回覆有幫助嗎','Was this helpful','Gemini 可以為你'];"
                + "for(var nz=0;nz<NO.length;nz++){if(t===NO[nz]||(t.indexOf(NO[nz])===0&&t.length<40)){t='';break;}}}"
                // 圖片：整頁找，連網頁元件內部（shadow DOM）、畫布、背景圖都翻一遍。
                // Gemini 這類網站把圖放在自訂元件裡，一般找 img 會整張看不到。
                + "var items=[];var seen={};"
                + "var okU=function(u){if(!u)return '';"
                + "if(u.indexOf('blob:')!==0&&u.indexOf('data:image')!==0&&u.indexOf('https://')!==0)return '';"
                + "if(u.indexOf('googleusercontent.com/a/')>=0)return '';return u;};"
                + "var put=function(u,w,h,el){u=okU(u);if(!u||seen[u])return;"
                + "if(w>0&&h>0&&Math.max(w,h)<200)return;seen[u]=1;"
                + "items.push({u:u,a:(w||0)*(h||0),el:el||null});};"
                + "var collect=function(root,depth){if(!root||depth>4||!root.querySelectorAll)return;"
                + "var im=root.querySelectorAll('img');"
                + "for(var z=0;z<im.length;z++){var e=im[z];"
                + "var cls=String(e.className||'')+' '+String(e.getAttribute('alt')||'');"
                + "if(/avatar|icon|logo|favicon|emoji/i.test(cls))continue;"
                + "var r=e.getBoundingClientRect?e.getBoundingClientRect():{width:0,height:0};"
                + "var w=Math.max(e.naturalWidth||0,Math.round(r.width||0));"
                + "var h=Math.max(e.naturalHeight||0,Math.round(r.height||0));"
                + "put(e.currentSrc||e.src||'',w,h,e);}"
                + "var cv=root.querySelectorAll('canvas');"
                + "for(var z2=0;z2<cv.length;z2++){var cc=cv[z2];"
                + "var rr=cc.getBoundingClientRect?cc.getBoundingClientRect():{width:0,height:0};"
                + "if(Math.max(rr.width||0,rr.height||0)<200)continue;"
                + "try{put(cc.toDataURL('image/png'),Math.round(rr.width),Math.round(rr.height),cc);"
                + "}catch(e0){}}"
                + "var nodes=root.querySelectorAll('*');var lim=Math.min(nodes.length,4000);"
                + "for(var z3=0;z3<lim;z3++){var sr=nodes[z3].shadowRoot;if(sr)collect(sr,depth+1);}};"
                + "collect(document,0);"
                // 還是沒有，才看用背景圖畫上去的那種（成本比較高，只在找不到時跑）
                + "if(!items.length){var bgs=document.querySelectorAll('[style*=\"background-image\"]');"
                + "for(var y=0;y<bgs.length;y++){var be=bgs[y];"
                + "var bg=String(be.style.backgroundImage||'');"
                + "var mm=/url\\([\"']?(.*?)[\"']?\\)/.exec(bg);if(!mm||!mm[1])continue;"
                + "var br=be.getBoundingClientRect?be.getBoundingClientRect():{width:0,height:0};"
                + "put(mm[1],Math.round(br.width||0),Math.round(br.height||0));}}"
                // 先記住「最新那張」（DOM 最後面），生圖的佔位圖就是它
                + "var newest=items.length?items[items.length-1]:null;"
                // 只拿最大的三張：最後三張常常是小圖示，真正的圖在上面
                + "items.sort(function(a,b){return b.a-a.a;});"
                + "var imgs=items.slice(0,3).map(function(x){return x.u;});"
                // 圖片指紋：佔位圖換成真圖時網址會變，只看張數會誤判成「畫完了」
                + "var imgKey=imgs.join('|');"
                // 這張是不是真圖：抽樣縮成 32×32 算顏色標準差，幾乎一片色就是佔位圖。
                // 看的是「最新那張」，不是最大的那張（舊對話的大圖會蓋掉判斷）。
                + "var flat=false;"
                + "try{if(newest&&newest.el){var e2=newest.el;"
                + "var cv2=document.createElement('canvas');cv2.width=32;cv2.height=32;"
                + "var c2=cv2.getContext('2d');c2.drawImage(e2,0,0,32,32);"
                + "var pd=c2.getImageData(0,0,32,32).data;var cnt=0,s1=0,s2v=0;"
                + "for(var pi=0;pi<pd.length;pi+=4){"
                + "var gv=0.299*pd[pi]+0.587*pd[pi+1]+0.114*pd[pi+2];"
                + "cnt++;s1+=gv;s2v+=gv*gv;}"
                + "if(cnt>0){var mn=s1/cnt;flat=Math.sqrt(Math.max(0,s2v/cnt-mn*mn))<6;}"
                + "}}catch(e10){}"
                // 網站現在還在不在忙（生成中）：有停止鈕、或字裡寫著正在生成。
                // 這個訊號比「文字有沒有停下來」可靠，忙的時候一律不准收尾。
                + "var busy=false;"
                + "try{var bss=document.querySelectorAll('button,[role=\"button\"]');"
                + "for(var bz=0;bz<bss.length;bz++){var bb=bss[bz];var br2=bb.getBoundingClientRect();"
                + "if(br2.width<8||br2.height<8)continue;"
                + "var bn=((bb.getAttribute('aria-label')||'')+' '+(bb.getAttribute('data-testid')||'')"
                + "+' '+(bb.getAttribute('title')||'')).toLowerCase();"
                + "if(/stop-button|停止生成|停止回應|停止回答|停止串流|停止輸出|stop generating|stop response|stop streaming/.test(bn))"
                + "{busy=true;break;}}}catch(e9){}"
                + "if(!busy&&/正在生成|正在建立|正在回應|正在回覆|正在思考|正在搜尋|生成中|generating|creating image|chatgpt is responding|thinking/.test(String(t).toLowerCase()))busy=true;"
                // 只檢查清乾淨的答案會漏掉（生圖時答案文字常是 0 字），再看整則回覆的原文
                + "try{if(turns&&tn){var rawT=String(tn[turns-1].innerText||'');"
                + "if(/正在生成|正在建立|生成中|generating/i.test(rawT))busy=true;}}catch(e11){}"
                + "return JSON.stringify({count:n,turns:turns,text:t,len:t.length,"
                + "imgN:items.length,images:imgs,busy:busy,imgKey:imgKey,flat:flat,"
                + "url:String(location.href).slice(0,120)});"
                + "}catch(e){return JSON.stringify({count:0,turns:0,text:'',len:0,imgN:0,images:[]});}})()";
    }

    /**
     * 把圖片轉成 App 看得到的格式。
     * 網頁裡的 blob: 圖直接拿到 App 是打不開的，一定要在網頁裡讀成資料再傳出來；
     * 順便縮到最寬 1000px 的 JPEG，免得好幾 MB 塞爆畫面。
     */
    private String grabImagesJs(String urlsJson) {
        return "(function(){try{"
                + "var u=" + urlsJson + ";"
                + "window.__webaiImgs=[];window.__webaiLeft=u.length;"
                + "window.__webaiImgDone=(u.length===0);"
                + "window.__webaiTick=function(){window.__webaiLeft--;"
                + "if(window.__webaiLeft<=0)window.__webaiImgDone=true;};"
                + "var toData=function(el,idx){"
                + "try{var w=el.naturalWidth||el.width,h=el.naturalHeight||el.height;"
                + "var mk=function(cap,q){var sc=Math.min(1,cap/Math.max(w,h));"
                + "var cw=Math.max(1,Math.round(w*sc)),ch=Math.max(1,Math.round(h*sc));"
                + "var cv=document.createElement('canvas');cv.width=cw;cv.height=ch;"
                + "cv.getContext('2d').drawImage(el,0,0,cw,ch);"
                + "return cv.toDataURL('image/jpeg',q);};"
                // 卡片上只有 350px 寬，1000px 就夠；太大會被傳輸吃掉，所以超過就再降一級
                + "var d=mk(1000,0.85);"
                + "if(d.length>1200000)d=mk(800,0.75);"
                + "if(d.length>1200000)d=mk(600,0.7);"
                + "window.__webaiImgs[idx]=d;"
                + "}catch(e){window.__webaiImgs[idx]='';}};"
                // 找頁面上「這張圖的原件」。Gemini 的圖是 blob:，網址一被作廢就重抓不到，
                // 但頁面上那張早就解碼好了，直接畫下來最保險。
                + "var live=function(src){try{"
                + "var im=document.querySelectorAll('img');"
                + "for(var i=0;i<im.length;i++){var s=im[i].currentSrc||im[i].src||'';if(s===src)return im[i];}"
                + "var all=document.querySelectorAll('*');var lim=Math.min(all.length,4000);"
                + "for(var k=0;k<lim;k++){var sr=all[k].shadowRoot;if(!sr)continue;"
                + "var j=sr.querySelectorAll('img');"
                + "for(var m=0;m<j.length;m++){var s2=j[m].currentSrc||j[m].src||'';if(s2===src)return j[m];}}"
                + "}catch(e){}return null;};"
                // 真的找不到原件，才退回用網址載一次（https 的圖可以）
                + "var byTag=function(src,idx){"
                + "var img=new Image();"
                + "img.onload=function(){toData(img,idx);"
                + "if(!window.__webaiImgs[idx]&&src.indexOf('https://')===0)window.__webaiImgs[idx]=src;"
                + "window.__webaiTick();};"
                + "img.onerror=function(){window.__webaiImgs[idx]=(src.indexOf('https://')===0?src:'');"
                + "window.__webaiTick();};"
                + "img.src=src;};"
                + "for(var i=0;i<u.length;i++){(function(src,idx){"
                + "try{"
                + "if(src.indexOf('data:image')===0){window.__webaiImgs[idx]=src;window.__webaiTick();return;}"
                + "var el=live(src);"
                + "if(el&&el.complete&&el.naturalWidth>0){toData(el,idx);window.__webaiTick();return;}"
                + "if(el){var n=0;var t=setInterval(function(){n++;"
                + "if(el.naturalWidth>0){clearInterval(t);toData(el,idx);window.__webaiTick();return;}"
                + "if(n>40){clearInterval(t);window.__webaiImgs[idx]='';window.__webaiTick();}},250);return;}"
                + "byTag(src,idx);"
                + "}catch(e){window.__webaiTick();}"
                + "})(u[i],i);}"
                + "return 'started';}catch(e){return 'err';}})()";
    }

    /**
     * 把原檔讀成資料，放進 window.__webaiRaw，之後由 App 分塊搬回去。
     * 先試著直接抓原始檔（PNG 就是 PNG，不重新壓縮）；抓不到才把畫面上那張畫成原尺寸。
     */
    private String rawGrabJs(String url) {
        return "(function(){try{"
                + "window.__webaiRaw={ready:0,mime:'image/jpeg',d:''};"
                + "var want=" + JSONObject.quote(url == null ? "" : url) + ";"
                + "var all=document.querySelectorAll('img');var el=null,best=0;"
                + "for(var i=0;i<all.length;i++){var e=all[i];var src=e.currentSrc||e.src||'';"
                + "if(want&&src===want){el=e;break;}"
                + "if(!want){var r=e.getBoundingClientRect();"
                + "var w=Math.max(e.naturalWidth||0,Math.round(r.width||0));"
                + "var h=Math.max(e.naturalHeight||0,Math.round(r.height||0));"
                + "if(w>200&&h>200&&w*h>best){best=w*h;el=e;}}}"
                + "if(!el)return 'noimg';"
                + "var src2=want||el.currentSrc||el.src||'';"
                + "var finish=function(d,m){window.__webaiRaw.d=d;"
                + "window.__webaiRaw.mime=m||'image/jpeg';window.__webaiRaw.ready=1;};"
                + "if(src2.indexOf('data:')===0){finish(src2,(src2.split(';')[0]||'').replace('data:',''));return 'ok';}"
                + "var draw=function(){try{"
                + "var w=el.naturalWidth||el.width,h=el.naturalHeight||el.height;"
                + "var cv=document.createElement('canvas');cv.width=w;cv.height=h;"
                + "cv.getContext('2d').drawImage(el,0,0,w,h);"
                + "finish(cv.toDataURL('image/jpeg',0.95),'image/jpeg');"
                + "}catch(e2){window.__webaiRaw.ready=-1;}};"
                + "fetch(src2,{credentials:'include'}).then(function(r){return r.blob();})"
                + ".then(function(b){window.__webaiRaw.mime=b.type||'image/jpeg';"
                + "var fr=new FileReader();"
                + "fr.onload=function(){window.__webaiRaw.d=fr.result;window.__webaiRaw.ready=1;};"
                + "fr.onerror=function(){draw();};fr.readAsDataURL(b);})"
                + ".catch(function(){draw();});"
                + "return 'started';}catch(e){return 'err';}})()";
    }

    /** 把畫面上最大的那張圖用原尺寸存進手機（下載按到讀不到的暫存檔時用這條） */
    private String pageImageSaveJs(String name) {
        return "(function(){try{"
                + "var best=null,ba=0;var im=document.querySelectorAll('img');"
                + "for(var i=0;i<im.length;i++){var e=im[i];var r=e.getBoundingClientRect();"
                + "var w=Math.max(e.naturalWidth||0,Math.round(r.width||0));"
                + "var h=Math.max(e.naturalHeight||0,Math.round(r.height||0));"
                + "if(w<200||h<200)continue;var a=w*h;if(a>ba){ba=a;best=e;}}"
                + "if(!best)return 'noimg';"
                + "var w2=best.naturalWidth||best.width,h2=best.naturalHeight||best.height;"
                + "var cap=3000;var sc=Math.min(1,cap/Math.max(w2,h2));"
                + "var cw=Math.max(1,Math.round(w2*sc)),ch=Math.max(1,Math.round(h2*sc));"
                + "var cv=document.createElement('canvas');cv.width=cw;cv.height=ch;"
                + "cv.getContext('2d').drawImage(best,0,0,cw,ch);"
                + "var d=cv.toDataURL('image/jpeg',0.95);"
                + "if(window.WebAINative)window.WebAINative.save(d," + JSONObject.quote(name) + ");"
                + "return w2+'x'+h2;"
                + "}catch(e){return 'err';}})()";
    }
}

package com.cubelv.aicompany;

import android.app.Activity;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.util.Base64;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.JsPromptResult;
import android.webkit.JsResult;
import android.webkit.SslErrorHandler;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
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

import java.io.ByteArrayOutputStream;
import java.lang.ref.WeakReference;

/**
 * CEO 瀏覽器代理（v0.50.65）：一個常駐的背景 WebView 給 browse_web 工具用。
 * 與 WebAIPlugin 的 WebView 共用同一個 App 的 CookieManager，所以登入狀態
 * 跨分頁保留（使用者在這裡登入過，CEO 之後直接用；反之亦然）。
 * 平常容器 INVISIBLE（有完整版面尺寸，JS 排版與截圖才正常，但不攔截觸控）；
 * 遇到 captcha／登入牆／付款送出時 JS 呼叫 show，把同一個 WebView 顯示出來
 * 交給使用者親自操作（同 session 驗證才有效），按「完成」再收起來。
 * 安全：只允許 http/https（其他 scheme 一律擋下），SSL 錯誤不放行，
 * JS alert/confirm/prompt 自動取消，避免背景頁面跳對話框卡住。
 */
@CapacitorPlugin(name = "CeoBrowser")
public class CeoBrowserPlugin extends Plugin {

    private static final int REQ_FILE_CHOOSER = 9201;
    private static WeakReference<CeoBrowserPlugin> instanceRef = null;

    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private LinearLayout container;
    private WebView webView;
    private TextView urlLabel;
    private PluginCall pendingOpen;
    private Runnable pendingOpenTimeout;
    private String lastError = "";
    private ValueCallback<Uri[]> fileCallback;

    @Override
    public void load() {
        instanceRef = new WeakReference<>(this);
    }

    /** MainActivity 返回鍵：CEO 瀏覽器顯示中先收起來交回 CEO */
    public static boolean handleBack() {
        CeoBrowserPlugin p = instanceRef == null ? null : instanceRef.get();
        if (p == null || p.container == null || p.container.getVisibility() != View.VISIBLE) return false;
        p.hideInternal(true);
        return true;
    }

    @Override
    protected void handleOnPause() {
        super.handleOnPause();
        // 沒顯示給使用者時暫停計時器；顯示中（使用者操作驗證）不暫停
        if (webView != null && (container == null || container.getVisibility() != View.VISIBLE)) {
            try { webView.onPause(); } catch (Throwable ignored) { }
        }
    }

    @Override
    protected void handleOnResume() {
        super.handleOnResume();
        if (webView != null) {
            try { webView.onResume(); } catch (Throwable ignored) { }
        }
    }

    @Override
    protected void handleOnDestroy() {
        try {
            // pending 呼叫一定要 resolve，免得 JS 端 Promise 永遠掛著
            finishPendingOpen("瀏覽器已關閉", true);
            if (pendingOpenTimeout != null) {
                mainHandler.removeCallbacks(pendingOpenTimeout);
                pendingOpenTimeout = null;
            }
            if (fileCallback != null) {
                fileCallback.onReceiveValue(null);
                fileCallback = null;
            }
            if (webView != null) {
                webView.stopLoading();
                webView.setWebViewClient(new WebViewClient());
                webView.setWebChromeClient(new WebChromeClient());
                if (webView.getParent() instanceof ViewGroup) {
                    ((ViewGroup) webView.getParent()).removeView(webView);
                }
                webView.destroy();
                webView = null;
            }
            if (container != null && container.getParent() instanceof ViewGroup) {
                ((ViewGroup) container.getParent()).removeView(container);
            }
            container = null;
            urlLabel = null;
            if (instanceRef != null && instanceRef.get() == this) instanceRef = null;
        } catch (Throwable ignored) {
        }
        super.handleOnDestroy();
    }

    /** MainActivity 的 onActivityResult 先問這裡（檔案選擇器結果） */
    public static boolean deliverActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode != REQ_FILE_CHOOSER) return false;
        CeoBrowserPlugin plugin = instanceRef == null ? null : instanceRef.get();
        if (plugin == null || plugin.fileCallback == null) return false;
        Uri[] result = null;
        if (resultCode == Activity.RESULT_OK && data != null && data.getData() != null) {
            result = new Uri[]{data.getData()};
        }
        plugin.fileCallback.onReceiveValue(result);
        plugin.fileCallback = null;
        return true;
    }

    private void runOnUi(Runnable r) {
        Activity activity = getActivity();
        if (activity != null) activity.runOnUiThread(r);
        else mainHandler.post(r);
    }

    /** 建立（或取回）背景 WebView。必須在 UI thread 呼叫。 */
    private WebView ensureWebView() {
        if (webView != null) return webView;
        Activity activity = getActivity();
        if (activity == null) return null;

        container = new LinearLayout(activity);
        container.setOrientation(LinearLayout.VERTICAL);
        container.setBackgroundColor(Color.WHITE);
        container.setVisibility(View.INVISIBLE);

        LinearLayout bar = new LinearLayout(activity);
        bar.setOrientation(LinearLayout.HORIZONTAL);
        bar.setGravity(Gravity.CENTER_VERTICAL);
        bar.setPadding(24, 16, 16, 16);
        bar.setBackgroundColor(Color.rgb(32, 36, 44));

        urlLabel = new TextView(activity);
        urlLabel.setTextColor(Color.WHITE);
        urlLabel.setTextSize(13);
        urlLabel.setSingleLine(true);
        urlLabel.setEllipsize(android.text.TextUtils.TruncateAt.END);
        urlLabel.setText("CEO 瀏覽器");
        bar.addView(urlLabel, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        Button doneButton = new Button(activity);
        doneButton.setText("完成，交回 CEO");
        doneButton.setOnClickListener(v -> hideInternal(true));
        bar.addView(doneButton, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        container.addView(bar, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        webView = new WebView(activity);
        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setLoadWithOverviewMode(true);
        settings.setUseWideViewPort(true);
        settings.setSupportZoom(true);
        settings.setBuiltInZoomControls(true);
        settings.setDisplayZoomControls(false);
        settings.setSupportMultipleWindows(true);
        settings.setJavaScriptCanOpenWindowsAutomatically(false);
        settings.setMediaPlaybackRequiresUserGesture(true);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
            settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        }

        CookieManager cookies = CookieManager.getInstance();
        cookies.setAcceptCookie(true);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
            cookies.setAcceptThirdPartyCookies(webView, true);
        }

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return !isAllowedUrl(request.getUrl() == null ? "" : request.getUrl().toString());
            }

            @Override
            @SuppressWarnings("deprecation")
            public boolean shouldOverrideUrlLoading(WebView view, String url) {
                return !isAllowedUrl(url);
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                updateUrlLabel(url);
                try {
                    CookieManager.getInstance().flush();
                } catch (Throwable ignored) {
                }
                finishPendingOpen(null, false);
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request != null && request.isForMainFrame()) {
                    lastError = error != null && error.getDescription() != null
                            ? error.getDescription().toString() : "載入錯誤";
                    finishPendingOpen(lastError, false);
                }
            }

            @Override
            public void onReceivedSslError(WebView view, SslErrorHandler handler, android.net.http.SslError error) {
                // SSL 錯誤一律不放行（避免中間人），把錯誤回給 JS 讓 CEO 知道
                handler.cancel();
                lastError = "SSL 憑證錯誤，已擋下這個頁面";
                finishPendingOpen(lastError, false);
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onCreateWindow(WebView view, boolean isDialog, boolean isUserGesture,
                                          android.os.Message resultMsg) {
                // target=_blank 的連結改在同一個 WebView 開，session 才接得上
                final WebView temp = new WebView(view.getContext());
                temp.setWebViewClient(new WebViewClient() {
                    @Override
                    public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest request) {
                        String url = request.getUrl() == null ? "" : request.getUrl().toString();
                        if (isAllowedUrl(url) && webView != null) webView.loadUrl(url);
                        // 暫存 popup 用完就銷毀，別留著吃記憶體/計時器
                        mainHandler.post(() -> {
                            try {
                                temp.stopLoading();
                                temp.setWebViewClient(new WebViewClient());
                                temp.destroy();
                            } catch (Throwable ignored) {
                            }
                        });
                        return true;
                    }
                });
                WebView.WebViewTransport transport = (WebView.WebViewTransport) resultMsg.obj;
                transport.setWebView(temp);
                resultMsg.sendToTarget();
                return true;
            }

            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback,
                                             FileChooserParams params) {
                if (fileCallback != null) fileCallback.onReceiveValue(null);
                fileCallback = callback;
                try {
                    Intent intent = new Intent(Intent.ACTION_GET_CONTENT);
                    intent.addCategory(Intent.CATEGORY_OPENABLE);
                    intent.setType("*/*");
                    getActivity().startActivityForResult(intent, REQ_FILE_CHOOSER);
                    return true;
                } catch (Throwable e) {
                    fileCallback = null;
                    return false;
                }
            }

            @Override
            public boolean onJsAlert(WebView view, String url, String message, JsResult result) {
                result.confirm();
                return true;
            }

            @Override
            public boolean onJsConfirm(WebView view, String url, String message, JsResult result) {
                result.cancel();
                return true;
            }

            @Override
            public boolean onJsPrompt(WebView view, String url, String message, String defaultValue,
                                      JsPromptResult result) {
                result.cancel();
                return true;
            }
        });

        webView.setDownloadListener((url, userAgent, contentDisposition, mimeType, contentLength) -> {
            JSObject data = new JSObject();
            data.put("url", url == null ? "" : url);
            notifyListeners("downloadBlocked", data);
        });

        container.addView(webView, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));

        View decor = activity.getWindow().getDecorView();
        if (decor instanceof ViewGroup) {
            ((ViewGroup) decor).addView(container, new FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        }
        return webView;
    }

    private boolean isAllowedUrl(String url) {
        if (url == null) return false;
        String u = url.trim().toLowerCase();
        // cleartext 已在 Manifest 明確關閉：只准 https（http 會被系統擋，提前說清楚）
        return u.startsWith("https://") || u.equals("about:blank");
    }

    private void updateUrlLabel(String url) {
        if (urlLabel != null && url != null) urlLabel.setText(url);
    }

    private void finishPendingOpen(String error, boolean timedOut) {
        PluginCall call = pendingOpen;
        if (call == null) return;
        pendingOpen = null;
        if (pendingOpenTimeout != null) {
            mainHandler.removeCallbacks(pendingOpenTimeout);
            pendingOpenTimeout = null;
        }
        JSObject ret = new JSObject();
        ret.put("url", webView != null && webView.getUrl() != null ? webView.getUrl() : "");
        ret.put("title", webView != null && webView.getTitle() != null ? webView.getTitle() : "");
        ret.put("timedOut", timedOut);
        if (error != null && !error.isEmpty()) ret.put("error", error);
        call.resolve(ret);
    }

    private void hideInternal(boolean notify) {
        runOnUi(() -> {
            if (container != null) container.setVisibility(View.INVISIBLE);
            try {
                CookieManager.getInstance().flush();
            } catch (Throwable ignored) {
            }
            if (notify) {
                JSObject data = new JSObject();
                data.put("url", webView != null && webView.getUrl() != null ? webView.getUrl() : "");
                notifyListeners("handoffDone", data);
            }
        });
    }

    @PluginMethod
    public void open(PluginCall call) {
        String url = call.getString("url", "");
        if (url == null || !isAllowedUrl(url) || url.equals("about:blank")) {
            call.reject("只允許 https 網址");
            return;
        }
        int timeoutMs = call.getInt("timeoutMs", 30000);
        runOnUi(() -> {
            WebView view = ensureWebView();
            if (view == null) {
                call.reject("無法建立 WebView");
                return;
            }
            // 上一個 open 還沒結束就被新的取代：先把舊的以逾時收掉
            finishPendingOpen(null, true);
            pendingOpen = call;
            lastError = "";
            pendingOpenTimeout = () -> finishPendingOpen(lastError, true);
            mainHandler.postDelayed(pendingOpenTimeout, Math.max(3000, timeoutMs));
            updateUrlLabel(url);
            view.loadUrl(url);
        });
    }

    @PluginMethod
    public void eval(PluginCall call) {
        String script = call.getString("script", "");
        if (script == null || script.isEmpty()) {
            call.reject("缺少 script");
            return;
        }
        runOnUi(() -> {
            WebView view = ensureWebView();
            if (view == null) {
                call.reject("無法建立 WebView");
                return;
            }
            view.evaluateJavascript(script, value -> {
                JSObject ret = new JSObject();
                // evaluateJavascript 回傳 JSON 編碼字串（或 "null"），原樣交給 JS 解
                if (value == null || value.equals("null")) ret.put("result", (Object) null);
                else ret.put("result", value);
                call.resolve(ret);
            });
        });
    }

    @PluginMethod
    public void show(PluginCall call) {
        runOnUi(() -> {
            WebView view = ensureWebView();
            if (view == null || container == null) {
                call.reject("無法建立 WebView");
                return;
            }
            updateUrlLabel(view.getUrl());
            container.setVisibility(View.VISIBLE);
            container.bringToFront();
            JSObject ret = new JSObject();
            ret.put("url", view.getUrl() == null ? "" : view.getUrl());
            call.resolve(ret);
        });
    }

    @PluginMethod
    public void hide(PluginCall call) {
        hideInternal(false);
        JSObject ret = new JSObject();
        ret.put("url", webView != null && webView.getUrl() != null ? webView.getUrl() : "");
        call.resolve(ret);
    }

    @PluginMethod
    public void back(PluginCall call) {
        runOnUi(() -> {
            JSObject ret = new JSObject();
            if (webView != null && webView.canGoBack()) {
                webView.goBack();
                ret.put("ok", true);
            } else {
                ret.put("ok", false);
            }
            ret.put("url", webView != null && webView.getUrl() != null ? webView.getUrl() : "");
            call.resolve(ret);
        });
    }

    @PluginMethod
    public void state(PluginCall call) {
        runOnUi(() -> {
            JSObject ret = new JSObject();
            ret.put("url", webView != null && webView.getUrl() != null ? webView.getUrl() : "");
            ret.put("title", webView != null && webView.getTitle() != null ? webView.getTitle() : "");
            ret.put("canGoBack", webView != null && webView.canGoBack());
            ret.put("visible", container != null && container.getVisibility() == View.VISIBLE);
            call.resolve(ret);
        });
    }

    @PluginMethod
    public void screenshot(PluginCall call) {
        runOnUi(() -> {
            try {
                WebView view = ensureWebView();
                if (view == null) {
                    call.reject("無法建立 WebView");
                    return;
                }
                int width = view.getWidth();
                int height = view.getHeight();
                if (width <= 0 || height <= 0) {
                    // 容器 INVISIBLE 時理論上已有版面尺寸；沒有就手動量測一次
                    int wSpec = View.MeasureSpec.makeMeasureSpec(1080, View.MeasureSpec.EXACTLY);
                    int hSpec = View.MeasureSpec.makeMeasureSpec(1920, View.MeasureSpec.EXACTLY);
                    view.measure(wSpec, hSpec);
                    view.layout(0, 0, view.getMeasuredWidth(), view.getMeasuredHeight());
                    width = view.getWidth();
                    height = view.getHeight();
                }
                if (width <= 0 || height <= 0) {
                    call.reject("WebView 還沒有畫面尺寸");
                    return;
                }
                Bitmap bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888);
                Canvas canvas = new Canvas(bitmap);
                canvas.drawColor(Color.WHITE);
                view.draw(canvas);
                Bitmap out = bitmap;
                if (width > 1080) {
                    int scaledHeight = Math.max(1, (int) ((long) height * 1080 / width));
                    out = Bitmap.createScaledBitmap(bitmap, 1080, scaledHeight, true);
                }
                ByteArrayOutputStream stream = new ByteArrayOutputStream();
                out.compress(Bitmap.CompressFormat.JPEG, 80, stream);
                String base64 = Base64.encodeToString(stream.toByteArray(), Base64.NO_WRAP);
                JSObject ret = new JSObject();
                ret.put("dataUrl", "data:image/jpeg;base64," + base64);
                ret.put("width", out.getWidth());
                ret.put("height", out.getHeight());
                call.resolve(ret);
                if (out != bitmap) out.recycle();
                bitmap.recycle();
            } catch (Throwable e) {
                call.reject("截圖失敗：" + e.getMessage());
            }
        });
    }

    @PluginMethod
    public void stop(PluginCall call) {
        runOnUi(() -> {
            if (webView != null) webView.stopLoading();
            finishPendingOpen(null, true);
        });
        call.resolve();
    }
}

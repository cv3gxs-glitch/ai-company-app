package com.cubelv.aicompany;

import android.app.Activity;
import android.net.Uri;
import android.os.Bundle;
import android.view.ViewGroup;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.LinearLayout;

import java.io.ByteArrayInputStream;
import java.nio.charset.StandardCharsets;

/**
 * 藍新信用卡頁：App 內開一個 WebView 送表單。
 * 買家付款完成後藍新會導回 RETURN_URL；這裡攔到就關掉頁面，
 * 真正的「有沒有付成功」由 Plugin 再向藍新查一次，不靠這個頁面的參數。
 */
public class NeWebPayActivity extends Activity {

    private WebView web;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        String gateway = getIntent().getStringExtra("gateway");
        String form = getIntent().getStringExtra("formBody");
        if (gateway == null || form == null) {
            finish();
            return;
        }

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        web = new WebView(this);
        web.getSettings().setJavaScriptEnabled(true);
        web.getSettings().setDomStorageEnabled(true);
        web.getSettings().setSupportMultipleWindows(false);
        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                if (isReturnUrl(request.getUrl())) {
                    done();
                    return true;
                }
                return false;
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, String url) {
                if (url != null && isReturnUrl(Uri.parse(url))) {
                    done();
                    return true;
                }
                return false;
            }

            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                // 藍新返回是 POST 表單，shouldOverrideUrlLoading 有時拿不到，這裡再攔一次
                if (isReturnUrl(request.getUrl())) {
                    runOnUiThread(new Runnable() {
                        @Override
                        public void run() {
                            done();
                        }
                    });
                    return new WebResourceResponse("text/html", "utf-8",
                            new ByteArrayInputStream("<html><body>完成，請回到 App</body></html>"
                                    .getBytes(StandardCharsets.UTF_8)));
                }
                return super.shouldInterceptRequest(view, request);
            }
        });
        root.addView(web, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        setContentView(root);
        // 旋轉/重建時還原狀態，不要重送付款表單（可能重複下單）
        if (savedInstanceState != null && web.restoreState(savedInstanceState) != null) {
            return;
        }
        web.postUrl(gateway, form.getBytes(StandardCharsets.UTF_8));
    }

    /** 回跳網址精確比對 scheme/host/path（startsWith 會被 return.evil.com 之類騙過） */
    private static boolean isReturnUrl(Uri uri) {
        if (uri == null) return false;
        Uri want = Uri.parse(NeWebPay.RETURN_URL);
        return want.getScheme() != null && want.getScheme().equalsIgnoreCase(uri.getScheme())
                && want.getHost() != null && want.getHost().equalsIgnoreCase(uri.getHost())
                && want.getPath() != null && want.getPath().equals(uri.getPath());
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        if (web != null) web.saveState(outState);
    }

    private void done() {
        setResult(RESULT_OK, getIntent());
        finish();
    }

    @Override
    public void onBackPressed() {
        // 按返回就當作離開付款頁；Plugin 仍會查一次，已付款會照樣開通
        done();
    }

    @Override
    protected void onDestroy() {
        if (web != null) {
            web.stopLoading();
            web.setWebViewClient(new WebViewClient());
            if (web.getParent() instanceof ViewGroup) {
                ((ViewGroup) web.getParent()).removeView(web);
            }
            web.destroy();
            web = null;
        }
        super.onDestroy();
    }
}

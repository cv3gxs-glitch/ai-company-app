package com.cubelv.aicompany;

import android.content.Intent;
import android.os.Build;
import android.os.Bundle;
import android.webkit.WebView;
import android.widget.Toast;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(LocalModelPlugin.class);
        registerPlugin(WebAIPlugin.class);
        registerPlugin(SystemSpeechPlugin.class);
        registerPlugin(SchedulePlugin.class);
        registerPlugin(CalendarPlugin.class);
        registerPlugin(NotificationPlugin.class);
        registerPlugin(GmailPlugin.class);
        registerPlugin(CeoBrowserPlugin.class);
        registerPlugin(DownloadsPlugin.class);
        registerPlugin(ScreenPlugin.class);
        super.onCreate(savedInstanceState);
        captureScheduleLaunch(getIntent());
        captureWebAiHandoff(getIntent());
        installCrashLogger();
        try {
            WebView wv = getBridge() != null ? getBridge().getWebView() : null;
            if (wv != null) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    wv.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false);
                }
                CeoService.attachWebView(wv);
            }
        } catch (Throwable ignored) {
        }
    }

    /** 點提醒通知開啟 App：把排程 id 交給 SchedulePlugin，JS 啟動時讀取並切到 CEO 分頁 */
    private void captureScheduleLaunch(Intent intent) {
        try {
            if (intent != null) {
                String id = intent.getStringExtra(ScheduleAlarms.EXTRA_ID);
                if (id != null && !id.isEmpty()) SchedulePlugin.launchScheduleId = id;
            }
        } catch (Throwable ignored) {
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        captureScheduleLaunch(intent);
        captureWebAiHandoff(intent);
    }

    /** 網頁版 AI 需要登入／驗證交接（v0.50.96）：打開該站頁面讓使用者處理 */
    private void captureWebAiHandoff(Intent intent) {
        try {
            if (intent == null) return;
            String site = intent.getStringExtra(WebAiService.EXTRA_SITE);
            if (site != null && !site.isEmpty()) {
                WebAIPlugin.showSiteFromHandoff(site);
            }
        } catch (Throwable ignored) {
        }
    }

    @Override
    public void onDestroy() {
        try {
            CeoService.detachWebView();
        } catch (Throwable ignored) {
        }
        super.onDestroy();
    }

    /**
     * 原生層出錯時把堆疊寫進檔案，下一次打開 App 在地端模型頁看得到，
     * 不用接電腦抓 log 也能知道「開始聽」是掛在哪一步。
     */
    private static boolean crashLoggerInstalled = false;

    private void installCrashLogger() {
        // Activity 重建會重跑 onCreate：只裝一次，免得 handler 一層包一層重複寫 log
        synchronized (MainActivity.class) {
            if (crashLoggerInstalled) return;
            crashLoggerInstalled = true;
        }
        final Thread.UncaughtExceptionHandler prev = Thread.getDefaultUncaughtExceptionHandler();
        Thread.setDefaultUncaughtExceptionHandler(new Thread.UncaughtExceptionHandler() {
            @Override
            public void uncaughtException(Thread t, Throwable e) {
                try {
                    LocalModelPlugin.appendCrashLog(getApplicationContext(),
                            "uncaught/" + t.getName(), e);
                } catch (Throwable ignored) {
                }
                if (prev != null) prev.uncaughtException(t, e);
            }
        });
    }

    /** 系統記憶體吃緊或 App 退到背景時記一筆，下次回來可分辨是不是被系統收掉 */
    @Override
    public void onTrimMemory(int level) {
        super.onTrimMemory(level);
        try {
            SdVideoEngine.logLine("-- app onTrimMemory level=" + level + " --");
        } catch (Throwable ignored) {
        }
    }

    /** 連按兩次返回鍵才離開 App；第一次先讓網頁關浮層或回上一個分頁 */
    private long lastBackAt = 0;

    @Override
    public void onBackPressed() {
        // 原生容器（WebAI/CEO 瀏覽器）開著時先給它處理，不要直接問網頁層/離開
        try {
            if (WebAIPlugin.handleBack()) return;
            if (CeoBrowserPlugin.handleBack()) return;
        } catch (Throwable ignored) {
        }
        try {
            if (getBridge() != null && getBridge().getWebView() != null) {
                getBridge().getWebView().evaluateJavascript(
                        "(function(){try{return (window.__handleAppBack && window.__handleAppBack()) ? '1' : '0';}catch(e){return '0';}})()",
                        value -> {
                            boolean handled = value != null && value.contains("1");
                            if (!handled) handleExitBack();
                        });
                return;
            }
        } catch (Throwable ignored) {
        }
        handleExitBack();
    }

    private void handleExitBack() {
        long now = System.currentTimeMillis();
        if (now - lastBackAt < 2000) {
            finish();
            return;
        }
        lastBackAt = now;
        try {
            Toast.makeText(this, "再按一次返回鍵即可離開", Toast.LENGTH_SHORT).show();
        } catch (Throwable ignored) {
        }
    }

    /**
     * 網頁裡按附加檔案時，系統選擇器選完的結果要先交回給我們的網頁外掛。
     * 沒接住的話，網站那邊的檔案欄位會一直卡在「等選擇」的狀態。
     */
    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (CeoBrowserPlugin.deliverActivityResult(requestCode, resultCode, data)) return;
        if (WebAIPlugin.deliverActivityResult(requestCode, resultCode, data)) return;
        super.onActivityResult(requestCode, resultCode, data);
    }
}

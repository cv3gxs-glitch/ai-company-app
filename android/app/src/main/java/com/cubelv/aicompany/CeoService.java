package com.cubelv.aicompany;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.net.Uri;
import android.os.PowerManager;
import android.webkit.WebView;

import androidx.core.app.NotificationCompat;

import java.lang.ref.WeakReference;

/**
 * CEO 分頁在跑長時間任務（等 GitHub Actions、修錯迴圈）時撐住前景狀態：
 * 切到別的 App 或關螢幕都不會被系統收掉，通知列會顯示目前階段。
 * 真正的邏輯在網頁層跑，這支服務只負責前景狀態與通知。
 */
public class CeoService extends Service {

    private static final String CHANNEL = "ceo_task";
    private static final String DONE_CHANNEL = "ceo_done";
    private static final int NOTI_ID = 4712;
    private static final int DONE_ID = 4713;
    public static final String ACTION_STOP = "com.cubelv.aicompany.CEO_STOP";

    private static volatile boolean running = false;
    private static volatile boolean stopRequested = false;
    private static int generation = 0;
    private static volatile String title = "CEO 工作中";
    private static volatile String text = "";
    private static PowerManager.WakeLock wakeLock;

    private static final Handler heartbeatHandler = new Handler(Looper.getMainLooper());
    private static volatile boolean heartbeatScheduled = false;
    private static volatile WeakReference<WebView> webViewRef = null;

    /** MainActivity 建立好 WebView 後交給背景心跳使用 */
    public static void attachWebView(WebView wv) {
        webViewRef = wv == null ? null : new WeakReference<>(wv);
    }

    public static void detachWebView() {
        webViewRef = null;
    }

    public static boolean isRunning() {
        return running;
    }

    /**
     * 喚醒一次 CEO 網頁層（v0.50.96 抽出）：WebAiService 背景回答時也呼叫，
     * 即使 CeoService 本身沒在跑，CEO 的等待計時與下一步仍被心跳驅動。
     */
    public static void pumpOnce() {
        try {
            WebView wv = webViewRef == null ? null : webViewRef.get();
            if (wv != null) {
                try {
                    wv.resumeTimers();
                } catch (Throwable ignored) {
                }
                try {
                    wv.evaluateJavascript(
                            "(function(){try{if(window.__ceoBgPump){window.__ceoBgPump();return '1';}}catch(e){}return '0';})()",
                            null);
                } catch (Throwable ignored) {
                }
            }
        } catch (Throwable ignored) {
        }
    }

    /** 背景時每 1 秒叫一次網頁的 __ceoBgPump，讓等待計時不靠被系統節流的 setTimeout */
    private static final Runnable heartbeatRunnable = new Runnable() {
        @Override
        public void run() {
            if (!running || stopRequested) {
                heartbeatScheduled = false;
                return;
            }
            pumpOnce();
            heartbeatHandler.postDelayed(this, 1000);
        }
    };

    private static void startHeartbeat() {
        if (heartbeatScheduled) return;
        heartbeatScheduled = true;
        heartbeatHandler.removeCallbacks(heartbeatRunnable);
        heartbeatHandler.postDelayed(heartbeatRunnable, 500);
    }

    private static void stopHeartbeat() {
        heartbeatScheduled = false;
        heartbeatHandler.removeCallbacks(heartbeatRunnable);
    }

    /** 前景服務本身不會阻止 CPU 休眠；持有 partial wake lock 才能在關螢幕時繼續等編譯、修錯 */
    private static synchronized void acquireWakeLock(Context ctx) {
        try {
            if (wakeLock != null && wakeLock.isHeld()) return;
            PowerManager pm = (PowerManager) ctx.getApplicationContext().getSystemService(Context.POWER_SERVICE);
            if (pm == null) return;
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "aicompany:ceo_task");
            wakeLock.setReferenceCounted(false);
            wakeLock.acquire(12 * 60 * 60 * 1000L);
        } catch (Exception ignored) {
        }
    }

    private static synchronized void releaseWakeLock() {
        try {
            if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        } catch (Exception ignored) {
        }
        wakeLock = null;
    }

    private static void ensureChannels(Context ctx) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        try {
            NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm == null) return;
            NotificationChannel ch = new NotificationChannel(CHANNEL, "CEO 任務進行中", NotificationManager.IMPORTANCE_LOW);
            ch.setDescription("CEO 分頁正在寫程式、等編譯或自動修錯");
            ch.setShowBadge(false);
            nm.createNotificationChannel(ch);
            NotificationChannel done = new NotificationChannel(DONE_CHANNEL, "CEO 任務結果", NotificationManager.IMPORTANCE_DEFAULT);
            done.setDescription("CEO 任務完成或失敗的通知");
            nm.createNotificationChannel(done);
        } catch (Exception ignored) {
        }
    }

    public static synchronized void startOrUpdate(Context ctx, String t, String x) {
        stopRequested = false;
        // 只在冷啟動換世代：update 時換會讓還沒送達的 onStartCommand 誤判過期
        int gen = running ? generation : ++generation;
        if (t != null && !t.isEmpty()) title = t;
        if (x != null) text = x;
        ensureChannels(ctx);
        acquireWakeLock(ctx);
        if (running) {
            startHeartbeat();
            try {
                NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
                if (nm != null) nm.notify(NOTI_ID, build(ctx));
            } catch (Exception ignored) {
            }
            return;
        }
        try {
            Intent i = new Intent(ctx, CeoService.class);
            i.putExtra("gen", gen);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                ctx.startForegroundService(i);
            } else {
                ctx.startService(i);
            }
            running = true;
            startHeartbeat();
        } catch (Exception ignored) {
            // 起不來不影響網頁層的任務；但 wakelock 不能白白持有
            if (!running) releaseWakeLock();
        }
    }

    public static synchronized void stop(Context ctx, String notifyTitle, String notifyText) {
        generation++;
        running = false;
        stopRequested = true;
        stopHeartbeat();
        releaseWakeLock();
        try {
            NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) nm.cancel(NOTI_ID);
            ctx.stopService(new Intent(ctx, CeoService.class));
        } catch (Exception ignored) {
        }
        if (notifyTitle != null && !notifyTitle.isEmpty()) {
            try {
                ensureChannels(ctx);
                NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
                if (nm != null) nm.notify(DONE_ID, buildDone(ctx, notifyTitle, notifyText == null ? "" : notifyText));
            } catch (Exception ignored) {
            }
        }
    }

    private static PendingIntent openIntent(Context ctx, int req) {
        Intent open = new Intent(ctx, MainActivity.class);
        open.setData(Uri.parse("aicompany://ceo/open/" + req));
        open.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) flags |= PendingIntent.FLAG_IMMUTABLE;
        return PendingIntent.getActivity(ctx, req, open, flags);
    }

    private static Notification build(Context ctx) {
        // 通知列停止按鈕（v0.50.84）：送 ACTION_STOP 給服務，服務轉呼叫網頁層停止任務
        Intent stopIntent = new Intent(ctx, CeoService.class);
        stopIntent.setAction(ACTION_STOP);
        stopIntent.setData(Uri.parse("aicompany://ceo/stop/" + generation));
        stopIntent.putExtra("gen", generation);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) flags |= PendingIntent.FLAG_IMMUTABLE;
        PendingIntent stopPi = PendingIntent.getService(ctx, 1, stopIntent, flags);
        return new NotificationCompat.Builder(ctx, CHANNEL)
                .setSmallIcon(android.R.drawable.stat_sys_upload)
                .setContentTitle(title)
                .setContentText(text)
                .setOnlyAlertOnce(true)
                .setOngoing(true)
                .setShowWhen(false)
                .setContentIntent(openIntent(ctx, 0))
                .addAction(android.R.drawable.ic_media_pause, "停止", stopPi)
                .setPriority(NotificationCompat.PRIORITY_LOW)
                .build();
    }

    private static Notification buildDone(Context ctx, String t, String x) {
        return new NotificationCompat.Builder(ctx, DONE_CHANNEL)
                .setSmallIcon(android.R.drawable.stat_sys_upload_done)
                .setContentTitle(t)
                .setContentText(x)
                .setAutoCancel(true)
                .setContentIntent(openIntent(ctx, 2))
                .setPriority(NotificationCompat.PRIORITY_DEFAULT)
                .build();
    }

    @Override
    public void onCreate() {
        super.onCreate();
        ensureChannels(this);
        acquireWakeLock(this);
        Notification n = build(this);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            startForeground(NOTI_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
        } else {
            startForeground(NOTI_ID, n);
        }
        if (stopRequested) {
            // 已被要求停止後服務才晚一步建立：收掉，不要留下常駐通知
            running = false;
            stopHeartbeat();
            releaseWakeLock();
            stopForeground(STOP_FOREGROUND_REMOVE);
            stopSelf();
            return;
        }
        running = true;
        startHeartbeat();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_STOP.equals(intent.getAction())) {
            synchronized (CeoService.class) {
                if (intent.getIntExtra("gen", generation) != generation) return START_NOT_STICKY;
            }
            // 通知列按停止：叫網頁層停任務，服務隨即收掉（任務狀態由網頁層登記）
            try {
                WebView wv = webViewRef == null ? null : webViewRef.get();
                if (wv != null) {
                    wv.evaluateJavascript(
                            "(function(){try{if(window.__ceoStopFromNotification){window.__ceoStopFromNotification();}}catch(e){}})()",
                            null);
                }
            } catch (Throwable ignored) {
            }
            stop(this, "", "");
            stopSelf();
            return START_NOT_STICKY;
        }
        if (intent == null) {
            // 被系統殺掉後重啟：任務邏輯在網頁層，服務單獨活著沒意義，收掉等 App 重開續跑
            stopSelf();
            return START_NOT_STICKY;
        }
        synchronized (CeoService.class) {
            if (stopRequested || intent.getIntExtra("gen", generation) != generation) {
                stopSelf();
                return START_NOT_STICKY;
            }
        }
        return START_STICKY;
    }

    /** Android 15 dataSync 前景服務逾時（約 6 小時）：通知使用者並收掉，避免被系統強制停 */
    @Override
    public void onTimeout(int startId, int fgsType) {
        stop(this, "CEO 任務背景逾時", "前景服務已達系統上限，任務已中斷；打開 App 可按「繼續」續跑。");
        stopSelf();
    }

    @Override
    public void onDestroy() {
        running = false;
        stopHeartbeat();
        releaseWakeLock();
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                stopForeground(STOP_FOREGROUND_REMOVE);
            } else {
                //noinspection deprecation
                stopForeground(true);
            }
        } catch (Exception ignored) {
        }
        try {
            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) nm.cancel(NOTI_ID);
        } catch (Exception ignored) {
        }
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}

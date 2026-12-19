package com.cubelv.aicompany;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;

import androidx.core.app.NotificationCompat;

/**
 * 網頁版 AI 背景回答的前景服務（v0.50.96）。
 *
 * WebView 本體仍由 WebAIPlugin 持有（同一個實例、同一份 cookie／登入狀態），
 * 這支服務負責讓它在 App 切到背景、關螢幕時還能跑完：
 * partial wake lock 保持 CPU、常駐通知（含停止鈕）、每秒心跳喚醒
 * WebView timers 並驅動 CEO 的 __ceoBgPump，讓等待計時與下一步不被節流。
 */
public class WebAiService extends Service {

    private static final String CHANNEL = "webai_bg";
    private static final String DONE_CHANNEL = "webai_done";
    private static final int NOTI_ID = 4716;
    private static final int DONE_ID = 4717;
    private static final int HANDOFF_ID = 4718;
    public static final String ACTION_STOP = "com.cubelv.aicompany.WEBAI_STOP";
    public static final String EXTRA_SITE = "webai_site";
    public static final String EXTRA_REASON = "webai_reason";

    private static volatile boolean running = false;
    private static volatile boolean stopRequested = false;
    private static int generation = 0;
    private static volatile String siteLabel = "網頁版 AI";
    private static PowerManager.WakeLock wakeLock;

    private static final Handler heartbeatHandler = new Handler(Looper.getMainLooper());
    private static volatile boolean heartbeatScheduled = false;

    public static boolean isRunning() {
        return running;
    }

    /** 每秒喚醒：WebView timers 不被節流、CEO 等待計時往前走 */
    private static final Runnable heartbeatRunnable = new Runnable() {
        @Override
        public void run() {
            if (!running || stopRequested) {
                heartbeatScheduled = false;
                return;
            }
            try {
                WebAIPlugin.heartbeatBackground();
            } catch (Throwable ignored) {
            }
            try {
                CeoService.pumpOnce();
            } catch (Throwable ignored) {
            }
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

    private static synchronized void acquireWakeLock(Context ctx) {
        try {
            if (wakeLock != null && wakeLock.isHeld()) return;
            PowerManager pm = (PowerManager) ctx.getApplicationContext()
                    .getSystemService(Context.POWER_SERVICE);
            if (pm == null) return;
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "aicompany:webai_bg");
            wakeLock.setReferenceCounted(false);
            // 一次 ask 上限約 4 分鐘（生圖更久）；10 分鐘足夠且不會無限耗電
            wakeLock.acquire(10 * 60 * 1000L);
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
            NotificationManager nm = (NotificationManager)
                    ctx.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm == null) return;
            NotificationChannel ch = new NotificationChannel(
                    CHANNEL, "網頁版 AI 背景回答", NotificationManager.IMPORTANCE_LOW);
            ch.setDescription("ChatGPT／Gemini 網頁版在背景回答中");
            ch.setShowBadge(false);
            nm.createNotificationChannel(ch);
            NotificationChannel done = new NotificationChannel(
                    DONE_CHANNEL, "網頁版 AI 結果", NotificationManager.IMPORTANCE_DEFAULT);
            done.setDescription("網頁版 AI 回答完成或需要你處理時通知");
            nm.createNotificationChannel(done);
        } catch (Exception ignored) {
        }
    }

    public static synchronized void start(Context ctx, String label) {
        stopRequested = false;
        int gen = running ? generation : ++generation;
        if (label != null && !label.isEmpty()) siteLabel = label;
        ensureChannels(ctx);
        acquireWakeLock(ctx);
        if (running) {
            startHeartbeat();
            try {
                NotificationManager nm = (NotificationManager)
                        ctx.getSystemService(Context.NOTIFICATION_SERVICE);
                if (nm != null) nm.notify(NOTI_ID, build(ctx));
            } catch (Exception ignored) {
            }
            return;
        }
        try {
            Intent i = new Intent(ctx, WebAiService.class);
            i.putExtra("gen", gen);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                ctx.startForegroundService(i);
            } else {
                ctx.startService(i);
            }
            running = true;
            startHeartbeat();
        } catch (Exception ignored) {
            // 起不來（例如背景啟動限制）不擋送出本身；但 wakelock 不能白白持有
            if (!running) releaseWakeLock();
        }
    }

    /** 收掉前景服務；notifyTitle 非空時發一則完成／結果通知 */
    public static synchronized void stop(Context ctx, String notifyTitle, String notifyText) {
        generation++;
        running = false;
        stopRequested = true;
        stopHeartbeat();
        releaseWakeLock();
        try {
            NotificationManager nm = (NotificationManager)
                    ctx.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) nm.cancel(NOTI_ID);
            ctx.stopService(new Intent(ctx, WebAiService.class));
        } catch (Exception ignored) {
        }
        if (notifyTitle != null && !notifyTitle.isEmpty()) {
            notifyDone(ctx, notifyTitle, notifyText);
        }
    }

    public static void notifyDone(Context ctx, String title, String text) {
        try {
            ensureChannels(ctx);
            NotificationManager nm = (NotificationManager)
                    ctx.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm == null) return;
            nm.notify(DONE_ID, new NotificationCompat.Builder(ctx, DONE_CHANNEL)
                    .setSmallIcon(android.R.drawable.stat_sys_upload_done)
                    .setContentTitle(title)
                    .setContentText(text == null ? "" : text)
                    .setAutoCancel(true)
                    .setContentIntent(openIntent(ctx, 12, null, null))
                    .setPriority(NotificationCompat.PRIORITY_DEFAULT)
                    .build());
        } catch (Exception ignored) {
        }
    }

    /**
     * 需要使用者處理（登入／驗證）時把 App 拉回前景交接：
     * 先試著直接開 MainActivity（背景啟動限制下可能被系統擋），
     * 同時發高優先通知，使用者點通知也能進來處理。
     */
    public static void bringToForeground(Context ctx, String site, String reason, String label) {
        try {
            ensureChannels(ctx);
            NotificationManager nm = (NotificationManager)
                    ctx.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) {
                String what = "captcha".equals(reason) ? "需要完成驗證" : "需要重新登入";
                nm.notify(HANDOFF_ID, new NotificationCompat.Builder(ctx, DONE_CHANNEL)
                        .setSmallIcon(android.R.drawable.stat_sys_warning)
                        .setContentTitle(label + " " + what)
                        .setContentText("點一下打開 App 處理，CEO 任務會等你完成後繼續。")
                        .setAutoCancel(true)
                        .setContentIntent(openIntent(ctx, 13, site, reason))
                        .setPriority(NotificationCompat.PRIORITY_HIGH)
                        .build());
            }
        } catch (Exception ignored) {
        }
        try {
            Intent open = new Intent(ctx, MainActivity.class);
            open.setData(Uri.parse("aicompany://webai/handoff/" + site));
            open.putExtra(EXTRA_SITE, site);
            open.putExtra(EXTRA_REASON, reason);
            open.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK
                    | Intent.FLAG_ACTIVITY_SINGLE_TOP
                    | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            ctx.startActivity(open);
        } catch (Exception ignored) {
            // 背景啟動被擋就靠上面的通知交接
        }
    }

    private static PendingIntent openIntent(Context ctx, int req, String site, String reason) {
        Intent open = new Intent(ctx, MainActivity.class);
        open.setData(Uri.parse("aicompany://webai/open/" + req));
        if (site != null) open.putExtra(EXTRA_SITE, site);
        if (reason != null) open.putExtra(EXTRA_REASON, reason);
        open.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) flags |= PendingIntent.FLAG_IMMUTABLE;
        return PendingIntent.getActivity(ctx, req, open, flags);
    }

    private static Notification build(Context ctx) {
        Intent stopIntent = new Intent(ctx, WebAiService.class);
        stopIntent.setAction(ACTION_STOP);
        stopIntent.setData(Uri.parse("aicompany://webai/stop/" + generation));
        stopIntent.putExtra("gen", generation);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) flags |= PendingIntent.FLAG_IMMUTABLE;
        PendingIntent stopPi = PendingIntent.getService(ctx, 11, stopIntent, flags);
        return new NotificationCompat.Builder(ctx, CHANNEL)
                .setSmallIcon(android.R.drawable.stat_sys_download)
                .setContentTitle(siteLabel + " 背景回答中")
                .setContentText("切到別的 App 或關螢幕都會繼續，好了會通知你。")
                .setOnlyAlertOnce(true)
                .setOngoing(true)
                .setShowWhen(false)
                .setContentIntent(openIntent(ctx, 10, null, null))
                .addAction(android.R.drawable.ic_media_pause, "停止", stopPi)
                .setPriority(NotificationCompat.PRIORITY_LOW)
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
            synchronized (WebAiService.class) {
                if (intent.getIntExtra("gen", generation) != generation) return START_NOT_STICKY;
            }
            // 通知列按停止：取消這次 ask（結果以錯誤交回 CEO），服務隨即收掉
            try {
                WebAIPlugin.cancelBackgroundAsk();
            } catch (Throwable ignored) {
            }
            stop(this, "", "");
            stopSelf();
            return START_NOT_STICKY;
        }
        if (intent == null) {
            // 被系統殺掉後重啟：WebView 與任務都在 App 程序裡，單獨活著沒意義
            stopSelf();
            return START_NOT_STICKY;
        }
        synchronized (WebAiService.class) {
            if (stopRequested || intent.getIntExtra("gen", generation) != generation) {
                stopSelf();
                return START_NOT_STICKY;
            }
        }
        return START_STICKY;
    }

    @Override
    public void onTimeout(int startId, int fgsType) {
        try {
            WebAIPlugin.cancelBackgroundAsk();
        } catch (Throwable ignored) {
        }
        stop(this, "網頁版 AI 背景逾時", "前景服務已達系統上限，這次回答已中斷。");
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
            NotificationManager nm = (NotificationManager)
                    getSystemService(Context.NOTIFICATION_SERVICE);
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

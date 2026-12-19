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
import android.net.Uri;
import android.os.IBinder;
import android.os.PowerManager;

import androidx.core.app.NotificationCompat;

/**
 * 讓模型下載在背景繼續跑：切到別的 App、關螢幕都不會被系統收掉。
 * 下載本身還是 LocalModelPlugin 的背景執行緒在做，這支服務只負責撐住前景狀態與通知列進度。
 */
public class DownloadService extends Service {

    private static final String CHANNEL = "model_download";
    private static final int NOTI_ID = 4711;
    /** 通知列上「取消下載」按鈕送進來的動作。 */
    static final String ACTION_CANCEL = "com.cubelv.aicompany.CANCEL_DOWNLOAD";

    private static volatile boolean running = false;
    /** start/stop 世代：stop 後才晚到的 onCreate/onStartCommand 不能復活成殭屍通知 */
    private static int generation = 0;
    private static boolean desired = false;
    private static PowerManager.WakeLock wakeLock;

    private static synchronized void acquireWake(Context ctx) {
        try {
            if (wakeLock != null && wakeLock.isHeld()) return;
            PowerManager pm = (PowerManager) ctx.getApplicationContext().getSystemService(Context.POWER_SERVICE);
            if (pm == null) return;
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "aicompany:download");
            wakeLock.setReferenceCounted(false);
            wakeLock.acquire(6 * 60 * 60 * 1000L);
        } catch (Exception ignored) {
        }
    }

    private static synchronized void releaseWake() {
        try {
            if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        } catch (Exception ignored) {
        }
        wakeLock = null;
    }
    private static volatile String title = "正在下載模型";
    private static volatile String text = "";
    private static volatile int percent = -1;

    public static synchronized void start(Context ctx, String name) {
        title = "正在下載 " + name;
        text = "準備中…";
        percent = -1;
        if (running) return;
        desired = true;
        int gen = ++generation;
        acquireWake(ctx);
        try {
            Intent i = new Intent(ctx, DownloadService.class);
            i.putExtra("gen", gen);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                ctx.startForegroundService(i);
            } else {
                ctx.startService(i);
            }
            running = true;
        } catch (Exception ignored) {
            // 起不來就照舊在 App 裡下載；wakelock 留著撐下載，stop() 會放掉
            desired = false;
        }
    }

    public static void update(Context ctx, String message, int pct) {
        text = message == null ? "" : message;
        percent = pct;
        if (!running) return;
        try {
            NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) nm.notify(NOTI_ID, build(ctx));
        } catch (Exception ignored) {
        }
    }

    public static synchronized void stop(Context ctx) {
        // 不看 running：程序被系統收掉後 running 會被重設成 false，
        // 但通知還在，這裡照樣要把它清掉。generation++ 讓晚到的 onCreate 自己收掉。
        generation++;
        desired = false;
        running = false;
        releaseWake();
        try {
            NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) nm.cancel(NOTI_ID);
            ctx.stopService(new Intent(ctx, DownloadService.class));
        } catch (Exception ignored) {
        }
    }

    public static boolean isRunning() {
        return running;
    }

    private static Notification build(Context ctx) {
        Intent open = new Intent(ctx, MainActivity.class);
        open.setData(Uri.parse("aicompany://download/open"));
        open.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) flags |= PendingIntent.FLAG_IMMUTABLE;
        PendingIntent pi = PendingIntent.getActivity(ctx, 0, open, flags);

        NotificationCompat.Builder b = new NotificationCompat.Builder(ctx, CHANNEL)
                .setSmallIcon(android.R.drawable.stat_sys_download)
                .setContentTitle(title)
                .setContentText(text)
                .setOnlyAlertOnce(true)
                .setOngoing(true)
                .setShowWhen(false)
                .setContentIntent(pi)
                .setPriority(NotificationCompat.PRIORITY_LOW);
        // 下載卡住時不必進 App：通知列上直接按「取消下載」。
        Intent cancel = new Intent(ctx, DownloadService.class).setAction(ACTION_CANCEL);
        cancel.setData(Uri.parse("aicompany://download/cancel/" + generation));
        cancel.putExtra("gen", generation);
        PendingIntent cancelPi = PendingIntent.getService(ctx, 1, cancel, flags);
        b.addAction(0, "取消下載", cancelPi);
        if (percent >= 0) b.setProgress(100, Math.min(100, percent), false);
        else b.setProgress(0, 0, true);
        return b.build();
    }

    private void ensureChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return;
        NotificationChannel ch = new NotificationChannel(CHANNEL, "模型下載", NotificationManager.IMPORTANCE_LOW);
        ch.setDescription("下載地端模型時的進度");
        ch.setShowBadge(false);
        nm.createNotificationChannel(ch);
    }

    @Override
    public void onCreate() {
        super.onCreate();
        ensureChannel();
        acquireWake(this);
        Notification n = build(this);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            startForeground(NOTI_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
        } else {
            startForeground(NOTI_ID, n);
        }
        synchronized (DownloadService.class) {
            if (!desired) {
                // 已被 stop 後才建立：滿足 startForeground 義務後立刻收掉，不留殭屍
                running = false;
                releaseWake();
                stopForeground(STOP_FOREGROUND_REMOVE);
                stopSelf();
                return;
            }
            running = true;
        }
    }

    /** Android 15 dataSync 前景服務逾時：停下載並收掉 */
    @Override
    public void onTimeout(int startId, int fgsType) {
        LocalModelPlugin.requestCancelDownload();
        stop(this);
        stopSelf();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        // App 被系統收掉後又被叫回來（intent 是 null）：沒有下載工作在跑，
        // 留著只會變成一條永遠轉圈的通知，直接收掉。
        if (intent == null) {
            stopSelf();
            return START_NOT_STICKY;
        }
        if (ACTION_CANCEL.equals(intent.getAction())) {
            synchronized (DownloadService.class) {
                if (intent.getIntExtra("gen", generation) != generation) return START_NOT_STICKY;
            }
            LocalModelPlugin.requestCancelDownload();
            stop(this);
            stopSelf();
            return START_NOT_STICKY;
        }
        synchronized (DownloadService.class) {
            if (!desired || intent.getIntExtra("gen", generation) != generation) {
                stopSelf();
                return START_NOT_STICKY;
            }
        }
        // 不要 START_STICKY：程序被殺就結束，不要自己復活成假的下載通知。
        return START_NOT_STICKY;
    }

    @Override
    public void onDestroy() {
        running = false;
        releaseWake();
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

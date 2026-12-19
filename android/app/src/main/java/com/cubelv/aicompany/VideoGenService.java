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
 * 地端生影片專用的前景服務：
 * - 通知列顯示目前階段、步數與已花時間（不是下載用的通知）
 * - 通知上的「取消生成」直接取消影片，不會誤關服務
 * - 持有 PARTIAL_WAKE_LOCK，長時間 CPU 降噪不被省電機制中斷
 * 真正的生成在 LocalModelPlugin 的背景執行緒，這支服務只負責前景狀態與通知。
 */
public class VideoGenService extends Service {

    private static final String CHANNEL = "video_gen";
    private static final int NOTI_ID = 4720;
    static final String ACTION_CANCEL = "com.cubelv.aicompany.CANCEL_VIDEO_GEN";

    private static volatile boolean running = false;
    private static int generation = 0;
    private static boolean desired = false;
    private static volatile String title = "正在生影片";
    private static volatile String text = "準備中…";
    private static volatile int percent = -1;
    private static PowerManager.WakeLock wakeLock;

    public static synchronized void start(Context ctx, String t) {
        title = (t == null || t.isEmpty()) ? "正在生影片" : t;
        text = "準備中…";
        percent = -1;
        if (running) return;
        desired = true;
        int gen = ++generation;
        acquireWake(ctx);
        try {
            Intent i = new Intent(ctx, VideoGenService.class);
            i.putExtra("gen", gen);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                ctx.startForegroundService(i);
            } else {
                ctx.startService(i);
            }
            running = true;
        } catch (Exception ignored) {
            // 起不來仍可在同一個程序跑；wakelock 已持有，stop() 放掉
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
        generation++;
        desired = false;
        running = false;
        try {
            NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) nm.cancel(NOTI_ID);
            ctx.stopService(new Intent(ctx, VideoGenService.class));
        } catch (Exception ignored) {
        }
        releaseWake();
    }

    public static boolean isRunning() {
        return running;
    }

    private static synchronized void acquireWake(Context ctx) {
        if (wakeLock != null && wakeLock.isHeld()) return;
        try {
            PowerManager pm = (PowerManager) ctx.getSystemService(Context.POWER_SERVICE);
            if (pm == null) return;
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "aicompany:video_gen");
            wakeLock.setReferenceCounted(false);
            wakeLock.acquire(4 * 60 * 60 * 1000L);
        } catch (Throwable ignored) {
        }
    }

    private static synchronized void releaseWake() {
        try {
            if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        } catch (Throwable ignored) {
        }
        wakeLock = null;
    }

    private static PendingIntent openIntent(Context ctx, int req) {
        Intent open = new Intent(ctx, MainActivity.class);
        open.setData(Uri.parse("aicompany://video/open"));
        open.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) flags |= PendingIntent.FLAG_IMMUTABLE;
        return PendingIntent.getActivity(ctx, req, open, flags);
    }

    private static Notification build(Context ctx) {
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) flags |= PendingIntent.FLAG_IMMUTABLE;
        Intent cancel = new Intent(ctx, VideoGenService.class).setAction(ACTION_CANCEL);
        cancel.setData(Uri.parse("aicompany://video/cancel/" + generation));
        cancel.putExtra("gen", generation);
        PendingIntent cancelPi = PendingIntent.getService(ctx, 1, cancel, flags);
        NotificationCompat.Builder b = new NotificationCompat.Builder(ctx, CHANNEL)
                .setSmallIcon(android.R.drawable.ic_media_play)
                .setContentTitle(title)
                .setContentText(text)
                .setOnlyAlertOnce(true)
                .setOngoing(true)
                .setShowWhen(false)
                .setContentIntent(openIntent(ctx, 0))
                .setPriority(NotificationCompat.PRIORITY_LOW)
                .addAction(0, "取消生成", cancelPi);
        if (percent >= 0) b.setProgress(100, Math.min(100, percent), false);
        else b.setProgress(0, 0, true);
        return b.build();
    }

    private void ensureChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return;
        NotificationChannel ch = new NotificationChannel(CHANNEL, "生影片進度", NotificationManager.IMPORTANCE_LOW);
        ch.setDescription("地端生影片時的進度與取消");
        ch.setShowBadge(false);
        nm.createNotificationChannel(ch);
    }

    @Override
    public void onCreate() {
        super.onCreate();
        ensureChannel();
        acquireWake(this);
        Notification n = build(this);
        int fgType = ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC;
        if (Build.VERSION.SDK_INT >= 35) fgType = ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROCESSING;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            startForeground(NOTI_ID, n, fgType);
        } else {
            startForeground(NOTI_ID, n);
        }
        synchronized (VideoGenService.class) {
            if (!desired) {
                running = false;
                releaseWake();
                stopForeground(STOP_FOREGROUND_REMOVE);
                stopSelf();
                return;
            }
            running = true;
        }
        try {
            SdVideoEngine.logLine("-- service onCreate (fgType=" + fgType + ") --");
        } catch (Throwable ignored) {
        }
    }

    @Override
    @Override
    public void onTimeout(int startId, int fgsType) {
        try {
            SdVideoEngine.cancel();
        } catch (Throwable ignored) {
        }
        stop(this);
        stopSelf();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_CANCEL.equals(intent.getAction())) {
            synchronized (VideoGenService.class) {
                if (intent.getIntExtra("gen", generation) != generation) return START_NOT_STICKY;
            }
            try {
                SdVideoEngine.cancel();
            } catch (Throwable ignored) {
            }
            update(this, "正在取消（等這一步算完）…", percent);
            return START_NOT_STICKY;
        }
        if (intent == null) {
            stopSelf();
            return START_NOT_STICKY;
        }
        synchronized (VideoGenService.class) {
            if (!desired || intent.getIntExtra("gen", generation) != generation) {
                stopSelf();
                return START_NOT_STICKY;
            }
        }
        return START_NOT_STICKY;
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) {
        try {
            SdVideoEngine.logLine("-- service onTaskRemoved (App 從最近使用清單被滑掉) --");
        } catch (Throwable ignored) {
        }
        super.onTaskRemoved(rootIntent);
    }

    @Override
    public void onTrimMemory(int level) {
        super.onTrimMemory(level);
        try {
            SdVideoEngine.logLine("-- service onTrimMemory level=" + level + " --");
        } catch (Throwable ignored) {
        }
    }

    @Override
    public void onDestroy() {
        try {
            SdVideoEngine.logLine("-- service onDestroy --");
        } catch (Throwable ignored) {
        }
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

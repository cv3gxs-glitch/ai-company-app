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
 * 讓會議摘要在背景跑完：切到別的 App、關螢幕、把 App 從最近使用清單滑掉，都照樣跑。
 * 真正的流程在 MeetingSummaryEngine 的背景執行緒，這支服務只負責撐住前景狀態與通知。
 */
public class MeetingSummaryService extends Service {

    private static final String CHANNEL = "meeting_summary";
    private static final String DONE_CHANNEL = "meeting_summary_done";
    private static final int NOTI_ID = 47310;
    private static final int DONE_ID = 47311;

    private static volatile boolean running = false;
    private static int generation = 0;
    private static boolean desired = false;
    private static PowerManager.WakeLock wakeLock;

    private static synchronized void acquireWake(Context ctx) {
        try {
            if (wakeLock != null && wakeLock.isHeld()) return;
            PowerManager pm = (PowerManager) ctx.getApplicationContext().getSystemService(Context.POWER_SERVICE);
            if (pm == null) return;
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "aicompany:meeting");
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
    private static volatile String title = "會議摘要進行中";
    private static volatile String text = "準備中…";
    private static volatile int percent = -1;
    private static volatile String pendingUri = "";
    private static volatile String pendingName = "";
    private static volatile long pendingDuration = 0;
    private static volatile boolean pendingDiarize = true;
    private static volatile int pendingSpeakers = -1;

    public static synchronized void start(Context ctx, String uri, String name, long durationMs) {
        start(ctx, uri, name, durationMs, true, -1);
    }

    public static synchronized void start(Context ctx, String uri, String name, long durationMs,
                                          boolean diarize, int numSpeakers) {
        if (running) return;
        pendingUri = uri == null ? "" : uri;
        pendingName = name == null ? "" : name;
        pendingDuration = Math.max(0, durationMs);
        pendingDiarize = diarize;
        pendingSpeakers = numSpeakers;
        title = "會議摘要：" + (pendingName.isEmpty() ? "音檔" : pendingName);
        if (title.length() > 40) title = title.substring(0, 40) + "…";
        text = "準備中…";
        percent = -1;
        desired = true;
        int gen = ++generation;
        acquireWake(ctx);
        try {
            Intent i = new Intent(ctx, MeetingSummaryService.class);
            i.putExtra("gen", gen);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                ctx.startForegroundService(i);
            } else {
                ctx.startService(i);
            }
            running = true;
        } catch (Exception ignored) {
            // 起不來就直接在行程內跑；wakelock 留著，finish() 放掉
            desired = false;
            running = true;
            MeetingSummaryEngine.get(ctx).start(pendingUri, pendingName, pendingDuration, pendingDiarize, pendingSpeakers);
            pendingUri = "";
        }
    }

    public static void update(Context ctx, String message, int pct) {
        text = message == null ? "" : message;
        percent = pct;
        if (!running) return;
        try {
            NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) nm.notify(NOTI_ID, build(ctx, true));
        } catch (Exception ignored) {
        }
    }

    /** 跑完（成功、失敗或被停止）都叫這支：關掉進行中的通知，再跳一則結果通知。 */
    public static synchronized void finish(Context ctx, String resultTitle, String resultText) {
        generation++;
        desired = false;
        releaseWake();
        ensureChannels(ctx);
        try {
            NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) {
                nm.cancel(NOTI_ID);
                NotificationCompat.Builder b = new NotificationCompat.Builder(ctx, DONE_CHANNEL)
                        .setSmallIcon(android.R.drawable.stat_notify_chat)
                        .setContentTitle(resultTitle == null ? "會議摘要" : resultTitle)
                        .setContentText(resultText == null ? "" : resultText)
                        .setAutoCancel(true)
                        .setContentIntent(openIntent(ctx, ""))
                        .setPriority(NotificationCompat.PRIORITY_DEFAULT);
                nm.notify(DONE_ID, b.build());
            }
        } catch (Exception ignored) {
        }
        running = false;
        try {
            ctx.stopService(new Intent(ctx, MeetingSummaryService.class));
        } catch (Exception ignored) {
        }
    }

    public static boolean isRunning() {
        return running;
    }

    private static PendingIntent openIntent(Context ctx, String recordId) {
        Intent open = new Intent(ctx, MainActivity.class);
        open.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        open.putExtra("records", true);
        open.setData(Uri.parse("aicompany://meeting/open"));
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) flags |= PendingIntent.FLAG_IMMUTABLE;
        return PendingIntent.getActivity(ctx, 0, open, flags);
    }

    private static Notification build(Context ctx, boolean ongoing) {
        NotificationCompat.Builder b = new NotificationCompat.Builder(ctx, CHANNEL)
                .setSmallIcon(android.R.drawable.stat_notify_chat)
                .setContentTitle(title)
                .setContentText(text)
                .setOnlyAlertOnce(true)
                .setOngoing(ongoing)
                .setShowWhen(false)
                .setContentIntent(openIntent(ctx, ""))
                .setPriority(NotificationCompat.PRIORITY_LOW);
        if (percent >= 0) b.setProgress(100, Math.min(100, percent), false);
        else b.setProgress(0, 0, true);
        return b.build();
    }

    private void ensureChannel() {
        ensureChannels(this);
    }

    private static void ensureChannels(Context ctx) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return;
        NotificationChannel ch = new NotificationChannel(CHANNEL, "會議摘要進行中", NotificationManager.IMPORTANCE_LOW);
        ch.setDescription("音檔轉文字與摘要的進度");
        ch.setShowBadge(false);
        nm.createNotificationChannel(ch);
        NotificationChannel done = new NotificationChannel(DONE_CHANNEL, "會議摘要結果", NotificationManager.IMPORTANCE_DEFAULT);
        done.setDescription("會議摘要完成或失敗的通知");
        nm.createNotificationChannel(done);
    }

    @Override
    public void onCreate() {
        super.onCreate();
        ensureChannel();
        Notification n = build(this, true);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            startForeground(NOTI_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
        } else {
            startForeground(NOTI_ID, n);
        }
        acquireWake(this);
        synchronized (MeetingSummaryService.class) {
            if (!desired) {
                running = false;
                releaseWake();
                stopForeground(STOP_FOREGROUND_REMOVE);
                stopSelf();
                return;
            }
            running = true;
        }
    }

    @Override
    public void onTimeout(int startId, int fgsType) {
        finish(this, "會議摘要背景逾時", "前景服務已達系統上限，這次摘要已中斷。");
        stopSelf();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        synchronized (MeetingSummaryService.class) {
            if (!desired || (intent != null && intent.getIntExtra("gen", generation) != generation)) {
                stopSelf();
                return START_NOT_STICKY;
            }
        }
        String uri = pendingUri;
        String name = pendingName;
        long dur = pendingDuration;
        pendingUri = "";
        if (uri != null && !uri.isEmpty()) {
            try {
                MeetingSummaryEngine.get(this).start(uri, name, dur, pendingDiarize, pendingSpeakers);
            } catch (Throwable t) {
                finish(this, "會議摘要失敗", t.getMessage() == null ? "無法開始處理" : t.getMessage());
            }
        }
        return START_NOT_STICKY;
    }

    @Override
    public void onDestroy() {
        running = false;
        releaseWake();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}

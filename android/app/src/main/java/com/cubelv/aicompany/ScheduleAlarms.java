package com.cubelv.aicompany;

import android.app.AlarmManager;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Build;

import androidx.core.app.NotificationCompat;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.Calendar;

/**
 * 排程鬧鐘核心（v0.50.52）：AlarmManager 精確鬧鐘＋通知＋開機重註冊。
 * JS 層（scheduleStore）是資料真相；這裡在 SharedPreferences 存一份副本，
 * 讓 App 關著／手機重開時原生端也能自己推進每日／每週的下一次並發通知。
 * 精確鬧鐘權限：manifest 宣告 USE_EXACT_ALARM（Android 13+ 自動授予，
 * 側載 App 不受 Play 政策限制）與 SCHEDULE_EXACT_ALARM（Android 12 使用者授予）；
 * 拿不到精確權限時退回 setAndAllowWhileIdle，提醒可能延遲幾分鐘但不會消失。
 */
public final class ScheduleAlarms {

    static final String PREFS = "ai_company_schedules";
    static final String KEY_ITEMS = "items";
    static final String KEY_PENDING = "pending_fires";
    static final String CHANNEL = "reminders";
    static final String EXTRA_ID = "schedule_id";
    static final String EXTRA_KIND = "schedule_kind";
    static final String EXTRA_TITLE = "schedule_title";
    static final String EXTRA_TEXT = "schedule_text";
    static final String EXTRA_TRIGGER = "schedule_trigger";

    /** 所有 prefs 讀寫與鬧鐘同步共用同一把鎖，避免觸發／同步／ack 互相覆寫 */
    static final Object LOCK = new Object();

    private ScheduleAlarms() {
    }

    static SharedPreferences prefs(Context ctx) {
        return ctx.getApplicationContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    static JSONArray loadItems(Context ctx) {
        try {
            String raw = prefs(ctx).getString(KEY_ITEMS, "[]");
            return new JSONArray(raw == null ? "[]" : raw);
        } catch (Exception e) {
            return new JSONArray();
        }
    }

    static void saveItems(Context ctx, JSONArray items) {
        try {
            // commit：程序被殺前也要落地，開機重註冊才不會復活已取消的排程
            prefs(ctx).edit().putString(KEY_ITEMS, items.toString()).commit();
        } catch (Exception ignored) {
        }
    }

    static int requestCode(String id) {
        return 0x5C00 + (Math.abs(id.hashCode()) % 0x3F00);
    }

    static boolean canExact(Context ctx) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return true;
        try {
            AlarmManager am = (AlarmManager) ctx.getSystemService(Context.ALARM_SERVICE);
            return am != null && am.canScheduleExactAlarms();
        } catch (Exception e) {
            return false;
        }
    }

    private static PendingIntent alarmIntent(Context ctx, JSONObject item) {
        Intent i = new Intent(ctx, ScheduleReceiver.class);
        i.setAction("com.cubelv.aicompany.SCHEDULE_FIRE");
        // data URI 納入 PendingIntent identity：不同排程 id 即使 requestCode
        // hash 碰撞也不會互相覆蓋／取消到別人的鬧鐘
        i.setData(Uri.parse("aicompany://schedule/" + Uri.encode(item.optString("id"))));
        i.putExtra(EXTRA_ID, item.optString("id"));
        i.putExtra(EXTRA_KIND, item.optString("kind", "reminder"));
        i.putExtra(EXTRA_TITLE, item.optString("title"));
        i.putExtra(EXTRA_TEXT, item.optString("text"));
        i.putExtra(EXTRA_TRIGGER, item.optLong("triggerAt"));
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) flags |= PendingIntent.FLAG_IMMUTABLE;
        return PendingIntent.getBroadcast(ctx, requestCode(item.optString("id")), i, flags);
    }

    /** 設定單一鬧鐘；回傳是否用了精確模式 */
    static boolean arm(Context ctx, JSONObject item) {
        long triggerAt = item.optLong("triggerAt");
        if (triggerAt <= System.currentTimeMillis()) return canExact(ctx);
        try {
            AlarmManager am = (AlarmManager) ctx.getSystemService(Context.ALARM_SERVICE);
            if (am == null) return false;
            PendingIntent pi = alarmIntent(ctx, item);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                if (canExact(ctx)) {
                    am.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAt, pi);
                    return true;
                }
                am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAt, pi);
                return false;
            }
            am.setExact(AlarmManager.RTC_WAKEUP, triggerAt, pi);
            return true;
        } catch (SecurityException e) {
            // 精確權限被收回的競態：退回非精確，至少會響
            try {
                AlarmManager am = (AlarmManager) ctx.getSystemService(Context.ALARM_SERVICE);
                if (am != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                    am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAt, alarmIntent(ctx, item));
                }
            } catch (Exception ignored) {
            }
            return false;
        } catch (Exception e) {
            return false;
        }
    }

    static void disarm(Context ctx, String id) {
        try {
            AlarmManager am = (AlarmManager) ctx.getSystemService(Context.ALARM_SERVICE);
            if (am == null) return;
            JSONObject probe = new JSONObject();
            probe.put("id", id);
            am.cancel(alarmIntent(ctx, probe));
        } catch (Exception ignored) {
        }
    }

    /**
     * 整批同步（JS 呼叫）：以傳入清單為準，取消不在清單內的舊鬧鐘，
     * 逐筆設定新鬧鐘並存檔供開機重註冊。回傳是否全部精確。
     */
    static boolean syncAll(Context ctx, JSONArray items) {
        synchronized (LOCK) {
            return syncAllLocked(ctx, items);
        }
    }

    private static boolean syncAllLocked(Context ctx, JSONArray items) {
        JSONArray old = loadItems(ctx);
        java.util.HashSet<String> keep = new java.util.HashSet<>();
        for (int i = 0; i < items.length(); i++) {
            JSONObject it = items.optJSONObject(i);
            if (it != null) keep.add(it.optString("id"));
        }
        for (int i = 0; i < old.length(); i++) {
            JSONObject it = old.optJSONObject(i);
            if (it != null && !keep.contains(it.optString("id"))) {
                disarm(ctx, it.optString("id"));
            }
        }
        boolean exact = true;
        for (int i = 0; i < items.length(); i++) {
            JSONObject it = items.optJSONObject(i);
            if (it != null && !arm(ctx, it)) exact = false;
        }
        saveItems(ctx, items);
        return exact;
    }

    /** 每日／每週的下一次（本地時間）；once 回 -1。與 JS computeNextFire 同語意 */
    static long nextRecurrence(JSONObject item, long afterMs) {
        String type = item.optString("recurrenceType", "once");
        int hour = item.optInt("hour", -1);
        int minute = item.optInt("minute", -1);
        if (hour < 0 || minute < 0) return -1;
        if ("daily".equals(type)) {
            Calendar c = Calendar.getInstance();
            c.setTimeInMillis(afterMs);
            c.set(Calendar.HOUR_OF_DAY, hour);
            c.set(Calendar.MINUTE, minute);
            c.set(Calendar.SECOND, 0);
            c.set(Calendar.MILLISECOND, 0);
            if (c.getTimeInMillis() <= afterMs) c.add(Calendar.DAY_OF_YEAR, 1);
            return c.getTimeInMillis();
        }
        if ("weekly".equals(type)) {
            int weekday = item.optInt("weekday", -1); // 0=週日，與 JS getDay 相同
            if (weekday < 0 || weekday > 6) return -1;
            for (int add = 0; add <= 7; add++) {
                Calendar c = Calendar.getInstance();
                c.setTimeInMillis(afterMs);
                c.add(Calendar.DAY_OF_YEAR, add);
                c.set(Calendar.HOUR_OF_DAY, hour);
                c.set(Calendar.MINUTE, minute);
                c.set(Calendar.SECOND, 0);
                c.set(Calendar.MILLISECOND, 0);
                // Calendar.DAY_OF_WEEK: 1=週日 … 7=週六
                if (c.get(Calendar.DAY_OF_WEEK) - 1 == weekday && c.getTimeInMillis() > afterMs) {
                    return c.getTimeInMillis();
                }
            }
        }
        return -1;
    }

    /** 觸發後推進：更新存檔裡該筆的 triggerAt 並重設鬧鐘；once 則移除 */
    static void advanceAfterFire(Context ctx, String id, long firedAt) {
        synchronized (LOCK) {
            advanceAfterFireLocked(ctx, id, firedAt);
        }
    }

    private static void advanceAfterFireLocked(Context ctx, String id, long firedAt) {
        JSONArray items = loadItems(ctx);
        JSONArray next = new JSONArray();
        for (int i = 0; i < items.length(); i++) {
            JSONObject it = items.optJSONObject(i);
            if (it == null) continue;
            if (!id.equals(it.optString("id"))) {
                next.put(it);
                continue;
            }
            long nxt = nextRecurrence(it, Math.max(firedAt, System.currentTimeMillis()));
            if (nxt > 0) {
                try {
                    it.put("triggerAt", nxt);
                } catch (Exception ignored) {
                }
                next.put(it);
                arm(ctx, it);
            }
        }
        saveItems(ctx, next);
    }

    static void rearmAll(Context ctx) {
        rearmAll(ctx, false);
    }

    /**
     * 開機／更新／時區或系統時間變更後重註冊：未來的照設；已過去的週期型推進並記
     * 一筆 missed，once 記 missed 後移除。recomputeRecurring（時區／時間變更）時
     * 週期型的 triggerAt 以新本地時間重算（牆上時鐘語意不變）。
     */
    static void rearmAll(Context ctx, boolean recomputeRecurring) {
        synchronized (LOCK) {
            rearmAllLocked(ctx, recomputeRecurring);
        }
    }

    private static void rearmAllLocked(Context ctx, boolean recomputeRecurring) {
        JSONArray items = loadItems(ctx);
        JSONArray next = new JSONArray();
        long now = System.currentTimeMillis();
        for (int i = 0; i < items.length(); i++) {
            JSONObject it = items.optJSONObject(i);
            if (it == null) continue;
            long triggerAt = it.optLong("triggerAt");
            if (triggerAt > now) {
                if (recomputeRecurring) {
                    long nxt = nextRecurrence(it, now);
                    if (nxt > 0) {
                        try {
                            it.put("triggerAt", nxt);
                        } catch (Exception ignored) {
                        }
                    }
                }
                arm(ctx, it);
                next.put(it);
                continue;
            }
            // 錯過了：記 pending（JS 開啟時浮現），週期型推進下一次
            appendPending(ctx, it.optString("id"), it.optString("kind", "reminder"),
                    it.optString("title"), it.optString("text"), triggerAt, true);
            long nxt = nextRecurrence(it, now);
            if (nxt > 0) {
                try {
                    it.put("triggerAt", nxt);
                } catch (Exception ignored) {
                }
                arm(ctx, it);
                next.put(it);
            }
        }
        saveItems(ctx, next);
    }

    static void appendPending(Context ctx, String id, String kind, String title, String text,
                              long firedAt, boolean missed) {
        synchronized (LOCK) {
            appendPendingLocked(ctx, id, kind, title, text, firedAt, missed);
        }
    }

    private static void appendPendingLocked(Context ctx, String id, String kind, String title,
                                            String text, long firedAt, boolean missed) {
        try {
            JSONArray pending = new JSONArray(prefs(ctx).getString(KEY_PENDING, "[]"));
            JSONObject fire = new JSONObject();
            fire.put("id", id);
            fire.put("kind", kind);
            fire.put("title", title);
            fire.put("text", text);
            fire.put("firedAt", firedAt);
            fire.put("missed", missed);
            pending.put(fire);
            // 只留最近 50 筆
            JSONArray trimmed = new JSONArray();
            for (int i = Math.max(0, pending.length() - 50); i < pending.length(); i++) {
                trimmed.put(pending.optJSONObject(i));
            }
            prefs(ctx).edit().putString(KEY_PENDING, trimmed.toString()).commit();
        } catch (Exception ignored) {
        }
    }

    /** JS 處理完 pending fires 後 ack：只移除已確認的，未 ack 的保留重送 */
    static void ackPending(Context ctx, java.util.Set<String> keys) {
        synchronized (LOCK) {
            try {
                JSONArray pending = new JSONArray(prefs(ctx).getString(KEY_PENDING, "[]"));
                JSONArray next = new JSONArray();
                for (int i = 0; i < pending.length(); i++) {
                    JSONObject fire = pending.optJSONObject(i);
                    if (fire == null) continue;
                    String key = fire.optString("id") + "@" + fire.optLong("firedAt");
                    if (!keys.contains(key)) next.put(fire);
                }
                prefs(ctx).edit().putString(KEY_PENDING, next.toString()).commit();
            } catch (Exception ignored) {
            }
        }
    }

    /** 取消單筆：disarm＋移除存檔副本（原子，避免開機重註冊復活） */
    static void cancelAndRemove(Context ctx, String id) {
        synchronized (LOCK) {
            disarm(ctx, id);
            JSONArray items = loadItems(ctx);
            JSONArray next = new JSONArray();
            for (int i = 0; i < items.length(); i++) {
                JSONObject it = items.optJSONObject(i);
                if (it != null && !id.equals(it.optString("id"))) next.put(it);
            }
            saveItems(ctx, next);
        }
    }

    static void ensureChannel(Context ctx) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        try {
            NotificationManager nm =
                    (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm == null) return;
            NotificationChannel ch = new NotificationChannel(
                    CHANNEL, "提醒與排程", NotificationManager.IMPORTANCE_HIGH);
            ch.setDescription("提醒與排程任務到時間的通知");
            nm.createNotificationChannel(ch);
        } catch (Exception ignored) {
        }
    }

    /** 跳通知；點通知開啟 App 並帶 schedule id（MainActivity 轉交 JS） */
    static void notifyFire(Context ctx, String id, String kind, String title, String text) {
        try {
            ensureChannel(ctx);
            Intent open = new Intent(ctx, MainActivity.class);
            open.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            open.setData(Uri.parse("aicompany://schedule-open/" + Uri.encode(id)));
            open.putExtra(EXTRA_ID, id);
            int flags = PendingIntent.FLAG_UPDATE_CURRENT;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) flags |= PendingIntent.FLAG_IMMUTABLE;
            PendingIntent pi = PendingIntent.getActivity(ctx, requestCode(id) + 1, open, flags);
            boolean isTask = "task".equals(kind);
            android.app.Notification n = new NotificationCompat.Builder(ctx, CHANNEL)
                    .setSmallIcon(android.R.drawable.ic_lock_idle_alarm)
                    .setContentTitle(isTask ? "排程任務時間到" : "提醒")
                    .setContentText(title)
                    .setStyle(new NotificationCompat.BigTextStyle().bigText(
                            isTask ? title + "\n開啟 App 後會排進 CEO 佇列執行" : text))
                    .setAutoCancel(true)
                    .setContentIntent(pi)
                    .setPriority(NotificationCompat.PRIORITY_HIGH)
                    .setCategory(NotificationCompat.CATEGORY_REMINDER)
                    .build();
            NotificationManager nm =
                    (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) nm.notify(id.hashCode(), n);
        } catch (Exception ignored) {
        }
    }
}

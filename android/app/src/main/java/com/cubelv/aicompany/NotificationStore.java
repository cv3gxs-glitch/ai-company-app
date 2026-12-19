package com.cubelv.aicompany;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Build;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.regex.Pattern;

/**
 * 通知紀錄本機儲存（v0.50.55）：NotificationListenerService 在 App 關著時也能收到通知，
 * 所以紀錄、重要通知規則、去重／節流狀態都存在原生 SharedPreferences，只存手機本機、不上傳。
 * JS 端（src/lib/notifications.ts）有同一套遮蔽／比對／節流純函式鏡像，改規則兩邊一起改。
 * 驗證碼類數字在存入前就遮蔽，原始內容不落地。
 */
public final class NotificationStore {

    private static final String PREFS = "ai_company_notifications";
    private static final String KEY_ITEMS = "items_json";
    private static final String KEY_ENABLED = "enabled";
    private static final String KEY_KEYWORDS = "rule_keywords_json";
    private static final String KEY_APPS = "rule_apps_json";
    private static final String KEY_ALERT_STATE = "alert_state_json";
    static final int MAX_ITEMS = 200;
    private static final String CHANNEL_ID = "important-notifications";
    /** 同一則重要通知 30 分鐘內不重複提醒 */
    private static final long DEDUPE_WINDOW_MS = 30L * 60 * 1000;
    /** 重要通知提醒最短間隔 60 秒、每小時最多 6 則，避免洗版 */
    private static final long ALERT_MIN_INTERVAL_MS = 60L * 1000;
    private static final int ALERT_MAX_PER_HOUR = 6;

    private NotificationStore() {
    }

    private static SharedPreferences prefs(Context ctx) {
        return ctx.getApplicationContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    public static boolean isEnabled(Context ctx) {
        return prefs(ctx).getBoolean(KEY_ENABLED, true);
    }

    public static void setConfig(Context ctx, boolean enabled, List<String> keywords, List<String> apps) {
        try {
            prefs(ctx).edit()
                    .putBoolean(KEY_ENABLED, enabled)
                    .putString(KEY_KEYWORDS, new JSONArray(keywords).toString())
                    .putString(KEY_APPS, new JSONArray(apps).toString())
                    .commit();
        } catch (Exception ignored) {
        }
    }

    public static List<String> ruleKeywords(Context ctx) {
        return readStringList(prefs(ctx).getString(KEY_KEYWORDS, "[]"));
    }

    public static List<String> ruleApps(Context ctx) {
        return readStringList(prefs(ctx).getString(KEY_APPS, "[]"));
    }

    private static List<String> readStringList(String json) {
        List<String> out = new ArrayList<>();
        try {
            JSONArray arr = new JSONArray(json == null ? "[]" : json);
            for (int i = 0; i < arr.length(); i++) {
                String s = arr.optString(i, "").trim();
                if (!s.isEmpty()) out.add(s);
            }
        } catch (Exception ignored) {
        }
        return out;
    }

    public static synchronized JSONArray listItems(Context ctx) {
        try {
            return new JSONArray(prefs(ctx).getString(KEY_ITEMS, "[]"));
        } catch (Exception e) {
            return new JSONArray();
        }
    }

    public static synchronized void clearItems(Context ctx) {
        prefs(ctx).edit().remove(KEY_ITEMS).remove(KEY_ALERT_STATE).commit();
    }

    /**
     * 存一則通知（已遮蔽）。回傳是否命中重要規則且通過去重／節流（呼叫端據此跳摘要通知）。
     * 同 package+title+text 在 2 分鐘內重複推送只存一則（很多 App 會更新同一則通知）。
     */
    public static synchronized boolean addItem(Context ctx, String pkg, String appName,
                                               String title, String text, long postedAt) {
        return addItem(ctx, pkg, appName, title, text, postedAt, null);
    }

    public static synchronized boolean addItem(Context ctx, String pkg, String appName,
                                               String title, String text, long postedAt,
                                               String sbnKey) {
        try {
            long nowMs = System.currentTimeMillis();
            if (postedAt > nowMs + 5L * 60 * 1000) postedAt = nowMs; // 未來時間夾回現在
            String maskedTitle = truncate(maskSensitive(title == null ? "" : title.trim()), 120);
            String maskedText = truncate(maskSensitive(text == null ? "" : text.trim()), 500);
            if (maskedTitle.isEmpty() && maskedText.isEmpty()) return false;
            JSONArray items = listItems(ctx);
            // sbn key 去重：同一則通知更新（key 相同）就取代舊的，不重複存、不重複提醒
            JSONArray kept = new JSONArray();
            for (int i = 0; i < items.length(); i++) {
                JSONObject it = items.optJSONObject(i);
                if (it == null) continue;
                if (sbnKey != null && !sbnKey.isEmpty() && sbnKey.equals(it.optString("key"))) {
                    if (pkg.equals(it.optString("package"))
                            && maskedTitle.equals(it.optString("title"))
                            && maskedText.equals(it.optString("text"))) {
                        return false; // 內容沒變的更新，完全跳過
                    }
                    continue; // 內容變了：舊的移除，下面存新的
                }
                if (pkg.equals(it.optString("package"))
                        && maskedTitle.equals(it.optString("title"))
                        && maskedText.equals(it.optString("text"))
                        && Math.abs(postedAt - it.optLong("postedAt")) < 2L * 60 * 1000) {
                    return false;
                }
                kept.put(it);
            }
            items = kept;
            JSONObject item = new JSONObject();
            if (sbnKey != null && !sbnKey.isEmpty()) item.put("key", sbnKey);
            item.put("package", pkg);
            item.put("appName", appName == null || appName.isEmpty() ? pkg : appName);
            item.put("title", maskedTitle);
            item.put("text", maskedText);
            item.put("postedAt", postedAt);
            JSONArray next = new JSONArray();
            next.put(item);
            for (int i = 0; i < items.length() && next.length() < MAX_ITEMS; i++) {
                next.put(items.get(i));
            }
            prefs(ctx).edit().putString(KEY_ITEMS, next.toString()).commit();
            if (!matchesImportantRule(ctx, pkg, appName, maskedTitle, maskedText)) return false;
            // 節流用「現在」不是通知的 postTime：舊通知重播/時鐘偏移不能繞過或卡死節流
            return claimAlert(ctx, pkg, maskedTitle, maskedText, System.currentTimeMillis());
        } catch (Exception e) {
            return false;
        }
    }

    /** 重要規則：關鍵字命中標題／內容，或 App 名稱／package 命中清單（不分大小寫、子字串） */
    public static boolean matchesImportantRule(Context ctx, String pkg, String appName,
                                               String title, String text) {
        String hay = ((title == null ? "" : title) + "\n" + (text == null ? "" : text))
                .toLowerCase(Locale.ROOT);
        for (String kw : ruleKeywords(ctx)) {
            if (hay.contains(kw.toLowerCase(Locale.ROOT))) return true;
        }
        String pkgLower = (pkg == null ? "" : pkg).toLowerCase(Locale.ROOT);
        String appLower = (appName == null ? "" : appName).toLowerCase(Locale.ROOT);
        for (String app : ruleApps(ctx)) {
            String a = app.toLowerCase(Locale.ROOT);
            if (pkgLower.contains(a) || appLower.contains(a)) return true;
        }
        return false;
    }

    /** 去重＋節流：通過才回 true 並記錄這次提醒時間 */
    private static boolean claimAlert(Context ctx, String pkg, String title, String text, long now) {
        try {
            JSONObject state = new JSONObject(prefs(ctx).getString(KEY_ALERT_STATE, "{}"));
            String hash = String.valueOf((pkg + "|" + title + "|" + text).hashCode());
            long lastSame = state.optLong("h_" + hash, 0);
            if (now - lastSame < DEDUPE_WINDOW_MS) return false;
            JSONArray times = state.optJSONArray("times");
            if (times == null) times = new JSONArray();
            JSONArray kept = new JSONArray();
            long lastAny = 0;
            for (int i = 0; i < times.length(); i++) {
                long t = times.optLong(i, 0);
                if (now - t < 60L * 60 * 1000) {
                    kept.put(t);
                    if (t > lastAny) lastAny = t;
                }
            }
            if (kept.length() >= ALERT_MAX_PER_HOUR) return false;
            if (lastAny > 0 && now - lastAny < ALERT_MIN_INTERVAL_MS) return false;
            kept.put(now);
            state.put("times", kept);
            state.put("h_" + hash, now);
            // 清掉過期的去重紀錄，避免 state 無限長大
            List<String> stale = new ArrayList<>();
            java.util.Iterator<String> keys = state.keys();
            while (keys.hasNext()) {
                String k = keys.next();
                if (k.startsWith("h_") && now - state.optLong(k, 0) >= DEDUPE_WINDOW_MS) stale.add(k);
            }
            for (String k : stale) state.remove(k);
            prefs(ctx).edit().putString(KEY_ALERT_STATE, state.toString()).commit();
            return true;
        } catch (Exception e) {
            return false;
        }
    }

    /** 跳一則「重要通知」摘要（點開回 App；本 App 自己的通知會被 listener 排除，不會迴圈） */
    public static void postImportantAlert(Context ctx, String appName, String title, String text) {
        try {
            NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm == null) return;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                NotificationChannel ch = new NotificationChannel(
                        CHANNEL_ID, "重要通知", NotificationManager.IMPORTANCE_HIGH);
                ch.setDescription("命中重要通知規則（關鍵字／App）時提醒");
                nm.createNotificationChannel(ch);
            }
            Intent open = new Intent(ctx, MainActivity.class);
            open.setData(android.net.Uri.parse("aicompany://important/open"));
            open.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
            int flags = PendingIntent.FLAG_UPDATE_CURRENT
                    | (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M ? PendingIntent.FLAG_IMMUTABLE : 0);
            PendingIntent pi = PendingIntent.getActivity(ctx, 9055, open, flags);
            String body = truncate((title == null ? "" : title)
                    + (text == null || text.isEmpty() ? "" : "：" + text), 240);
            Notification.Builder b = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                    ? new Notification.Builder(ctx, CHANNEL_ID)
                    : new Notification.Builder(ctx);
            b.setSmallIcon(android.R.drawable.ic_dialog_info)
                    .setContentTitle("重要通知 · " + (appName == null ? "" : appName))
                    .setContentText(body)
                    .setStyle(new Notification.BigTextStyle().bigText(body))
                    .setAutoCancel(true)
                    .setContentIntent(pi);
            nm.notify(9055, b.build());
        } catch (Exception ignored) {
        }
    }

    private static final Pattern CODE_NEAR_KEYWORD = Pattern.compile(
            "(?i)(驗證碼|验证码|認證碼|认证码|動態密碼|一次性密碼|otp|one[- ]?time (?:code|password)|verification code|security code|passcode|pin\\s*碼)([^0-9A-Za-z]{0,12})([0-9A-Za-z]{4,8})");
    private static final Pattern PASSWORD_VALUE = Pattern.compile(
            "(?i)(密碼|password|passwd)\\s*(?:是|為|:|：|=)\\s*\\S+");
    private static final Pattern SECRET_JSON = Pattern.compile(
            "(?i)(\"(?:api[_-]?key|access[_-]?token|token|password|secret)\"\\s*:\\s*)\"[^\"]*\"");
    private static final Pattern SECRET_QUERY = Pattern.compile(
            "(?i)([?&](?:key|api[_-]?key|access[_-]?token|token|password|secret|signature|sig)=)[^&#\\s\"']+");
    private static final Pattern APP_PASSWORD = Pattern.compile("\\b[a-z]{4}(?: [a-z]{4}){3}\\b");
    private static final Pattern LONG_DIGITS = Pattern.compile("[0-9][0-9 \\-]{11,}[0-9]");
    private static final Pattern SIX_DIGITS = Pattern.compile("\\b[0-9]{6}\\b");

    /** 遮蔽驗證碼與長數字串（卡號／帳號類）；一般金額、時間盡量保留 */
    public static String maskSensitive(String s) {
        if (s == null || s.isEmpty()) return "";
        String out = CODE_NEAR_KEYWORD.matcher(s).replaceAll("$1$2******");
        out = PASSWORD_VALUE.matcher(out).replaceAll("$1 [已遮蔽]");
        out = SECRET_JSON.matcher(out).replaceAll("$1\"[已遮蔽]\"");
        out = SECRET_QUERY.matcher(out).replaceAll("$1[已遮蔽]");
        out = APP_PASSWORD.matcher(out).replaceAll("[已遮蔽]");
        out = LONG_DIGITS.matcher(out).replaceAll("************");
        out = SIX_DIGITS.matcher(out).replaceAll("******");
        return out;
    }

    static String truncate(String s, int max) {
        if (s == null) return "";
        return s.length() <= max ? s : s.substring(0, max) + "…";
    }
}

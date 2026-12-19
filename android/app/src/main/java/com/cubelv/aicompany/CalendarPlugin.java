package com.cubelv.aicompany;

import android.Manifest;
import android.content.ContentUris;
import android.content.ContentValues;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.net.Uri;
import android.provider.CalendarContract;
import android.provider.Settings;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

/**
 * 手機行事曆外掛（v0.50.53）：直接讀寫 Android Calendar Provider。
 * Google 帳號同步進手機的行事曆也在內，不需要 OAuth。
 * 讀取走 Instances（重複事件自動展開成區間內的每一場）；
 * 建立時挑可寫入的行事曆（優先主要行事曆），全天事件以 UTC 午夜儲存（JS 端已換算）。
 * 所有失敗都以 ok=false + error 回 JS，不讓 App 崩潰。
 */
@CapacitorPlugin(
        name = "Calendar",
        permissions = {
                @Permission(
                        alias = "calendar",
                        strings = {Manifest.permission.READ_CALENDAR, Manifest.permission.WRITE_CALENDAR})
        })
public class CalendarPlugin extends Plugin {

    private boolean hasCalendarPermission(String permission) {
        try {
            return getContext().checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED;
        } catch (Exception e) {
            return false;
        }
    }

    private JSObject permissionStatus() {
        JSObject ret = new JSObject();
        ret.put("read", hasCalendarPermission(Manifest.permission.READ_CALENDAR));
        ret.put("write", hasCalendarPermission(Manifest.permission.WRITE_CALENDAR));
        ret.put("sdk", android.os.Build.VERSION.SDK_INT);
        return ret;
    }

    @PluginMethod
    public void getPermissionStatus(PluginCall call) {
        call.resolve(permissionStatus());
    }

    /** 跳系統權限對話框（READ+WRITE 一起要），使用者選完才 resolve */
    @PluginMethod
    public void requestCalendarPermission(PluginCall call) {
        if (hasCalendarPermission(Manifest.permission.READ_CALENDAR)
                && hasCalendarPermission(Manifest.permission.WRITE_CALENDAR)) {
            call.resolve(permissionStatus());
            return;
        }
        try {
            requestPermissionForAlias("calendar", call, "calendarPermsCallback");
        } catch (Exception e) {
            call.resolve(permissionStatus());
        }
    }

    @PermissionCallback
    private void calendarPermsCallback(PluginCall call) {
        call.resolve(permissionStatus());
    }

    /** 權限被拒且不再跳對話框時，帶去 App 系統設定頁手動開啟 */
    @PluginMethod
    public void openAppSettings(PluginCall call) {
        JSObject ret = new JSObject();
        try {
            Intent i = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                    Uri.parse("package:" + getContext().getPackageName()));
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(i);
            ret.put("ok", true);
        } catch (Exception e) {
            ret.put("ok", false);
        }
        call.resolve(ret);
    }

    @PluginMethod
    public void listEvents(PluginCall call) {
        JSObject ret = new JSObject();
        if (!hasCalendarPermission(Manifest.permission.READ_CALENDAR)) {
            ret.put("ok", false);
            ret.put("error", "permission");
            ret.put("events", new JSArray());
            call.resolve(ret);
            return;
        }
        long fromMs = call.getLong("fromMs", 0L);
        long toMs = call.getLong("toMs", 0L);
        if (fromMs <= 0 || toMs <= fromMs || toMs - fromMs > 366L * 86400000L) {
            ret.put("ok", false);
            ret.put("error", "invalid_range");
            ret.put("events", new JSArray());
            call.resolve(ret);
            return;
        }
        int limit = call.getInt("limit", 100);
        if (limit <= 0) limit = 100;
        if (limit > 500) limit = 500;
        JSArray events = new JSArray();
        Cursor cursor = null;
        try {
            Uri.Builder builder = CalendarContract.Instances.CONTENT_URI.buildUpon();
            ContentUris.appendId(builder, fromMs);
            ContentUris.appendId(builder, toMs);
            String[] projection = new String[]{
                    "event_id", "title", "begin", "end", "allDay",
                    "eventLocation", "description", "calendar_displayName", "rrule",
                    "eventStatus", "visible"
            };
            try {
                cursor = getContext().getContentResolver().query(
                        builder.build(), projection, null, null, "begin ASC");
            } catch (Exception e) {
                // 部分裝置 Instances 不支援 rrule 欄位：退回不帶 rrule 的查詢
                String[] fallback = new String[]{
                        "event_id", "title", "begin", "end", "allDay",
                        "eventLocation", "description", "calendar_displayName"
                };
                cursor = getContext().getContentResolver().query(
                        builder.build(), fallback, null, null, "begin ASC");
            }
            if (cursor != null) {
                int iId = cursor.getColumnIndex("event_id");
                int iTitle = cursor.getColumnIndex("title");
                int iBegin = cursor.getColumnIndex("begin");
                int iEnd = cursor.getColumnIndex("end");
                int iAllDay = cursor.getColumnIndex("allDay");
                int iLoc = cursor.getColumnIndex("eventLocation");
                int iDesc = cursor.getColumnIndex("description");
                int iCal = cursor.getColumnIndex("calendar_displayName");
                int iRrule = cursor.getColumnIndex("rrule");
                int iStatus = cursor.getColumnIndex("eventStatus");
                int iVisible = cursor.getColumnIndex("visible");
                while (cursor.moveToNext() && events.length() < limit) {
                    // 已取消（STATUS_CANCELED=2）與隱藏行事曆的事件不要回給 CEO
                    if (iStatus >= 0 && !cursor.isNull(iStatus) && cursor.getInt(iStatus) == 2) continue;
                    if (iVisible >= 0 && !cursor.isNull(iVisible) && cursor.getInt(iVisible) == 0) continue;
                    JSObject ev = new JSObject();
                    ev.put("id", iId >= 0 ? String.valueOf(cursor.getLong(iId)) : "");
                    if (iId >= 0) ev.put("eventId", String.valueOf(cursor.getLong(iId)));
                    if (iRrule >= 0 && !cursor.isNull(iRrule)) {
                        String rrule = cursor.getString(iRrule);
                        if (rrule != null && !rrule.isEmpty()) ev.put("rrule", rrule);
                    }
                    ev.put("title", iTitle >= 0 && !cursor.isNull(iTitle) ? cursor.getString(iTitle) : "");
                    ev.put("begin", iBegin >= 0 ? cursor.getLong(iBegin) : 0L);
                    ev.put("end", iEnd >= 0 ? cursor.getLong(iEnd) : 0L);
                    ev.put("allDay", iAllDay >= 0 && cursor.getInt(iAllDay) != 0);
                    String loc = iLoc >= 0 && !cursor.isNull(iLoc) ? cursor.getString(iLoc) : "";
                    if (loc != null && !loc.isEmpty()) ev.put("location", loc);
                    String desc = iDesc >= 0 && !cursor.isNull(iDesc) ? cursor.getString(iDesc) : "";
                    if (desc != null && !desc.isEmpty()) {
                        ev.put("description", desc.length() > 500 ? desc.substring(0, 500) : desc);
                    }
                    String cal = iCal >= 0 && !cursor.isNull(iCal) ? cursor.getString(iCal) : "";
                    if (cal != null && !cal.isEmpty()) ev.put("calendarName", cal);
                    events.put(ev);
                }
            }
            ret.put("ok", true);
            ret.put("events", events);
        } catch (SecurityException e) {
            ret.put("ok", false);
            ret.put("error", "permission");
            ret.put("events", new JSArray());
        } catch (Exception e) {
            ret.put("ok", false);
            ret.put("error", String.valueOf(e.getMessage()));
            ret.put("events", new JSArray());
        } finally {
            if (cursor != null) {
                try {
                    cursor.close();
                } catch (Exception ignored) {
                }
            }
        }
        call.resolve(ret);
    }

    /** 挑可寫入的行事曆：存取層級夠（contributor 以上）、優先主要＋可見，回傳 [id, 名稱] */
    private String[] pickWritableCalendar() {
        Cursor cursor = null;
        try {
            String[] projection = new String[]{
                    "_id", "calendar_displayName", "calendar_access_level", "isPrimary", "visible"
            };
            cursor = getContext().getContentResolver().query(
                    CalendarContract.Calendars.CONTENT_URI, projection, null, null, null);
            if (cursor == null) return null;
            long bestId = -1;
            String bestName = "";
            int bestScore = -1;
            while (cursor.moveToNext()) {
                long id = cursor.getLong(0);
                String name = cursor.isNull(1) ? "" : cursor.getString(1);
                int access = cursor.getInt(2);
                boolean primary = cursor.getInt(3) != 0;
                boolean visible = cursor.getInt(4) != 0;
                // CAL_ACCESS_CONTRIBUTOR=500 以下不能建事件
                if (access < 500) continue;
                int score = access + (primary ? 10000 : 0) + (visible ? 100 : 0);
                if (score > bestScore) {
                    bestScore = score;
                    bestId = id;
                    bestName = name == null ? "" : name;
                }
            }
            if (bestId < 0) return null;
            return new String[]{String.valueOf(bestId), bestName};
        } catch (Exception e) {
            return null;
        } finally {
            if (cursor != null) {
                try {
                    cursor.close();
                } catch (Exception ignored) {
                }
            }
        }
    }

    @PluginMethod
    public void createEvent(PluginCall call) {
        JSObject ret = new JSObject();
        // 挑可寫入行事曆要讀 Calendars 表，讀寫權限缺一不可（同屬 CALENDAR 群組，通常一起授予）
        if (!hasCalendarPermission(Manifest.permission.WRITE_CALENDAR)
                || !hasCalendarPermission(Manifest.permission.READ_CALENDAR)) {
            ret.put("ok", false);
            ret.put("error", "permission");
            call.resolve(ret);
            return;
        }
        try {
            String[] cal = pickWritableCalendar();
            if (cal == null) {
                ret.put("ok", false);
                ret.put("error", "no_calendar");
                call.resolve(ret);
                return;
            }
            String title = call.getString("title", "");
            long beginMs = call.getLong("beginMs", 0L);
            long endMs = call.getLong("endMs", 0L);
            boolean allDay = Boolean.TRUE.equals(call.getBoolean("allDay", false));
            String location = call.getString("location", "");
            String description = call.getString("description", "");
            String rrule = call.getString("rrule", "");
            String timezone = call.getString("timezone", "");
            if (timezone == null || timezone.isEmpty()) {
                timezone = allDay ? "UTC" : java.util.TimeZone.getDefault().getID();
            }
            // 驗證：標題/時間/時區/rrule 不合法就明說，不要寫進半套事件
            if (title == null || title.trim().isEmpty() || beginMs <= 0 || endMs <= beginMs
                    || endMs - beginMs > 366L * 86400000L) {
                ret.put("ok", false);
                ret.put("error", "invalid_event");
                call.resolve(ret);
                return;
            }
            if (!java.util.Arrays.asList(java.util.TimeZone.getAvailableIDs()).contains(timezone)) {
                ret.put("ok", false);
                ret.put("error", "invalid_timezone");
                call.resolve(ret);
                return;
            }
            if (rrule != null && !rrule.isEmpty()
                    && !rrule.matches("(?i)FREQ=(DAILY|WEEKLY|MONTHLY|YEARLY|HOURLY|MINUTELY)(;[A-Z]+=[A-Za-z0-9,\\-+]+)*")) {
                ret.put("ok", false);
                ret.put("error", "invalid_rrule");
                call.resolve(ret);
                return;
            }
            ContentValues values = new ContentValues();
            values.put("calendar_id", Long.parseLong(cal[0]));
            values.put("title", title == null ? "" : title);
            values.put("dtstart", beginMs);
            values.put("eventTimezone", timezone);
            values.put("allDay", allDay ? 1 : 0);
            values.put("hasAlarm", 0);
            values.put("eventStatus", 1); // STATUS_CONFIRMED
            if (location != null && !location.isEmpty()) values.put("eventLocation", location);
            if (description != null && !description.isEmpty()) values.put("description", description);
            if (rrule != null && !rrule.isEmpty()) {
                // 重複事件必須給 DURATION 而不是 DTEND（Calendar Provider 規定）
                long seconds = Math.max(60L, (endMs - beginMs) / 1000L);
                values.put("rrule", rrule);
                values.put("duration", "PT" + seconds + "S"); // RFC2445：秒要在 T 之後，P..S 是錯的
            } else {
                values.put("dtend", endMs);
            }
            Uri uri = getContext().getContentResolver().insert(
                    CalendarContract.Events.CONTENT_URI, values);
            if (uri == null) {
                ret.put("ok", false);
                ret.put("error", "insert_failed");
                call.resolve(ret);
                return;
            }
            ret.put("ok", true);
            ret.put("id", String.valueOf(ContentUris.parseId(uri)));
            ret.put("calendarName", cal[1]);
        } catch (SecurityException e) {
            ret.put("ok", false);
            ret.put("error", "permission");
        } catch (Exception e) {
            ret.put("ok", false);
            ret.put("error", String.valueOf(e.getMessage()));
        }
        call.resolve(ret);
    }
}

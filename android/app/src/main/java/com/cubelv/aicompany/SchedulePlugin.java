package com.cubelv.aicompany;

import android.Manifest;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;

import androidx.core.app.ActivityCompat;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONArray;
import org.json.JSONObject;

import java.lang.ref.WeakReference;

/**
 * 排程／提醒原生外掛（v0.50.52）：JS 同步排程清單進來，原生端設 AlarmManager 鬧鐘。
 * 觸發時 ScheduleReceiver 跳通知並經這裡即時通知 JS（App 活著時）；
 * App 關著時累積 pending fires，JS 開啟時 drainPendingFires 取走。
 */
@CapacitorPlugin(name = "Schedule", requestCodes = {9107})
public class SchedulePlugin extends Plugin {

    private static final int REQ_NOTIFICATION = 9107;
    private static WeakReference<SchedulePlugin> instanceRef = null;
    /** 點通知開啟 App 時帶的排程 id，JS 讀一次就清 */
    static volatile String launchScheduleId = "";

    @Override
    public void load() {
        instanceRef = new WeakReference<>(this);
    }

    /** ScheduleReceiver 觸發時呼叫：App 活著就即時送 JS 事件 */
    static void notifyFired(String id, String kind, String title, String text, long firedAt) {
        try {
            SchedulePlugin plugin = instanceRef == null ? null : instanceRef.get();
            if (plugin == null) return;
            JSObject data = new JSObject();
            data.put("id", id);
            data.put("kind", kind);
            data.put("title", title);
            data.put("text", text);
            data.put("firedAt", firedAt);
            data.put("missed", false);
            plugin.notifyListeners("scheduleFired", data);
        } catch (Exception ignored) {
        }
    }

    @PluginMethod
    public void syncSchedules(PluginCall call) {
        JSObject ret = new JSObject();
        try {
            JSArray items = call.getArray("items");
            JSONArray arr = items == null ? new JSONArray() : new JSONArray(items.toString());
            boolean exact = ScheduleAlarms.syncAll(getContext(), arr);
            ret.put("ok", true);
            ret.put("exact", exact);
        } catch (Exception e) {
            ret.put("ok", false);
            ret.put("exact", false);
        }
        call.resolve(ret);
    }

    @PluginMethod
    public void cancelSchedule(PluginCall call) {
        String id = call.getString("id", "");
        if (id != null && !id.isEmpty()) {
            ScheduleAlarms.cancelAndRemove(getContext(), id);
        }
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void getPendingFires(PluginCall call) {
        JSObject ret = new JSObject();
        try {
            String raw = ScheduleAlarms.prefs(getContext())
                    .getString(ScheduleAlarms.KEY_PENDING, "[]");
            ret.put("fires", new JSArray(raw == null ? "[]" : raw));
        } catch (Exception e) {
            ret.put("fires", new JSArray());
        }
        call.resolve(ret);
    }

    /** JS 處理完 pending fires 後 ack（只移除已處理的，處理中被殺下次重送） */
    @PluginMethod
    public void ackPendingFires(PluginCall call) {
        try {
            JSArray keys = call.getArray("keys");
            java.util.HashSet<String> set = new java.util.HashSet<>();
            if (keys != null) {
                for (int i = 0; i < keys.length(); i++) set.add(keys.getString(i));
            }
            ScheduleAlarms.ackPending(getContext(), set);
        } catch (Exception ignored) {
        }
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void clearPendingFires(PluginCall call) {
        synchronized (ScheduleAlarms.LOCK) {
            try {
                ScheduleAlarms.prefs(getContext()).edit()
                        .putString(ScheduleAlarms.KEY_PENDING, "[]").commit();
            } catch (Exception ignored) {
            }
        }
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void getStatus(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("exactAlarm", ScheduleAlarms.canExact(getContext()));
        boolean notifications = true;
        if (Build.VERSION.SDK_INT >= 33) {
            notifications = getContext().checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                    == PackageManager.PERMISSION_GRANTED;
        }
        ret.put("notifications", notifications);
        ret.put("sdk", Build.VERSION.SDK_INT);
        call.resolve(ret);
    }

    @PluginMethod
    public void requestNotificationPermission(PluginCall call) {
        JSObject ret = new JSObject();
        try {
            if (Build.VERSION.SDK_INT >= 33
                    && getContext().checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                    != PackageManager.PERMISSION_GRANTED
                    && getActivity() != null) {
                ActivityCompat.requestPermissions(getActivity(),
                        new String[]{Manifest.permission.POST_NOTIFICATIONS}, REQ_NOTIFICATION);
            }
            ret.put("ok", true);
        } catch (Exception e) {
            ret.put("ok", false);
        }
        call.resolve(ret);
    }

    /** Android 12 使用者未授予精確鬧鐘時，帶去系統設定頁 */
    @PluginMethod
    public void openExactAlarmSettings(PluginCall call) {
        JSObject ret = new JSObject();
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && getActivity() != null) {
                Intent i = new Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM,
                        Uri.parse("package:" + getContext().getPackageName()));
                getActivity().startActivity(i);
            }
            ret.put("ok", true);
        } catch (Exception e) {
            ret.put("ok", false);
        }
        call.resolve(ret);
    }

    @PluginMethod
    public void getLaunchSchedule(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("id", launchScheduleId == null ? "" : launchScheduleId);
        launchScheduleId = "";
        call.resolve(ret);
    }
}

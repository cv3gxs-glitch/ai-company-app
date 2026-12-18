package com.cubelv.aicompany;

import android.content.ComponentName;
import android.content.Intent;
import android.provider.Settings;
import android.text.TextUtils;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.util.ArrayList;
import java.util.List;

/**
 * 通知監聽橋接（v0.50.55）：JS 查授權狀態、跳系統「通知存取」設定頁、
 * 讀／清本機通知紀錄、同步重要通知規則給原生端（App 關著時 listener 也要用）。
 * 授權只能由使用者在系統設定手動開啟，App 無法代開。
 */
@CapacitorPlugin(name = "Notifications")
public class NotificationPlugin extends Plugin {

    /** 系統「已啟用的通知監聽」清單裡有沒有本 App 的 listener */
    private boolean accessGranted() {
        try {
            String enabled = Settings.Secure.getString(
                    getContext().getContentResolver(), "enabled_notification_listeners");
            if (enabled == null || enabled.isEmpty()) return false;
            ComponentName mine = new ComponentName(getContext(), AppNotificationListenerService.class);
            TextUtils.SimpleStringSplitter splitter = new TextUtils.SimpleStringSplitter(':');
            splitter.setString(enabled);
            while (splitter.hasNext()) {
                ComponentName cn = ComponentName.unflattenFromString(splitter.next());
                if (cn != null && cn.equals(mine)) return true;
            }
            return false;
        } catch (Exception e) {
            return false;
        }
    }

    @PluginMethod
    public void getStatus(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("supported", true);
        ret.put("accessGranted", accessGranted());
        ret.put("enabled", NotificationStore.isEnabled(getContext()));
        ret.put("count", NotificationStore.listItems(getContext()).length());
        call.resolve(ret);
    }

    /** 跳系統「通知存取」設定頁，讓使用者手動開啟本 App */
    @PluginMethod
    public void openListenerSettings(PluginCall call) {
        JSObject ret = new JSObject();
        try {
            Intent intent = new Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS);
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(intent);
            ret.put("ok", true);
        } catch (Exception e) {
            ret.put("ok", false);
        }
        call.resolve(ret);
    }

    @PluginMethod
    public void getNotifications(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("items", NotificationStore.listItems(getContext()));
        ret.put("accessGranted", accessGranted());
        call.resolve(ret);
    }

    @PluginMethod
    public void clearNotifications(PluginCall call) {
        NotificationStore.clearItems(getContext());
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    /** JS 設定（開關＋重要規則）同步進原生 prefs，listener 在 App 關著時照此運作 */
    @PluginMethod
    public void setConfig(PluginCall call) {
        boolean enabled = Boolean.TRUE.equals(call.getBoolean("enabled", true));
        List<String> keywords = toStringList(call.getArray("keywords"));
        List<String> apps = toStringList(call.getArray("apps"));
        NotificationStore.setConfig(getContext(), enabled, keywords, apps);
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    private List<String> toStringList(JSArray arr) {
        List<String> out = new ArrayList<>();
        if (arr == null) return out;
        try {
            for (int i = 0; i < arr.length(); i++) {
                String s = arr.optString(i, "").trim();
                if (!s.isEmpty() && out.size() < 50) out.add(s);
            }
        } catch (Exception ignored) {
        }
        return out;
    }
}

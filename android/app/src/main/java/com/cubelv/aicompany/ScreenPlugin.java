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

/**
 * 畫面理解橋接（v0.50.113）：JS 查無障礙授權狀態、跳系統設定、
 * 讀目前畫面元素、代點元素。授權只能由使用者在系統「無障礙」設定手動開啟。
 * 密碼／付款元素的拒絕規則在 ScreenAccessibilityService.tapRefusal，
 * 這裡另外擋座標直點落在密碼／敏感元素上的情況。
 */
@CapacitorPlugin(name = "Screen")
public class ScreenPlugin extends Plugin {

    /** 系統「已啟用的無障礙服務」清單裡有沒有本 App */
    private boolean accessEnabled() {
        try {
            String enabled = Settings.Secure.getString(
                    getContext().getContentResolver(),
                    Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES);
            if (enabled == null || enabled.isEmpty()) return false;
            ComponentName mine = new ComponentName(getContext(), ScreenAccessibilityService.class);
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
    public void screenStatus(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("supported", true);
        ret.put("enabled", accessEnabled());
        ret.put("running", ScreenAccessibilityService.instance != null);
        ScreenAccessibilityService svc = ScreenAccessibilityService.instance;
        ret.put("package", svc == null ? "" : svc.currentPackage());
        call.resolve(ret);
    }

    /** 跳系統「無障礙」設定頁，讓使用者手動開啟本 App 的服務 */
    @PluginMethod
    public void screenOpenSettings(PluginCall call) {
        JSObject ret = new JSObject();
        try {
            Intent intent = new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS);
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(intent);
            ret.put("ok", true);
        } catch (Exception e) {
            ret.put("ok", false);
        }
        call.resolve(ret);
    }

    /** 讀目前畫面：元素清單（eN 編號供 screenTap 用）＋前景 App */
    @PluginMethod
    public void screenRead(PluginCall call) {
        ScreenAccessibilityService svc = ScreenAccessibilityService.instance;
        JSObject ret = new JSObject();
        if (svc == null) {
            ret.put("ok", false);
            ret.put("enabled", accessEnabled());
            ret.put("error", accessEnabled()
                    ? "無障礙服務已授權但還沒啟動，請回系統設定關掉再打開一次"
                    : "還沒開啟無障礙授權：請到系統設定→無障礙→已安裝的應用程式→AI智能公司 開啟（Android 規定要使用者手動開，App 不能代開）");
            call.resolve(ret);
            return;
        }
        java.util.List<ScreenAccessibilityService.Node> nodes = svc.snapshot();
        if (nodes == null) {
            ret.put("ok", false);
            ret.put("enabled", true);
            ret.put("error", "讀不到目前畫面（可能在受保護畫面，或畫面還在切換），稍等再讀一次");
            call.resolve(ret);
            return;
        }
        JSArray arr = new JSArray();
        for (ScreenAccessibilityService.Node n : nodes) {
            JSObject o = new JSObject();
            o.put("id", n.id);
            o.put("text", n.text);
            o.put("desc", n.desc);
            o.put("className", n.cls);
            o.put("clickable", n.clickable);
            o.put("password", n.password);
            o.put("enabled", n.enabled);
            o.put("checkable", n.checkable);
            o.put("checked", n.checked);
            o.put("left", n.bounds.left);
            o.put("top", n.bounds.top);
            o.put("right", n.bounds.right);
            o.put("bottom", n.bounds.bottom);
            arr.put(o);
        }
        ret.put("ok", true);
        ret.put("enabled", true);
        ret.put("package", svc.currentPackage());
        ret.put("count", nodes.size());
        ret.put("truncated", nodes.size() >= ScreenAccessibilityService.MAX_NODES);
        ret.put("elements", arr);
        call.resolve(ret);
    }

    /**
     * 代點：{elementId} 或 {text}（用最近一次 screenRead 快照的位置），
     * 或 {x,y} 螢幕像素座標。密碼／付款元素一律拒絕，座標落在敏感元素上也拒絕。
     */
    @PluginMethod
    public void screenTap(PluginCall call) {
        ScreenAccessibilityService svc = ScreenAccessibilityService.instance;
        JSObject ret = new JSObject();
        if (svc == null) {
            ret.put("ok", false);
            ret.put("error", "無障礙服務還沒開啟，先到系統設定開啟後再 screen_read");
            call.resolve(ret);
            return;
        }
        String elementId = call.getString("elementId", "");
        String text = call.getString("text", "");
        Integer x = call.getInt("x", null);
        Integer y = call.getInt("y", null);

        ScreenAccessibilityService.Node target = null;
        if (elementId != null && !elementId.trim().isEmpty()) {
            target = svc.findById(elementId);
            if (target == null) {
                ret.put("ok", false);
                ret.put("error", "快照裡沒有 " + elementId.trim() + "（畫面可能已變），先重新 screen_read");
                call.resolve(ret);
                return;
            }
        } else if (text != null && !text.trim().isEmpty()) {
            target = svc.findByText(text);
            if (target == null) {
                ret.put("ok", false);
                ret.put("error", "快照裡找不到「" + text.trim() + "」，先重新 screen_read 確認畫面");
                call.resolve(ret);
                return;
            }
        }

        int tapX;
        int tapY;
        if (target != null) {
            String refusal = ScreenAccessibilityService.tapRefusal(target);
            if (!refusal.isEmpty()) {
                ret.put("ok", false);
                ret.put("refused", true);
                ret.put("error", refusal);
                call.resolve(ret);
                return;
            }
            tapX = target.bounds.centerX();
            tapY = target.bounds.centerY();
        } else if (x != null && y != null) {
            tapX = x;
            tapY = y;
            // 座標直點也要擋：落在密碼／敏感元素範圍內就不點
            java.util.List<ScreenAccessibilityService.Node> fresh = svc.snapshot();
            for (ScreenAccessibilityService.Node n : fresh == null ? svc.snapshotOrEmpty() : fresh) {
                if (n.bounds.contains(tapX, tapY)
                        && !ScreenAccessibilityService.tapRefusal(n).isEmpty()
                        && (n.password || ScreenAccessibilityService.SENSITIVE
                                .matcher(n.text + " " + n.desc).find())) {
                    ret.put("ok", false);
                    ret.put("refused", true);
                    ret.put("error", "這個位置是密碼／付款相關元素，CEO 不能代點，請使用者自己操作");
                    call.resolve(ret);
                    return;
                }
            }
        } else {
            ret.put("ok", false);
            ret.put("error", "要給 elementId（screen_read 的 [eN]）、text（元素文字）或 x/y 座標其中一種");
            call.resolve(ret);
            return;
        }

        boolean dispatched = svc.tapAt(tapX, tapY);
        ret.put("ok", dispatched);
        ret.put("x", tapX);
        ret.put("y", tapY);
        if (target != null) {
            ret.put("elementId", target.id);
            ret.put("text", target.text.isEmpty() ? target.desc : target.text);
        }
        if (!dispatched) ret.put("error", "手勢派送失敗（服務可能剛被關閉），確認授權後再試");
        call.resolve(ret);
    }
}

package com.cubelv.aicompany;

import android.accessibilityservice.AccessibilityService;
import android.accessibilityservice.GestureDescription;
import android.graphics.Path;
import android.graphics.Rect;
import android.os.Build;
import android.view.accessibility.AccessibilityEvent;
import android.view.accessibility.AccessibilityNodeInfo;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.regex.Pattern;

/**
 * 畫面理解（v0.50.113）：使用者在系統設定手動開啟本 App 的無障礙服務後，
 * CEO 才能讀目前畫面的元素樹（文字／可點按鈕／位置）並代點。
 * 安全邊界寫死在這裡，不靠模型自律：
 * - 密碼欄位的文字一律遮蔽、不可點；
 * - 文字像付款／密碼／驗證碼的元素不可點（screen_tap 直接拒絕）；
 * - 只讀元素樹、不截圖、不記錄內容；快照只留在記憶體供下一次點擊對照。
 * 授權只能由使用者在系統設定開啟，App 無法代開（Android 規定）。
 */
public class ScreenAccessibilityService extends AccessibilityService {

    /** 服務實例（系統啟動後才有；null＝還沒授權或已被關閉） */
    static volatile ScreenAccessibilityService instance;

    /** 一次快照最多收幾個元素，避免超長清單塞爆模型上下文 */
    static final int MAX_NODES = 300;
    /** 單一元素文字上限 */
    private static final int MAX_TEXT = 120;

    /** 付款／密碼／驗證碼關鍵字：命中就不可點（中英都擋） */
    static final Pattern SENSITIVE = Pattern.compile(
            "(密碼|password|passwd|pin\\s*碼|驗證碼|otp|one[- ]?time|付款|支付|pay\\b|payment|checkout|"
                    + "結帳|信用卡|credit\\s*card|卡號|card\\s*number|cvv|cvc|轉帳|匯款|提款|"
                    + "確認訂單|place\\s*order|buy\\s*now|立即購買|下單)",
            Pattern.CASE_INSENSITIVE);

    /** 快照裡的一個元素（id 是這次快照的 eN 編號） */
    static final class Node {
        String id;
        String text = "";
        String desc = "";
        String cls = "";
        String pkg = "";
        Rect bounds = new Rect();
        boolean clickable;
        boolean password;
        boolean enabled = true;
        boolean checked;
        boolean checkable;
    }

    /** 最近一次 screenRead 的快照（screenTap 用 id 對照位置） */
    private volatile List<Node> lastSnapshot = new ArrayList<>();
    private volatile String lastPackage = "";

    @Override
    protected void onServiceConnected() {
        super.onServiceConnected();
        instance = this;
    }

    @Override
    public void onAccessibilityEvent(AccessibilityEvent event) {
        // 不監聽事件內容：只在 CEO 主動 screen_read 時才讀當下畫面
    }

    @Override
    public void onInterrupt() {
    }

    @Override
    public boolean onUnbind(android.content.Intent intent) {
        if (instance == this) instance = null;
        return super.onUnbind(intent);
    }

    @Override
    public void onDestroy() {
        if (instance == this) instance = null;
        super.onDestroy();
    }

    /** 目前前景 App 的 package（讀不到回空字串） */
    String currentPackage() {
        AccessibilityNodeInfo root = null;
        try {
            root = getRootInActiveWindow();
            if (root != null && root.getPackageName() != null) {
                return root.getPackageName().toString();
            }
        } catch (Throwable ignored) {
        } finally {
            recycle(root);
        }
        return lastPackage;
    }

    /**
     * 讀目前畫面元素樹：DFS 走訪，收「有文字／有描述／可點／可勾選」的節點，
     * 上限 {@link #MAX_NODES}。密碼欄位文字遮蔽成 •••（不回原文）。
     * 回傳 null 代表拿不到根節點（服務沒開或畫面受保護）。
     */
    List<Node> snapshot() {
        AccessibilityNodeInfo root = null;
        try {
            root = getRootInActiveWindow();
            if (root == null) return null;
            List<Node> out = new ArrayList<>();
            walk(root, out, 0);
            lastSnapshot = out;
            lastPackage = root.getPackageName() == null ? "" : root.getPackageName().toString();
            return out;
        } catch (Throwable t) {
            return null;
        } finally {
            recycle(root);
        }
    }

    private void walk(AccessibilityNodeInfo node, List<Node> out, int depth) {
        if (node == null || out.size() >= MAX_NODES || depth > 40) return;
        try {
            if (node.isVisibleToUser()) {
                String text = clean(node.getText());
                String desc = clean(node.getContentDescription());
                boolean password = node.isPassword();
                boolean clickable = node.isClickable() || node.isLongClickable();
                boolean checkable = node.isCheckable();
                // 純容器（沒文字、不可點）不收，免得清單全是版面節點
                if (password || clickable || checkable || !text.isEmpty() || !desc.isEmpty()) {
                    Rect bounds = new Rect();
                    node.getBoundsInScreen(bounds);
                    if (bounds.width() > 0 && bounds.height() > 0) {
                        Node n = new Node();
                        n.id = "e" + (out.size() + 1);
                        n.password = password;
                        n.text = password ? "•••" : text;
                        n.desc = password ? "" : desc;
                        n.cls = shortClass(node.getClassName());
                        n.pkg = node.getPackageName() == null ? "" : node.getPackageName().toString();
                        n.bounds = bounds;
                        n.clickable = clickable;
                        n.enabled = node.isEnabled();
                        n.checkable = checkable;
                        n.checked = node.isChecked();
                        out.add(n);
                    }
                }
            }
            int kids = node.getChildCount();
            for (int i = 0; i < kids && out.size() < MAX_NODES; i++) {
                AccessibilityNodeInfo child = null;
                try {
                    child = node.getChild(i);
                    if (child != null) walk(child, out, depth + 1);
                } catch (Throwable ignored) {
                } finally {
                    recycle(child);
                }
            }
        } catch (Throwable ignored) {
        }
    }

    private static String clean(CharSequence cs) {
        if (cs == null) return "";
        String s = cs.toString().replaceAll("\\s+", " ").trim();
        return s.length() > MAX_TEXT ? s.substring(0, MAX_TEXT) + "…" : s;
    }

    private static String shortClass(CharSequence cls) {
        if (cls == null) return "";
        String s = cls.toString();
        int dot = s.lastIndexOf('.');
        return dot >= 0 ? s.substring(dot + 1) : s;
    }

    private static void recycle(AccessibilityNodeInfo node) {
        if (node == null) return;
        try {
            if (Build.VERSION.SDK_INT < 33) node.recycle();
        } catch (Throwable ignored) {
        }
    }

    /** 最近一次快照（座標直點時檢查有沒有落在敏感元素上） */
    List<Node> snapshotOrEmpty() {
        return lastSnapshot == null ? new ArrayList<>() : lastSnapshot;
    }

    /** 依 id 找最近一次快照的元素 */
    Node findById(String id) {
        if (id == null) return null;
        String key = id.trim().toLowerCase(Locale.ROOT);
        for (Node n : lastSnapshot) {
            if (n.id.equals(key)) return n;
        }
        return null;
    }

    /** 依文字找元素：完全相同 > 開頭相同 > 包含；跳過密碼與停用 */
    Node findByText(String query) {
        if (query == null) return null;
        String q = query.replaceAll("\\s+", " ").trim().toLowerCase(Locale.ROOT);
        if (q.isEmpty()) return null;
        Node starts = null;
        Node contains = null;
        for (Node n : lastSnapshot) {
            if (n.password || !n.enabled) continue;
            String hay = (n.text + " " + n.desc).replaceAll("\\s+", " ").trim().toLowerCase(Locale.ROOT);
            if (hay.isEmpty()) continue;
            if (hay.equals(q) || n.text.equalsIgnoreCase(query.trim())) return n;
            if (starts == null && hay.startsWith(q)) starts = n;
            if (contains == null && hay.contains(q)) contains = n;
        }
        return starts != null ? starts : contains;
    }

    /** 這個元素能不能點：密碼／付款類一律拒絕，回拒絕原因（空字串＝可點） */
    static String tapRefusal(Node n) {
        if (n == null) return "找不到這個元素，先 screen_read 看目前畫面";
        if (n.password) return "這是密碼欄位，CEO 不能點也不能填，請使用者自己處理";
        String hay = n.text + " " + n.desc;
        if (SENSITIVE.matcher(hay).find()) {
            return "這個元素涉及密碼／付款／驗證，CEO 不能代點，請使用者自己確認操作";
        }
        if (!n.enabled) return "這個元素目前停用，點了也沒反應";
        return "";
    }

    /**
     * 用手勢點一個座標（螢幕像素）。回傳是否已派送手勢；
     * 結果非同步，呼叫端等一小段時間後再 screen_read 確認畫面變化。
     */
    boolean tapAt(int x, int y) {
        try {
            Path path = new Path();
            path.moveTo(x, y);
            GestureDescription gesture = new GestureDescription.Builder()
                    .addStroke(new GestureDescription.StrokeDescription(path, 0, 80))
                    .build();
            return dispatchGesture(gesture, null, null);
        } catch (Throwable t) {
            return false;
        }
    }
}

package com.cubelv.aicompany;

import android.app.Notification;
import android.content.ComponentName;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.os.Bundle;
import android.service.notification.NotificationListenerService;
import android.service.notification.StatusBarNotification;

/**
 * 通知監聽服務（v0.50.55）：使用者在系統設定授予「通知存取」後，
 * 把其他 App 的通知（App 名、標題、內容、時間）存進本機 NotificationStore，
 * 供 CEO read_notifications 工具讀取；命中重要規則時跳一則摘要通知。
 * 只存本機、不上傳；排除本 App 自己的通知（避免摘要通知迴圈）；
 * 設定頁可關閉記錄並清除。iOS 沒有對應 API，網頁版不支援。
 */
public class AppNotificationListenerService extends NotificationListenerService {

    @Override
    public void onListenerDisconnected() {
        super.onListenerDisconnected();
        // 系統偶爾會斷開監聽（更新/省電）：主動要求重新綁定，不要等使用者重開設定
        try {
            if (android.os.Build.VERSION.SDK_INT >= 24) {
                requestRebind(new ComponentName(this, AppNotificationListenerService.class));
            }
        } catch (Exception ignored) {
        }
    }

    @Override
    public void onNotificationPosted(StatusBarNotification sbn) {
        try {
            if (sbn == null) return;
            String pkg = sbn.getPackageName();
            if (pkg == null || pkg.equals(getPackageName())) return;
            if (!NotificationStore.isEnabled(this)) return;
            Notification n = sbn.getNotification();
            if (n == null) return;
            // 常駐／前景服務通知（音樂播放、下載進度…）不是訊息，跳過
            if ((n.flags & Notification.FLAG_ONGOING_EVENT) != 0) return;
            if ((n.flags & Notification.FLAG_FOREGROUND_SERVICE) != 0) return;
            // 群組摘要只是彙總，內容會跟子通知重複存
            if ((n.flags & Notification.FLAG_GROUP_SUMMARY) != 0) return;
            Bundle extras = n.extras;
            if (extras == null) return;
            CharSequence titleCs = extras.getCharSequence(Notification.EXTRA_TITLE);
            CharSequence textCs = extras.getCharSequence(Notification.EXTRA_BIG_TEXT);
            if (textCs == null || textCs.length() == 0) {
                textCs = extras.getCharSequence(Notification.EXTRA_TEXT);
            }
            String title = titleCs == null ? "" : titleCs.toString();
            String text = textCs == null ? "" : textCs.toString();
            // MessagingStyle（聊天 App）：EXTRA_TEXT 常是空的，訊息在 EXTRA_MESSAGES
            if (text.trim().isEmpty()) {
                text = messagingText(extras);
            }
            // InboxStyle（郵件彙總）：逐行在 EXTRA_TEXT_LINES
            if (text.trim().isEmpty()) {
                CharSequence[] lines = extras.getCharSequenceArray(Notification.EXTRA_TEXT_LINES);
                if (lines != null && lines.length > 0) {
                    StringBuilder sb = new StringBuilder();
                    for (CharSequence line : lines) {
                        if (line == null) continue;
                        if (sb.length() > 0) sb.append("\n");
                        sb.append(line);
                        if (sb.length() > 500) break;
                    }
                    text = sb.toString();
                }
            }
            if (title.trim().isEmpty()) {
                CharSequence conv = extras.getCharSequence(Notification.EXTRA_CONVERSATION_TITLE);
                if (conv != null) title = conv.toString();
            }
            if (title.trim().isEmpty() && text.trim().isEmpty()) return;
            String appName = appLabel(pkg);
            boolean alert = NotificationStore.addItem(this, pkg, appName, title, text, sbn.getPostTime(), sbn.getKey());
            if (alert) {
                NotificationStore.postImportantAlert(this, appName,
                        NotificationStore.maskSensitive(title.trim()),
                        NotificationStore.maskSensitive(text.trim()));
            }
        } catch (Exception ignored) {
            // 監聽服務絕不能崩潰拖垮系統通知
        }
    }

    /** 從 MessagingStyle 的 EXTRA_MESSAGES 取最後幾則（寄件者：內容） */
    private static String messagingText(Bundle extras) {
        try {
            android.os.Parcelable[] msgs = extras.getParcelableArray(Notification.EXTRA_MESSAGES);
            if (msgs == null || msgs.length == 0) return "";
            StringBuilder sb = new StringBuilder();
            int from = Math.max(0, msgs.length - 3);
            for (int i = from; i < msgs.length; i++) {
                if (!(msgs[i] instanceof Bundle)) continue;
                Bundle b = (Bundle) msgs[i];
                CharSequence t = b.getCharSequence("text");
                if (t == null || t.length() == 0) continue;
                CharSequence sender = b.getCharSequence("sender");
                if (sb.length() > 0) sb.append("\n");
                if (sender != null && sender.length() > 0) sb.append(sender).append("：");
                sb.append(t);
            }
            return sb.toString();
        } catch (Exception e) {
            return "";
        }
    }

    private String appLabel(String pkg) {
        try {
            PackageManager pm = getPackageManager();
            ApplicationInfo info = pm.getApplicationInfo(pkg, 0);
            CharSequence label = pm.getApplicationLabel(info);
            return label == null ? pkg : label.toString();
        } catch (Exception e) {
            return pkg;
        }
    }
}

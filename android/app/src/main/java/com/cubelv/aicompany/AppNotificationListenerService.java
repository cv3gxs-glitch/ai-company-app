package com.cubelv.aicompany;

import android.app.Notification;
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
            Bundle extras = n.extras;
            if (extras == null) return;
            CharSequence titleCs = extras.getCharSequence(Notification.EXTRA_TITLE);
            CharSequence textCs = extras.getCharSequence(Notification.EXTRA_BIG_TEXT);
            if (textCs == null || textCs.length() == 0) {
                textCs = extras.getCharSequence(Notification.EXTRA_TEXT);
            }
            String title = titleCs == null ? "" : titleCs.toString();
            String text = textCs == null ? "" : textCs.toString();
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

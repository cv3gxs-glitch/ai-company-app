package com.cubelv.aicompany;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/**
 * 鬧鐘觸發（v0.50.52）：跳通知、記 pending fire 供 JS 開啟時處理、
 * 週期型推進下一次。App 活著時 SchedulePlugin 會即時通知 JS 執行
 * （提醒浮現／排程任務進 CEO 佇列）；App 關著時靠 pending + 通知。
 */
public class ScheduleReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        try {
            String id = intent.getStringExtra(ScheduleAlarms.EXTRA_ID);
            if (id == null || id.isEmpty()) return;
            String kind = intent.getStringExtra(ScheduleAlarms.EXTRA_KIND);
            String title = intent.getStringExtra(ScheduleAlarms.EXTRA_TITLE);
            String text = intent.getStringExtra(ScheduleAlarms.EXTRA_TEXT);
            long trigger = intent.getLongExtra(ScheduleAlarms.EXTRA_TRIGGER, System.currentTimeMillis());
            long firedAt = trigger > 0 ? trigger : System.currentTimeMillis();
            ScheduleAlarms.notifyFire(context, id, kind, title == null ? "" : title, text == null ? "" : text);
            ScheduleAlarms.appendPending(context, id, kind == null ? "reminder" : kind,
                    title == null ? "" : title, text == null ? "" : text, firedAt, false);
            ScheduleAlarms.advanceAfterFire(context, id, firedAt);
            SchedulePlugin.notifyFired(id, kind == null ? "reminder" : kind,
                    title == null ? "" : title, text == null ? "" : text, firedAt);
        } catch (Exception ignored) {
        }
    }
}

package com.cubelv.aicompany;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/**
 * 開機／App 更新後重註冊排程鬧鐘（v0.50.52）。
 * AlarmManager 的鬧鐘在重開機後會被系統清掉，靠 SharedPreferences 副本重設；
 * 關機期間錯過的記成 missed pending，JS 下次開啟時浮現。
 */
public class BootReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        try {
            String action = intent.getAction();
            if (Intent.ACTION_BOOT_COMPLETED.equals(action)
                    || Intent.ACTION_MY_PACKAGE_REPLACED.equals(action)) {
                ScheduleAlarms.rearmAll(context);
            }
        } catch (Exception ignored) {
        }
    }
}

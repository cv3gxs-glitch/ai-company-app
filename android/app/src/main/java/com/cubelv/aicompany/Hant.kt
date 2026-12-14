package com.cubelv.aicompany

import android.content.Context

/**
 * 簡體轉繁體。
 *
 * 語音辨識的中文結果是簡體，Google 的離線翻譯翻成中文時也是簡體；
 * 介面是繁體中文的人看到的就該是繁體字。字對字用 OpenCC 的字表（assets/s2t.txt），
 * 再補一批常見詞的台灣說法（軟體、網路、資料…）。
 */
object Hant {

    private var map: Map<Char, Char>? = null

    /** 字對字轉完容易走鐘的常用詞，直接換成台灣說法 */
    private val WORDS = listOf(
        "信息" to "資訊", "软件" to "軟體", "网络" to "網路", "视频" to "影片",
        "打印" to "列印", "内存" to "記憶體", "程序" to "程式", "默认" to "預設",
        "数据" to "資料", "质量" to "品質", "鼠标" to "滑鼠", "硬盘" to "硬碟",
        "服务器" to "伺服器", "数据库" to "資料庫", "在线" to "線上", "离线" to "離線",
        "下载" to "下載", "上传" to "上傳", "设置" to "設定", "菜单" to "選單",
        "短信" to "簡訊", "工资" to "薪水", "出租车" to "計程車", "自行车" to "腳踏車",
        "屏幕" to "螢幕", "激光" to "雷射", "智能" to "智慧", "优化" to "最佳化",
        "用户" to "使用者", "账户" to "帳戶", "登录" to "登入", "注册" to "註冊"
    )

    /** 第一次要用之前先讀字表（App 啟動或開始聽譯時呼叫） */
    @JvmStatic
    @Synchronized
    fun init(ctx: Context) {
        if (map != null) return
        val m = HashMap<Char, Char>(4600)
        try {
            ctx.assets.open("s2t.txt").bufferedReader(Charsets.UTF_8).useLines { lines ->
                lines.forEach { line ->
                    val tab = line.indexOf('\t')
                    if (tab == 1 && line.length >= 3) {
                        m[line[0]] = line[tab + 1]
                    }
                }
            }
        } catch (_: Throwable) {
            // 讀不到就原樣顯示，不影響聽譯
        }
        map = m
    }

    /** 簡體字串轉繁體；已經是繁體的字不受影響 */
    @JvmStatic
    fun convert(s: String?): String {
        if (s.isNullOrEmpty()) return s ?: ""
        val m = map ?: return s
        val sb = StringBuilder(s.length + 8)
        for (ch in s) sb.append(m[ch] ?: ch)
        var out = sb.toString()
        for ((a, b) in WORDS) {
            if (out.contains(a)) out = out.replace(a, b)
        }
        return out
    }

    /** 這個語言代碼是不是繁體中文 */
    @JvmStatic
    fun isHant(lang: String?): Boolean = lang == "zh-Hant" || lang == "zh-HK" || lang == "zh-TW"
}

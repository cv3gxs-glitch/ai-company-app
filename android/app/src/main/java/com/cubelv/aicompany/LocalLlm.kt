package com.cubelv.aicompany

import com.google.ai.edge.litertlm.Content
import com.google.ai.edge.litertlm.Contents
import com.google.ai.edge.litertlm.Conversation
import com.google.ai.edge.litertlm.ConversationConfig
import com.google.ai.edge.litertlm.Engine
import com.google.ai.edge.litertlm.EngineConfig
import com.google.ai.edge.litertlm.Message

/**
 * 離線大腦：把 Gemma 4 E2B 的 .litertlm 檔載進 LiteRT-LM，在手機上直接對話。
 * Java 端只會呼叫這三個方法，Kotlin 這邊把套件預設參數的細節收乾淨。
 */
class LocalLlm {

    private var engine: Engine? = null
    private var conversation: Conversation? = null
    private var path = ""
    private var system = ""

    /** 已經載入、隨時可以問 */
    @Synchronized
    fun isLoaded(): Boolean = engine != null

    /**
     * 載入模型。第一次要幾秒到幾十秒；同一個檔案第二次呼叫直接沿用。
     * 系統提示換了就把對話重開，讓新的角色設定生效。
     */
    @Synchronized
    fun prepare(modelPath: String, cacheDir: String, systemPrompt: String, maxNumTokens: Int) {
        if (engine != null && path == modelPath) {
            if (system != systemPrompt) {
                conversation?.close()
                conversation = null
                system = systemPrompt
            }
            return
        }
        close()
        val cfg = EngineConfig(
            modelPath = modelPath,
            maxNumTokens = if (maxNumTokens > 0) maxNumTokens else 4096,
            cacheDir = cacheDir
        )
        val e = Engine(cfg)
        e.initialize()
        engine = e
        path = modelPath
        system = systemPrompt
    }

    /** 送一句進去，回一段話。同一顆引擎會自己記得前面聊過什麼。 */
    @Synchronized
    fun chat(text: String): String {
        val e = engine ?: throw IllegalStateException("地端大腦還沒載入")
        var c = conversation
        if (c == null) {
            c = e.createConversation(
                ConversationConfig(systemInstruction = Contents.of(system))
            )
            conversation = c
        }
        return textOf(c.sendMessage(text))
    }

    /** 重開一段對話（清掉前面聊過的內容，引擎還留著） */
    @Synchronized
    fun resetChat() {
        conversation?.close()
        conversation = null
    }

    /** 整個放掉，把記憶體還給手機 */
    @Synchronized
    fun close() {
        try {
            conversation?.close()
        } catch (_: Throwable) {
        }
        conversation = null
        try {
            engine?.close()
        } catch (_: Throwable) {
        }
        engine = null
        path = ""
        system = ""
    }

    private fun textOf(msg: Message): String {
        val sb = StringBuilder()
        for (c in msg.contents.contents) {
            if (c is Content.Text) sb.append(c.text)
        }
        if (sb.isEmpty()) {
            // 思考型回覆會放在 channels；思考過程不給使用者看
            for ((k, v) in msg.channels) {
                if (k == "thinking") continue
                sb.append(v)
            }
        }
        return sb.toString().trim()
    }
}

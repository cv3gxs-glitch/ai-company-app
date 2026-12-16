package com.cubelv.aicompany

import com.google.ai.edge.litertlm.Backend
import com.google.ai.edge.litertlm.Content
import com.google.ai.edge.litertlm.Contents
import com.google.ai.edge.litertlm.Conversation
import com.google.ai.edge.litertlm.ConversationConfig
import com.google.ai.edge.litertlm.Engine
import com.google.ai.edge.litertlm.EngineConfig
import com.google.ai.edge.litertlm.Message
import com.google.ai.edge.litertlm.MessageCallback
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * 離線大腦：把 Gemma 4 E2B 的 .litertlm 檔載進 LiteRT-LM，在手機上直接對話。
 * 文字與圖片都吃（多模態），回話用串流一段一段丟給 Java 端。
 */
class LocalLlm {

    private var engine: Engine? = null
    private var conversation: Conversation? = null
    private var path = ""
    private var system = ""
    private var backend = ""
    @Volatile
    private var cancelRequested = false

    /** 一次回話的結果 */
    class Out(val text: String, val tokens: Int)

    @Synchronized
    fun isLoaded(): Boolean = engine != null

    /** 是不是已經載著這個模型（換模型要重新載） */
    @Synchronized
    fun isLoadedFor(modelPath: String): Boolean = engine != null && path == modelPath

    /** 這台機器實際跑在哪個後端：GPU 或 CPU */
    @Synchronized
    fun backendName(): String = backend

    /**
     * 載入模型。preferGpu 為真時先試 GPU（快很多、記憶體也省），
     * 這台不支援或初始化失敗就自動退回 CPU，不讓使用者卡在「載不進來」。
     */
    @JvmOverloads
    @Synchronized
    fun prepare(
        modelPath: String,
        cacheDir: String,
        systemPrompt: String,
        maxNumTokens: Int,
        preferGpu: Boolean = true
    ) {
        if (engine != null && path == modelPath) {
            if (system != systemPrompt) {
                conversation?.close()
                conversation = null
                system = systemPrompt
            }
            return
        }
        close()
        val tokens = if (maxNumTokens > 0) maxNumTokens else 4096
        if (preferGpu) {
            try {
                open(modelPath, cacheDir, tokens, Backend.GPU())
                path = modelPath
                system = systemPrompt
                backend = "GPU"
                return
            } catch (t: Throwable) {
                android.util.Log.w("LocalLlm", "GPU 後端不可用，改用 CPU：" + t.message)
                close()
            }
        }
        open(modelPath, cacheDir, tokens, Backend.CPU())
        path = modelPath
        system = systemPrompt
        backend = "CPU"
    }

    private fun open(modelPath: String, cacheDir: String, tokens: Int, b: Backend) {
        val cfg = EngineConfig(
            modelPath = modelPath,
            maxNumTokens = tokens,
            cacheDir = cacheDir,
            backend = b,
            // 多模態模型要另外指定「看圖用哪個後端」；沒給的話引擎初始化時不會帶視覺執行器，
            // 使用者選了圖片也只會得到「Vision executor should not be null」。
            visionBackend = b,
            maxNumImages = 1
        )
        val e = Engine(cfg)
        e.initialize()
        engine = e
    }

    /**
     * 送一段文字（可附一張圖）進去，邊回邊丟給 onDelta。
     * onDelta 收到的是「到目前為止的完整回覆」，前端直接整段換掉就不會漏字。
     */
    /** 要求停止目前這輪產生：下一個 callback 就把引擎的產生中斷 */
    fun cancelChat() {
        cancelRequested = true
        try {
            conversation?.cancelProcess()
        } catch (_: Throwable) {
        }
    }

    @Synchronized
    fun chat(text: String, image: ByteArray?, onDelta: java.util.function.Consumer<String>?): Out {
        val e = engine ?: throw IllegalStateException("地端大腦還沒載入")
        cancelRequested = false
        var c = conversation
        if (c == null) {
            c = e.createConversation(
                ConversationConfig(systemInstruction = Contents.of(system))
            )
            conversation = c
        }
        val input: Contents = if (image != null && image.isNotEmpty()) {
            Contents.of(Content.ImageBytes(image), Content.Text(text))
        } else {
            Contents.of(text)
        }

        val before = c.getTokenCount()
        val acc = StringBuilder()
        val latch = CountDownLatch(1)
        var failure: Throwable? = null

        c.sendMessageAsync(input, object : MessageCallback {
            override fun onMessage(message: Message) {
                if (cancelRequested) {
                    try {
                        c.cancelProcess()
                    } catch (_: Throwable) {
                    }
                    latch.countDown()
                    return
                }
                val t = textOf(message)
                if (t.isEmpty()) return
                if (acc.isEmpty()) {
                    acc.append(t)
                } else if (t.startsWith(acc.toString())) {
                    // 累積式：整段就是最新的
                    acc.setLength(0)
                    acc.append(t)
                } else if (!acc.contains(t)) {
                    // 增量式：只有新的一段
                    acc.append(t)
                }
                try {
                    onDelta?.accept(acc.toString())
                } catch (_: Throwable) {
                }
            }

            override fun onDone() {
                latch.countDown()
            }

            override fun onError(error: Throwable) {
                failure = error
                latch.countDown()
            }
        })

        if (!latch.await(10, TimeUnit.MINUTES)) {
            try {
                c.cancelProcess()
            } catch (_: Throwable) {
            }
            throw IllegalStateException("地端大腦太久沒有回應")
        }
        if (cancelRequested) throw IllegalStateException("已停止")
        failure?.let { throw IllegalStateException(it.message ?: "地端大腦出錯", it) }
        if (acc.isEmpty()) throw IllegalStateException("地端大腦沒有回覆內容")

        val after = c.getTokenCount()
        val tokens = if (after > before) after - before else 0
        return Out(acc.toString().trim(), tokens)
    }

    @Synchronized
    fun resetChat() {
        conversation?.close()
        conversation = null
    }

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
        backend = ""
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

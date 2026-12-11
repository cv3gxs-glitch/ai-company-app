package com.cubelv.aicompany

import org.json.JSONObject
import java.io.File
import java.io.InputStream

/**
 * 本機生圖的 Java 橋：把 Bonsai（FLUX.2 klein 架構）的三張圖包成一個容易呼叫的介面。
 * 推論全部在背景執行緒跑，進度用介面回報給 Java 端。
 */
class BonsaiRunner(
    modelsDir: File,
    metaJson: String,
    vocab: InputStream,
    merges: InputStream,
) {
    interface Listener {
        /** percent < 0 代表只有文字狀態、還沒有百分比 */
        fun onProgress(stage: String, percent: Double)
    }

    private val pipeline = BonsaiPipeline(modelsDir, JSONObject(metaJson))
    private val tokenizer = QwenTokenizer(vocab, merges)

    fun cancel() {
        pipeline.cancelled = true
    }

    /** 回傳 512×512 的 RGB bytes（長度 786432）。 */
    fun generate(prompt: String, seed: Long, steps: Int, listener: Listener): ByteArray {
        val result = pipeline.generate(
            tokenizer,
            prompt,
            seed,
            steps,
            { s -> listener.onProgress(s, -1.0) },
            { s, p -> listener.onProgress(s, p) },
        )
        return result.rgb
    }
}

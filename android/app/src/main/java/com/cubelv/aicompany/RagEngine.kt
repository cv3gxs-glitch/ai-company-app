package com.cubelv.aicompany

import com.google.ai.edge.litertlm.EmbeddingEngine
import com.google.ai.edge.litertlm.EmbeddingEngineConfig
import com.google.ai.edge.litertlm.InputData

/**
 * 紀錄搜尋用的向量引擎：EmbeddingGemma 2（270m，文字）。
 * 模型是 .litertlm，直接交給 LiteRT-LM 的 EmbeddingEngine。
 */
class RagEngine {

    private var engine: EmbeddingEngine? = null

    @Synchronized
    fun isLoaded(): Boolean = engine != null

    @Synchronized
    fun prepare(modelPath: String) {
        if (engine != null) return
        val e = EmbeddingEngine(EmbeddingEngineConfig(modelPath = modelPath))
        e.initialize()
        engine = e
    }

    /** 一段文字轉成向量 */
    @Synchronized
    fun embed(text: String): FloatArray {
        val e = engine ?: throw IllegalStateException("紀錄搜尋模型還沒載入")
        val resp = e.computeEmbedding(listOf(InputData.Text(text)))
        val v = resp.embedding
        return v ?: FloatArray(0)
    }

    @Synchronized
    fun close() {
        try {
            engine?.close()
        } catch (_: Throwable) {
        }
        engine = null
    }
}

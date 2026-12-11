package com.cubelv.aicompany

import com.k2fsa.sherpa.onnx.OfflineModelConfig
import com.k2fsa.sherpa.onnx.OfflineRecognizer
import com.k2fsa.sherpa.onnx.OfflineRecognizerConfig
import com.k2fsa.sherpa.onnx.OfflineSenseVoiceModelConfig
import java.io.File

/**
 * SenseVoice 語音辨識：中英日韓粵五語，非串流（一段音訊進去、文字直接出來）。
 * 走 sherpa-onnx，不需要 GPU。
 */
internal class SenseVoiceEngine(model: File, tokens: File) {

    private val recognizer = OfflineRecognizer(
        assetManager = null,
        config = OfflineRecognizerConfig(
            modelConfig = OfflineModelConfig(
                senseVoice = OfflineSenseVoiceModelConfig(model = model.absolutePath),
                tokens = tokens.absolutePath,
                numThreads = 2,
                debug = false,
            ),
            decodingMethod = "greedy_search",
        ),
    )

    @Volatile
    private var lastLangValue = ""
    private var closed = false

    /**
     * 辨識一段 16 kHz、單聲道的音訊。
     *
     * @param pcm     16-bit PCM
     * @param nSamples 實際取樣點數
     * @return 辨識出的文字（可能為空字串）
     */
    @Synchronized
    fun transcribe(pcm: ShortArray, nSamples: Int): String {
        if (closed) throw IllegalStateException("語音模型已關閉")
        val n = minOf(nSamples, pcm.size).coerceAtLeast(0)
        if (n == 0) return ""
        val samples = FloatArray(n)
        for (i in 0 until n) samples[i] = pcm[i] / 32768.0f

        val stream = recognizer.createStream()
        try {
            stream.acceptWaveform(samples, 16000)
            recognizer.decode(stream)
            val result = recognizer.getResult(stream)
            val lang = result.lang
            if (!lang.isNullOrEmpty()) lastLangValue = lang
            return result.text?.trim() ?: ""
        } finally {
            stream.release()
        }
    }

    /** 上一句判斷到的語言（zh／en／ja／ko／yue）；還沒辨識過回空字串 */
    fun lastLang(): String = lastLangValue

    @Synchronized
    fun close() {
        closed = true
        try {
            recognizer.release()
        } catch (_: Throwable) {
        }
    }
}

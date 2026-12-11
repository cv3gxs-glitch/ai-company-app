package com.cubelv.aicompany

import com.k2fsa.sherpa.onnx.GenerationConfig
import com.k2fsa.sherpa.onnx.OfflineTts
import com.k2fsa.sherpa.onnx.OfflineTtsConfig
import com.k2fsa.sherpa.onnx.OfflineTtsModelConfig
import com.k2fsa.sherpa.onnx.OfflineTtsZipVoiceModelConfig
import java.io.File

/**
 * 聲音克隆：ZipVoice（中英，int8 蒸餾版）＋ vocos 24 kHz 聲碼器，走 sherpa-onnx，全在手機上跑。
 * 給一段 3～10 秒的參考錄音與它對應的文字，就能用那個聲音念出新句子。
 */
internal class VoiceCloneEngine(dir: File) {

    private val tts: OfflineTts

    init {
        val zipVoice = OfflineTtsZipVoiceModelConfig(
            tokens = File(dir, "tokens.txt").absolutePath,
            encoder = File(dir, "encoder.int8.onnx").absolutePath,
            decoder = File(dir, "decoder.int8.onnx").absolutePath,
            vocoder = File(dir, "vocos_24khz.onnx").absolutePath,
            lexicon = File(dir, "lexicon.txt").absolutePath,
        )
        val modelConfig = OfflineTtsModelConfig(
            zipvoice = zipVoice,
            numThreads = 2,
            debug = false,
        )
        val config = OfflineTtsConfig(
            model = modelConfig,
            maxNumSentences = 1,
        )
        tts = OfflineTts(config = config)
    }

    /** 模型輸出的取樣率（44300 系的模型固定 24 kHz） */
    fun sampleRate(): Int = tts.sampleRate()

    /**
     * 用參考音的聲音念出 text，寫成 wav。
     *
     * @param ref     參考音（單聲道浮點樣本，-1～1）
     * @param refRate 參考音的取樣率
     * @param refText 參考音實際講的文字（要逐字一致，模型靠它對齊聲音）
     * @return 產生的樣本數
     */
    fun generate(text: String, ref: FloatArray, refRate: Int, refText: String, out: File): Int {
        val gen = GenerationConfig(
            speed = 1.0f,
            referenceAudio = ref,
            referenceSampleRate = refRate,
            referenceText = refText,
            numSteps = 4,
        )
        val audio = tts.generateWithConfig(text, gen)
        audio.save(out.absolutePath)
        return audio.samples.size
    }

    fun close() {
        try {
            tts.release()
        } catch (_: Throwable) {
        }
    }
}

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
     * 用參考音的聲音念出 text，回傳產生的樣本（-1～1）。
     * 一句一句產生再串起來，長句結尾比較不會被吃掉。
     *
     * @param ref     參考音（單聲道浮點樣本，-1～1）
     * @param refRate 參考音的取樣率
     * @param refText 參考音實際講的文字（要逐字一致，模型靠它對齊聲音）
     * @param steps   品質：4 最快、8 標準、16 最好
     */
    fun generateSamples(
        text: String,
        ref: FloatArray,
        refRate: Int,
        refText: String,
        steps: Int,
        speed: Float,
    ): FloatArray {
        val gen = GenerationConfig(
            speed = speed,
            referenceAudio = ref,
            referenceSampleRate = refRate,
            referenceText = refText,
            numSteps = steps,
        )
        return tts.generateWithConfig(text, gen).samples
    }

    /** 把樣本寫成 16-bit 單聲道 wav */
    fun writeWav(samples: FloatArray, out: File) {
        val sr = sampleRate()
        val dataSize = samples.size * 2
        val buf = java.nio.ByteBuffer.allocate(44 + dataSize).order(java.nio.ByteOrder.LITTLE_ENDIAN)
        buf.put("RIFF".toByteArray())
        buf.putInt(36 + dataSize)
        buf.put("WAVE".toByteArray())
        buf.put("fmt ".toByteArray())
        buf.putInt(16)
        buf.putShort(1)
        buf.putShort(1)
        buf.putInt(sr)
        buf.putInt(sr * 2)
        buf.putShort(2)
        buf.putShort(16)
        buf.put("data".toByteArray())
        buf.putInt(dataSize)
        for (s in samples) {
            val v = (s.coerceIn(-1f, 1f) * 32767f).toInt()
            buf.putShort(v.toShort())
        }
        out.writeBytes(buf.array())
    }

    fun close() {
        try {
            tts.release()
        } catch (_: Throwable) {
        }
    }
}

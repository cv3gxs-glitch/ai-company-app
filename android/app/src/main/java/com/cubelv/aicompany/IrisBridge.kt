package com.cubelv.aicompany

import android.content.Context
import android.graphics.Bitmap
import android.util.Log
import com.google.ai.edge.litert.Environment
import com.iris3b.HostOps
import com.iris3b.IrisPipeline
import com.iris3b.LiteRtExec
import com.iris3b.PromptTokens
import com.iris3b.RunFiles
import com.iris3b.StageLog
import com.iris3b.StopRequested
import java.io.File
import java.util.Random

/**
 * iris-3b Turbo 的手機端橋樑。
 *
 * 引擎程式（com.iris3b）是官方 Android 範例原封不動搬進來的：每張圖一張一張載入
 * LiteRT 圖、跑完就關掉（P1），所以一次只有一張圖的權重佔記憶體。
 *
 * 模型檔固定放在 models/（跟其他地端模型同一個資料夾），檔名不能改：
 * 設定檔 iris3b_config_dit_int8_fp16.json 指名 DiT 用 int8 版、文字編碼器與解碼器維持
 * fp16 權重配 fp32 運算（官方量過 fp16 運算會讓某些提示詞走鐘）。
 */
object IrisBridge {

    /** 一套 int8 模型要的 24 個檔案（少一個就跑不起來）。 */
    val FILE_NAMES: List<String> = buildList {
        add("iris3b_config_dit_int8_fp16.json")
        add("iris_tokenizer.json")
        add("iris_embed_bf16.f32")
        add("iris_host.f32")
        for (i in 0..11) add("iris_te_c%02d_f16w.tflite".format(i))
        add("iris_dit_adapter_f16w_dit.tflite")
        for (i in 0..2) add("iris_dit_dual${i}_i8w_dit.tflite")
        for (i in 0..2) add("iris_dit_single${i}_i8w_dit.tflite")
        add("iris_dit_pixel_f16w_dit.tflite")
    }

    interface Listener {
        /** stage 是給人看的一行字，percent 小於 0 代表還沒有百分比 */
        fun onProgress(stage: String, percent: Double)
    }

    private var env: Environment? = null
    private var tokens: PromptTokens? = null
    private var pipeline: IrisPipeline? = null
    private var loadedDir: String = ""

    @Volatile
    private var cancelled = false

    /** 資料夾裡缺哪幾個檔（有檔但大小是 0 也算缺）。 */
    fun missing(dir: File): List<String> =
        FILE_NAMES.filter { name ->
            val f = File(dir, name)
            !f.isFile || f.length() == 0L
        }

    /** 這次生圖還沒有要做的事，只是先確認引擎能不能在這台機器跑（檔案齊不齊）。 */
    fun ready(dir: File): Boolean = missing(dir).isEmpty()

    fun cancel() {
        cancelled = true
    }

    /** 用完就放掉模型與 LiteRT 環境；下次生圖會重新載入。 */
    @Synchronized
    fun release() {
        runCatching { tokens?.close() }
        tokens = null
        pipeline = null
        loadedDir = ""
        runCatching { env?.close() }
        env = null
    }

    @Synchronized
    private fun prepare(context: Context, dir: File): IrisPipeline {
        val key = dir.absolutePath
        if (pipeline != null && loadedDir == key) return pipeline!!

        val missing = missing(dir)
        require(missing.isEmpty()) { "還缺 ${missing.size} 個模型檔：${missing.take(3).joinToString("、")}" }

        // 引擎照 rows 檔的 config 欄位去找設定檔；int8 版就寫 int8 設定檔的名字
        File(dir, "iris3b_rows.json").writeText(
            """{"kind":"generic","config":"iris3b_config_dit_int8_fp16.json","inputs":[],"rows":[]}"""
        )
        val files = RunFiles(dir, "iris3b_rows.json")
        files.materializeTokenizer()
        val tk = PromptTokens(File(dir, "tok"))
        val e = Environment.create(context)
        val p = IrisPipeline(
            LiteRtExec(e, dir),
            files.engineConfig(),
            files.host,
            tk,
            availableBytes = { availableBytes() },
            stop = { cancelled || availableBytes() < LOW_MEMORY_BYTES },
        )
        tokens = tk
        env = e
        pipeline = p
        loadedDir = key
        return p
    }

    /**
     * 生一張 768×768。一定要在背景執行緒呼叫（一張要幾分鐘）。
     * stop 由 [cancel] 或記憶體吃緊時觸發，會丟 StopRequested。
     */
    fun generate(
        context: Context,
        dir: File,
        prompt: String,
        seed: Long,
        listener: Listener,
    ): Bitmap {
        cancelled = false
        val pipe = prepare(context, dir)
        // iris 對中文提示容易在畫面上畫出假文字：一律補一句英文「不要文字」，原句不動
        val fullPrompt = prompt.trim().trimEnd('。', '.', '，', ',') + IRIS_NO_TEXT
        listener.onProgress("整理提示詞…", -1.0)
        val random = Random(seed)
        val noise = FloatArray(HostOps.IMAGE_FLOATS) { random.nextGaussian().toFloat() }
        val log = StageLog(
            clock = System::nanoTime,
            memory = { emptyMap() },
            listener = { ev -> listener.onProgress(stageText(ev.stage, ev.graph, ev.step), -1.0) },
        )
        try {
            val result = pipe.generate(fullPrompt, noise, log)
            val size = HostOps.IMAGE_SIZE
            val plane = size * size
            val pixels = IntArray(plane) { i ->
                (0xFF shl 24) or
                    (level(result.image[i]) shl 16) or
                    (level(result.image[plane + i]) shl 8) or
                    level(result.image[2 * plane + i])
            }
            return Bitmap.createBitmap(pixels, size, size, Bitmap.Config.ARGB_8888)
        } catch (e: StopRequested) {
            throw e
        } finally {
            // P1 每次生圖都把圖關掉；保住 Environment 與 tokenizer 等下次
            Log.i("IrisBridge", "generate finished (${log.events.size} events)")
        }
    }

    private fun level(v: Float): Int = ((v + 1f) * 127.5f + 0.5f).toInt().coerceIn(0, 255)

    private fun stageText(stage: String, graph: String?, step: Int): String = when (stage) {
        "tokenize" -> "切分提示詞…"
        "embed" -> "讀文字向量…"
        "te_mask", "te_pack" -> "文字編碼整理…"
        "adapter_bias" -> "整理條件…"
        "mods" -> "第 ${step + 1}/4 步：整理條件…"
        else -> when {
            graph == null -> stage
            graph.startsWith("te") -> "讀懂提示詞（${graph.drop(2).toIntOrNull()?.plus(1) ?: graph}/12）…"
            graph.contains("adapter") -> "整理畫面條件…"
            else -> if (step >= 0) "第 ${step + 1}/4 步：畫圖中（$graph）…" else "$graph…"
        }
    }

    /** 加在提示詞後面的英文指示：不要文字、字母、浮水印 */
    private const val IRIS_NO_TEXT =
        ", no text, no letters, no words, no watermark, no signature, clean image"

    private const val LOW_MEMORY_BYTES = 200L * 1024 * 1024

    /** 系統現在可用記憶體（/proc/meminfo 的 MemAvailable）；讀不到就當作很充足。 */
    private fun availableBytes(): Long = try {
        File("/proc/meminfo").useLines { lines ->
            lines.firstOrNull { it.startsWith("MemAvailable:") }
                ?.trim()?.split(Regex("\\s+"))?.getOrNull(1)?.toLongOrNull()?.times(1024L)
                ?: Long.MAX_VALUE
        }
    } catch (_: Throwable) {
        Long.MAX_VALUE
    }
}

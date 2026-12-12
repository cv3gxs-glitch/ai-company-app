package com.cubelv.aicompany

import android.content.Context
import com.google.ai.edge.litert.Accelerator
import com.google.ai.edge.litert.CompiledModel
import com.google.ai.edge.litert.Environment
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

/**
 * FastH3 去噪圖的載入檢查。
 *
 * 這裡用的是 iris 那套 LiteRT CompiledModel 引擎（不是舊的 TensorFlow Lite Interpreter）：
 * 先去噪圖連同 11.6 GB 外部權重編譯一次，先試 GPU、不行再退回 CPU，回報實際用的後端與秒數。
 * 只做「編譯」不做生成：真的出片要四步去噪、VAE 解碼與音訊，那是下一段的管線。
 *
 * 圖內的權重是外部檔案（weights/ 下的 .bin），CompiledModel 從圖檔同一層的相對路徑讀，
 * 所以模型檔一定要照下載清單的目錄結構放，不能把 .bin 搬到別的地方。
 */
object FastH3Probe {

    /** 第 2 步的圖（0.82 億位元組那顆）；四張圖共用同一份權重 */
    const val GRAPH = "fasth3_denoiser_variant1.tflite"

    /** package.json 指定的共用權重檔名（含 sha256，不能改名） */
    const val WEIGHTS =
        "weights/dit_fasth3_denoiser_weights_sha256_fa5a4654c76631b83c6cefcdfae58154bd13095ef839f90efefd3a9c9d7083dc.bin"

    @JvmStatic
    fun probe(context: Context, dir: File): JSONObject {
        val out = JSONObject()
        val graph = File(dir, GRAPH)
        val weights = File(dir, WEIGHTS)
        if (!graph.isFile || !weights.isFile) {
            out.put("ok", false)
            out.put("message", "模型還沒下載完整：去噪圖與 11.6 GB 權重都要在")
            return out
        }

        val env = Environment.create(context)
        try {
            runCatching {
                val list = JSONArray()
                env.availableAccelerators.forEach { list.put(it.toString()) }
                out.put("availableAccelerators", list)
            }
            out.put("weightsBytes", weights.length())

            val errors = JSONArray()
            for (accel in listOf(Accelerator.GPU, Accelerator.CPU)) {
                val t0 = System.nanoTime()
                try {
                    // 只編譯、不配置輸入輸出：編譯時就會把外部權重讀進來，
                    // 少了權重或這個後端吃不動，這裡就會失敗
                    val model = CompiledModel.create(
                        graph.absolutePath,
                        CompiledModel.Options(accel),
                        env,
                    )
                    model.close()
                    val ms = (System.nanoTime() - t0) / 1_000_000L
                    out.put("ok", true)
                    out.put("backend", accel.toString())
                    out.put("compileMs", ms)
                    out.put(
                        "message",
                        (if (accel == Accelerator.GPU) "GPU " else "CPU ") + "可以編譯："
                            + ms + " 毫秒讀完 11.6 GB 權重並接上去噪圖",
                    )
                    if (errors.length() > 0) out.put("fallbackErrors", errors)
                    return out
                } catch (t: Throwable) {
                    val why = t.message ?: t.javaClass.simpleName
                    errors.put(accel.toString() + "：" + why)
                }
            }
            out.put("ok", false)
            out.put("errors", errors)
            out.put("message", "兩個後端都編譯不過：去噪圖接不上權重")
        } finally {
            runCatching { env.close() }
        }
        return out
    }
}

package com.cubelv.aicompany

import android.graphics.ImageFormat
import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaFormat
import android.media.MediaMuxer
import android.util.Log
import java.io.File
import java.nio.ByteBuffer
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/**
 * 本機生影片：Wan 2.1 T2V 1.3B。
 *
 * 引擎是編進 App 的 stable-diffusion.cpp（[sdvk] 這個原生函式庫），
 * 它把每一幀算成 RGB 交給我們，我們再用 Android 內建的 H.264 編碼器壓成 mp4。
 *
 * 為什麼不讓引擎直接輸出影片檔：它的 mp4 輸出要靠 FFmpeg，手機上不帶這包；
 * 而 Android 本來就有硬體編碼器，又快又省電。
 */
object SdVideoEngine {

    private const val TAG = "SdVideo"

    init {
        System.loadLibrary("sdvk")
    }

    /** 生成結果。欄位開放給 Java 直接讀（呼叫端 LocalModelPlugin 是 Java）。 */
    data class Result(
        @JvmField val ok: Boolean,
        @JvmField val message: String,
        @JvmField val path: String?,
        @JvmField val seconds: Long,
    )

    /** 進度回呼。用介面而不是函式型別，Java 那邊才能直接寫 lambda。 */
    fun interface ProgressListener {
        fun onProgress(stage: Int, step: Int, total: Int)
    }

    private val running = AtomicBoolean(false)

    @get:JvmStatic
    val isBusy: Boolean get() = running.get()

    // ── 原生層 ─────────────────────────────────────────────

    private external fun nativeCreate(
        diffusionPath: String,
        t5Path: String,
        vaePath: String,
        backend: String,
        flashAttnMode: String,
        threads: Int,
        // NPU 診斷用的環境變數：KEY=VALUE;KEY=VALUE（空字串＝不改）
        envSpec: String,
    ): Long

    private external fun nativeGenerate(
        handle: Long,
        prompt: String,
        negative: String,
        width: Int,
        height: Int,
        frames: Int,
        fps: Int,
        steps: Int,
        cfg: Float,
        seed: Long,
    ): Int

    private external fun nativeFrameCount(handle: Long): Int
    private external fun nativeFps(handle: Long): Int
    private external fun nativeFrame(handle: Long, index: Int): ByteArray?
    private external fun nativeProgress(handle: Long): IntArray
    private external fun nativeCancel(handle: Long)
    private external fun nativeLastError(handle: Long): String
    private external fun nativeFree(handle: Long)
    private external fun nativeSetLogDir(dir: String)
    private external fun nativeReadCrashLog(dir: String): String?
    private external fun nativeReadEngineLog(dir: String, maxBytes: Int): String?
    private external fun nativeClearLogs(dir: String)
    private external fun nativeLogLine(line: String)
    private external fun nativeSetInitImage(
        handle: Long,
        rgb: ByteArray,
        width: Int,
        height: Int,
        strength: Float,
    ): Int

    /** 引擎紀錄與崩潰紀錄要寫進 App 的資料夾；每次生成前呼叫一次。 */
    @JvmStatic
    fun setLogDir(dir: String) {
        runCatching { nativeSetLogDir(dir) }
    }

    /** 從 App 端補一行進引擎紀錄（裝置資訊、管線標記）。 */
    @JvmStatic
    fun logLine(line: String) {
        runCatching { nativeLogLine(line) }
    }

    /** 讀出上次崩潰的紀錄（讀完就刪）；沒有就回 null。 */
    @JvmStatic
    fun readCrashLog(dir: String): String? = runCatching { nativeReadCrashLog(dir) }.getOrNull()

    /** 讀出引擎紀錄的尾段（不管是成功、失敗或中斷都能看）。 */
    @JvmStatic
    fun readEngineLog(dir: String, maxBytes: Int = 65536): String? =
        runCatching { nativeReadEngineLog(dir, maxBytes) }.getOrNull()

    /** 清空引擎紀錄與崩潰紀錄。 */
    @JvmStatic
    fun clearLogs(dir: String) {
        runCatching { nativeClearLogs(dir) }
    }

    // ── 對外 ───────────────────────────────────────────────

    /**
     * 開始生成。會佔用唯一的生成執行緒，一次只能跑一支。
     *
     * @param modelDir 模型資料夾，裡面要有三個檔：生成器、文字編碼器、VAE
     * @param outFile 輸出的 mp4
     * @param backend "vulkan0" 或 "cpu"
     * @param onProgress 每 500 毫秒回一次（階段, 已完成步, 總步數）
     */
    @JvmStatic
    @JvmOverloads
    fun generate(
        modelDir: File,
        outFile: File,
        prompt: String,
        negative: String,
        width: Int,
        height: Int,
        frames: Int,
        fps: Int,
        steps: Int,
        cfg: Float,
        seed: Long,
        backend: String,
        attnMode: String,
        threads: Int,
        onProgress: ProgressListener,
        // 生成器檔名；圖片動畫用 VACE 那一顆，其餘用預設的 T2V。
        diffusionFile: String = DIFFUSION_FILE,
        // 圖片動畫的第一幀（平面排列的 RGB，長度 3×寬×高）；null 就是純文字生影片。
        initImage: ByteArray? = null,
        initWidth: Int = 0,
        initHeight: Int = 0,
        // VACE 動作強度：越大越偏離原圖，封面動畫建議 0.75～1.0。
        vaceStrength: Float = 1.0f,
        // 首尾交叉淡化：接成可以循環播放的短片（圖片動畫用）。
        loopBlend: Boolean = false,
        // NPU 診斷用的環境變數：KEY=VALUE;KEY=VALUE；空字串＝不改引擎預設。
        envSpec: String = "",
    ): Result {
        if (!running.compareAndSet(false, true)) {
            return Result(false, "已經有一支影片在生成了", null, 0)
        }
        cancelRequested.set(false)
        val started = System.currentTimeMillis()
        val diffusion = File(modelDir, diffusionFile)
        val t5 = File(modelDir, T5_FILE)
        val vae = File(modelDir, VAE_FILE)
        for (f in listOf(diffusion, t5, vae)) {
            if (!f.isFile) {
                running.set(false)
                return Result(false, "模型不完整，少了 ${f.name}", null, 0)
            }
        }

        var handle = 0L
        var encoder: VideoEncoder? = null
        try {
            logLine("-- pipeline: create engine --")
            handle = nativeCreate(
                diffusion.absolutePath, t5.absolutePath, vae.absolutePath,
                backend, attnMode, threads, envSpec,
            )
            if (handle == 0L) {
                logLine("-- pipeline: create engine failed --")
                return Result(false, "引擎建立失敗", null, 0)
            }
            // 載入模型期間按了取消：不再開始去噪（載入本身中斷不了，但也不會多跑一輪）
            if (cancelRequested.get()) {
                logLine("-- pipeline: cancelled after engine create --")
                return Result(false, "已取消", null, 0)
            }

            if (initImage != null && initWidth > 0 && initHeight > 0) {
                val rc = nativeSetInitImage(handle, initImage, initWidth, initHeight, vaceStrength)
                logLine("-- pipeline: init image ${initWidth}x${initHeight} rc=$rc --")
            }

            val watch = startProgressWatcher(handle, onProgress)
            logLine("-- pipeline: generate --")
            val rc = try {
                nativeGenerate(handle, prompt, negative, width, height, frames, fps, steps, cfg, seed)
            } finally {
                watch.stop()
            }
            logLine("-- pipeline: generate rc=$rc --")
            if (rc != 0) {
                val why = if (rc == -3) "已取消" else nativeLastError(handle)
                return Result(false, why.ifBlank { "生成失敗（代碼 $rc）" }, null, 0)
            }

            val count = nativeFrameCount(handle)
            val realFps = nativeFps(handle).takeIf { it > 0 } ?: fps
            if (count <= 0) {
                return Result(false, "引擎沒有交出任何畫格", null, 0)
            }

            outFile.parentFile?.mkdirs()
            logLine("-- pipeline: encode mp4 ($count frames) --")
            encoder = VideoEncoder(outFile, width, height, realFps)
            // 循環版：首尾各取幾幀交叉淡化。幀要全部留在記憶體裡，
            // 太大（例如 832×480 的長片）就自動放棄，照原樣輸出。
            val bytesPerFrame = width.toLong() * height * 3
            val blend = if (loopBlend && bytesPerFrame * count <= 120L * 1024 * 1024) {
                minOf(8, count / 8)
            } else {
                0
            }
            if (blend > 0) {
                logLine("-- pipeline: loop blend $blend frames --")
                val frames = ArrayList<ByteArray>(count)
                for (i in 0 until count) frames.add(nativeFrame(handle, i) ?: ByteArray(0))
                val outCount = count - blend
                for (i in 0 until outCount) {
                    val f = if (i < blend) {
                        blendFrames(frames[i], frames[count - blend + i], (i + 1).toFloat() / (blend + 1))
                    } else {
                        frames[i]
                    }
                    if (f.isEmpty()) continue
                    if (cancelRequested.get()) {
                        encoder.release()
                        outFile.delete()
                        logLine("-- pipeline: cancelled during encode --")
                        return Result(false, "已取消", null, 0)
                    }
                    if (!encoder.writeFrame(f)) break
                    onProgress.onProgress(4, i + 1, outCount)
                }
                frames.clear()
            } else {
                for (i in 0 until count) {
                    if (cancelRequested.get()) {
                        encoder.release()
                        outFile.delete()
                        logLine("-- pipeline: cancelled during encode --")
                        return Result(false, "已取消", null, 0)
                    }
                    val rgb = nativeFrame(handle, i) ?: continue
                    if (!encoder.writeFrame(rgb)) break
                    onProgress.onProgress(4, i + 1, count)
                }
            }
            if (cancelRequested.get()) {
                encoder.release()
                outFile.delete()
                logLine("-- pipeline: cancelled after encode loop --")
                return Result(false, "已取消", null, 0)
            }
            encoder.finish()

            logLine("-- pipeline: done ${System.currentTimeMillis() - started} ms --")
            val secs = (System.currentTimeMillis() - started) / 1000
            return Result(true, "$count 幀、${realFps} fps", outFile.absolutePath, secs)
        } catch (t: Throwable) {
            Log.e(TAG, "生成失敗", t)
            return Result(false, t.message ?: t.javaClass.simpleName, null, 0)
        } finally {
            runCatching { encoder?.release() }
            if (handle != 0L) runCatching { nativeFree(handle) }
            running.set(false)
        }
    }

    @JvmStatic
    fun cancel() {
        // 取消要打到正在跑的那個 session；這裡靠旗標，由 generate 的迴圈讀取
        cancelRequested.set(true)
    }

    private val cancelRequested = AtomicBoolean(false)

    /** 背景每 500 毫秒讀一次引擎的進度，順便看有沒有被要求取消。 */
    private fun startProgressWatcher(
        handle: Long,
        onProgress: ProgressListener,
    ): Watcher {
        val w = Watcher()
        Thread({
            while (!w.stopped.get()) {
                try {
                    val p = nativeProgress(handle)
                    if (p != null && p.size >= 3) onProgress.onProgress(p[0], p[1], p[2])
                    if (cancelRequested.get()) nativeCancel(handle)
                } catch (t: Throwable) {
                    Log.w(TAG, "讀進度失敗", t)
                }
                Thread.sleep(500)
            }
        }, "sd-video-progress").apply {
            isDaemon = true
            start()
        }
        return w
    }

    private class Watcher {
        val stopped = AtomicBoolean(false)
        fun stop() { stopped.set(true) }
    }

    /** 兩幀依 alpha 混合（alpha 1 = 全部用 a），給首尾循環的交叉淡化用。 */
    private fun blendFrames(a: ByteArray, b: ByteArray, alpha: Float): ByteArray {
        if (a.size != b.size) return a
        val out = ByteArray(a.size)
        val ia = (alpha.coerceIn(0f, 1f) * 256).toInt()
        val ib = 256 - ia
        for (i in a.indices) {
            out[i] = (((a[i].toInt() and 0xFF) * ia + (b[i].toInt() and 0xFF) * ib) shr 8).toByte()
        }
        return out
    }

    // ── 檔案名稱（跟模型包的下載清單一致） ────────────────

    const val DIFFUSION_FILE = "Wan2.1-T2V-1.3B-calibrated-Q4_K_S.gguf"
    const val T5_FILE = "umt5-xxl-encoder-Q4_K_M.gguf"
    const val VAE_FILE = "wan_2.1_vae.safetensors"

    /** 圖片動畫（拿一張圖當第一幀）用的生成器。 */
    const val VACE_FILE = "wan2-1-vace-Q4_K_M.gguf"

    /**
     * 把一批 RGB 幀壓成 H.264 的 mp4。
     * 用 MediaCodec 的 YUV_420_888 輸入介面，各家手機的內部格式不論是 NV12 還是 NV21 都吃得下。
     */
    private class VideoEncoder(
        private val outFile: File,
        private val width: Int,
        private val height: Int,
        private val fps: Int,
    ) {
        private val codec: MediaCodec
        private val muxer: MediaMuxer
        private var trackIndex = -1
        private var muxerStarted = false
        private val bufferInfo = MediaCodec.BufferInfo()
        private var frameIndex = 0L

        init {
            val bitrate = (width * height * fps * 0.25).toInt().coerceIn(2_000_000, 12_000_000)
            val format = MediaFormat.createVideoFormat(MediaFormat.MIMETYPE_VIDEO_AVC, width, height).apply {
                setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatYUV420Flexible)
                setInteger(MediaFormat.KEY_BIT_RATE, bitrate)
                setInteger(MediaFormat.KEY_FRAME_RATE, fps)
                setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 1)
            }
            codec = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_VIDEO_AVC)
            codec.configure(format, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
            codec.start()
            muxer = MediaMuxer(outFile.absolutePath, MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4)
        }

        /** 丟一幀進去；回 false 代表編碼器已經不收了。 */
        fun writeFrame(rgb: ByteArray): Boolean {
            val inIndex = codec.dequeueInputBuffer(10_000)
            if (inIndex < 0) return true
            val image = codec.getInputImage(inIndex)
            if (image == null) {
                // 少數裝置不支援取輸入影像，改用 YUV 緩衝（NV12）
                val buf = codec.getInputBuffer(inIndex) ?: return true
                val nv12 = rgbToNv12(rgb, width, height)
                buf.clear()
                buf.put(nv12)
                codec.queueInputBuffer(inIndex, 0, minOf(nv12.size, buf.capacity()), frameIndex * 1_000_000L / fps, 0)
            } else {
                rgbToImage(rgb, width, height, image)
                // 送進編碼器的資料量固定是 YUV420：寬×高×3/2。
                // 不能把三個平面的 remaining() 相加：採半平面（NV12／NV21）的機器，
                // U 與 V 共用同一塊記憶體，會被算兩次，超過編碼器容量而被退件
                //（錯誤：buffer offset and size goes beyond the capacity）。
                val yuvSize = width * height * 3 / 2
                val capacity = codec.getInputBuffer(inIndex)?.capacity() ?: yuvSize
                codec.queueInputBuffer(inIndex, 0, minOf(yuvSize, capacity), frameIndex * 1_000_000L / fps, 0)
            }
            frameIndex++
            drain(false)
            return true
        }

        fun finish() {
            val inIndex = codec.dequeueInputBuffer(10_000)
            if (inIndex >= 0) {
                codec.queueInputBuffer(inIndex, 0, 0, frameIndex * 1_000_000L / fps, MediaCodec.BUFFER_FLAG_END_OF_STREAM)
            }
            drain(true)
        }

        private fun drain(endOfStream: Boolean) {
            while (true) {
                val outIndex = codec.dequeueOutputBuffer(bufferInfo, if (endOfStream) 10_000 else 0)
                when {
                    outIndex == MediaCodec.INFO_TRY_AGAIN_LATER -> if (!endOfStream) return
                    outIndex == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED -> {
                        if (!muxerStarted) {
                            trackIndex = muxer.addTrack(codec.outputFormat)
                            muxer.start()
                            muxerStarted = true
                        }
                    }
                    outIndex >= 0 -> {
                        val buf: ByteBuffer = codec.getOutputBuffer(outIndex) ?: continue
                        if (bufferInfo.size > 0 && muxerStarted && trackIndex >= 0) {
                            buf.position(bufferInfo.offset)
                            buf.limit(bufferInfo.offset + bufferInfo.size)
                            muxer.writeSampleData(trackIndex, buf, bufferInfo)
                        }
                        codec.releaseOutputBuffer(outIndex, false)
                        if (bufferInfo.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM != 0) return
                    }
                }
            }
        }

        fun release() {
            runCatching { codec.stop() }
            runCatching { codec.release() }
            if (muxerStarted) runCatching { muxer.stop() }
            runCatching { muxer.release() }
        }
    }

    /** RGB（交錯排列）→ Image 的三個平面，依各行實際間距填。 */
    private fun rgbToImage(rgb: ByteArray, w: Int, h: Int, image: android.media.Image) {
        val y = image.planes[0]
        val u = image.planes[1]
        val v = image.planes[2]
        val yBuf = y.buffer
        val uBuf = u.buffer
        val vBuf = v.buffer
        var p = 0
        for (row in 0 until h) {
            var yPos = row * y.rowStride
            for (col in 0 until w) {
                val r = rgb[p].toInt() and 0xFF
                val g = rgb[p + 1].toInt() and 0xFF
                val b = rgb[p + 2].toInt() and 0xFF
                p += 3
                val yv = ((66 * r + 129 * g + 25 * b + 128) shr 8) + 16
                yBuf.put(yPos, yv.coerceIn(0, 255).toByte())
                if ((row and 1) == 0 && (col and 1) == 0) {
                    val uv = ((row shr 1) * u.rowStride) + ((col shr 1) * u.pixelStride)
                    val uu = ((-38 * r - 74 * g + 112 * b + 128) shr 8) + 128
                    val vv = ((112 * r - 94 * g - 18 * b + 128) shr 8) + 128
                    uBuf.put(uv, uu.coerceIn(0, 255).toByte())
                    vBuf.put(uv, vv.coerceIn(0, 255).toByte())
                }
                yPos += y.pixelStride
            }
        }
    }

    /** RGB → NV12，給不支援輸入影像的裝置用。 */
    private fun rgbToNv12(rgb: ByteArray, w: Int, h: Int): ByteArray {
        val out = ByteArray(w * h * 3 / 2)
        var p = 0
        for (i in 0 until w * h) {
            val r = rgb[p].toInt() and 0xFF
            val g = rgb[p + 1].toInt() and 0xFF
            val b = rgb[p + 2].toInt() and 0xFF
            p += 3
            out[i] = (((66 * r + 129 * g + 25 * b + 128) shr 8) + 16).coerceIn(0, 255).toByte()
        }
        var uv = w * h
        var y = 0
        while (y < h) {
            var x = 0
            while (x < w) {
                val i = y * w + x
                val r = rgb[i * 3].toInt() and 0xFF
                val g = rgb[i * 3 + 1].toInt() and 0xFF
                val b = rgb[i * 3 + 2].toInt() and 0xFF
                if (uv < out.size) {
                    out[uv++] = (((-38 * r - 74 * g + 112 * b + 128) shr 8) + 128).coerceIn(0, 255).toByte()
                }
                if (uv < out.size) {
                    out[uv++] = (((112 * r - 94 * g - 18 * b + 128) shr 8) + 128).coerceIn(0, 255).toByte()
                }
                x += 2
            }
            y += 2
        }
        return out
    }
}

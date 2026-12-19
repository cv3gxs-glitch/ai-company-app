package com.cubelv.aicompany;

import android.Manifest;
import android.app.ActivityManager;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.database.Cursor;
import android.net.Uri;
import android.os.Environment;
import android.provider.MediaStore;
import android.provider.OpenableColumns;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.media.AudioAttributes;
import android.media.AudioFormat;
import android.media.AudioTrack;
import android.os.Build;
import android.util.Log;
import android.util.Base64;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;

import androidx.activity.result.ActivityResult;
import androidx.core.app.ActivityCompat;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import org.tensorflow.lite.Interpreter;

import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;

// requestCodes 一定要列出來：Capacitor 收到系統的權限結果時靠它找到這個外掛，
// 少了這一行，按「允許」之後回呼不會回來，聽寫會一直卡在等權限。
@CapacitorPlugin(name = "LocalModel", requestCodes = {9101})
public class LocalModelPlugin extends Plugin {

    /** 一份模型定義：要抓哪個檔、多大、做什麼。 */
    private static class ModelDef {
        final String id;
        final String name;
        final String kind;
        final String fileName;
        final String url;
        final long bytes;

        ModelDef(String id, String name, String kind, String fileName, String url, long bytes) {
            this.id = id;
            this.name = name;
            this.kind = kind;
            this.fileName = fileName;
            this.url = url;
            this.bytes = bytes;
        }
    }

    /** 一個檔案：名稱、下載網址、大小（0＝以下載時伺服器回報為準）。 */
    private static class FileDef {
        final String name;
        final String url;
        final long bytes;
        /** 備援網址：主站一直斷線時改從這裡抓（同一個檔案） */
        final String altUrl;

        FileDef(String name, String url, long bytes) {
            this(name, url, bytes, null);
        }

        FileDef(String name, String url, long bytes, String altUrl) {
            this.name = name;
            this.url = url;
            this.bytes = bytes;
            this.altUrl = altUrl;
        }
    }

    /** 由多個檔案組成的模型（例如本機生圖：DiT＋文字編碼器＋VAE）。 */
    private static class BundleDef {
        final String id;
        final String name;
        final String kind;
        final FileDef[] files;
        /** 下載的是一包 zip：存下來之後解到 models/<id>/，原檔不留 */
        final boolean unzip;

        BundleDef(String id, String name, String kind, FileDef[] files) {
            this(id, name, kind, files, false);
        }

        BundleDef(String id, String name, String kind, FileDef[] files, boolean unzip) {
            this.id = id;
            this.name = name;
            this.kind = kind;
            this.files = files;
            this.unzip = unzip;
        }

        long totalBytes() {
            long t = 0;
            for (FileDef f : files) t += f.bytes;
            return t;
        }
    }

    private static final String BONSAI_BASE = "https://huggingface.co/litert-community/Bonsai-Image-ternary-4B/resolve/main/";
    /**
     * 地端影片：Wan 2.1 T2V 1.3B（全部 4.72 GB）。
     * 生成器 816 MB、文字編碼器 3.66 GB、VAE 254 MB，由編進 App 的 stable-diffusion.cpp
     * 引擎（libsdvk.so）跑 Vulkan，失敗再退回 CPU。三個檔都放在 models/ 根目錄，
     * 檔名就是引擎要找的名字，不能改。
     */
    private static final String WAN_BASE =
            "https://huggingface.co/off-grid-ai/Wan2.1-T2V-1.3B-GGUF/resolve/main/";
    private static final String WAN_COMPANION_BASE =
            "https://huggingface.co/off-grid-ai/Video-Companions-GGUF/resolve/main/";
    /** 大檔在手機網路常斷；同一個檔的鏡像站，斷了會自己換過去 */
    private static final String WAN_BASE_MIRROR =
            "https://hf-mirror.com/off-grid-ai/Wan2.1-T2V-1.3B-GGUF/resolve/main/";
    private static final String WAN_COMPANION_MIRROR =
            "https://hf-mirror.com/off-grid-ai/Video-Companions-GGUF/resolve/main/";
    /** 圖片動畫：Wan2.1 VACE 1.3B（拿一張圖當第一幀讓它動），沿用上面的 umt5 與 VAE。 */
    private static final String VACE_BASE =
            "https://huggingface.co/moonbox-dev/Wan2.1-VACE-1.3B-GGUF/resolve/main/";
    private static final String VACE_BASE_MIRROR =
            "https://hf-mirror.com/moonbox-dev/Wan2.1-VACE-1.3B-GGUF/resolve/main/";
    /** HuggingFace 在手機網路常斷在 2 GB 這種大檔；同一個檔的鏡像站，斷了會自己換過去 */
    private static final String BONSAI_MIRROR = "https://hf-mirror.com/litert-community/Bonsai-Image-ternary-4B/resolve/main/";

    /**
     * 本機生圖 iris-3b Turbo（3B、768×768、4 步）：文字編碼器 12 段、DiT 8 張圖、
     * 主機端張量與 tokenizer。
     *
     * 0.37.0 起 DiT 改用官方 fp16 權重（原本是 int8）：int8 在 4 步取樣下背景容易出現雜訊，
     * fp16 多 3.3 GB 但畫質好很多。文字編碼器與解碼器本來就是 fp16 權重、fp32 運算不變。
     */
    private static final String IRIS_BASE =
            "https://huggingface.co/litert-community/iris-3b-Turbo-LiteRT/resolve/main/model/";
    private static final String IRIS_MIRROR =
            "https://hf-mirror.com/litert-community/iris-3b-Turbo-LiteRT/resolve/main/model/";

    private static FileDef irisFile(String name, long bytes) {
        return new FileDef(name, IRIS_BASE + name, bytes, IRIS_MIRROR + name);
    }

    /** fp16 版需要的 24 個檔（大小照 HF 上的檔案清單）。 */
    private static FileDef[] irisFiles() {
        List<FileDef> f = new ArrayList<>();
        f.add(irisFile("iris3b_config.json", 19020L));
        f.add(irisFile("iris_tokenizer.json", 6649288L));
        f.add(irisFile("iris_embed_bf16.f32", 777912320L));
        f.add(irisFile("iris_host.f32", 58658832L));
        long[] teBytes = {403776672L, 605663872L, 605663872L, 605663872L, 605663872L, 605663872L,
                605663872L, 605663872L, 605663872L, 605663872L, 605663872L, 605663872L};
        for (int i = 0; i < 12; i++) {
            f.add(irisFile(String.format("iris_te_c%02d_f16w.tflite", i), teBytes[i]));
        }
        f.add(irisFile("iris_dit_adapter_f16w_dit.tflite", 500935504L));
        f.add(irisFile("iris_dit_dual0_f16w_dit.tflite", 908769344L));
        f.add(irisFile("iris_dit_dual1_f16w_dit.tflite", 904826192L));
        f.add(irisFile("iris_dit_dual2_f16w_dit.tflite", 603218928L));
        f.add(irisFile("iris_dit_single0_f16w_dit.tflite", 904848944L));
        f.add(irisFile("iris_dit_single1_f16w_dit.tflite", 904848944L));
        f.add(irisFile("iris_dit_single2_f16w_dit.tflite", 603233696L));
        f.add(irisFile("iris_dit_pixel_f16w_dit.tflite", 472337056L));
        return f.toArray(new FileDef[0]);
    }

    /** 換 fp16 之後不再用到的舊檔（int8 DiT 與舊設定檔）：下載完成時順手刪掉，不佔兩套空間。 */
    private static final String[] IRIS_LEGACY_FILES = {
            "iris3b_config_dit_int8_fp16.json",
            "iris_dit_dual0_i8w_dit.tflite",
            "iris_dit_dual1_i8w_dit.tflite",
            "iris_dit_dual2_i8w_dit.tflite",
            "iris_dit_single0_i8w_dit.tflite",
            "iris_dit_single1_i8w_dit.tflite",
            "iris_dit_single2_i8w_dit.tflite",
    };

    /** App 與模型的版本清單（公開 gist，只放版號與檔案網址）。 */
    private static final String MODELS_JSON_URL =
            "https://gist.githubusercontent.com/cv3gxs-glitch/84f29c8e3da960aee503ecee97790806/raw/models.json";

    /** 下載中的取消旗標：按「停止下載」或通知列的「取消下載」時設 true。 */
    private static volatile boolean cancelDownload = false;
    /** 一次只准一個下載在跑（跨分頁也擋），狀態留給地端模型頁回來時查 */
    private static volatile boolean downloadRunning = false;
    private static volatile JSObject lastProgress = null;

    private void emitModelProgress(JSObject p) {
        lastProgress = p;
        notifyListeners("modelProgress", p);
    }

    private static String mbText(long bytes) {
        long mb = bytes / (1024L * 1024L);
        return mb >= 1024 ? String.format(java.util.Locale.US, "%.1f GB", mb / 1024.0) : mb + " MB";
    }

    /** 磁碟真的滿了（ErrnoException ENOSPC 等）：重試也沒用，要直接告訴使用者清空間 */
    private static boolean isNoSpace(Throwable t) {
        Throwable c = t;
        int depth = 0;
        while (c != null && depth < 8) {
            String m = c.getMessage();
            if (m != null && (m.contains("ENOSPC") || m.toLowerCase(java.util.Locale.US).contains("no space left")
                    || m.contains("errno 28"))) return true;
            if (c instanceof android.system.ErrnoException && ((android.system.ErrnoException) c).errno == 28) return true;
            c = c.getCause();
            depth++;
        }
        return false;
    }

    private long freeCacheBytes() {
        try {
            android.os.StatFs stat = new android.os.StatFs(getContext().getFilesDir().getAbsolutePath());
            return stat.getAvailableBytes();
        } catch (Throwable t) {
            return -1;
        }
    }

    /** 通知列的「取消下載」按鈕用；下一次檢查就會停。 */
    static void requestCancelDownload() {
        cancelDownload = true;
    }
    private volatile JSONObject remoteModels = null;
    private volatile long remoteFetchedAt = 0;

    /** 本機生圖：Bonsai Image 4B（FLUX.2 klein 架構、三張圖、512×512）。 */
    private static final List<BundleDef> BUNDLES = Arrays.asList(
            new BundleDef("iris", "本機生圖 · iris-3b Turbo（768×768）", "生圖", irisFiles()),
            new BundleDef("bonsai", "本機生圖 · Bonsai 4B（FLUX 架構）", "生圖", new FileDef[]{
                    new FileDef("dit_int4b32.tflite", BONSAI_BASE + "dit_int4b32.tflite", 2267355872L,
                            BONSAI_MIRROR + "dit_int4b32.tflite"),
                    new FileDef("textenc_int4.tflite", BONSAI_BASE + "textenc_int4.tflite", 1798100240L,
                            BONSAI_MIRROR + "textenc_int4.tflite"),
                    new FileDef("vae_dec_fp32.tflite", BONSAI_BASE + "vae_dec_fp32.tflite", 198831180L,
                            BONSAI_MIRROR + "vae_dec_fp32.tflite")
            }),
            new BundleDef("ppocr", "PP-OCRv5（高精度掃描文字）", "掃描文字", new FileDef[]{
                    new FileDef("ppocrv5_det.onnx",
                            "https://cdn.cubelv.com/uploads/6a46f1f3013d79e6f40868/6b1bf797cfcb2e534e5b6eeb.onnx",
                            4748769L),
                    new FileDef("ppocrv5_rec.onnx",
                            "https://cdn.cubelv.com/uploads/6a46f1f3013d79e6f40868/6b1bf79a15d4e10862e65bb9.onnx",
                            16517247L),
                    new FileDef("ppocrv5_dict.txt",
                            "https://cdn.cubelv.com/uploads/6a46f1f3013d79e6f40868/6b1bf79c15471df1ae4e3fda.txt",
                            92395L)
            }),
            new BundleDef("sensevoice", "SenseVoice（中英日韓粵）", "即時聽打（地端）", new FileDef[]{
                    new FileDef("sensevoice_model.int8.onnx",
                            "https://cdn.cubelv.com/uploads/6a46f1f3013d79e6f40868/6b1c0cfe1232246b50648501.onnx",
                            239233841L),
                    new FileDef("sensevoice_tokens.txt",
                            "https://cdn.cubelv.com/uploads/6a46f1f3013d79e6f40868/6b1c0cf9784626fd5dbe5e54.txt",
                            315894L)
            }),
            // 講者分離＋聲紋：pyannote segmentation 切段、CAM++ 抽聲紋（sherpa-onnx）
            new BundleDef("speaker", "講者分離＋聲紋（中英）", "講者分離（地端）", new FileDef[]{
                    new FileDef("segmentation-3.0.onnx",
                            "https://huggingface.co/no1s-aip-hf/speaker-diarization-onnx/resolve/main/segmentation-3.0.onnx",
                            5992913L),
                    new FileDef("campplus_sv_zh_en_16k-common_advanced.onnx",
                            "https://huggingface.co/no1s-aip-hf/speaker-diarization-onnx/resolve/main/campplus_sv_zh_en_16k-common_advanced.onnx",
                            28281165L,
                            "https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx")
            }),
            // 即時物件辨識：YOLO11n（Ultralytics，AGPL-3.0），相機預覽逐幀辨識 80 類物件
            new BundleDef("yolo", "YOLO11n 即時物件辨識", "即時辨識（地端）", new FileDef[]{
                    new FileDef("yolo11n.onnx",
                            "https://huggingface.co/unileon-robotics/YOLO11-ONNX/resolve/main/yolo11n.onnx",
                            10699288L)
            }),
            // 聲音克隆：整包 zip（encoder／decoder／聲碼器／詞表），下載完解到 models/zipvoice/
            new BundleDef("zipvoice", "ZipVoice 聲音克隆（中英）", "模仿聲音（地端）", new FileDef[]{
                    new FileDef("zipvoice.zip",
                            "https://cdn.cubelv.com/uploads/6a46f1f3013d79e6f40868/6b1c0fa8e7f1b68cf3b50479.zip",
                            204152464L)
            }, true),
            // 地端影片：Wan 2.1 T2V 1.3B（480p、5 秒、無聲），由 sd.cpp 引擎跑。
            new BundleDef("wan13b", "Wan 2.1 T2V 1.3B (480p)", "生影片", buildWanFiles()),
            // 圖片動畫：Wan2.1 VACE 1.3B，拿一張圖當第一幀讓它微動（封面、照片）。
            // 只多下載生成器本體，文字編碼器與 VAE 跟地端影片共用同一份檔案。
            new BundleDef("wanvace", "Wan 2.1 VACE 1.3B (480p)", "圖片動畫", buildVaceFiles())
    );

    /** 圖片動畫的檔案：VACE 生成器＋共用的 umt5 與 VAE。 */
    private static FileDef[] buildVaceFiles() {
        return new FileDef[]{
                new FileDef("wan2-1-vace-Q4_K_M.gguf",
                        VACE_BASE + "wan2-1-vace-Q4_K_M.gguf", 1471882016L,
                        VACE_BASE_MIRROR + "wan2-1-vace-Q4_K_M.gguf"),
                new FileDef("umt5-xxl-encoder-Q4_K_M.gguf",
                        WAN_COMPANION_BASE + "umt5-xxl-encoder-Q4_K_M.gguf", 3655145312L,
                        WAN_COMPANION_MIRROR + "umt5-xxl-encoder-Q4_K_M.gguf"),
                new FileDef("wan_2.1_vae.safetensors",
                        WAN_COMPANION_BASE + "wan_2.1_vae.safetensors", 253815318L,
                        WAN_COMPANION_MIRROR + "wan_2.1_vae.safetensors"),
        };
    }

    /** Wan 的檔案清單：生成器、文字編碼器、VAE，三個都要。 */
    private static FileDef[] buildWanFiles() {
        return new FileDef[]{
                new FileDef("Wan2.1-T2V-1.3B-calibrated-Q4_K_S.gguf",
                        WAN_BASE + "Wan2.1-T2V-1.3B-calibrated-Q4_K_S.gguf", 816061024L,
                        WAN_BASE_MIRROR + "Wan2.1-T2V-1.3B-calibrated-Q4_K_S.gguf"),
                new FileDef("umt5-xxl-encoder-Q4_K_M.gguf",
                        WAN_COMPANION_BASE + "umt5-xxl-encoder-Q4_K_M.gguf", 3655145312L,
                        WAN_COMPANION_MIRROR + "umt5-xxl-encoder-Q4_K_M.gguf"),
                new FileDef("wan_2.1_vae.safetensors",
                        WAN_COMPANION_BASE + "wan_2.1_vae.safetensors", 253815318L,
                        WAN_COMPANION_MIRROR + "wan_2.1_vae.safetensors"),
        };
    }

    /** 目前清單上的模型。ready 代表這個版本已經接上推論。 */
    private static final List<ModelDef> MODELS = Arrays.asList(
            new ModelDef("gemma4e2b", "Gemma 4 E2B（離線大腦）", "離線聊天",
                    "gemma-4-E2B-it.litertlm",
                    "https://huggingface.co/litert-community/gemma-4-E2B-it-litert-lm/resolve/main/gemma-4-E2B-it.litertlm",
                    2588147712L),
            new ModelDef("embed", "EmbeddingGemma 2（紀錄語意搜尋）", "語意搜尋",
                    "embeddinggemma-2-text-270m.litertlm",
                    "https://huggingface.co/litert-community/embeddinggemma-2-text-270m-litert-lm/resolve/main/embeddinggemma-2-text-270m.litertlm",
                    164626432L),
            new ModelDef("ultrasharp", "4x-UltraSharp（圖片放大）", "放大",
                    "4x-UltraSharp.onnx",
                    "https://cdn.cubelv.com/uploads/6a46f1f3013d79e6f40868/6b1bffc00429e4932329a6b2.onnx",
                    67002795L),
            new ModelDef("z-image", "Z-Image Turbo", "生圖", "", "", 0L),
            new ModelDef("ltx-video", "LTX-Video 2B", "圖片生影片", "", "", 0L)
    );

    private File modelDir() {
        File dir = new File(getContext().getFilesDir(), "models");
        if (!dir.exists()) dir.mkdirs();
        return dir;
    }

    /** 已經換掉的舊模型（清單上沒有了）順手刪掉，不占使用者的空間 */
    private void cleanupRetiredModels() {
        String[] retired = {
                "real_esrgan_x4plus.tflite",
                "whisper_tiny_i8.tflite",
                "parakeet_tdt_0.6b_v3_5s_i8_stateful.litertlm",
                // 0.26.0：E4B 拿掉（離線大腦只留 E2B），已經下載的 3.4 GB 直接清掉
                "gemma-4-E4B-it.litertlm",
                // Bonsai 本機生圖這一版先收起來（使用者要求先拿掉、下次再放回來），
                // 已經下載的 4 GB 順手刪掉，先把空間還給使用者。
                // Bonsai 本機生圖 0.15.0 起恢復；這三個檔不再自動刪，使用者重新下載就能用。
                // 0.27.0：FastH3 拿掉，地端影片改用 Wan 2.1 1.3B（4.7 GB）；已經下載的 14.7 GB 直接清掉
                "fasth3_denoiser_variant0.tflite",
                "fasth3_denoiser_variant1.tflite",
                "fasth3_denoiser_variant2.tflite",
                "fasth3_denoiser_variant3.tflite",
        };
        for (String name : retired) {
            File f = new File(modelDir(), name);
            if (f.exists()) f.delete();
        }
        // FastH3 的權重與影片 VAE 各是一整個目錄（weights/、int8-source-direct-v1/），
        // 沒有別的模型用這兩個名字，整包清掉。
        for (String dirName : new String[]{"weights", "int8-source-direct-v1"}) {
            File d = new File(modelDir(), dirName);
            if (d.exists()) deleteDir(d);
        }
        // 它那份 1.2 MB 的 package.json 用大小認，不會誤刪別的檔案
        File pkg = new File(modelDir(), "package.json");
        if (pkg.exists() && pkg.length() == 1230356L) pkg.delete();
    }

    private ModelDef find(String id) {
        for (ModelDef m : MODELS) if (m.id.equals(id)) return m;
        return null;
    }

    /* --------------------------------------------------- 版本清單與模型更新 */

    private SharedPreferences prefs() {
        return getContext().getSharedPreferences("local_models", Context.MODE_PRIVATE);
    }

    private int installedVersion(String id) {
        return prefs().getInt("ver_" + id, 1);
    }

    private void setInstalledVersion(String id, int version) {
        prefs().edit().putInt("ver_" + id, version).apply();
    }

    /** 抓遠端 models.json；10 分鐘內用快取，force 才重抓。抓不到回 null（照內建清單跑）。 */
    private JSONObject remoteModels(boolean force) {
        long now = System.currentTimeMillis();
        if (!force && remoteModels != null && now - remoteFetchedAt < 10 * 60 * 1000L) return remoteModels;
        HttpURLConnection conn = null;
        InputStream in = null;
        try {
            conn = (HttpURLConnection) new URL(MODELS_JSON_URL).openConnection();
            conn.setConnectTimeout(15000);
            conn.setReadTimeout(20000);
            conn.setRequestProperty("Cache-Control", "no-cache");
            int code = conn.getResponseCode();
            if (code < 200 || code >= 300) return remoteModels;
            in = conn.getInputStream();
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int n;
            while ((n = in.read(buf)) > 0) bos.write(buf, 0, n);
            JSONObject root = new JSONObject(new String(bos.toByteArray(), "UTF-8"));
            JSONObject models = root.optJSONObject("models");
            if (models != null) {
                remoteModels = models;
                remoteFetchedAt = now;
            }
            return remoteModels;
        } catch (Throwable t) {
            return remoteModels;
        } finally {
            if (in != null) try { in.close(); } catch (Exception ignored) {}
            if (conn != null) conn.disconnect();
        }
    }

    /** 只用已經抓過的清單（不會在畫面執行緒上連網）。 */
    private int remoteVersion(String id) {
        JSONObject models = remoteModels;
        if (models == null) return 1;
        JSONObject m = models.optJSONObject(id);
        return m == null ? 1 : m.optInt("version", 1);
    }

    /** 某個模型現在該抓哪些檔：遠端清單有就用遠端的，沒有才用內建的。 */
    private BundleDef bundleFor(String id) {
        JSONObject models = remoteModels;
        if (models != null) {
            JSONObject m = models.optJSONObject(id);
            if (m != null) {
                org.json.JSONArray arr = m.optJSONArray("files");
                if (arr != null && arr.length() > 0) {
                    List<FileDef> files = new ArrayList<>();
                    ModelDef builtin = find(id);
                    BundleDef builtinBundle = findBundle(id);
                    for (int i = 0; i < arr.length(); i++) {
                        JSONObject f = arr.optJSONObject(i);
                        if (f == null) continue;
                        String name = f.optString("name", "");
                        String url = f.optString("url", "");
                        if (name.isEmpty() || url.isEmpty()) continue;
                        // 遠端清單只給主站網址；內建清單如果有同名的備援網址要帶上，
                        // 不然大檔斷線時沒有鏡像可換。
                        String alt = null;
                        if (builtinBundle != null) {
                            for (FileDef bf : builtinBundle.files) {
                                if (bf.name.equals(name)) {
                                    alt = bf.altUrl;
                                    break;
                                }
                            }
                        }
                        files.add(new FileDef(name, url, f.optLong("bytes", 0), alt));
                    }
                    if (!files.isEmpty()) {

                        String name = m.optString("name", builtin != null ? builtin.name : (builtinBundle != null ? builtinBundle.name : id));
                        String kind = m.optString("kind", builtin != null ? builtin.kind : (builtinBundle != null ? builtinBundle.kind : ""));
                        // 遠端清單只換檔案網址；「下載完要解開」這種本質設定照內建的走，
                        // 不然 zip 型的模型（聲音克隆）下載完不會解壓，永遠顯示沒下載。
                        boolean unzip = builtinBundle != null && builtinBundle.unzip;
                        return new BundleDef(id, name, kind, files.toArray(new FileDef[0]), unzip);
                    }
                }
            }
        }
        ModelDef def = find(id);
        if (def != null) return new BundleDef(def.id, def.name, def.kind, new FileDef[]{new FileDef(def.fileName, def.url, def.bytes)});
        return findBundle(id);
    }

    @PluginMethod
    public void appVersion(PluginCall call) {
        JSObject ret = new JSObject();
        try {
            android.content.pm.PackageInfo pi = getContext().getPackageManager()
                    .getPackageInfo(getContext().getPackageName(), 0);
            ret.put("versionCode", Build.VERSION.SDK_INT >= 28 ? pi.getLongVersionCode() : pi.versionCode);
            ret.put("versionName", pi.versionName);
        } catch (Exception e) {
            ret.put("versionCode", 0);
            ret.put("versionName", "");
        }
        call.resolve(ret);
    }

    @PluginMethod
    public void cancelDownload(PluginCall call) {
        cancelDownload = true;
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    /** 現在的模型下載狀態（切到別頁再回來時接回進度與停止鍵） */
    @PluginMethod
    public void downloadStatus(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("busy", downloadRunning);
        ret.put("progress", lastProgress);
        call.resolve(ret);
    }

    /** 是 Wi-Fi／有線還是行動網路（WebView 的 navigator.connection 拿不到 type，改問原生） */
    @PluginMethod
    public void networkInfo(PluginCall call) {
        boolean wifi = false;
        boolean connected = true;
        boolean metered = false;
        try {
            android.net.ConnectivityManager cm = (android.net.ConnectivityManager)
                    getContext().getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm != null && Build.VERSION.SDK_INT >= 23) {
                android.net.Network n = cm.getActiveNetwork();
                android.net.NetworkCapabilities cap = n != null ? cm.getNetworkCapabilities(n) : null;
                connected = cap != null && cap.hasCapability(android.net.NetworkCapabilities.NET_CAPABILITY_INTERNET);
                wifi = cap != null && (cap.hasTransport(android.net.NetworkCapabilities.TRANSPORT_WIFI)
                        || cap.hasTransport(android.net.NetworkCapabilities.TRANSPORT_ETHERNET));
                metered = cm.isActiveNetworkMetered();
            }
        } catch (Throwable ignored) {
        }
        JSObject ret = new JSObject();
        ret.put("wifi", wifi);
        ret.put("connected", connected);
        ret.put("metered", metered);
        call.resolve(ret);
    }

    /** Android 13 以後顯示下載進度通知要先問使用者；不給也不影響下載。 */
    @PluginMethod
    public void requestNotificationPermission(PluginCall call) {
        try {
            if (Build.VERSION.SDK_INT >= 33 && getActivity() != null
                    && getContext().checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                ActivityCompat.requestPermissions(getActivity(), new String[]{Manifest.permission.POST_NOTIFICATIONS}, 9001);
            }
        } catch (Exception ignored) {
        }
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    /** CEO 長時間任務：撐住前景服務並更新通知文字 */
    @PluginMethod
    public void ceoKeepAlive(PluginCall call) {
        String title = call.getString("title", "CEO 工作中");
        String text = call.getString("text", "");
        CeoService.startOrUpdate(getContext(), title, text);
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    /** CEO 任務結束：收掉前景通知；需要時發一則完成／失敗通知 */
    @PluginMethod
    public void ceoStopKeepAlive(PluginCall call) {
        String nt = call.getString("notifyTitle", "");
        String nx = call.getString("notifyText", "");
        CeoService.stop(getContext(), nt, nx);
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    /** 比對已下載的模型在雲端有沒有新版。 */
    @PluginMethod
    public void checkModelUpdates(final PluginCall call) {
        new Thread(new Runnable() {
            @Override
            public void run() {
                JSONObject models = remoteModels(true);
                JSArray arr = buildUpdates(models);
                JSObject ret = new JSObject();
                ret.put("updates", arr);
                ret.put("checked", models != null);
                call.resolve(ret);
            }
        }).start();
    }

    private JSArray buildUpdates(JSONObject models) {
        JSArray arr = new JSArray();
        if (models != null) {
            java.util.Iterator<String> it = models.keys();
            while (it.hasNext()) {
                String id = it.next();
                JSONObject m = models.optJSONObject(id);
                if (m == null) continue;
                int version = m.optInt("version", 1);
                BundleDef b = bundleFor(id);
                if (b == null) continue;
                boolean downloaded = true;
                for (FileDef f : b.files) {
                    File file = new File(modelDir(), f.name);
                    if (!file.exists() || file.length() <= 0) {
                        downloaded = false;
                        break;
                    }
                }
                if (!downloaded) continue;
                int have = installedVersion(id);
                if (version > have) {
                    JSObject o = new JSObject();
                    o.put("id", id);
                    o.put("name", b.name);
                    o.put("from", have);
                    o.put("to", version);
                    arr.put(o);
                }
            }
        }
        return arr;
    }

    @PluginMethod
    public void echo(PluginCall call) {
        String text = call.getString("text", "");
        JSObject ret = new JSObject();
        ret.put("text", "手機原生層收到：" + text);
        ret.put("native", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void diagnose(PluginCall call) {
        JSObject ret = new JSObject();
        ActivityManager.MemoryInfo mi = new ActivityManager.MemoryInfo();
        ActivityManager am = (ActivityManager) getContext().getSystemService(Context.ACTIVITY_SERVICE);
        if (am != null) {
            am.getMemoryInfo(mi);
            ret.put("totalMemMb", mi.totalMem / (1024 * 1024));
            ret.put("availMemMb", mi.availMem / (1024 * 1024));
        } else {
            ret.put("totalMemMb", 0);
            ret.put("availMemMb", 0);
        }
        ret.put("platform", "Android");
        ret.put("osVersion", Build.VERSION.RELEASE + "（API " + Build.VERSION.SDK_INT + "）");
        ret.put("deviceModel", Build.MANUFACTURER + " " + Build.MODEL);
        ret.put("cores", Runtime.getRuntime().availableProcessors());

        boolean available = false;
        String version = "未安裝";
        try {
            Class<?> cls = Class.forName("org.tensorflow.lite.Interpreter");
            available = cls != null;
            String pkg = cls.getPackage() != null ? cls.getPackage().getName() : "";
            version = pkg.isEmpty() ? "已載入" : pkg;
        } catch (Throwable ignored) {
            available = false;
        }
        ret.put("litertAvailable", available);
        ret.put("litertVersion", version);

        long totalGb = mi.totalMem / (1024L * 1024L * 1024L);
        String message;
        if (!available) {
            message = "原生推論引擎還沒裝進這個版本。";
        } else if (totalGb >= 12) {
            message = "這台可以跑較大的地端模型，生圖這類要幾分鐘一張。";
        } else {
            message = "這台適合跑小模型（去背、認圖）；生圖生影片會很吃力。";
        }
        ret.put("message", message);
        call.resolve(ret);
    }

    /** 列出所有模型在這台手機上的狀態。 */
    @PluginMethod
    public void listModels(PluginCall call) {
        cleanupRetiredModels();
        JSArray arr = new JSArray();
        for (ModelDef m : MODELS) {
            JSObject o = new JSObject();
            o.put("id", m.id);
            o.put("name", m.name);
            o.put("kind", m.kind);
            o.put("bytes", m.bytes);
            o.put("hasSource", !m.url.isEmpty());
            File f = new File(modelDir(), m.fileName.isEmpty() ? "__none__" : m.fileName);
            boolean downloaded = !m.fileName.isEmpty() && f.exists() && f.length() > 0;
            o.put("downloaded", downloaded);
            o.put("downloadedBytes", downloaded ? f.length() : 0);
            o.put("missingBytes", downloaded ? 0L : m.bytes);
            o.put("version", remoteVersion(m.id));
            o.put("installedVersion", installedVersion(m.id));
            arr.put(o);
        }
        for (BundleDef b : BUNDLES) {
            JSObject o = new JSObject();
            o.put("id", b.id);
            o.put("name", b.name);
            o.put("kind", b.kind);
            o.put("bytes", b.totalBytes());
            o.put("hasSource", true);
            boolean all = true;
            long got = 0;
            long missing = 0;
            if (b.unzip) {
                // 解壓型的模型：看解開後的關鍵檔案在不在，zip 本身下載完就刪掉
                File dec = new File(new File(modelDir(), b.id), "decoder.int8.onnx");
                boolean done = dec.exists() && dec.length() > 100L * 1024 * 1024;
                all = done;
                got = done ? b.totalBytes() : 0;
                missing = done ? 0L : b.totalBytes();
            } else {
                for (FileDef f : b.files) {
                    File file = new File(modelDir(), f.name);
                    long len = file.exists() ? file.length() : 0;
                    got += len;
                    if (len <= 0) {
                        all = false;
                        // 共用檔（umt5、VAE）已經在手機裡就不算要再下載的空間
                        missing += f.bytes;
                    }
                }
            }
            o.put("downloaded", all);
            o.put("downloadedBytes", got);
            o.put("missingBytes", missing);
            o.put("version", remoteVersion(b.id));
            o.put("installedVersion", installedVersion(b.id));
            arr.put(o);
        }
        JSObject ret = new JSObject();
        ret.put("models", arr);
        call.resolve(ret);
    }

    private BundleDef findBundle(String id) {
        for (BundleDef b : BUNDLES) if (b.id.equals(id)) return b;
        return null;
    }

    /** 生成好的影片放這裡：App 私有檔案區的 videos/，可以直接播放或分享出去。 */
    private File videoDir() {
        File dir = new File(getContext().getFilesDir(), "videos");
        if (!dir.exists()) dir.mkdirs();
        return dir;
    }

    /**
     * 後端失敗時的接續順序：NPU → Vulkan → CPU，其餘直接退 CPU。
     * 引擎的錯誤字串常常看不出是後端問題（例如「prompt encoding failed」），
     * 慢慢跑總比直接失敗好。NPU 的 SIGSEGV 會直接把程序帶走、來不及退，
     * 那種情況重開後看崩潰摘要。
     */
    private static String[] fallbackChain(String backend) {
        if ("cpu".equals(backend)) return new String[] {"cpu"};
        if (backend.startsWith("HTP0")) return new String[] {backend, "vulkan0,te=cpu", "cpu"};
        return new String[] {backend, "cpu"};
    }

    /** 退回後要跟使用者講清楚最後是哪個後端跑完的。 */
    private static String fallbackMessage(String usedBackend) {
        if ("cpu".equals(usedBackend)) return "這個運算後端跑不動這顆模型，已改用 CPU 完成";
        if (usedBackend.startsWith("vulkan")) return "NPU 跑不動這顆模型，已改用 GPU（Vulkan）完成";
        return "已改用 " + usedBackend + " 完成";
    }

    /** 生影片結束（成功／失敗／取消）都通知網頁，切頁回來也能收掉「生成中」狀態 */
    private void emitVideoDone(String kind, boolean ok, String message, String path, String name,
                               double seconds, String backend, JSObject phaseMs, boolean cancelled) {
        try {
            JSObject o = new JSObject();
            o.put("kind", kind);
            o.put("ok", ok);
            o.put("cancelled", cancelled);
            o.put("message", message == null ? "" : message);
            if (path != null) o.put("path", path);
            if (name != null) o.put("name", name);
            o.put("seconds", seconds);
            o.put("backend", backend == null ? "" : backend);
            if (phaseMs != null) o.put("phaseMs", phaseMs);
            notifyListeners("videoDone", o);
        } catch (Throwable ignored) {
        }
    }

    /**
     * 用 Wan 2.1 T2V 1.3B 生一支影片。
     *
     * 生成要幾分鐘到幾十分鐘，這段時間有一支前景服務撐著，通知列看得到進度；
     * 每 500 毫秒回一次 videoProgress 事件（階段、步數、百分比）。
     * 先走 Vulkan，若引擎回報的錯誤跟後端有關，自動用 CPU 再試一次。
     */
    @PluginMethod
    public void generateVideo(final PluginCall call) {
        final String prompt = call.getString("prompt", "").trim();
        if (prompt.isEmpty()) {
            call.reject("請先輸入想生成的畫面");
            return;
        }
        if (SdVideoEngine.isBusy()) {
            call.reject("已經有一支影片在生成了");
            return;
        }
        final String negative = call.getString("negative", "");
        final int width = call.getInt("width", 832);
        final int height = call.getInt("height", 480);
        final int frames = call.getInt("frames", 81);
        final int fps = call.getInt("fps", 16);
        final int steps = call.getInt("steps", 30);
        Double cfgRaw = call.getDouble("cfg");
        final float cfg = cfgRaw == null ? 6.0f : cfgRaw.floatValue();
        Long seedRaw = call.getLong("seed");
        final long seed = seedRaw == null ? -1L : seedRaw;
        // 文字編碼器（T5）留在 CPU、去噪與解碼走 GPU。
        // 手機的 Vulkan 驅動在 T5 那一關常算出空結果（錯誤就長成「prompt encoding failed」），
        // 而 T5 只跑一次、放 CPU 慢不了多少；影片的絕大多數時間在去噪，那裡才需要 GPU。
        final String backend = call.getString("backend", "vulkan0,te=cpu");
        // flash attention 的模組指定（例："auto,te=off"）：留空就用預設全開。
        // NPU 相容性測試用，平常不用帶。
        final String attnMode = call.getString("attn", "");
        // NPU 診斷用的引擎環境變數（GGML_HEXAGON_*），例如 MBUF、RT_REPACK；
        // 後面再接上文字編碼磁碟快取（SD_COND_CACHE_*）。
        final String envSpec = call.getString("env", "") + condCacheEnv("wan-t2v-umt5");
        // 後端對照時要測「這個後端本身」，不能自動退回，否則會把 CPU 的成績記在它頭上。
        final boolean allowFallback = call.getBoolean("fallback", true);
        // CPU 執行緒數：設定頁可指定 4／6／8；沒指定就用核心數的一半
        final int threadsReq = call.getInt("threads", 0);
        final int threads = threadsReq > 0
                ? Math.min(8, Math.max(2, threadsReq))
                : Math.max(2, Runtime.getRuntime().availableProcessors() / 2);
        final File out = new File(videoDir(), "wan-" + System.currentTimeMillis() + ".mp4");

        // 引擎與崩潰紀錄寫在 App 的資料夾裡：NPU 出錯時是原生層直接掛掉，
        // 畫面上來不及顯示，只能靠這份紀錄知道停在哪。
        SdVideoEngine.setLogDir(getContext().getFilesDir().getAbsolutePath());
        SdVideoEngine.logLine(videoEnvInfo(backend, attnMode, width, height, frames, fps, steps, cfg, seed)
                + "\nnpuEnv=" + (envSpec.isEmpty() ? "(default)" : envSpec));
        releaseOthers("");
        VideoGenService.start(getContext(), "正在生影片 · Wan 2.1");
        videoStartedAt = System.currentTimeMillis();
        resetPhases();
        videoLogReset();
        call.setKeepAlive(true);
        new Thread(() -> {
            try {
                final long[] lastPush = {0};
                SdVideoEngine.Result r = SdVideoEngine.generate(
                        modelDir(), out, prompt, negative,
                        width, height, frames, fps, steps, cfg, seed, backend, attnMode, threads,
                        (stage, step, total) -> pushVideoProgress(lastPush, stage, step, total),
                        SdVideoEngine.DIFFUSION_FILE, null, 0, 0, 1.0f, false, envSpec);

                // 後端失敗時的接續順序：NPU → Vulkan → CPU（見 fallbackChain）。
                // 後端對照（allowFallback=false）不退回，才看得出這個後端真正的結果。
                // 只有使用者自己取消才不重試；NPU 的 SIGSEGV 來不及退，重開後看崩潰摘要。
                final String[] chain = allowFallback ? fallbackChain(backend) : new String[] {backend};
                String usedBackend = chain[0];
                for (int i = 1; i < chain.length && !r.ok && !"已取消".equals(r.message); i++) {
                    usedBackend = chain[i];
                    SdVideoEngine.logLine("後端 " + chain[i - 1] + " 失敗：" + r.message + "，改用 " + chain[i]);
                    r = SdVideoEngine.generate(
                            modelDir(), out, prompt, negative,
                            width, height, frames, fps, steps, cfg, seed, chain[i], attnMode, threads,
                            (stage, step, total) -> pushVideoProgress(lastPush, stage, step, total),
                            SdVideoEngine.DIFFUSION_FILE, null, 0, 0, 1.0f, false, envSpec);
                }
                if (!r.ok) {
                    boolean cancelled = "已取消".equals(r.message);
                    SdVideoEngine.logLine("-- pipeline: failed: " + r.message + " --");
                    videoLogFinish((cancelled ? "已停止：" : "失敗：") + r.message);
                    emitVideoDone("video", false, r.message, null, null, 0, usedBackend, phaseSummary(), cancelled);
                    call.reject(cancelled ? "已取消" : "生成失敗：" + r.message);
                    return;
                }
                final boolean usedFallback = !chain[0].equals(usedBackend);
                JSObject phase = phaseSummary();
                JSObject ret = new JSObject();
                ret.put("ok", true);
                ret.put("path", out.getAbsolutePath());
                ret.put("name", out.getName());
                ret.put("seconds", r.seconds);
                ret.put("cpuFallback", usedFallback);
                ret.put("backend", usedBackend);
                ret.put("phaseMs", phase);
                ret.put("message", usedFallback ? fallbackMessage(usedBackend) : r.message);
                emitVideoDone("video", true, usedFallback ? fallbackMessage(usedBackend) : r.message,
                        out.getAbsolutePath(), out.getName(), r.seconds, usedBackend, phase, false);
                call.resolve(ret);
                videoLogFinish("完成");
            } catch (Throwable e) {
                String msg = e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage();
                SdVideoEngine.logLine("-- pipeline: java exception: " + msg + " --");
                videoLogFinish("失敗：" + msg);
                emitVideoDone("video", false, msg, null, null, 0, backend, phaseSummary(), false);
                call.reject("生成失敗：" + msg);
            } finally {
                VideoGenService.stop(getContext());
            }
        }, "wan-video").start();
    }

    /**
     * 圖片動畫：拿一張圖（封面、照片）當第一幀，讓畫面微動成 4～8 秒的影片。
     *
     * 走 Wan2.1 VACE 1.3B，沿用生影片的 umt5 與 VAE；
     * motion 三檔只是提示詞與動作強度不同：subtle（微動）、push（微動＋推近）、strong（明顯動作）。
     */
    @PluginMethod
    public void generateImageVideo(final PluginCall call) {
        final String imageBase64 = call.getString("imageBase64", "");
        if (imageBase64 == null || imageBase64.isEmpty()) {
            call.reject("請先選一張圖片");
            return;
        }
        if (SdVideoEngine.isBusy()) {
            call.reject("已經有一支影片在生成了");
            return;
        }
        final int width = Math.max(64, call.getInt("width", 480));
        final int height = Math.max(64, call.getInt("height", 480));
        final int fps = Math.max(4, call.getInt("fps", 16));
        final double seconds = call.getDouble("seconds") == null ? 4.0 : call.getDouble("seconds");
        // Wan 的 VAE 在時間軸壓 4 倍，幀數必須是 4 的倍數加 1（65、81、97…），
        // 不然最後幾幀對不齊，會漏幀或整支算錯。
        final int frames = Math.min(121, 1 + 4 * Math.max(2, Math.round((float) seconds * fps / 4f)));
        final int steps = Math.max(4, call.getInt("steps", 20));
        final String motion = call.getString("motion", "subtle");
        final float cfg = 5.5f;
        final long seed = -1L;
        final String backend = call.getString("backend", "vulkan0,te=cpu");
        final String attnMode = call.getString("attn", "");
        final String envSpec = call.getString("env", "") + condCacheEnv("wan-vace-umt5");
        final boolean allowFallback = call.getBoolean("fallback", true);
        final float vaceStrength = "strong".equals(motion) ? 0.75f : "push".equals(motion) ? 0.88f : 1.0f;
        final boolean loop = call.getBoolean("loop", true);
        // 你打的字是畫面描述；後面再接上這一檔動靜的動作提示，兩者一起用。
        final String userPrompt = call.getString("prompt", "").trim();
        final String prompt = userPrompt.isEmpty() ? motionPrompt(motion) : userPrompt + ", " + motionPrompt(motion);
        // CPU 執行緒數：設定頁可指定 4／6／8；沒指定就用核心數的一半
        final int threadsReq = call.getInt("threads", 0);
        final int threads = threadsReq > 0
                ? Math.min(8, Math.max(2, threadsReq))
                : Math.max(2, Runtime.getRuntime().availableProcessors() / 2);
        final File out = new File(videoDir(), "anim-" + System.currentTimeMillis() + ".mp4");

        // 先把圖解碼、裁成生成尺寸，再交給引擎；解碼失敗就不必開執行緒了。
        final byte[] rgb;
        try {
            rgb = decodePlanarRgb(imageBase64, width, height);
        } catch (Throwable e) {
            call.reject("讀不到這張圖片：" + (e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage()));
            return;
        }
        if (rgb == null) {
            call.reject("這張圖片解不開，換一張試試");
            return;
        }

        SdVideoEngine.setLogDir(getContext().getFilesDir().getAbsolutePath());
        SdVideoEngine.logLine(videoEnvInfo(backend, attnMode, width, height, frames, fps, steps, cfg, seed)
                + "\nmode=image_to_video motion=" + motion + " vaceStrength=" + vaceStrength
                + "\nnpuEnv=" + (envSpec.isEmpty() ? "(default)" : envSpec));
        releaseOthers("");
        VideoGenService.start(getContext(), "正在生圖片動畫 · VACE");
        videoStartedAt = System.currentTimeMillis();
        resetPhases();
        videoLogReset();
        call.setKeepAlive(true);
        new Thread(() -> {
            try {
                final long[] lastPush = {0};
                SdVideoEngine.Result r = SdVideoEngine.generate(
                        modelDir(), out, prompt, IMAGE_VIDEO_NEGATIVE,
                        width, height, frames, fps, steps, cfg, seed, backend, attnMode, threads,
                        (stage, step, total) -> pushVideoProgress(lastPush, stage, step, total),
                        SdVideoEngine.VACE_FILE, rgb, width, height, vaceStrength, loop, envSpec);

                // 跟生影片一樣：NPU → Vulkan → CPU 依序重試（allowFallback=false 時不退回）。
                final String[] chain = allowFallback ? fallbackChain(backend) : new String[] {backend};
                String usedBackend = chain[0];
                for (int i = 1; i < chain.length && !r.ok && !"已取消".equals(r.message); i++) {
                    usedBackend = chain[i];
                    SdVideoEngine.logLine("後端 " + chain[i - 1] + " 失敗：" + r.message + "，改用 " + chain[i]);
                    r = SdVideoEngine.generate(
                            modelDir(), out, prompt, IMAGE_VIDEO_NEGATIVE,
                            width, height, frames, fps, steps, cfg, seed, chain[i], attnMode, threads,
                            (stage, step, total) -> pushVideoProgress(lastPush, stage, step, total),
                            SdVideoEngine.VACE_FILE, rgb, width, height, vaceStrength, loop, envSpec);
                }
                if (!r.ok) {
                    boolean cancelled = "已取消".equals(r.message);
                    SdVideoEngine.logLine("-- pipeline: failed: " + r.message + " --");
                    videoLogFinish((cancelled ? "已停止：" : "失敗：") + r.message);
                    emitVideoDone("anim", false, r.message, null, null, 0, usedBackend, phaseSummary(), cancelled);
                    call.reject(cancelled ? "已取消" : "生成失敗：" + r.message);
                    return;
                }
                final boolean usedFallback = !chain[0].equals(usedBackend);
                JSObject phase = phaseSummary();
                JSObject ret = new JSObject();
                ret.put("ok", true);
                ret.put("path", out.getAbsolutePath());
                ret.put("name", out.getName());
                ret.put("seconds", r.seconds);
                ret.put("cpuFallback", usedFallback);
                ret.put("backend", usedBackend);
                ret.put("phaseMs", phase);
                ret.put("message", usedFallback ? fallbackMessage(usedBackend) : r.message);
                emitVideoDone("anim", true, usedFallback ? fallbackMessage(usedBackend) : r.message,
                        out.getAbsolutePath(), out.getName(), r.seconds, usedBackend, phase, false);
                call.resolve(ret);
                videoLogFinish("完成");
            } catch (Throwable e) {
                String msg = e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage();
                SdVideoEngine.logLine("-- pipeline: java exception: " + msg + " --");
                videoLogFinish("失敗：" + msg);
                emitVideoDone("anim", false, msg, null, null, 0, backend, phaseSummary(), false);
                call.reject("生成失敗：" + msg);
            } finally {
                VideoGenService.stop(getContext());
            }
        }, "cover-video").start();
    }

    /** 圖片動畫的負面提示：不要扭曲、閃爍或改變主體。 */
    private static final String IMAGE_VIDEO_NEGATIVE =
            "blurry, distorted, deformed, flickering, warping, morphing faces, watermark, text changes";

    /** 三檔動靜的提示詞。 */
    private static String motionPrompt(String motion) {
        if ("push".equals(motion)) {
            return "subtle natural motion, hair gently swaying in the breeze, light rain falling, "
                    + "clouds drifting slowly, soft light moving, slow cinematic dolly-in, "
                    + "subject stays the same, smooth motion, album cover art, high quality";
        }
        if ("strong".equals(motion)) {
            return "lively natural motion, hair blowing in the wind, rain pouring down, "
                    + "clouds rolling across the sky, cars driving past with moving lights, "
                    + "cinematic motion, album cover art, high quality";
        }
        return "subtle natural motion, hair gently swaying in the breeze, light rain falling, "
                + "clouds drifting slowly, car headlights glowing, camera static, "
                + "subject stays the same, smooth motion, album cover art, high quality";
    }

    /** 把圖解碼、等比放大後置中裁成目標尺寸，回傳平面排列的 RGB（R 平面、G 平面、B 平面）。 */
    private static byte[] decodePlanarRgb(String base64, int width, int height) {
        String data = base64;
        int comma = data.indexOf(',');
        if (comma >= 0) data = data.substring(comma + 1);
        byte[] bytes = Base64.decode(data, Base64.DEFAULT);
        Bitmap src = BitmapFactory.decodeByteArray(bytes, 0, bytes.length);
        if (src == null) return null;
        float scale = Math.max((float) width / src.getWidth(), (float) height / src.getHeight());
        int sw = Math.max(width, Math.round(src.getWidth() * scale));
        int sh = Math.max(height, Math.round(src.getHeight() * scale));
        Bitmap scaled = Bitmap.createScaledBitmap(src, sw, sh, true);
        int x = (sw - width) / 2;
        int y = (sh - height) / 2;
        Bitmap crop = Bitmap.createBitmap(scaled, x, y, width, height);
        int[] px = new int[width * height];
        crop.getPixels(px, 0, width, 0, 0, width, height);
        int plane = width * height;
        byte[] rgb = new byte[plane * 3];
        for (int i = 0; i < px.length; i++) {
            int c = px[i];
            rgb[i] = (byte) ((c >> 16) & 0xFF);
            rgb[plane + i] = (byte) ((c >> 8) & 0xFF);
            rgb[plane * 2 + i] = (byte) (c & 0xFF);
        }
        if (crop != scaled) crop.recycle();
        if (scaled != src) scaled.recycle();
        src.recycle();
        return rgb;
    }

    /** 上次生影片是不是在原生層崩潰；有紀錄就回傳內容，沒有回空字串。 */
    @PluginMethod
    public void videoCrashLog(PluginCall call) {
        String text = SdVideoEngine.readCrashLog(getContext().getFilesDir().getAbsolutePath());
        JSObject ret = new JSObject();
        ret.put("text", text == null ? "" : text);
        call.resolve(ret);
    }

    /** 引擎紀錄尾段（生成中、中斷或失敗都能看）：包含心跳、每一步、記憶體與錯誤。 */
    @PluginMethod
    public void videoEngineLog(PluginCall call) {
        int max = call.getInt("maxBytes", 65536);
        String text = SdVideoEngine.readEngineLog(getContext().getFilesDir().getAbsolutePath(), max);
        JSObject ret = new JSObject();
        ret.put("text", text == null ? "" : text);
        call.resolve(ret);
    }

    /** 清空生影片的引擎紀錄與原生崩潰紀錄。 */
    @PluginMethod
    public void videoClearLogs(PluginCall call) {
        SdVideoEngine.clearLogs(getContext().getFilesDir().getAbsolutePath());
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    /** 上次生影片的中繼狀態：正在跑、開始時間、最後階段與步數（重開 App 時判斷是不是中斷）。 */
    @PluginMethod
    public void videoRunState(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("busy", SdVideoEngine.isBusy());
        ret.put("startedAt", videoStartedAt);
        ret.put("stage", videoLastStage);
        ret.put("step", videoLastStep);
        ret.put("run", videoRunTitle);
        call.resolve(ret);
    }

    /** 生成進度：最多每 400 毫秒推一次，編碼階段每一幀都推（那時很快）。 */
    /** 這次生成開始的時間：狀態訊息加上「已跑」時間，階段沒變也看得出還活著 */
    private volatile long videoStartedAt = 0;

    // 各階段累計毫秒（載入模型、收尾、去噪、影片編碼、文字編碼、VAE 解碼）：
    // 優化前後要比的就是這幾個數字，才知道快在哪裡。
    private volatile long phaseLoadMs = 0, phasePrepMs = 0, phaseSampleMs = 0, phaseEncodeMs = 0;
    private volatile long phaseTextMs = 0, phaseVaeMs = 0;
    private volatile int lastPhaseStage = -1;
    private volatile long lastPhaseAt = 0;

    private void resetPhases() {
        phaseLoadMs = 0;
        phasePrepMs = 0;
        phaseSampleMs = 0;
        phaseEncodeMs = 0;
        phaseTextMs = 0;
        phaseVaeMs = 0;
        lastPhaseStage = -1;
        lastPhaseAt = 0;
    }

    /** 進度事件換階段時，把上一段花的時間累積起來。 */
    private void trackPhase(int stage) {
        final long now = System.currentTimeMillis();
        if (stage == lastPhaseStage) return;
        if (lastPhaseAt > 0) {
            final long d = now - lastPhaseAt;
            switch (lastPhaseStage) {
                case 1: phaseLoadMs += d; break;
                case 2: phaseSampleMs += d; break;
                case 3: phasePrepMs += d; break;
                case 4: phaseEncodeMs += d; break;
                case 5: phaseTextMs += d; break;
                case 6: phaseVaeMs += d; break;
                default: break;
            }
        }
        lastPhaseStage = stage;
        lastPhaseAt = now;
    }

    /** 各階段秒數，回給前端寫進影片紀錄。用 JSObject 裝，put 不會丟 JSONException。 */
    private JSObject phaseSummary() {
        final long tail = lastPhaseAt > 0 ? System.currentTimeMillis() - lastPhaseAt : 0;
        JSObject o = new JSObject();
        o.put("load", (phaseLoadMs + (lastPhaseStage == 1 ? tail : 0)) / 1000);
        o.put("prep", (phasePrepMs + (lastPhaseStage == 3 ? tail : 0)) / 1000);
        o.put("sample", (phaseSampleMs + (lastPhaseStage == 2 ? tail : 0)) / 1000);
        o.put("encode", (phaseEncodeMs + (lastPhaseStage == 4 ? tail : 0)) / 1000);
        o.put("text", (phaseTextMs + (lastPhaseStage == 5 ? tail : 0)) / 1000);
        o.put("vae", (phaseVaeMs + (lastPhaseStage == 6 ? tail : 0)) / 1000);
        return o;
    }

    private static String elapsedText(long ms) {
        long s = Math.max(0, ms / 1000);
        return (s / 60) + ":" + (s % 60 < 10 ? "0" : "") + (s % 60);
    }

    private volatile int videoLastStage = -1;
    private volatile int videoLastStep = -1;
    private volatile long videoLastHb = 0;
    private volatile String videoRunTitle = "";

    private void videoLogReset() {
        videoLastStage = -1;
        videoLastStep = -1;
        videoLastHb = 0;
        videoRunTitle = "run-" + System.currentTimeMillis();
        SdVideoEngine.logLine("-- pipeline: java run " + videoRunTitle + " --");
    }

    private void videoLogFinish(String why) {
        SdVideoEngine.logLine("-- pipeline: java finish " + videoRunTitle + " " + why + " --");
    }

    private String videoMemSummary() {
        long availMb = 0, lowMb = 0, totalMb = 0;
        boolean low = false;
        try {
            ActivityManager am = (ActivityManager) getContext().getSystemService(Context.ACTIVITY_SERVICE);
            if (am != null) {
                ActivityManager.MemoryInfo mi = new ActivityManager.MemoryInfo();
                am.getMemoryInfo(mi);
                totalMb = mi.totalMem / (1024 * 1024);
                availMb = mi.availMem / (1024 * 1024);
                lowMb = mi.threshold / (1024 * 1024);
                low = mi.lowMemory;
            }
        } catch (Throwable ignored) {
        }
        long pssKb = 0;
        try { pssKb = android.os.Debug.getPss(); } catch (Throwable ignored) {}
        Runtime rt = Runtime.getRuntime();
        return "availMb=" + availMb + " totalMb=" + totalMb + " lowThresholdMb=" + lowMb
                + " lowMemory=" + low + " appPssMb=" + (pssKb / 1024)
                + " javaUsedMb=" + ((rt.totalMemory() - rt.freeMemory()) / (1024 * 1024));
    }

    private void videoLogProgress(int stage, int step, int total) {
        final long now = System.currentTimeMillis();
        final long elapsed = videoStartedAt > 0 ? now - videoStartedAt : 0;
        if (stage != videoLastStage || step != videoLastStep) {
            final boolean stepDone = stage == 2 && step != videoLastStep;
            videoLastStage = stage;
            videoLastStep = step;
            if (stepDone || stage != 2) {
                SdVideoEngine.logLine("-- progress stage=" + stage + " step=" + step + "/" + total
                        + " elapsed=" + elapsedText(elapsed) + " " + videoMemSummary() + " --");
                videoLastHb = now;
            }
        }
        if (videoLastHb == 0 || now - videoLastHb >= 10000) {
            videoLastHb = now;
            SdVideoEngine.logLine("-- heartbeat stage=" + stage + " step=" + step + "/" + total
                    + " elapsed=" + elapsedText(elapsed) + " " + videoMemSummary() + " --");
        }
    }

    private void pushVideoProgress(long[] lastPush, int stage, int step, int total) {
        long now = System.currentTimeMillis();
        trackPhase(stage);
        try { videoLogProgress(stage, step, total); } catch (Throwable ignored) {}
        if (now - lastPush[0] < 400 && stage != 4) return;
        lastPush[0] = now;
        int pct = total > 0 ? Math.min(100, (int) (step * 100L / total)) : 0;
        long elapsed = videoStartedAt > 0 ? now - videoStartedAt : 0;
        JSObject p = new JSObject();
        p.put("stage", stage);
        p.put("step", step);
        p.put("total", total);
        p.put("percent", pct);
        p.put("elapsed", elapsed);
        notifyListeners("videoProgress", p);
        String text;
        switch (stage) {
            case 1:
                // 模型讀完之後引擎在編碼提示詞、準備第一輪去噪，這段沒有步數可報
                text = pct >= 100 ? "準備第一輪去噪（提示詞編碼中）" : "讀取模型 " + pct + "%";
                break;
            case 2: text = "去噪 " + step + " / " + total + " 步"; break;
            case 3: text = "收尾中"; break;
            case 4: text = "編碼 " + step + " / " + total + " 幀"; break;
            case 5: text = "提示詞編碼中"; break;
            case 6: text = "VAE 解碼中"; break;
            default: text = "準備中"; break;
        }
        // 通知列也帶上已跑時間：同樣的階段文字每幾秒會變一次，不會像卡住
        VideoGenService.update(getContext(), text + " · 已跑 " + elapsedText(elapsed), pct);
    }

    /**
     * 文字編碼磁碟快取的環境變數：同一組提示詞第二次起直接讀上次算好的結果。
     * 目錄放 App 私有空間（換 App 版本不會被清），身分帶模型種類，換模型不會誤用。
     */
    private String condCacheEnv(String modelId) {
        File dir = new File(getContext().getFilesDir(), "cond-cache");
        // 目錄建不起來就讓引擎自己判斷（它會看到空字串就不啟用）
        if (!dir.isDirectory()) dir.mkdirs();
        return ";SD_COND_CACHE_DIR=" + dir.getAbsolutePath() + ";SD_COND_CACHE_ID=" + modelId;
    }

    /** 生影片前把這台裝置與這一輪的設定寫進引擎紀錄，崩潰時看得到跑在什麼條件下。 */
    private String videoEnvInfo(String backend, String attnMode,
                                int width, int height, int frames, int fps,
                                int steps, float cfg, long seed) {
        String soc;
        try {
            // SOC_MODEL 是 Android 12 才有的欄位
            soc = Build.VERSION.SDK_INT >= 31 && Build.SOC_MODEL != null ? Build.SOC_MODEL : "";
        } catch (Throwable t) {
            soc = "";
        }
        long totalMb = 0, availMb = 0, lowMb = 0;
        boolean lowMemory = false;
        try {
            ActivityManager am = (ActivityManager) getContext().getSystemService(Context.ACTIVITY_SERVICE);
            if (am != null) {
                ActivityManager.MemoryInfo mi = new ActivityManager.MemoryInfo();
                am.getMemoryInfo(mi);
                totalMb = mi.totalMem / (1024 * 1024);
                availMb = mi.availMem / (1024 * 1024);
                lowMb = mi.threshold / (1024 * 1024);
                lowMemory = mi.lowMemory;
            }
        } catch (Throwable t) {
            // 拿不到記憶體資訊不影響生成
        }
        Runtime rt = Runtime.getRuntime();
        String abi = Build.SUPPORTED_ABIS.length > 0 ? Build.SUPPORTED_ABIS[0] : "";
        return "== env ==\n"
                + "device=" + Build.MANUFACTURER + " " + Build.MODEL + "\n"
                + "board=" + Build.BOARD + " hardware=" + Build.HARDWARE + " soc=" + soc + "\n"
                + "android=" + Build.VERSION.RELEASE + " (sdk " + Build.VERSION.SDK_INT + ") abi=" + abi + "\n"
                + "cores=" + rt.availableProcessors() + " javaHeapMaxMb=" + rt.maxMemory() / (1024 * 1024) + "\n"
                + "mem totalMb=" + totalMb + " availMb=" + availMb + " lowThresholdMb=" + lowMb
                + " lowMemory=" + lowMemory + "\n"
                + "backend=" + backend + " attn=" + (attnMode.isEmpty() ? "(default)" : attnMode) + "\n"
                + "size=" + width + "x" + height + " frames=" + frames + " fps=" + fps
                + " steps=" + steps + " cfg=" + cfg + " seed=" + seed
                + "\n== env end ==";
    }

    /** 這個錯誤是不是「這台 GPU 跑不動」那類，值得換 CPU 再試一次。 */
    private static boolean looksLikeBackendFailure(String message) {
        if (message == null) return false;
        String m = message.toLowerCase();
        return m.contains("vulkan") || m.contains("backend") || m.contains("device")
                || m.contains("gpu") || m.contains("buffer");
    }

    /** 停止正在跑的生成：引擎在下一個檢查點收手，已算好的部分不會存檔。 */
    @PluginMethod
    public void cancelVideo(final PluginCall call) {
        SdVideoEngine.cancel();
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    /** 現在有沒有影片在生成（App 重開或切回來時對狀態用）。 */
    @PluginMethod
    public void videoStatus(final PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("busy", SdVideoEngine.isBusy());
        call.resolve(ret);
    }

    @PluginMethod
    public void downloadModel(final PluginCall call) {
        final String id = call.getString("id", "");
        synchronized (LocalModelPlugin.class) {
            if (downloadRunning) {
                call.reject("已經有一個模型在下載中，請等它下載完成或到「地端模型」頁按停止");
                return;
            }
            downloadRunning = true;
        }
        cancelDownload = false;
        lastProgress = null;
        final String label = id;
        DownloadService.start(getContext(), label);
        new Thread(new Runnable() {
            @Override
            public void run() {
                long grand = 0;
                try {
                    // 先抓一次最新清單，才知道這版要抓哪些檔（網路在背景執行緒上跑）
                    remoteModels(true);
                    BundleDef bundle = bundleFor(id);
                    if (bundle == null) {
                        call.reject("找不到這個模型");
                        return;
                    }
                    DownloadService.start(getContext(), bundle.name);
                    List<FileDef> files = Arrays.asList(bundle.files);
                    for (FileDef f : files) {
                        if (f.url == null || f.url.isEmpty()) {
                            call.reject("這個模型還沒接上下載來源");
                            return;
                        }
                    }
                    final int version = remoteVersion(id);
                    final long declaredTotal = sumBytes(files);
                    for (FileDef f : files) {
                        if (cancelDownload) {
                            call.reject("已停止下載");
                            return;
                        }
                        File out = new File(modelDir(), f.name);
                        if (out.exists() && (f.bytes <= 0 || out.length() == f.bytes)) {
                            grand += out.length();
                            continue;
                        }
                        if (out.exists() && f.bytes > 0 && out.length() != f.bytes) {
                            out.delete();
                        }
                        // 下載前先確認手機空間夠（還要留一點餘裕給解壓與系統暫存）
                        long spaceNeed = 0;
                        for (FileDef sf : files) {
                            File so = new File(modelDir(), sf.name);
                            boolean done = so.exists() && (sf.bytes <= 0 || so.length() == sf.bytes);
                            if (!done && sf.bytes > 0) spaceNeed += sf.bytes;
                        }
                        if (bundle.unzip) spaceNeed = declaredTotal; // 下載完還要解壓一份
                        long free = freeCacheBytes();
                        if (free >= 0 && spaceNeed > 0 && free < spaceNeed + 60L * 1024 * 1024) {
                            call.reject("手機空間不足：這個模型還需要約 " + mbText(spaceNeed) + "，目前只剩 " + mbText(free)
                                    + "。請先到「地端模型」頁清掉不用的模型，或清理手機空間後再下載。");
                            return;
                        }
                        long got = downloadFileWithRetry(call, id, f, grand, declaredTotal);
                        if (got < 0) return; // 錯誤或取消，訊息已回給前端
                        grand += got;
                    }
                    if (bundle.unzip) {
                        JSObject p = new JSObject();
                        p.put("id", id);
                        p.put("file", bundle.files[0].name);
                        p.put("percent", 99);
                        p.put("doneBytes", declaredTotal);
                        p.put("totalBytes", declaredTotal);
                        emitModelProgress(p);
                        unzipBundle(bundle);
                    }
                    setInstalledVersion(id, version);
                    // 本機生圖換成 fp16 權重：新的下載完就把 int8 時期的舊檔刪掉
                    if ("iris".equals(id)) deleteLegacyIrisFiles();
                    JSObject ret = new JSObject();
                    ret.put("ok", true);
                    ret.put("bytes", grand);
                    ret.put("version", version);
                    call.resolve(ret);
                } catch (Throwable e) {
                    if (cancelDownload) {
                        call.reject("已停止下載");
                    } else if (isNoSpace(e)) {
                        call.reject("手機空間不足：下載存不進去，請清理空間後再試。");
                    } else {
                        call.reject("下載失敗：" + (e.getMessage() == null ? "未知錯誤" : e.getMessage()));
                    }
                } finally {
                    DownloadService.stop(getContext());
                    downloadRunning = false;
                }
            }
        }).start();
    }

    /** 把換 fp16 之後不再使用的舊模型檔清掉（見 IRIS_LEGACY_FILES）。 */
    private void deleteLegacyIrisFiles() {
        File dir = modelDir();
        for (String name : IRIS_LEGACY_FILES) {
            File f = new File(dir, name);
            if (f.exists()) f.delete();
        }
    }

    private long dirSize(File f) {
        if (f == null || !f.exists()) return 0;
        if (f.isFile()) return f.length();
        long t = 0;
        File[] kids = f.listFiles();
        if (kids != null) for (File k : kids) t += dirSize(k);
        return t;
    }

    private boolean deleteDir(File dir) {
        if (dir == null || !dir.exists()) return true;
        File[] kids = dir.listFiles();
        if (kids != null) {
            for (File k : kids) {
                if (k.isDirectory()) deleteDir(k);
                else k.delete();
            }
        }
        return dir.delete();
    }

    /** 把下載好的 zip 解到 models/<id>/，解完把 zip 刪掉，之後不再占兩份空間 */
    private void unzipBundle(BundleDef b) throws Exception {
        File zip = new File(modelDir(), b.files[0].name);
        File outDir = new File(modelDir(), b.id);
        if (!outDir.exists() && !outDir.mkdirs()) throw new Exception("建立模型資料夾失敗");
        try (java.util.zip.ZipInputStream in = new java.util.zip.ZipInputStream(
                new java.io.BufferedInputStream(new java.io.FileInputStream(zip)))) {
            java.util.zip.ZipEntry e;
            byte[] buf = new byte[65536];
            while ((e = in.getNextEntry()) != null) {
                if (cancelDownload) throw new Exception("已停止下載");
                String name = e.getName();
                if (name.contains("..")) continue;
                File out = new File(outDir, name);
                if (e.isDirectory()) {
                    out.mkdirs();
                    continue;
                }
                File parent = out.getParentFile();
                if (parent != null && !parent.exists()) parent.mkdirs();
                try (java.io.FileOutputStream fos = new java.io.FileOutputStream(out)) {
                    int n;
                    while ((n = in.read(buf)) > 0) fos.write(buf, 0, n);
                }
            }
        }
        zip.delete();
    }

    /** 同一個檔一直重試到下載完成或使用者按停止；每次重試都從斷點接續。 */
    private long downloadFileWithRetry(PluginCall call, String id, FileDef def, long baseDone, long grandTotal) {
        final int maxAttempts = 100;
        // 沒特別寫鏡像的 Hugging Face 檔案，自動用同路徑的鏡像站接手。
        // 大檔在手機網路上很容易斷，多一條路就多一次機會。
        String alt = def.altUrl;
        if ((alt == null || alt.isEmpty()) && def.url.contains("https://huggingface.co/")) {
            alt = def.url.replace("https://huggingface.co/", "https://hf-mirror.com/");
        }
        final String altUrl = alt;
        int attempt = 0;
        while (true) {
            if (cancelDownload) {
                call.reject("已停止下載");
                return -1;
            }
            // 第一次走主站，之後每次重試都換另一邊，哪邊順就從斷點接續
            boolean useMirror = attempt >= 1 && altUrl != null && !altUrl.isEmpty() && attempt % 2 == 1;
            String url = useMirror ? altUrl : def.url;
            long got;
            try {
                got = downloadOne(call, id, def, baseDone, grandTotal, url);
            } catch (Throwable t) {
                if (cancelDownload) {
                    call.reject("已停止下載");
                    return -1;
                }
                if (isNoSpace(t)) {
                    call.reject("手機空間不足：下載存不進去（已下載的部分會留著，清出空間後可以接續下載）。");
                    return -1;
                }
                if (t instanceof Exception && t.getMessage() != null && t.getMessage().contains("存不進手機")) {
                    call.reject(t.getMessage());
                    return -1;
                }
                got = -1;
            }
            if (got >= 0) return got;
            if (got == -2) return -1;      // 檔案不存在這類，重試也沒用
            if (got == -3) {
                call.reject("已停止下載");
                return -1;
            }
            attempt++;
            if (attempt >= maxAttempts) {
                call.reject("下載一直中斷（已重試 " + attempt + " 次）。請先改用 Wi-Fi，或晚一點再試。");
                return -1;
            }
            long backoff = Math.min(30000L, 2000L * (1L << Math.min(attempt - 1, 4)));
            String note = useMirror ? "主站中斷，改從鏡像站接手" : "連線中斷";
            JSObject p = new JSObject();
            p.put("id", id);
            p.put("file", def.name);
            p.put("percent", grandTotal > 0 ? (int) (baseDone * 100 / grandTotal) : -1);
            p.put("doneBytes", baseDone);
            p.put("totalBytes", grandTotal);
            p.put("retry", attempt);
            p.put("message", note + "，第 " + attempt + " 次重試（" + (backoff / 1000) + " 秒後）");
            emitModelProgress(p);
            DownloadService.update(getContext(), note + "，第 " + attempt + " 次重試", grandTotal > 0 ? (int) (baseDone * 100 / grandTotal) : -1);
            try {
                Thread.sleep(backoff);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                call.reject("已停止下載");
                return -1;
            }
        }
    }

    private static long sumBytes(List<FileDef> files) {
        long t = 0;
        for (FileDef f : files) if (f.bytes > 0) t += f.bytes;
        return t;
    }

    /**
     * 抓一個檔；回傳這次抓到的位元組數。
     * -1＝可以重試（斷線、逾時、5xx）、-2＝重試也沒用（檔案不存在）、-3＝使用者按了停止。
     */
    private long downloadOne(PluginCall call, String id, FileDef def, long baseDone, long grandTotal,
                             String url) throws Exception {
        HttpURLConnection conn = null;
        FileOutputStream fos = null;
        InputStream in = null;
        try {
            File out = new File(modelDir(), def.name);
            File tmp = new File(modelDir(), def.name + ".part");
            // 檔名可能帶子目錄（例如 weights/…、int8-source-direct-v1/…），先建好
            File outParent = out.getParentFile();
            if (outParent != null && !outParent.exists()) outParent.mkdirs();
            File tmpParent = tmp.getParentFile();
            if (tmpParent != null && !tmpParent.exists()) tmpParent.mkdirs();
            long have = tmp.exists() ? tmp.length() : 0;
            conn = (HttpURLConnection) new URL(url).openConnection();
            conn.setInstanceFollowRedirects(true);
            conn.setConnectTimeout(30000);
            // 大檔在手機網路上常常慢到幾十 KB/s；等久一點，不要一直把慢連線踢掉
            conn.setReadTimeout(90000);
            if (have > 0) conn.setRequestProperty("Range", "bytes=" + have + "-");
            conn.connect();
            int code = conn.getResponseCode();
            long total;
            boolean append;
            if (code == 206 && have > 0) {
                total = have + conn.getContentLengthLong();
                append = true;
            } else if (code >= 200 && code < 300) {
                have = 0;
                total = conn.getContentLengthLong();
                append = false;
            } else if (code == 404 || code == 403 || code == 410) {
                call.reject("下載失敗：伺服器回應 " + code + "（檔案不存在）");
                return -2;
            } else {
                return -1;
            }
            if (total <= 0 && def.bytes > 0) total = def.bytes;
            in = conn.getInputStream();
            fos = new FileOutputStream(tmp, append);
            byte[] buf = new byte[128 * 1024];
            long done = have;
            int n;
            int lastPct = -1;
            long lastPush = 0;
            long watchAt = System.currentTimeMillis();
            long watchDone = done;
            long speedDone = done;
            long speedAt = System.currentTimeMillis();
            while ((n = in.read(buf)) > 0) {
                if (cancelDownload) {
                    return -3;
                }
                fos.write(buf, 0, n);
                done += n;
                int pct = grandTotal > 0 ? (int) ((baseDone + done) * 100 / grandTotal) : -1;
                long now = System.currentTimeMillis();
                // 只有真的完全沒資料（90 秒不到 10 KB）才算卡住；慢速下載就讓它慢慢跑完
                if (now - watchAt > 90000) {
                    if (done - watchDone < 10L * 1024) {
                        fos.flush();
                        throw new java.io.IOException("下載停滯");
                    }
                    watchAt = now;
                    watchDone = done;
                }
                // 大檔每 1% 要好幾 MB，光看百分比會以為卡住；至少每 1.5 秒推一次
                if (pct != lastPct || now - lastPush > 1500) {
                    long speed = 0;
                    if (now > speedAt) speed = (done - speedDone) * 1000 / (now - speedAt) / 1024;
                    speedDone = done;
                    speedAt = now;
                    lastPct = pct;
                    lastPush = now;
                    JSObject p = new JSObject();
                    p.put("id", id);
                    p.put("file", def.name);
                    p.put("percent", pct);
                    p.put("doneBytes", baseDone + done);
                    p.put("totalBytes", grandTotal);
                    p.put("retry", 0);
                    p.put("speed", speed);
                    emitModelProgress(p);
                    DownloadService.update(getContext(), def.name, pct);
                }
            }
            fos.close();
            fos = null;
            in.close();
            in = null;
            if (total > 0 && done < total) {
                // 還差一點：保留 .part，交給重試迴圈從斷點接續
                return -1;
            }
            // 伺服器沒給長度、或給了錯的長度時，用宣告大小再確認一次；
            // 抓到半個檔也算失敗，寧可重抓也不要留下開不起來的模型。
            if (def.bytes > 0 && tmp.length() != def.bytes) {
                tmp.delete();
                return -1;
            }
            if (out.exists()) out.delete();
            if (!tmp.renameTo(out)) {
                call.reject("下載完成但存不進手機，請確認空間夠不夠");
                return -2;
            }
            return out.length();
        } finally {
            if (fos != null) {
                try {
                    fos.close();
                } catch (Exception ignored) {
                }
            }
            if (in != null) {
                try {
                    in.close();
                } catch (Exception ignored) {
                }
            }
            if (conn != null) conn.disconnect();
        }
    }

    /** 這台手機的模型佔了多少、還剩多少空間 */
    @PluginMethod
    public void storageInfo(PluginCall call) {
        long used = 0;
        File[] files = modelDir().listFiles();
        if (files != null) {
            for (File f : files) {
                used += f.isDirectory() ? dirSize(f) : f.length();
            }
        }
        long free;
        try {
            android.os.StatFs stat = new android.os.StatFs(getContext().getFilesDir().getAbsolutePath());
            free = stat.getAvailableBytes();
        } catch (Throwable t) {
            free = -1;
        }
        JSObject ret = new JSObject();
        ret.put("usedBytes", used);
        ret.put("freeBytes", free);
        call.resolve(ret);
    }

    /** 一次清掉所有地端模型（交付乾淨安裝檔前用） */
    @PluginMethod
    public void clearAllModels(PluginCall call) {
        long freed = 0;
        // 先放掉引擎再刪檔，不然檔案被占用刪不掉
        SpeakerEngine.closeShared();
        if (sensevoice != null) {
            sensevoice.close();
            sensevoice = null;
        }
        File[] files = modelDir().listFiles();
        if (files != null) {
            for (File f : files) {
                freed += dirSize(f);
                if (f.isDirectory()) deleteDir(f);
                else f.delete();
            }
        }
        if (voiceClone != null) {
            voiceClone.close();
            voiceClone = null;
        }
        rag.close();
        llm.close();
        if (ppocr != null) {
            ppocr.close();
            ppocr = null;
        }
        if (yolo != null) {
            yolo.close();
            yolo = null;
        }
        JSObject ret = new JSObject();
        ret.put("freed", freed);
        call.resolve(ret);
    }

    /* ---------------------------------------------------- 紀錄語意搜尋（RAG） */

    private final RagEngine rag = new RagEngine();
    private RagStore ragStore;
    private final java.util.concurrent.ExecutorService ragQueue =
            java.util.concurrent.Executors.newSingleThreadExecutor();

    private File embedModel() {
        return new File(modelDir(), "embeddinggemma-2-text-270m.litertlm");
    }

    private boolean embedReady() {
        return embedModel().length() > 50L * 1024 * 1024;
    }

    private synchronized RagStore ragStore() {
        if (ragStore == null) ragStore = new RagStore(getContext());
        return ragStore;
    }

    /** 把一段文字放進索引（背景做，畫面不用等） */
    private void ragIndex(String source, String text) {
        if (!embedReady() || text == null || text.trim().isEmpty()) return;
        final String s = source;
        final String t = text.trim();
        ragQueue.execute(() -> {
            try {
                rag.prepare(embedModel().getAbsolutePath());
                float[] v = rag.embed(t);
                ragStore().add(s, t, v);
            } catch (Throwable e) {
                Log.w("LocalModel", "rag index failed", e);
            }
        });
    }

    @PluginMethod
    public void ragStatus(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("ready", embedReady());
        ret.put("count", ragStore().count());
        call.resolve(ret);
    }

    @PluginMethod
    public void ragAdd(final PluginCall call) {
        final String text = call.getString("text", "");
        final String source = call.getString("source", "chat");
        if (text == null || text.trim().isEmpty()) {
            call.reject("沒有文字可以索引");
            return;
        }
        if (!embedReady()) {
            JSObject ret = new JSObject();
            ret.put("ok", false);
            ret.put("reason", "no_model");
            call.resolve(ret);
            return;
        }
        ragIndex(source, text);
        JSObject ret = new JSObject();
        ret.put("ok", true);
        ret.put("queued", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void ragSearch(final PluginCall call) {
        final String text = call.getString("text", "");
        final Integer kk = call.getInt("k", 5);
        final int k = kk == null ? 5 : Math.max(1, Math.min(20, kk));
        if (text == null || text.trim().isEmpty()) {
            call.reject("沒有查詢文字");
            return;
        }
        if (!embedReady()) {
            call.reject("先到「地端模型」下載紀錄搜尋模型");
            return;
        }
        new Thread(() -> {
            try {
                rag.prepare(embedModel().getAbsolutePath());
                float[] q = rag.embed(text.trim());
                java.util.List<RagStore.Hit> hits = ragStore().search(q, k);
                JSArray arr = new JSArray();
                for (RagStore.Hit h : hits) {
                    JSObject o = new JSObject();
                    o.put("text", h.text);
                    o.put("source", h.source);
                    o.put("ts", h.ts);
                    o.put("score", h.score);
                    arr.put(o);
                }
                JSObject ret = new JSObject();
                ret.put("hits", arr);
                call.resolve(ret);
            } catch (Throwable e) {
                Log.w("LocalModel", "ragSearch failed", e);
                call.reject("搜尋紀錄失敗：" + (e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage()));
            }
        }).start();
    }

    @PluginMethod
    public void ragClear(PluginCall call) {
        ragStore().clear();
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    /* -------------------------------------------------------------- 掃描文字 */

    private PpOcrEngine ppocr;

    private File ppocrDet() {
        return new File(modelDir(), "ppocrv5_det.onnx");
    }

    private File ppocrRec() {
        return new File(modelDir(), "ppocrv5_rec.onnx");
    }

    private File ppocrDict() {
        return new File(modelDir(), "ppocrv5_dict.txt");
    }

    private boolean ppocrReady() {
        return ppocrDet().length() > 1024 * 1024
                && ppocrRec().length() > 1024 * 1024
                && ppocrDict().length() > 1024;
    }

    private synchronized PpOcrEngine ppocr() throws Exception {
        if (ppocr == null) {
            if (!ppocrReady()) throw new Exception("PP-OCRv5 模型還沒下載");
            ppocr = new PpOcrEngine(ppocrDet(), ppocrRec(), ppocrDict());
        }
        return ppocr;
    }

    /** engine：auto（有 PP-OCRv5 就用它）／ppocr／mlkit */
    @PluginMethod
    public void ocrImage(final PluginCall call) {
        final String b64 = call.getString("imageBase64", "");
        final String wanted = call.getString("engine", "auto");
        final Integer side = call.getInt("maxSide", 960);
        new Thread(() -> {
            Bitmap bmp = null;
            try {
                byte[] bytes = Base64.decode(b64, Base64.DEFAULT);
                bmp = BitmapFactory.decodeByteArray(bytes, 0, bytes.length);
                if (bmp == null) {
                    call.reject("這張圖讀不進來");
                    return;
                }
                // 太大的照片先縮到 2400，辨識夠清楚、記憶體也不會爆
                int longSide = Math.max(bmp.getWidth(), bmp.getHeight());
                if (longSide > 2400) {
                    float k = 2400f / longSide;
                    bmp = Bitmap.createScaledBitmap(bmp,
                            Math.max(1, Math.round(bmp.getWidth() * k)),
                            Math.max(1, Math.round(bmp.getHeight() * k)), true);
                }

                boolean usePp = "ppocr".equalsIgnoreCase(wanted)
                        || (!"mlkit".equalsIgnoreCase(wanted) && ppocrReady());
                if (usePp) {
                    try {
                        ppocr().setMaxSide(side == null ? 960 : side);
                        String text = ppocr().recognize(bmp);
                        int lines = text.isEmpty() ? 0 : text.split("\n").length;
                        JSObject ret = new JSObject();
                        ret.put("text", text);
                        ret.put("lines", lines);
                        ret.put("engine", "ppocr");
                        call.resolve(ret);
                        return;
                    } catch (Throwable e) {
                        Log.w("LocalModel", "PP-OCRv5 失敗，改用 ML Kit", e);
                        writeLiveError("ppocr", e);
                        if ("ppocr".equalsIgnoreCase(wanted)) {
                            call.reject("PP-OCRv5 辨識失敗：" + (e.getMessage() == null
                                    ? e.getClass().getSimpleName() : e.getMessage()));
                            return;
                        }
                    }
                }
                OcrEngine.recognize(getContext(), bmp, new OcrEngine.Sink() {
                    @Override
                    public void onResult(String text, int blocks) {
                        JSObject ret = new JSObject();
                        ret.put("text", text == null ? "" : text);
                        ret.put("lines", blocks);
                        ret.put("engine", "mlkit");
                        call.resolve(ret);
                    }

                    @Override
                    public void onError(String message) {
                        call.reject("辨識文字失敗：" + message);
                    }
                });
            } catch (Throwable e) {
                writeLiveError("ocrImage", e);
                call.reject("辨識文字失敗：" + (e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage()));
            }
        }).start();
    }

    /* ------------------------------------------------------ 即時物件辨識 */

    private YoloEngine yolo;

    private File yoloModel() {
        return new File(modelDir(), "yolo11n.onnx");
    }

    private boolean yoloReady() {
        return yoloModel().length() > 5L * 1024 * 1024;
    }

    private synchronized YoloEngine yolo() throws Exception {
        if (yolo == null) {
            if (!yoloReady()) throw new Exception("YOLO11n 模型還沒下載（地端模型頁，約 10 MB）");
            yolo = new YoloEngine(yoloModel());
        }
        return yolo;
    }

    @PluginMethod
    public void yoloStatus(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("ready", yoloReady());
        ret.put("loaded", yolo != null);
        call.resolve(ret);
    }

    /**
     * 辨識一張圖裡的物件（YOLO11n，80 類）。imageBase64 可帶 data URL 前綴；
     * conf 信心門檻（預設 0.35）。回傳 boxes（正規化座標 x/y/w/h＋x1/y1/x2/y2、
     * label 英文、labelZh 中文、confidence）與耗時 ms。
     * 即時面板逐幀呼叫：JS 端忙碌跳幀，這裡不排佇列（引擎 synchronized）。
     */
    @PluginMethod
    public void detectObjects(final PluginCall call) {
        String b64 = call.getString("imageBase64", "");
        if (b64 != null && b64.startsWith("data:")) {
            int comma = b64.indexOf(',');
            if (comma >= 0) b64 = b64.substring(comma + 1);
        }
        final String imageB64 = b64 == null ? "" : b64;
        Double confD = call.getDouble("conf", 0.35);
        final float conf = confD == null ? 0.35f : confD.floatValue();
        if (imageB64.isEmpty()) {
            call.reject("沒有圖片可以辨識");
            return;
        }
        if (!yoloReady()) {
            call.reject("YOLO11n 模型還沒下載（地端模型頁，約 10 MB）");
            return;
        }
        new Thread(() -> {
            long t0 = System.currentTimeMillis();
            try {
                byte[] bytes = Base64.decode(imageB64, Base64.DEFAULT);
                Bitmap bmp = BitmapFactory.decodeByteArray(bytes, 0, bytes.length);
                if (bmp == null) {
                    call.reject("這張圖讀不進來");
                    return;
                }
                int longSide = Math.max(bmp.getWidth(), bmp.getHeight());
                if (longSide > 1280) {
                    float k = 1280f / longSide;
                    bmp = Bitmap.createScaledBitmap(bmp,
                            Math.max(1, Math.round(bmp.getWidth() * k)),
                            Math.max(1, Math.round(bmp.getHeight() * k)), true);
                }
                java.util.List<YoloEngine.Detection> dets = yolo().detect(bmp, conf);
                JSArray boxes = new JSArray();
                for (YoloEngine.Detection d : dets) {
                    JSObject o = new JSObject();
                    o.put("label", d.label);
                    o.put("labelZh", d.labelZh);
                    o.put("classId", d.classId);
                    o.put("confidence", (double) d.confidence);
                    o.put("x", (double) d.x);
                    o.put("y", (double) d.y);
                    o.put("w", (double) d.w);
                    o.put("h", (double) d.h);
                    o.put("x1", (double) d.x);
                    o.put("y1", (double) d.y);
                    o.put("x2", (double) (d.x + d.w));
                    o.put("y2", (double) (d.y + d.h));
                    boxes.put(o);
                }
                JSObject ret = new JSObject();
                ret.put("boxes", boxes);
                ret.put("count", dets.size());
                ret.put("width", bmp.getWidth());
                ret.put("height", bmp.getHeight());
                ret.put("ms", System.currentTimeMillis() - t0);
                call.resolve(ret);
            } catch (Throwable e) {
                Log.w("LocalModel", "detectObjects failed", e);
                writeLiveError("detectObjects", e);
                call.reject("物件辨識失敗：" + (e.getMessage() == null
                        ? e.getClass().getSimpleName() : e.getMessage()));
            }
        }).start();
    }

    /* ---------------------------------------------------------- 離線大腦 */

    private final LocalLlm llm = new LocalLlm();

    /** 離線大腦只剩 E2B 一顆；舊版存下來的 E4B 選擇也一律走這裡 */
    private static final String DEFAULT_LLM = "gemma4e2b";

    private String llmId(String id) {
        return DEFAULT_LLM;
    }

    private File llmModel(String id) {
        ModelDef m = find(llmId(id));
        String name = (m == null || m.fileName.isEmpty()) ? "gemma-4-E2B-it.litertlm" : m.fileName;
        return new File(modelDir(), name);
    }

    /** 抓到檔案一半以上才當作抓完整了（E2B 約 2.4 GB） */
    private boolean llmReady(String id) {
        File f = llmModel(id);
        if (!f.exists()) return false;
        ModelDef m = find(llmId(id));
        long half = m == null || m.bytes <= 0 ? 512L * 1024 * 1024 : m.bytes / 2;
        return f.length() > Math.max(512L * 1024 * 1024, half);
    }

    @PluginMethod
    public void llmStatus(PluginCall call) {
        String id = llmId(call.getString("modelId", DEFAULT_LLM));
        File f = llmModel(id);
        JSObject ret = new JSObject();
        ret.put("modelId", id);
        ret.put("ready", llmReady(id));
        ret.put("loaded", llm.isLoadedFor(f.getAbsolutePath()));
        ret.put("backend", llm.backendName());
        ret.put("bytes", f.exists() ? f.length() : 0);
        call.resolve(ret);
    }

    /** 沒網路時的對談大腦：文字（可附一張圖）進去、回覆串流出來，全程不連網 */
    @PluginMethod
    public void localChat(final PluginCall call) {
        final String text = call.getString("text", "");
        final String system = call.getString("system", "");
        final String imageB64 = call.getString("imageBase64", "");
        final String modelId = llmId(call.getString("modelId", DEFAULT_LLM));
        final Integer mt = call.getInt("maxNumTokens", 4096);
        final int maxTokens = mt == null ? 4096 : mt;
        if (text == null || text.trim().isEmpty()) {
            call.reject("沒有文字可以問");
            return;
        }
        if (!llmReady(modelId)) {
            call.reject("地端大腦還沒下載，先到「地端模型」下載 "
                    + "Gemma 4 E2B。");
            return;
        }
        new Thread(new Runnable() {
            @Override
            public void run() {
                try {
                    byte[] image = null;
                    if (imageB64 != null && !imageB64.isEmpty()) {
                        image = Base64.decode(imageB64, Base64.DEFAULT);
                    }
                    final File modelFile = llmModel(modelId);
                    final boolean first = !llm.isLoadedFor(modelFile.getAbsolutePath());
                    if (first) notifyListeners("llmState", state("loading", "載入地端大腦…第一次約 10～30 秒"));
                    // 地端大腦 2.4～3.4 GB：先放掉其他地端引擎，記憶體才夠、也不會互搶
                    releaseOthers("llm");
                    llm.prepare(modelFile.getAbsolutePath(), modelDir().getAbsolutePath(),
                            system == null ? "" : system, maxTokens);
                    notifyListeners("llmState", state("thinking", "地端大腦思考中…"));
                    final long t0 = System.currentTimeMillis();
                    final long[] lastNotify = {0};
                    final int[] lastTokens = {0};
                    LocalLlm.Out out = llm.chat(text, image, new java.util.function.Consumer<String>() {
                        @Override
                        public void accept(String acc) {
                            long now = System.currentTimeMillis();
                            // 每 200 毫秒丟一次就好，太密會把畫面卡住
                            if (now - lastNotify[0] < 200) return;
                            lastNotify[0] = now;
                            int tokens = Math.max(1, acc.length() / 2); // 粗估：中文約兩字一 token
                            lastTokens[0] = tokens;
                            double sec = (now - t0) / 1000.0;
                            JSObject p = new JSObject();
                            p.put("text", acc);
                            p.put("tokens", tokens);
                            p.put("tps", sec > 0 ? Math.round(tokens / sec * 10) / 10.0 : 0);
                            notifyListeners("llmToken", p);
                        }
                    });
                    if (out.getText() == null || out.getText().trim().isEmpty()) {
                        call.reject("地端大腦這次沒有回話，再問一次看看");
                        return;
                    }
                    JSObject ret = new JSObject();
                    ret.put("text", out.getText());
                    ret.put("ms", System.currentTimeMillis() - t0);
                    ret.put("tokens", out.getTokens() > 0 ? out.getTokens() : lastTokens[0]);
                    ret.put("modelId", modelId);
                    ret.put("backend", llm.backendName());
                    call.resolve(ret);
                } catch (Throwable e) {
                    Log.e("LocalModel", "localChat failed", e);
                    writeLiveError("localChat", e);
                    String m = e.getMessage() == null ? "未知錯誤" : e.getMessage();
                    call.reject("地端大腦跑不動：" + llmErrorText(m));
                }
            }
        }).start();
    }

    /** 地端大腦的錯誤訊息翻成使用者看得懂的話（原生層原本只丟 Status Code 或英文）。 */
    private String llmErrorText(String m) {
        String low = m.toLowerCase();
        if (low.contains("vision") || low.contains("image executor")) {
            return "這台手機的看圖引擎載不起來。先把圖片拿掉再問一次，或改用雲端模型。";
        }
        if (low.contains("out of memory") || low.contains("outofmemory") || low.contains("alloc")) {
            return "記憶體不夠。到「地端模型」把不用的模型放掉，再試一次。";
        }
        if (low.contains("status code") || low.contains("internal")) {
            return "地端大腦這次跑不動，再問一次看看；一直不行就先改用雲端模型。";
        }
        return m;
    }

    private JSObject state(String s, String msg) {
        JSObject o = new JSObject();
        o.put("state", s);
        o.put("message", msg);
        return o;
    }

    @PluginMethod
    public void localChatReset(PluginCall call) {
        llm.resetChat();
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    /** 停止正在跑的地端對談（停止鍵用）：中斷產生，舊結果由前端依停止旗標丟棄 */
    @PluginMethod
    public void localChatCancel(PluginCall call) {
        llm.cancelChat();
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    /** 把手機記憶體還回去（地端大腦不再常駐） */
    @PluginMethod
    public void llmFree(PluginCall call) {
        llm.close();
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    /**
     * 開一個下載連線：支援 GitHub 私有 repo 的 Release 檔（帶 token），
     * 手動處理轉址，只有 GitHub 網域才送 Authorization，避免簽章網址拒收。
     */
    private HttpURLConnection openGithub(String url, String token, boolean range, int connectMs, int readMs) throws Exception {
        String cur = url;
        for (int i = 0; i < 6; i++) {
            HttpURLConnection c = (HttpURLConnection) new URL(cur).openConnection();
            c.setConnectTimeout(connectMs);
            c.setReadTimeout(readMs);
            c.setInstanceFollowRedirects(false);
            c.setRequestProperty("User-Agent", "AICollegeApp");
            if (token != null && !token.isEmpty()) {
                String host = new URL(cur).getHost();
                if (host != null && (host.equals("github.com") || host.endsWith(".github.com"))) {
                    c.setRequestProperty("Authorization", "Bearer " + token);
                    c.setRequestProperty("Accept", "application/octet-stream");
                }
            }
            if (range) c.setRequestProperty("Range", "bytes=0-0");
            c.connect();
            int code = c.getResponseCode();
            if (code == 301 || code == 302 || code == 303 || code == 307 || code == 308) {
                String loc = c.getHeaderField("Location");
                c.disconnect();
                if (loc == null) throw new Exception("HTTP " + code);
                cur = new URL(new URL(cur), loc).toString();
                continue;
            }
            return c;
        }
        throw new Exception("重新導向次數太多");
    }

    /** 下載前先確認安裝檔載點抓得到（只抓開頭一小段，不抓整個檔） */
    @PluginMethod
    public void probeApk(final PluginCall call) {
        final String url = call.getString("url", "");
        final String token = call.getString("token", "");
        if (url == null || !url.startsWith("https://")) {
            JSObject ret = new JSObject();
            ret.put("ok", false);
            ret.put("status", 0);
            ret.put("error", "安裝檔網址不對");
            call.resolve(ret);
            return;
        }
        new Thread(() -> {
            HttpURLConnection conn = null;
            try {
                conn = openGithub(url, token, true, 10000, 15000);
                int code = conn.getResponseCode();
                JSObject ret = new JSObject();
                ret.put("ok", code >= 200 && code < 300);
                ret.put("status", code);
                if (code < 200 || code >= 300) ret.put("error", "HTTP " + code);
                call.resolve(ret);
            } catch (Exception e) {
                JSObject ret = new JSObject();
                ret.put("ok", false);
                ret.put("status", 0);
                ret.put("error", e.getMessage() == null ? e.toString() : e.getMessage());
                call.resolve(ret);
            } finally {
                if (conn != null) conn.disconnect();
            }
        }).start();
    }

    /**
     * 下載新版 APK，下載完直接開系統安裝畫面。
     * 側載的 App 不能無聲安裝，最後一定要使用者按一次「安裝」。
     */
    private static final java.util.concurrent.atomic.AtomicBoolean apkDownloading =
            new java.util.concurrent.atomic.AtomicBoolean(false);
    private static final long MAX_APK_BYTES = 1024L * 1024 * 1024;

    private static String sha256Of(File f) {
        try (FileInputStream in = new FileInputStream(f)) {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] buf = new byte[64 * 1024];
            int n;
            while ((n = in.read(buf)) > 0) md.update(buf, 0, n);
            StringBuilder sb = new StringBuilder();
            for (byte b : md.digest()) sb.append(String.format("%02x", b & 0xff));
            return sb.toString();
        } catch (Exception e) {
            return "";
        }
    }

    @PluginMethod
    public void downloadApk(final PluginCall call) {
        final String url = call.getString("url", "");
        final String token = call.getString("token", "");
        final String expectSha = call.getString("sha256", "");
        final long expectSize = call.getLong("size", 0L);
        if (url == null || !url.startsWith("https://")) {
            call.reject("安裝檔網址不對");
            return;
        }
        if (!apkDownloading.compareAndSet(false, true)) {
            JSObject busy = new JSObject();
            busy.put("ok", false);
            busy.put("error", "已經有安裝檔在下載中");
            call.resolve(busy);
            return;
        }
        try {
            downloadApkInner(call, url, token, expectSha, expectSize);
        } catch (Throwable e) {
            apkDownloading.set(false);
            call.reject("下載失敗：" + e.getMessage());
        }
    }

    private void downloadApkInner(final PluginCall call, final String url, final String token,
                                  final String expectSha, final long expectSize) {
        final Context ctx = getContext();
        // 上次已經下載好、只是還沒給安裝權限：同一載點直接沿用，不用重新下載
        final String pendingPath = prefs().getString("pending_apk_path", "");
        final String pendingUrl = prefs().getString("pending_apk_url", "");
        if (pendingPath != null && !pendingPath.isEmpty() && url.equals(pendingUrl)) {
            final File apk = new File(pendingPath);
            String storedSha = prefs().getString("pending_apk_sha256", "");
            boolean hashOk = apk.exists() && apk.length() > 0
                    && (storedSha == null || storedSha.isEmpty() || storedSha.equals(sha256Of(apk)))
                    && (expectSha == null || expectSha.isEmpty()
                        || expectSha.equalsIgnoreCase(sha256Of(apk)));
            if (hashOk && (expectSize <= 0 || apk.length() == expectSize)) {
                if (Build.VERSION.SDK_INT >= 26 && !ctx.getPackageManager().canRequestPackageInstalls()) {
                    JSObject ret = new JSObject();
                    ret.put("ok", false);
                    ret.put("needPermission", true);
                    ret.put("path", apk.getAbsolutePath());
                    call.resolve(ret);
                    try {
                        Intent i = new Intent(android.provider.Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                                android.net.Uri.parse("package:" + ctx.getPackageName()));
                        i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                        ctx.startActivity(i);
                    } catch (Exception ignored) {
                    }
                    apkDownloading.set(false);
                    return;
                }
                apkDownloading.set(false);
                runOnUiThreadSafe(() -> installApk(ctx, apk, call));
                return;
            }
        }
        new Thread(() -> {
            HttpURLConnection conn = null;
            File out = null;
            try {
                File base = ctx.getExternalFilesDir(null);
                if (base == null) base = ctx.getCacheDir();
                File dir = new File(base, "updates");
                if (!dir.exists() && !dir.mkdirs()) throw new Exception("無法建立下載資料夾");
                out = new File(dir, "update.apk");
                conn = openGithub(url, token, false, 20000, 120000);
                int code = conn.getResponseCode();
                if (code < 200 || code >= 300) throw new Exception("HTTP " + code);
                long total = conn.getContentLengthLong();
                if (total > MAX_APK_BYTES) throw new Exception("安裝檔異常過大，已停止下載");
                if (expectSize > 0 && total > 0 && total != expectSize) {
                    throw new Exception("安裝檔大小不符（預期 " + expectSize + "，實際 " + total + "）");
                }
                InputStream in = conn.getInputStream();
                FileOutputStream fos = new FileOutputStream(out);
                byte[] buf = new byte[64 * 1024];
                long got = 0;
                int n;
                long lastAt = 0;
                while ((n = in.read(buf)) > 0) {
                    got += n;
                    if (got > MAX_APK_BYTES) throw new Exception("安裝檔異常過大，已停止下載");
                    fos.write(buf, 0, n);
                    long now = System.currentTimeMillis();
                    if (now - lastAt >= 250) {
                        lastAt = now;
                        JSObject p = new JSObject();
                        p.put("received", (double) got);
                        p.put("total", (double) total);
                        p.put("percent", total > 0 ? (int) (got * 100 / total) : -1);
                        notifyListeners("apkProgress", p);
                    }
                }
                fos.flush();
                fos.close();
                in.close();
                if (total > 0 && got != total) throw new Exception("下載不完整（" + got + "/" + total + "）");
                if (expectSize > 0 && got != expectSize) throw new Exception("安裝檔大小不符");
                String sha = sha256Of(out);
                if (expectSha != null && !expectSha.isEmpty() && !expectSha.equalsIgnoreCase(sha)) {
                    throw new Exception("安裝檔雜湊不符，已刪除，請重新下載");
                }
                final File apk = out;
                // 沒有「安裝未知來源」權限時，安裝檔先留在手機裡，使用者去設定允許後回來直接安裝
                if (Build.VERSION.SDK_INT >= 26 && !ctx.getPackageManager().canRequestPackageInstalls()) {
                    prefs().edit().putString("pending_apk_path", apk.getAbsolutePath())
                            .putString("pending_apk_url", url)
                            .putString("pending_apk_sha256", sha).apply();
                    JSObject ret = new JSObject();
                    ret.put("ok", false);
                    ret.put("needPermission", true);
                    ret.put("path", apk.getAbsolutePath());
                    call.resolve(ret);
                    try {
                        Intent i = new Intent(android.provider.Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                                android.net.Uri.parse("package:" + ctx.getPackageName()));
                        i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                        ctx.startActivity(i);
                    } catch (Exception ignored) {
                        // 有些機型沒有這個設定頁，就讓使用者自己到設定開
                    }
                    return;
                }
                runOnUiThreadSafe(() -> installApk(ctx, apk, call));
            } catch (Exception e) {
                if (out != null && out.exists()) out.delete();
                JSObject ret = new JSObject();
                ret.put("ok", false);
                ret.put("error", e.getMessage() == null ? e.toString() : e.getMessage());
                call.resolve(ret);
            } finally {
                if (conn != null) conn.disconnect();
                apkDownloading.set(false);
            }
        }).start();
    }

    /** 使用者從「允許安裝未知來源」回來後，直接安裝剛才下載好的那包，不用重新下載 */
    @PluginMethod
    public void installPendingApk(final PluginCall call) {
        final Context ctx = getContext();
        String path = prefs().getString("pending_apk_path", "");
        if (path == null || path.isEmpty()) {
            JSObject ret = new JSObject();
            ret.put("ok", false);
            ret.put("error", "找不到已下載的安裝檔，請重新下載");
            call.resolve(ret);
            return;
        }
        final File apk = new File(path);
        String storedSha = prefs().getString("pending_apk_sha256", "");
        if (apk.exists() && storedSha != null && !storedSha.isEmpty()
                && !storedSha.equals(sha256Of(apk))) {
            JSObject ret = new JSObject();
            ret.put("ok", false);
            ret.put("error", "安裝檔雜湊不符，請重新下載");
            call.resolve(ret);
            return;
        }
        if (!apk.exists() || apk.length() <= 0) {
            JSObject ret = new JSObject();
            ret.put("ok", false);
            ret.put("error", "安裝檔不見了，請重新下載");
            call.resolve(ret);
            return;
        }
        if (Build.VERSION.SDK_INT >= 26 && !ctx.getPackageManager().canRequestPackageInstalls()) {
            // 權限還沒允許：不再重複跳設定頁，交回網頁顯示提示；使用者按再次安裝時會直接沿用這個檔
            JSObject ret = new JSObject();
            ret.put("ok", false);
            ret.put("needPermission", true);
            call.resolve(ret);
            return;
        }
        runOnUiThreadSafe(() -> installApk(ctx, apk, call));
    }

    private void runOnUiThreadSafe(Runnable r) {
        try {
            android.app.Activity a = getActivity();
            if (a != null) a.runOnUiThread(r);
            else new android.os.Handler(android.os.Looper.getMainLooper()).post(r);
        } catch (Throwable t) {
            new android.os.Handler(android.os.Looper.getMainLooper()).post(r);
        }
    }

    /** 取出這份套件目前的簽章憑證 SHA-256 指紋，用來判斷新舊版是否同一把金鑰簽的 */
    private List<String> signingFingerprints(PackageInfo info) {
        List<String> out = new ArrayList<>();
        if (info == null) return out;
        Signature[] sigs = null;
        if (Build.VERSION.SDK_INT >= 28) {
            if (info.signingInfo != null) {
                sigs = info.signingInfo.getApkContentsSigners();
                if (sigs == null || sigs.length == 0) sigs = info.signingInfo.getSigningCertificateHistory();
            }
        } else {
            sigs = info.signatures;
        }
        if (sigs == null) return out;
        for (Signature s : sigs) {
            try {
                MessageDigest md = MessageDigest.getInstance("SHA-256");
                byte[] digest = md.digest(s.toByteArray());
                StringBuilder sb = new StringBuilder();
                for (byte b : digest) sb.append(String.format("%02x", b & 0xff));
                out.add(sb.toString());
            } catch (Exception ignored) {
            }
        }
        Collections.sort(out);
        return out;
    }

    /** 把安裝檔另存到手機「下載」資料夾，移除舊版 App 後仍找得到檔案可以重裝 */
    @PluginMethod
    public void saveApkToDownloads(final PluginCall call) {
        final String path = call.getString("path", "");
        final String rawName = call.getString("name", "ai-company-app-update.apk");
        if (path == null || path.isEmpty()) {
            JSObject ret = new JSObject();
            ret.put("ok", false);
            ret.put("error", "找不到安裝檔路徑");
            call.resolve(ret);
            return;
        }
        final File src = new File(path);
        if (!src.exists() || src.length() <= 0) {
            JSObject ret = new JSObject();
            ret.put("ok", false);
            ret.put("error", "安裝檔不見了");
            call.resolve(ret);
            return;
        }
        final Context ctx = getContext();
        new Thread(() -> {
            FileInputStream in = null;
            OutputStream os = null;
            Uri uri = null;
            try {
                String safe = (rawName == null || rawName.trim().isEmpty())
                        ? "ai-company-app-update.apk"
                        : rawName.replaceAll("[^A-Za-z0-9._-]", "_");
                if (Build.VERSION.SDK_INT >= 29) {
                    ContentValues values = new ContentValues();
                    values.put(MediaStore.MediaColumns.DISPLAY_NAME, safe);
                    values.put(MediaStore.MediaColumns.MIME_TYPE, "application/vnd.android.package-archive");
                    values.put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
                    uri = ctx.getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                    if (uri == null) throw new Exception("無法建立下載檔案");
                    os = ctx.getContentResolver().openOutputStream(uri);
                } else {
                    File dir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS);
                    if (!dir.exists()) dir.mkdirs();
                    os = new FileOutputStream(new File(dir, safe));
                }
                if (os == null) throw new Exception("無法寫入下載資料夾");
                in = new FileInputStream(src);
                byte[] buf = new byte[65536];
                int n;
                while ((n = in.read(buf)) > 0) os.write(buf, 0, n);
                os.flush();
                os.close();
                os = null;
                in.close();
                in = null;
                JSObject ret = new JSObject();
                ret.put("ok", true);
                ret.put("name", safe);
                ret.put("path", "下載/" + safe);
                call.resolve(ret);
            } catch (Exception e) {
                if (uri != null) {
                    try { ctx.getContentResolver().delete(uri, null, null); } catch (Exception ignored) {}
                }
                JSObject ret = new JSObject();
                ret.put("ok", false);
                ret.put("error", e.getMessage() == null ? e.toString() : e.getMessage());
                call.resolve(ret);
            } finally {
                try { if (in != null) in.close(); } catch (Exception ignored) {}
                try { if (os != null) os.close(); } catch (Exception ignored) {}
            }
        }).start();
    }

    /** 用 FileProvider 把下載好的 APK 交給系統安裝程式，並把實際結果回給網頁 */
    private void installApk(Context ctx, File apk, final PluginCall call) {
        JSObject ret = new JSObject();
        try {
            PackageManager pm = ctx.getPackageManager();
            int flags = Build.VERSION.SDK_INT >= 28
                    ? PackageManager.GET_SIGNING_CERTIFICATES
                    : PackageManager.GET_SIGNATURES;
            PackageInfo archive = pm.getPackageArchiveInfo(apk.getAbsolutePath(), flags);
            if (archive == null) {
                ret.put("ok", false);
                ret.put("error", "安裝檔讀不出來，可能下載不完整，請重新下載");
                call.resolve(ret);
                return;
            }
            boolean isOwnApp = ctx.getPackageName().equals(archive.packageName);
            // 自己的安裝檔要跟手機上的 AI智能公司 比簽章與版本；
            // CEO 做的其他 App（例如記帳本）是安裝另一個套件，只拿手機上同一個套件的版本來比，沒裝過就直接交給系統安裝。
            PackageInfo target = null;
            if (isOwnApp) {
                target = pm.getPackageInfo(ctx.getPackageName(), flags);
            } else {
                try {
                    target = pm.getPackageInfo(archive.packageName, flags);
                } catch (PackageManager.NameNotFoundException ignored) {
                    target = null;
                }
            }
            if (target != null) {
                long installedCode = Build.VERSION.SDK_INT >= 28 ? target.getLongVersionCode() : target.versionCode;
                long archiveCode = Build.VERSION.SDK_INT >= 28 ? archive.getLongVersionCode() : archive.versionCode;
                List<String> installedCerts = signingFingerprints(target);
                List<String> archiveCerts = signingFingerprints(archive);
                if (!installedCerts.isEmpty() && !archiveCerts.isEmpty() && !installedCerts.equals(archiveCerts)) {
                    ret.put("ok", false);
                    ret.put("needUninstall", true);
                    ret.put("path", apk.getAbsolutePath());
                    ret.put("error", "簽章不同");
                    ret.put("installedVersionName", target.versionName == null ? "" : target.versionName);
                    ret.put("apkVersionName", archive.versionName == null ? "" : archive.versionName);
                    ret.put("installedSha256", installedCerts.get(0));
                    ret.put("apkSha256", archiveCerts.get(0));
                    call.resolve(ret);
                    return;
                }
                if (archiveCode < installedCode) {
                    ret.put("ok", false);
                    ret.put("downgrade", true);
                    ret.put("error", "下載的安裝檔版本比手機上的舊，不能降級安裝");
                    call.resolve(ret);
                    return;
                }
            }
            android.net.Uri uri = androidx.core.content.FileProvider.getUriForFile(
                    ctx, ctx.getPackageName() + ".fileprovider", apk);
            Intent i = new Intent(Intent.ACTION_VIEW);
            i.setDataAndType(uri, "application/vnd.android.package-archive");
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_GRANT_READ_URI_PERMISSION);
            ctx.startActivity(i);
            prefs().edit().remove("pending_apk_path").remove("pending_apk_url").apply();
            ret.put("ok", true);
            ret.put("installing", true);
            ret.put("path", apk.getAbsolutePath());
            call.resolve(ret);
        } catch (Exception e) {
            Log.w("AIC", "install apk failed", e);
            String msg = e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage();
            ret.put("ok", false);
            ret.put("error", "開不起系統安裝畫面：" + msg);
            call.resolve(ret);
        }
    }

    /** 生影片背景執行保護：目前有沒有被排除在電池最佳化之外 */
    @PluginMethod
    public void videoBgStatus(PluginCall call) {
        boolean ignoring = true;
        try {
            android.os.PowerManager pm = (android.os.PowerManager) getContext().getSystemService(Context.POWER_SERVICE);
            ignoring = pm != null && pm.isIgnoringBatteryOptimizations(getContext().getPackageName());
        } catch (Throwable ignored) {
        }
        JSObject ret = new JSObject();
        ret.put("ignoring", ignoring);
        call.resolve(ret);
    }

    /** 請系統跳出「允許背景執行／不受電池最佳化限制」的設定 */
    @PluginMethod
    public void videoBgRequest(PluginCall call) {
        boolean ok = true;
        try {
            Intent i = new Intent(android.provider.Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS);
            i.setData(Uri.parse("package:" + getContext().getPackageName()));
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(i);
        } catch (Exception e) {
            try {
                Intent i = new Intent(android.provider.Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS);
                i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                getContext().startActivity(i);
            } catch (Exception e2) {
                ok = false;
            }
        }
        JSObject ret = new JSObject();
        ret.put("ok", ok);
        call.resolve(ret);
    }

    @PluginMethod
    public void deleteModel(PluginCall call) {
        String id = call.getString("id", "");
        ModelDef def = find(id);
        BundleDef bundle = findBundle(id);
        if ((def == null || def.fileName.isEmpty()) && bundle == null) {
            call.reject("找不到這個模型");
            return;
        }
        if ("gemma4e2b".equals(id)) {
            // 先放掉引擎，不然檔案被占用刪不掉
            llm.close();
        }
        if ("embed".equals(id)) {
            rag.close();
        }
        if ("ppocr".equals(id) && ppocr != null) {
            // 先放掉推論引擎，模型檔才刪得掉
            ppocr.close();
            ppocr = null;
        }
        if ("sensevoice".equals(id) && sensevoice != null) {
            sensevoice.close();
            sensevoice = null;
        }
        if ("speaker".equals(id)) {
            SpeakerEngine.closeShared();
        }
        if ("yolo".equals(id) && yolo != null) {
            yolo.close();
            yolo = null;
        }
        if ("zipvoice".equals(id) && voiceClone != null) {
            // 先放掉引擎，資料夾才刪得掉
            voiceClone.close();
            voiceClone = null;
        }
        boolean ok = true;
        if (bundle != null) {
            for (FileDef fd : bundle.files) {
                // 跟其他模型共用的檔（例如 Wan 的 umt5、VAE）不能跟著刪掉
                boolean shared = false;
                for (BundleDef other : BUNDLES) {
                    if (other == bundle || other.id.equals(bundle.id)) continue;
                    for (FileDef of : other.files) {
                        if (of.name.equals(fd.name)) {
                            shared = true;
                            break;
                        }
                    }
                    if (shared) break;
                }
                if (shared) continue;
                File f = new File(modelDir(), fd.name);
                if (f.exists() && !f.delete()) ok = false;
                File part = new File(modelDir(), fd.name + ".part");
                if (part.exists()) part.delete();
            }
            if (bundle.unzip && !deleteDir(new File(modelDir(), bundle.id))) ok = false;
        } else {
            File f = new File(modelDir(), def.fileName);
            ok = !f.exists() || f.delete();
            File part = new File(modelDir(), def.fileName + ".part");
            if (part.exists()) part.delete();
        }
        JSObject ret = new JSObject();
        ret.put("ok", ok);
        call.resolve(ret);
    }

    /** 清掉下載中斷留下的半成品（.part）與空資料夾，回傳釋放多少空間 */
    @PluginMethod
    public void cleanTemp(PluginCall call) {
        long freed = cleanPartDeep(modelDir(), 0);
        JSObject ret = new JSObject();
        ret.put("freed", freed);
        call.resolve(ret);
    }

    private long cleanPartDeep(File dir, int depth) {
        if (dir == null || depth > 3 || !dir.isDirectory()) return 0;
        long freed = 0;
        File[] kids = dir.listFiles();
        if (kids == null) return 0;
        for (File k : kids) {
            if (k.isDirectory()) {
                freed += cleanPartDeep(k, depth + 1);
            } else if (k.getName().endsWith(".part")) {
                long n = k.length();
                if (k.delete()) freed += n;
            }
        }
        return freed;
    }

    /** 檢查已下載的檔案大小對不對：下載中斷最容易留下「看起來有、其實不完整」的檔 */
    @PluginMethod
    public void verifyModels(PluginCall call) {
        JSArray bad = new JSArray();
        for (BundleDef b : BUNDLES) {
            boolean any = false;
            boolean ok = true;
            long got = 0;
            for (FileDef f : b.files) {
                File file = new File(modelDir(), f.name);
                long len = file.exists() ? file.length() : 0;
                if (len > 0) any = true;
                if (len <= 0) ok = false;
                else if (f.bytes > 0 && len != f.bytes) ok = false;
                got += len;
            }
            if (any && !ok) {
                JSObject o = new JSObject();
                o.put("id", b.id);
                o.put("name", b.name);
                o.put("gotBytes", got);
                o.put("wantBytes", b.totalBytes());
                bad.put(o);
            }
        }
        for (ModelDef m : MODELS) {
            if (m.fileName.isEmpty()) continue;
            File file = new File(modelDir(), m.fileName);
            if (file.exists() && m.bytes > 0 && file.length() != m.bytes) {
                JSObject o = new JSObject();
                o.put("id", m.id);
                o.put("name", m.name);
                o.put("gotBytes", file.length());
                o.put("wantBytes", m.bytes);
                bad.put(o);
            }
        }
        JSObject ret = new JSObject();
        ret.put("ok", bad.length() == 0);
        ret.put("bad", bad);
        call.resolve(ret);
    }

    /** 直接打開系統的「文字轉語音」設定，讓使用者換聲音或裝語音包 */
    @PluginMethod
    public void openTtsSettings(PluginCall call) {
        try {
            android.content.Intent i = new android.content.Intent("com.android.settings.TTS_SETTINGS");
            i.addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(i);
            JSObject ret = new JSObject();
            ret.put("ok", true);
            call.resolve(ret);
        } catch (Throwable e) {
            call.reject("這台手機沒有獨立的語音設定頁，請到系統設定找「文字轉語音」");
        }
    }

    /* ---------------------------------------------------------- 即時聽翻譯 */

    private static final int REQ_MIC = 9101;
    private SenseVoiceEngine sensevoice;
    private LiveTranslator live;
    private PluginCall pendingLive;
    private String pendingFrom = "en";
    private String pendingTo = "zh";
    private String pendingEngine = "auto";
    private boolean pendingSpeak = false;
    private int pendingSilenceMs = 700;
    private PluginCall pendingMicTest;
    private TranscriptStore transcripts;
    private TtsEngine ttsEngine;
    /** 朗讀把句子合成成音檔後自己播；停止就關音軌，一定斷得掉，也不會再多出一個聲音 */
    private volatile AudioTrack ttsTrack;
    private volatile Thread ttsThread;
    private volatile boolean ttsPlaying = false;
    /** 目前這一句的編號：按停止時清掉，合成完的那一句就不會接著播 */
    private volatile String ttsRequestId = "";
    private volatile String liveSessionId = "";
    private volatile String liveTarget = "zh";

    private File senseVoiceModel() {
        return new File(modelDir(), "sensevoice_model.int8.onnx");
    }

    private File senseVoiceTokens() {
        return new File(modelDir(), "sensevoice_tokens.txt");
    }

    /** 完整的 SenseVoice 模型就是這個大小；差太多代表下載沒完成或檔案壞掉 */
    private static final long SENSEVOICE_EXPECT_BYTES = 239233841L;

    private boolean senseVoiceReady() {
        long n = senseVoiceModel().length();
        if (n <= 0 || Math.abs(n - SENSEVOICE_EXPECT_BYTES) > 262144L) return false;
        return senseVoiceTokens().length() > 1024;
    }

    /**
     * 開聽寫前先放掉其他吃記憶體的大模型（地端大腦、紀錄索引、掃描）。
     * 手機同時掛兩顆模型很容易被系統直接砍掉，畫面看起來就是「按下去整個消失」。
     */
    private void releaseHeavyForListen() {
        SpeakerEngine.closeShared();
        if (yolo != null) {
            try {
                yolo.close();
            } catch (Throwable ignored) {
            }
            yolo = null;
        }
        try {
            llm.close();
        } catch (Throwable ignored) {
        }
        try {
            rag.close();
        } catch (Throwable ignored) {
        }
        if (ppocr != null) {
            try {
                ppocr.close();
            } catch (Throwable ignored) {
            }
            ppocr = null;
        }
    }

    /** 模型自檢：只把 SenseVoice 載進來、不開麥克風；有問題就回報，不讓它偷偷把 App 弄掛 */
    @PluginMethod
    public void liveSelfTest(final PluginCall call) {
        new Thread(() -> {
            long t0 = System.currentTimeMillis();
            try {
                if (!senseVoiceReady()) {
                    throw new Exception(senseVoiceModel().length() > 0
                            ? "SenseVoice 檔案不完整（" + senseVoiceModel().length() + " 位元組），請重新下載"
                            : "SenseVoice 模型還沒下載");
                }
                releaseHeavyForListen();
                senseVoiceEngine();
                JSObject ret = new JSObject();
                ret.put("ok", true);
                ret.put("ms", System.currentTimeMillis() - t0);
                call.resolve(ret);
            } catch (Throwable e) {
                Log.e("LocalModel", "liveSelfTest failed", e);
                writeLiveError("liveSelfTest", e);
                call.reject("模型自檢沒過：" + (e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage()));
            }
        }).start();
    }

    private synchronized TranscriptStore transcripts() {
        if (transcripts == null) transcripts = new TranscriptStore(getContext());
        return transcripts;
    }

    private synchronized TtsEngine tts() {
        if (ttsEngine == null) {
            ttsEngine = new TtsEngine(getContext());
            // 開始唸／唸完都告訴畫面，訊息旁的按鈕才知道什麼時候換成「停止」
            ttsEngine.setProgress((state, id) -> emitTts(state, id));
        }
        return ttsEngine;
    }

    private void emitTts(String state, String id) {
        JSObject p = new JSObject();
        p.put("state", state);
        p.put("id", id == null ? "" : id);
        notifyListeners("ttsState", p);
    }

    /** 停掉目前的朗讀：音軌直接關掉，不管在哪個執行緒呼叫都能斷 */
    private void stopTtsPlayback() {
        ttsPlaying = false;
        final AudioTrack track = ttsTrack;
        ttsTrack = null;
        if (track != null) {
            try {
                track.pause();
            } catch (Throwable ignored) {
            }
            try {
                track.flush();
            } catch (Throwable ignored) {
            }
            try {
                track.release();
            } catch (Throwable ignored) {
            }
        }
        final Thread th = ttsThread;
        ttsThread = null;
        if (th != null) th.interrupt();
    }

    private static int wav16(byte[] b, int o) {
        return (b[o] & 0xff) | ((b[o + 1] & 0xff) << 8);
    }

    private static int wav32(byte[] b, int o) {
        return (b[o] & 0xff) | ((b[o + 1] & 0xff) << 8) | ((b[o + 2] & 0xff) << 16) | ((b[o + 3] & 0xff) << 24);
    }

    /**
     * 播合成好的 wav：自己開音軌把 PCM 寫進去。
     * 不用系統播放器、也不再用系統語音唸，所以一次只會有一個聲音；
     * 按停止就把音軌關掉，不會像系統語音那樣「只是排進佇列、這句照樣唸完」。
     */
    private void playTtsFile(final File file, final String uid) {
        if (!uid.equals(ttsRequestId)) {
            file.delete();
            return;
        }
        stopTtsPlayback();
        final Thread th = new Thread(() -> {
            AudioTrack track = null;
            java.io.FileInputStream in = null;
            try {
                in = new java.io.FileInputStream(file);
                byte[] head = new byte[16384];
                int hn = in.read(head);
                if (hn < 44) throw new Exception("音檔太小");
                int sampleRate = 22050;
                int channels = 1;
                int bits = 16;
                int dataOff = -1;
                int dataLen = -1;
                int p = 12;
                while (p + 8 <= hn) {
                    String cid = new String(head, p, 4, "US-ASCII");
                    int size = wav32(head, p + 4);
                    if ("fmt ".equals(cid) && p + 24 <= hn) {
                        channels = wav16(head, p + 10);
                        sampleRate = wav32(head, p + 12);
                        bits = wav16(head, p + 22);
                    } else if ("data".equals(cid)) {
                        dataOff = p + 8;
                        dataLen = size;
                        break;
                    }
                    p += 8 + size + (size & 1);
                }
                if (dataOff < 0 || dataLen <= 0 || bits != 16) throw new Exception("音檔格式看不懂");
                int chMask = channels >= 2 ? AudioFormat.CHANNEL_OUT_STEREO : AudioFormat.CHANNEL_OUT_MONO;
                int minBuf = AudioTrack.getMinBufferSize(sampleRate, chMask, AudioFormat.ENCODING_PCM_16BIT);
                if (minBuf <= 0) minBuf = 32768;
                track = new AudioTrack.Builder()
                        .setAudioAttributes(new AudioAttributes.Builder()
                                .setUsage(AudioAttributes.USAGE_MEDIA)
                                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                                .build())
                        .setAudioFormat(new AudioFormat.Builder()
                                .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                                .setSampleRate(sampleRate)
                                .setChannelMask(chMask)
                                .build())
                        .setBufferSizeInBytes(minBuf * 2)
                        .setTransferMode(AudioTrack.MODE_STREAM)
                        .build();
                ttsTrack = track;
                ttsPlaying = true;
                track.play();
                emitTts("start", uid);

                int chunk = Math.min(dataLen, Math.max(0, hn - dataOff));
                int off = 0;
                while (off < chunk && ttsPlaying && uid.equals(ttsRequestId)) {
                    int w = track.write(head, dataOff + off, chunk - off);
                    if (w <= 0) break;
                    off += w;
                }
                long left = dataLen - chunk;
                byte[] buf = new byte[8192];
                while (left > 0 && ttsPlaying && uid.equals(ttsRequestId)) {
                    int n = in.read(buf);
                    if (n <= 0) break;
                    int o = 0;
                    while (o < n && ttsPlaying && uid.equals(ttsRequestId)) {
                        int w = track.write(buf, o, n - o);
                        if (w <= 0) break;
                        o += w;
                    }
                    left -= n;
                }
                if (ttsPlaying && uid.equals(ttsRequestId)) emitTts("done", uid);
            } catch (Throwable e) {
                if (uid.equals(ttsRequestId)) {
                    emitTts("done", uid);
                    writeLiveError("ttsPlay", e);
                }
            } finally {
                if (in != null) {
                    try {
                        in.close();
                    } catch (Throwable ignored) {
                    }
                }
                if (track != null) {
                    try {
                        track.stop();
                    } catch (Throwable ignored) {
                    }
                    try {
                        track.release();
                    } catch (Throwable ignored) {
                    }
                }
                if (ttsTrack == track) ttsTrack = null;
                if (ttsThread == Thread.currentThread()) ttsThread = null;
                file.delete();
                if (uid.equals(ttsRequestId)) ttsRequestId = "";
            }
        }, "tts-play");
        ttsThread = th;
        th.start();
    }

    private synchronized SenseVoiceEngine senseVoiceEngine() throws Exception {
        if (sensevoice == null) {
            if (!senseVoiceReady()) throw new Exception("SenseVoice 模型還沒下載");
            sensevoice = new SenseVoiceEngine(senseVoiceModel(), senseVoiceTokens());
        }
        return sensevoice;
    }

    /** 現在能不能即時聽：模型在不在、麥克風給了沒 */
    @PluginMethod
    public void liveStatus(PluginCall call) {
        boolean ready = senseVoiceReady();
        JSObject ret = new JSObject();
        ret.put("modelReady", ready);
        ret.put("sensevoiceReady", ready);
        // 舊欄位留著，舊版前端才不會讀不到
        ret.put("whisperReady", false);
        ret.put("parakeetReady", false);
        ret.put("micReady", LiveTranslator.hasMic(getContext()));
        ret.put("running", live != null);
        call.resolve(ret);
    }

    @PluginMethod
    public void liveStart(PluginCall call) {
        final String from = mapLang(call.getString("from", "auto"));
        final String to = mapLang(call.getString("to", "zh"));
        final boolean speak = Boolean.TRUE.equals(call.getBoolean("speak", false));
        final Integer sm = call.getInt("silenceMs", 700);
        final int silenceMs = sm == null ? 700 : Math.max(200, Math.min(3000, sm));
        if (live != null) {
            call.reject("已經在聽了，先按停止");
            return;
        }
        if (!senseVoiceReady()) {
            call.reject(senseVoiceModel().length() > 0
                    ? "SenseVoice 檔案不完整，請到「地端模型」重新下載"
                    : "先下載 SenseVoice 模型（地端模型頁）");
            return;
        }
        if (!LiveTranslator.hasMic(getContext())) {
            pendingLive = call;
            pendingFrom = from;
            pendingTo = to;
            pendingEngine = "sensevoice";
            pendingSpeak = speak;
            pendingSilenceMs = silenceMs;
            ActivityCompat.requestPermissions(getActivity(),
                    new String[]{Manifest.permission.RECORD_AUDIO}, REQ_MIC);
            return;
        }
        startLiveNow(call, from, to, speak, silenceMs);
    }

    /** 一律在背景執行緒載入模型與開麥克風；出錯就寫進錯誤紀錄，不讓 App 直接掛掉 */
    private void startLiveNow(final PluginCall call, final String from, final String to,
                              final boolean speak, final int silenceMs) {
        new Thread(new Runnable() {
            @Override
            public void run() {
                // 卡在哪一段要看得出來：準備 → 載模型 → 開麥克風
                String stage = "prepare";
                try {
                    Hant.init(getContext()); // 聽譯的中文一律顯示繁體（簡中語系不受影響）
                    liveNote("prepare", "先放掉其他大模型");
                    releaseHeavyForListen();

                    final String sid = TranscriptStore.newId();
                    liveSessionId = sid;
                    liveTarget = to;
                    transcripts().begin(sid, "sensevoice", from, to);

                    stage = "load-sensevoice";
                    liveNote("load-sensevoice", "載入 SenseVoice");
                    SenseVoiceEngine eng = senseVoiceEngine();

                    stage = "start-mic";
                    liveNote("start-mic", "開麥克風");
                    LiveTranslator lv = new LiveTranslator(eng, from, to, new LiveTranslator.Sink() {
                        @Override
                        public void onState(String state, String message) {
                            emitState(state, message);
                            if ("idle".equals(state)) live = null;
                        }

                        @Override
                        public void onLine(String text, String translation) {
                            afterLine(text, translation, speak, to);
                        }
                    });
                    lv.setSilenceMs(silenceMs);
                    lv.start();
                    live = lv;

                    JSObject ret = new JSObject();
                    ret.put("ok", true);
                    ret.put("engine", "sensevoice");
                    ret.put("sessionId", sid);
                    call.resolve(ret);
                } catch (Throwable e) {
                    Log.e("LocalModel", "liveStart failed at " + stage, e);
                    writeLiveError("liveStart:" + stage, e);
                    live = null;
                    String why = e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage();
                    emitState("error", "聽寫引擎開不起來（" + stage + "）：" + why);
                    call.reject("聽寫引擎開不起來（" + stage + "）：" + why);
                }
            }
        }).start();
    }

    private void emitState(String state, String message) {
        JSObject p = new JSObject();
        p.put("state", state);
        p.put("message", message);
        notifyListeners("liveState", p);
    }

    /** 一句話出來：存進紀錄、推到畫面、需要朗讀就唸出來 */
    private void afterLine(String text, String translation, boolean speak, String to) {
        String tr = translation == null ? "" : translation;
        String sid = liveSessionId;
        if (sid != null && !sid.isEmpty()) transcripts().append(sid, text, tr);
        // 聽譯的每一句也進紀錄索引，之後可以「問我的紀錄」
        ragIndex("listen", tr.isEmpty() ? text : text + "\n" + tr);
        JSObject p = new JSObject();
        p.put("text", text);
        p.put("translation", tr);
        p.put("at", System.currentTimeMillis());
        notifyListeners("liveText", p);
        if (speak) {
            String say = tr.isEmpty() ? text : tr;
            tts().ensure((ok, err) -> {
                if (ok) tts().speak(say, to, 1f, "live");
            });
        }
    }

    /* ---------------------------------------------------------- 錯誤紀錄 */

    /** 給 MainActivity 的未捕捉例外處理呼叫 */
    public static void appendCrashLog(Context ctx, String where, Throwable t) {
        if (ctx == null || t == null) return;
        try {
            File f = new File(ctx.getFilesDir(), "live_error.log");
            if (f.length() > 64 * 1024) f.delete();
            java.io.StringWriter sw = new java.io.StringWriter();
            t.printStackTrace(new java.io.PrintWriter(sw));
            FileOutputStream fos = new FileOutputStream(f, true);
            String head = "\n[" + new java.text.SimpleDateFormat("MM-dd HH:mm:ss", java.util.Locale.US)
                    .format(new java.util.Date()) + "] " + where + "\n";
            fos.write(head.getBytes());
            fos.write(sw.toString().getBytes());
            fos.close();
        } catch (Throwable ignored) {
        }
    }

    private void writeLiveError(String where, Throwable t) {
        appendCrashLog(getContext(), where, t);
    }

    /** 進度註記：沒有出錯也寫一行，才看得出卡在哪一段 */
    private void liveNote(String where, String what) {
        try {
            File f = new File(getContext().getFilesDir(), "live_error.log");
            if (f.length() > 64 * 1024) f.delete();
            FileOutputStream fos = new FileOutputStream(f, true);
            String line = "[" + new java.text.SimpleDateFormat("MM-dd HH:mm:ss", java.util.Locale.US)
                    .format(new java.util.Date()) + "] " + where + " · " + what + "\n";
            fos.write(line.getBytes());
            fos.close();
        } catch (Throwable ignored) {
        }
    }

    /** 讀出最近一次的原生錯誤（地端模型頁顯示用） */
    @PluginMethod
    public void liveErrorLog(PluginCall call) {
        File f = new File(getContext().getFilesDir(), "live_error.log");
        String text = "";
        if (f.exists()) {
            try {
                byte[] b = new byte[(int) Math.min(f.length(), 64 * 1024)];
                java.io.FileInputStream in = new java.io.FileInputStream(f);
                int n = in.read(b);
                in.close();
                text = new String(b, 0, Math.max(0, n));
            } catch (Throwable ignored) {
            }
        }
        boolean clear = Boolean.TRUE.equals(call.getBoolean("clear", false));
        if (clear && f.exists()) f.delete();
        JSObject ret = new JSObject();
        ret.put("text", text);
        call.resolve(ret);
    }

    /** 只測麥克風 3 秒：看音量有沒有進來，用來分辨是收音還是模型出問題 */
    @PluginMethod
    public void micTest(final PluginCall call) {
        if (!LiveTranslator.hasMic(getContext())) {
            pendingMicTest = call;
            ActivityCompat.requestPermissions(getActivity(),
                    new String[]{Manifest.permission.RECORD_AUDIO}, REQ_MIC);
            return;
        }
        runMicTest(call);
    }

    private void runMicTest(final PluginCall call) {
        new Thread(new Runnable() {
            @Override
            public void run() {
                android.media.AudioRecord r = null;
                try {
                    int min = android.media.AudioRecord.getMinBufferSize(16000,
                            android.media.AudioFormat.CHANNEL_IN_MONO,
                            android.media.AudioFormat.ENCODING_PCM_16BIT);
                    r = new android.media.AudioRecord(android.media.MediaRecorder.AudioSource.MIC, 16000,
                            android.media.AudioFormat.CHANNEL_IN_MONO,
                            android.media.AudioFormat.ENCODING_PCM_16BIT, Math.max(min, 32000));
                    if (r.getState() != android.media.AudioRecord.STATE_INITIALIZED) {
                        call.reject("麥克風開不起來，可能有其他程式正在用");
                        return;
                    }
                    r.startRecording();
                    short[] buf = new short[1600];
                    long end = System.currentTimeMillis() + 3000;
                    double peak = 0;
                    while (System.currentTimeMillis() < end) {
                        int n = r.read(buf, 0, buf.length);
                        if (n <= 0) continue;
                        for (int i = 0; i < n; i++) {
                            double v = Math.abs(buf[i]);
                            if (v > peak) peak = v;
                        }
                    }
                    JSObject ret = new JSObject();
                    ret.put("ok", true);
                    ret.put("peak", Math.round(peak));
                    ret.put("heard", peak > 300);
                    call.resolve(ret);
                } catch (Throwable e) {
                    writeLiveError("micTest", e);
                    call.reject("麥克風測試失敗：" + (e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage()));
                } finally {
                    if (r != null) {
                        try {
                            r.stop();
                        } catch (Throwable ignored) {
                        }
                        try {
                            r.release();
                        } catch (Throwable ignored) {
                        }
                    }
                }
            }
        }).start();
    }

    @PluginMethod
    public void liveStop(PluginCall call) {
        String sid = liveSessionId;
        if (live != null) {
            live.stop();
            live = null;
        }
        tts().stop();
        if (sid != null && !sid.isEmpty()) transcripts().end(sid);
        JSObject ret = new JSObject();
        ret.put("ok", true);
        ret.put("sessionId", sid == null ? "" : sid);
        call.resolve(ret);
    }

    /* --------------------------------------------------------- 語音朗讀／存檔 */

    @PluginMethod
    public void ttsStatus(PluginCall call) {
        tts().ensure((ok, err) -> {
            JSObject ret = new JSObject();
            ret.put("ready", ok);
            ret.put("error", err == null ? "" : err);
            call.resolve(ret);
        });
    }

    @PluginMethod
    public void ttsSpeak(PluginCall call) {
        final String text = call.getString("text", "");
        final String lang = mapLang(call.getString("lang", "zh"));
        final float rate = call.getFloat("rate", 1f);
        if (text == null || text.trim().isEmpty()) {
            call.reject("沒有文字可以唸");
            return;
        }
        tts().ensure((ok, err) -> {
            if (!ok) {
                call.reject(err == null || err.isEmpty() ? "系統語音開不起來" : err);
                return;
            }
            // 每一句給自己的編號：前端只認自己那一句的「唸完」，
            // 才不會被前一句（或被中斷的那一句）把停止鍵提早收掉。
            // 前端會先帶自己的編號過來：它在等回傳之前就先記下這個編號，
            // 聲音一開始播就能對上，畫面不會一直停在「準備中」。
            final String wantId = call.getString("id", "");
            final String uid = wantId == null || wantId.isEmpty()
                    ? "manual-" + System.currentTimeMillis()
                    : wantId;
            ttsRequestId = uid;
            // 新的這一句先把上一句停掉，兩句不會疊在一起播
            stopTtsPlayback();
            JSObject ret = new JSObject();
            ret.put("ok", true);
            ret.put("lang", tts().hasLanguage(lang));
            ret.put("id", uid);
            call.resolve(ret);
            // 只走「合成成音檔再自己播」這一條路：不再退回系統語音直接唸，
            // 播放來源只有一個，就不會出現同一句被唸兩次。
            new Thread(() -> {
                try {
                    File dir = new File(getContext().getCacheDir(), "tts");
                    if (!dir.exists()) dir.mkdirs();
                    File out = new File(dir, uid + ".wav");
                    TtsEngine.SynthResult sr = tts().synthesize(text, lang, rate, out);
                    if (!sr.ok()) {
                        if (uid.equals(ttsRequestId)) {
                            emitTts("done", uid);
                            // 按停止不算錯誤，安靜收掉；其他原因照實講
                            if (!"已停止".equals(sr.error)) {
                                JSObject p = new JSObject();
                                p.put("message", sr.error == null || sr.error.isEmpty()
                                        ? "這台手機的系統語音沒辦法把這段話合成成音檔，請到系統設定加裝中文語音"
                                        : sr.error);
                                notifyListeners("ttsError", p);
                            }
                        }
                        return;
                    }
                    playTtsFile(out, uid);
                } catch (Throwable e) {
                    if (uid.equals(ttsRequestId)) {
                        emitTts("done", uid);
                        writeLiveError("ttsSpeak", e);
                    }
                }
            }, "tts-synth").start();
        });
    }

    @PluginMethod
    public void ttsStop(PluginCall call) {
        final String uid = ttsRequestId;
        // 先把編號清掉：還在合成的那一句合成完也不會接著播
        ttsRequestId = "";
        // 音軌關掉就是真的停，不需要等哪一句唸完
        stopTtsPlayback();
        // 系統語音引擎若還開著也一起停（避免它自己排在佇列裡）；
        // 還在等合成的那一句也叫它立刻收手，不用等到逾時
        TtsEngine engine = ttsEngine;
        if (engine != null) {
            engine.abortSynthesize();
            engine.stop();
        }
        emitTts("done", uid);
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    /** 把一句話存成 wav（放進「下載」資料夾），回傳檔名 */
    @PluginMethod
    public void ttsSave(final PluginCall call) {
        final String text = call.getString("text", "");
        final String lang = mapLang(call.getString("lang", "zh"));
        final float rate = call.getFloat("rate", 1f);
        if (text == null || text.trim().isEmpty()) {
            call.reject("沒有文字可以存");
            return;
        }
        new Thread(() -> {
            tts().ensure((ok, err) -> {
                if (!ok) {
                    call.reject(err == null || err.isEmpty() ? "系統語音開不起來" : err);
                    return;
                }
                String name = "語音_" + new java.text.SimpleDateFormat("yyyyMMdd_HHmmss",
                        java.util.Locale.US).format(new java.util.Date()) + ".wav";
                File dir = new File(getContext().getFilesDir(), "tts");
                if (!dir.exists()) dir.mkdirs();
                TtsEngine.SynthResult sr = tts().synthesize(text, lang, rate, new File(dir, name));
                if (!sr.ok()) {
                    call.reject(sr.error == null || sr.error.isEmpty()
                            ? "這段語音存不起來（可能是這個語言的語音沒裝）"
                            : sr.error);
                    return;
                }
                JSObject ret = new JSObject();
                ret.put("ok", true);
                ret.put("path", sr.path);
                ret.put("name", name);
                call.resolve(ret);
            });
        }).start();
    }

    /* ------------------------------------------------------------- 聲音克隆 */

    private VoiceCloneEngine voiceClone;

    private File voiceCloneDir() {
        return new File(modelDir(), "zipvoice");
    }

    /** 解壓後的檔案都在才算裝好 */
    private boolean voiceCloneReady() {
        File d = voiceCloneDir();
        return new File(d, "decoder.int8.onnx").length() > 100L * 1024 * 1024
                && new File(d, "encoder.int8.onnx").length() > 1024 * 1024
                && new File(d, "vocos_24khz.onnx").length() > 10L * 1024 * 1024
                && new File(d, "tokens.txt").length() > 100
                && new File(d, "lexicon.txt").length() > 1000
                && new File(d, "espeak-ng-data").isDirectory();
    }

    private VoiceCloneEngine voiceCloneEngine() throws Exception {
        if (voiceClone != null) return voiceClone;
        if (!voiceCloneReady()) throw new Exception("聲音克隆模型還沒下載完整，請到「地端模型」重新下載");
        // 放大腦很吃記憶體，克隆之前先放掉，跑完再讓它自己按需要載回來
        try { llm.close(); } catch (Throwable ignored) {}
        try { rag.close(); } catch (Throwable ignored) {}
        voiceClone = new VoiceCloneEngine(voiceCloneDir());
        return voiceClone;
    }

    @PluginMethod
    public void voiceCloneStatus(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("ready", voiceCloneReady());
        ret.put("loaded", voiceClone != null);
        call.resolve(ret);
    }

    /**
     * 用參考音的聲音念一段文字。
     *
     * @param text     要念的文字
     * @param refText  參考音實際講的文字（逐字一致）
     * @param refPcm   參考音：16-bit 單聲道 PCM 的 base64
     * @param refRate  參考音的取樣率（前端一律重取樣成 16000）
     */
    @PluginMethod
    public void voiceClone(final PluginCall call) {
        final String text = call.getString("text", "");
        final String refText = call.getString("refText", "");
        final String pcmB64 = call.getString("refPcm", "");
        final Integer srObj = call.getInt("refRate", 16000);
        final int refRate = srObj == null ? 16000 : srObj;
        final Integer stObj = call.getInt("steps", 8);
        final int steps = Math.max(4, Math.min(24, stObj == null ? 8 : stObj));
        if (text == null || text.trim().isEmpty()) {
            call.reject("沒有要念的文字");
            return;
        }
        if (pcmB64 == null || pcmB64.length() < 1000) {
            call.reject("參考錄音太短，至少講 3 秒");
            return;
        }
        new Thread(new Runnable() {
            @Override
            public void run() {
                try {
                    byte[] raw = android.util.Base64.decode(pcmB64, android.util.Base64.DEFAULT);
                    float[] ref = new float[raw.length / 2];
                    for (int i = 0; i < ref.length; i++) {
                        int lo = raw[i * 2] & 0xFF;
                        int hi = raw[i * 2 + 1];
                        short s = (short) ((hi << 8) | lo);
                        ref[i] = s / 32768.0f;
                    }
                    long t0 = System.currentTimeMillis();
                    VoiceCloneEngine eng = voiceCloneEngine();
                    int outSr = eng.sampleRate();
                    if (outSr <= 0) outSr = 24000;
                    final String refT = refText == null ? "" : refText.trim();
                    List<String> sentences = splitSentences(text.trim());
                    if (sentences.isEmpty()) {
                        call.reject("沒有可以念的句子");
                        return;
                    }
                    if (sentences.size() > 40) sentences = sentences.subList(0, 40);
                    // 一句一句產生再串起來：長句子一次生成時，句尾常被吃掉一兩個字
                    List<float[]> chunks = new ArrayList<>();
                    int total = 0;
                    for (String sentence : sentences) {
                        float[] a = eng.generateSamples(sentence, ref, refRate, refT, steps, 1.0f);
                        if (a != null && a.length > 0) {
                            chunks.add(a);
                            total += a.length;
                        }
                    }
                    if (total <= 0) {
                        call.reject("沒有產出語音，換一段參考錄音再試");
                        return;
                    }
                    int gap = (int) (outSr * 0.12f);
                    float[] merged = new float[total + gap * Math.max(0, chunks.size() - 1)];
                    int at = 0;
                    for (int i = 0; i < chunks.size(); i++) {
                        float[] a = chunks.get(i);
                        System.arraycopy(a, 0, merged, at, a.length);
                        at += a.length;
                        if (i < chunks.size() - 1) at += gap;
                    }
                    File tmp = new File(getContext().getCacheDir(), "clone.wav");
                    eng.writeWav(merged, tmp);
                    if (!tmp.exists() || tmp.length() <= 44) {
                        call.reject("沒有產出語音，換一段參考錄音再試");
                        return;
                    }
                    byte[] wav = java.nio.file.Files.readAllBytes(tmp.toPath());
                    tmp.delete();
                    JSObject ret = new JSObject();
                    ret.put("audioBase64", android.util.Base64.encodeToString(wav, android.util.Base64.NO_WRAP));
                    ret.put("sampleRate", outSr);
                    ret.put("ms", System.currentTimeMillis() - t0);
                    call.resolve(ret);
                } catch (Throwable e) {
                    Log.e("LocalModel", "voiceClone failed", e);
                    call.reject("聲音克隆失敗：" + (e.getMessage() == null
                            ? e.getClass().getSimpleName() : e.getMessage()));
                }
            }
        }).start();
    }

    /** 把一段文字切成一句一句（太長的句子再從逗號切），逐句生成比較不會吞字 */
    private static List<String> splitSentences(String text) {
        List<String> out = new ArrayList<>();
        String[] parts = text.split("(?<=[。！？!?；;\\n])");
        for (String part : parts) {
            String s = part.trim();
            while (s.length() > 60) {
                int cut = -1;
                for (int i = Math.min(59, s.length() - 1); i > 20; i--) {
                    char c = s.charAt(i);
                    if (c == '，' || c == ',' || c == '、' || c == '：' || c == ':') {
                        cut = i;
                        break;
                    }
                }
                if (cut < 0) cut = 59;
                out.add(s.substring(0, cut + 1).trim());
                s = s.substring(cut + 1).trim();
            }
            if (!s.isEmpty()) out.add(s);
        }
        return out;
    }

    /* --------------------------------------------------------------- 聽譯紀錄 */

    @PluginMethod
    public void recordsList(PluginCall call) {
        try {
            JSObject ret = new JSObject();
            ret.put("records", new JSArray(transcripts().list()));
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("讀不到紀錄：" + e.getMessage());
        }
    }

    @PluginMethod
    public void recordsGet(PluginCall call) {
        String id = call.getString("id", "");
        JSObject ret = new JSObject();
        ret.put("json", transcripts().get(id));
        call.resolve(ret);
    }

    @PluginMethod
    public void recordsDelete(PluginCall call) {
        String id = call.getString("id", "");
        JSObject ret = new JSObject();
        ret.put("ok", transcripts().delete(id));
        call.resolve(ret);
    }

    @PluginMethod
    public void recordsExport(PluginCall call) {
        String id = call.getString("id", "");
        String format = call.getString("format", "txt");
        String path = transcripts().export(id, format);
        JSObject ret = new JSObject();
        ret.put("ok", path != null && !path.isEmpty());
        ret.put("path", path == null ? "" : path);
        call.resolve(ret);
    }

    /* --------------------------------------------------------------- 會議摘要 */

    private static final long SUMMARY_MAX_BYTES = 300L * 1024 * 1024;

    /** 會議摘要：能不能用（兩顆模型都在）、現在跑到哪 */
    @PluginMethod
    public void summaryStatus(PluginCall call) {
        MeetingSummaryEngine e = MeetingSummaryEngine.get(getContext());
        JSObject ret = new JSObject();
        ret.put("running", e.isRunning());
        ret.put("state", e.state());
        ret.put("percent", e.percent());
        ret.put("message", e.message());
        ret.put("recordId", e.recordId());
        ret.put("error", e.error());
        ret.put("summary", e.summary());
        ret.put("svReady", senseVoiceReady());
        ret.put("llmReady", llmReady(DEFAULT_LLM));
        ret.put("speakerReady", SpeakerEngine.readyIn(getContext()));
        ret.put("diarized", e.diarized());
        ret.put("speakerNote", e.speakerNote());
        try {
            ret.put("speakers", new JSArray(e.speakersJson()));
        } catch (Exception ignored) {
            ret.put("speakers", new JSArray());
        }
        call.resolve(ret);
    }

    private volatile boolean pendingSummaryDiarize = true;
    private volatile int pendingSummarySpeakers = -1;

    /** 選一個音檔就開始跑：轉文字與摘要都在背景服務做完，切 App 也不中斷 */
    @PluginMethod
    public void summaryPick(final PluginCall call) {
        pendingSummaryDiarize = call.getBoolean("diarize", true);
        pendingSummarySpeakers = call.getInt("numSpeakers", -1);
        if (!senseVoiceReady()) {
            call.reject("先到「地端模型」下載 SenseVoice（音檔轉文字要用）");
            return;
        }
        if (!llmReady(DEFAULT_LLM)) {
            call.reject("先到「地端模型」下載 Gemma 4 E2B（整理摘要要用）");
            return;
        }
        if (MeetingSummaryEngine.get(getContext()).isRunning()) {
            call.reject("已經有一份會議摘要在處理，等它跑完或先按停止");
            return;
        }
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType("audio/*");
        // 錄音筆常把 m4a 標成 video/mp4，一起列出來才選得到
        intent.putExtra(Intent.EXTRA_MIME_TYPES, new String[]{"audio/*", "video/mp4", "video/3gpp"});
        try {
            startActivityForResult(call, intent, "summaryPicked");
        } catch (Exception e) {
            call.reject("叫不出系統的選檔畫面：" + (e.getMessage() == null ? "請用檔案管理器把音檔分享給本 App" : e.getMessage()));
        }
    }

    @ActivityCallback
    private void summaryPicked(final PluginCall call, ActivityResult result) {
        if (call == null) return;
        Intent data = result == null ? null : result.getData();
        Uri uri = data == null ? null : data.getData();
        if (uri == null) {
            call.reject("沒有選擇音檔");
            return;
        }
        String name = "";
        long size = -1;
        try (Cursor c = getContext().getContentResolver().query(uri, null, null, null, null)) {
            if (c != null && c.moveToFirst()) {
                int ni = c.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                if (ni >= 0 && !c.isNull(ni)) name = c.getString(ni);
                int si = c.getColumnIndex(OpenableColumns.SIZE);
                if (si >= 0 && !c.isNull(si)) size = c.getLong(si);
            }
        } catch (Exception ignored) {
        }
        if (size > SUMMARY_MAX_BYTES) {
            call.reject("音檔超過 300 MB，請先壓縮或切成幾段再選");
            return;
        }
        try {
            int flags = data.getFlags()
                    & (Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
            getContext().getContentResolver().takePersistableUriPermission(uri, flags);
        } catch (Exception ignored) {
            // 有些檔案來源不支援保留授權：這次的處理還在同一條程序裡，照樣讀得到
        }
        try {
            // 先放掉 App 自己開著的模型，記憶體留給轉文字與摘要
            releaseHeavyForListen();
            // 交給前景服務：切到別的 App、關螢幕都照樣跑完
            MeetingSummaryService.start(getContext(), uri.toString(), name, 0,
                    pendingSummaryDiarize, pendingSummarySpeakers);
            JSObject ret = new JSObject();
            ret.put("ok", true);
            ret.put("name", name);
            ret.put("size", size);
            call.resolve(ret);
        } catch (Throwable t) {
            call.reject(t.getMessage() == null ? "無法開始處理" : t.getMessage());
        }
    }

    @PluginMethod
    public void summaryCancel(PluginCall call) {
        MeetingSummaryEngine.get(getContext()).cancel();
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    /* ------------------------------------------------- 講者分離＋聲紋 */

    /** 講者分離模型在不在、已註冊聲紋清單（不含向量本身） */
    @PluginMethod
    public void speakerStatus(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("ready", SpeakerEngine.readyIn(getContext()));
        JSArray arr = new JSArray();
        for (SpeakerStore.Enrolled e : new SpeakerStore(getContext()).list()) {
            JSObject o = new JSObject();
            o.put("id", e.id);
            o.put("name", e.name);
            o.put("dim", e.embedding == null ? 0 : e.embedding.length);
            o.put("createdAt", e.createdAt);
            arr.put(o);
        }
        ret.put("enrolled", arr);
        call.resolve(ret);
    }

    /** 註冊聲紋：16 kHz 單聲道 16-bit PCM（base64），3 秒以上比較準；同名更新 */
    @PluginMethod
    public void speakerEnroll(final PluginCall call) {
        final String name = call.getString("name", "我");
        final String pcmB64 = call.getString("pcm", "");
        if (pcmB64 == null || pcmB64.isEmpty()) {
            call.reject("沒有收到錄音");
            return;
        }
        if (!SpeakerEngine.readyIn(getContext())) {
            call.reject("先到「地端模型」下載講者分離模型");
            return;
        }
        new Thread(() -> {
            try {
                byte[] bytes = Base64.decode(pcmB64, Base64.DEFAULT);
                int n = bytes.length / 2;
                if (n < 16000 * 2) throw new Exception("錄音太短，至少講 3 秒");
                float[] pcm = new float[n];
                for (int i = 0; i < n; i++) {
                    int v = (bytes[i * 2] & 0xff) | (bytes[i * 2 + 1] << 8);
                    pcm[i] = v / 32768f;
                }
                float[] emb = SpeakerEngine.get(getContext()).embedding(pcm);
                if (emb == null) throw new Exception("這段錄音抽不出聲紋，換一段清楚一點的試試");
                SpeakerStore.Enrolled e = new SpeakerStore(getContext()).upsert(name, emb);
                JSObject ret = new JSObject();
                ret.put("ok", true);
                ret.put("id", e.id);
                ret.put("name", e.name);
                ret.put("dim", emb.length);
                call.resolve(ret);
            } catch (Throwable t) {
                call.reject(t.getMessage() == null ? "註冊聲紋失敗" : t.getMessage());
            }
        }).start();
    }

    @PluginMethod
    public void speakerDelete(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("ok", new SpeakerStore(getContext()).delete(call.getString("id", "")));
        call.resolve(ret);
    }

    @PluginMethod
    public void speakerRename(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("ok", new SpeakerStore(getContext())
                .rename(call.getString("id", ""), call.getString("name", "")));
        call.resolve(ret);
    }

    /** 改某一筆紀錄裡某位講者的名字（逐字稿與匯出一起更新） */
    @PluginMethod
    public void recordsRenameSpeaker(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("ok", transcripts().renameSpeaker(
                call.getString("id", ""), call.getInt("speaker", -1), call.getString("name", "")));
        call.resolve(ret);
    }

    /** 目前這場聽譯的編號（畫面上要存檔時用） */
    @PluginMethod
    public void liveSession(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("sessionId", liveSessionId == null ? "" : liveSessionId);
        call.resolve(ret);
    }

    /** 手動翻一句：貼上一段文字，用同一套離線翻譯 */
    @PluginMethod
    public void translateText(PluginCall call) {
        final String text = call.getString("text", "");
        final String from = mapLang(call.getString("from", "auto"));
        final String to = mapLang(call.getString("to", "zh"));
        if (text.trim().isEmpty()) {
            call.reject("沒有文字可以翻");
            return;
        }
        LiveTranslator.translateOnce(text, from, to, (out, err) -> {
            if (out == null) {
                call.reject(err == null ? "翻譯失敗" : err);
                return;
            }
            JSObject ret = new JSObject();
            ret.put("text", out);
            call.resolve(ret);
        });
    }

    private static String mapLang(String v) {
        if (v == null) return "auto";
        String s = v.trim().toLowerCase();
        // auto 留給聽寫與翻譯自己判斷，不要再一律當英文
        if (s.isEmpty() || "auto".equals(s)) return "auto";
        // 繁體與簡中要分開留著：翻成中文時才不會一律給簡體
        if ("zh-tw".equals(s) || "zh-hant".equals(s) || "zh-hk".equals(s) || "chinese".equals(s)) {
            return "zh-Hant";
        }
        if ("zh-cn".equals(s) || "zh-hans".equals(s)) return "zh-Hans";
        if ("zh".equals(s)) return "zh";
        if ("english".equals(s)) return "en";
        if ("japanese".equals(s)) return "ja";
        if ("korean".equals(s)) return "ko";
        return s;
    }

    @Override
    public void handleRequestPermissionsResult(int requestCode, String[] permissions,
                                              int[] grantResults) {
        super.handleRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode != REQ_MIC) return;
        PluginCall micCall = pendingMicTest;
        pendingMicTest = null;
        PluginCall call = pendingLive;
        pendingLive = null;
        boolean ok = grantResults.length > 0
                && grantResults[0] == PackageManager.PERMISSION_GRANTED;
        if (!ok) {
            if (micCall != null) micCall.reject("沒有麥克風權限，聽不到聲音");
            if (call != null) call.reject("沒有麥克風權限，聽不到聲音");
            return;
        }
        if (micCall != null) {
            runMicTest(micCall);
            return;
        }
        if (call == null) return;
        startLiveNow(call, pendingFrom, pendingTo, pendingSpeak, pendingSilenceMs);
    }

    /** 圖片放大：Real-ESRGAN x4plus，128×128 進、512×512 出，大圖切成有重疊的小塊跑。 */
    @PluginMethod
    public void upscale(final PluginCall call) {
        final String b64 = call.getString("imageBase64", "");
        new Thread(new Runnable() {
            @Override
            public void run() {
                doUpscale(call, b64);
            }
        }).start();
    }

    private void doUpscale(PluginCall call, String b64) {
        File modelFile = new File(modelDir(), "4x-UltraSharp.onnx");
        if (!modelFile.exists()) {
            // 舊版 Real-ESRGAN 不再使用，留在手機上也只佔空間
            File old = new File(modelDir(), "real_esrgan_x4plus.tflite");
            if (old.exists()) old.delete();
            call.reject("還沒有下載圖片放大的模型（4x-UltraSharp）");
            return;
        }
        UpscaleEngine engine = null;
        try {
            byte[] bytes = Base64.decode(b64, Base64.DEFAULT);
            Bitmap src = BitmapFactory.decodeByteArray(bytes, 0, bytes.length);
            if (src == null) {
                call.reject("這張圖讀不進來");
                return;
            }
            // 太小的圖先放大到 128，太大的先縮到 768（4 倍後 3072，手機還吃得下）
            int sw = src.getWidth();
            int sh = src.getHeight();
            int longSide = Math.max(sw, sh);
            if (longSide < 128 || longSide > 768) {
                float k = longSide < 128 ? 128f / longSide : 768f / longSide;
                src = Bitmap.createScaledBitmap(src, Math.max(1, Math.round(sw * k)),
                        Math.max(1, Math.round(sh * k)), true);
                sw = src.getWidth();
                sh = src.getHeight();
            }

            int want = call.getInt("tile", 128);
            final int TILE = Math.max(64, Math.min(256, want));
            // UltraSharp 的感受野比舊模型大，重疊留多一點，接縫才不會跑出來
            final int OVER = Math.max(16, TILE / 4);
            final int STRIDE = TILE - OVER;
            int cols = Math.max(1, (sw - OVER + STRIDE - 1) / STRIDE);
            int rows = Math.max(1, (sh - OVER + STRIDE - 1) / STRIDE);
            int ow = sw * 4;
            int oh = sh * 4;
            int[] srcPx = new int[sw * sh];
            src.getPixels(srcPx, 0, sw, 0, 0, sw, sh);
            int[] dstPx = new int[ow * oh];

            engine = new UpscaleEngine(modelFile);
            float[] in = new float[3 * TILE * TILE];
            int[] outSize = new int[2];
            int area = TILE * TILE;

            for (int ty = 0; ty < rows; ty++) {
                for (int tx = 0; tx < cols; tx++) {
                    int ox = tx * STRIDE;
                    int oy = ty * STRIDE;
                    for (int y = 0; y < TILE; y++) {
                        int sy = Math.min(sh - 1, oy + y);
                        for (int x = 0; x < TILE; x++) {
                            int sx = Math.min(sw - 1, ox + x);
                            int p = srcPx[sy * sw + sx];
                            int i = y * TILE + x;
                            in[i] = ((p >> 16) & 0xFF) / 255f;          // R
                            in[area + i] = ((p >> 8) & 0xFF) / 255f;    // G
                            in[2 * area + i] = (p & 0xFF) / 255f;       // B
                        }
                    }
                    float[] res = engine.run(in, TILE, TILE, outSize);
                    int rw = outSize[0];
                    int rh = outSize[1];
                    int plane = rw * rh;

                    // 只貼這一塊「不跟隔壁重疊」的中央區域，接縫才會不見
                    int c0 = tx == 0 ? 0 : OVER / 2;
                    int c1 = TILE - (tx == cols - 1 ? 0 : OVER / 2);
                    int r0 = ty == 0 ? 0 : OVER / 2;
                    int r1 = TILE - (ty == rows - 1 ? 0 : OVER / 2);
                    for (int y = r0; y < r1; y++) {
                        int dy = (oy + y) * 4;
                        for (int x = c0; x < c1; x++) {
                            int dx = (ox + x) * 4;
                            for (int yy = 0; yy < 4; yy++) {
                                int oddY = dy + yy;
                                if (oddY >= oh) break;
                                int srcRow = (y * 4 + yy) * rw;
                                int dstRow = oddY * ow;
                                for (int xx = 0; xx < 4; xx++) {
                                    int oddX = dx + xx;
                                    if (oddX >= ow) break;
                                    int si = srcRow + x * 4 + xx;
                                    int r = clamp255(res[si]);
                                    int g = clamp255(res[plane + si]);
                                    int b = clamp255(res[2 * plane + si]);
                                    dstPx[dstRow + oddX] = 0xFF000000 | (r << 16) | (g << 8) | b;
                                }
                            }
                        }
                    }
                }
            }

            Bitmap outBmp = Bitmap.createBitmap(ow, oh, Bitmap.Config.ARGB_8888);
            outBmp.setPixels(dstPx, 0, ow, 0, 0, ow, oh);

            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            outBmp.compress(Bitmap.CompressFormat.PNG, 100, bos);
            JSObject ret = new JSObject();
            ret.put("imageBase64", Base64.encodeToString(bos.toByteArray(), Base64.NO_WRAP));
            ret.put("width", ow);
            ret.put("height", oh);
            call.resolve(ret);
        } catch (Throwable e) {
            Log.e("LocalModel", "upscale failed", e);
            writeLiveError("upscale", e);
            call.reject("放大失敗：" + (e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage()));
        } finally {
            if (engine != null) engine.close();
        }
    }

    private static int clamp255(float v) {
        int n = Math.round(v * 255f);
        return n < 0 ? 0 : (n > 255 ? 255 : n);
    }

    /* ---------------------------------------------------------- 本機生圖 */

    private volatile BonsaiRunner bonsaiRunner;

    private boolean bonsaiReady() {
        String[] names = {"dit_int4b32.tflite", "textenc_int4.tflite", "vae_dec_fp32.tflite"};
        for (String n : names) {
            File f = new File(modelDir(), n);
            if (!f.exists() || f.length() < 1024 * 1024) return false;
        }
        return true;
    }

    private String readAssetText(String name) throws Exception {
        InputStream in = getContext().getAssets().open(name);
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int n;
        while ((n = in.read(buf)) > 0) bos.write(buf, 0, n);
        in.close();
        return new String(bos.toByteArray(), "UTF-8");
    }

    @PluginMethod
    public void bonsaiStatus(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("ready", bonsaiReady());
        ret.put("running", bonsaiRunner != null);
        call.resolve(ret);
    }

    @PluginMethod
    public void bonsaiCancel(PluginCall call) {
        BonsaiRunner r = bonsaiRunner;
        if (r != null) r.cancel();
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    /** 本機生圖：Bonsai 4B（FLUX.2 klein 架構），512×512、4 步。 */
    @PluginMethod
    public void bonsaiGenerate(final PluginCall call) {
        final String prompt = call.getString("prompt", "");
        final Integer st = call.getInt("steps", 4);
        final int steps = st == null ? 4 : Math.max(1, Math.min(8, st));
        final Long sd = call.getLong("seed", -1L);
        final long seed = sd == null || sd < 0 ? System.nanoTime() : sd;
        if (prompt == null || prompt.trim().isEmpty()) {
            call.reject("要先打一句生圖描述");
            return;
        }
        if (!bonsaiReady()) {
            call.reject("本機生圖模型還沒下載");
            return;
        }
        if (bonsaiRunner != null) {
            call.reject("已經在生圖了，等這張跑完");
            return;
        }
        new Thread(new Runnable() {
            @Override
            public void run() {
                try {
                    BonsaiRunner runner = new BonsaiRunner(
                            modelDir(),
                            readAssetText("pipeline_meta.json"),
                            getContext().getAssets().open("vocab.json"),
                            getContext().getAssets().open("merges.txt"));
                    bonsaiRunner = runner;
                    notifyListeners("imageProgress", progress("loading", "載入生圖模型…", -1));
                    final long t0 = System.currentTimeMillis();
                    byte[] rgb = runner.generate(prompt, seed, steps, new BonsaiRunner.Listener() {
                        @Override
                        public void onProgress(String stage, double percent) {
                            notifyListeners("imageProgress", progress("run", stage, percent));
                        }
                    });
                    Bitmap bmp = Bitmap.createBitmap(512, 512, Bitmap.Config.ARGB_8888);
                    int[] px = new int[512 * 512];
                    for (int i = 0; i < px.length; i++) {
                        int r = rgb[i * 3] & 0xFF;
                        int g = rgb[i * 3 + 1] & 0xFF;
                        int b = rgb[i * 3 + 2] & 0xFF;
                        px[i] = 0xFF000000 | (r << 16) | (g << 8) | b;
                    }
                    bmp.setPixels(px, 0, 512, 0, 0, 512, 512);
                    ByteArrayOutputStream bos = new ByteArrayOutputStream();
                    bmp.compress(Bitmap.CompressFormat.PNG, 100, bos);
                    JSObject ret = new JSObject();
                    ret.put("imageBase64", Base64.encodeToString(bos.toByteArray(), Base64.NO_WRAP));
                    ret.put("width", 512);
                    ret.put("height", 512);
                    ret.put("ms", System.currentTimeMillis() - t0);
                    ret.put("seed", seed);
                    call.resolve(ret);
                } catch (Throwable e) {
                    Log.e("LocalModel", "bonsaiGenerate failed", e);
                    writeLiveError("bonsaiGenerate", e);
                    String m = e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage();
                    call.reject("生圖失敗：" + m);
                } finally {
                    bonsaiRunner = null;
                }
            }
        }).start();
    }

    /* ------------------------------------------- 記憶體：大型模型前先放掉別的 */

    /** 系統現在可用記憶體（MB） */
    private long availMb() {
        ActivityManager.MemoryInfo mi = new ActivityManager.MemoryInfo();
        ActivityManager am = (ActivityManager) getContext().getSystemService(Context.ACTIVITY_SERVICE);
        if (am == null) return 0;
        am.getMemoryInfo(mi);
        return mi.availMem / (1024 * 1024);
    }

    /**
     * 用到吃記憶體的地端模型前，先把其他引擎關掉。keep 寫這次要留下的那一個
     * （llm／iris／tts／zipvoice／ppocr／sensevoice／speaker／yolo／rag），沒列到的都放掉。
     * 回傳被關掉的引擎名稱，前端可以顯示「已釋放…」。
     */
    private synchronized List<String> releaseOthers(String keep) {
        List<String> closed = new ArrayList<>();
        if (!"llm".equals(keep) && llm != null && llm.isLoaded()) {
            try { llm.close(); closed.add("離線大腦"); } catch (Throwable ignored) {}
        }
        if (!"tts".equals(keep) && ttsEngine != null) {
            try { ttsEngine.shutdown(); } catch (Throwable ignored) {}
            ttsEngine = null;
            closed.add("系統朗讀");
        }
        if (!"zipvoice".equals(keep) && voiceClone != null) {
            try { voiceClone.close(); } catch (Throwable ignored) {}
            voiceClone = null;
            closed.add("聲音克隆");
        }
        if (!"ppocr".equals(keep) && ppocr != null) {
            try { ppocr.close(); } catch (Throwable ignored) {}
            ppocr = null;
            closed.add("PP-OCR");
        }
        if (!"sensevoice".equals(keep) && sensevoice != null) {
            try { sensevoice.close(); } catch (Throwable ignored) {}
            sensevoice = null;
            closed.add("即時聽打");
        }
        if (!"speaker".equals(keep)) {
            SpeakerEngine.closeShared();
            closed.add("講者分離");
        }
        if (!"yolo".equals(keep) && yolo != null) {
            try { yolo.close(); } catch (Throwable ignored) {}
            yolo = null;
            closed.add("物件辨識");
        }
        try { rag.close(); } catch (Throwable ignored) {}
        if (!"iris".equals(keep)) {
            try { IrisBridge.INSTANCE.release(); } catch (Throwable ignored) {}
        }
        if (!"bonsai".equals(keep) && bonsaiRunner != null) {
            try { bonsaiRunner.cancel(); } catch (Throwable ignored) {}
        }
        System.gc();
        System.runFinalization();
        return closed;
    }

    /** 前端在跑大模型前先叫這個；回釋放前後的可記憶體與關掉的引擎 */
    @PluginMethod
    public void freeOtherModels(final PluginCall call) {
        final String keep = call.getString("keep", "");
        new Thread(new Runnable() {
            @Override
            public void run() {
                long before = availMb();
                List<String> closed = releaseOthers(keep);
                try { Thread.sleep(350); } catch (InterruptedException ignored) {}
                System.gc();
                long after = availMb();
                JSObject ret = new JSObject();
                ret.put("beforeMb", before);
                ret.put("afterMb", after);
                ret.put("freedMb", Math.max(0, after - before));
                JSArray arr = new JSArray();
                for (String name : closed) arr.put(name);
                ret.put("closed", arr);
                call.resolve(ret);
            }
        }).start();
    }

    /* ------------------------------------------------- 本機生圖 iris-3b */

    private volatile boolean irisRunning = false;

    /** 生圖模型齊不齊、是不是正在生。 */
    @PluginMethod
    public void irisStatus(PluginCall call) {
        JSObject ret = new JSObject();
        List<String> missing = IrisBridge.INSTANCE.missing(modelDir());
        ret.put("ready", missing.isEmpty());
        ret.put("running", irisRunning);
        JSArray arr = new JSArray();
        for (String name : missing) arr.put(name);
        ret.put("missing", arr);
        call.resolve(ret);
    }

    /** 真的生一張 768×768；一張要幾分鐘，一定在背景執行緒跑。 */
    @PluginMethod
    public void irisGenerate(final PluginCall call) {
        final String prompt = call.getString("prompt", "");
        final Long sd = call.getLong("seed", -1L);
        final long seed = sd == null || sd < 0 ? System.nanoTime() : sd;
        if (prompt == null || prompt.trim().isEmpty()) {
            call.reject("要先打一句生圖描述");
            return;
        }
        List<String> missing = IrisBridge.INSTANCE.missing(modelDir());
        if (!missing.isEmpty()) {
            call.reject("本機生圖模型還沒下載完（還缺 " + missing.size() + " 個檔）");
            return;
        }
        if (irisRunning) {
            call.reject("已經在生圖了，等這張跑完");
            return;
        }
        irisRunning = true;
        new Thread(new Runnable() {
            @Override
            public void run() {
                try {
                    releaseOthers("iris");
                    notifyListeners("imageProgress", progress("loading", "準備生圖模型…", -1));
                    final long t0 = System.currentTimeMillis();
                    Bitmap bmp = IrisBridge.INSTANCE.generate(
                            getContext(), modelDir(), prompt, seed,
                            new IrisBridge.Listener() {
                                @Override
                                public void onProgress(String stage, double percent) {
                                    notifyListeners("imageProgress", progress("run", stage, percent));
                                }
                            });
                    ByteArrayOutputStream bos = new ByteArrayOutputStream();
                    bmp.compress(Bitmap.CompressFormat.PNG, 100, bos);
                    JSObject ret = new JSObject();
                    ret.put("imageBase64", Base64.encodeToString(bos.toByteArray(), Base64.NO_WRAP));
                    ret.put("width", bmp.getWidth());
                    ret.put("height", bmp.getHeight());
                    ret.put("ms", System.currentTimeMillis() - t0);
                    ret.put("seed", seed);
                    call.resolve(ret);
                } catch (Throwable e) {
                    Log.e("LocalModel", "irisGenerate failed", e);
                    writeLiveError("irisGenerate", e);
                    String m = e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage();
                    call.reject("生圖失敗：" + m);
                } finally {
                    irisRunning = false;
                }
            }
        }).start();
    }

    /** 按「停止」：下一個圖前停下來（一張圖中間停不了）。 */
    @PluginMethod
    public void irisCancel(PluginCall call) {
        IrisBridge.INSTANCE.cancel();
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    /* ------------------------------------------------- 圓桌 V2（背景執行） */

    private static volatile LocalModelPlugin instance;

    @Override
    public void load() {
        instance = this;
        // 簡體轉繁的字表先讀好（聽譯、翻譯都靠它）
        try {
            Hant.init(getContext());
        } catch (Throwable ignored) {
        }
        // 上一次 App 被系統收掉時留下的下載通知，開 App 就順手清掉。
        try {
            if (!DownloadService.isRunning()) DownloadService.stop(getContext());
        } catch (Throwable ignored) {
        }
    }

    @Override
    protected void handleOnDestroy() {
        if (instance == this) instance = null;
        super.handleOnDestroy();
    }

    /** 圓桌引擎每完成一步會叫這支，把最新狀態推給還開著的前端。 */
    static void emitRoundtable(JSONObject task) {
        LocalModelPlugin p = instance;
        if (p == null || task == null) return;
        try {
            p.notifyListeners("roundtableProgress", sanitizeTask(task));
        } catch (Throwable ignored) {
        }
    }

    /** 回給前端前先把金鑰拿掉。 */
    static JSObject sanitizeTask(JSONObject task) {
        try {
            JSONObject copy = new JSONObject(task.toString());
            JSONArray models = copy.optJSONArray("models");
            if (models != null) {
                for (int i = 0; i < models.length(); i++) {
                    JSONObject m = models.optJSONObject(i);
                    if (m != null) m.remove("apiKey");
                }
            }
            copy.remove("finmind");
            return new JSObject(copy.toString());
        } catch (Exception e) {
            return new JSObject();
        }
    }

    @PluginMethod
    public void roundtableStart(final PluginCall call) {
        String topic = call.getString("topic", "");
        if (topic == null || topic.trim().isEmpty()) {
            call.reject("先打一個題目");
            return;
        }
        String mode = call.getString("mode", "full");
        Boolean web = call.getBoolean("web", true);
        Boolean useLocal = call.getBoolean("useLocal", false);
        Integer rounds = call.getInt("maxRounds", 2);
        String finmind = call.getString("finmind", "");
        JSArray models = call.getArray("models");
        RoundtableEngine engine = RoundtableEngine.get(getContext());
        if (engine.isBusy()) {
            call.reject("已經有一場圓桌在跑，等它跑完");
            return;
        }
        try {
            JSONArray list = models == null ? new JSONArray() : models;
            if (list.length() == 0) {
                call.reject("先到設定填至少一組模型金鑰");
                return;
            }
            JSArray roles = call.getArray("roles");
            String id = engine.create(topic.trim(), mode,
                    web == null || web, useLocal != null && useLocal,
                    list, finmind == null ? "" : finmind,
                    rounds == null ? 2 : rounds,
                    call.getString("preset", "auto"),
                    roles == null ? null : roles,
                    call.getString("chairModelId", ""));
            RoundtableService.start(getContext(), id, topic.trim());
            JSObject ret = new JSObject();
            ret.put("id", id);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("建立討論失敗：" + (e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage()));
        }
    }

    @PluginMethod
    public void roundtableStatus(final PluginCall call) {
        final String id = call.getString("id", "");
        if (id == null || id.isEmpty()) {
            call.reject("沒有指定哪一場");
            return;
        }
        // 任務檔可能好幾 MB，不要在畫面執行緒解析
        new Thread(new Runnable() {
            @Override
            public void run() {
                try {
                    JSONObject task = RoundtableEngine.get(getContext()).status(id);
                    call.resolve(sanitizeTask(task));
                } catch (Exception e) {
                    call.reject("讀不到這場討論：" + (e.getMessage() == null ? "檔案不見了" : e.getMessage()));
                }
            }
        }).start();
    }

    /* ============================================================ 藍新金流 */

    @PluginMethod
    public void newebpayConfigured(final PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("configured", NeWebPay.configured());
        call.resolve(ret);
    }

    @PluginMethod
    public void newebpayPay(final PluginCall call) {
        final String plan = "year".equals(call.getString("plan", "month")) ? "year" : "month";
        try {
            JSONObject order = NeWebPay.createOrder(plan);
            Intent intent = new Intent(getContext(), NeWebPayActivity.class);
            intent.putExtra("gateway", NeWebPay.GATEWAY);
            intent.putExtra("formBody", order.getString("formBody"));
            intent.putExtra("orderNo", order.getString("orderNo"));
            intent.putExtra("plan", plan);
            startActivityForResult(call, intent, "newebpayResult");
        } catch (Exception e) {
            call.reject(e.getMessage() == null ? "建立付款單失敗" : e.getMessage());
        }
    }

    /** 買家離開付款頁後，一律再向藍新查一次；查到已付款才算數。 */
    @ActivityCallback
    private void newebpayResult(final PluginCall call, ActivityResult result) {
        if (call == null) return;
        Intent data = result == null ? null : result.getData();
        String orderNo = data == null ? "" : data.getStringExtra("orderNo");
        final String plan = data == null || data.getStringExtra("plan") == null ? "month" : data.getStringExtra("plan");
        if (orderNo == null || orderNo.isEmpty()) {
            call.reject("沒有建立付款單");
            return;
        }
        final String no = orderNo;
        new Thread(new Runnable() {
            @Override
            public void run() {
                try {
                    JSONObject q = NeWebPay.query(no, NeWebPay.amountOf(plan));
                    q.put("plan", plan);
                    q.put("days", NeWebPay.daysOf(plan));
                    call.resolve(JSObject.fromJSONObject(q));
                } catch (Exception e) {
                    call.reject("查詢付款結果失敗：" + (e.getMessage() == null ? "請稍後再試" : e.getMessage()));
                }
            }
        }).start();
    }

    /** 換手機恢復購買：輸入商店訂單編號，向藍新查詢後回傳結果。 */
    @PluginMethod
    public void newebpayQuery(final PluginCall call) {
        final String orderNo = call.getString("orderNo", "");
        String planInput = call.getString("plan", "");
        if (planInput == null || planInput.isEmpty()) planInput = NeWebPay.planOf(orderNo);
        final String plan = "year".equals(planInput) ? "year" : "month";
        if (orderNo == null || orderNo.isEmpty()) {
            call.reject("請填商店訂單編號");
            return;
        }
        new Thread(new Runnable() {
            @Override
            public void run() {
                try {
                    JSONObject q = NeWebPay.query(orderNo.trim().toUpperCase(), NeWebPay.amountOf(plan));
                    q.put("plan", plan);
                    q.put("days", NeWebPay.daysOf(plan));
                    call.resolve(JSObject.fromJSONObject(q));
                } catch (Exception e) {
                    call.reject(e.getMessage() == null ? "查詢失敗" : e.getMessage());
                }
            }
        }).start();
    }

    /** 只重寫主席裁決：各角色發言不動，適合裁決太短或失敗時重跑 */
    @PluginMethod
    public void roundtableRewrite(final PluginCall call) {
        final String id = call.getString("id", "");
        if (id == null || id.isEmpty()) {
            call.reject("沒有指定要重寫哪一場");
            return;
        }
        new Thread(new Runnable() {
            @Override
            public void run() {
                try {
                    JSONObject task = RoundtableEngine.get(getContext()).rewriteVerdict(id);
                    call.resolve(sanitizeTask(task));
                } catch (Exception e) {
                    call.reject("重寫失敗：" + (e.getMessage() == null ? "請稍後再試" : e.getMessage()));
                }
            }
        }).start();
    }

    @PluginMethod
    public void roundtableTranslate(final PluginCall call) {
        final String id = call.getString("id", "");
        final String lang = call.getString("lang", "");
        if (id == null || id.isEmpty() || lang == null || lang.isEmpty()) {
            call.reject("沒有指定要翻哪一場、翻成哪個語系");
            return;
        }
        // 翻譯要打好幾次模型，全部放背景，畫面不會卡住
        new Thread(new Runnable() {
            @Override
            public void run() {
                try {
                    JSONObject task = RoundtableEngine.get(getContext()).translate(id, lang);
                    call.resolve(sanitizeTask(task));
                } catch (Exception e) {
                    call.reject("翻譯失敗：" + (e.getMessage() == null ? "請稍後再試" : e.getMessage()));
                }
            }
        }).start();
    }

    @PluginMethod
    public void roundtableHistory(final PluginCall call) {
        new Thread(new Runnable() {
            @Override
            public void run() {
                JSObject ret = new JSObject();
                ret.put("items", RoundtableEngine.get(getContext()).history());
                ret.put("running", RoundtableService.isRunning());
                ret.put("runningId", RoundtableService.currentTaskId());
                call.resolve(ret);
            }
        }).start();
    }

    @PluginMethod
    public void roundtableCancel(PluginCall call) {
        String id = call.getString("id", "");
        if (id != null && !id.isEmpty()) RoundtableEngine.get(getContext()).cancel(id);
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void roundtableDelete(PluginCall call) {
        String id = call.getString("id", "");
        if (id != null && !id.isEmpty()) RoundtableEngine.get(getContext()).delete(id);
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    /** 設定頁測 FinMind token：抓一檔台積電最近兩週的股價，有資料才算通。 */
    @PluginMethod
    public void finmindTest(final PluginCall call) {
        final String token = call.getString("token", "");
        if (token == null || token.trim().isEmpty()) {
            call.reject("還沒填 FinMind token");
            return;
        }
        new Thread(new Runnable() {
            @Override
            public void run() {
                try {
                    java.util.Calendar cal = java.util.Calendar.getInstance();
                    cal.add(java.util.Calendar.DAY_OF_YEAR, -14);
                    String start = new java.text.SimpleDateFormat("yyyy-MM-dd", java.util.Locale.TAIWAN)
                            .format(cal.getTime());
                    JSONArray data = RoundtableData.finmind(token.trim(), "TaiwanStockPrice", "2330", start, true);
                    JSObject ret = new JSObject();
                    ret.put("ok", true);
                    ret.put("rows", data.length());
                    call.resolve(ret);
                } catch (Exception e) {
                    call.reject(e.getMessage() == null ? "連不上" : e.getMessage());
                }
            }
        }).start();
    }

    private JSObject progress(String stage, String message, double percent) {
        JSObject o = new JSObject();
        o.put("stage", stage);
        o.put("message", message);
        o.put("percent", percent);
        return o;
    }
}

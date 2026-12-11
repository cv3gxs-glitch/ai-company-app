package com.cubelv.aicompany;

import android.Manifest;
import android.app.ActivityManager;
import android.content.Context;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.os.Build;
import android.util.Log;
import android.util.Base64;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import androidx.core.app.ActivityCompat;

import org.json.JSONException;
import org.tensorflow.lite.Interpreter;

import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;

@CapacitorPlugin(name = "LocalModel")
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

    /** 使用者挑的九顆。ready 代表這個版本已經接上推論。 */
    private static final List<ModelDef> MODELS = Arrays.asList(
            new ModelDef("mobilenet", "圖片分類（EfficientNet-Lite0）", "認圖片",
                    "efficientnet_lite0.tflite",
                    "https://storage.googleapis.com/mediapipe-models/image_classifier/efficientnet_lite0/float32/1/efficientnet_lite0.tflite",
                    18582189L),
            new ModelDef("modnet", "人像去背（Selfie Multiclass）", "去背",
                    "selfie_multiclass.tflite",
                    "https://huggingface.co/litert-community/MediaPipe-Selfie-Segmentation/resolve/main/selfie_multiclass.tflite",
                    0L),
            new ModelDef("whisper", "Whisper 小型", "即時聽打（地端）",
                    "whisper_tiny_i8.tflite",
                    "https://huggingface.co/litert-community/whisper-tiny/resolve/main/whisper_tiny_30s_i8.tflite",
                    41116288L),
            new ModelDef("swin2sr", "Swin2SR x2", "放大", "", "", 0L),
            new ModelDef("clip", "CLIP ViT-B/32", "用文字找圖", "", "", 0L),
            new ModelDef("flux2-klein", "FLUX.2 klein 4B", "生圖", "", "", 0L),
            new ModelDef("qwen-image", "Qwen-Image 2.1", "生圖", "", "", 0L),
            new ModelDef("minimax-h3", "MiniMax-H3", "圖片生影片", "", "", 0L),
            new ModelDef("fasth3", "FastH3", "文字生影片", "", "", 0L),
            new ModelDef("yue2", "YuE2", "生音樂", "", "", 0L)
    );

    private File modelDir() {
        File dir = new File(getContext().getFilesDir(), "models");
        if (!dir.exists()) dir.mkdirs();
        return dir;
    }

    private ModelDef find(String id) {
        for (ModelDef m : MODELS) if (m.id.equals(id)) return m;
        return null;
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

    /** 列出九顆模型在這台手機上的狀態。 */
    @PluginMethod
    public void listModels(PluginCall call) {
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
            arr.put(o);
        }
        JSObject ret = new JSObject();
        ret.put("models", arr);
        call.resolve(ret);
    }

    @PluginMethod
    public void downloadModel(final PluginCall call) {
        final String id = call.getString("id", "");
        final ModelDef def = find(id);
        if (def == null) {
            call.reject("找不到這個模型");
            return;
        }
        if (def.url.isEmpty()) {
            call.reject("這個模型還沒接上下載來源");
            return;
        }
        new Thread(new Runnable() {
            @Override
            public void run() {
                HttpURLConnection conn = null;
                try {
                    File out = new File(modelDir(), def.fileName);
                    File tmp = new File(modelDir(), def.fileName + ".part");
                    conn = (HttpURLConnection) new URL(def.url).openConnection();
                    conn.setInstanceFollowRedirects(true);
                    conn.setConnectTimeout(30000);
                    conn.setReadTimeout(60000);
                    conn.connect();
                    int code = conn.getResponseCode();
                    if (code < 200 || code >= 300) {
                        call.reject("下載失敗：伺服器回應 " + code);
                        return;
                    }
                    long total = conn.getContentLengthLong();
                    InputStream in = conn.getInputStream();
                    FileOutputStream fos = new FileOutputStream(tmp);
                    byte[] buf = new byte[128 * 1024];
                    long done = 0;
                    int n;
                    int lastPct = -1;
                    while ((n = in.read(buf)) > 0) {
                        fos.write(buf, 0, n);
                        done += n;
                        int pct = total > 0 ? (int) (done * 100 / total) : -1;
                        if (pct != lastPct) {
                            lastPct = pct;
                            JSObject p = new JSObject();
                            p.put("id", id);
                            p.put("percent", pct);
                            p.put("doneBytes", done);
                            p.put("totalBytes", total);
                            notifyListeners("modelProgress", p);
                        }
                    }
                    fos.close();
                    in.close();
                    if (out.exists()) out.delete();
                    tmp.renameTo(out);
                    JSObject ret = new JSObject();
                    ret.put("ok", true);
                    ret.put("bytes", out.length());
                    call.resolve(ret);
                } catch (Exception e) {
                    call.reject("下載失敗：" + (e.getMessage() == null ? "未知錯誤" : e.getMessage()));
                } finally {
                    if (conn != null) conn.disconnect();
                }
            }
        }).start();
    }

    /** 這台手機的模型佔了多少、還剩多少空間 */
    @PluginMethod
    public void storageInfo(PluginCall call) {
        long used = 0;
        File[] files = modelDir().listFiles();
        if (files != null) {
            for (File f : files) {
                if (f.isFile()) used += f.length();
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
        File[] files = modelDir().listFiles();
        if (files != null) {
            for (File f : files) {
                if (f.isFile()) {
                    freed += f.length();
                    f.delete();
                }
            }
        }
        if (whisper != null) {
            whisper.close();
            whisper = null;
        }
        JSObject ret = new JSObject();
        ret.put("freed", freed);
        call.resolve(ret);
    }

    @PluginMethod
    public void deleteModel(PluginCall call) {
        ModelDef def = find(call.getString("id", ""));
        if (def == null || def.fileName.isEmpty()) {
            call.reject("找不到這個模型");
            return;
        }
        File f = new File(modelDir(), def.fileName);
        boolean ok = !f.exists() || f.delete();
        JSObject ret = new JSObject();
        ret.put("ok", ok);
        call.resolve(ret);
    }

    /* ---------------------------------------------------------- 即時聽翻譯 */

    private static final int REQ_MIC = 9101;
    private WhisperEngine whisper;
    private LiveTranslator live;
    private PluginCall pendingLive;
    private String pendingFrom = "en";
    private String pendingTo = "zh";

    private File whisperModel() {
        return new File(modelDir(), "whisper_tiny_i8.tflite");
    }

    private boolean whisperReady() {
        return whisperModel().length() > 1024 * 1024;
    }

    private synchronized WhisperEngine engine() throws Exception {
        if (whisper == null) {
            if (!whisperReady()) throw new Exception("Whisper 模型還沒下載");
            whisper = new WhisperEngine(whisperModel(),
                    getContext().getAssets().open("whisper_vocab.bin"));
        }
        return whisper;
    }

    /** 現在能不能即時聽：模型在不在、麥克風給了沒 */
    @PluginMethod
    public void liveStatus(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("modelReady", whisperReady());
        ret.put("micReady", LiveTranslator.hasMic(getContext()));
        ret.put("running", live != null);
        call.resolve(ret);
    }

    @PluginMethod
    public void liveStart(PluginCall call) {
        final String from = mapLang(call.getString("from", "auto"));
        final String to = mapLang(call.getString("to", "zh"));
        if (!whisperReady()) {
            call.reject("先下載 Whisper 小型模型");
            return;
        }
        if (live != null) {
            call.reject("已經在聽了，先按停止");
            return;
        }
        if (!LiveTranslator.hasMic(getContext())) {
            pendingLive = call;
            pendingFrom = from;
            pendingTo = to;
            ActivityCompat.requestPermissions(getActivity(),
                    new String[]{Manifest.permission.RECORD_AUDIO}, REQ_MIC);
            return;
        }
        startLiveNow(call, from, to);
    }

    private void startLiveNow(PluginCall call, String from, String to) {
        try {
            final WhisperEngine eng = engine();
            live = new LiveTranslator(eng, from, to, new LiveTranslator.Sink() {
                @Override
                public void onState(String state, String message) {
                    JSObject p = new JSObject();
                    p.put("state", state);
                    p.put("message", message);
                    notifyListeners("liveState", p);
                    if ("idle".equals(state)) live = null;
                }

                @Override
                public void onLine(String text, String translation) {
                    JSObject p = new JSObject();
                    p.put("text", text);
                    p.put("translation", translation);
                    p.put("at", System.currentTimeMillis());
                    notifyListeners("liveText", p);
                }
            });
            live.start();
            JSObject ret = new JSObject();
            ret.put("ok", true);
            call.resolve(ret);
        } catch (Exception e) {
            live = null;
            call.reject(e.getMessage() == null ? "聽寫引擎開不起來" : e.getMessage());
        }
    }

    @PluginMethod
    public void liveStop(PluginCall call) {
        if (live != null) {
            live.stop();
            live = null;
        }
        JSObject ret = new JSObject();
        ret.put("ok", true);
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
        if (v == null) return "en";
        String s = v.trim().toLowerCase();
        if (s.isEmpty() || "auto".equals(s)) return "en";
        if ("zh-tw".equals(s) || "zh-hant".equals(s) || "chinese".equals(s)) return "zh";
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
        PluginCall call = pendingLive;
        pendingLive = null;
        if (call == null) return;
        boolean ok = grantResults.length > 0
                && grantResults[0] == PackageManager.PERMISSION_GRANTED;
        if (!ok) {
            call.reject("沒有麥克風權限，聽不到聲音");
            return;
        }
        startLiveNow(call, pendingFrom, pendingTo);
    }

    private List<String> readLabels() {
        List<String> labels = new ArrayList<>();
        try {
            InputStream is = getContext().getAssets().open("imagenet_labels.txt");
            BufferedReader br = new BufferedReader(new InputStreamReader(is));
            String line;
            while ((line = br.readLine()) != null) {
                labels.add(line.trim());
            }
            br.close();
        } catch (Exception ignored) {
        }
        return labels;
    }

    /** 認圖片：圖片進去，前五名出來。推論很吃 CPU，一律丟到背景執行緒，畫面才不會凍住。 */
    @PluginMethod
    public void classifyImage(final PluginCall call) {
        final String b64 = call.getString("imageBase64", "");
        new Thread(new Runnable() {
            @Override
            public void run() {
                doClassify(call, b64);
            }
        }).start();
    }

    private void doClassify(PluginCall call, String b64) {
        File modelFile = new File(modelDir(), "efficientnet_lite0.tflite");
        if (!modelFile.exists()) {
            call.reject("還沒有下載認圖片的模型");
            return;
        }
        try {
            byte[] bytes = Base64.decode(b64, Base64.DEFAULT);
            Bitmap src = BitmapFactory.decodeByteArray(bytes, 0, bytes.length);
            if (src == null) {
                call.reject("這張圖讀不進來");
                return;
            }
            Bitmap bmp = Bitmap.createScaledBitmap(src, 224, 224, true);

            ByteBuffer input = ByteBuffer.allocateDirect(224 * 224 * 3 * 4).order(ByteOrder.nativeOrder());
            int[] px = new int[224 * 224];
            bmp.getPixels(px, 0, 224, 0, 0, 224, 224);
            for (int p : px) {
                input.putFloat(((p >> 16) & 0xFF) / 255f);
                input.putFloat(((p >> 8) & 0xFF) / 255f);
                input.putFloat((p & 0xFF) / 255f);
            }
            input.rewind();

            float[][] out = new float[1][1000];
            Interpreter interp = new Interpreter(modelFile, new Interpreter.Options());
            interp.run(input, out);
            interp.close();

            List<String> labels = readLabels();
            Integer[] idx = new Integer[out[0].length];
            for (int i = 0; i < idx.length; i++) idx[i] = i;
            final float[] scores = out[0];
            Arrays.sort(idx, (a, b) -> Float.compare(scores[b], scores[a]));

            JSArray top = new JSArray();
            for (int i = 0; i < 5; i++) {
                JSObject o = new JSObject();
                int id = idx[i];
                String label = labels.isEmpty() ? String.valueOf(id)
                        : labels.get(Math.min(id + (labels.size() > 1000 ? 1 : 0), labels.size() - 1));
                o.put("label", label);
                o.put("score", Math.round(scores[id] * 1000) / 10.0);
                top.put(o);
            }
            JSObject ret = new JSObject();
            ret.put("top", top);
            call.resolve(ret);
        } catch (Throwable e) {
            Log.e("LocalModel", "classify failed", e);
            call.reject("辨識失敗：" + (e.getMessage() == null ? "未知錯誤" : e.getMessage()));
        }
    }

    /** 去背：把人物留下來，背景變透明。同樣丟到背景執行緒。 */
    @PluginMethod
    public void removeBackground(final PluginCall call) {
        final String b64 = call.getString("imageBase64", "");
        new Thread(new Runnable() {
            @Override
            public void run() {
                doRemoveBackground(call, b64);
            }
        }).start();
    }

    private void doRemoveBackground(PluginCall call, String b64) {
        File modelFile = new File(modelDir(), "selfie_multiclass.tflite");
        if (!modelFile.exists()) {
            call.reject("還沒有下載去背的模型");
            return;
        }
        try {
            byte[] bytes = Base64.decode(b64, Base64.DEFAULT);
            Bitmap src = BitmapFactory.decodeByteArray(bytes, 0, bytes.length);
            if (src == null) {
                call.reject("這張圖讀不進來");
                return;
            }
            int w = 256, h = 256;
            Bitmap small = Bitmap.createScaledBitmap(src, w, h, true);
            ByteBuffer input = ByteBuffer.allocateDirect(w * h * 3 * 4).order(ByteOrder.nativeOrder());
            int[] px = new int[w * h];
            small.getPixels(px, 0, w, 0, 0, w, h);
            for (int p : px) {
                input.putFloat(((p >> 16) & 0xFF) / 255f);
                input.putFloat(((p >> 8) & 0xFF) / 255f);
                input.putFloat((p & 0xFF) / 255f);
            }
            input.rewind();

            float[][][][] out = new float[1][h][w][6];
            Interpreter interp = new Interpreter(modelFile, new Interpreter.Options());
            interp.run(input, out);
            interp.close();

            int ow = src.getWidth();
            int oh = src.getHeight();
            Bitmap outBmp = Bitmap.createBitmap(ow, oh, Bitmap.Config.ARGB_8888);
            int[] srcPx = new int[ow * oh];
            src.getPixels(srcPx, 0, ow, 0, 0, ow, oh);
            int[] dstPx = new int[ow * oh];
            for (int y = 0; y < oh; y++) {
                int sy = Math.min(h - 1, y * h / oh);
                for (int x = 0; x < ow; x++) {
                    int sx = Math.min(w - 1, x * w / ow);
                    float[] classes = out[0][sy][sx];
                    int best = 0;
                    for (int c = 1; c < classes.length; c++) {
                        if (classes[c] > classes[best]) best = c;
                    }
                    int color = srcPx[y * ow + x];
                    dstPx[y * ow + x] = best == 0 ? 0x00000000 : color;
                }
            }
            outBmp.setPixels(dstPx, 0, ow, 0, 0, ow, oh);

            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            outBmp.compress(Bitmap.CompressFormat.PNG, 100, bos);
            String out64 = Base64.encodeToString(bos.toByteArray(), Base64.NO_WRAP);

            JSObject ret = new JSObject();
            ret.put("imageBase64", out64);
            call.resolve(ret);
        } catch (Exception e) {
            Log.e("LocalModel", "removeBackground failed", e);
            call.reject("去背失敗：" + (e.getMessage() == null ? "未知錯誤" : e.getMessage()));
        }
    }
}

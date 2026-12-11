package com.cubelv.aicompany;

import android.util.Log;

import org.json.JSONArray;
import org.tensorflow.lite.Interpreter;

import java.io.DataInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.InputStream;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.FloatBuffer;
import java.nio.IntBuffer;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Map;

/**
 * Whisper tiny（LiteRT 單檔）在手機上跑：mel 頻譜 → encode → 逐字解碼 → 文字。
 *
 * 模型檔裡有兩個簽章：
 *   encode：輸入 [1,80,3000] 的 mel，輸出 [1,1500,384]
 *   decode：輸入 encoder 輸出、最多 128 個 token、因果遮罩，輸出 [1,128,51865] 的分數
 * 解碼是一步一步來：每次多一個字，就把整段 128 格重跑一次。
 */
final class WhisperEngine {

    private static final String TAG = "Whisper";
    private static final int N_MELS = 80;
    private static final int N_FFT = 400;
    private static final int HOP = 160;
    private static final int SR = 16000;
    private static final int BINS = N_FFT / 2 + 1;      // 201
    private static final int MAX_FRAMES = 3000;         // 30 秒
    private static final int MAX_TOK = 128;
    private static final int EOT = 50257;
    private static final int SOT = 50258;
    private static final int TRANSCRIBE = 50359;
    private static final int NO_TIMESTAMPS = 50363;

    /** Whisper 的語言代號（跟模型裡的特殊 token 對得上） */
    private static final Map<String, Integer> LANG_TOKENS = new HashMap<>();

    static {
        LANG_TOKENS.put("en", 50259);
        LANG_TOKENS.put("zh", 50260);
        LANG_TOKENS.put("de", 50261);
        LANG_TOKENS.put("es", 50262);
        LANG_TOKENS.put("ru", 50263);
        LANG_TOKENS.put("ko", 50264);
        LANG_TOKENS.put("fr", 50265);
        LANG_TOKENS.put("ja", 50266);
    }

    private final Interpreter tflite;
    private final String[] vocab;

    /* 視窗與三角函數表：每個檔只算一次 */
    private final float[] win = new float[N_FFT];
    private final float[] cosTab = new float[BINS * N_FFT];
    private final float[] sinTab = new float[BINS * N_FFT];
    /** Slaney mel 濾波器，80 列 × 201 行 */
    private final float[] melFb = new float[N_MELS * BINS];

    static boolean available(File model, File vocabFile) {
        return model.isFile() && model.length() > 1024 * 1024 && vocabFile.isFile();
    }

    WhisperEngine(File model, InputStream vocabStream) throws Exception {
        Interpreter.Options opt = new Interpreter.Options();
        // 固定 2 緒：手機上 4 緒的記憶體尖峰反而容易把 App 撐掉
        opt.setNumThreads(2);
        tflite = new Interpreter(model, opt);
        vocab = readVocab(vocabStream);
        for (int i = 0; i < N_FFT; i++) {
            win[i] = (float) (0.5 - 0.5 * Math.cos(2 * Math.PI * i / N_FFT));
        }
        for (int k = 0; k < BINS; k++) {
            for (int n = 0; n < N_FFT; n++) {
                double a = 2 * Math.PI * k * n / (double) N_FFT;
                cosTab[k * N_FFT + n] = (float) Math.cos(a);
                sinTab[k * N_FFT + n] = (float) Math.sin(a);
            }
        }
        buildMel();
    }

    private static String[] readVocab(InputStream in) throws Exception {
        DataInputStream din = new DataInputStream(in);
        byte[] magic = new byte[4];
        din.readFully(magic);
        if (!new String(magic, StandardCharsets.US_ASCII).equals("WHV1")) {
            throw new Exception("字典檔格式不對");
        }
        // 產生字典的程式用小端序寫數量與每筆長度（99 CA 00 00 = 51865）；
        // 舊版這裡用大端序讀，第一筆就把 1 讀成 256，整份錯位後 EOF。
        int n = Integer.reverseBytes(din.readInt());
        if (n < 1000 || n > 300000) {
            throw new Exception("字典檔筆數不對（" + n + "），檔案可能損壞");
        }
        String[] arr = new String[n];
        byte[] buf = new byte[1024];
        for (int i = 0; i < n; i++) {
            int len = din.readUnsignedByte() | (din.readUnsignedByte() << 8);
            if (len > 512) {
                throw new Exception("字典檔第 " + i + " 筆長度不對（" + len + "）");
            }
            if (len > buf.length) buf = new byte[len];
            din.readFully(buf, 0, len);
            arr[i] = new String(buf, 0, len, StandardCharsets.UTF_8);
        }
        return arr;
    }

    /* ------------------------------------------------------------ mel 頻譜 */

    private static double hzToMel(double f) {
        double fSp = 200.0 / 3;
        double mel = f / fSp;
        double minLogHz = 1000.0;
        double minLogMel = minLogHz / fSp;
        double logStep = Math.log(6.4) / 27.0;
        if (f >= minLogHz) mel = minLogMel + Math.log(f / minLogHz) / logStep;
        return mel;
    }

    private static double melToHz(double m) {
        double fSp = 200.0 / 3;
        double minLogHz = 1000.0;
        double minLogMel = minLogHz / fSp;
        double logStep = Math.log(6.4) / 27.0;
        if (m >= minLogMel) return minLogHz * Math.exp(logStep * (m - minLogMel));
        return fSp * m;
    }

    private void buildMel() {
        double fMax = SR / 2.0;
        double[] pts = new double[N_MELS + 2];
        for (int i = 0; i < pts.length; i++) {
            double mel = hzToMel(0) + (hzToMel(fMax) - hzToMel(0)) * i / (pts.length - 1);
            pts[i] = melToHz(mel);
        }
        for (int m = 0; m < N_MELS; m++) {
            double lo = pts[m], ce = pts[m + 1], hi = pts[m + 2];
            double norm = 2.0 / Math.max(hi - lo, 1e-10);
            for (int k = 0; k < BINS; k++) {
                double f = (SR / 2.0) * k / (BINS - 1);
                double v = Math.min((f - lo) / Math.max(ce - lo, 1e-10),
                        (hi - f) / Math.max(hi - ce, 1e-10));
                melFb[m * BINS + k] = (float) (Math.max(0, v) * norm);
            }
        }
    }

    /** 16 kHz 的 short 音訊 → [80][frames] 的正規化 log-mel（跟 Whisper 的公式一致） */
    private float[][] logMel(short[] pcm, int nSamples) {
        int frames = Math.min(MAX_FRAMES, 1 + nSamples / HOP);
        float[] mel = new float[N_MELS * frames];
        float[] power = new float[BINS];
        float[] re = new float[BINS];
        float[] im = new float[BINS];
        int pad = N_FFT / 2;
        int total = nSamples;
        for (int t = 0; t < frames; t++) {
            int start = t * HOP - pad;
            java.util.Arrays.fill(re, 0f);
            java.util.Arrays.fill(im, 0f);
            for (int n = 0; n < N_FFT; n++) {
                int idx = start + n;
                float s = 0f;
                if (idx >= 0 && idx < total) s = pcm[idx] / 32768f;
                else if (idx < 0) s = pcm[Math.min(total - 1, -idx)] / 32768f;         // 反射padding
                else s = pcm[Math.max(0, 2 * total - idx - 2)] / 32768f;
                float v = s * win[n];
                if (v == 0f) continue;
                for (int k = 0; k < BINS; k++) {
                    re[k] += v * cosTab[k * N_FFT + n];
                    im[k] -= v * sinTab[k * N_FFT + n];
                }
            }
            for (int k = 0; k < BINS; k++) power[k] = re[k] * re[k] + im[k] * im[k];
            for (int m = 0; m < N_MELS; m++) {
                float sum = 0f;
                int base = m * BINS;
                for (int k = 0; k < BINS; k++) sum += melFb[base + k] * power[k];
                mel[m * frames + t] = sum;
            }
        }
        float max = -1e30f;
        for (int i = 0; i < mel.length; i++) {
            mel[i] = (float) Math.log10(Math.max(mel[i], 1e-10));
            if (mel[i] > max) max = mel[i];
        }
        float floor = max - 8f;
        float padValue = (Math.max(-10f, floor) + 4f) / 4f;   // 30 秒窗後面補的是「安靜」
        float[][] out = new float[N_MELS][MAX_FRAMES];
        for (int m = 0; m < N_MELS; m++) {
            for (int t = 0; t < MAX_FRAMES; t++) {
                if (t < frames) {
                    out[m][t] = (Math.max(mel[m * frames + t], floor) + 4f) / 4f;
                } else {
                    out[m][t] = padValue;
                }
            }
        }
        return out;
    }

    /* ------------------------------------------------------------ 解碼 */

    /** 上一次自動判斷到的語言（給翻譯決定來源） */
    private volatile String lastLang = "en";

    String lastLang() {
        return lastLang;
    }

    /** 一句話轉成文字。lang 用 en／zh／ja／ko／auto（自動判斷） */
    synchronized String transcribe(short[] pcm, int nSamples, String lang) {
        float[][] mel = logMel(pcm, nSamples);
        ByteBuffer feat = ByteBuffer.allocateDirect(1 * N_MELS * MAX_FRAMES * 4)
                .order(ByteOrder.nativeOrder());
        for (int m = 0; m < N_MELS; m++) {
            for (int t = 0; t < MAX_FRAMES; t++) {
                feat.putFloat(mel[m][t]);
            }
        }
        feat.rewind();

        ByteBuffer hidden = ByteBuffer.allocateDirect(1 * 1500 * 384 * 4)
                .order(ByteOrder.nativeOrder());
        Map<String, Object> encIn = new HashMap<>();
        encIn.put("args_0", feat);
        Map<String, Object> encOut = new HashMap<>();
        encOut.put("output_0", hidden);
        try {
            tflite.runSignature(encIn, encOut, "encode");
        } catch (Throwable t) {
            Log.w(TAG, "runSignature 不支援，退回一次推論", t);
            throw new RuntimeException("這台手機的推論引擎太舊，跑不動 Whisper");
        }

        hidden.rewind();
        ByteBuffer tokens = ByteBuffer.allocateDirect(1 * MAX_TOK * 4).order(ByteOrder.nativeOrder());
        ByteBuffer mask = ByteBuffer.allocateDirect(1 * 1 * MAX_TOK * MAX_TOK * 4)
                .order(ByteOrder.nativeOrder());
        for (int i = 0; i < MAX_TOK; i++) {
            for (int j = 0; j < MAX_TOK; j++) {
                mask.putFloat(j <= i ? 0f : -1e30f);
            }
        }
        mask.rewind();
        ByteBuffer logits = ByteBuffer.allocateDirect(1 * MAX_TOK * 51865 * 4)
                .order(ByteOrder.nativeOrder());

        IntBuffer tokView = tokens.asIntBuffer();
        FloatBuffer logitView = logits.asFloatBuffer();

        String useLang = lang;
        if (useLang == null || useLang.isEmpty() || "auto".equalsIgnoreCase(useLang)) {
            useLang = detectLang(hidden, logits);
        }
        lastLang = useLang;

        int[] ids = new int[MAX_TOK];
        int n = 0;
        ids[n++] = SOT;
        Integer lt = LANG_TOKENS.get(useLang);
        ids[n++] = lt != null ? lt : LANG_TOKENS.get("en");
        ids[n++] = TRANSCRIBE;
        ids[n++] = NO_TIMESTAMPS;

        StringBuilder sb = new StringBuilder();

        for (int step = 0; step < MAX_TOK - 5; step++) {
            tokView.clear();
            for (int i = 0; i < MAX_TOK; i++) tokView.put(i, i < n ? ids[i] : 0);
            try {
                runDecode(hidden, tokens, mask, logits);
            } catch (Throwable t) {
                throw new RuntimeException("Whisper 解碼失敗：" + t.getMessage());
            }
            int pos = Math.min(n, MAX_TOK) - 1;
            int base = pos * 51865;
            int best = 0;
            float bestV = -Float.MAX_VALUE;
            for (int v = 0; v < 51865; v++) {
                float s = logitView.get(base + v);
                if (s > bestV) {
                    bestV = s;
                    best = v;
                }
            }
            if (best == EOT) break;
            ids[n++] = best;
            appendText(sb, best);
            if (n >= MAX_TOK - 1) break;
        }
        return sb.toString().trim();
    }

    /**
     * 跑一次解碼。每次進來都把 hidden／tokens／mask／logits 的位置歸零：
     * 推論引擎跑完會把緩衝區停在尾端，接著再跑一次（自動判斷語言後接正式解碼）
     * 就會拿到空資料，原生層直接閃退。0.12.0 的閃退就是這樣來的。
     */
    private void runDecode(ByteBuffer hidden, ByteBuffer tokens, ByteBuffer mask, ByteBuffer logits) {
        hidden.rewind();
        tokens.rewind();
        mask.rewind();
        logits.rewind();
        Map<String, Object> decIn = new HashMap<>();
        Map<String, Object> decOut = new HashMap<>();
        decIn.put("args_0", hidden);
        decIn.put("args_1", tokens);
        decIn.put("args_2", mask);
        decOut.put("output_0", logits);
        tflite.runSignature(decIn, decOut, "decode");
    }

    /**
     * 自動判斷語言：先只送 SOT，看模型下一個字最想接哪個語言 token。
     * 用自己的一組緩衝區，跑完就丟掉，絕不動到正式解碼的資料。
     * 只分得出中／英／日／韓；其他語言一律當英文。
     */
    private String detectLang(ByteBuffer hidden, ByteBuffer logits) {
        final int[] languageTokens = {50259, 50260, 50261, 50262, 50263, 50264, 50265, 50266};
        ByteBuffer tokens = ByteBuffer.allocateDirect(1 * MAX_TOK * 4).order(ByteOrder.nativeOrder());
        ByteBuffer mask = ByteBuffer.allocateDirect(1 * 1 * MAX_TOK * MAX_TOK * 4)
                .order(ByteOrder.nativeOrder());
        IntBuffer tv = tokens.asIntBuffer();
        for (int i = 0; i < MAX_TOK; i++) {
            tv.put(i, i == 0 ? SOT : 0);
            for (int j = 0; j < MAX_TOK; j++) {
                mask.putFloat(j <= i ? 0f : -1e30f);
            }
        }
        try {
            runDecode(hidden, tokens, mask, logits);
            FloatBuffer logitView = logits.asFloatBuffer();
            int bestTok = 50259;
            float bestScore = -Float.MAX_VALUE;
            for (int tok : languageTokens) {
                float s = logitView.get(tok);
                if (s > bestScore) {
                    bestScore = s;
                    bestTok = tok;
                }
            }
            switch (bestTok) {
                case 50260:
                    return "zh";
                case 50264:
                    return "ko";
                case 50266:
                    return "ja";
                default:
                    return "en";
            }
        } catch (Throwable t) {
            Log.w(TAG, "自動判斷語言失敗，當成英文", t);
            return "en";
        }
    }

    /* ------------------------------------------------------------ 文字還原 */

    private static final int[] BYTE_ENC = new int[256];
    private static final Map<Integer, Integer> CHAR_BACK = new HashMap<>();

    static {
        java.util.List<Integer> bs = new java.util.ArrayList<>();
        for (int b = '!'; b <= '~'; b++) bs.add(b);
        for (int b = 0xA1; b <= 0xAC; b++) bs.add(b);
        for (int b = 0xAE; b <= 0xFF; b++) bs.add(b);
        java.util.List<Integer> cs = new java.util.ArrayList<>(bs);
        int extra = 0;
        for (int b = 0; b < 256; b++) {
            if (!bs.contains(b)) {
                bs.add(b);
                cs.add(256 + extra);
                extra++;
            }
        }
        for (int i = 0; i < bs.size(); i++) {
            BYTE_ENC[bs.get(i)] = cs.get(i);
            CHAR_BACK.put(cs.get(i), bs.get(i));
        }
    }

    private void appendText(StringBuilder sb, int id) {
        if (id < 0 || id >= vocab.length) return;
        String s = vocab[id];
        if (s == null || s.isEmpty()) return;
        if (s.startsWith("<|") && s.endsWith("|>")) return;
        ByteBuffer bytes = ByteBuffer.allocate(s.length() * 4);
        for (int i = 0; i < s.length(); i++) {
            int cp = s.charAt(i);
            Integer b = CHAR_BACK.get(cp);
            if (b != null) {
                bytes.put((byte) (int) b);
            } else {
                byte[] u = String.valueOf((char) cp).getBytes(StandardCharsets.UTF_8);
                bytes.put(u);
            }
        }
        sb.append(new String(bytes.array(), 0, bytes.position(), StandardCharsets.UTF_8));
    }

    void close() {
        try {
            tflite.close();
        } catch (Throwable ignored) {
        }
    }

    static JSONArray langList() {
        JSONArray a = new JSONArray();
        a.put("en");
        a.put("zh");
        a.put("ja");
        a.put("ko");
        return a;
    }
}

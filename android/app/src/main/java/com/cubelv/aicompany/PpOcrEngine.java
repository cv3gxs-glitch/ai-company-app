package com.cubelv.aicompany;

import android.graphics.Bitmap;
import android.util.Log;

import ai.onnxruntime.OnnxTensor;
import ai.onnxruntime.OrtEnvironment;
import ai.onnxruntime.OrtSession;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileInputStream;
import java.io.InputStreamReader;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.FloatBuffer;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.List;

/**
 * PP-OCRv5（手機版）離線文字辨識：先用偵測模型找出每一行文字的位置，
 * 再把每一行裁下來交給辨識模型逐字讀，最後接成一段文字。
 *
 * 兩個模型都是 ONNX，走 ONNX Runtime；偵測模型輸入 [1,3,H,W]、輸出機率圖，
 * 辨識模型輸入 [1,3,48,W]、輸出每個位置的字元分數。
 * PaddleOCR 訓練時就是餵 BGR，這裡照同樣的通道順序，數字才會對得上。
 */
final class PpOcrEngine {

    private static final String TAG = "PpOcr";

    /** 機率超過這個值才當成文字 */
    private static final float DET_THRESH = 0.3f;
    /** 整塊的平均分數要超過這個值才留下 */
    private static final float BOX_THRESH = 0.5f;
    /** 往外擴張的比例：太小會把字的邊切掉，太大會黏到隔壁行 */
    private static final float UNCLIP_RATIO = 1.6f;
    /** 偵測前最長邊縮到多少（越大越準、越慢）；預設 960，可在設定裡調 */
    private int maxSide = 960;
    private static final int REC_H = 48;
    private static final int REC_MAX_W = 640;

    private final OrtEnvironment env;
    private final OrtSession det;
    private final OrtSession rec;
    private final String detIn;
    private final String recIn;
    private final List<String> dict;
    private boolean closed = false;

    PpOcrEngine(File detFile, File recFile, File dictFile) throws Exception {
        env = OrtEnvironment.getEnvironment();
        OrtSession.SessionOptions opt = new OrtSession.SessionOptions();
        opt.setIntraOpNumThreads(2);
        det = env.createSession(detFile.getAbsolutePath(), opt);
        rec = env.createSession(recFile.getAbsolutePath(), opt);
        detIn = det.getInputNames().iterator().next();
        recIn = rec.getInputNames().iterator().next();
        dict = loadDict(dictFile);
        Log.i(TAG, "PP-OCRv5 就緒，字典 " + dict.size() + " 字");
    }

    void setMaxSide(int side) {
        maxSide = Math.max(320, Math.min(1920, side));
    }

    private static List<String> loadDict(File file) throws Exception {
        List<String> out = new ArrayList<>();
        BufferedReader br = new BufferedReader(new InputStreamReader(
                new FileInputStream(file), StandardCharsets.UTF_8));
        String line;
        while ((line = br.readLine()) != null) out.add(line);
        br.close();
        return out;
    }

    /** 整張圖轉成文字：每個偵測到的文字區塊一行 */
    synchronized String recognize(Bitmap src) throws Exception {
        if (closed) throw new IllegalStateException("PP-OCRv5 已關閉");
        List<int[]> boxes = detect(src);
        StringBuilder sb = new StringBuilder();
        for (int[] b : boxes) {
            String line = readLine(src, b[0], b[1], b[2], b[3]);
            if (line == null) continue;
            line = line.trim();
            if (line.isEmpty()) continue;
            if (sb.length() > 0) sb.append('\n');
            sb.append(line);
        }
        Log.i(TAG, "辨識完成：" + boxes.size() + " 塊");
        return sb.toString();
    }

    /* ---------------------------------------------------------- 找文字位置 */

    private List<int[]> detect(Bitmap src) throws Exception {
        int sw = src.getWidth();
        int sh = src.getHeight();
        float ratio = Math.min(1f, maxSide / (float) Math.max(sw, sh));
        int nw = Math.max(32, Math.round(sw * ratio / 32f) * 32);
        int nh = Math.max(32, Math.round(sh * ratio / 32f) * 32);
        Bitmap small = Bitmap.createScaledBitmap(src, nw, nh, true);
        int[] px = new int[nw * nh];
        small.getPixels(px, 0, nw, 0, 0, nw, nh);

        int n = nw * nh;
        ByteBuffer bb = ByteBuffer.allocateDirect(3 * n * 4).order(ByteOrder.nativeOrder());
        FloatBuffer fb = bb.asFloatBuffer();
        for (int i = 0; i < n; i++) {
            int p = px[i];
            // BGR，ImageNet 正規化；跟 PaddleOCR 訓練時的順序一致
            fb.put(i, (((p) & 0xFF) / 255f - 0.485f) / 0.229f);
            fb.put(n + i, (((p >> 8) & 0xFF) / 255f - 0.456f) / 0.224f);
            fb.put(2 * n + i, (((p >> 16) & 0xFF) / 255f - 0.406f) / 0.225f);
        }

        float[][][][] prob;
        try (OnnxTensor in = OnnxTensor.createTensor(env, fb, new long[]{1, 3, nh, nw});
             OrtSession.Result res = det.run(Collections.singletonMap(detIn, in))) {
            prob = (float[][][][]) res.get(0).getValue();
        }

        int ph = prob[0][0].length;
        int pw = prob[0][0][0].length;
        int pn = ph * pw;
        boolean[] on = new boolean[pn];
        for (int y = 0; y < ph; y++) {
            float[] row = prob[0][0][y];
            for (int x = 0; x < pw; x++) on[y * pw + x] = row[x] > DET_THRESH;
        }

        // 連通區域：把相連的「是文字」格子黏成一塊，取外框
        int[] stack = new int[pn];
        int[] seen = new int[pn];
        List<int[]> boxes = new ArrayList<>();
        int mark = 0;
        for (int start = 0; start < pn; start++) {
            if (!on[start] || seen[start] != 0) continue;
            mark++;
            int top = 0;
            stack[top++] = start;
            seen[start] = mark;
            int minX = pw, maxX = -1, minY = ph, maxY = -1, count = 0;
            while (top > 0) {
                int idx = stack[--top];
                int y = idx / pw;
                int x = idx - y * pw;
                count++;
                if (x < minX) minX = x;
                if (x > maxX) maxX = x;
                if (y < minY) minY = y;
                if (y > maxY) maxY = y;
                for (int dy = -1; dy <= 1; dy++) {
                    int ny = y + dy;
                    if (ny < 0 || ny >= ph) continue;
                    for (int dx = -1; dx <= 1; dx++) {
                        int nx = x + dx;
                        if (nx < 0 || nx >= pw) continue;
                        int ni = ny * pw + nx;
                        if (!on[ni] || seen[ni] != 0) continue;
                        seen[ni] = mark;
                        stack[top++] = ni;
                    }
                }
            }
            if (count < 4) continue;
            float sum = 0f;
            for (int y = minY; y <= maxY; y++) {
                float[] row = prob[0][0][y];
                for (int x = minX; x <= maxX; x++) {
                    if (seen[y * pw + x] == mark && on[y * pw + x]) sum += row[x];
                }
            }
            float score = sum / Math.max(1, count);
            int bw = maxX - minX + 1;
            int bh = maxY - minY + 1;
            if (score < BOX_THRESH || bw < 3 || bh < 3) continue;

            // 往外擴一點，字的邊緣才不會被切掉
            float d = Math.max(1f, (bw * bh) * UNCLIP_RATIO / Math.max(1f, 2f * (bw + bh)));
            int x0 = Math.max(0, Math.round(minX - d));
            int y0 = Math.max(0, Math.round(minY - d));
            int x1 = Math.min(pw - 1, Math.round(maxX + d));
            int y1 = Math.min(ph - 1, Math.round(maxY + d));

            // 換回原圖座標
            float kx = sw / (float) pw;
            float ky = sh / (float) ph;
            boxes.add(new int[]{
                    Math.max(0, Math.round(x0 * kx)),
                    Math.max(0, Math.round(y0 * ky)),
                    Math.min(sw, Math.round((x1 + 1) * kx)),
                    Math.min(sh, Math.round((y1 + 1) * ky))
            });
        }
        // 由上到下、由左到右，讀起來才順
        boxes.sort(new Comparator<int[]>() {
            @Override
            public int compare(int[] a, int[] b) {
                if (Math.abs(a[1] - b[1]) > 14) return Integer.compare(a[1], b[1]);
                return Integer.compare(a[0], b[0]);
            }
        });
        return boxes;
    }

    /* ------------------------------------------------------------ 讀每一行 */

    private String readLine(Bitmap src, int x0, int y0, int x1, int y1) throws Exception {
        int sw = src.getWidth();
        int sh = src.getHeight();
        x0 = Math.max(0, Math.min(sw - 1, x0));
        y0 = Math.max(0, Math.min(sh - 1, y0));
        x1 = Math.max(x0 + 1, Math.min(sw, x1));
        y1 = Math.max(y0 + 1, Math.min(sh, y1));
        int cw = x1 - x0;
        int ch = y1 - y0;
        if (cw < 2 || ch < 2) return "";

        Bitmap crop = Bitmap.createBitmap(src, x0, y0, cw, ch);
        int rw = Math.round(REC_H * (float) cw / ch);
        rw = Math.max(16, Math.min(REC_MAX_W, (rw + 7) / 8 * 8));
        Bitmap line = Bitmap.createScaledBitmap(crop, rw, REC_H, true);
        int[] px = new int[rw * REC_H];
        line.getPixels(px, 0, rw, 0, 0, rw, REC_H);

        int n = rw * REC_H;
        ByteBuffer bb = ByteBuffer.allocateDirect(3 * n * 4).order(ByteOrder.nativeOrder());
        FloatBuffer fb = bb.asFloatBuffer();
        for (int i = 0; i < n; i++) {
            int p = px[i];
            // BGR、mean 0.5 / std 0.5
            fb.put(i, ((p) & 0xFF) / 127.5f - 1f);
            fb.put(n + i, ((p >> 8) & 0xFF) / 127.5f - 1f);
            fb.put(2 * n + i, ((p >> 16) & 0xFF) / 127.5f - 1f);
        }

        float[][][] out;
        try (OnnxTensor in = OnnxTensor.createTensor(env, fb, new long[]{1, 3, REC_H, rw});
             OrtSession.Result res = rec.run(Collections.singletonMap(recIn, in))) {
            out = (float[][][]) res.get(0).getValue();
        }
        if (out == null || out.length == 0 || out[0].length == 0) return "";

        int steps = out[0].length;
        int classes = out[0][0].length;
        StringBuilder sb = new StringBuilder();
        int prev = 0;
        for (int t = 0; t < steps; t++) {
            float[] scores = out[0][t];
            int best = 0;
            float bestV = -Float.MAX_VALUE;
            for (int c = 0; c < classes; c++) {
                float v = scores[c];
                if (v > bestV) {
                    bestV = v;
                    best = c;
                }
            }
            // 0 是空白；連續重複只算一次
            if (best != 0 && best != prev) {
                int idx = best - 1;
                if (idx < dict.size()) sb.append(dict.get(idx));
                else if (idx == dict.size()) sb.append(' ');
            }
            prev = best;
        }
        return sb.toString();
    }

    synchronized void close() {
        closed = true;
        try {
            det.close();
        } catch (Throwable ignored) {
        }
        try {
            rec.close();
        } catch (Throwable ignored) {
        }
    }
}

package com.cubelv.aicompany;

import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.util.Log;

import ai.onnxruntime.OnnxTensor;
import ai.onnxruntime.OrtEnvironment;
import ai.onnxruntime.OrtSession;

import java.io.File;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.FloatBuffer;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.List;

/**
 * YOLO11n 即時物件辨識（v0.50.113）：標準 Ultralytics ONNX 匯出，
 * 輸入 [1,3,640,640] RGB 0～1，輸出 [1,84,8400]（cx,cy,w,h＋80 類分數；
 * 已是 sigmoid 後的信心值）。少數匯出工具會轉置成 [1,8400,84]，兩種都吃；
 * end-to-end 匯出 [1,N,6]（x1,y1,x2,y2,conf,class）也順手支援。
 * 前處理 letterbox 補灰邊（114），後處理信心門檻＋class-aware NMS。
 * 座標一律回原圖正規化（0～1，x/y 左上角＋w/h）。
 * 模型授權：Ultralytics YOLO11 為 AGPL-3.0（見地端模型卡說明）。
 */
final class YoloEngine {

    private static final String TAG = "Yolo";
    static final int INPUT = 640;
    private static final float NMS_IOU = 0.45f;
    private static final int MAX_BOXES = 50;

    /** COCO 80 類（英文原名，順序與模型輸出一致） */
    static final String[] LABELS = {
            "person", "bicycle", "car", "motorcycle", "airplane", "bus", "train", "truck",
            "boat", "traffic light", "fire hydrant", "stop sign", "parking meter", "bench",
            "bird", "cat", "dog", "horse", "sheep", "cow", "elephant", "bear", "zebra",
            "giraffe", "backpack", "umbrella", "handbag", "tie", "suitcase", "frisbee",
            "skis", "snowboard", "sports ball", "kite", "baseball bat", "baseball glove",
            "skateboard", "surfboard", "tennis racket", "bottle", "wine glass", "cup",
            "fork", "knife", "spoon", "bowl", "banana", "apple", "sandwich", "orange",
            "broccoli", "carrot", "hot dog", "pizza", "donut", "cake", "chair", "couch",
            "potted plant", "bed", "dining table", "toilet", "tv", "laptop", "mouse",
            "remote", "keyboard", "cell phone", "microwave", "oven", "toaster", "sink",
            "refrigerator", "book", "clock", "vase", "scissors", "teddy bear", "hair drier",
            "toothbrush"
    };

    /** COCO 80 類中文名（與 LABELS 同順序） */
    static final String[] LABELS_ZH = {
            "人", "腳踏車", "汽車", "機車", "飛機", "公車", "火車", "卡車",
            "船", "紅綠燈", "消防栓", "停車標誌", "停車計費表", "長椅",
            "鳥", "貓", "狗", "馬", "羊", "牛", "大象", "熊", "斑馬",
            "長頸鹿", "背包", "雨傘", "手提包", "領帶", "行李箱", "飛盤",
            "滑雪板", "單板滑雪", "運動球", "風箏", "棒球棒", "棒球手套",
            "滑板", "衝浪板", "網球拍", "瓶子", "酒杯", "杯子",
            "叉子", "刀子", "湯匙", "碗", "香蕉", "蘋果", "三明治", "橘子",
            "花椰菜", "紅蘿蔔", "熱狗", "披薩", "甜甜圈", "蛋糕", "椅子", "沙發",
            "盆栽", "床", "餐桌", "馬桶", "電視", "筆電", "滑鼠",
            "遙控器", "鍵盤", "手機", "微波爐", "烤箱", "烤麵包機", "水槽",
            "冰箱", "書", "時鐘", "花瓶", "剪刀", "泰迪熊", "吹風機",
            "牙刷"
    };

    static final class Detection {
        final int classId;
        final String label;
        final String labelZh;
        final float confidence;
        /** 原圖正規化座標：左上角 x/y ＋寬高 w/h（0～1） */
        final float x, y, w, h;

        Detection(int classId, float confidence, float x, float y, float w, float h) {
            this.classId = classId;
            this.label = classId >= 0 && classId < LABELS.length ? LABELS[classId] : "class" + classId;
            this.labelZh = classId >= 0 && classId < LABELS_ZH.length ? LABELS_ZH[classId] : this.label;
            this.confidence = confidence;
            this.x = x;
            this.y = y;
            this.w = w;
            this.h = h;
        }
    }

    private final OrtEnvironment env;
    private final OrtSession session;
    private final String inName;
    private boolean closed = false;

    YoloEngine(File model) throws Exception {
        env = OrtEnvironment.getEnvironment();
        OrtSession.SessionOptions opt = new OrtSession.SessionOptions();
        // 即時辨識吃 CPU：多開幾條執行緒換 FPS；大模型同時跑的情況由 releaseOthers 擋
        opt.setIntraOpNumThreads(Math.max(2, Math.min(4,
                Runtime.getRuntime().availableProcessors() / 2)));
        session = env.createSession(model.getAbsolutePath(), opt);
        inName = session.getInputNames().iterator().next();
        Log.i(TAG, "YOLO11n 就緒，輸入 " + inName);
    }

    /**
     * 辨識一張圖。confThresh 信心門檻（0.05～0.9，預設 0.35）。
     * 同步方法：呼叫端自己排隊（即時面板忙碌就跳幀），引擎不做佇列。
     */
    synchronized List<Detection> detect(Bitmap src, float confThresh) throws Exception {
        if (closed) throw new IllegalStateException("物件辨識模型已關閉");
        float thresh = Math.max(0.05f, Math.min(0.9f, confThresh));
        int sw = src.getWidth();
        int sh = src.getHeight();
        if (sw <= 0 || sh <= 0) return new ArrayList<>();

        // letterbox：等比縮進 640×640，剩下的補灰（114，與 Ultralytics 訓練一致）
        float scale = Math.min(INPUT / (float) sw, INPUT / (float) sh);
        int nw = Math.max(1, Math.round(sw * scale));
        int nh = Math.max(1, Math.round(sh * scale));
        int padX = (INPUT - nw) / 2;
        int padY = (INPUT - nh) / 2;
        Bitmap canvasBmp = Bitmap.createBitmap(INPUT, INPUT, Bitmap.Config.ARGB_8888);
        Canvas canvas = new Canvas(canvasBmp);
        canvas.drawColor(Color.rgb(114, 114, 114));
        Bitmap scaled = (nw == sw && nh == sh) ? src
                : Bitmap.createScaledBitmap(src, nw, nh, true);
        canvas.drawBitmap(scaled, padX, padY, new Paint(Paint.FILTER_BITMAP_FLAG));
        if (scaled != src) scaled.recycle();

        int n = INPUT * INPUT;
        int[] px = new int[n];
        canvasBmp.getPixels(px, 0, INPUT, 0, 0, INPUT, INPUT);
        canvasBmp.recycle();
        ByteBuffer bb = ByteBuffer.allocateDirect(3 * n * 4).order(ByteOrder.nativeOrder());
        FloatBuffer fb = bb.asFloatBuffer();
        for (int i = 0; i < n; i++) {
            int p = px[i];
            fb.put(i, ((p >> 16) & 0xFF) / 255f);
            fb.put(n + i, ((p >> 8) & 0xFF) / 255f);
            fb.put(2 * n + i, (p & 0xFF) / 255f);
        }

        Object raw;
        try (OnnxTensor in = OnnxTensor.createTensor(env, fb, new long[]{1, 3, INPUT, INPUT});
             OrtSession.Result res = session.run(Collections.singletonMap(inName, in))) {
            raw = res.get(0).getValue();
        }
        if (!(raw instanceof float[][][])) {
            throw new Exception("YOLO 輸出格式不認得（" +
                    (raw == null ? "null" : raw.getClass().getSimpleName()) + "）");
        }
        float[][][] out = (float[][][]) raw;
        if (out.length == 0 || out[0].length == 0) return new ArrayList<>();

        List<Detection> candidates = new ArrayList<>();
        int d1 = out[0].length;
        int d2 = out[0][0].length;
        if (d2 == 6 && d1 != 84) {
            // end-to-end：[1,N,6] = x1,y1,x2,y2,conf,class（640 座標）
            for (int i = 0; i < d1; i++) {
                float[] r = out[0][i];
                if (r[4] < thresh) continue;
                addBox(candidates, Math.round(r[5]), r[4],
                        r[0], r[1], r[2], r[3], padX, padY, scale, sw, sh);
            }
        } else if (d1 == 84 || (d1 < d2 && d1 >= 5)) {
            // 標準：[1,84,8400]，每欄一個候選框
            int cols = d2;
            int classes = Math.min(80, d1 - 4);
            for (int i = 0; i < cols; i++) {
                int best = -1;
                float bestV = thresh;
                for (int c = 0; c < classes; c++) {
                    float v = out[0][4 + c][i];
                    if (v > bestV) {
                        bestV = v;
                        best = c;
                    }
                }
                if (best < 0) continue;
                float cx = out[0][0][i], cy = out[0][1][i];
                float w = out[0][2][i], h = out[0][3][i];
                addBox(candidates, best, bestV,
                        cx - w / 2f, cy - h / 2f, cx + w / 2f, cy + h / 2f,
                        padX, padY, scale, sw, sh);
            }
        } else {
            // 轉置：[1,8400,84]，每列一個候選框
            int classes = Math.min(80, d2 - 4);
            for (int i = 0; i < d1; i++) {
                float[] r = out[0][i];
                int best = -1;
                float bestV = thresh;
                for (int c = 0; c < classes; c++) {
                    float v = r[4 + c];
                    if (v > bestV) {
                        bestV = v;
                        best = c;
                    }
                }
                if (best < 0) continue;
                addBox(candidates, best, bestV,
                        r[0] - r[2] / 2f, r[1] - r[3] / 2f,
                        r[0] + r[2] / 2f, r[1] + r[3] / 2f,
                        padX, padY, scale, sw, sh);
            }
        }
        return nms(candidates);
    }

    /** 640 letterbox 座標 → 原圖正規化座標，夾在畫面內；退化框丟掉 */
    private static void addBox(List<Detection> out, int classId, float conf,
                               float x1, float y1, float x2, float y2,
                               int padX, int padY, float scale, int sw, int sh) {
        float ox1 = (x1 - padX) / scale / sw;
        float oy1 = (y1 - padY) / scale / sh;
        float ox2 = (x2 - padX) / scale / sw;
        float oy2 = (y2 - padY) / scale / sh;
        ox1 = Math.max(0f, Math.min(1f, ox1));
        oy1 = Math.max(0f, Math.min(1f, oy1));
        ox2 = Math.max(0f, Math.min(1f, ox2));
        oy2 = Math.max(0f, Math.min(1f, oy2));
        if (ox2 - ox1 < 0.005f || oy2 - oy1 < 0.005f) return;
        out.add(new Detection(classId, conf, ox1, oy1, ox2 - ox1, oy2 - oy1));
    }

    /** class-aware NMS：同類重疊（IoU>0.45）只留信心最高的 */
    private static List<Detection> nms(List<Detection> candidates) {
        candidates.sort(new Comparator<Detection>() {
            @Override
            public int compare(Detection a, Detection b) {
                return Float.compare(b.confidence, a.confidence);
            }
        });
        List<Detection> kept = new ArrayList<>();
        for (Detection d : candidates) {
            boolean suppressed = false;
            for (Detection k : kept) {
                if (k.classId == d.classId && iou(k, d) > NMS_IOU) {
                    suppressed = true;
                    break;
                }
            }
            if (!suppressed) {
                kept.add(d);
                if (kept.size() >= MAX_BOXES) break;
            }
        }
        return kept;
    }

    private static float iou(Detection a, Detection b) {
        float x1 = Math.max(a.x, b.x);
        float y1 = Math.max(a.y, b.y);
        float x2 = Math.min(a.x + a.w, b.x + b.w);
        float y2 = Math.min(a.y + a.h, b.y + b.h);
        float inter = Math.max(0f, x2 - x1) * Math.max(0f, y2 - y1);
        float union = a.w * a.h + b.w * b.h - inter;
        return union <= 0f ? 0f : inter / union;
    }

    synchronized void close() {
        closed = true;
        try {
            session.close();
        } catch (Throwable ignored) {
        }
    }
}

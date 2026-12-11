package com.cubelv.aicompany;

import ai.onnxruntime.OnnxTensor;
import ai.onnxruntime.OrtEnvironment;
import ai.onnxruntime.OrtSession;

import java.io.File;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.FloatBuffer;
import java.util.Collections;

/**
 * 4x-UltraSharp 圖片放大：ESRGAN 架構的 ONNX 模型，固定放大 4 倍。
 * 輸入是 RGB、0～1、NCHW；輸出同樣是 NCHW 的 4 倍圖。
 */
final class UpscaleEngine {

    private final OrtEnvironment env;
    private final OrtSession session;
    private final String inName;
    private boolean closed = false;

    UpscaleEngine(File model) throws Exception {
        env = OrtEnvironment.getEnvironment();
        OrtSession.SessionOptions opt = new OrtSession.SessionOptions();
        opt.setIntraOpNumThreads(2);
        session = env.createSession(model.getAbsolutePath(), opt);
        inName = session.getInputNames().iterator().next();
    }

    /**
     * 跑一個 tile。
     *
     * @param chw 3 × h × w 的 RGB（0～1）
     * @param size 回填輸出寬高：size[0]=寬、size[1]=高
     * @return 3 × (4h) × (4w) 的 RGB（0～1）
     */
    synchronized float[] run(float[] chw, int w, int h, int[] size) throws Exception {
        if (closed) throw new IllegalStateException("放大模型已關閉");
        ByteBuffer bb = ByteBuffer.allocateDirect(chw.length * 4).order(ByteOrder.nativeOrder());
        FloatBuffer fb = bb.asFloatBuffer();
        fb.put(chw);
        fb.rewind();
        try (OnnxTensor in = OnnxTensor.createTensor(env, fb, new long[]{1, 3, h, w});
             OrtSession.Result res = session.run(Collections.singletonMap(inName, in))) {
            float[][][][] out = (float[][][][]) res.get(0).getValue();
            int oh = out[0][0].length;
            int ow = out[0][0][0].length;
            size[0] = ow;
            size[1] = oh;
            float[] flat = new float[3 * oh * ow];
            for (int c = 0; c < 3; c++) {
                for (int y = 0; y < oh; y++) {
                    System.arraycopy(out[0][c][y], 0, flat, c * oh * ow + y * ow, ow);
                }
            }
            return flat;
        }
    }

    synchronized void close() {
        closed = true;
        try {
            session.close();
        } catch (Throwable ignored) {
        }
    }
}

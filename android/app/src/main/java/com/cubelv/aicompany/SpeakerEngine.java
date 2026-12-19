package com.cubelv.aicompany;

import android.content.Context;

import com.k2fsa.sherpa.onnx.FastClusteringConfig;
import com.k2fsa.sherpa.onnx.OfflineSpeakerDiarization;
import com.k2fsa.sherpa.onnx.OfflineSpeakerDiarizationConfig;
import com.k2fsa.sherpa.onnx.OfflineSpeakerDiarizationSegment;
import com.k2fsa.sherpa.onnx.OfflineSpeakerSegmentationModelConfig;
import com.k2fsa.sherpa.onnx.OfflineSpeakerSegmentationPyannoteModelConfig;
import com.k2fsa.sherpa.onnx.OnlineStream;
import com.k2fsa.sherpa.onnx.SpeakerEmbeddingExtractor;
import com.k2fsa.sherpa.onnx.SpeakerEmbeddingExtractorConfig;

import java.io.File;
import java.util.ArrayList;
import java.util.List;

/**
 * 講者分離＋聲紋（sherpa-onnx）：pyannote segmentation-3.0 切段、
 * CAM++（3D-Speaker）抽聲紋、FastClustering 分群。
 * 模型在 filesDir/models/（地端模型頁「講者分離」下載的兩個檔）。
 * 共用一份實例；releaseOthers／刪模型／清全部時由 LocalModelPlugin 關掉。
 */
final class SpeakerEngine {

    static final String SEG_FILE = "segmentation-3.0.onnx";
    static final String EMB_FILE = "campplus_sv_zh_en_16k-common_advanced.onnx";
    static final long SEG_BYTES = 5992913L;
    static final long EMB_BYTES = 28281165L;
    /** 聲紋比對門檻：CAM++ 同一人通常 >0.6、不同人 <0.4，0.55 取中間偏嚴 */
    static final double MATCH_THRESHOLD = 0.55;
    /** 自動分群門檻（numClusters=-1 時用）；sherpa 範例常用 0.5 */
    private static final float CLUSTER_THRESHOLD = 0.5f;

    private static SpeakerEngine shared;

    static synchronized SpeakerEngine get(Context ctx) {
        if (shared == null) shared = new SpeakerEngine(ctx.getApplicationContext());
        return shared;
    }

    static synchronized void closeShared() {
        if (shared != null) {
            shared.close();
            shared = null;
        }
    }

    private final Context ctx;
    private OfflineSpeakerDiarization diarizer;
    private int diarizerClusters = Integer.MIN_VALUE;
    private SpeakerEmbeddingExtractor extractor;
    private boolean closed = false;

    private SpeakerEngine(Context ctx) {
        this.ctx = ctx;
    }

    private File modelDir() {
        return new File(ctx.getFilesDir(), "models");
    }

    File segModel() {
        return new File(modelDir(), SEG_FILE);
    }

    File embModel() {
        return new File(modelDir(), EMB_FILE);
    }

    /** 兩個檔都在、大小對，才算下載完成（半成品不硬跑） */
    boolean ready() {
        return segModel().length() == SEG_BYTES && embModel().length() == EMB_BYTES;
    }

    static boolean readyIn(Context ctx) {
        File dir = new File(ctx.getFilesDir(), "models");
        return new File(dir, SEG_FILE).length() == SEG_BYTES
                && new File(dir, EMB_FILE).length() == EMB_BYTES;
    }

    private synchronized OfflineSpeakerDiarization diarizer(int numSpeakers) throws Exception {
        if (closed) throw new IllegalStateException("講者分離引擎已關閉");
        if (!ready()) throw new Exception("講者分離模型還沒下載，先到「地端模型」下載");
        int clusters = numSpeakers > 0 ? numSpeakers : -1;
        if (diarizer != null && diarizerClusters != clusters) {
            // 人數變了就重建（setConfig 也行，但重建最單純、成本是載一次模型）
            try { diarizer.release(); } catch (Throwable ignored) {}
            diarizer = null;
        }
        if (diarizer == null) {
            OfflineSpeakerDiarizationConfig config = new OfflineSpeakerDiarizationConfig(
                    new OfflineSpeakerSegmentationModelConfig(
                            new OfflineSpeakerSegmentationPyannoteModelConfig(
                                    segModel().getAbsolutePath(), 0.1f),
                            2, false, "cpu"),
                    new SpeakerEmbeddingExtractorConfig(embModel().getAbsolutePath(), 2, false, "cpu"),
                    new FastClusteringConfig(clusters, CLUSTER_THRESHOLD, false),
                    0.3f, 0.5f);
            diarizer = new OfflineSpeakerDiarization(null, config);
            diarizerClusters = clusters;
        }
        return diarizer;
    }

    private synchronized SpeakerEmbeddingExtractor extractor() throws Exception {
        if (closed) throw new IllegalStateException("講者分離引擎已關閉");
        if (!ready()) throw new Exception("講者分離模型還沒下載，先到「地端模型」下載");
        if (extractor == null) {
            extractor = new SpeakerEmbeddingExtractor(null,
                    new SpeakerEmbeddingExtractorConfig(embModel().getAbsolutePath(), 2, false, "cpu"));
        }
        return extractor;
    }

    /**
     * 整段 16 kHz 單聲道 float PCM 分離講者。
     * 注意：process() 是同步原生呼叫，中途停不下來（取消要在呼叫前後檢查）。
     */
    List<SpeakerCore.Seg> diarize(float[] pcm16k, int numSpeakers) throws Exception {
        OfflineSpeakerDiarization d = diarizer(numSpeakers);
        OfflineSpeakerDiarizationSegment[] segs;
        synchronized (this) {
            segs = d.process(pcm16k);
        }
        List<SpeakerCore.Seg> out = new ArrayList<>();
        if (segs != null) {
            for (OfflineSpeakerDiarizationSegment s : segs) {
                if (s != null) out.add(new SpeakerCore.Seg(s.getStart(), s.getEnd(), s.getSpeaker()));
            }
        }
        return out;
    }

    /** 一段 16 kHz float PCM 的聲紋向量（正規化）；太短回 null */
    float[] embedding(float[] pcm16k) throws Exception {
        if (pcm16k == null || pcm16k.length < 8000) return null; // <0.5 秒抽不準
        SpeakerEmbeddingExtractor ex = extractor();
        synchronized (this) {
            OnlineStream stream = ex.createStream();
            try {
                stream.acceptWaveform(pcm16k, 16000);
                stream.inputFinished();
                if (!ex.isReady(stream)) return null;
                float[] emb = ex.compute(stream);
                if (emb == null || emb.length == 0) return null;
                double norm = 0;
                for (float v : emb) norm += (double) v * v;
                norm = Math.sqrt(norm);
                if (norm <= 0) return null;
                for (int i = 0; i < emb.length; i++) emb[i] = (float) (emb[i] / norm);
                return emb;
            } finally {
                try { stream.release(); } catch (Throwable ignored) {}
            }
        }
    }

    synchronized void close() {
        closed = true;
        if (diarizer != null) {
            try { diarizer.release(); } catch (Throwable ignored) {}
            diarizer = null;
        }
        if (extractor != null) {
            try { extractor.release(); } catch (Throwable ignored) {}
            extractor = null;
        }
    }
}

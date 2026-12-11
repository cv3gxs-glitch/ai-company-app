package com.cubelv.aicompany;

import com.k2fsa.sherpa.onnx.OfflineModelConfig;
import com.k2fsa.sherpa.onnx.OfflineRecognizer;
import com.k2fsa.sherpa.onnx.OfflineRecognizerConfig;
import com.k2fsa.sherpa.onnx.OfflineRecognizerResult;
import com.k2fsa.sherpa.onnx.OfflineSenseVoiceModelConfig;
import com.k2fsa.sherpa.onnx.OfflineStream;

import java.io.File;

/**
 * SenseVoice 語音辨識：中英日韓粵五語，非串流（一段音訊進去、文字直接出來）。
 * 走 sherpa-onnx，不需要 GPU。
 */
final class SenseVoiceEngine {

    private final OfflineRecognizer recognizer;
    private volatile String lastLang = "";
    private boolean closed = false;

    SenseVoiceEngine(File model, File tokens) {
        OfflineSenseVoiceModelConfig senseVoice =
                OfflineSenseVoiceModelConfig.builder()
                        .setModel(model.getAbsolutePath())
                        .build();

        OfflineModelConfig modelConfig =
                OfflineModelConfig.builder()
                        .setSenseVoice(senseVoice)
                        .setTokens(tokens.getAbsolutePath())
                        .setNumThreads(2)
                        .setDebug(false)
                        .build();

        OfflineRecognizerConfig config =
                OfflineRecognizerConfig.builder()
                        .setOfflineModelConfig(modelConfig)
                        .setDecodingMethod("greedy_search")
                        .build();

        recognizer = new OfflineRecognizer(config);
    }

    /**
     * 辨識一段 16 kHz、單聲道的音訊。
     *
     * @param pcm      16-bit PCM
     * @param nSamples 實際取樣點數
     * @return 辨識出的文字（可能為空字串）
     */
    synchronized String transcribe(short[] pcm, int nSamples) {
        if (closed) throw new IllegalStateException("語音模型已關閉");
        int n = Math.max(0, Math.min(nSamples, pcm.length));
        if (n == 0) return "";
        float[] samples = new float[n];
        for (int i = 0; i < n; i++) samples[i] = pcm[i] / 32768.0f;

        OfflineStream stream = recognizer.createStream();
        try {
            stream.acceptWaveform(samples, 16000);
            recognizer.decode(stream);
            OfflineRecognizerResult result = recognizer.getResult(stream);
            String lang = result.getLang();
            if (lang != null && !lang.isEmpty()) lastLang = lang;
            String text = result.getText();
            return text == null ? "" : text.trim();
        } finally {
            stream.release();
        }
    }

    /** 上一句判斷到的語言（zh／en／ja／ko／yue）；還沒辨識過回空字串 */
    String lastLang() {
        return lastLang;
    }

    synchronized void close() {
        closed = true;
        try {
            recognizer.release();
        } catch (Throwable ignored) {
        }
    }
}

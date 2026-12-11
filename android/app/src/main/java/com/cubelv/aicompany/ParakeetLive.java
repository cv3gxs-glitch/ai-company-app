package com.cubelv.aicompany;

import android.content.Context;
import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.util.Log;

import com.google.mediapipe.tasks.audio.audiotranscriber.AudioTranscriber;
import com.google.mediapipe.tasks.core.BaseOptions;

import java.io.File;

/**
 * Parakeet TDT 0.6B v3 即時聽寫（英歐語 25 種）。
 * 走 MediaPipe AudioTranscriber：內建 16k 重取樣與 log-mel，餵 16k 單聲道 float PCM 就好。
 * 一句話的切法：文字持續長大，遇到 0.7 秒安靜就把上次之後新增的那段當一句送出。
 */
final class ParakeetLive {

    private static final String TAG = "Parakeet";
    private static final int SR = 16000;

    interface Sink {
        void onState(String state, String message);

        void onLine(String text, String translation);

        void onInterim(String text);
    }

    private final Context ctx;
    private final File model;
    private final String from;
    private final Sink sink;
    /** 翻好一句就交回去（通常是 LiveTranslator.translateOnce） */
    private final java.util.function.BiConsumer<String, java.util.function.BiConsumer<String, String>> translator;

    private AudioTranscriber transcriber;
    private AudioRecord record;
    private Thread reader;
    private volatile boolean running = false;

    ParakeetLive(Context ctx, File model, String from, Sink sink,
                 java.util.function.BiConsumer<String, java.util.function.BiConsumer<String, String>> translator) {
        this.ctx = ctx;
        this.model = model;
        this.from = from;
        this.sink = sink;
        this.translator = translator;
    }

    static boolean ready(File model) {
        return model != null && model.length() > 100L * 1024 * 1024;
    }

    /** 一段錄音一次轉完（按住說話、附加音檔都用這個） */
    static String transcribeClip(Context ctx, File model, float[] pcm) throws Exception {
        AudioTranscriber t = AudioTranscriber.createFromOptions(ctx, options(ctx, model, false));
        try {
            t.prewarm();
            return t.transcribe(pcm, true).getText();
        } finally {
            try {
                t.close();
            } catch (Throwable ignored) {
            }
        }
    }

    private static AudioTranscriber.AudioTranscriberOptions options(Context ctx, File model, boolean interim) {
        BaseOptions base = BaseOptions.builder()
                .setModelAssetPath(model.getAbsolutePath())
                .build();
        return AudioTranscriber.AudioTranscriberOptions.builder()
                .setBaseOptions(base)
                .setSampleRateHz(SR)
                .setEnableInterimResults(interim)
                .build();
    }

    void start() {
        try {
            transcriber = AudioTranscriber.createFromOptions(ctx, options(ctx, model, true));
            transcriber.prewarm();

            int min = AudioRecord.getMinBufferSize(SR, AudioFormat.CHANNEL_IN_MONO,
                    AudioFormat.ENCODING_PCM_FLOAT);
            int bufSize = Math.max(min, SR * 4); // 至少一秒，float 一個點 4 bytes
            record = new AudioRecord(MediaRecorder.AudioSource.MIC, SR,
                    AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_FLOAT, bufSize);
            if (record.getState() != AudioRecord.STATE_INITIALIZED) {
                sink.onState("error", "麥克風開不起來，可能有其他程式正在用。");
                return;
            }
            running = true;
            record.startRecording();
            sink.onState("listening", "正在聽…（Parakeet）");
            reader = new Thread(this::loop, "parakeet-mic");
            reader.start();
        } catch (Throwable e) {
            Log.e(TAG, "start failed", e);
            running = false;
            safeRelease();
            sink.onState("error", "Parakeet 開不起來：" + msg(e));
        }
    }

    private void loop() {
        float[] buf = new float[3200]; // 200 ms
        String lastText = "";
        int emitted = 0;               // 已經當成一句送出去的長度（用 lastText 的字元數算）
        int silence = 0;               // 安靜的取樣點數

        while (running) {
            AudioRecord r = record;
            if (r == null) break;
            int n;
            try {
                n = r.read(buf, 0, buf.length, AudioRecord.READ_BLOCKING);
            } catch (Throwable e) {
                if (running) Log.w(TAG, "read failed", e);
                break;
            }
            if (n <= 0) continue;

            double sum = 0;
            for (int i = 0; i < n; i++) sum += (double) buf[i] * buf[i];
            double rms = Math.sqrt(sum / n);
            if (rms < 0.01) silence += n;
            else silence = 0;

            String text = "";
            try {
                AudioTranscriber t = transcriber;
                if (t != null) text = t.transcribe(java.util.Arrays.copyOf(buf, n)).getText();
            } catch (Throwable e) {
                Log.w(TAG, "transcribe failed", e);
            }
            if (text == null) text = "";
            text = text.trim();
            if (text.length() < lastText.length() || !text.startsWith(lastText.substring(0, Math.min(8, lastText.length())))) {
                // 模型自己重新開始一段：把游標歸零，避免整段重送
                if (text.length() < lastText.length()) emitted = Math.min(emitted, text.length());
            }
            lastText = text;

            if (text.length() > emitted) {
                String tail = text.substring(emitted).trim();
                if (!tail.isEmpty()) sink.onInterim(text);
            }

            if (silence >= SR * 7 / 10 && text.length() > emitted) {
                final String line = text.substring(emitted).trim();
                emitted = text.length();
                silence = 0;
                if (!line.isEmpty()) emit(line);
            }
        }
        // 收尾：把最後還沒送出的那句送出去
        if (lastText.length() > emitted) {
            String line = lastText.substring(emitted).trim();
            if (!line.isEmpty()) emit(line);
        }
    }

    private void emit(final String text) {
        if (translator == null) {
            sink.onLine(text, "");
            return;
        }
        translator.accept(text, new java.util.function.BiConsumer<String, String>() {
            @Override
            public void accept(String out, String err) {
                sink.onLine(text, out == null ? "" : out);
            }
        });
    }

    void stop() {
        running = false;
        AudioRecord r = record;
        if (r != null) {
            try {
                r.stop();
            } catch (Throwable ignored) {
            }
        }
        Thread th = reader;
        if (th != null) {
            try {
                th.join(1500);
            } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
            }
        }
        safeRelease();
        sink.onState("idle", "");
    }

    private void safeRelease() {
        AudioRecord r = record;
        record = null;
        if (r != null) {
            try {
                r.release();
            } catch (Throwable ignored) {
            }
        }
        AudioTranscriber t = transcriber;
        transcriber = null;
        if (t != null) {
            try {
                t.close();
            } catch (Throwable ignored) {
            }
        }
    }

    private static String msg(Throwable e) {
        String m = e.getMessage();
        return m == null || m.isEmpty() ? e.getClass().getSimpleName() : m;
    }
}

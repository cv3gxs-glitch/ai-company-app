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
 *
 * 注意兩件事：
 * 1. 這個轉譯器是「有狀態的串流」，音訊要照順序餵；停止時要呼叫 finishStream()
 *    把剩下的音訊收尾，不能邊轉譯邊 close，否則原生層會直接閃退。
 * 2. 安靜的時候模型會把上一句再唸一次，這裡用「跟上一句幾乎一樣就丟掉」擋掉。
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
    /** 停止時執行緒還沒結束：交給執行緒自己收尾時關閉，避免在轉譯中關掉模型 */
    private volatile boolean pendingClose = false;

    private String lastEmitted = "";
    private long lastEmitAt = 0;

    /** 一句話講完停多久算講完（預設 0.7 秒，可在設定裡調） */
    private int silenceMs = 700;

    static boolean ready(File model) {
        return model != null && model.length() > 100L * 1024 * 1024;
    }

    /** 只把模型載進來、不開麥克風；載得起來代表等下按聽譯不會死在半路 */
    static void selfTest(Context ctx, File model) throws Exception {
        AudioTranscriber t = AudioTranscriber.createFromOptions(ctx, options(ctx, model, false));
        try {
            t.prewarm();
        } finally {
            try {
                t.close();
            } catch (Throwable ignored) {
            }
        }
    }

    ParakeetLive(Context ctx, File model, String from, Sink sink,
                 java.util.function.BiConsumer<String, java.util.function.BiConsumer<String, String>> translator) {
        this.ctx = ctx;
        this.model = model;
        this.from = from;
        this.sink = sink;
        this.translator = translator;
    }

    void setSilenceMs(int ms) {
        silenceMs = Math.max(200, Math.min(3000, ms));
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
            int bufSize = Math.max(min, SR * 4);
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
            closeAll();
            sink.onState("error", "Parakeet 開不起來：" + msg(e));
        }
    }

    private void loop() {
        float[] buf = new float[3200]; // 200 ms
        String lastText = "";
        int emitted = 0;               // 已經當成一句送出去的長度（用字元數算）
        int silence = 0;               // 安靜的取樣點數

        try {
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
                if (text.length() < lastText.length()) {
                    // 模型自己重新開始一段：游標不要超過新的長度
                    emitted = Math.min(emitted, text.length());
                }
                lastText = text;

                if (text.length() > emitted) {
                    String tail = text.substring(emitted).trim();
                    if (!tail.isEmpty()) sink.onInterim(text);
                }

                if (silence >= SR * silenceMs / 1000 && text.length() > emitted) {
                    final String line = text.substring(emitted).trim();
                    emitted = text.length();
                    silence = 0;
                    if (!line.isEmpty()) emit(line);
                }
            }

            // 正常停下來：把緩衝的音訊收尾，結果通常是最後半句
            AudioTranscriber t = transcriber;
            if (t != null) {
                try {
                    String tail = t.finishStream().getText();
                    if (tail == null) tail = "";
                    tail = tail.trim();
                    if (tail.length() > lastText.length()) {
                        String line = tail.substring(lastText.length()).trim();
                        if (!line.isEmpty()) emit(line);
                    }
                } catch (Throwable e) {
                    Log.w(TAG, "finishStream failed", e);
                }
            }
        } finally {
            // 只讓收尾的這條執行緒關模型，停止當下不會在轉譯中把模型關掉
            closeAll();
        }
    }

    /** 同一句在 8 秒內重複出現就丟掉（安靜時模型會重唸上一句） */
    private boolean duplicate(String key) {
        long now = System.currentTimeMillis();
        if (now - lastEmitAt < 8000 && !lastEmitted.isEmpty()
                && (key.equals(lastEmitted) || lastEmitted.endsWith(key) || key.endsWith(lastEmitted))) {
            return true;
        }
        lastEmitted = key;
        lastEmitAt = now;
        return false;
    }

    private void emit(final String text) {
        final String key = text.trim();
        if (key.isEmpty()) return;
        if (duplicate(key)) return;
        if (translator == null) {
            sink.onLine(key, "");
            return;
        }
        translator.accept(key, new java.util.function.BiConsumer<String, String>() {
            @Override
            public void accept(String out, String err) {
                sink.onLine(key, out == null ? "" : out);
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
                // 等最後一段轉完；等不到就讓執行緒自己收尾時關模型
                th.join(6000);
            } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
            }
        }
        if (th == null || !th.isAlive()) {
            closeAll();
        } else {
            pendingClose = true;
        }
        sink.onState("idle", "");
    }

    private void closeAll() {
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

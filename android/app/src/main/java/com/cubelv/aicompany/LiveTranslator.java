package com.cubelv.aicompany;

import android.Manifest;
import android.content.pm.PackageManager;
import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.util.Log;

import androidx.core.content.ContextCompat;

import com.google.mlkit.common.model.DownloadConditions;
import com.google.mlkit.nl.translate.TranslateLanguage;
import com.google.mlkit.nl.translate.Translation;
import com.google.mlkit.nl.translate.Translator;
import com.google.mlkit.nl.translate.TranslatorOptions;

import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * 即時聽翻譯：麥克風收音 → 斷句 → SenseVoice 轉文字（地端）→ 離線翻譯 → 交給畫面。
 * 一句講完（安靜約 0.7 秒）就送一次，字幕因此會慢一句，但完全在手機上跑。
 */
final class LiveTranslator {

    interface Sink {
        void onState(String state, String message);

        void onLine(String text, String translation);
    }

    private static final String TAG = "LiveTranslate";
    private static final int SR = 16000;

    private final SenseVoiceEngine engine;
    private final String whisperLang;   // auto / zh / en / ja / ko
    private final String targetLang;    // zh / en / ja / ko
    private final Sink sink;
    /** 一句話講完停多久算講完（預設 0.7 秒，可在設定裡調） */
    private int silenceMs = 700;

    private AudioRecord record;
    private Thread reader;
    private volatile boolean running;
    private final ExecutorService work = Executors.newSingleThreadExecutor();
    /** 上一句還在轉就不要再排隊，避免同一段被重複轉、重複送 */
    private final java.util.concurrent.atomic.AtomicBoolean busy = new java.util.concurrent.atomic.AtomicBoolean(false);

    private Translator translator;
    private String translatorFrom = "";

    /** 同一句重複送達就丟掉：比對去掉標點空白後的內容，10 秒內都算同一次 */
    private String lastKey = "";
    private long lastLineAt = 0;

    LiveTranslator(SenseVoiceEngine engine, String whisperLang, String targetLang, Sink sink) {
        this.engine = engine;
        this.whisperLang = whisperLang;
        this.targetLang = targetLang;
        this.sink = sink;
    }

    void setSilenceMs(int ms) {
        silenceMs = Math.max(200, Math.min(3000, ms));
    }

    static boolean hasMic(android.content.Context ctx) {
        return ContextCompat.checkSelfPermission(ctx, Manifest.permission.RECORD_AUDIO)
                == PackageManager.PERMISSION_GRANTED;
    }

    void start() {
        try {
            int min = AudioRecord.getMinBufferSize(SR, AudioFormat.CHANNEL_IN_MONO,
                    AudioFormat.ENCODING_PCM_16BIT);
            int bufSize = Math.max(min, SR * 2);   // 至少一秒
            record = new AudioRecord(MediaRecorder.AudioSource.MIC, SR,
                    AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, bufSize);
            if (record.getState() != AudioRecord.STATE_INITIALIZED) {
                sink.onState("error", "麥克風開不起來，可能有其他程式正在用。");
                return;
            }
            running = true;
            record.startRecording();
            sink.onState("listening", "正在聽…講一句停下來就會出字幕");
            reader = new Thread(this::loop, "live-mic");
            reader.start();
        } catch (Throwable e) {
            Log.e(TAG, "start failed", e);
            running = false;
            safeRelease();
            sink.onState("error", "麥克風開不起來：" + (e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage()));
        }
    }

    private void loop() {
        short[] buf = new short[1600];          // 0.1 秒
        short[] utter = new short[SR * 16];     // 一句最多 16 秒
        int utterLen = 0;
        int silence = 0;
        boolean speaking = false;

        while (running) {
            AudioRecord r = record;
            if (r == null) break;
            int n;
            try {
                n = r.read(buf, 0, buf.length);
            } catch (Throwable e) {
                // 停止時麥克風已釋放，這裡不是錯誤
                if (running) Log.w(TAG, "read failed", e);
                break;
            }
            if (n <= 0) continue;
            double sum = 0;
            for (int i = 0; i < n; i++) sum += (double) buf[i] * buf[i];
            double rms = Math.sqrt(sum / n);

            boolean voiced = rms > 700;
            if (!speaking) {
                if (voiced) {
                    speaking = true;
                    silence = 0;
                    // 回頭留一點點前音，字頭比較不會被切掉
                    utterLen = 0;
                    append(utter, utterLen, buf, n);
                    utterLen += n;
                }
                continue;
            }
            append(utter, utterLen, buf, n);
            utterLen += n;
            if (voiced) {
                silence = 0;
            } else {
                silence += n;
            }

            boolean done = silence >= SR * silenceMs / 1000;   // 安靜到設定的秒數
            boolean tooLong = utterLen >= SR * 12;
            if (done || tooLong) {
                speaking = false;
                if (utterLen >= SR / 2) {
                    final short[] seg = new short[utterLen];
                    System.arraycopy(utter, 0, seg, 0, utterLen);
                    final int segLen = utterLen;
                    // 上一句還在轉就丟掉這一段，不要排隊重轉
                    if (busy.compareAndSet(false, true)) submit(seg, segLen);
                }
                utterLen = 0;
                silence = 0;
            }
        }
    }

    private static void append(short[] dst, int at, short[] src, int n) {
        int room = dst.length - at;
        int take = Math.min(room, n);
        if (take > 0) System.arraycopy(src, 0, dst, at, take);
    }

    private void submit(final short[] seg, final int len) {
        sink.onState("thinking", "正在轉成文字…");
        try {
            work.execute(() -> {
                try {
                    long t0 = System.currentTimeMillis();
                    String text;
                    try {
                        text = engine.transcribe(seg, len);
                    } catch (Throwable e) {
                        Log.w(TAG, "transcribe failed", e);
                        sink.onState("error", "轉文字失敗：" + e.getMessage());
                        return;
                    }
                    final String src = text == null ? "" : text.trim();
                    if (src.isEmpty() || src.length() < 2) {
                        sink.onState("listening", "正在聽…");
                        return;
                    }
                    Log.d(TAG, "whisper " + (System.currentTimeMillis() - t0) + "ms: " + src);
                    translate(src);
                } finally {
                    busy.set(false);
                }
            });
        } catch (Throwable e) {
            busy.set(false);
            Log.w(TAG, "submit failed", e);
            sink.onState("error", "聽寫工作排不進去：" + e.getMessage());
        }
    }

    /** 比對用：只留字和數字，「每次都還是一樣，是兩句。」和「每次都還是一樣是兩句」算同一句 */
    private static String dedupeKey(String s) {
        StringBuilder sb = new StringBuilder(s.length());
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if (Character.isLetterOrDigit(c)) sb.append(c);
        }
        return sb.toString();
    }

    /** 同一句重複出現就當成同一次，不重複寫進對話（講慢一點、隔幾秒重送也擋得住） */
    private void deliver(String text, String translation) {
        long now = System.currentTimeMillis();
        String key = dedupeKey(text);
        if (!key.isEmpty() && key.equals(lastKey) && now - lastLineAt < 10000) return;
        lastKey = key;
        lastLineAt = now;
        sink.onLine(text, translation);
    }

    private void translate(final String src) {
        // auto 時用 SenseVoice 剛剛判斷到的語言當來源，不要一律當英文
        final String from = "auto".equals(whisperLang) ? codeOf(engine.lastLang(), "en") : whisperLang;
        final boolean hant = Hant.isHant(targetLang);
        // 講的語言就是介面語言：只顯示原文（中文一律轉繁體），不用再翻一次
        if (sameLang(from, targetLang)) {
            deliver(hant ? Hant.convert(src) : src, "");
            sink.onState("listening", "正在聽…");
            return;
        }
        try {
            // 自動偵測下，上一句英文、這一句中文：翻譯器要跟著換來源語言
            if (translator != null && !from.equals(translatorFrom)) {
                try {
                    translator.close();
                } catch (Throwable ignored) {
                }
                translator = null;
            }
            if (translator == null) {
                TranslatorOptions opts = new TranslatorOptions.Builder()
                        .setSourceLanguage(codeOf(from, TranslateLanguage.ENGLISH))
                        .setTargetLanguage(codeOf(targetLang, TranslateLanguage.CHINESE))
                        .build();
                translator = Translation.getClient(opts);
                translatorFrom = from;
            }
            final String orig = hant ? Hant.convert(src) : src;
            translator.downloadModelIfNeeded(new DownloadConditions.Builder().build())
                    .addOnSuccessListener(v -> translator.translate(src)
                            .addOnSuccessListener(out -> {
                                deliver(orig, hant ? Hant.convert(out) : out);
                                sink.onState("listening", "正在聽…");
                            })
                            .addOnFailureListener(e -> {
                                deliver(orig, "");
                                sink.onState("listening", "翻譯失敗，先顯示原文：" + e.getMessage());
                            }))
                    .addOnFailureListener(e -> {
                        deliver(orig, "");
                        sink.onState("error", "離線翻譯的語言包下載失敗，第一次要連網路：" + e.getMessage());
                    });
        } catch (Throwable e) {
            deliver(hant ? Hant.convert(src) : src, "");
            sink.onState("error", "翻譯引擎開不起來：" + e.getMessage());
        }
    }

    /** 語言代碼比對：繁中、簡中、粵語、港中都是同一種「中文」 */
    private static String normLang(String lang) {
        if (lang == null) return "";
        switch (lang) {
            case "zh":
            case "yue":
            case "zh-Hant":
            case "zh-Hans":
            case "zh-HK":
            case "zh-TW":
            case "zh-CN":
                return "zh";
            default:
                return lang;
        }
    }

    private static boolean sameLang(String from, String to) {
        String a = normLang(from);
        return !a.isEmpty() && a.equals(normLang(to));
    }

    private static String codeOf(String lang, String fallback) {
        switch (lang) {
            case "zh":
            case "yue":
            case "zh-Hant":
            case "zh-Hans":
            case "zh-HK":
            case "zh-TW":
            case "zh-CN":
                return TranslateLanguage.CHINESE;
            case "en":
                return TranslateLanguage.ENGLISH;
            case "ja":
                return TranslateLanguage.JAPANESE;
            case "ko":
                return TranslateLanguage.KOREAN;
            case "th":
                return TranslateLanguage.THAI;
            case "vi":
                return TranslateLanguage.VIETNAMESE;
            case "id":
                return TranslateLanguage.INDONESIAN;
            default:
                return fallback;
        }
    }

    void stop() {
        running = false;
        // 先把錄音停掉，收音執行緒才不會讀到已釋放的麥克風（之前會因此閃退）
        safeRelease();
        try {
            if (reader != null) reader.join(1200);
        } catch (Throwable ignored) {
        }
        reader = null;
        work.shutdownNow();
        try {
            if (translator != null) translator.close();
        } catch (Throwable ignored) {
        }
        translator = null;
        sink.onState("idle", "已停止");
    }

    private void safeRelease() {
        AudioRecord r = record;
        record = null;
        if (r == null) return;
        try {
            r.stop();
        } catch (Throwable ignored) {
        }
        try {
            r.release();
        } catch (Throwable ignored) {
        }
    }

    /** 一次性翻譯（手動貼上一句也能用） */
    static void translateOnce(String text, String from, String to,
                              java.util.function.BiConsumer<String, String> cb) {
        // 翻成中文時 Google 只給簡體，介面是繁體就轉成繁體再交回去
        final boolean hant = Hant.isHant(to);
        TranslatorOptions opts = new TranslatorOptions.Builder()
                .setSourceLanguage(codeOf(from, TranslateLanguage.ENGLISH))
                .setTargetLanguage(codeOf(to, TranslateLanguage.CHINESE))
                .build();
        Translator t = Translation.getClient(opts);
        t.downloadModelIfNeeded(new DownloadConditions.Builder().build())
                .addOnSuccessListener(v -> t.translate(text)
                        .addOnSuccessListener(out -> {
                            cb.accept(hant ? Hant.convert(out) : out, "");
                            t.close();
                        })
                        .addOnFailureListener(e -> {
                            cb.accept(null, e.getMessage());
                            t.close();
                        }))
                .addOnFailureListener(e -> {
                    cb.accept(null, "語言包下載失敗：" + e.getMessage());
                    t.close();
                });
    }
}

package com.cubelv.aicompany;

import android.content.Context;
import android.os.Bundle;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;

import java.io.File;
import java.util.Locale;

/**
 * 手機內建的離線語音：唸出譯文、也能把音檔存成 wav。
 * 不需要下載模型，繁中／英／日／韓等主要語言在系統設定裝好語音就有。
 */
final class TtsEngine implements TextToSpeech.OnInitListener {

    interface Ready {
        void onReady(boolean ok, String message);
    }

    /** 播報進度：start 開始唸、done 唸完或失敗（畫面用來收掉「停止」鍵） */
    interface Progress {
        void onEvent(String state, String utteranceId);
    }

    private volatile Progress progress;

    void setProgress(Progress p) {
        progress = p;
    }

    private final Context ctx;
    private TextToSpeech tts;
    private volatile boolean ready = false;
    private volatile String initError = "";

    TtsEngine(Context ctx) {
        this.ctx = ctx;
    }

    static Locale localeOf(String lang) {
        if (lang == null) return Locale.TAIWAN;
        String s = lang.trim().toLowerCase();
        if (s.startsWith("zh-hk") || s.startsWith("yue")) return Locale.TRADITIONAL_CHINESE;
        if (s.startsWith("zh")) return Locale.TAIWAN;
        if (s.startsWith("ja")) return Locale.JAPAN;
        if (s.startsWith("ko")) return Locale.KOREA;
        if (s.startsWith("th")) return new Locale("th", "TH");
        if (s.startsWith("vi")) return new Locale("vi", "VN");
        if (s.startsWith("id") || s.startsWith("in")) return new Locale("id", "ID");
        if (s.startsWith("en")) return Locale.US;
        if (s.startsWith("fr")) return Locale.FRANCE;
        if (s.startsWith("de")) return Locale.GERMANY;
        if (s.startsWith("es")) return new Locale("es", "ES");
        if (s.startsWith("it")) return Locale.ITALY;
        if (s.startsWith("pt")) return new Locale("pt", "PT");
        if (s.startsWith("ru")) return new Locale("ru", "RU");
        return Locale.TAIWAN;
    }

    synchronized void ensure(Ready cb) {
        if (ready) {
            cb.onReady(true, "");
            return;
        }
        if (tts != null) {
            // 還在初始化，稍等再回
            new Thread(() -> {
                for (int i = 0; i < 40 && !ready && tts != null; i++) {
                    try {
                        Thread.sleep(100);
                    } catch (InterruptedException e) {
                        Thread.currentThread().interrupt();
                        break;
                    }
                }
                cb.onReady(ready, initError);
            }).start();
            return;
        }
        tts = new TextToSpeech(ctx, this);
        new Thread(() -> {
            for (int i = 0; i < 60 && !ready && initError.isEmpty(); i++) {
                try {
                    Thread.sleep(100);
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                    break;
                }
            }
            cb.onReady(ready, initError);
        }).start();
    }

    @Override
    public void onInit(int status) {
        if (status == TextToSpeech.SUCCESS) {
            ready = true;
        } else {
            initError = "系統語音初始化失敗（" + status + "）";
        }
    }

    /** 有沒有這個語言的語音；沒有會回 false，前端可提示去系統設定裝 */
    boolean hasLanguage(String lang) {
        TextToSpeech t = tts;
        if (t == null || !ready) return false;
        try {
            return t.isLanguageAvailable(localeOf(lang)) >= TextToSpeech.LANG_AVAILABLE;
        } catch (Throwable e) {
            return false;
        }
    }

    void speak(String text, String lang, float rate, String utteranceId) {
        TextToSpeech t = tts;
        if (t == null || !ready || text == null || text.trim().isEmpty()) return;
        try {
            t.setOnUtteranceProgressListener(new UtteranceProgressListener() {
                @Override
                public void onStart(String id) {
                    Progress p = progress;
                    if (p != null) p.onEvent("start", id);
                }

                @Override
                public void onDone(String id) {
                    Progress p = progress;
                    if (p != null) p.onEvent("done", id);
                }

                @Override
                public void onError(String id) {
                    Progress p = progress;
                    if (p != null) p.onEvent("done", id);
                }
            });
            t.setLanguage(localeOf(lang));
            t.setSpeechRate(rate <= 0f ? 1f : rate);
            Bundle params = new Bundle();
            params.putFloat(TextToSpeech.Engine.KEY_PARAM_VOLUME, 1f);
            t.speak(text, TextToSpeech.QUEUE_FLUSH, params, utteranceId);
        } catch (Throwable ignored) {
        }
    }

    void stop() {
        final TextToSpeech t = tts;
        if (t == null) return;
        try {
            t.stop();
        } catch (Throwable ignored) {
        }
        // 有些系統語音（尤其 Google TTS）第一下 stop 只是排進佇列、目前這句還會唸完，
        // 再補一下才會真的斷掉。
        new android.os.Handler(android.os.Looper.getMainLooper()).postDelayed(new Runnable() {
            @Override
            public void run() {
                try {
                    t.stop();
                } catch (Throwable ignored) {
                }
                Progress p = progress;
                if (p != null) p.onEvent("done", "");
            }
        }, 250);
    }

    /** 合成的結果：成功給路徑，失敗給「看得懂的原因」 */
    static final class SynthResult {
        final String path;
        final String error;

        SynthResult(String path, String error) {
            this.path = path;
            this.error = error;
        }

        boolean ok() {
            return path != null;
        }
    }

    /**
     * 按了停止就讓還在等的那一句立刻收手。
     * 合成的等待迴圈會看這個旗標，不會傻等到逾時。
     */
    private volatile boolean synthAbort = false;

    void abortSynthesize() {
        synthAbort = true;
    }

    /**
     * 把一句話合成成 wav。
     * 一次只合成一句（方法本身序列化）：兩句同時合成時，系統語音的進度監聽會被後一句蓋掉，
     * 前一句就等不到「合成完成」，最後被誤判成失敗。排隊之後就不會再發生。
     */
    synchronized SynthResult synthesize(String text, String lang, float rate, File out) {
        TextToSpeech t = tts;
        if (t == null || !ready) return new SynthResult(null, "系統語音還沒準備好");
        if (text == null || text.trim().isEmpty()) return new SynthResult(null, "沒有文字可以唸");
        synthAbort = false;
        final Object lock = new Object();
        final boolean[] done = {false};
        final boolean[] ok = {false};
        try {
            t.setOnUtteranceProgressListener(new UtteranceProgressListener() {
                @Override
                public void onStart(String utteranceId) {
                }

                @Override
                public void onDone(String utteranceId) {
                    synchronized (lock) {
                        ok[0] = true;
                        done[0] = true;
                        lock.notifyAll();
                    }
                }

                @Override
                public void onError(String utteranceId) {
                    synchronized (lock) {
                        done[0] = true;
                        lock.notifyAll();
                    }
                }
            });
            t.setLanguage(localeOf(lang));
            t.setSpeechRate(rate <= 0f ? 1f : rate);
            File parent = out.getParentFile();
            if (parent != null && !parent.exists()) parent.mkdirs();
            if (out.exists()) out.delete();
            int r = t.synthesizeToFile(text, new Bundle(), out, "tts-" + System.currentTimeMillis());
            if (r != TextToSpeech.SUCCESS) {
                return new SynthResult(null, "系統語音不接受這段文字（錯誤碼 " + r + "）");
            }
            synchronized (lock) {
                // 長句在慢一點的機器上要合成十幾秒，90 秒才判斷卡住
                long deadline = System.currentTimeMillis() + 90000;
                while (!done[0] && !synthAbort && System.currentTimeMillis() < deadline) {
                    lock.wait(Math.max(50, Math.min(1000, deadline - System.currentTimeMillis())));
                }
            }
            if (synthAbort) {
                if (out.exists()) out.delete();
                return new SynthResult(null, "已停止");
            }
            if (!done[0]) {
                if (out.exists()) out.delete();
                return new SynthResult(null, "系統語音超過 90 秒沒有回應，可能卡住了");
            }
            if (!ok[0]) {
                if (out.exists()) out.delete();
                return new SynthResult(null, "系統語音合成失敗，請到系統設定確認已安裝中文語音");
            }
            if (!out.exists() || out.length() == 0) {
                return new SynthResult(null, "系統語音沒有產生音檔");
            }
            return new SynthResult(out.getAbsolutePath(), "");
        } catch (Throwable e) {
            return new SynthResult(null, "合成時出錯：" + (e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage()));
        }
    }

    synchronized void shutdown() {
        try {
            if (tts != null) tts.shutdown();
        } catch (Throwable ignored) {
        }
        tts = null;
        ready = false;
    }
}

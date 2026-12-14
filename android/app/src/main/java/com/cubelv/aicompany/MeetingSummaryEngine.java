package com.cubelv.aicompany;

import android.content.Context;
import android.media.MediaCodec;
import android.media.MediaExtractor;
import android.media.MediaFormat;
import android.net.Uri;
import android.util.Log;

import java.io.File;
import java.nio.ByteBuffer;
import java.util.ArrayList;
import java.util.List;

/**
 * 會議摘要：音檔 → SenseVoice 分段轉文字 → 地端 Gemma 整理成三段式摘要。
 * 整段流程在背景執行緒跑（由 MeetingSummaryService 撐住前景狀態），
 * 切到別的 App、關螢幕都照樣跑完。
 */
public final class MeetingSummaryEngine {

    private static final String TAG = "MeetingSummary";
    /** 一次送進 SenseVoice 的音長：30 秒。太長辨識變慢、太短上下文不夠 */
    private static final int SEGMENT_SECONDS = 30;
    private static final int TARGET_RATE = 16000;
    /** 逐字稿一次塞給 Gemma 的字數上限 */
    private static final int BLOCK_CHARS = 3200;
    /** 摘要時一次讀進來的字數上限（E2B 的上下文不大） */
    private static final int FINAL_CHARS = 6500;

    private static final String SYS = "你是專業的會議紀錄整理者。只根據使用者提供的內容整理，"
            + "不要編造、不要補充沒提到的資訊。一律用繁體中文輸出。";

    private static MeetingSummaryEngine inst;

    public static synchronized MeetingSummaryEngine get(Context ctx) {
        if (inst == null) inst = new MeetingSummaryEngine(ctx.getApplicationContext());
        return inst;
    }

    private final Context ctx;
    private final TranscriptStore store;

    private volatile String state = "idle"; // idle / decoding / transcribing / summarizing / done / error / cancelled
    private volatile int percent = 0;
    private volatile String message = "";
    private volatile String recordId = "";
    private volatile String error = "";
    private volatile String summary = "";
    private volatile boolean cancel = false;
    private Thread worker;

    private SenseVoiceEngine sv;
    private LocalLlm llm;
    private long durationMs;

    private MeetingSummaryEngine(Context ctx) {
        this.ctx = ctx;
        this.store = new TranscriptStore(ctx);
    }

    public boolean isRunning() {
        Thread w = worker;
        return w != null && w.isAlive();
    }

    public String state() {
        return state;
    }

    public int percent() {
        return percent;
    }

    public String message() {
        return message;
    }

    public String recordId() {
        return recordId;
    }

    public String error() {
        return error;
    }

    public String summary() {
        return summary;
    }

    /** 開始處理：音檔、顯示用的檔名。已經有一份在跑就先擋下來。 */
    public synchronized void start(String uri, String name, long knownDurationMs) {
        if (isRunning()) throw new IllegalStateException("已經有一份會議摘要在處理");
        final String id = TranscriptStore.newId();
        recordId = id;
        state = "decoding";
        percent = 0;
        message = "讀取音檔…";
        error = "";
        summary = "";
        cancel = false;
        durationMs = Math.max(0, knownDurationMs);
        final String fileName = name == null || name.trim().isEmpty() ? "音檔" : name.trim();
        store.beginMeeting(id, fileName, durationMs);
        worker = new Thread(() -> run(uri, id, fileName), "meeting-summary");
        worker.start();
    }

    public synchronized void cancel() {
        cancel = true;
        message = "正在停止…";
        MeetingSummaryService.update(ctx, message, percent);
    }

    private void report(String st, int pct, String msg) {
        state = st;
        if (pct >= 0) percent = Math.max(percent, Math.min(100, pct));
        message = msg == null ? "" : msg;
        MeetingSummaryService.update(ctx, message, percent);
    }

    private void run(String uri, String id, String fileName) {
        try {
            report("decoding", 1, "讀取音檔…");
            StringBuilder transcript = new StringBuilder();
            decodeAndTranscribe(uri, id, transcript);
            if (cancel) {
                finishCancel(id);
                return;
            }
            String text = transcript.toString().trim();
            if (text.isEmpty()) {
                throw new Exception("音檔裡沒有辨識到說話內容");
            }
            report("summarizing", 58, "整理摘要…");
            String sum = summarize(text);
            if (cancel) {
                finishCancel(id);
                return;
            }
            store.setSummary(id, sum);
            summary = sum;
            state = "done";
            percent = 100;
            message = "摘要完成";
            MeetingSummaryService.finish(ctx, "會議摘要完成", "點開看摘要與逐字稿");
        } catch (Throwable t) {
            String msg = t.getMessage() == null ? "處理失敗" : t.getMessage();
            Log.e(TAG, "summary failed", t);
            if (cancel) {
                finishCancel(id);
                return;
            }
            state = "error";
            error = msg;
            message = msg;
            store.setStatus(id, "error", msg);
            MeetingSummaryService.finish(ctx, "會議摘要失敗", msg);
        } finally {
            closeModels();
        }
    }

    private void finishCancel(String id) {
        state = "cancelled";
        message = "已停止";
        store.setStatus(id, "cancelled", "");
        MeetingSummaryService.finish(ctx, "會議摘要已停止", "沒有整理，原本的音檔還在");
        closeModels();
    }

    private void closeModels() {
        if (sv != null) {
            try {
                sv.close();
            } catch (Throwable ignored) {
            }
            sv = null;
        }
        if (llm != null) {
            try {
                llm.close();
            } catch (Throwable ignored) {
            }
            llm = null;
        }
    }

    /* ------------------------------------------------------------ 音檔解碼 */

    private void decodeAndTranscribe(String uriStr, final String id, final StringBuilder transcript) throws Exception {
        Uri uri = Uri.parse(uriStr);
        MediaExtractor ex = new MediaExtractor();
        ex.setDataSource(ctx, uri, null);
        int track = -1;
        MediaFormat fmt = null;
        for (int i = 0; i < ex.getTrackCount(); i++) {
            MediaFormat f = ex.getTrackFormat(i);
            String mime = f.getString(MediaFormat.KEY_MIME);
            if (mime != null && mime.startsWith("audio/")) {
                track = i;
                fmt = f;
                break;
            }
        }
        if (track < 0 || fmt == null) {
            ex.release();
            throw new Exception("這個檔案裡找不到聲音");
        }
        ex.selectTrack(track);
        if (durationMs <= 0 && fmt.containsKey(MediaFormat.KEY_DURATION)) {
            durationMs = fmt.getLong(MediaFormat.KEY_DURATION) / 1000;
        }
        String mime = fmt.getString(MediaFormat.KEY_MIME);
        MediaCodec codec = MediaCodec.createDecoderByType(mime);
        codec.configure(fmt, null, null, 0);
        codec.start();

        final Segmenter seg = new Segmenter(id, transcript);
        MediaFormat outputFormat = fmt;
        MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
        boolean inputDone = false;
        boolean outputDone = false;
        while (!outputDone) {
            if (cancel) break;
            if (!inputDone) {
                int inIdx = codec.dequeueInputBuffer(10000);
                if (inIdx >= 0) {
                    ByteBuffer buf = codec.getInputBuffer(inIdx);
                    int n = buf == null ? -1 : ex.readSampleData(buf, 0);
                    if (n < 0) {
                        codec.queueInputBuffer(inIdx, 0, 0, 0, MediaCodec.BUFFER_FLAG_END_OF_STREAM);
                        inputDone = true;
                    } else {
                        long pts = ex.getSampleTime();
                        codec.queueInputBuffer(inIdx, 0, n, pts, 0);
                        ex.advance();
                    }
                }
            }
            int outIdx = codec.dequeueOutputBuffer(info, 10000);
            if (outIdx >= 0) {
                ByteBuffer out = codec.getOutputBuffer(outIdx);
                if (out != null && info.size > 0) {
                    out.position(info.offset);
                    out.limit(info.offset + info.size);
                    int shorts = info.size / 2;
                    short[] data = new short[shorts];
                    java.nio.ShortBuffer sb = out.asShortBuffer();
                    int got = Math.min(shorts, sb.remaining());
                    sb.get(data, 0, got);
                    seg.feed(data, got, outputFormat, durationMs);
                }
                codec.releaseOutputBuffer(outIdx, false);
                if ((info.flags & MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) outputDone = true;
            } else if (outIdx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                // 解碼器有時會晚一步才知道真正的取樣率與聲道數
                outputFormat = codec.getOutputFormat();
            }
        }
        try {
            codec.stop();
        } catch (Throwable ignored) {
        }
        codec.release();
        ex.release();
        seg.finish();
    }

    /** 把解碼出來的 PCM 混成單聲道、重採樣成 16 kHz，滿 30 秒就丟給 SenseVoice */
    private final class Segmenter {
        private final String id;
        private final StringBuilder transcript;
        private float[] frames = new float[1 << 16];
        private int frameLen = 0;
        private short[] seg = new short[TARGET_RATE * SEGMENT_SECONDS];
        private int segLen = 0;
        private double srcRate = 0;
        private int channels = 1;
        private double pos = 0;
        private long segStartMs = 0;
        private double processedSec = 0;

        Segmenter(String id, StringBuilder transcript) {
            this.id = id;
            this.transcript = transcript;
        }

        void feed(short[] data, int n, MediaFormat f, long totalMs) {
            int rate = 16000;
            int ch = 1;
            try {
                if (f.containsKey(MediaFormat.KEY_SAMPLE_RATE)) rate = f.getInteger(MediaFormat.KEY_SAMPLE_RATE);
                if (f.containsKey(MediaFormat.KEY_CHANNEL_COUNT)) ch = Math.max(1, f.getInteger(MediaFormat.KEY_CHANNEL_COUNT));
            } catch (Throwable ignored) {
            }
            if (rate <= 0) rate = 44100;
            if (ch <= 0) ch = 1;
            if (rate != srcRate || ch != channels) {
                srcRate = rate;
                channels = ch;
                pos = 0;
                frameLen = 0;
            }
            // 混成單聲道
            int framesToAdd = n / ch;
            if (frameLen + framesToAdd + 2 > frames.length) {
                float[] bigger = new float[Math.max(frames.length * 2, frameLen + framesToAdd + 2)];
                System.arraycopy(frames, 0, bigger, 0, frameLen);
                frames = bigger;
            }
            for (int i = 0; i + ch <= n; i += ch) {
                float sum = 0;
                for (int c = 0; c < ch; c++) sum += data[i + c] / 32768f;
                frames[frameLen++] = sum / ch;
            }
            // 線性插值重採樣到 16 kHz
            double step = srcRate / (double) TARGET_RATE;
            while (pos + 1 < frameLen) {
                int i0 = (int) pos;
                float frac = (float) (pos - i0);
                float v = frames[i0] * (1 - frac) + frames[i0 + 1] * frac;
                seg[segLen++] = (short) Math.max(-32768, Math.min(32767, Math.round(v * 32768f)));
                processedSec += 1.0 / TARGET_RATE;
                if (segLen >= seg.length) flush();
                pos += step;
            }
            int drop = (int) pos;
            if (drop > 0) {
                System.arraycopy(frames, drop, frames, 0, frameLen - drop);
                frameLen -= drop;
                pos -= drop;
            }
            if (totalMs > 0) {
                int pct = 2 + (int) Math.min(54, processedSec * 1000.0 * 54.0 / totalMs);
                if (pct > percent) report("transcribing", pct, "轉成文字… " + clock(processedSec));
            }
        }

        void flush() {
            if (segLen < TARGET_RATE / 2) {
                segLen = 0;
                return;
            }
            if (cancel) {
                segLen = 0;
                return;
            }
            try {
                SenseVoiceEngine e = engine();
                String text = e.transcribe(seg, segLen);
                if (text != null && !text.trim().isEmpty()) {
                    String t = text.trim();
                    if (transcript.length() > 0) transcript.append('\n');
                    transcript.append(t);
                    store.appendSegment(id, t, segStartMs);
                }
            } catch (Exception ex) {
                Log.w(TAG, "segment failed: " + ex.getMessage());
            }
            segStartMs += SEGMENT_SECONDS * 1000L;
            segLen = 0;
        }

        void finish() {
            flush();
        }
    }

    private SenseVoiceEngine engine() throws Exception {
        if (sv == null) {
            File dir = new File(ctx.getFilesDir(), "models");
            File model = new File(dir, "sensevoice_model.int8.onnx");
            File tokens = new File(dir, "sensevoice_tokens.txt");
            if (!model.exists() || model.length() < 1024 || !tokens.exists() || tokens.length() < 1024) {
                throw new Exception("SenseVoice 模型還沒下載，先到「地端模型」下載");
            }
            sv = new SenseVoiceEngine(model, tokens);
        }
        return sv;
    }

    /* ------------------------------------------------------------ 摘要 */

    private String summarize(String text) throws Exception {
        File dir = new File(ctx.getFilesDir(), "models");
        File model = new File(dir, "gemma-4-E2B-it.litertlm");
        if (!model.exists() || model.length() < 64L * 1024 * 1024) {
            throw new Exception("地端大腦還沒下載，先到「地端模型」下載 Gemma 4 E2B");
        }
        llm = new LocalLlm();
        llm.prepare(model.getAbsolutePath(), dir.getAbsolutePath(), SYS, 4096);

        List<String> blocks = split(text, BLOCK_CHARS);
        if (blocks.size() <= 1) {
            return finalSummary(text);
        }

        // 長逐字稿：先一段一段抓重點，再把重點合成三段式摘要
        List<String> notes = new ArrayList<>();
        for (int i = 0; i < blocks.size(); i++) {
            if (cancel) throw new Exception("已停止");
            report("summarizing", 58 + (int) (36.0 * i / blocks.size()),
                    "整理摘要… 第 " + (i + 1) + "／" + blocks.size() + " 段");
            String out = ask("下面是一場會議的第 " + (i + 1) + "／" + blocks.size()
                    + " 段逐字稿。請用繁體中文整理成重點列點，保留人名、數字、決議與結論，"
                    + "不要加自己的意見，不要寫開場白。\n\n" + blocks.get(i));
            if (out != null && !out.trim().isEmpty()) notes.add(out.trim());
        }
        String joined = String.join("\n\n", notes);
        // 重點還是太長：再壓一輪（最多兩層，避免無限迴圈）
        if (joined.length() > FINAL_CHARS) {
            List<String> groups = split(joined, FINAL_CHARS);
            List<String> again = new ArrayList<>();
            for (int i = 0; i < groups.size(); i++) {
                if (cancel) throw new Exception("已停止");
                report("summarizing", 94, "合併摘要… " + (i + 1) + "／" + groups.size());
                String out = ask("下面是同一場會議整理出的重點（第 " + (i + 1) + "／" + groups.size()
                        + " 份）。請合併成精簡的重點列點，保留人名、數字與決議，不要重複。\n\n" + groups.get(i));
                if (out != null && !out.trim().isEmpty()) again.add(out.trim());
            }
            joined = String.join("\n\n", again);
        }
        return finalSummary(joined);
    }

    private String finalSummary(String material) throws Exception {
        report("summarizing", 97, "寫成三段式摘要…");
        String out = ask("下面是一場會議的內容整理。請用繁體中文寫成會議摘要，固定三段，"
                + "標題照下面寫：\n"
                + "一句話結論：用一句話講這場會議最重要的結論。\n"
                + "重點：用「- 」列 3～7 條，依重要性排序，保留人名、數字與決議。\n"
                + "待辦事項：用「- 」列每一件要做的事，有提到負責人或期限就寫在後面；沒有就寫「無」。\n"
                + "只輸出這三段，不要其他開場白。\n\n" + material);
        if (out == null || out.trim().isEmpty()) {
            throw new Exception("地端大腦這次沒有寫出摘要，再試一次看看");
        }
        return out.trim();
    }

    /** 每次問都開新的對話：避免前一段的上下文吃掉額度 */
    private String ask(String prompt) {
        llm.resetChat();
        try {
            LocalLlm.Out out = llm.chat(prompt, null, null);
            return out.getText();
        } catch (Throwable t) {
            Log.w(TAG, "llm ask failed: " + t.getMessage());
            return "";
        }
    }

    /** 照字數切段，盡量切在句子結尾 */
    private static List<String> split(String text, int size) {
        List<String> out = new ArrayList<>();
        String s = text == null ? "" : text;
        int start = 0;
        while (start < s.length()) {
            int end = Math.min(s.length(), start + size);
            if (end < s.length()) {
                int cut = Math.max(
                        Math.max(s.lastIndexOf('\n', end), s.lastIndexOf('。', end)),
                        Math.max(s.lastIndexOf('！', end), s.lastIndexOf('？', end)));
                if (cut > start + size / 2) end = cut + 1;
            }
            String part = s.substring(start, end).trim();
            if (!part.isEmpty()) out.add(part);
            start = end;
        }
        if (out.isEmpty()) out.add("");
        return out;
    }

    private static String clock(double sec) {
        long total = Math.round(sec);
        long h = total / 3600;
        long m = (total % 3600) / 60;
        long s = total % 60;
        if (h > 0) return String.format(java.util.Locale.US, "%d:%02d:%02d", h, m, s);
        return String.format(java.util.Locale.US, "%02d:%02d", m, s);
    }
}

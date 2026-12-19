package com.cubelv.aicompany;

import android.content.Context;
import android.media.MediaCodec;
import android.media.MediaExtractor;
import android.media.MediaFormat;
import android.net.Uri;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.nio.ByteBuffer;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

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
    /** 講者分離要整段音訊在記憶體裡：上限 45 分鐘（16 kHz float 約 173 MB），
     *  超過就退回一般逐字稿並在紀錄裡註明，不硬撐到被系統砍掉 */
    private static final int DIARIZE_CAP_SAMPLES = 45 * 60 * TARGET_RATE;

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
    private volatile boolean diarizeWanted = true;
    private volatile int numSpeakers = -1;
    private volatile String speakerNote = "";
    private volatile String speakersJson = "[]";
    private volatile boolean diarized = false;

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

    public String speakerNote() {
        return speakerNote;
    }

    public String speakersJson() {
        return speakersJson;
    }

    public boolean diarized() {
        return diarized;
    }

    /** 開始處理：音檔、顯示用的檔名。已經有一份在跑就先擋下來。 */
    public synchronized void start(String uri, String name, long knownDurationMs) {
        start(uri, name, knownDurationMs, true, -1);
    }

    /** diarize＝要不要分講者（模型沒下載會自動退回一般逐字稿）；numSpeakers ≤0＝自動判斷人數 */
    public synchronized void start(String uri, String name, long knownDurationMs,
                                   boolean diarize, int speakers) {
        if (isRunning()) throw new IllegalStateException("已經有一份會議摘要在處理");
        final String id = TranscriptStore.newId();
        recordId = id;
        state = "decoding";
        percent = 0;
        message = "讀取音檔…";
        error = "";
        summary = "";
        cancel = false;
        diarizeWanted = diarize;
        numSpeakers = speakers;
        speakerNote = "";
        speakersJson = "[]";
        diarized = false;
        durationMs = Math.max(0, knownDurationMs);
        final String fileName = name == null || name.trim().isEmpty() ? "音檔" : name.trim();
        store.beginMeeting(id, fileName, durationMs);
        if (diarize && !SpeakerEngine.readyIn(ctx)) {
            speakerNote = "講者分離模型還沒下載，這次不分講者（到「地端模型」下載後就會自動分）";
            store.setSpeakers(id, new JSONArray(), speakerNote);
        } else if (diarize && durationMs > (long) DIARIZE_CAP_SAMPLES * 1000L / TARGET_RATE) {
            speakerNote = "音檔超過 45 分鐘，這次不分講者";
            store.setSpeakers(id, new JSONArray(), speakerNote);
        }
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
        SpeakerEngine.closeShared();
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

    /**
     * 把解碼出來的 PCM 混成單聲道、重採樣成 16 kHz。
     * 分講者模式：整段先累積起來，解完再分離＋逐段轉文字；
     * 一般模式（或超過 45 分鐘上限）：滿 30 秒就丟給 SenseVoice，邊解邊轉。
     */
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
        private final boolean diarizeMode;
        private float[] pcm;
        private int pcmLen = 0;
        private boolean overflow = false;

        Segmenter(String id, StringBuilder transcript) {
            this.id = id;
            this.transcript = transcript;
            this.diarizeMode = diarizeWanted && SpeakerEngine.readyIn(ctx)
                    && !(durationMs > (long) DIARIZE_CAP_SAMPLES * 1000L / TARGET_RATE);
            if (diarizeMode) pcm = new float[TARGET_RATE * 60];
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
            double step = srcRate / (double) TARGET_RATE;
            while (pos + 1 < frameLen) {
                int i0 = (int) pos;
                float frac = (float) (pos - i0);
                float v = frames[i0] * (1 - frac) + frames[i0 + 1] * frac;
                accept(v);
                processedSec += 1.0 / TARGET_RATE;
                pos += step;
            }
            int drop = (int) pos;
            if (drop > 0) {
                System.arraycopy(frames, drop, frames, 0, frameLen - drop);
                frameLen -= drop;
                pos -= drop;
            }
            if (totalMs > 0) {
                int cap = diarizeMode && !overflow ? 30 : 54;
                int pct = 2 + (int) Math.min(cap - 2, processedSec * 1000.0 * (cap - 2) / totalMs);
                if (pct > percent) {
                    report("transcribing", pct,
                            (diarizeMode && !overflow ? "讀取音檔… " : "轉成文字… ") + clock(processedSec));
                }
            }
        }

        private void accept(float v) {
            if (diarizeMode && !overflow) {
                if (pcmLen >= pcm.length) {
                    pcm = Arrays.copyOf(pcm, Math.min(DIARIZE_CAP_SAMPLES,
                            Math.max(pcm.length + pcm.length / 2, pcmLen + TARGET_RATE)));
                }
                pcm[pcmLen++] = v;
                if (pcmLen >= DIARIZE_CAP_SAMPLES) {
                    // 超過上限：已累積的先用一般方式轉掉，後面邊解邊轉，不分講者
                    overflow = true;
                    speakerNote = "音檔超過 45 分鐘，這次不分講者";
                    store.setSpeakers(id, new JSONArray(), speakerNote);
                    report("transcribing", 32, "音檔很長，改用一般逐字稿…");
                    transcribeBuffered(pcm, pcmLen);
                    pcm = null;
                    pcmLen = 0;
                }
                return;
            }
            seg[segLen++] = (short) Math.max(-32768, Math.min(32767, Math.round(v * 32768f)));
            if (segLen >= seg.length) flush();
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
                String text = engine().transcribe(seg, segLen);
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

        /** 已累積的整段 PCM 用 30 秒一塊轉成一般逐字稿（fallback 用） */
        private void transcribeBuffered(float[] audio, int len) {
            short[] chunk = new short[TARGET_RATE * SEGMENT_SECONDS];
            long startMs = segStartMs;
            for (int off = 0; off < len && !cancel; off += chunk.length) {
                int n = Math.min(chunk.length, len - off);
                if (n < TARGET_RATE / 2 && off > 0) break;
                for (int i = 0; i < n; i++) {
                    chunk[i] = (short) Math.max(-32768,
                            Math.min(32767, Math.round(audio[off + i] * 32768f)));
                }
                try {
                    String text = engine().transcribe(chunk, n);
                    if (text != null && !text.trim().isEmpty()) {
                        String t = text.trim();
                        if (transcript.length() > 0) transcript.append('\n');
                        transcript.append(t);
                        store.appendSegment(id, t, startMs + (long) off * 1000L / TARGET_RATE);
                    }
                } catch (Exception ex) {
                    Log.w(TAG, "buffered segment failed: " + ex.getMessage());
                }
            }
            segStartMs = startMs + (long) len * 1000L / TARGET_RATE;
        }

        void finish() {
            if (diarizeMode && !overflow && pcmLen > 0 && !cancel) {
                float[] audio = Arrays.copyOf(pcm, pcmLen);
                int len = pcmLen;
                pcm = null;
                pcmLen = 0;
                try {
                    diarizeAndTranscribe(audio, len);
                    return;
                } catch (Throwable t) {
                    if (cancel) return;
                    Log.w(TAG, "diarize failed, fallback: " + t.getMessage());
                    speakerNote = "講者分離沒成功，這次用一般逐字稿";
                    store.setSpeakers(id, new JSONArray(), speakerNote);
                    SpeakerEngine.closeShared();
                    segStartMs = 0;
                    transcribeBuffered(audio, len);
                    return;
                }
            }
            flush();
        }

        /** 分講者 → 每位講者算 centroid 對聲紋 → 逐段轉文字（每段 ≤30 秒切塊） */
        private void diarizeAndTranscribe(float[] audio, int len) throws Exception {
            double totalSec = len / (double) TARGET_RATE;
            report("transcribing", 32, "分辨講者…");
            SpeakerEngine sp = SpeakerEngine.get(ctx);
            List<SpeakerCore.Seg> raw = sp.diarize(audio, numSpeakers);
            if (cancel) return;
            List<SpeakerCore.Seg> segs = SpeakerCore.mergeSegments(raw, totalSec, 0.8, 0.4, 0.15);
            if (segs.isEmpty()) throw new Exception("沒有分出講者片段");
            List<Integer> order = SpeakerCore.speakerOrder(segs);

            // 每位講者：最長的 3 段（各取最多 10 秒）抽聲紋，加權平均成 centroid
            Map<Integer, float[]> centroids = new HashMap<>();
            for (int speaker : order) {
                List<SpeakerCore.Seg> mine = new ArrayList<>();
                for (SpeakerCore.Seg s : segs) if (s.speaker == speaker) mine.add(s);
                mine.sort((a, b) -> Double.compare(b.dur(), a.dur()));
                List<float[]> vecs = new ArrayList<>();
                List<Double> weights = new ArrayList<>();
                for (int i = 0; i < Math.min(3, mine.size()); i++) {
                    SpeakerCore.Seg s = mine.get(i);
                    if (s.dur() < 0.8) continue;
                    int a = (int) (s.start * TARGET_RATE);
                    int b = Math.min(len, a + 10 * TARGET_RATE);
                    if (b - a < 8000) continue;
                    try {
                        float[] emb = sp.embedding(Arrays.copyOfRange(audio, a, b));
                        if (emb != null) {
                            vecs.add(emb);
                            weights.add(Math.min(10.0, s.dur()));
                        }
                    } catch (Throwable ignored) {
                    }
                }
                float[] c = SpeakerCore.centroid(vecs, weights);
                if (c != null) centroids.put(speaker, c);
            }
            // 分離與聲紋都算完了，先放掉引擎，記憶體留給轉文字與摘要
            SpeakerEngine.closeShared();
            if (cancel) return;

            // 對已註冊聲紋：對到就用那個名字，沒對到 講者1、講者2…
            List<SpeakerStore.Enrolled> enrolled = new SpeakerStore(ctx).list();
            List<float[]> centroidList = new ArrayList<>();
            for (int speaker : order) centroidList.add(centroids.get(speaker));
            List<float[]> enrolledVecs = new ArrayList<>();
            for (SpeakerStore.Enrolled e : enrolled) enrolledVecs.add(e.embedding);
            int[] match = SpeakerCore.matchEnrolled(centroidList, enrolledVecs,
                    SpeakerEngine.MATCH_THRESHOLD);
            Map<Integer, String> names = new HashMap<>();
            JSONArray speakersArr = new JSONArray();
            for (int i = 0; i < order.size(); i++) {
                int speaker = order.get(i);
                String name = match[i] >= 0 ? enrolled.get(match[i]).name : "講者" + (i + 1);
                names.put(speaker, name);
                double seconds = 0;
                int count = 0;
                for (SpeakerCore.Seg s : segs) {
                    if (s.speaker == speaker) { seconds += s.dur(); count++; }
                }
                JSONObject o = new JSONObject();
                o.put("speaker", speaker);
                o.put("name", name);
                if (match[i] >= 0) o.put("enrolledId", enrolled.get(match[i]).id);
                o.put("seconds", Math.round(seconds * 10) / 10.0);
                o.put("segments", count);
                float[] c = centroids.get(speaker);
                if (c != null) {
                    JSONArray arr = new JSONArray();
                    for (float v : c) arr.put((double) v);
                    o.put("centroid", arr);
                }
                speakersArr.put(o);
            }
            speakersJson = speakersArr.toString();
            diarized = true;
            store.setSpeakers(id, speakersArr, "");

            report("transcribing", 35, "逐段轉文字…（" + order.size() + " 位講者）");
            short[] chunk = new short[TARGET_RATE * SEGMENT_SECONDS];
            for (int i = 0; i < segs.size() && !cancel; i++) {
                SpeakerCore.Seg s = segs.get(i);
                int a = Math.max(0, (int) (s.start * TARGET_RATE));
                int b = Math.min(len, (int) (s.end * TARGET_RATE));
                for (int off = a; off < b && !cancel; off += chunk.length) {
                    int n = Math.min(chunk.length, b - off);
                    if (n < TARGET_RATE / 4) break;
                    for (int j = 0; j < n; j++) {
                        chunk[j] = (short) Math.max(-32768,
                                Math.min(32767, Math.round(audio[off + j] * 32768f)));
                    }
                    try {
                        String text = engine().transcribe(chunk, n);
                        if (text != null && !text.trim().isEmpty()) {
                            String t = text.trim();
                            String name = names.getOrDefault(s.speaker, "講者");
                            if (transcript.length() > 0) transcript.append('\n');
                            transcript.append(name).append("：").append(t);
                            store.appendSpeakerSegment(id, t,
                                    (long) off * 1000L / TARGET_RATE,
                                    (long) (off + n) * 1000L / TARGET_RATE,
                                    s.speaker, name);
                        }
                    } catch (Exception ex) {
                        Log.w(TAG, "speaker segment failed: " + ex.getMessage());
                    }
                }
                int pct = 35 + (int) (20.0 * (i + 1) / segs.size());
                report("transcribing", pct, "逐段轉文字… " + clock(s.end));
            }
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
                + "重點：用「- 」列 3～7 條，依重要性排序，保留人名、數字與決議；內容有講者名字時寫出是誰的意見或承諾。\n"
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

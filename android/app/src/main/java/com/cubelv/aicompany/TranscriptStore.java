package com.cubelv.aicompany;

import android.content.ContentValues;
import android.content.Context;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Comparator;
import java.util.Date;
import java.util.List;
import java.util.Locale;

/**
 * 每一場聽譯存一筆紀錄（filesDir/transcripts/&lt;id&gt;.json），可匯出 .txt 與 .srt。
 */
final class TranscriptStore {

    private final Context ctx;

    TranscriptStore(Context ctx) {
        this.ctx = ctx;
    }

    private File dir() {
        File d = new File(ctx.getFilesDir(), "transcripts");
        if (!d.exists()) d.mkdirs();
        return d;
    }

    private File fileOf(String id) {
        return new File(dir(), id + ".json");
    }

    static String newId() {
        return "t" + System.currentTimeMillis();
    }

    synchronized void begin(String id, String engine, String from, String to) {
        try {
            JSONObject o = new JSONObject();
            o.put("id", id);
            o.put("startedAt", System.currentTimeMillis());
            o.put("endedAt", 0);
            o.put("kind", "live");
            o.put("engine", engine == null ? "" : engine);
            o.put("from", from == null ? "" : from);
            o.put("to", to == null ? "" : to);
            o.put("lines", new JSONArray());
            write(fileOf(id), o.toString());
        } catch (Exception ignored) {
        }
    }

    synchronized void append(String id, String text, String translation) {
        try {
            File f = fileOf(id);
            if (!f.exists()) return;
            JSONObject o = new JSONObject(read(f));
            JSONArray lines = o.optJSONArray("lines");
            if (lines == null) lines = new JSONArray();
            JSONObject line = new JSONObject();
            line.put("t", System.currentTimeMillis() - o.optLong("startedAt", System.currentTimeMillis()));
            line.put("text", text == null ? "" : text);
            line.put("tr", translation == null ? "" : translation);
            lines.put(line);
            o.put("lines", lines);
            write(f, o.toString());
        } catch (Exception ignored) {
        }
    }

    synchronized void end(String id) {
        try {
            File f = fileOf(id);
            if (!f.exists()) return;
            JSONObject o = new JSONObject(read(f));
            o.put("endedAt", System.currentTimeMillis());
            write(f, o.toString());
        } catch (Exception ignored) {
        }
    }

    /* ------------------------------------------------ 會議摘要 */

    /** 開一份會議摘要紀錄：音檔轉出的逐字稿與最後的三段式摘要都存這裡 */
    synchronized void beginMeeting(String id, String sourceName, long durationMs) {
        try {
            JSONObject o = new JSONObject();
            o.put("id", id);
            o.put("kind", "meeting");
            o.put("name", sourceName == null ? "" : sourceName);
            o.put("startedAt", System.currentTimeMillis());
            o.put("endedAt", 0);
            o.put("durationMs", Math.max(0, durationMs));
            o.put("engine", "meeting");
            o.put("from", "");
            o.put("to", "");
            o.put("status", "running");
            o.put("summary", "");
            o.put("lines", new JSONArray());
            write(fileOf(id), o.toString());
        } catch (Exception ignored) {
        }
    }

    /** 一段音檔轉出來的文字（t 是這段在音檔裡的開始時間） */
    synchronized void appendSegment(String id, String text, long startMs) {
        try {
            File f = fileOf(id);
            if (!f.exists()) return;
            JSONObject o = new JSONObject(read(f));
            JSONArray lines = o.optJSONArray("lines");
            if (lines == null) lines = new JSONArray();
            JSONObject line = new JSONObject();
            line.put("t", Math.max(0, startMs));
            line.put("text", text == null ? "" : text);
            line.put("tr", "");
            lines.put(line);
            o.put("lines", lines);
            write(f, o.toString());
        } catch (Exception ignored) {
        }
    }

    /** 講者分離後的一段：帶講者編號、顯示名與結束時間 */
    synchronized void appendSpeakerSegment(String id, String text, long startMs, long endMs,
                                           int speaker, String speakerName) {
        try {
            File f = fileOf(id);
            if (!f.exists()) return;
            JSONObject o = new JSONObject(read(f));
            JSONArray lines = o.optJSONArray("lines");
            if (lines == null) lines = new JSONArray();
            JSONObject line = new JSONObject();
            line.put("t", Math.max(0, startMs));
            line.put("endMs", Math.max(0, endMs));
            line.put("text", text == null ? "" : text);
            line.put("tr", "");
            line.put("speaker", speaker);
            line.put("speakerName", speakerName == null ? "" : speakerName);
            lines.put(line);
            o.put("lines", lines);
            write(f, o.toString());
        } catch (Exception ignored) {
        }
    }

    /** 講者清單（編號、名字、秒數、centroid）與分離備註，存進紀錄 */
    synchronized void setSpeakers(String id, JSONArray speakers, String note) {
        try {
            File f = fileOf(id);
            if (!f.exists()) return;
            JSONObject o = new JSONObject(read(f));
            if (speakers != null) o.put("speakers", speakers);
            o.put("diarizeNote", note == null ? "" : note);
            write(f, o.toString());
        } catch (Exception ignored) {
        }
    }

    /** 改講者名字：speakers 清單與每一行一起更新（匯出也跟著新名字） */
    synchronized boolean renameSpeaker(String id, int speaker, String name) {
        String clean = name == null ? "" : name.trim();
        if (clean.isEmpty()) return false;
        try {
            File f = fileOf(id);
            if (!f.exists()) return false;
            JSONObject o = new JSONObject(read(f));
            boolean found = false;
            JSONArray speakers = o.optJSONArray("speakers");
            if (speakers != null) {
                for (int i = 0; i < speakers.length(); i++) {
                    JSONObject sp = speakers.optJSONObject(i);
                    if (sp != null && sp.optInt("speaker", -1) == speaker) {
                        sp.put("name", clean);
                        found = true;
                    }
                }
            }
            JSONArray lines = o.optJSONArray("lines");
            if (lines != null) {
                for (int i = 0; i < lines.length(); i++) {
                    JSONObject l = lines.optJSONObject(i);
                    if (l != null && l.has("speaker") && l.optInt("speaker", -1) == speaker) {
                        l.put("speakerName", clean);
                        found = true;
                    }
                }
            }
            if (!found) return false;
            write(f, o.toString());
            return true;
        } catch (Exception e) {
            return false;
        }
    }

    synchronized void setSummary(String id, String summary) {
        try {
            File f = fileOf(id);
            if (!f.exists()) return;
            JSONObject o = new JSONObject(read(f));
            o.put("summary", summary == null ? "" : summary);
            o.put("status", "done");
            o.put("endedAt", System.currentTimeMillis());
            write(f, o.toString());
        } catch (Exception ignored) {
        }
    }

    synchronized void setStatus(String id, String status, String error) {
        try {
            File f = fileOf(id);
            if (!f.exists()) return;
            JSONObject o = new JSONObject(read(f));
            o.put("status", status == null ? "" : status);
            o.put("error", error == null ? "" : error);
            o.put("endedAt", System.currentTimeMillis());
            write(f, o.toString());
        } catch (Exception ignored) {
        }
    }

    /** 清單：新的在前，只帶摘要 */
    synchronized String list() {
        JSONArray out = new JSONArray();
        File[] files = dir().listFiles((d, name) -> name.endsWith(".json"));
        if (files == null) return out.toString();
        List<File> sorted = new ArrayList<>(Arrays.asList(files));
        sorted.sort(Comparator.comparingLong(File::lastModified).reversed());
        for (File f : sorted) {
            try {
                JSONObject o = new JSONObject(read(f));
                JSONObject row = new JSONObject();
                row.put("id", o.optString("id", f.getName().replace(".json", "")));
                row.put("startedAt", o.optLong("startedAt"));
                row.put("endedAt", o.optLong("endedAt"));
                row.put("engine", o.optString("engine"));
                row.put("kind", o.optString("kind", "live"));
                row.put("name", o.optString("name"));
                row.put("from", o.optString("from"));
                row.put("to", o.optString("to"));
                row.put("status", o.optString("status", "done"));
                row.put("durationMs", o.optLong("durationMs"));
                String summary = o.optString("summary");
                row.put("summary", summary.length() > 300 ? summary.substring(0, 300) : summary);
                JSONArray lines = o.optJSONArray("lines");
                int n = lines == null ? 0 : lines.length();
                row.put("count", n);
                String preview = "";
                if (lines != null && n > 0) {
                    JSONObject first = lines.optJSONObject(0);
                    if (first != null) preview = first.optString("text");
                }
                row.put("preview", preview);
                JSONArray speakers = o.optJSONArray("speakers");
                row.put("speakerCount", speakers == null ? 0 : speakers.length());
                StringBuilder names = new StringBuilder();
                if (speakers != null) {
                    for (int i = 0; i < speakers.length(); i++) {
                        JSONObject sp = speakers.optJSONObject(i);
                        if (sp == null) continue;
                        if (names.length() > 0) names.append("、");
                        names.append(sp.optString("name"));
                    }
                }
                row.put("speakerNames", names.toString());
                row.put("diarizeNote", o.optString("diarizeNote"));
                out.put(row);
            } catch (Exception ignored) {
            }
        }
        return out.toString();
    }

    synchronized String get(String id) {
        File f = fileOf(id);
        if (!f.exists()) return "";
        try {
            return read(f);
        } catch (Exception e) {
            return "";
        }
    }

    synchronized boolean delete(String id) {
        File f = fileOf(id);
        return f.exists() && f.delete();
    }

    /** 匯出 txt 或 srt，回傳存到哪（失敗回空字串） */
    synchronized String export(String id, String format) {
        try {
            File f = fileOf(id);
            if (!f.exists()) return "";
            JSONObject o = new JSONObject(read(f));
            JSONArray lines = o.optJSONArray("lines");
            if (lines == null) lines = new JSONArray();
            boolean srt = "srt".equalsIgnoreCase(format);
            String stem = ("meeting".equals(o.optString("kind")) ? "會議摘要_" : "聽譯_")
                    + stamp(o.optLong("startedAt", System.currentTimeMillis()));
            String name = stem + (srt ? ".srt" : ".txt");
            String body = srt ? toSrt(lines) : toTxt(o, lines);
            return writeDownload(name, body);
        } catch (Exception e) {
            return "";
        }
    }

    private static String toTxt(JSONObject o, JSONArray lines) {
        StringBuilder sb = new StringBuilder();
        String from = o.optString("from");
        String to = o.optString("to");
        boolean meeting = "meeting".equals(o.optString("kind"));
        sb.append(meeting ? "會議摘要　" : "聽譯紀錄　").append(stamp(o.optLong("startedAt"))).append('\n');
        if (meeting) {
            String name = o.optString("name");
            if (!name.isEmpty()) sb.append("音檔：").append(name).append('\n');
        } else if (!from.isEmpty() || !to.isEmpty()) {
            sb.append(from.isEmpty() ? "自動" : from).append(" → ")
                    .append(to.isEmpty() ? "不翻譯" : to).append('\n');
        }
        String note = o.optString("diarizeNote");
        if (!note.isEmpty()) sb.append(note).append('\n');
        sb.append('\n');
        String summary = o.optString("summary");
        if (!summary.isEmpty()) {
            sb.append(summary).append("\n\n");
            sb.append("—— 逐字稿 ——\n\n");
        }
        for (int i = 0; i < lines.length(); i++) {
            JSONObject l = lines.optJSONObject(i);
            if (l == null) continue;
            String text = l.optString("text");
            String tr = l.optString("tr");
            String who = l.optString("speakerName");
            sb.append('[').append(clock(l.optLong("t"))).append("] ");
            if (!who.isEmpty()) sb.append(who).append("：");
            sb.append(text).append('\n');
            if (!tr.isEmpty()) sb.append("    ").append(tr).append('\n');
        }
        return sb.toString();
    }

    private static String toSrt(JSONArray lines) {
        StringBuilder sb = new StringBuilder();
        int idx = 1;
        for (int i = 0; i < lines.length(); i++) {
            JSONObject l = lines.optJSONObject(i);
            if (l == null) continue;
            long start = Math.max(0, l.optLong("t"));
            long end;
            long knownEnd = l.optLong("endMs", 0);
            JSONObject next = i + 1 < lines.length() ? lines.optJSONObject(i + 1) : null;
            if (knownEnd > start) {
                end = Math.max(start + 800, knownEnd);
            } else if (next != null) {
                end = Math.max(start + 800, next.optLong("t"));
            } else {
                String text = l.optString("text");
                end = start + Math.max(2000, text.length() * 180L);
            }
            String text = l.optString("text");
            String tr = l.optString("tr");
            sb.append(idx++).append('\n');
            sb.append(srtTime(start)).append(" --> ").append(srtTime(end)).append('\n');
            String who = l.optString("speakerName");
            if (!who.isEmpty()) sb.append(who).append("：");
            sb.append(text).append('\n');
            if (!tr.isEmpty()) sb.append(tr).append('\n');
            sb.append('\n');
        }
        return sb.toString();
    }

    private static String srtTime(long ms) {
        long h = ms / 3600000;
        long m = (ms % 3600000) / 60000;
        long s = (ms % 60000) / 1000;
        long r = ms % 1000;
        return String.format(Locale.US, "%02d:%02d:%02d,%03d", h, m, s, r);
    }

    private static String clock(long ms) {
        long m = ms / 60000;
        long s = (ms % 60000) / 1000;
        return String.format(Locale.US, "%02d:%02d", m, s);
    }

    private static String stamp(long ms) {
        return new SimpleDateFormat("yyyyMMdd_HHmm", Locale.US).format(new Date(ms));
    }

    /** 放進「下載」資料夾：Android 10 以上走 MediaStore，舊版下次選 App 專屬外部目錄 */
    private String writeDownload(String name, String body) {
        byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
        if (Build.VERSION.SDK_INT >= 29) {
            try {
                ContentValues cv = new ContentValues();
                cv.put(MediaStore.Downloads.DISPLAY_NAME, name);
                cv.put(MediaStore.Downloads.MIME_TYPE, name.endsWith(".srt") ? "application/x-subrip" : "text/plain");
                cv.put(MediaStore.Downloads.IS_PENDING, 1);
                Uri uri = ctx.getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, cv);
                if (uri == null) return "";
                try (OutputStream os = ctx.getContentResolver().openOutputStream(uri)) {
                    if (os == null) return "";
                    os.write(bytes);
                }
                cv.clear();
                cv.put(MediaStore.Downloads.IS_PENDING, 0);
                ctx.getContentResolver().update(uri, cv, null, null);
                return "下載/" + name;
            } catch (Throwable ignored) {
            }
        }
        try {
            File pub = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS);
            if (pub != null && (pub.exists() || pub.mkdirs())) {
                File out = new File(pub, name);
                try (FileOutputStream fos = new FileOutputStream(out)) {
                    fos.write(bytes);
                }
                return "下載/" + name;
            }
        } catch (Throwable ignored) {
        }
        try {
            File ext = ctx.getExternalFilesDir(null);
            File dir = new File(ext == null ? ctx.getFilesDir() : ext, "export");
            if (!dir.exists()) dir.mkdirs();
            File out = new File(dir, name);
            try (FileOutputStream fos = new FileOutputStream(out)) {
                fos.write(bytes);
            }
            return out.getAbsolutePath();
        } catch (Throwable e) {
            return "";
        }
    }

    private static String read(File f) throws Exception {
        java.io.ByteArrayOutputStream bos = new java.io.ByteArrayOutputStream();
        try (java.io.FileInputStream in = new java.io.FileInputStream(f)) {
            byte[] buf = new byte[8192];
            int n;
            while ((n = in.read(buf)) > 0) bos.write(buf, 0, n);
        }
        return new String(bos.toByteArray(), StandardCharsets.UTF_8);
    }

    private static void write(File f, String s) {
        try (FileOutputStream fos = new FileOutputStream(f)) {
            fos.write(s.getBytes(StandardCharsets.UTF_8));
        } catch (Exception ignored) {
        }
    }
}

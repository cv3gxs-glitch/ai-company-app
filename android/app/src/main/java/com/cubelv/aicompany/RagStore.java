package com.cubelv.aicompany;

import android.content.Context;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;

import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.ArrayList;
import java.util.List;

/**
 * 手機裡的紀錄索引：一段文字一行，附上向量。
 * 資料量不大（幾千到幾萬段），直接精確比對 cosine，比近似搜尋還準。
 */
final class RagStore {

    static final class Hit {
        final String text;
        final String source;
        final long ts;
        final float score;

        Hit(String text, String source, long ts, float score) {
            this.text = text;
            this.source = source;
            this.ts = ts;
            this.score = score;
        }
    }

    private final SQLiteDatabase db;

    RagStore(Context ctx) {
        db = ctx.openOrCreateDatabase("rag.db", Context.MODE_PRIVATE, null);
        db.execSQL("CREATE TABLE IF NOT EXISTS segments(" +
                "id INTEGER PRIMARY KEY AUTOINCREMENT," +
                "source TEXT," +
                "ts INTEGER," +
                "text TEXT," +
                "vec BLOB)");
        db.execSQL("CREATE UNIQUE INDEX IF NOT EXISTS idx_rag_text ON segments(text)");
    }

    /** 同一段文字只收一次；回傳是不是真的新增 */
    synchronized boolean add(String source, String text, float[] vec) {
        if (text == null || text.trim().isEmpty() || vec == null || vec.length == 0) return false;
        ByteBuffer buf = ByteBuffer.allocate(vec.length * 4).order(ByteOrder.nativeOrder());
        for (float v : vec) buf.putFloat(v);
        android.content.ContentValues cv = new android.content.ContentValues();
        cv.put("source", source == null ? "" : source);
        cv.put("ts", System.currentTimeMillis());
        cv.put("text", text.trim());
        cv.put("vec", buf.array());
        long id = db.insertWithOnConflict("segments", null, cv, SQLiteDatabase.CONFLICT_IGNORE);
        return id != -1;
    }

    synchronized int count() {
        Cursor c = db.rawQuery("SELECT COUNT(*) FROM segments", null);
        try {
            return c.moveToFirst() ? c.getInt(0) : 0;
        } finally {
            c.close();
        }
    }

    synchronized void clear() {
        db.execSQL("DELETE FROM segments");
    }

    /** 找最像的 k 段 */
    synchronized List<Hit> search(float[] q, int k) {
        List<Hit> out = new ArrayList<>();
        if (q == null || q.length == 0) return out;
        Cursor c = db.rawQuery("SELECT text, source, ts, vec FROM segments", null);
        try {
            while (c.moveToNext()) {
                byte[] blob = c.getBlob(3);
                if (blob == null || blob.length != q.length * 4) continue;
                ByteBuffer buf = ByteBuffer.wrap(blob).order(ByteOrder.nativeOrder());
                double dot = 0, na = 0, nb = 0;
                for (int i = 0; i < q.length; i++) {
                    float v = buf.getFloat();
                    dot += q[i] * v;
                    na += q[i] * q[i];
                    nb += v * v;
                }
                if (na <= 0 || nb <= 0) continue;
                float score = (float) (dot / (Math.sqrt(na) * Math.sqrt(nb)));
                out.add(new Hit(c.getString(0), c.getString(1), c.getLong(2), score));
            }
        } finally {
            c.close();
        }
        out.sort((a, b) -> Float.compare(b.score, a.score));
        if (out.size() > k) return new ArrayList<>(out.subList(0, k));
        return out;
    }
}

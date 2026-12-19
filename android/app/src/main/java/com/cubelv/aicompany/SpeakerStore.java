package com.cubelv.aicompany;

import android.content.Context;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;

/**
 * 已註冊聲紋：filesDir/speakers.json，一筆 {id,name,embedding,dim,createdAt}。
 * embedding 是 CAM++ 的 192 維向量（正規化後存），只留在手機裡、不上傳。
 */
final class SpeakerStore {

    static final class Enrolled {
        String id = "";
        String name = "";
        float[] embedding;
        long createdAt;
    }

    private final Context ctx;

    SpeakerStore(Context ctx) {
        this.ctx = ctx.getApplicationContext();
    }

    private File file() {
        return new File(ctx.getFilesDir(), "speakers.json");
    }

    synchronized List<Enrolled> list() {
        List<Enrolled> out = new ArrayList<>();
        try {
            File f = file();
            if (!f.exists()) return out;
            JSONObject root = new JSONObject(read(f));
            JSONArray arr = root.optJSONArray("speakers");
            if (arr == null) return out;
            for (int i = 0; i < arr.length(); i++) {
                JSONObject o = arr.optJSONObject(i);
                if (o == null) continue;
                Enrolled e = new Enrolled();
                e.id = o.optString("id");
                e.name = o.optString("name");
                e.createdAt = o.optLong("createdAt");
                JSONArray emb = o.optJSONArray("embedding");
                if (emb != null && emb.length() > 0) {
                    e.embedding = new float[emb.length()];
                    for (int j = 0; j < emb.length(); j++) e.embedding[j] = (float) emb.optDouble(j);
                }
                if (!e.id.isEmpty() && e.embedding != null) out.add(e);
            }
        } catch (Exception ignored) {
        }
        return out;
    }

    /** 新增或更新（同名就更新那一筆的聲紋，免得越註冊越多筆） */
    synchronized Enrolled upsert(String name, float[] embedding) throws Exception {
        String clean = name == null || name.trim().isEmpty() ? "我" : name.trim();
        List<Enrolled> all = list();
        Enrolled target = null;
        for (Enrolled e : all) if (e.name.equals(clean)) { target = e; break; }
        if (target == null) {
            target = new Enrolled();
            target.id = "sp" + System.currentTimeMillis();
            target.name = clean;
            target.createdAt = System.currentTimeMillis();
            all.add(target);
        }
        target.embedding = embedding;
        save(all);
        return target;
    }

    synchronized boolean delete(String id) {
        List<Enrolled> all = list();
        boolean removed = all.removeIf(e -> e.id.equals(id));
        if (removed) {
            try { save(all); } catch (Exception ignored) { return false; }
        }
        return removed;
    }

    synchronized boolean rename(String id, String name) {
        String clean = name == null ? "" : name.trim();
        if (clean.isEmpty()) return false;
        List<Enrolled> all = list();
        for (Enrolled e : all) {
            if (e.id.equals(id)) {
                e.name = clean;
                try { save(all); } catch (Exception ex) { return false; }
                return true;
            }
        }
        return false;
    }

    private void save(List<Enrolled> all) throws Exception {
        JSONArray arr = new JSONArray();
        for (Enrolled e : all) {
            JSONObject o = new JSONObject();
            o.put("id", e.id);
            o.put("name", e.name);
            o.put("createdAt", e.createdAt);
            o.put("dim", e.embedding == null ? 0 : e.embedding.length);
            JSONArray emb = new JSONArray();
            if (e.embedding != null) for (float v : e.embedding) emb.put((double) v);
            o.put("embedding", emb);
            arr.put(o);
        }
        JSONObject root = new JSONObject();
        root.put("speakers", arr);
        try (FileOutputStream fos = new FileOutputStream(file())) {
            fos.write(root.toString().getBytes(StandardCharsets.UTF_8));
        }
    }

    private static String read(File f) throws Exception {
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        try (FileInputStream in = new FileInputStream(f)) {
            byte[] buf = new byte[8192];
            int n;
            while ((n = in.read(buf)) > 0) bos.write(buf, 0, n);
        }
        return new String(bos.toByteArray(), StandardCharsets.UTF_8);
    }
}

package com.cubelv.aicompany;

import android.content.Context;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.RandomAccessFile;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.List;

/**
 * 圓桌任務的存檔：一場討論一個 JSON 檔，放在 App 私有的 roundtable/tasks/ 底下。
 * 為什麼要落檔：討論可能跑十幾分鐘，App 被切掉或行程被回收時，進度與逐字稿不能不見。
 */
public class RoundtableStore {

    private final File dir;

    public RoundtableStore(Context ctx) {
        dir = new File(ctx.getFilesDir(), "roundtable/tasks");
        if (!dir.exists()) dir.mkdirs();
    }

    public File fileOf(String id) {
        return new File(dir, id + ".json");
    }

    public synchronized void save(JSONObject task) throws Exception {
        String id = task.optString("id", "");
        if (id.isEmpty()) throw new IOException("任務沒有 id");
        task.put("updatedAt", System.currentTimeMillis());
        File f = fileOf(id);
        File tmp = new File(dir, id + ".json.tmp");
        FileOutputStream out = new FileOutputStream(tmp);
        try {
            out.write(task.toString().getBytes(StandardCharsets.UTF_8));
            out.flush();
            out.getFD().sync();
        } finally {
            out.close();
        }
        if (!tmp.renameTo(f)) {
            // 少數檔案系統不支援覆蓋式 rename：先刪再換
            if (f.exists()) f.delete();
            if (!tmp.renameTo(f)) throw new IOException("存檔失敗");
        }
    }

    public synchronized JSONObject load(String id) throws Exception {
        File f = fileOf(id);
        if (!f.exists()) throw new IOException("找不到這場討論");
        RandomAccessFile raf = new RandomAccessFile(f, "r");
        try {
            long len = raf.length();
            // 正常一場幾百 KB；超過 8 MB 視為異常，避免一次吃掉記憶體
            if (len > 8L * 1024 * 1024) throw new IOException("任務檔過大");
            byte[] buf = new byte[(int) len];
            raf.readFully(buf);
            return new JSONObject(new String(buf, StandardCharsets.UTF_8));
        } finally {
            raf.close();
        }
    }

    /** 歷史清單：只回摘要欄位，不把逐字稿整包塞給前端。 */
    public synchronized JSONArray list() {
        JSONArray arr = new JSONArray();
        File[] files = dir.listFiles();
        if (files == null) return arr;
        List<File> sorted = new ArrayList<>();
        for (File f : files) {
            if (f.getName().endsWith(".json")) sorted.add(f);
        }
        Collections.sort(sorted, new Comparator<File>() {
            @Override
            public int compare(File a, File b) {
                return Long.compare(b.lastModified(), a.lastModified());
            }
        });
        for (File f : sorted) {
            try {
                JSONObject t = load(f.getName().replace(".json", ""));
                JSONObject row = new JSONObject();
                row.put("id", t.optString("id"));
                row.put("topic", t.optString("topic"));
                row.put("mode", t.optString("mode", "full"));
                row.put("state", t.optString("state", "done"));
                row.put("createdAt", t.optLong("createdAt"));
                row.put("updatedAt", t.optLong("updatedAt"));
                row.put("turns", t.optJSONArray("turns") == null ? 0 : t.optJSONArray("turns").length());
                JSONObject meta = t.optJSONObject("meta");
                row.put("calls", meta == null ? 0 : meta.optInt("calls"));
                row.put("sources", meta == null ? 0 : meta.optInt("sources"));
                arr.put(row);
                if (arr.length() >= 60) break;
            } catch (Exception ignored) {
                // 壞掉的檔就跳過，不要讓整個歷史清單掛掉
            }
        }
        return arr;
    }

    /** 刪掉一場；執行中的不給刪。 */
    public synchronized void delete(String id) {
        File f = fileOf(id);
        if (f.exists()) f.delete();
    }
}

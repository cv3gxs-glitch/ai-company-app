package com.cubelv.aicompany;

import android.Manifest;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.database.Cursor;
import android.media.MediaScannerConnection;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Base64;
import android.widget.Toast;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;

/**
 * 存到手機公開「下載」資料夾（v0.50.97）：報告 Markdown、圖片、語音等使用者按「下載」的檔案，
 * 一律進公開 Downloads，檔案管理員看得到，不再藏 App 內部／快取資料夾。
 * Android 10+ 用 MediaStore.Downloads（免權限、同名自動改名）；Android 9 走舊路徑＋權限。
 */
@CapacitorPlugin(
        name = "Downloads",
        permissions = {
                @Permission(alias = "storage", strings = {Manifest.permission.WRITE_EXTERNAL_STORAGE})
        })
public class DownloadsPlugin extends Plugin {

    private static String sanitize(String name) {
        String n = name == null ? "" : name.replaceAll("[\\\\/:*?\"<>|\\n\\r]", " ").trim();
        if (n.isEmpty() || n.equals(".") || n.equals("..")) n = "ai-company-file";
        if (n.length() > 120) {
            int dot = n.lastIndexOf('.');
            String ext = dot > 0 ? n.substring(dot) : "";
            n = n.substring(0, Math.max(1, 120 - ext.length())) + ext;
        }
        return n;
    }

    @PluginMethod
    public void saveText(PluginCall call) {
        String text = call.getString("text", "");
        save(call, text.getBytes(StandardCharsets.UTF_8));
    }

    @PluginMethod
    public void saveBase64(PluginCall call) {
        try {
            save(call, Base64.decode(call.getString("base64", ""), Base64.DEFAULT));
        } catch (Exception e) {
            call.reject("檔案內容解碼失敗：" + e.getMessage());
        }
    }

    private void save(PluginCall call, byte[] bytes) {
        if (Build.VERSION.SDK_INT < 29
                && getPermissionState("storage") != com.getcapacitor.PermissionState.GRANTED) {
            call.setKeepAlive(true);
            requestPermissionForAlias("storage", call, "storagePermCallback");
            // 暫存 bytes 供 callback 使用（call data 放不下大檔，用欄位）
            pendingBytes = bytes;
            return;
        }
        doSave(call, bytes);
    }

    private byte[] pendingBytes;

    @PermissionCallback
    private void storagePermCallback(PluginCall call) {
        byte[] bytes = pendingBytes;
        pendingBytes = null;
        if (getPermissionState("storage") != com.getcapacitor.PermissionState.GRANTED) {
            call.reject("沒有儲存權限，無法存到下載資料夾");
            return;
        }
        doSave(call, bytes == null ? new byte[0] : bytes);
    }

    private void doSave(PluginCall call, byte[] bytes) {
        String fileName = sanitize(call.getString("fileName", "ai-company-file"));
        String mime = call.getString("mimeType", "application/octet-stream");
        new Thread(() -> {
            try {
                String savedName;
                String uri;
                if (Build.VERSION.SDK_INT >= 29) {
                    ContentResolver resolver = getContext().getContentResolver();
                    ContentValues values = new ContentValues();
                    values.put(MediaStore.Downloads.DISPLAY_NAME, fileName);
                    values.put(MediaStore.Downloads.MIME_TYPE, mime);
                    values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
                    values.put(MediaStore.Downloads.IS_PENDING, 1);
                    Uri item = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                    if (item == null) throw new Exception("MediaStore 建立檔案失敗");
                    try (OutputStream out = resolver.openOutputStream(item)) {
                        if (out == null) throw new Exception("無法開啟下載檔案寫入");
                        out.write(bytes);
                    }
                    values.clear();
                    values.put(MediaStore.Downloads.IS_PENDING, 0);
                    resolver.update(item, values, null, null);
                    savedName = queryDisplayName(resolver, item, fileName);
                    uri = item.toString();
                } else {
                    File dir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS);
                    if (!dir.exists() && !dir.mkdirs()) throw new Exception("無法建立下載資料夾");
                    File out = uniqueFile(dir, fileName);
                    try (FileOutputStream fos = new FileOutputStream(out)) {
                        fos.write(bytes);
                    }
                    MediaScannerConnection.scanFile(getContext(), new String[]{out.getAbsolutePath()},
                            new String[]{mime}, null);
                    savedName = out.getName();
                    uri = Uri.fromFile(out).toString();
                }
                String path = "Downloads/" + savedName;
                if (getActivity() != null) {
                    getActivity().runOnUiThread(() ->
                            Toast.makeText(getContext(), "已存到 " + path, Toast.LENGTH_LONG).show());
                }
                JSObject ret = new JSObject();
                ret.put("fileName", savedName);
                ret.put("path", path);
                ret.put("uri", uri);
                call.resolve(ret);
            } catch (Exception e) {
                call.reject("存到下載資料夾失敗：" + e.getMessage());
            }
        }).start();
    }

    private String queryDisplayName(ContentResolver resolver, Uri item, String fallback) {
        try (Cursor c = resolver.query(item,
                new String[]{MediaStore.Downloads.DISPLAY_NAME}, null, null, null)) {
            if (c != null && c.moveToFirst()) {
                String name = c.getString(0);
                if (name != null && !name.isEmpty()) return name;
            }
        } catch (Exception ignored) {
        }
        return fallback;
    }

    private File uniqueFile(File dir, String fileName) {
        File f = new File(dir, fileName);
        if (!f.exists()) return f;
        int dot = fileName.lastIndexOf('.');
        String base = dot > 0 ? fileName.substring(0, dot) : fileName;
        String ext = dot > 0 ? fileName.substring(dot) : "";
        for (int i = 1; i < 1000; i++) {
            f = new File(dir, base + " (" + i + ")" + ext);
            if (!f.exists()) return f;
        }
        return new File(dir, base + "-" + System.currentTimeMillis() + ext);
    }
}

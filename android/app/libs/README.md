# 這裡的兩個 AAR 動過，換版時要照這份重做

App 只裝 arm64（`build.gradle` 的 `abiFilters 'arm64-v8a'`）。

## 為什麼要動

ONNX Runtime 的符號帶版本標記：掃描文字與圖片放大（4j 橋接）要 `VERS_1.28.0`，
聽譯與聲音克隆（sherpa-onnx）要 `VERS_1.28.2`。同一顆 `libonnxruntime.so` 只能滿足一邊，
兩顆套件又都帶同名原生檔，先前的做法是 `pickFirst` 只留一份，結果另一邊一定壞
（`dlopen failed: cannot locate symbol "OrtGetApiBase"`）。

## 現在的做法：兩邊各用各的引擎，不再共用

| 檔案 | 內容 |
| --- | --- |
| `onnxruntime-android-1.28.0.aar` | 官方 1.28.0（Maven Central），完整版：`libonnxruntime4j_jni.so` 與 `libonnxruntime.so` 都在，只留 `jni/arm64-v8a/` |
| `sherpa-onnx-2.0.4.aar` | sherpa 官方 **static-link-onnxruntime** 版的 `libsherpa-onnx-jni.so`（引擎已靜態編進去、沒有 `NEEDED libonnxruntime.so`），只留這一顆 |

兩邊互不相干：sherpa 用自己的引擎，掃描文字與放大用 AAR 那一份，不會再互搶符號。

## 怎麼重做

1. 下載 ONNX Runtime 官方完整 AAR：
   `https://repo1.maven.org/maven2/com/microsoft/onnxruntime/onnxruntime-android/<版本>/onnxruntime-android-<版本>.aar`
   只留 `jni/arm64-v8a/`。
2. 下載 sherpa-onnx 官方 Android 包（要 **static-link-onnxruntime** 那個）：
   `https://github.com/k2-fsa/sherpa-onnx/releases/download/v<版本>/sherpa-onnx-v<版本>-android-static-link-onnxruntime.tar.bz2`
3. 從裡面取 `jniLibs/arm64-v8a/libsherpa-onnx-jni.so`，放進 sherpa AAR 的 `jni/arm64-v8a/`，
   其他 so（c-api、cxx-api、原廠 libonnxruntime.so）全部不要。
4. 兩個 AAR 都只留 `jni/arm64-v8a/` 底下的原生檔。
5. 確認 static 版沒有依賴外部引擎（用 ELF 工具看 NEEDED 清單不應出現 `libonnxruntime.so`）。

## 判斷依據（2026-12-14 調查）

- 0.37.0 的安裝檔裡 `libonnxruntime.so` 是 1.28.0，但有兩個套件要 `VERS_1.28.2`：
  `libsherpa-onnx-jni.so` 與 `libsherpa-onnx-c-api.so`。
- `libonnxruntime4j_jni.so` 要 `VERS_1.28.0`。
- 所以「只留一份引擎」不可能同時滿足，只能讓 sherpa 自帶引擎。

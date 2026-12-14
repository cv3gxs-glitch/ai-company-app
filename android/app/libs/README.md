# 這裡的兩個 AAR 動過，換版時要照這份重做

App 只裝 arm64（`build.gradle` 的 `abiFilters 'arm64-v8a'`），但兩個套件原本都帶四種 ABI，
而且**各自帶不同版本的 ONNX Runtime**，導致「圖片放大」載入時出現
`dlopen failed: cannot locate symbol "OrtGetApiBase"`：Java 橋接是 1.28.0、引擎本體是 sherpa 內建的 1.28.2。

## 現在的樣子

| 檔案 | 內容 |
| --- | --- |
| `onnxruntime-android-1.28.0.aar` | 官方 1.28.0（Maven Central），**補回** `jni/arm64-v8a/libonnxruntime.so`、其他 ABI 移除 |
| `sherpa-onnx-2.0.4.aar` | 官方 2.0.4，**移除**它自己帶的 `libonnxruntime.so`、其他 ABI 移除 |

兩邊的引擎與 Java 橋接都是 1.28.0，符號對得上；掃描文字（PP-OCRv5）、聽譯（SenseVoice）、
生圖（iris-3b）、圖片放大（4x-UltraSharp）共用同一份引擎。

## 怎麼重做

1. 下載官方完整 AAR：
   `https://repo1.maven.org/maven2/com/microsoft/onnxruntime/onnxruntime-android/<版本>/onnxruntime-android-<版本>.aar`
2. 從裡面取出 `jni/arm64-v8a/libonnxruntime.so`，放回 `onnxruntime-android-<版本>.aar`（若下載的是完整版就已包含）。
3. 解開 `sherpa-onnx-*.aar`，刪掉所有 `libonnxruntime.so`。
4. 兩個 AAR 都只留 `jni/arm64-v8a/` 底下的原生檔（其他 ABI 用不到，佔空間也拖慢建置）。
5. 確認版本：`libonnxruntime4j_jni.so` 與 `libonnxruntime.so` 必須同一版；sherpa 若之後升級到
   綁不同 ONNX Runtime 版本的版本，改成換掉那一邊的 `libonnxruntime.so`，不要兩份並存。

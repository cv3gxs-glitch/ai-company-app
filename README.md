# AI智能公司 App

把「AI智能公司」的架構做成一支手機 App（Android、iPhone 共用同一份網頁程式，再用 Capacitor 包成原生殼）。

目前的版本：**0.1.2**

## 現在有什麼

| 分頁 | 內容 |
| --- | --- |
| 對談 | 選一組金鑰直接跟 AI 對話 |
| 圓桌 | 依「依據／風險／落地」三個角度討論，最後由主席收斂 |
| 地端模型 | 模型跑在手機上，不連網、不扣點 |
| 設定 | 自己決定要加幾組模型與金鑰（Agnes／Gemini／Groq／NVIDIA／自訂端點） |

### 地端模型現況

| 模型 | 用途 | 狀態 |
| --- | --- | --- |
| EfficientNet-Lite0（18 MB） | 認圖片 | 可用 |
| Selfie Multiclass（16 MB） | 人像去背 | 可用 |
| Swin2SR x2 | 放大 | 待接線 |
| CLIP ViT-B/32 | 用文字找圖 | 待接線 |
| FLUX.2 klein 4B | 生圖 | 待接線 |
| Qwen-Image 2.1 | 生圖 | 待接線 |
| MiniMax-H3 | 圖片生影片 | 待接線 |
| FastH3 | 文字生影片 | 待接線 |
| YuE2 | 生音樂 | 待接線 |

## 目錄

```
src/            網頁程式的原始碼（React + TypeScript）
  pages/        四個分頁：對談、圓桌、地端模型、設定
  lib/          金鑰儲存、呼叫模型的 API、原生模組的介面
android/        Android 原生殼（含自己寫的 LocalModel 原生模組）
.github/        GitHub Actions：推上去就自動編一支 APK
```

### 自己寫的原生模組

`android/app/src/main/java/com/cubelv/aicompany/LocalModelPlugin.java`

用 Google 的 LiteRT（TensorFlow Lite）在手機上直接跑 `.tflite` 模型。目前有四個動作：

- `diagnose`：看這台手機的記憶體、核心數、能不能跑原生推論
- `listModels` / `downloadModel` / `deleteModel`：模型的新增與刪除（存在 App 的私有目錄）
- `classifyImage`：認圖片，回前五名
- `removeBackground`：人像去背，回透明背景的 PNG

推論一律丟到背景執行緒，避免畫面凍住。

## 怎麼編一支 APK

### 用 GitHub 自動編（推薦）

推到 `main` 分支就會自動跑，編好的安裝檔在該次執行的 Artifacts 裡（`app-debug`）。也可以在 Actions 頁面按「Run workflow」手動跑。

### 在自己電腦上編

需要：Node.js 20、JDK 21、Android SDK（Build-Tools 35）。

```bash
npm ci
npm run build
npx cap sync android
cd android && ./gradlew assembleDebug
```

產出的檔案：`android/app/build/outputs/apk/debug/app-debug.apk`

> Capacitor 7 需要 JDK 21，JDK 17 會出現 `invalid source release: 21`。

## 版號規則

改一次就往上跳一版，兩個地方要一起改：

- `package.json` 的 `version`
- `android/app/build.gradle` 的 `versionCode`（每次 +1，上架時不能重複）與 `versionName`

## 上架前還要做的事

- 產生正式簽章檔（keystore），金鑰不要放進這個 repo，用 GitHub Actions 的 Secrets
- 改成 `assembleRelease`（現在的 `assembleDebug` 只能自己裝來測試）
- iPhone 版：用 GitHub 的 macOS 機器編（不需要自己的 Mac），需要 Apple Developer 帳號（每年 99 美元）

## 授權

私人專案，保留所有權利。

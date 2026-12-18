# AI智能公司 App

把「AI智能公司」的架構做成一支手機 App：React + TypeScript 寫一份網頁程式，用 Capacitor 包成 Android（arm64）原生殼，iOS 共用同一份程式碼。

目前的版本：**0.50.49**（versionCode 155）

## 設計策略：站在免費 AI 服務上

這個 App 刻意建立在免費 AI 服務之上：雲端模型用各家的免費額度與免費 API，地端模型直接跑在手機上。免費模型會一直變強，App 就跟著變強，不需要為每一代模型重寫。程式的重點因此放在「調度」而不是「綁定某一家」：統一的模型路由、工具註冊、任務狀態與產物索引，讓任何新模型接上來就能被 CEO 代理人與圓桌使用。

## 功能

| 分頁 | 內容 |
| --- | --- |
| 對談 | 多模型對話（雲端免費模型＋地端模型），工具列含即時聽譯、生圖、生影片、去背、放大、掃描文字、聲音克隆、問我的紀錄 |
| CEO 代理人 | 由一個 CEO 模型統籌其他模型與 47 個工具（查網路、讀寫檔案、跑地端模型、生圖生影片、翻譯、RAG 等），任務有完整狀態機，App 被殺掉也能知道上次做到哪 |
| 圓桌 | 多個模型獨立回答、交叉質疑、重評，最後由主席收斂成一份結論 |
| 地端模型 | 模型跑在手機上，不連網、不扣點（見下表） |
| 紀錄 | 對話與聽譯紀錄，可匯出、可語意搜尋（RAG） |
| 瀏覽器 | ChatGPT 與 Gemini 網頁版放在 App 裡，可同時送同一句、讀回答案、管理登入 |
| 設定 | 訂閱／AI 模型／對談與語音／App 四頁，含診斷資訊（錯誤分類統計、任務與產物摘要、匯出） |

介面支援九種語言：繁體中文、繁體中文（香港）、简体中文、English、日本語、한국어、ไทย、Tiếng Việt、Bahasa Indonesia。AI 回覆語言跟隨介面語言。

### 地端模型

| 模型 | 用途 |
| --- | --- |
| iris-3b Turbo | 本機生圖（768×768、四步、離線不扣點） |
| Wan 2.1 T2V 1.3B | 本機生影片（832×480、16fps、約 5 秒、無聲；stable-diffusion.cpp 引擎編進 App，Vulkan 優先、CPU 備援） |
| SenseVoice Small | 即時聽譯（中英日韓粵，sherpa-onnx） |
| ZipVoice | 聲音克隆（3～15 秒錄音，中英） |
| Gemma 4 E2B | 離線聊天、看圖（LiteRT，GPU 優先、CPU 備援） |
| EmbeddingGemma 2 | 紀錄語意搜尋（RAG，本機向量比對） |
| PP-OCRv5／ML Kit | 掃描文字（PP-OCRv5 高精度，ML Kit 備援免下載） |
| Selfie Multiclass／4x-UltraSharp | 人像去背／圖片 4 倍放大 |

## 架構

核心調度層都在 `src/lib/`，對談、CEO、圓桌三條路徑共用同一套：

- **ModelRouter**（`modelRouter.ts`）：統一模型排序。依能力、實測延遲、成功率與冷卻狀態評分，未測過的模型有探索加成不會被餓死；手動指定順序時尊重手動順序。
- **ToolRegistry**（`toolRegistry.ts`）：47 個 CEO 工具的單一定義來源，CEO 提示詞的工具清單、工具名稱正規化、動作標籤都由它產生，不再手維護多份清單。
- **TaskMachine**（`taskMachine.ts`）：持久化任務紀錄（queued／running／done／failed／cancelled／interrupted 等狀態與合法轉移），App 重啟後能分辨「上次被中斷」與「失敗」，並提示續做。
- **ArtifactBus**（`artifactBus.ts`）：統一產物索引，CEO 工具產出、對談媒體、建置 APK 都登記在同一處（只存索引不存 base64 本體）。
- **Diagnostics**（`diagnostics.ts`＋`appError.ts`）：錯誤分 10 類（可否重試、給使用者看的訊息），本機保留最近 300 筆環形紀錄、自動遮罩密鑰、不上傳；設定頁可看統計與匯出。
- **EngineMutex**（`engineMutex.ts`）：重型地端引擎（生圖／生影片／離線聊天等）全域互斥、FIFO 排隊、等待中可取消，避免同時載入兩個大模型把記憶體撐爆。
- **i18n**（`i18n.ts`＋`i18n/*.ts`）：每語系一個模組（zh-Hant、zh-Hans、en、ja、ko、th、vi、id 各 827 條，zh-HK 只覆蓋少數香港用法、其餘沿用繁中），`i18n.ts` 同步組表查表；查不到的 key 顯示 key 本身。

原生模組在 `android/app/src/main/java/com/cubelv/aicompany/`：`LocalModelPlugin`（LiteRT／ONNX／sherpa-onnx 地端推論、下載、聽譯、OCR、RAG）與 `WebAIPlugin`（ChatGPT／Gemini WebView）。推論一律走背景執行緒，長時間生成用前景服務避免被系統砍掉。

## 目錄

```
src/            網頁程式原始碼（React + TypeScript）
  pages/        六個分頁：對談、圓桌、地端模型、紀錄、瀏覽器、設定
  lib/          調度層（ModelRouter／ToolRegistry／TaskMachine／ArtifactBus／診斷）、
                模型 API、原生模組介面、i18n 語系模組
android/        Android 原生殼（含 LocalModel 與 WebAI 原生模組）
.github/        GitHub Actions：推上去就自動編 APK 並發布更新
```

## 怎麼編一支 APK

### 用 GitHub 自動編（推薦）

推到 `main` 分支就會自動跑（也可以在 Actions 頁面手動 Run workflow）。編譯完成後會自動發布：APK 上傳到公開的 releases repo，並更新 gist 上的 `app.json`（版本與下載連結），App 內檢查更新就會抓到新版。

簽章金鑰與密碼**不在 repo 裡**，只存在 GitHub Actions Secrets，CI 執行時才注入：

- `ANDROID_KEYSTORE_BASE64`：keystore 檔的 base64，CI 解碼到暫存路徑
- `ANDROID_KEYSTORE_PASSWORD`／`ANDROID_KEY_ALIAS`／`ANDROID_KEY_PASSWORD`：簽章密碼與別名
- `PUBLISH_TOKEN`：發布 APK 到 releases repo 與更新 gist 用的 token

`android/app/build.gradle` 只從環境變數讀簽章資訊，缺任何一個就直接讓建置失敗，不會產出未簽章或錯簽章的 APK。請勿把 keystore 檔或任何密碼 commit 進 repo。

### 在自己電腦上編

需要：Node.js 20、JDK 21、Android SDK（Build-Tools 35），以及簽章環境變數（見上）。

```bash
npm ci
npm run build
npx cap sync android
cd android && ./gradlew assembleRelease
```

> Capacitor 7 需要 JDK 21，JDK 17 會出現 `invalid source release: 21`。

## 版號規則

改一次就往上跳一版，兩個地方要一起改：

- `package.json` 的 `version`
- `android/app/build.gradle` 的 `versionCode`（每次 +1，不能重複）與 `versionName`

## 授權

私人專案，保留所有權利。

# AI智能公司 App

把「AI智能公司」的架構做成一支手機 App（Android、iPhone 共用同一份網頁程式，再用 Capacitor 包成原生殼）。

目前的版本：**0.14.6**

## 0.14.6 修了什麼

- 修好「記憶體明明夠卻不能下載」：8 GB 以上的大模型（FastH3）改成看**手機總記憶體**，不再拿當下可用記憶體去比 12 GB——16 GB 的手機平常可用只有 5～7 GB，原本會被誤擋。小模型照舊看當下可用記憶體。
- 「跑起來順不順」的標籤同步改成同一套算法，FastH3 不會再被標成「會很慢」。
- FastH3 卡片說明補上實際預估：一支 5 秒影片約 12～20 分鐘，11.6 GB 建議走 Wi-Fi 下載。

## 0.14.5 修了什麼

- 朗讀不再卡在「準備中」：每一句有自己的編號，前端先記下編號再送出，聲音一出來畫面就切成「停止」；四秒內沒收到開始播放也會放行，不會永遠轉圈。
- 朗讀不再誤報「系統語音沒辦法合成」：合成改成一次只做一句（排隊），不會兩句互搶進度回報；逾時從 30 秒放寬到 90 秒；真的失敗會寫出原因（錯誤碼、逾時、沒產生音檔），按停止不會再跳錯誤。
- 語速改成 1／2／3／4 四檔，預設 3（接近一般人講話速度）；舊版存的 1.5／2.5 會自動歸到 3。
- 地端模型清單新增「FastH3（MiniMax H3 四步蒸餾版）」：約 14.3 GB，包含四步去噪圖、11.6 GB 共用權重與影片 VAE 解碼器；下載完可以按「測試這台能不能跑」，會檢查記憶體門檻並把第一步的圖與權重接起來。低於 12 GB 記憶體會直接標示不建議、擋掉下載。
- 下載前先檢查手機剩餘空間，不夠會直接講還差多少。

## 0.14.4 修了什麼

- 朗讀改成自己播合成好的音檔（AudioTrack）：按停止就是真的斷，不會再唸完；一次點擊也只會出一個聲音，不會播兩次。準備中會顯示「⏳ 準備中…」，按了可取消。
- 語速改成 1.0／1.5／2.0／2.5／3.0 五檔，對話頁上方與設定頁都一樣，預設 1.5。
- 新增「生影片」：用 Agnes 的影片模型（`agnes-video-2.5`）做 5 秒、帶聲音的短影片，需要一組 Agnes 金鑰；完成後可直接在對話裡播放、儲存或分享。
- Bonsai 本機生圖這版先全部收起來：地端模型清單不再顯示、也不能下載，已下載的檔案會自動刪掉（先把 4 GB 空間還你），下次連引擎一起重新評估。
- LTX-Video 地端模型目前只有名稱、沒有模型檔與推論引擎，這版不開放；影片功能先走雲端。

## 0.14.3 修了什麼

- 朗讀改成先合成音檔、再用播放器播，按停止一定斷得掉；對話頁上方直接有語速可切（0.9～1.5）。
- 聽譯按停止不再多一則「已停止」對話；發生錯誤才留訊息。
- 聽譯紀錄頁有「選取」：可全選、一次刪掉多筆。
- Bonsai 下載放寬：90 秒完全沒資料才重連、最多重試 100 次、畫面會顯示目前速度，慢速也讓它載完。
- 聲音克隆：錄音延長到 15 秒；生成改成逐句產生再串起來，長句結尾不再被吃掉；多了品質選項（快／標準／高）。

## 0.14.2 修了什麼

- 聽寫真的開得起來：手機上只留 sherpa 原廠那一份 ONNX Runtime（1.28.2），不再和 Maven 那份（1.28.0）互搶；第一次按麥克風的權限回覆也接回來了。
- 聽寫失敗會直接講卡在哪一段（準備／載入模型／開麥克風）與真正原因。
- 朗讀語速預設 1.15（可在設定調 0.9～1.3），英文回覆改用英文語音；按停止會真的中斷，不再被別句的「唸完」打斷狀態。
- 聲音克隆改成兩段：先設定一次聲音（錄音或選檔＋對應文字），之後直接打字就能念；面板裡會顯示錯誤，不再「按了沒反應」。
- 錄音補上 `MODIFY_AUDIO_SETTINGS` 權限，網頁麥克風才拿得到。
- Bonsai 下載：卡住時自動換鏡像站、最多重試 30 次、下載完比對檔案大小，進度至少每 1.5 秒動一次。

## 現在有什麼

| 分頁 | 內容 |
| --- | --- |
| 對談 | 選一組金鑰直接跟 AI 對話；地端聽譯、放大照片、掃描文字、問我的紀錄都在這裡 |
| 圓桌 | 依「依據／風險／落地」三個角度討論，最後由主席收斂 |
| 地端模型 | 模型跑在手機上，不連網、不扣點 |
| 紀錄 | 聽譯逐字稿，可匯出 txt／srt |
| 設定 | 自己決定要加幾組模型與金鑰（Agnes／Gemini／Groq／NVIDIA／自訂端點）、即時聽譯語言 |

### 地端模型現況

| 模型 | 用途 | 狀態 |
| --- | --- | --- |
| SenseVoice Small（239 MB） | 即時聽譯（中英日韓粵） | 0.14.2 修正 |
| ZipVoice 聲音克隆（204 MB） | 用 3～15 秒錄音克隆聲音（中英）；設定一次後直接打字 | 0.14.2 |
| Gemma 4 E2B（2.6 GB） | 離線聊天、看圖 | 可用 |
| EmbeddingGemma 2 text 270m（164 MB） | 紀錄語意搜尋（RAG） | 0.12.0 |
| Selfie Multiclass（16 MB） | 人像去背 | 可用 |
| 4x-UltraSharp（67 MB） | 圖片放大（ONNX，固定 4 倍） | 0.13.1 |
| ML Kit 中文辨識 | 掃描文字（備援，不用下載模型） | 0.12.0 |
| PP-OCRv5（21 MB） | 高精度掃描文字（印刷中文／英文／日文） | 0.13.0 |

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

用 Google 的 LiteRT（TensorFlow Lite）在手機上直接跑 `.tflite` / `.litertlm` 模型：

- `diagnose`：看這台手機的記憶體、核心數、能不能跑原生推論
- `listModels` / `downloadModel` / `deleteModel`：模型的新增與刪除（存在 App 的私有目錄）
- `removeBackground`：人像去背，回透明背景的 PNG
- `upscale`：4x-UltraSharp 圖片放大（ONNX Runtime，固定 4 倍，大圖分塊處理）
- `liveStart` / `liveStop`：即時聽譯（SenseVoice，中英日韓粵，走 sherpa-onnx）；開聽譯前先放掉其他大模型，載入分「放模型 → 載引擎 → 開麥克風」三段記錄，卡在哪一段會寫進錯誤紀錄
- `liveSelfTest`：只載入聽打模型、不開麥克風，先確認這台手機載得起來
- `ocrImage`：掃描文字。有下載 PP-OCRv5 就用它（ONNX Runtime，偵測＋辨識），沒有或失敗就回頭用 ML Kit
- `ragAdd` / `ragSearch`：紀錄語意搜尋（EmbeddingGemma 2 + 本機向量比對）
- `localChat`：Gemma 4 E2B 離線對談（可附一張圖）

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

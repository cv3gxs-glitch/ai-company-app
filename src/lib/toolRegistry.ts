// CEO 工具註冊表（強化階段 3）：所有工具只在這裡定義一次。
// CEO 系統提示的工具清單、工具名正規化（KNOWN_TOOL_NAMES）、規劃階段允許清單、
// 可並行唯讀清單都由這份定義衍生，避免清單與實際 dispatch 漂移
// （先前 KNOWN_TOOL_NAMES 就漏了 generate_image_local、generate_video、
// live_translate、model_status、rag_add，模型寫成 modelstatus 之類就對不回來）。
// owner：'tools' 的 handler 在 ceoTools.runCeoTool；'agent' 的 handler map 在
// ceoAgent 內（需要任務狀態，handler 以閉包引用同一份 ctx／任務狀態）。
// actionLabel 是執行時 UI 顯示的動作標籤（toolActionLabel 由此衍生）。
// promptLine 是系統提示裡逐字的一行；同一行介紹兩個工具時第二個的 promptLine 為空字串。

export interface ToolDef {
  name: string;
  /** 提示清單的分組索引（見 TOOL_GROUP_HEADINGS） */
  group: number;
  owner: 'tools' | 'agent';
  promptLine: string;
  /** 重型地端引擎工具：執行時走 engineMutex 序列化，避免互相搶記憶體 */
  heavyLocal?: boolean;
  /** 無副作用、可與其他唯讀工具並行 */
  parallelReadonly?: boolean;
  /** 規劃階段（核准前）允許使用 */
  planAllowed?: boolean;
  /** 規劃階段禁止的寫入工具 */
  planBlockedWrite?: boolean;
  /** 只在 VIDEO_GEN_ENABLED 時出現在提示清單（dispatch 永遠存在） */
  videoOnly?: boolean;
  /** 執行時 UI 動作標籤；未定義時顯示「使用工具：<name>」 */
  actionLabel?: string;
  /** 標籤後面接上 args.path（有的話） */
  actionLabelWithPath?: boolean;
}

export const TOOL_GROUP_HEADINGS: string[] = [
  "【GitHub 連線與 repo 設定】（任何模式都能用）",
  "【規劃與記憶】",
  "【GitHub repo 程式碼】（做 App 時）",
  "【GitHub 編譯現場】（做 App 時）",
  "【App 內建能力（雲端與地端）】",
];

export const TOOL_DEFS: ToolDef[] = [
  { name: "github_status", group: 0, owner: 'agent', promptLine: "- github_status：查看 GitHub token 是否已設定、登入帳號與目前預設修改的 repo，不用參數" },
  { name: "github_list_repos", group: 0, owner: 'agent', promptLine: "- github_list_repos：列出你 GitHub 帳號看得到的 repo（名稱、公開或私有、更新時間），參數 {\"limit\":30}" },
  { name: "github_create_repo", group: 0, owner: 'agent', promptLine: "- github_create_repo：在你的 GitHub 帳號建立新的 repo 並設為目前要改的 repo，參數 {\"name\":\"小寫英文名稱，例如 ledger-app\",\"private\":true,\"description\":\"可選說明\"}；名稱重複時會回報已存在，不要硬改既有 repo" },
  { name: "github_set_repo", group: 0, owner: 'agent', promptLine: "- github_set_repo：把既有的 repo 設為目前要改的 repo，參數 {\"repo\":\"owner/repo\"}" },
  { name: "propose_plan", group: 1, owner: 'agent', promptLine: "- propose_plan：提出完整計畫等使用者按「開始做」（規劃階段最後一定要呼叫），參數 {\"goal\":\"目標\",\"summary\":\"做法摘要\",\"assumptions\":[\"假設\"],\"options\":[{\"name\":\"方案名稱\",\"summary\":\"怎麼做\",\"pros\":\"優點\",\"cons\":\"缺點\",\"recommended\":true}],\"recommendation\":\"推薦哪個與原因\",\"steps\":[\"步驟一\",\"步驟二\"],\"files\":[\"預計改的檔案\"],\"openQuestions\":[\"還想問使用者的問題\"],\"verification\":\"怎麼確認做好\"}（steps 也可以寫 {\"title\":\"...\",\"detail\":\"...\"}；做全新的 App 時一定要多帶 \"newRepo\":\"新 repo 的英文小寫名稱（只用小寫英文字母、數字與連字號，例如 ledger-app）\"）", actionLabel: "正在擬定計畫…" },
  { name: "plan_step", group: 1, owner: 'agent', promptLine: "- plan_step：更新計畫步驟狀態，參數 {\"id\":\"步驟編號或名稱\",\"status\":\"pending|doing|done\",\"note\":\"選填說明\"}" },
  { name: "remember", group: 1, owner: 'tools', promptLine: "- remember：記下這個專案的慣例或決定，參數 {\"note\":\"要記住的事\",\"kind\":\"note|convention\"}" },
  { name: "save_skill", group: 1, owner: 'tools', promptLine: "- save_skill：把一個成功完成的多步流程存成技能（playbook），之後遇到類似任務可以重用，參數 {\"name\":\"技能名稱\",\"description\":\"一句話說明什麼時候用\",\"steps\":[\"步驟一\",\"步驟二\"]}；同名會更新內容。完成一個值得重用的多步任務後主動存下來（步驟寫具體：用哪個工具、參數怎麼帶、要注意什麼）", actionLabel: "正在存技能…" },
  { name: "list_skills", group: 1, owner: 'tools', promptLine: "- list_skills：列出已學會的技能（名稱、說明、使用次數），參數 {\"query\":\"可選關鍵字\"}", parallelReadonly: true, planAllowed: true, actionLabel: "正在查看技能…" },
  { name: "use_skill", group: 1, owner: 'tools', promptLine: "- use_skill：取用一個技能的完整 playbook 步驟並照著做，參數 {\"name\":\"技能名稱或關鍵字\"}；系統提示的【已學會的技能】清單有符合的技能時，先呼叫這個拿步驟，不要憑印象", planAllowed: true, actionLabel: "正在取用技能…" },
  { name: "schedule_reminder", group: 1, owner: 'tools', promptLine: "- schedule_reminder：設定提醒（到時間跳通知），參數 {\"text\":\"提醒內容\",\"at\":\"2026-12-19 09:00\"}；也可以用 delay_minutes（幾分鐘後）、recurrence:\"daily\" 加 time:\"09:00\"（每天）、recurrence:\"weekly\" 加 weekday（0=週日…6=週六）加 time（每週）。時間用手機本地時間", actionLabel: "正在設定提醒…" },
  { name: "list_reminders", group: 1, owner: 'tools', promptLine: "- list_reminders：列出目前所有提醒與排程任務，不用參數", parallelReadonly: true, planAllowed: true, actionLabel: "正在查看排程…" },
  { name: "cancel_reminder", group: 1, owner: 'tools', promptLine: "- cancel_reminder：取消一個提醒或排程任務，參數 {\"id\":\"排程 id 或標題關鍵字\"}", actionLabel: "正在取消排程…" },
  { name: "schedule_task", group: 1, owner: 'tools', promptLine: "- schedule_task：排程讓 CEO 之後自動執行一個任務（到時間跳通知並排進 CEO 佇列），參數 {\"prompt\":\"要 CEO 做的事，寫完整一點\",\"title\":\"可選標題\",\"at\":\"2026-12-19 09:00\"}；時間參數同 schedule_reminder（delay_minutes／daily／weekly）", actionLabel: "正在排程任務…" },
  { name: "list_events", group: 1, owner: 'tools', promptLine: "- list_events：查看手機行事曆事件（Google 帳號同步進手機的也在內），參數 {\"days\":7}（從今天起幾天）；也可以 {\"date\":\"2026-12-19\"} 看某一天，或 {\"from\":\"2026-12-19\",\"to\":\"2026-12-26\"}。時間用手機本地時間；只有 Android App 能用，沒權限時工具會跳授權對話框", planAllowed: true, actionLabel: "正在查看行事曆…" },
  { name: "create_event", group: 1, owner: 'tools', promptLine: "- create_event：在手機行事曆建立事件，參數 {\"title\":\"事件標題\",\"start\":\"2026-12-19 14:00\",\"end\":\"2026-12-19 15:00\",\"location\":\"可選地點\",\"description\":\"可選說明\"}；end 省略預設一小時，也可用 duration_minutes；全天事件 start 給日期 {\"start\":\"2026-12-19\"}；重複事件加 recurrence:\"daily|weekly|monthly|yearly\"（可加 count 或 until）。建立前會查衝突：與既有事件重疊仍會建立但結果會註明，完全相同（同標題同時間）則不重複建立。時間用手機本地時間", actionLabel: "正在建立行事曆事件…" },
  { name: "read_notifications", group: 1, owner: 'tools', promptLine: "- read_notifications：讀手機上其他 App 的最近通知（LINE、銀行、包裹…，本機記錄上限 200 則、驗證碼已遮蔽），參數 {\"app\":\"可選 App 名稱關鍵字\",\"keyword\":\"可選關鍵字\",\"hours\":24,\"limit\":30}。只有 Android App 且使用者已授予通知存取才能用，沒授權時工具會回設定步驟，照著轉達", parallelReadonly: true, planAllowed: true, actionLabel: "正在讀手機通知…" },
  { name: "search_email", group: 1, owner: 'tools', promptLine: "- search_email：搜尋 Gmail 收件匣，參數 {\"from\":\"寄件者關鍵字\",\"subject\":\"主旨關鍵字\",\"query\":\"主旨或內文關鍵字\",\"days\":7,\"limit\":10}（都可省略，省略就列最新信件）；結果每封有 [uid N]，再用 read_email 讀全文。需要使用者先在設定填 Gmail 應用程式密碼，沒設定時工具會回步驟", parallelReadonly: true, planAllowed: true, actionLabel: "正在搜尋 Gmail…" },
  { name: "read_email", group: 1, owner: 'tools', promptLine: "- read_email：讀一封 Gmail 全文，參數 {\"uid\":12345}（uid 來自 search_email 結果）", parallelReadonly: true, planAllowed: true, actionLabel: "正在讀信…" },
  { name: "send_email", group: 1, owner: 'tools', promptLine: "- send_email：用使用者的 Gmail 直接寄出純文字信（寄出前自己確認收件人與內容無誤，寄出無法收回），參數 {\"to\":\"收件人信箱，多人逗號分隔\",\"subject\":\"主旨\",\"body\":\"內文\"}", planBlockedWrite: true, actionLabel: "正在寄信…" },
  { name: "create_goal", group: 1, owner: 'tools', promptLine: "- create_goal：建立使用者的長期目標（之後會出現在簡報與系統提示裡追蹤），參數 {\"title\":\"目標標題\",\"note\":\"可選起始進度\",\"next_step\":\"可選下一步\"}；同標題未完成目標已存在時不會重複建立，會回傳既有那筆，改用 update_goal 補進度。使用者說出長期想達成的事（學英文、存錢、做完某個專案…）就主動建", actionLabel: "正在建立目標…" },
  { name: "update_goal", group: 1, owner: 'tools', promptLine: "- update_goal：更新目標進度／狀態，參數 {\"id\":\"目標 id 或標題關鍵字\",\"note\":\"這次進度\",\"next_step\":\"下一步\",\"status\":\"active|paused|done\"}（都可省略，只帶要改的）；任務推進了使用者的目標就記一條 note，完成就標 done", actionLabel: "正在更新目標…" },
  { name: "list_goals", group: 1, owner: 'tools', promptLine: "- list_goals：列出使用者的長期目標（進行中／暫停／已完成、下一步、最近進度），參數 {\"status\":\"active|paused|done 可選\"}", parallelReadonly: true, planAllowed: true, actionLabel: "正在查看目標…" },
  { name: "ask_user", group: 1, owner: 'agent', promptLine: "- ask_user：把問題直接問使用者（會結束這一輪等回覆），參數 {\"question\":\"問題\"}", actionLabel: "正在整理要問你的問題…" },
  { name: "list_files", group: 2, owner: 'agent', promptLine: "- list_files：列出 repo 檔案，參數 {\"path\":\"資料夾前綴，可省略\"}", planAllowed: true, actionLabel: "正在查看專案檔案…" },
  { name: "read_file", group: 2, owner: 'agent', promptLine: "- read_file：讀一個檔案，參數 {\"path\":\"檔案路徑\"}", planAllowed: true, actionLabel: "正在讀取程式碼", actionLabelWithPath: true },
  { name: "search_code", group: 2, owner: 'agent', promptLine: "- search_code：全 repo 搜關鍵字（含暫存修改），參數 {\"query\":\"關鍵字\",\"path\":\"可選\"}", planAllowed: true, actionLabel: "正在搜尋程式碼…" },
  { name: "write_file", group: 2, owner: 'agent', promptLine: "- write_file：新增或整份覆蓋檔案，參數 {\"path\":\"檔案路徑\",\"content\":\"完整內容\"}（大檔先寫前半段，再用 append_file 追加）", planBlockedWrite: true, actionLabel: "正在修改程式碼", actionLabelWithPath: true },
  { name: "edit_file", group: 2, owner: 'agent', promptLine: "- edit_file：局部修改既有檔案（優先使用），參數 {\"path\":\"檔案路徑\",\"edits\":[{\"old_text\":\"原文（要唯一）\",\"new_text\":\"換成\",\"replace_all\":false}]}", planBlockedWrite: true, actionLabel: "正在修改程式碼", actionLabelWithPath: true },
  { name: "append_file", group: 2, owner: 'agent', promptLine: "- append_file：把內容接在檔案最後面（或用來分段寫大檔），參數 {\"path\":\"檔案路徑\",\"content\":\"要追加的內容\"}", planBlockedWrite: true, actionLabel: "正在修改程式碼", actionLabelWithPath: true },
  { name: "delete_file", group: 2, owner: 'agent', promptLine: "- delete_file：刪除檔案，參數 {\"path\":\"檔案路徑\"}", planBlockedWrite: true, actionLabel: "正在刪除檔案", actionLabelWithPath: true },
  { name: "self_check", group: 2, owner: 'agent', promptLine: "- self_check：改完檔案、commit 之前必做的自我檢查（沒做會被系統擋下 commit），參數 {\"items\":[{\"check\":\"檢查項目\",\"result\":\"結果\"}],\"requirements\":[{\"requirement\":\"使用者要的其中一項\",\"changes\":\"做了哪些修改\",\"verification\":\"怎麼確認的\",\"passed\":true}],\"notes\":\"發現與修正摘要\"}。至少要有一條 requirements 對照使用者需求（每一項都要 passed:true 才能 commit），items 確認：改到的檔案語法與括號完整、import 與用到的符號都有定義、被參照的 ID／字串存在、沒有截斷或「...」省略。", actionLabel: "正在做交付前自我檢查…" },
  { name: "commit", group: 2, owner: 'agent', promptLine: "- commit：把暫存的變更推上 GitHub（會觸發 Actions 編譯；commit 前一定要先呼叫 self_check），參數 {\"message\":\"中文 commit 訊息\"}", planBlockedWrite: true, actionLabel: "正在提交程式碼…" },
  { name: "check_run", group: 3, owner: 'agent', promptLine: "- check_run：看最新一次或指定某一次的編譯狀態、每個工作與步驟進度，參數 {\"run_id\":\"可選，不填看最新一次\",\"include_log\":false}", actionLabel: "正在查看 GitHub 編譯狀態…" },
  { name: "read_run_log", group: 3, owner: 'agent', promptLine: "- read_run_log：讀某次編譯某個工作的紀錄（失敗時挑失敗的工作、看錯誤原因），參數 {\"run_id\":\"可選\",\"job\":\"工作名稱關鍵字\",\"focus\":\"可選，只留含這個字的行\",\"max_chars\":6000}", actionLabel: "正在查看 GitHub 編譯狀態…" },
  { name: "list_artifacts", group: 3, owner: 'agent', promptLine: "- list_artifacts：列出某次編譯上傳的產物（畫面、日誌、報表），參數 {\"run_id\":\"可選\"}", actionLabel: "正在檢查編譯產物…" },
  { name: "view_artifact", group: 3, owner: 'agent', promptLine: "- view_artifact：下載並檢視產物內容，參數 {\"artifact_id\":\"或 artifact_name\":\"名稱關鍵字\",\"run_id\":\"可選\",\"path\":\"檔名關鍵字，可選\",\"max_images\":3}。圖片會變成 [產物 art_N]，再用 ask_model 帶 from_artifact 讓看圖模型分析；文字檔直接回內容", actionLabel: "正在檢查編譯產物…" },
  { name: "start_workflow", group: 3, owner: 'agent', promptLine: "- start_workflow：手動觸發 repo 裡一支 workflow（例如只跑診斷的 workflow），參數 {\"file\":\"檔名，例如 probe.yml\",\"branch\":\"可選\",\"inputs\":{}}；之後用 check_run、read_run_log、list_artifacts 查結果", actionLabel: "正在觸發 GitHub Actions…" },
  { name: "run_cloud_script", group: 3, owner: 'tools', promptLine: "- run_cloud_script：在 GitHub Actions 雲端跑一段腳本並等輸出回來（手機跑不了的 Python／Bash／Node 計算、抓資料、轉檔都用這個），參數 {\"language\":\"python|bash|node\",\"script\":\"完整腳本內容（上限 30KB）\",\"timeout_seconds\":300}。用使用者既有的 GitHub token 與設定好的 repo；第一次用需要使用者在 repo 貼一次 workflow，工具會回傳完整步驟，照著轉達給使用者。腳本裡不要放任何金鑰或 token", planBlockedWrite: true, actionLabel: "正在雲端跑腳本…" },
  { name: "capability_status", group: 4, owner: 'tools', promptLine: "- capability_status：列出目前有哪些模型與工具可用；model_status：列出地端模型下載狀態", parallelReadonly: true, planAllowed: true },
  { name: "model_status", group: 4, owner: 'tools', promptLine: "", parallelReadonly: true, planAllowed: true },
  { name: "model_memory", group: 4, owner: 'tools', promptLine: "- model_memory：查看或更新 AI 模型記憶（每顆雲端模型的特長、弱點、已知 token 上限與規定）。不帶參數或 {\"action\":\"list\"} 查看全部；記住一條規定 {\"key\":\"金鑰 label 或模型名稱\",\"action\":\"rule\",\"rule\":\"要記住的規定\"}；更新特性 {\"key\":\"...\",\"action\":\"update\",\"strengths\":[\"寫程式\"],\"weaknesses\":[\"長文\"],\"max_request_tokens\":8000,\"rules\":[\"規定一\"]}；移除規定 {\"key\":\"...\",\"action\":\"remove_rule\",\"rule\":\"...\"}；清除單一或全部記憶 {\"action\":\"reset\",\"key\":\"可選\"}。這份記憶會自動注入後續 CEO 系統提示，請在發現某個模型的實際限制、強項或使用者交代的規定時主動記下來" },
  { name: "ask_model", group: 4, owner: 'tools', promptLine: "- ask_model：請某一顆模型回答子問題或交叉檢查，參數 {\"model\":\"金鑰 label、模型名稱、local 或 auto\",\"prompt\":\"問題\",\"system\":\"可選系統提示\",\"from_artifact\":\"可選要讓它看的圖片產物\"}", parallelReadonly: true, planAllowed: true },
  { name: "local_chat", group: 4, owner: 'tools', promptLine: "- local_chat：用地端 Gemma 4 E2B 回答（離線），參數 {\"text\":\"問題\",\"from_artifact\":\"可選圖片\"}", heavyLocal: true, parallelReadonly: true, planAllowed: true },
  { name: "web_search", group: 4, owner: 'tools', promptLine: "- web_search：上網查資料，參數 {\"query\":\"關鍵字\"}", parallelReadonly: true, planAllowed: true },
  { name: "web_fetch", group: 4, owner: 'tools', promptLine: "- web_fetch：讀網頁正文，參數 {\"url\":\"網址\"}", parallelReadonly: true, planAllowed: true },
  { name: "browse_web", group: 4, owner: 'tools', promptLine: "- browse_web：操作 App 內建瀏覽器（背景 WebView，登入狀態會保留）：開網頁、讀內容、點按鈕、填表單、送出、捲動、截圖。需要登入、互動或填表時用這個；只是讀公開文章用 web_fetch 就好。參數 {\"action\":\"open|read|click|fill|submit|scroll|back|screenshot|wait|show|hide\",\"url\":\"open 時的網址（只允許 http/https）\",\"elementId\":\"read 結果裡的 [eN] 編號，click/fill/submit 用\",\"text\":\"或用元素文字找，例如「搜尋」\",\"value\":\"fill 要填入的文字\",\"direction\":\"scroll 用 down|up|top|bottom\",\"seconds\":\"wait 秒數\"}。open/read/click/submit/back/wait 會直接回傳頁面正文與可互動元素清單。範例：查訂單先 {\"action\":\"open\",\"url\":\"https://example.com/orders\"}，看到清單後 {\"action\":\"click\",\"text\":\"訂單詳情\"}，要搜尋就 {\"action\":\"fill\",\"elementId\":\"e3\",\"value\":\"關鍵字\"} 再 {\"action\":\"submit\",\"elementId\":\"e3\"}。安全規則：帳單/預付（billing/prepay）/付款方式按鈕絕不點擊，遇到付費/預付牆系統會停止並說明，不交給使用者處理；密碼與付款欄位 CEO 不能填、含密碼/付款的表單不能送出，遇到 captcha 或登入牆系統會把瀏覽器打開交給使用者處理並暫停任務，使用者回覆後先 read 確認狀態再繼續", actionLabel: "正在操作瀏覽器…" },
  { name: "screen_read", group: 4, owner: 'tools', promptLine: "- screen_read：讀手機目前畫面（其他 App 的文字與可點按鈕清單 [eN]，經無障礙服務；使用者要先在系統設定開啟「AI智能公司畫面理解」授權，沒開工具會回步驟），不用參數。使用者要你操作其他 App、看現在畫面有什麼時，先 screen_read 再決定", parallelReadonly: true, planAllowed: true, actionLabel: "正在讀目前畫面…" },
  { name: "screen_tap", group: 4, owner: 'tools', promptLine: "- screen_tap：代點目前畫面的一個元素，參數 {\"elementId\":\"screen_read 的 [eN]\"} 或 {\"text\":\"元素文字\"} 或 {\"x\":540,\"y\":1200}。一次只點一個，點完工具會回新畫面，看完再決定下一步，不要盲點一長串。密碼／付款／驗證碼相關元素系統寫死拒絕，遇到就停下來請使用者自己操作", planBlockedWrite: true, actionLabel: "正在代點畫面…" },
  { name: "image_search", group: 4, owner: 'tools', promptLine: "- image_search：上網找圖，參數 {\"query\":\"關鍵字\"}", parallelReadonly: true, planAllowed: true },
  { name: "generate_image", group: 4, owner: 'tools', promptLine: "- generate_image：生成圖片（有生圖金鑰走雲端，否則走地端 iris），參數 {\"prompt\":\"完整描述\"}；generate_image_local：強制地端生圖，同參數" },
  { name: "generate_image_local", group: 4, owner: 'tools', promptLine: "", heavyLocal: true },
  { name: "upscale_image", group: 4, owner: 'tools', promptLine: "- upscale_image：把圖片放大 4 倍，參數 {\"from_artifact\":\"可選，預設用使用者附的第一張圖\"}", heavyLocal: true },
  { name: "ocr_image", group: 4, owner: 'tools', promptLine: "- ocr_image：辨識圖片文字，參數 {\"from_artifact\":\"可選，預設第一張附圖\"}\"", heavyLocal: true },
  { name: "detect_objects", group: 4, owner: 'tools', promptLine: "- detect_objects：用地端 YOLO11n 辨識圖片裡的物件（80 類：人、車、貓狗、手機、椅子…，回數量、信心與位置），參數 {\"from_artifact\":\"可選，預設第一張附圖\",\"conf\":0.35}；即時相機辨識在「地端模型」頁的 YOLO11n 卡裡開。需要先下載 YOLO11n 模型（約 10 MB）", heavyLocal: true, actionLabel: "正在辨識物件…" },
  { name: "translate_text", group: 4, owner: 'tools', promptLine: "- translate_text：翻譯文字（離線），參數 {\"text\":\"文字（或 from_artifact）\",\"to\":\"zh-Hant|en|ja|...\"}", heavyLocal: true },
  { name: "text_to_speech", group: 4, owner: 'tools', promptLine: "- text_to_speech：把文字合成語音檔（存檔並可播放），參數 {\"text\":\"文字（或 from_artifact）\",\"lang\":\"zh-TW\"}", heavyLocal: true },
  { name: "speak_text", group: 4, owner: 'tools', promptLine: "- speak_text：直接用系統語音唸出來，參數 {\"text\":\"文字\",\"lang\":\"zh-TW\"}", heavyLocal: true },
  { name: "voice_clone", group: 4, owner: 'tools', promptLine: "- voice_clone：用使用者設定好的參考聲音念字，參數 {\"text\":\"文字\"}", heavyLocal: true },
  { name: "rag_search", group: 4, owner: 'tools', promptLine: "- rag_search：搜尋 App 內的紀錄，參數 {\"query\":\"關鍵字\"}；rag_add：把一段文字加進紀錄，參數 {\"text\":\"內容\"}", parallelReadonly: true, planAllowed: true },
  { name: "rag_add", group: 4, owner: 'tools', promptLine: "" },
  { name: "stock_data", group: 4, owner: 'tools', promptLine: "- stock_data：查台股數據卡（FinMind：股價/均線/法人/融資融券/月營收/EPS/估值/外資持股，程式計算附日期），參數 {\"symbol\":\"代號或名稱，例如 2330 或台積電\"}。使用者問任何台股個股問題，先呼叫這個拿數據再分析；數字只能引用卡上的，卡上沒有的不准編", parallelReadonly: true, planAllowed: true, actionLabel: "正在抓股票數據…" },
  { name: "spawn_parallel", group: 4, owner: 'tools', promptLine: "- spawn_parallel：真平行子代理——把任務拆成 2-3 個彼此獨立的子任務同時派給不同供應商的模型（或雲端腳本）平行跑，牆鐘約等於最慢的一個，結果標籤化回來給你綜合。參數 {\"subtasks\":[{\"label\":\"短標籤\",\"prompt\":\"自包含的子任務說明（子代理看不到你的對話，背景/資料/輸出格式全寫進去）\",\"model\":\"可選指定模型\"},{\"label\":\"算數據\",\"kind\":\"script\",\"language\":\"python\",\"script\":\"完整腳本\"}],\"timeout_seconds\":120}。只用在子任務互不依賴、能同時進行時；有先後依賴、只有一個任務、或任務很簡單就不要用。子代理沒有工具、不能再派子任務；一次最多 3 個，失敗的子任務會分開標示、不要當成已完成", planAllowed: true, actionLabel: "正在平行派工給子代理…" },
  { name: "ask_web_ai", group: 4, owner: 'tools', promptLine: "- ask_web_ai：問網頁版 ChatGPT/Gemini（使用者已登入的免費網頁版，品質常比免費 API 模型好，但慢，常見 30–120 秒）。參數 {\"site\":\"auto|chatgpt|gemini\",\"prompt\":\"自包含的問題（網頁版看不到你的對話，背景/資料/輸出格式全寫進去；絕不放金鑰/token/密碼）\",\"reason\":\"一句話為什麼值得等\",\"trigger\":\"explicit|api_down|second_opinion|quality\",\"difficulty\":\"simple|normal|hard\"}。調用前先評估速度 vs 品質：簡單/快速題不要問；難題、長推理、規劃第二意見、API 模型健康差或額度緊、使用者偏好品質時值得等；使用者明確要求、API 全掛必問。系統會再用實測延遲/成功率與使用者速度-品質偏好把關，不值得會退回並說明。每任務最多 2 次", planAllowed: true, actionLabel: "正在問網頁版 AI…" },
  { name: "roundtable", group: 4, owner: 'tools', promptLine: "- roundtable：開多 AI 圓桌討論，參數 {\"topic\":\"題目\",\"mode\":\"quick|full\",\"use_local\":false}" },
  { name: "generate_video", group: 4, owner: 'tools', promptLine: "- generate_video：用地端 Wan 模型生無聲短片，參數 {\"prompt\":\"畫面描述\"}", heavyLocal: true, videoOnly: true },
  { name: "image_to_video", group: 4, owner: 'tools', promptLine: "- image_to_video：把一張圖做成短片，參數 {\"from_artifact\":\"圖片產物\",\"prompt\":\"動態描述\",\"motion\":\"subtle|push|strong\",\"seconds\":4}", heavyLocal: true, videoOnly: true },
  { name: "live_translate", group: 4, owner: 'tools', promptLine: "- live_translate：開始／停止即時聽譯，參數 {\"action\":\"start|stop\",\"from\":\"auto\",\"to\":\"zh-Hant\"}" },
  { name: "meeting_summary", group: 4, owner: 'tools', promptLine: "- meeting_summary：選一個音檔轉文字並摘要（會跳系統選檔畫面），參數 {\"diarize\":true 分講者（預設開，需講者分離模型）,\"num_speakers\":0 自動判斷人數（知道幾個人就填）}", heavyLocal: true },
  { name: "speaker_voiceprint", group: 4, owner: 'tools', promptLine: "- speaker_voiceprint：管理已註冊聲紋（會議分講者時自動認人），參數 {\"action\":\"list|delete|rename|enroll\",\"id\":\"list 查到的 id\",\"name\":\"新名字\"}；enroll 不能代錄，會告訴使用者去哪裡錄", heavyLocal: true },
  { name: "download_model", group: 4, owner: 'tools', promptLine: "- download_model：下載缺少的地端模型（很花時間、檔案很大，計畫經核准才用），參數 {\"id\":\"模型代號，例如 gemma4e2b\"}" },
  { name: "scout_providers", group: 4, owner: 'tools', promptLine: "- scout_providers：搜尋新的免費 AI API 供應商並評估（免費額度、是否免綁卡、OpenAI 相容），結果列進設定頁候選清單等使用者決定；參數 {\"action\":\"run|list\"}，run 立即搜尋、list 只看目前候選。使用者問有沒有新的免費模型/供應商時用這個", actionLabel: "正在搜尋免費 API 供應商…" },
  { name: "register_provider", group: 4, owner: 'tools', promptLine: "- register_provider：幫使用者申請一家偵察員找到的免費 API 供應商（用使用者自己的信箱註冊、讀 Gmail 驗證信、建 API key 並自動填入設定、隔離試用），參數 {\"name\":\"供應商名稱或候選 id\"}。界線：每家只申請一個帳號、需要綁信用卡的不申請、captcha/簡訊驗證會交接使用者親自處理。使用者明確說要申請某家才呼叫，不要自己決定申請", planBlockedWrite: true, actionLabel: "正在申請免費 API 供應商…" },
  { name: "finish", group: 4, owner: 'agent', promptLine: "- finish：結束這一輪並把總結交給使用者，參數 {\"summary\":\"給使用者看的總結\"}", actionLabel: "正在整理結果…" },
];

const TOOL_PROMPT_HEADER = "你可以呼叫下列工具（在 <ceo> 動作區用 JSON 陣列，一個動作或多個動作都可以）。\n格式規定：一定要寫成 <ceo>[{\"tool\":\"工具名稱\",\"args\":{...}}]</ceo>，結尾一定要有 </ceo>；工具名稱要照下面清單原樣寫（含底線，例如 read_file、read_run_log、check_run，不能寫成 readfile 或 checkrun）。\n";
const TOOL_PROMPT_FOOTER = "\n【產物串接】工具產生的圖、音訊、影片、文字會標出「[產物 art_N …]」，下一個工具用 from_artifact:\"art_N\" 就能直接拿來用（例如 generate_image 完再 image_to_video、ocr_image 完再 translate_text 再 text_to_speech）。";

const TOOL_BY_NAME = new Map(TOOL_DEFS.map((d) => [d.name, d]));

export function getToolDef(name: string): ToolDef | undefined {
  return TOOL_BY_NAME.get(name);
}

/** 執行時 UI 動作標籤（標籤文字定義在各工具的 actionLabel，與舊手寫版逐字相同） */
export function toolActionLabel(name: string, args: Record<string, unknown>): string {
  const def = TOOL_BY_NAME.get(name);
  if (!def?.actionLabel) return '使用工具：' + name;
  if (!def.actionLabelWithPath) return def.actionLabel;
  const path = String(args.path ?? '').trim();
  return def.actionLabel + (path ? '：' + path : '');
}

/** owner='agent' 的工具名（ceoAgent handler map 必須涵蓋這一組） */
/** 全部正式工具名（提示清單順序） */
export const TOOL_NAMES: string[] = TOOL_DEFS.map((d) => d.name);

/** 產生 CEO 系統提示的工具清單（不帶 groups＝全部載入，與舊版逐字相同） */
export function buildToolPrompt(videoGenEnabled: boolean, groups?: readonly ToolIntentGroup[]): string {
  if (!groups) {
    const sections = TOOL_GROUP_HEADINGS.map((heading, gi) => {
      const lines = TOOL_DEFS.filter(
        (d) => d.group === gi && d.promptLine && (videoGenEnabled || !d.videoOnly),
      ).map((d) => d.promptLine);
      return heading + '\n' + lines.join('\n');
    });
    return TOOL_PROMPT_HEADER + '\n' + sections.join('\n\n') + '\n' + TOOL_PROMPT_FOOTER;
  }
  // v0.50.61 意圖分組載入：core 永遠在，其餘只載入相關組；
  // 未載入的工具只列名稱索引，模型照名稱呼叫時系統會載入該組並請它重試。
  const loaded = new Set<ToolIntentGroup>(['core', ...groups]);
  const shown = new Set<string>();
  const sections: string[] = [];
  for (const g of TOOL_INTENT_GROUPS) {
    if (!loaded.has(g)) continue;
    const lines: string[] = [];
    for (const d of TOOL_DEFS) {
      if (!d.promptLine || shown.has(d.name)) continue;
      if (d.videoOnly && !videoGenEnabled) continue;
      if (!toolIntentGroups(d.name).includes(g)) continue;
      shown.add(d.name);
      lines.push(d.promptLine);
    }
    if (lines.length) sections.push(TOOL_INTENT_HEADINGS[g] + '\n' + lines.join('\n'));
  }
  const unloaded: string[] = [];
  for (const g of TOOL_INTENT_GROUPS) {
    if (g === 'core' || loaded.has(g)) continue;
    const names = TOOL_DEFS.filter(
      (d) =>
        toolIntentGroups(d.name).includes(g) &&
        !isToolLoaded(d.name, Array.from(loaded)) &&
        (videoGenEnabled || !d.videoOnly),
    ).map((d) => d.name);
    if (names.length) unloaded.push(TOOL_INTENT_LABELS[g] + '：' + names.join('、'));
  }
  const index = unloaded.length
    ? '\n\n【尚未載入的工具組】下面只列名稱、沒有參數說明。需要用到時直接照名稱呼叫該工具，系統會把那一組的完整說明載入系統提示，並請你下一輪照正確格式重試，不要因為沒看到說明就說做不到：\n' +
      unloaded.join('\n')
    : '';
  return TOOL_PROMPT_HEADER + '\n' + sections.join('\n\n') + '\n' + TOOL_PROMPT_FOOTER + index;
}

// ---------------------------------------------------------------------------
// 意圖分組（v0.50.61）：把既有 group 0-4 的工具依用途映射到
// core（永遠載入）／code 寫程式／media 媒體／life 生活／research 研究／system 系統。
// 一個工具可屬多組（例如 image_search 媒體與研究都常用）；提示只顯示一次。
// 依任務意圖只載入相關組，省下每輪系統提示字數；模型呼叫未載入工具時
// 由 ceoAgent 把該組加入載入清單、重建系統提示並請模型重試（不硬失敗）。
// ---------------------------------------------------------------------------
export type ToolIntentGroup = 'core' | 'code' | 'media' | 'life' | 'research' | 'system';
export const TOOL_INTENT_GROUPS: ToolIntentGroup[] = ['core', 'code', 'media', 'life', 'research', 'system'];
export const TOOL_INTENT_LABELS: Record<ToolIntentGroup, string> = {
  core: '核心',
  code: '寫程式',
  media: '媒體',
  life: '生活',
  research: '研究',
  system: '系統',
};
export const TOOL_INTENT_HEADINGS: Record<ToolIntentGroup, string> = {
  core: '【核心工具】（任何模式都能用）',
  code: '【寫程式：GitHub repo、編譯與雲端腳本】',
  media: '【媒體：圖片、語音、影片、翻譯】',
  life: '【生活：提醒、行事曆、通知、信件、目標】',
  research: '【研究：上網、紀錄、問其他模型、圓桌】',
  system: '【系統：模型與技能狀態】',
};
const TOOL_INTENT_MAP: Record<string, ToolIntentGroup[]> = {
  // core：每個任務都可能用到，永遠載入
  propose_plan: ['core'],
  plan_step: ['core'],
  remember: ['core'],
  ask_user: ['core'],
  finish: ['core'],
  // code：原 group 0（GitHub 連線）、2（repo 程式碼）、3（編譯現場）
  github_status: ['code', 'system'],
  github_list_repos: ['code'],
  github_create_repo: ['code'],
  github_set_repo: ['code'],
  list_files: ['code'],
  read_file: ['code'],
  search_code: ['code'],
  write_file: ['code'],
  edit_file: ['code'],
  append_file: ['code'],
  delete_file: ['code'],
  self_check: ['code'],
  commit: ['code'],
  check_run: ['code'],
  read_run_log: ['code'],
  list_artifacts: ['code'],
  view_artifact: ['code'],
  start_workflow: ['code'],
  run_cloud_script: ['code', 'research'],
  // life：原 group 1 的排程／行事曆／通知／信件／目標
  schedule_reminder: ['life'],
  list_reminders: ['life'],
  cancel_reminder: ['life'],
  schedule_task: ['life'],
  list_events: ['life'],
  create_event: ['life'],
  read_notifications: ['life'],
  search_email: ['life', 'research'],
  read_email: ['life'],
  send_email: ['life'],
  create_goal: ['life'],
  update_goal: ['life'],
  list_goals: ['life'],
  // media
  image_search: ['media', 'research'],
  generate_image: ['media'],
  generate_image_local: ['media'],
  upscale_image: ['media'],
  ocr_image: ['media', 'research'],
  detect_objects: ['media', 'research'],
  screen_read: ['life', 'system'],
  screen_tap: ['life', 'system'],
  translate_text: ['media'],
  text_to_speech: ['media'],
  speak_text: ['media'],
  voice_clone: ['media'],
  generate_video: ['media'],
  image_to_video: ['media'],
  live_translate: ['media'],
  meeting_summary: ['media', 'research'],
  speaker_voiceprint: ['media', 'system'],
  // research
  ask_model: ['research', 'code'],
  local_chat: ['research'],
  web_search: ['research', 'code'],
  web_fetch: ['research', 'code'],
  browse_web: ['research', 'life'],
  rag_search: ['research'],
  rag_add: ['research'],
  roundtable: ['research'],
  ask_web_ai: ['research', 'code'],
  spawn_parallel: ['research', 'code'],
  stock_data: ['research', 'life'],
  // system：技能與模型狀態
  save_skill: ['system'],
  list_skills: ['system'],
  use_skill: ['system'],
  capability_status: ['system'],
  model_status: ['system'],
  model_memory: ['system'],
  download_model: ['system'],
  scout_providers: ['system', 'research'],
  register_provider: ['system'],
};
/** 某工具屬哪些意圖組（未登錄的新工具歸 system，確保至少一組載得到） */
export function toolIntentGroups(name: string): ToolIntentGroup[] {
  return TOOL_INTENT_MAP[name] || ['system'];
}
/** 工具在目前載入組裡嗎（core 永遠算載入） */
export function isToolLoaded(name: string, groups: readonly ToolIntentGroup[]): boolean {
  const own = toolIntentGroups(name);
  return own.includes('core') || own.some((g) => groups.includes(g));
}
const CODE_INTENT_RE = /(程式|寫碼|code|app|apk|github|repo|編譯|bug|修好|網站|遊戲|小工具|gradle|workflow|commit|push|腳本|script|python|javascript|kotlin)/i;
const MEDIA_INTENT_RE = /(圖|照片|圖片|畫|影片|視頻|語音|聲音|唸|念|翻譯|聽譯|錄音|會議|ocr|辨識文字|放大|海報|頭像|插圖|動畫|物件辨識|辨識物件|相機|鏡頭|看到什麼|有幾個人|幾隻)/i;
const LIFE_INTENT_RE = /(提醒|行事曆|日曆|排程|通知|信件|郵件|email|gmail|寄信|目標|待辦|鬧鐘|生日|會議邀請|約|行程|訂票|訂位|預約|購物|下單|訂單|螢幕|畫面理解|目前畫面|代點|幫我點|操作其他)/i;
const RESEARCH_INTENT_RE = /(查|搜尋|研究|報告|簡報|比較|新聞|資料|圓桌|討論|分析|摘要|整理|紀錄|知識|為什麼|怎麼|如何|是什麼|介紹|推薦|價格|天氣|網站|網頁|瀏覽器|登入|填表)/i;
const SYSTEM_INTENT_RE = /(模型|下載|技能|能力|金鑰|額度|設定|狀態|記憶)/i;
/**
 * 依任務種類與需求文字挑要載入的意圖組（core 不用列，永遠載入）。
 * 做 App：寫程式＋研究（查文件／問模型）＋系統（技能／模型狀態）。
 * 助理：關鍵字命中哪組載哪組；完全沒命中（純聊天）只載研究組備用，
 * 其餘靠未載入索引＋呼叫時自動載入。
 */
export function selectToolGroups(opts: {
  kind: 'app' | 'assistant';
  mode?: 'plan' | 'exec' | 'assistant';
  requirement: string;
}): ToolIntentGroup[] {
  if (opts.kind === 'app') return ['code', 'research', 'system'];
  const text = opts.requirement || '';
  const groups: ToolIntentGroup[] = [];
  if (CODE_INTENT_RE.test(text)) groups.push('code');
  if (MEDIA_INTENT_RE.test(text)) groups.push('media');
  if (LIFE_INTENT_RE.test(text)) groups.push('life');
  if (RESEARCH_INTENT_RE.test(text)) groups.push('research');
  if (SYSTEM_INTENT_RE.test(text)) groups.push('system');
  if (groups.length === 0) groups.push('research');
  // 助理任務也常要記技能／看目標以外的系統狀態時靠自動載入；但研究型任務
  // 幾乎都會用到技能清單對照，系統組很小，一併載入省一輪重試。
  if (!groups.includes('system') && groups.includes('research')) groups.push('system');
  return groups;
}

export const PARALLEL_READONLY_TOOL_NAMES: ReadonlySet<string> = new Set(
  TOOL_DEFS.filter((d) => d.parallelReadonly).map((d) => d.name),
);
export const PLAN_ALLOWED_TOOL_NAMES: ReadonlySet<string> = new Set(
  TOOL_DEFS.filter((d) => d.planAllowed).map((d) => d.name),
);
export const PLAN_BLOCKED_WRITE_TOOL_NAMES: ReadonlySet<string> = new Set(
  TOOL_DEFS.filter((d) => d.planBlockedWrite).map((d) => d.name),
);

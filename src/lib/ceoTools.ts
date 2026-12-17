// CEO 分頁的工具層：把 App 裡既有的能力（雲端／地端模型、生圖、搜尋、翻譯、語音、OCR、圓桌…）
// 包成 CEO 代理人可以呼叫的函式，並支援產物代號讓上一步的結果直接帶進下一步。

import { isNative, LocalModel } from './native';
import { chat } from './llm';
import { isCodingOnlyKey, keyImage, keyVision, loadFinmind, type AppSettings, type KeyEntry } from './store';
import { enrichHits, fetchPageText, generateImage, imageSearch, webSearch } from './web';
import { VIDEO_GEN_ENABLED } from './features';
import {
  addModelRule,
  findKeyForMemory,
  formatModelMemoryPrompt,
  formatOneModelMemory,
  listModelMemories,
  modelMemoryKey,
  removeModelRule,
  resetModelMemories,
  updateModelMemoryTraits,
} from './modelMemory';

export interface CeoArtifact {
  id: string;
  kind: 'image' | 'audio' | 'video' | 'text';
  value: string;
  label: string;
}

export interface CeoToolCtx {
  settings: AppSettings;
  keys: KeyEntry[];
  /** 使用者附上的圖片（dataURL） */
  images: string[];
  /** 使用者附的文字檔內容（合併後的字串） */
  docsText?: string;
  online: boolean;
  signal?: AbortSignal;
  stage: (text: string) => void;
  /** 目前任務的產物清单（同一任務內跨回合累積） */
  artifacts: CeoArtifact[];
  /** 把重要筆記寫進專案記憶（由 ceoAgent 提供） */
  remember?: (note: string, kind: 'note' | 'convention') => Promise<void>;
  /** 即時聽譯逐句結果回流（由 ceoAgent 提供） */
  onLiveLine?: (text: string) => void;
}

export interface CeoToolResult {
  text: string;
  images?: string[];
  audios?: string[];
  videos?: string[];
}

function stripDataUrl(s: string): string {
  const i = s.indexOf(',');
  return i >= 0 ? s.slice(i + 1) : s;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('__CEO_ABORT__'));
      return;
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('__CEO_ABORT__'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function onLine(): boolean {
  return typeof navigator === 'undefined' || navigator.onLine !== false;
}

function addArtifact(ctx: CeoToolCtx, kind: CeoArtifact['kind'], value: string, label: string): CeoArtifact {
  const id = 'art_' + (ctx.artifacts.length + 1);
  const a: CeoArtifact = { id, kind, value, label: label.slice(0, 80) };
  ctx.artifacts.push(a);
  return a;
}

function kindName(kind: CeoArtifact['kind']): string {
  if (kind === 'image') return '圖片';
  if (kind === 'audio') return '音訊';
  if (kind === 'video') return '影片';
  return '文字';
}

function artNote(a: CeoArtifact): string {
  return `\n[產物 ${a.id} · ${kindName(a.kind)}：${a.label}｜下一個工具可用 from_artifact:"${a.id}" 帶進這個${kindName(a.kind)}]`;
}

function findArtifact(ctx: CeoToolCtx, id: string): CeoArtifact | null {
  const key = String(id || '').trim();
  if (!key) return null;
  return ctx.artifacts.find((a) => a.id === key) || ctx.artifacts.find((a) => a.id.endsWith(key)) || null;
}

function resolveImage(args: Record<string, unknown>, ctx: CeoToolCtx): string {
  const from = args.from_artifact ?? args.artifact ?? args.image_artifact ?? '';
  if (from) {
    const a = findArtifact(ctx, String(from));
    if (a && a.kind === 'image') return a.value;
  }
  const idx = Number(args.image_index);
  if (Number.isFinite(idx) && ctx.images[Math.trunc(idx)]) return ctx.images[Math.trunc(idx)];
  return ctx.images[0] || '';
}

function resolveText(args: Record<string, unknown>, ctx: CeoToolCtx, field = 'text'): string {
  const direct = typeof args[field] === 'string' ? (args[field] as string) : '';
  if (direct.trim()) return direct;
  const from = args.from_artifact ?? args.artifact ?? '';
  if (from) {
    const a = findArtifact(ctx, String(from));
    if (a && a.kind === 'text') return a.value;
    if (a) return a.value;
  }
  return '';
}

async function toBase64Image(value: string, ctx: CeoToolCtx): Promise<string> {
  if (!value) throw new Error('沒有可用的圖片');
  if (value.startsWith('data:')) return stripDataUrl(value);
  if (/^https?:\/\//i.test(value)) {
    ctx.stage('讀取圖片中…');
    const res = await fetch(value, { signal: ctx.signal });
    if (!res.ok) throw new Error('圖片下載失敗（HTTP ' + res.status + '）');
    const blob = await res.blob();
    const dataUrl: string = await new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(String(fr.result || ''));
      fr.onerror = () => reject(new Error('圖片讀取失敗'));
      fr.readAsDataURL(blob);
    });
    return stripDataUrl(dataUrl);
  }
  throw new Error('這個產物不是可直接處理的圖片格式');
}

function modelById(list: Array<{ id: string; name: string; downloaded: boolean }>, id: string): { id: string; name: string; downloaded: boolean } | null {
  return list.find((m) => m.id === id) || null;
}

async function localModels(): Promise<Array<{ id: string; name: string; downloaded: boolean }>> {
  if (!isNative()) return [];
  try {
    const r = await LocalModel.listModels();
    return (r.models || []).map((m) => ({ id: m.id, name: m.name, downloaded: !!m.downloaded }));
  } catch {
    return [];
  }
}

async function requireLocalModel(id: string, label: string): Promise<void> {
  const list = await localModels();
  const m = modelById(list, id);
  if (!m || !m.downloaded) {
    throw new Error(`${label} 模型還沒下載，請到「地端模型」頁下載（或用 capability_status 看狀態）。`);
  }
}

function pickCloudKey(keys: KeyEntry[], modelHint: string): KeyEntry | null {
  const usable = keys.filter((k) => k.apiKey && k.baseUrl && k.model && !isCodingOnlyKey(k));
  if (!usable.length) return null;
  const hint = modelHint.trim().toLowerCase();
  if (hint && hint !== 'auto') {
    const exact = usable.find(
      (k) =>
        k.id.toLowerCase() === hint ||
        k.label.toLowerCase() === hint ||
        k.model.toLowerCase() === hint,
    );
    if (exact) return exact;
    const contains = usable.find(
      (k) =>
        k.label.toLowerCase().includes(hint) ||
        k.model.toLowerCase().includes(hint) ||
        hint.includes(k.label.toLowerCase()) ||
        hint.includes(k.model.toLowerCase()),
    );
    if (contains) return contains;
  }
  const order = usable.slice().sort((a, b) => a.createdAt - b.createdAt);
  return order[0] || null;
}

/** 給 CEO 系統提示看的工具清單 */
export const CEO_TOOL_PROMPT = `你可以呼叫下列工具（在 <ceo> 動作區用 JSON 陣列，一個動作或多個動作都可以）。
格式規定：一定要寫成 <ceo>[{"tool":"工具名稱","args":{...}}]</ceo>，結尾一定要有 </ceo>；工具名稱要照下面清單原樣寫（含底線，例如 read_file、read_run_log、check_run，不能寫成 readfile 或 checkrun）。

【GitHub 連線與 repo 設定】（任何模式都能用）
- github_status：查看 GitHub token 是否已設定、登入帳號與目前預設修改的 repo，不用參數
- github_list_repos：列出你 GitHub 帳號看得到的 repo（名稱、公開或私有、更新時間），參數 {"limit":30}
- github_create_repo：在你的 GitHub 帳號建立新的 repo 並設為目前要改的 repo，參數 {"name":"小寫英文名稱，例如 ledger-app","private":true,"description":"可選說明"}；名稱重複時會回報已存在，不要硬改既有 repo
- github_set_repo：把既有的 repo 設為目前要改的 repo，參數 {"repo":"owner/repo"}

【規劃與記憶】
- propose_plan：提出完整計畫等使用者按「開始做」（規劃階段最後一定要呼叫），參數 {"goal":"目標","summary":"做法摘要","assumptions":["假設"],"options":[{"name":"方案名稱","summary":"怎麼做","pros":"優點","cons":"缺點","recommended":true}],"recommendation":"推薦哪個與原因","steps":["步驟一","步驟二"],"files":["預計改的檔案"],"openQuestions":["還想問使用者的問題"],"verification":"怎麼確認做好"}（steps 也可以寫 {"title":"...","detail":"..."}；做全新的 App 時一定要多帶 "newRepo":"新 repo 的英文小寫名稱（只用小寫英文字母、數字與連字號，例如 ledger-app）"）
- plan_step：更新計畫步驟狀態，參數 {"id":"步驟編號或名稱","status":"pending|doing|done","note":"選填說明"}
- remember：記下這個專案的慣例或決定，參數 {"note":"要記住的事","kind":"note|convention"}
- ask_user：把問題直接問使用者（會結束這一輪等回覆），參數 {"question":"問題"}

【GitHub repo 程式碼】（做 App 時）
- list_files：列出 repo 檔案，參數 {"path":"資料夾前綴，可省略"}
- read_file：讀一個檔案，參數 {"path":"檔案路徑"}
- search_code：全 repo 搜關鍵字（含暫存修改），參數 {"query":"關鍵字","path":"可選"}
- write_file：新增或整份覆蓋檔案，參數 {"path":"檔案路徑","content":"完整內容"}（大檔先寫前半段，再用 append_file 追加）
- edit_file：局部修改既有檔案（優先使用），參數 {"path":"檔案路徑","edits":[{"old_text":"原文（要唯一）","new_text":"換成","replace_all":false}]}
- append_file：把內容接在檔案最後面（或用來分段寫大檔），參數 {"path":"檔案路徑","content":"要追加的內容"}
- delete_file：刪除檔案，參數 {"path":"檔案路徑"}
- self_check：改完檔案、commit 之前必做的自我檢查（沒做會被系統擋下 commit），參數 {"items":[{"check":"檢查項目","result":"結果"}],"requirements":[{"requirement":"使用者要的其中一項","changes":"做了哪些修改","verification":"怎麼確認的","passed":true}],"notes":"發現與修正摘要"}。至少要有一條 requirements 對照使用者需求（每一項都要 passed:true 才能 commit），items 確認：改到的檔案語法與括號完整、import 與用到的符號都有定義、被參照的 ID／字串存在、沒有截斷或「...」省略。
- commit：把暫存的變更推上 GitHub（會觸發 Actions 編譯；commit 前一定要先呼叫 self_check），參數 {"message":"中文 commit 訊息"}

【GitHub 編譯現場】（做 App 時）
- check_run：看最新一次或指定某一次的編譯狀態、每個工作與步驟進度，參數 {"run_id":"可選，不填看最新一次","include_log":false}
- read_run_log：讀某次編譯某個工作的紀錄（失敗時挑失敗的工作、看錯誤原因），參數 {"run_id":"可選","job":"工作名稱關鍵字","focus":"可選，只留含這個字的行","max_chars":6000}
- list_artifacts：列出某次編譯上傳的產物（畫面、日誌、報表），參數 {"run_id":"可選"}
- view_artifact：下載並檢視產物內容，參數 {"artifact_id":"或 artifact_name":"名稱關鍵字","run_id":"可選","path":"檔名關鍵字，可選","max_images":3}。圖片會變成 [產物 art_N]，再用 ask_model 帶 from_artifact 讓看圖模型分析；文字檔直接回內容
- start_workflow：手動觸發 repo 裡一支 workflow（例如只跑診斷的 workflow），參數 {"file":"檔名，例如 probe.yml","branch":"可選","inputs":{}}；之後用 check_run、read_run_log、list_artifacts 查結果

【App 內建能力（雲端與地端）】
- capability_status：列出目前有哪些模型與工具可用；model_status：列出地端模型下載狀態
- model_memory：查看或更新 AI 模型記憶（每顆雲端模型的特長、弱點、已知 token 上限與規定）。不帶參數或 {"action":"list"} 查看全部；記住一條規定 {"key":"金鑰 label 或模型名稱","action":"rule","rule":"要記住的規定"}；更新特性 {"key":"...","action":"update","strengths":["寫程式"],"weaknesses":["長文"],"max_request_tokens":8000,"rules":["規定一"]}；移除規定 {"key":"...","action":"remove_rule","rule":"..."}；清除單一或全部記憶 {"action":"reset","key":"可選"}。這份記憶會自動注入後續 CEO 系統提示，請在發現某個模型的實際限制、強項或使用者交代的規定時主動記下來
- ask_model：請某一顆模型回答子問題或交叉檢查，參數 {"model":"金鑰 label、模型名稱、local 或 auto","prompt":"問題","system":"可選系統提示","from_artifact":"可選要讓它看的圖片產物"}
- local_chat：用地端 Gemma 4 E2B 回答（離線），參數 {"text":"問題","from_artifact":"可選圖片"}
- web_search：上網查資料，參數 {"query":"關鍵字"}
- web_fetch：讀網頁正文，參數 {"url":"網址"}
- image_search：上網找圖，參數 {"query":"關鍵字"}
- generate_image：生成圖片（有生圖金鑰走雲端，否則走地端 iris），參數 {"prompt":"完整描述"}；generate_image_local：強制地端生圖，同參數
- upscale_image：把圖片放大 4 倍，參數 {"from_artifact":"可選，預設用使用者附的第一張圖"}
- ocr_image：辨識圖片文字，參數 {"from_artifact":"可選，預設第一張附圖"}"
- translate_text：翻譯文字（離線），參數 {"text":"文字（或 from_artifact）","to":"zh-Hant|en|ja|..."}
- text_to_speech：把文字合成語音檔（存檔並可播放），參數 {"text":"文字（或 from_artifact）","lang":"zh-TW"}
- speak_text：直接用系統語音唸出來，參數 {"text":"文字","lang":"zh-TW"}
- voice_clone：用使用者設定好的參考聲音念字，參數 {"text":"文字"}
- rag_search：搜尋 App 內的紀錄，參數 {"query":"關鍵字"}；rag_add：把一段文字加進紀錄，參數 {"text":"內容"}
- roundtable：開多 AI 圓桌討論，參數 {"topic":"題目","mode":"quick|full","use_local":false}
${VIDEO_GEN_ENABLED ? `- generate_video：用地端 Wan 模型生無聲短片，參數 {"prompt":"畫面描述"}
- image_to_video：把一張圖做成短片，參數 {"from_artifact":"圖片產物","prompt":"動態描述","motion":"subtle|push|strong","seconds":4}
` : ''}- live_translate：開始／停止即時聽譯，參數 {"action":"start|stop","from":"auto","to":"zh-Hant"}
- meeting_summary：選一個音檔轉文字並摘要（會跳系統選檔畫面），不用參數
- download_model：下載缺少的地端模型（很花時間、檔案很大，計畫經核准才用），參數 {"id":"模型代號，例如 gemma4e2b"}
- finish：結束這一輪並把總結交給使用者，參數 {"summary":"給使用者看的總結"}

【產物串接】工具產生的圖、音訊、影片、文字會標出「[產物 art_N …]」，下一個工具用 from_artifact:"art_N" 就能直接拿來用（例如 generate_image 完再 image_to_video、ocr_image 完再 translate_text 再 text_to_speech）。`;

export const CEO_ACTION_PROTOCOL = `要動手時，整則回覆只輸出一個 <ceo>…</ceo> 區塊，裡面是 JSON 陣列（一次可以排多個動作，照順序執行；不需要動作就跟一般聊天一樣直接回文字，不要加 <ceo>）：
<ceo>[{"tool":"工具名稱","args":{...}}]</ceo>
也可以只放一個物件：<ceo>{"tool":"...","args":{...}}</ceo>。
不要用 markdown code fence 包 <ceo>；JSON 字串裡的換行要寫成 \\n 跳脫，不要放沒跳脫的實際換行。
寫檔案請寫完整檔案或明確的局部修改（edit_file），不要只寫片段或 diff。
檔案路徑一律用 repo 根目錄的相對路徑（例如 app/src/main/java/... 或 src/...）。`;

export const CEO_SYSTEM_RULES = `你是「AI智能公司」App 裡的 CEO 代理人。你可以操作 App 裡所有的雲端模型、地端模型與工具，也能替使用者在指定的 GitHub repo 寫程式、推上去讓 GitHub Actions 編譯成 APK，編譯失敗自己看 log 修錯（系統最多自動修錯 10 次，同一個錯重複出現要換修法或換模型；真的修不好會停下來回報）。
重要規則：
1. 做 App 的任務一定要先規劃並用 propose_plan 提出計畫，等使用者按「開始做」才能寫檔、刪檔或 commit；規劃前先看 repo（list_files、read_file、search_code）。使用者說要做「全新的 App／新的 App／不要改原本的 App」時就是做新 App：propose_plan 要帶 newRepo 新名稱，不要沿用任何既有 App 的程式或慣例。App 沒有「模式切換」或「App 開發模式」這種設定，禁止叫使用者自己去切換模式、到設定分頁選 repo 或手動建立 repo；有 GitHub token 時就用 github_status／github_list_repos／github_create_repo／github_set_repo 自己處理，只有完全沒有 token 時才請使用者在設定分頁貼一次 token。
2. 需求不是做 App（例如畫圖、翻譯、查資料、語音、摘要、圓桌）時直接使用對應工具完成；需要組合工具就排出先後順序，上一步的產物用 from_artifact 帶進下一步。使用者如果要「做／建立一個 App（不論有沒有說全新）」，一律走 App 規劃流程並帶 newRepo（新 App）或指定既有 repo，不要當成一般聊天回答。
3. 效能與成本：簡單事用快而便宜的方式；看圖優先有視覺的模型；寫程式選適合程式碼的雲端模型；需要離線或隱私時才用 local_chat。大型地端模型一次只跑一個，慢的（${VIDEO_GEN_ENABLED ? '影片、' : ''}圓桌、會議摘要、模型下載）要提醒使用者需要時間。
4. 工具不能用的時候（模型沒下載、沒有金鑰、不在手機裡、離線），照實說原因與解法，不要假裝成功。
5. 寫完檔案後先用 self_check 逐項自我檢查（items 加上 requirements 逐條對照使用者的需求，每項都要 passed:true），再用 commit 推上 GitHub（沒 self_check 或需求對照未全過會被擋）；還有改過沒 commit 的檔案時不能 finish。編譯失敗時系統會把 Actions log 拿回來給你修，要看真正的錯誤原因再修正。編譯成功後若這次有產物（畫面、日誌、報表），系統會要你先檢查：用 view_artifact 打開、圖片用 ask_model 帶 from_artifact 看，確認結果正常或發現問題就直接修正；原因不清楚時，可以先寫一支宣告 workflow_dispatch 的診斷用 workflow（只跑小實驗、上傳結果），用 start_workflow 觸發、check_run／read_run_log／list_artifacts／view_artifact 看結果，再改主程式。
6. 回覆使用者一律用繁體中文（台灣用語），簡潔、直接、不誇大。
7. 一次回覆的輸出長度有限：大檔案要分段（write_file 寫前半段、append_file 追加）；一次不要塞太多內容。
8. 最後用 finish 或直接回文字總結（二選一，不要重複）。`;

function toolCtxStage(ctx: CeoToolCtx) {
  return ctx;
}

let liveListener: { remove: () => void } | null = null;
/** 即時聽譯麥克風正在聽（任務結束不會自動拔，等 live_translate stop 或使用者按停止） */
let liveActive = false;

export async function runCeoTool(
  name: string,
  args: Record<string, unknown>,
  ctx: CeoToolCtx,
): Promise<CeoToolResult> {
  const a = args || {};
  const tctx = toolCtxStage(ctx);

  // ---- 記憶 ----
  if (name === 'remember') {
    const note = String(a.note ?? a.text ?? '').trim();
    if (!note) return { text: '缺少 note。' };
    if (!ctx.remember) return { text: '這個環境沒有記憶功能。' };
    const kind = a.kind === 'convention' ? 'convention' : 'note';
    await ctx.remember(note, kind);
    return { text: '已記進專案記憶：' + note.slice(0, 120) };
  }

  // ---- 查詢能力與模型 ----
  if (name === 'capability_status') {
    const list = await localModels();
    const lines: string[] = [];
    lines.push('手機環境：' + (isNative() ? '是' : '否（網頁）') + '，連網：' + (onLine() ? '是' : '否'));
    const usable = ctx.keys.filter((k) => k.apiKey && k.baseUrl && k.model);
    lines.push('雲端金鑰（' + usable.length + '）：' + (usable.map((k) => k.label + '（' + k.model + (keyVision(k) ? '·看圖' : '') + (keyImage(k) ? '·生圖' : '') + '）').join('、') || '沒有'));
    if (isNative()) {
      lines.push('地端模型：' + (list.map((m) => m.name + (m.downloaded ? '（已下載）' : '（未下載）')).join('、') || '查不到'));
    } else {
      lines.push('地端模型：只有手機 App 裡能用');
    }
    return { text: lines.join('\n') };
  }
  if (name === 'model_status') {
    if (!isNative()) return { text: '地端模型只有手機 App 裡能用。' };
    const list = await localModels();
    if (!list.length) return { text: '查不到地端模型清單。' };
    return {
      text:
        list
          .map((m) => (m.downloaded ? '✅ ' : '⬜ ') + m.id + ' · ' + m.name)
          .join('\n') +
        '\n（缺少的模型可用 download_model 下載，但很花時間與儲存空間，請先跟使用者確認。）',
    };
  }
  if (name === 'model_memory') {
    const action = String(a.action || (a.rule ? 'rule' : 'list')).trim().toLowerCase();
    const usable = ctx.keys.filter((k) => k.apiKey && k.baseUrl && k.model);
    if (action === 'list' || action === 'show') {
      const memories = await listModelMemories();
      return { text: formatModelMemoryPrompt(usable, memories) };
    }
    if (action === 'reset' || action === 'clear') {
      const q = String(a.key ?? '').trim();
      if (!q) {
        await resetModelMemories();
        return { text: '已清除全部 AI 模型記憶。' };
      }
      const key = findKeyForMemory(usable, q);
      if (!key) return { text: '找不到符合的模型金鑰：' + q + '。可用：' + usable.map((k) => k.label || k.model).join('、') };
      await resetModelMemories(modelMemoryKey(key));
      return { text: '已清除「' + (key.label || key.model) + '」的模型記憶。' };
    }
    const q = String(a.key ?? a.model ?? a.label ?? '').trim();
    if (!q) return { text: '缺少 key（金鑰 label 或模型名稱）。可用：' + usable.map((k) => k.label || k.model).join('、') };
    const key = findKeyForMemory(usable, q);
    if (!key) return { text: '找不到符合的模型金鑰：' + q + '。可用：' + usable.map((k) => k.label || k.model).join('、') };
    const label = key.label || key.model || key.provider;
    if (action === 'rule' || action === 'remember' || action === 'add_rule') {
      const rule = String(a.rule ?? a.note ?? a.text ?? '').trim();
      if (!rule) return { text: '缺少 rule。' };
      const mem = await addModelRule(key, rule);
      return { text: `已記進「${label}」的模型記憶規定：${rule}` + (mem ? `\n目前規定：${mem.rules.join('；')}` : '') };
    }
    if (action === 'remove_rule' || action === 'delete_rule') {
      const rule = String(a.rule ?? a.note ?? a.text ?? '').trim();
      if (!rule) return { text: '缺少要移除的 rule。' };
      const mem = await removeModelRule(key, rule);
      return { text: `已移除「${label}」的模型規定。` + (mem.rules.length ? `\n目前規定：${mem.rules.join('；')}` : '') };
    }
    if (action === 'update' || action === 'set') {
      const patch: {
        strengths?: string[];
        weaknesses?: string[];
        rules?: string[];
        maxRequestTokens?: number | null;
      } = {};
      if (Array.isArray(a.strengths)) patch.strengths = a.strengths.map((x) => String(x));
      if (Array.isArray(a.weaknesses)) patch.weaknesses = a.weaknesses.map((x) => String(x));
      if (Array.isArray(a.rules)) patch.rules = a.rules.map((x) => String(x));
      if (a.max_request_tokens !== undefined) {
        const n = Number(a.max_request_tokens);
        patch.maxRequestTokens = Number.isFinite(n) && n > 0 ? Math.round(n) : null;
      }
      const mem = await updateModelMemoryTraits(key, patch);
      return { text: `已更新「${label}」的模型記憶：\n` + formatOneModelMemory(key, mem) };
    }
    return { text: '不認得的 model_memory action：' + action + '（可用 list、rule、remove_rule、update、reset）' };
  }
  if (name === 'download_model') {
    if (!isNative()) return { text: '下載地端模型只有手機 App 裡能用。' };
    const id = String(a.id ?? '').trim();
    if (!id) return { text: '缺少模型代號 id。' };
    const before = await localModels();
    const info = modelById(before, id);
    if (!info) return { text: '不認得的模型代號：' + id + '（可用：' + before.map((m) => m.id).join('、') + '）' };
    if (info.downloaded) return { text: info.name + ' 已經下載好了。' };
    let handle: { remove: () => void } | null = null;
    try {
      handle = await LocalModel.addListener('modelProgress', (d) => {
        ctx.stage('下載 ' + info.name + '：' + Math.round(d.percent || 0) + '%');
      });
    } catch {
      handle = null;
    }
    const onAbort = () => {
      void LocalModel.cancelDownload().catch(() => undefined);
    };
    if (ctx.signal?.aborted) onAbort();
    ctx.signal?.addEventListener('abort', onAbort, { once: true });
    try {
      ctx.stage('開始下載 ' + info.name + '…');
      const r = await LocalModel.downloadModel({ id });
      if (ctx.signal?.aborted || r.cancelled) return { text: '已取消下載 ' + info.name + '，已下載的部分不會留著。' };
      return { text: info.name + ' 下載完成（' + Math.round((r.bytes || 0) / 1048576) + ' MB）。' };
    } catch (e) {
      if (ctx.signal?.aborted) return { text: '已取消下載 ' + info.name + '。' };
      return { text: '下載失敗：' + (e instanceof Error ? e.message : String(e)) };
    } finally {
      ctx.signal?.removeEventListener('abort', onAbort);
      handle?.remove();
    }
  }

  // ---- 網路工具 ----
  if (name === 'web_search') {
    if (!onLine()) return { text: '目前沒有連網。' };
    const q = String(a.query ?? '').trim();
    if (!q) return { text: '缺少 query。' };
    ctx.stage('上網查資料…');
    const hits = await webSearch(q, ctx.settings, 5, ctx.signal);
    if (ctx.signal?.aborted) throw new Error('__CEO_ABORT__');
    const rich = await enrichHits(hits, 900, 2, ctx.signal);
    if (ctx.signal?.aborted) throw new Error('__CEO_ABORT__');
    if (!rich.length) return { text: '查不到「' + q + '」的結果。' };
    const digest = rich.map((s, i) => '[' + (i + 1) + '] ' + s.title + '：' + (s.snippet || '').slice(0, 500) + '\n' + s.url).join('\n');
    return { text: '搜尋結果：\n' + digest };
  }
  if (name === 'web_fetch') {
    if (!onLine()) return { text: '目前沒有連網。' };
    const url = String(a.url ?? '').trim();
    if (!/^https?:\/\//i.test(url)) return { text: '網址要 http 或 https 開頭。' };
    ctx.stage('讀取網頁…');
    const text = await fetchPageText(url, Number(a.max_chars) || 4000, ctx.signal);
    if (ctx.signal?.aborted) throw new Error('__CEO_ABORT__');
    if (!text.trim()) return { text: '讀不到這頁的正文。' };
    const art = addArtifact(ctx, 'text', text, '網頁內容：' + url.slice(0, 60));
    return { text: '網頁正文（' + url + '）：\n' + text + artNote(art) };
  }
  if (name === 'image_search') {
    if (!onLine()) return { text: '目前沒有連網。' };
    const q = String(a.query ?? '').trim();
    if (!q) return { text: '缺少 query。' };
    ctx.stage('找圖片…');
    const hits = await imageSearch(q, ctx.settings, ctx.signal);
    if (ctx.signal?.aborted) throw new Error('__CEO_ABORT__');
    if (!hits.length) return { text: '找不到「' + q + '」的圖片。' };
    const lines: string[] = [];
    const images: string[] = [];
    for (const h of hits.slice(0, 5)) {
      const art = addArtifact(ctx, 'image', h.full, '搜到的圖：' + (h.title || q));
      lines.push('- ' + (h.title || '圖片') + '（' + (h.source || '') + '）：' + h.full + ' ' + artNote(art).trim());
      images.push(h.thumb || h.full);
    }
    return { text: '找到的圖片：\n' + lines.join('\n'), images };
  }

  // ---- 生圖 ----
  if (name === 'generate_image' || name === 'generate_image_local') {
    const prompt = String(a.prompt ?? '').trim();
    if (!prompt) return { text: '缺少 prompt。' };
    const forceLocal = name === 'generate_image_local' || a.local === true;
    const imageKey =
      ctx.keys.find((k) => k.id === ctx.settings.imageKeyId && k.apiKey && keyImage(k) && !isCodingOnlyKey(k)) ||
      ctx.keys.find((k) => k.apiKey && keyImage(k) && !isCodingOnlyKey(k)) ||
      null;
    const tryLocal = async (): Promise<CeoToolResult | null> => {
      if (!isNative()) return null;
      try {
        const st = await LocalModel.irisStatus();
        if (!st.ready) return null;
      } catch {
        return null;
      }
      ctx.stage('地端 iris 生圖中（可能要 1～2 分鐘）…');
      let handle: { remove: () => void } | null = null;
      try {
        handle = await LocalModel.addListener('imageProgress', (d) => {
          if (d?.message) ctx.stage('地端生圖：' + d.message);
        });
      } catch {
        handle = null;
      }
      try {
        try {
          await LocalModel.freeOtherModels({ keep: 'iris' });
        } catch {
          /* 釋放失敗照樣試 */
        }
        const r = await LocalModel.irisGenerate({ prompt });
        const dataUrl = 'data:image/png;base64,' + r.imageBase64;
        const art = addArtifact(ctx, 'image', dataUrl, prompt);
        return {
          text: `已用地端 iris-3b 生成圖片（${Math.round(r.ms / 1000)} 秒，seed ${r.seed}）。` + artNote(art),
          images: [dataUrl],
        };
      } catch (e) {
        return { text: '地端生圖失敗：' + (e instanceof Error ? e.message : String(e)) };
      } finally {
        handle?.remove();
      }
    };
    if (forceLocal) {
      const r = await tryLocal();
      return r || { text: '地端 iris-3b 模型還沒下載或不在手機環境，請到「地端模型」頁下載，或改用 generate_image 走雲端生圖。' };
    }
    if (imageKey && imageKey.apiKey) {
      ctx.stage('雲端生圖中…');
      try {
        const r = await generateImage(prompt, {
          provider: imageKey.provider === 'agnes' ? 'agnes' : imageKey.provider === 'gemini' ? 'gemini' : 'other',
          key: imageKey.apiKey,
          ratio: ctx.settings.imageRatio || '1:1',
          entry: imageKey,
        });
        const art = addArtifact(ctx, 'image', r.url, prompt);
        return { text: `已用雲端（${r.via}）生成圖片。` + artNote(art), images: [r.url] };
      } catch (e) {
        const local = await tryLocal();
        if (local && !local.text.startsWith('地端生圖失敗')) return local;
        return { text: '雲端生圖失敗：' + (e instanceof Error ? e.message : String(e)) + '；地端也無法接手。' };
      }
    }
    const local = await tryLocal();
    if (local) return local;
    return { text: '沒有可生圖的雲端金鑰，地端 iris-3b 也不能用。請到「設定」加一組有生圖能力的金鑰，或到「地端模型」下載 iris。' };
  }

  // ---- 圖片處理 ----
  if (name === 'upscale_image') {
    if (!isNative()) return { text: '放大圖片只有手機 App 裡能用。' };
    const img = resolveImage(a, ctx);
    if (!img) return { text: '需要一張圖片：請附圖或指定 from_artifact。' };
    try {
      await requireLocalModel('ultrasharp', '4x-UltraSharp');
    } catch (e) {
      return { text: e instanceof Error ? e.message : String(e) };
    }
    ctx.stage('放大圖片中…');
    try {
      const base64 = await toBase64Image(img, ctx);
      const r = await LocalModel.upscale({ imageBase64: base64 });
      const dataUrl = 'data:image/png;base64,' + r.imageBase64;
      const art = addArtifact(ctx, 'image', dataUrl, '放大後的圖片');
      return { text: `已放大到 ${r.width}×${r.height}。` + artNote(art), images: [dataUrl] };
    } catch (e) {
      return { text: '放大失敗：' + (e instanceof Error ? e.message : String(e)) };
    }
  }
  if (name === 'ocr_image') {
    if (!isNative()) return { text: 'OCR 只有手機 App 裡能用。' };
    const img = resolveImage(a, ctx);
    if (!img) return { text: '需要一張圖片：請附圖或指定 from_artifact。' };
    ctx.stage('辨識圖片文字…');
    try {
      const base64 = await toBase64Image(img, ctx);
      const r = await LocalModel.ocrImage({ imageBase64: base64, engine: 'auto' });
      const text = r.text || '（沒有辨識到文字）';
      const art = addArtifact(ctx, 'text', text, 'OCR 辨識結果');
      return { text: `辨識結果（${r.engine || 'ocr'}，${r.lines} 行）：\n${text}` + artNote(art) };
    } catch (e) {
      return { text: 'OCR 失敗：' + (e instanceof Error ? e.message : String(e)) };
    }
  }

  // ---- 文字與語音 ----
  if (name === 'translate_text') {
    const text = resolveText(a, ctx, 'text');
    if (!text) return { text: '缺少要翻譯的文字（text 或 from_artifact）。' };
    const to = String(a.to ?? 'zh-Hant');
    if (!isNative()) {
      const key = pickCloudKey(ctx.keys, String(a.model ?? 'auto'));
      if (!key) return { text: '離線翻譯只有手機 App 裡能用，且目前沒有雲端金鑰可以翻譯。' };
      const r = await chat(key, [{ role: 'user', content: `請把下面文字完整翻成 ${to}，只輸出翻譯結果，不要加說明：\n\n${text}` }], { signal: ctx.signal, maxTokens: 4096 });
      const art = addArtifact(ctx, 'text', r.text, '翻譯結果');
      return { text: r.text + artNote(art) };
    }
    try {
      ctx.stage('翻譯中…');
      const r = await LocalModel.translateText({ text, from: 'auto', to });
      const art = addArtifact(ctx, 'text', r.text, '翻譯結果（' + to + '）');
      return { text: r.text + artNote(art) };
    } catch (e) {
      return { text: '翻譯失敗：' + (e instanceof Error ? e.message : String(e)) };
    }
  }
  if (name === 'text_to_speech' || name === 'speak_text') {
    if (!isNative()) return { text: '語音功能只有手機 App 裡能用。' };
    const text = resolveText(a, ctx, 'text');
    if (!text) return { text: '缺少要念的文字（text 或 from_artifact）。' };
    const lang = String(a.lang ?? 'zh-TW');
    ctx.stage('語音合成中…');
    try {
      if (name === 'speak_text') {
        await LocalModel.ttsSpeak({ text, lang });
        return { text: '已用系統語音開始朗讀。' };
      }
      const r = await LocalModel.ttsSave({ text, lang });
      const art = addArtifact(ctx, 'audio', r.path, '語音：' + text.slice(0, 30));
      return { text: `語音檔已存好：${r.name}（${r.path}）` + artNote(art), audios: [r.path] };
    } catch (e) {
      return { text: '語音合成失敗：' + (e instanceof Error ? e.message : String(e)) };
    }
  }
  if (name === 'voice_clone') {
    if (!isNative()) return { text: '聲音克隆只有手機 App 裡能用。' };
    const text = resolveText(a, ctx, 'text');
    if (!text) return { text: '缺少要念的文字。' };
    let ref: { pcm: string; refText: string } | null = null;
    try {
      const raw = localStorage.getItem('voiceclone.ref.v1');
      if (raw) ref = JSON.parse(raw) as { pcm: string; refText: string };
    } catch {
      ref = null;
    }
    if (!ref || !ref.pcm || !ref.refText) {
      return { text: '聲音克隆還沒設定參考聲音：請到「地端模型」頁的語音朗讀卡設定一次。' };
    }
    ctx.stage('用克隆的聲音合成語音…');
    try {
      const r = await LocalModel.voiceClone({
        text,
        refText: ref.refText,
        refPcm: ref.pcm,
        refRate: 16000,
        steps: Number(a.steps) || 8,
      });
      const dataUrl = 'data:audio/wav;base64,' + r.audioBase64;
      const art = addArtifact(ctx, 'audio', dataUrl, '克隆語音：' + text.slice(0, 30));
      return { text: `語音合成完成（約 ${(r.ms / 1000).toFixed(1)} 秒）。` + artNote(art), audios: [dataUrl] };
    } catch (e) {
      return { text: '聲音克隆失敗：' + (e instanceof Error ? e.message : String(e)) };
    }
  }
  if (name === 'rag_search') {
    if (!isNative()) return { text: '紀錄搜尋只有手機 App 裡能用。' };
    const q = String(a.query ?? '').trim();
    if (!q) return { text: '缺少查詢關鍵字。' };
    try {
      const r = await LocalModel.ragSearch({ text: q, k: 5 });
      const hits = r.hits || [];
      if (!hits.length) return { text: '紀錄裡找不到相關內容。' };
      return {
        text:
          '找到 ' +
          hits.length +
          ' 筆：\n' +
          hits.map((h, i) => `[${i + 1}] (${new Date(h.ts).toLocaleString()}) ${h.text.slice(0, 400)}`).join('\n'),
      };
    } catch (e) {
      return { text: '搜尋紀錄失敗：' + (e instanceof Error ? e.message : String(e)) };
    }
  }
  if (name === 'rag_add') {
    if (!isNative()) return { text: '寫入紀錄只有手機 App 裡能用。' };
    const text = resolveText(a, ctx, 'text');
    if (!text) return { text: '缺少 text。' };
    try {
      const r = await LocalModel.ragAdd({ text, source: 'ceo' });
      return { text: r.ok ? '已加入紀錄（之後可以用 rag_search 找回來）。' : '加入紀錄失敗：' + (r.reason || '未知原因') };
    } catch (e) {
      return { text: '加入紀錄失敗：' + (e instanceof Error ? e.message : String(e)) };
    }
  }

  // ---- 指定模型／地端聊天 ----
  if (name === 'local_chat') {
    if (!isNative()) return { text: '地端模型只有手機 App 裡能用。' };
    const text = resolveText(a, ctx, 'text') || String(a.prompt ?? '');
    if (!text.trim()) return { text: '缺少 text。' };
    const img = resolveImage(a, ctx);
    ctx.stage('地端 Gemma 思考中…');
    try {
      const r = await LocalModel.localChat({
        text,
        system: String(a.system ?? '你是 AI智能公司的 CEO 助理，用繁體中文簡潔回答。'),
        maxNumTokens: Number(a.max_tokens) || 2048,
        imageBase64: img ? stripDataUrl(await toBase64Image(img, ctx)) : '',
      });
      return { text: `（地端 Gemma 4 E2B${r.backend ? ' · ' + r.backend : ''}）\n${r.text}` };
    } catch (e) {
      return { text: '地端模型回覆失敗：' + (e instanceof Error ? e.message : String(e)) };
    }
  }
  if (name === 'ask_model') {
    const prompt = String(a.prompt ?? a.text ?? '').trim();
    if (!prompt) return { text: '缺少 prompt。' };
    const modelHint = String(a.model ?? 'auto');
    const img = resolveImage(a, ctx);
    if (/^(local|地端)$/i.test(modelHint) || /gemma|地端/i.test(modelHint)) {
      if (!isNative()) return { text: '地端模型只有手機 App 裡能用。' };
      ctx.stage('地端 Gemma 思考中…');
      try {
        const r = await LocalModel.localChat({
          text: prompt,
          system: String(a.system ?? '你是 AI智能公司的 CEO 助理，用繁體中文簡潔回答。'),
          maxNumTokens: Number(a.max_tokens) || 2048,
          imageBase64: img ? stripDataUrl(await toBase64Image(img, ctx)) : '',
        });
        return { text: `（地端 Gemma 4 E2B）\n${r.text}` };
      } catch (e) {
        return { text: '地端模型回覆失敗：' + (e instanceof Error ? e.message : String(e)) };
      }
    }
    // 指定雲端金鑰，沒指定就自動挑（有圖優先看圖模型）
    let key = pickCloudKey(ctx.keys, modelHint);
    if (img && key && !keyVision(key)) {
      const visionKey = ctx.keys.find((k) => k.apiKey && k.baseUrl && k.model && keyVision(k) && !isCodingOnlyKey(k));
      if (visionKey) key = visionKey;
    }
    if (!key) {
      const labels = ctx.keys
        .filter((k) => k.apiKey && k.baseUrl && k.model && !isCodingOnlyKey(k))
        .map((k) => k.label);
      return {
        text:
          labels.length
            ? '找不到模型「' + modelHint + '」，可用的有：' + labels.join('、')
            : '目前沒有任何可用的雲端金鑰。',
      };
    }
    try {
      ctx.stage('請 ' + (key.label || key.model) + ' 回答…');
      const messages = [{ role: 'user' as const, content: prompt }];
      const res = await chat(key, messages, {
        systemPrompt: String(a.system ?? ''),
        images: img ? [img] : undefined,
        maxTokens: Number(a.max_tokens) || 4096,
        signal: ctx.signal,
      });
      return { text: `（${key.label || key.model}）\n${res.text}` };
    } catch (e) {
      return { text: '模型 ' + (key.label || key.model) + ' 回覆失敗：' + (e instanceof Error ? e.message : String(e)) };
    }
  }

  // ---- 圓桌 ----
  if (name === 'roundtable') {
    if (!isNative()) return { text: '圓桌只有手機 App 裡能用。' };
    const topic = String(a.topic ?? '').trim();
    if (!topic) return { text: '缺少討論題目。' };
    const models = ctx.keys
      .filter((k) => k.apiKey && k.baseUrl && k.model)
      .map((k) => ({ id: k.id, label: k.label, provider: k.provider, baseUrl: k.baseUrl, apiKey: k.apiKey, model: k.model }));
    if (models.length === 0) return { text: '沒有可用的雲端金鑰，圓桌開不起來。' };
    const mode = a.mode === 'full' ? 'full' : 'quick';
    let finmind = '';
    try {
      finmind = await loadFinmind();
    } catch {
      finmind = '';
    }
    let useLocal = false;
    if (a.use_local) {
      const list = await localModels();
      useLocal = !!modelById(list, 'gemma4e2b')?.downloaded;
    }
    ctx.stage('圓桌討論中…');
    let started: { id: string };
    try {
      started = await LocalModel.roundtableStart({
        topic,
        mode,
        web: true,
        useLocal,
        maxRounds: 2,
        finmind,
        models,
      });
    } catch (e) {
      return { text: '圓桌開始失敗：' + (e instanceof Error ? e.message : String(e)) };
    }
    let task = await LocalModel.roundtableStatus({ id: started.id });
    for (let i = 0; i < 240; i++) {
      if (ctx.signal?.aborted) {
        try {
          await LocalModel.roundtableCancel({ id: started.id });
        } catch {
          /* ignore */
        }
        throw new Error('__CEO_ABORT__');
      }
      if (task.state === 'done' || task.state === 'failed' || task.state === 'cancelled') break;
      ctx.stage('圓桌討論中（' + Math.round(task.progress || 0) + '%）…');
      await sleep(3000, ctx.signal);
      task = await LocalModel.roundtableStatus({ id: started.id });
    }
    if (task.state !== 'done') {
      return { text: '圓桌沒有完成（' + task.state + '）' + (task.error ? '：' + task.error : '') };
    }
    const verdict = task.verdict || task.research?.card || '（沒有產出結論）';
    const art = addArtifact(ctx, 'text', verdict, '圓桌結論：' + topic.slice(0, 30));
    return { text: '圓桌結論：\n' + verdict.slice(0, 6000) + artNote(art) };
  }

  // ---- 生影片 / 圖片動畫 ----
  if (name === 'generate_video') {
    if (!VIDEO_GEN_ENABLED) return { text: '生影片功能目前已關閉（手機效能考量，之後再開放）。' };
    if (!isNative()) return { text: '生影片只有手機 App 裡能用。' };
    const prompt = String(a.prompt ?? '').trim();
    if (!prompt) return { text: '缺少影片畫面描述。' };
    try {
      await requireLocalModel('wan13b', 'Wan 2.1 生影片');
    } catch (e) {
      return { text: e instanceof Error ? e.message : String(e) };
    }
    ctx.stage('地端生影片中（可能要幾分鐘以上）…');
    let handle: { remove: () => void } | null = null;
    try {
      handle = await LocalModel.addListener('videoProgress', (d) => {
        ctx.stage('生影片中：' + Math.round(d.percent || 0) + '%（第 ' + d.stage + ' 階段）');
      });
    } catch {
      handle = null;
    }
    try {
      try {
        await LocalModel.freeOtherModels({ keep: 'wan13b' });
      } catch {
        /* ignore */
      }
      const r = await LocalModel.generateVideo({
        prompt,
        width: 624,
        height: 360,
        frames: 33,
        fps: 16,
        steps: 15,
        cfg: 6,
        backend: 'cpu',
      });
      if (!r.ok) return { text: '生影片失敗：' + (r.message || '未知錯誤') };
      const art = addArtifact(ctx, 'video', r.path, prompt);
      return { text: `影片生成完成：${r.name}（${Math.round(r.seconds)} 秒）` + artNote(art), videos: [r.path] };
    } catch (e) {
      return { text: '生影片失敗：' + (e instanceof Error ? e.message : String(e)) };
    } finally {
      handle?.remove();
    }
  }
  if (name === 'image_to_video') {
    if (!VIDEO_GEN_ENABLED) return { text: '圖片動畫功能目前已關閉（手機效能考量，之後再開放）。' };
    if (!isNative()) return { text: '圖片動畫只有手機 App 裡能用。' };
    const img = resolveImage(a, ctx);
    if (!img) return { text: '需要一張圖片（from_artifact 或使用者附圖）。' };
    try {
      await requireLocalModel('wanvace', '圖片動畫 VACE');
    } catch (e) {
      return { text: e instanceof Error ? e.message : String(e) };
    }
    ctx.stage('地端圖片動畫生成中（可能要幾分鐘）…');
    let handle: { remove: () => void } | null = null;
    try {
      handle = await LocalModel.addListener('videoProgress', (d) => {
        ctx.stage('圖片動畫中：' + Math.round(d.percent || 0) + '%（第 ' + d.stage + ' 階段）');
      });
    } catch {
      handle = null;
    }
    try {
      const base64 = await toBase64Image(img, ctx);
      try {
        await LocalModel.freeOtherModels({ keep: 'wanvace' });
      } catch {
        /* ignore */
      }
      const motion = a.motion === 'subtle' || a.motion === 'strong' ? a.motion : 'push';
      const r = await LocalModel.generateImageVideo({
        imageBase64: base64,
        prompt: String(a.prompt ?? ''),
        seconds: Number(a.seconds) || 4,
        steps: Number(a.steps) || 20,
        motion,
        loop: true,
      });
      if (!r.ok) return { text: '圖片動畫失敗：' + (r.message || '未知錯誤') };
      const art = addArtifact(ctx, 'video', r.path, '圖片動畫：' + String(a.prompt ?? '').slice(0, 30));
      return { text: `圖片動畫完成：${r.name}（${Math.round(r.seconds)} 秒）` + artNote(art), videos: [r.path] };
    } catch (e) {
      return { text: '圖片動畫失敗：' + (e instanceof Error ? e.message : String(e)) };
    } finally {
      handle?.remove();
    }
  }

  // ---- 即時聽譯 ----
  if (name === 'live_translate') {
    if (!isNative()) return { text: '即時聽譯只有手機 App 裡能用。' };
    const action = String(a.action ?? 'start');
    if (action === 'stop') {
      try {
        await LocalModel.liveStop();
      } catch {
        /* ignore */
      }
      liveActive = false;
      if (liveListener) {
        try {
          liveListener.remove();
        } catch {
          /* ignore */
        }
        liveListener = null;
      }
      return { text: '已停止即時聽譯。' };
    }
    try {
      const st = await LocalModel.liveStatus();
      if (!st.modelReady) return { text: '即時聽譯的 SenseVoice 模型還沒下載，請到「地端模型」頁下載。' };
      const from = String(a.from ?? 'auto');
      const to = String(a.to ?? 'zh-Hant');
      await LocalModel.liveStart({ from, to });
      liveActive = true;
      if (ctx.onLiveLine) {
        try {
          liveListener?.remove();
        } catch {
          /* ignore */
        }
        liveListener = await LocalModel.addListener('liveText', (d) => {
          const line = (d.text || '') + (d.translation ? ' → ' + d.translation : '');
          if (line.trim()) ctx.onLiveLine?.(line);
        });
      }
      return { text: `已開始即時聽譯（${from} → ${to}），聽到的句子會出現在 CEO 對話裡。要停用 live_translate action:"stop"。` };
    } catch (e) {
      return { text: '即時聽譯開始失敗：' + (e instanceof Error ? e.message : String(e)) };
    }
  }

  // ---- 會議摘要 ----
  if (name === 'meeting_summary') {
    if (!isNative()) return { text: '會議摘要只有手機 App 裡能用。' };
    ctx.stage('請選擇要摘要的音檔…');
    let picked: { ok: boolean; name?: string };
    try {
      picked = await LocalModel.summaryPick();
    } catch (e) {
      return { text: '選檔失敗：' + (e instanceof Error ? e.message : String(e)) };
    }
    if (!picked.ok) return { text: '沒有選到音檔，已取消會議摘要。' };
    ctx.stage('音檔轉文字與摘要中（' + (picked.name || '') + '）…');
    let st = await LocalModel.summaryStatus();
    for (let i = 0; i < 300; i++) {
      if (ctx.signal?.aborted) {
        try {
          await LocalModel.summaryCancel();
        } catch {
          /* ignore */
        }
        throw new Error('__CEO_ABORT__');
      }
      if (st.state === 'done' || st.state === 'error' || st.state === 'cancelled') break;
      if (st.message) ctx.stage('會議摘要：' + st.message);
      await sleep(4000, ctx.signal);
      st = await LocalModel.summaryStatus();
    }
    if (st.state === 'done') {
      const art = addArtifact(ctx, 'text', st.summary || '', '會議摘要：' + (picked.name || ''));
      return { text: '會議摘要完成：\n' + (st.summary || '（沒有摘要內容）') + artNote(art) };
    }
    return { text: '會議摘要沒有完成（' + st.state + '）' + (st.error ? '：' + st.error : '') };
  }

  return { text: '不認得的工具：' + name };
}

/** 只拆掉 JS 端的監聽（麥克風照樣在聽，任務做完後聽到的句子仍要顯示） */
export function releaseLiveListener(): void {
  if (liveListener) {
    try {
      liveListener.remove();
    } catch {
      /* ignore */
    }
    liveListener = null;
  }
}

/** 任務被使用者停止時：即時聽譯是這個任務開的就一起關掉，不要讓麥克風一直開著 */
export function stopLiveTranslate(): void {
  releaseLiveListener();
  if (!liveActive) return;
  liveActive = false;
  if (isNative()) void LocalModel.liveStop().catch(() => undefined);
}

/** 即時聽譯現在是不是在聽 */
export function isLiveTranslating(): boolean {
  return liveActive;
}

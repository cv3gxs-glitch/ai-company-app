// CEO 分頁的工具層：把 App 裡既有的能力（生圖、搜尋、翻譯、語音、OCR、圓桌…）
// 包成 CEO 代理人可以呼叫的函式。名字跟 tools.ts 既有的工具一致時就直接重用。

import { isNative, LocalModel } from './native';
import { runTool, type ToolCtx } from './tools';
import { loadFinmind, type AppSettings, type KeyEntry } from './store';

export interface CeoToolCtx {
  settings: AppSettings;
  keys: KeyEntry[];
  /** 使用者在 CEO 對話附的圖（dataURL） */
  images: string[];
  online: boolean;
  signal?: AbortSignal;
  stage: (text: string) => void;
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

function onLine(): boolean {
  return typeof navigator === 'undefined' || navigator.onLine !== false;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('已停止'));
      return;
    }
    const timer = setTimeout(() => resolve(), ms);
    if (signal) {
      const onAbort = () => {
        clearTimeout(timer);
        reject(new Error('已停止'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

/** 給 CEO 系統提示看的工具清單（名字、參數、用途） */
export const CEO_TOOL_PROMPT = `你可以呼叫這些 App 內建工具（在 <ceo> 動作區的命令清單裡用）：
- web_search：上網查即時資料，參數 {"query":"關鍵字"}
- translate_text：離線翻譯，參數 {"text":"要翻的文字","to":"zh|en|ja|..."}
- generate_image：生成圖片（有雲端金鑰走雲端、沒有就走手機本機模型），參數 {"prompt":"完整描述"}
- generate_image_local：強制用手機本機模型離線生圖，參數 {"prompt":"完整描述"}
- upscale_image：把使用者剛附上的圖放大 4 倍，不需要參數
- ocr_image：辨識使用者剛附上的圖裡面的文字，參數 {"note":"可省略"}
- text_to_speech：把文字合成語音檔（用系統語音），參數 {"text":"要念的文字","lang":"zh-TW"}
- voice_clone：用使用者先前設定好的聲音克隆念一段文字（沒設定過會失敗），參數 {"text":"要念的文字"}
- rag_search：搜尋 App 裡的紀錄與對話，參數 {"query":"關鍵字"}
- roundtable：開一場多 AI 圓桌討論一個主題，參數 {"topic":"題目","mode":"quick|full"}（可能要幾分鐘）
- generate_video：用手機的本機模型生成一段無聲短片，參數 {"prompt":"畫面描述"}（要幾分鐘以上，很慢）
- list_files：列出 repo 的檔案，參數 {"path":"資料夾前綴，可省略"}
- read_file：讀 repo 裡的一個檔案，參數 {"path":"檔案路徑"}
- write_file：新增或覆蓋一個檔案，參數 {"path":"檔案路徑","content":"完整檔案內容"}
- delete_file：刪除一個檔案，參數 {"path":"檔案路徑"}
- commit：把目前暫存的檔案變更推上 GitHub，參數 {"message":"中文 commit 訊息"}
- finish：結束這次工作並回覆使用者，參數 {"summary":"給使用者看的總結"}`;

function toolCtx(ctx: CeoToolCtx): ToolCtx {
  return {
    settings: ctx.settings,
    keys: ctx.keys,
    image: ctx.images[0] ?? null,
    online: ctx.online,
    stage: ctx.stage,
  };
}

export async function runCeoTool(
  name: string,
  args: Record<string, unknown>,
  ctx: CeoToolCtx,
): Promise<CeoToolResult> {
  if (
    name === 'upscale_image' ||
    name === 'translate_text' ||
    name === 'web_search' ||
    name === 'generate_image' ||
    name === 'generate_image_local' ||
    name === 'start_live_translate' ||
    name === 'stop_live_translate'
  ) {
    const r = await runTool(name, args, toolCtx(ctx));
    return {
      text: r.text,
      images: r.images,
      videos: r.videos,
    };
  }

  if (name === 'ocr_image') {
    if (!isNative()) return { text: 'OCR 只有手機 App 裡能用。' };
    const img = ctx.images[0];
    if (!img) return { text: '這個工具需要你先附上一張圖片。' };
    ctx.stage('辨識圖片文字…');
    const r = await LocalModel.ocrImage({ imageBase64: stripDataUrl(img), engine: 'auto' });
    return { text: '辨識結果（' + (r.engine || 'ocr') + '，' + r.lines + ' 行）：\n' + (r.text || '（沒有辨識到文字）') };
  }

  if (name === 'text_to_speech') {
    if (!isNative()) return { text: '語音合成只有手機 App 裡能用。' };
    const text = String(args.text ?? '').trim();
    if (!text) return { text: '缺少要念的文字。' };
    ctx.stage('合成語音…');
    const r = await LocalModel.ttsSave({ text, lang: String(args.lang ?? 'zh-TW') });
    return {
      text: '語音檔已存好：' + r.name + '（' + r.path + '）',
      audios: [r.path],
    };
  }

  if (name === 'voice_clone') {
    if (!isNative()) return { text: '聲音克隆只有手機 App 裡能用。' };
    const text = String(args.text ?? '').trim();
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
    const r = await LocalModel.voiceClone({
      text,
      refText: ref.refText,
      refPcm: ref.pcm,
      refRate: 16000,
      steps: 8,
    });
    const dataUrl = 'data:audio/wav;base64,' + r.audioBase64;
    return { text: '語音合成完成（約 ' + (r.ms / 1000).toFixed(1) + ' 秒）。', audios: [dataUrl] };
  }

  if (name === 'rag_search') {
    if (!isNative()) return { text: '紀錄搜尋只有手機 App 裡能用。' };
    const q = String(args.query ?? '').trim();
    if (!q) return { text: '缺少查詢關鍵字。' };
    const r = await LocalModel.ragSearch({ text: q, k: 5 });
    const hits = r.hits || [];
    if (hits.length === 0) return { text: '紀錄裡找不到相關內容。' };
    return {
      text:
        '找到 ' +
        hits.length +
        ' 筆：\n' +
        hits
          .map((h, i) => `[${i + 1}] (${new Date(h.ts).toLocaleString()}) ${h.text.slice(0, 400)}`)
          .join('\n'),
    };
  }

  if (name === 'roundtable') {
    if (!isNative()) return { text: '圓桌只有手機 App 裡能用。' };
    const topic = String(args.topic ?? '').trim();
    if (!topic) return { text: '缺少討論題目。' };
    const models = ctx.keys
      .filter((k) => k.apiKey && k.baseUrl && k.model)
      .map((k) => ({
        id: k.id,
        label: k.label,
        provider: k.provider,
        baseUrl: k.baseUrl,
        apiKey: k.apiKey,
        model: k.model,
      }));
    if (models.length === 0) return { text: '沒有可用的雲端金鑰，圓桌開不起來。' };
    const mode = args.mode === 'full' ? 'full' : 'quick';
    let finmind = '';
    try {
      finmind = await loadFinmind();
    } catch {
      finmind = '';
    }
    ctx.stage('圓桌討論中…');
    const started = await LocalModel.roundtableStart({
      topic,
      mode,
      web: true,
      useLocal: false,
      maxRounds: 2,
      finmind,
      models,
    });
    let task = await LocalModel.roundtableStatus({ id: started.id });
    for (let i = 0; i < 240; i++) {
      if (ctx.signal?.aborted) {
        try {
          await LocalModel.roundtableCancel({ id: started.id });
        } catch {
          /* 取消失敗就算了 */
        }
        throw new Error('已停止');
      }
      if (task.state === 'done' || task.state === 'failed' || task.state === 'cancelled') break;
      ctx.stage('圓桌討論中（' + Math.round(task.progress || 0) + '%）…');
      await sleep(3000, ctx.signal);
      task = await LocalModel.roundtableStatus({ id: started.id });
    }
    if (task.state !== 'done') {
      return { text: '圓桌沒有完成（' + task.state + '）' + (task.error ? '：' + task.error : '') };
    }
    return {
      text: '圓桌結論：\n' + (task.verdict || task.research?.card || '（沒有產出結論）').slice(0, 6000),
    };
  }

  if (name === 'generate_video') {
    if (!isNative()) return { text: '生影片只有手機 App 裡能用。' };
    const prompt = String(args.prompt ?? '').trim();
    if (!prompt) return { text: '缺少影片畫面描述。' };
    try {
      const models = await LocalModel.listModels();
      const m = models.models.find((x) => x.id === 'wan13b');
      if (!m || !m.downloaded) {
        return { text: '生影片的模型（Wan 2.1）還沒下載，請到「地端模型」頁下載。' };
      }
    } catch {
      return { text: '查不到生影片模型狀態。' };
    }
    ctx.stage('生影片中（可能需要幾分鐘）…');
    let handle: { remove: () => void } | null = null;
    try {
      handle = await LocalModel.addListener('videoProgress', (d) => {
        ctx.stage('生影片中：' + Math.round(d.percent || 0) + '%（第 ' + d.stage + ' 階段）');
      });
    } catch {
      handle = null;
    }
    try {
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
      return {
        text: '影片生成完成：' + r.name + '（' + Math.round(r.seconds) + ' 秒）',
        videos: [r.path],
      };
    } finally {
      handle?.remove();
    }
  }

  return { text: '不認得的工具：' + name };
}

/** CEO 系統提示內需要的使用規則（跟 CEO_TOOL_PROMPT 分開放） */
export const CEO_ACTION_PROTOCOL = `要動手時，整則回覆只輸出一個 <ceo>…</ceo> 區塊，裡面是 JSON 陣列（一次可以排多個動作，照順序執行；不需要動作就跟一般聊天一樣直接回文字，不要加 <ceo>）：
<ceo>[{"tool":"工具名稱","args":{...}}]</ceo>
也可以只放一個物件：<ceo>{"tool":"...","args":{...}}</ceo>。
不要用 markdown code fence 包 <ceo>；JSON 字串裡的換行要寫成 \\n 跳脫，不要放沒跳脫的實際換行。
寫檔案請一次寫完整個檔案（write_file），不要只寫片段或 diff。
檔案路徑一律用 repo 根目錄的相對路徑（例如 app/src/main/java/... 或 src/...）。`;

export const CEO_SYSTEM_RULES = `你是「AI智能公司」App 裡的新 CEO 代理人。使用者要你做一個 App，你要自己在指定的 GitHub repo 裡改程式、推上去讓 GitHub Actions 編譯成 APK，編譯失敗就自己看 log 修，修到成功為止（不設重試次數上限，但每次失敗都必須換一個通常可以修好的具體改法；若連續出現完全相同的錯誤，就換個修法或呼叫工具換模型）。
重要規則：
1. 先看 repo 現有內容（list_files、read_file）再動手；非空的既有專案要沿用它原本的結構，不要亂蓋。
2. 如果需求含糊到做不出來，直接回文字問使用者，不要亂猜。
3. 寫完檔案後一定要用 commit 推上 GitHub（commit 會觸發 GitHub Actions 編譯；系統會自動等你編譯並把失敗 log 拿回來給你修）。
4. 編譯失敗時系統會把失敗的 log 附在下一則訊息給你；看真正的原因（哪個檔案、哪一行、什麼錯誤）再寫修正的檔案，不要重寫不重要的大檔案。
5. 寫 Android 原生 App 時以 repo 裡的 Gradle 專案為準；可以用 Kotlin/Java、XML layout、WebView＋assets 網頁。回覆使用者用繁體中文，簡潔、直接。
6. 工具呼叫（生圖、搜尋、語音、OCR、圓桌等）也可以在你判斷需要時直接呼叫，結果會回給你。
7. 一次回覆的輸出長度有限：大檔案要分批用多個 write_file 動作（一個檔案一個 write_file），不要一次塞太多東西。
8. 最後一定要用 finish 告訴使用者做好了什麼／改了哪些檔案，或直接回文字總結（二選一，不要重複）。`;

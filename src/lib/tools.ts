// 對談的能力層：把地端模型與網路工具包成「工具」，讓語言模型自己決定什麼時候用。
// 規則：先用零成本的文字規則判斷（router），判斷不出來才交給模型挑工具。

import type { AppSettings, KeyEntry } from './store';
import { isNative, LocalModel } from './native';
import { enrichHits, generateImage, webSearch, type SearchHit } from './web';

export interface ToolSpec {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: { type: 'object'; properties: Record<string, unknown>; required?: string[] };
  };
}

export interface ToolCall {
  name: string;
  args: Record<string, unknown>;
}

export interface ToolResult {
  text: string;
  images?: string[];
  sources?: SearchHit[];
  via: string;
}

export interface ToolCtx {
  settings: AppSettings;
  keys: KeyEntry[];
  /** 這一則使用者附的圖（dataURL）；沒有就 null */
  image?: string | null;
  online: boolean;
  /** 回報目前做到哪（顯示在對話的進度那行） */
  stage?: (text: string) => void;
  /** 即時聽譯開關（讓對話頁知道要不要顯示「停止聽譯」） */
  setLive?: (on: boolean) => void;
}

function stripDataUrl(s: string): string {
  const i = s.indexOf(',');
  return i >= 0 ? s.slice(i + 1) : s;
}

function imageKeyOf(ctx: ToolCtx): KeyEntry | null {
  return ctx.keys.find((k) => k.id === ctx.settings.imageKeyId) ?? ctx.keys.find((k) => k.apiKey) ?? null;
}

/** 給雲端模型看的工具清單。enabled 的才放進去，沒下載的模型不要讓模型亂叫。 */
export function toolSpecs(opts: { localImage: boolean; video: boolean }): ToolSpec[] {
  const t = (
    name: string,
    description: string,
    properties: Record<string, unknown> = {},
    required?: string[],
  ): ToolSpec => ({
    type: 'function',
    function: { name, description, parameters: { type: 'object', properties, ...(required ? { required } : {}) } },
  });

  const list: ToolSpec[] = [
    t('remove_background', '把使用者剛附上的圖片去背、背景變透明。只有附了圖片時才能用。'),
    t('upscale_image', '把使用者剛附上的圖片放大 4 倍、變清楚。只有附了圖片時才能用。'),
    t(
      'translate_text',
      '把一段文字翻譯成指定語言（完全離線）。',
      { text: { type: 'string', description: '要翻譯的文字' }, to: { type: 'string', description: '目標語言代號，例如 zh、en、ja' } },
      ['text'],
    ),
    t(
      'web_search',
      '上網查最新資料（新聞、股價、天氣、任何需要即時資訊的問題）。查完會把資料給你看。',
      { query: { type: 'string', description: '搜尋關鍵字，用使用者問題裡的重點' } },
      ['query'],
    ),
    t(
      'generate_image',
      '用文字描述生成一張圖片。使用者明確要畫圖、生成圖片時才用。',
      { prompt: { type: 'string', description: '完整的中文或英文生圖提示詞' } },
      ['prompt'],
    ),
    t(
      'start_live_translate',
      '開始即時聽翻譯：手機放在旁邊，聽到的外語逐句變成原文加翻譯放進對話。使用者說要開始聽、即時翻譯、聽打時用。',
      {
        from: { type: 'string', description: '來源語言代號，例如 en、ja、ko、zh；不確定就 auto' },
        to: { type: 'string', description: '翻成哪個語言，預設 zh' },
      },
    ),
    t('stop_live_translate', '停止即時聽翻譯。使用者說停、不要聽了時用。'),
  ];
  if (opts.localImage) {
    list.push(
      t(
        'generate_image_local',
        '用完全離線的本機模型生圖，不連網、不扣點數，比較慢。使用者要求離線生圖時才用。',
        { prompt: { type: 'string', description: '生圖提示詞' } },
        ['prompt'],
      ),
    );
  }
  if (opts.video) {
    list.push(
      t(
        'make_video',
        '把使用者附上的圖片做成一段短影片。只有附了圖片時才能用。',
        { prompt: { type: 'string', description: '希望影片怎麼動的描述' } },
        ['prompt'],
      ),
    );
  }
  return list;
}

export function parseToolJson(raw: string): ToolCall | null {
  const m = /<tools>\s*([\s\S]*?)\s*<\/tools>/i.exec(raw) ?? /```(?:json)?\s*(\{[\s\S]*?\})\s*```/i.exec(raw);
  if (!m) return null;
  try {
    const data = JSON.parse(m[1]);
    const one = Array.isArray(data) ? data[0] : data;
    const name = String(one?.name ?? one?.tool ?? '');
    if (!name) return null;
    const args = (one?.args ?? one?.arguments ?? {}) as Record<string, unknown>;
    return { name, args: typeof args === 'string' ? JSON.parse(args) : args };
  } catch {
    return null;
  }
}

/** 地端大腦看的工具說明（塞進系統提示）。 */
export function toolPrompt(opts: { localImage: boolean; video: boolean }): string {
  const lines = [
    '你可以呼叫這些工具（只在真的需要時用，一次最多一個）：',
    '- remove_background：把使用者剛附的圖片去背（要附圖）',
    '- upscale_image：把使用者剛附的圖片放大 4 倍（要附圖）',
    '- translate_text：離線翻譯，參數 {"text":"…","to":"zh"}',
    '- web_search：上網查即時資料，參數 {"query":"…"}',
    '- generate_image：用文字生圖，參數 {"prompt":"…"}',
    '- start_live_translate：開始即時聽翻譯，參數 {"from":"auto","to":"zh"}',
    '- stop_live_translate：停止即時聽翻譯',
  ];
  if (opts.localImage) lines.push('- generate_image_local：離線本機生圖，參數 {"prompt":"…"}');
  if (opts.video) lines.push('- make_video：把附圖做成短影片，參數 {"prompt":"…"}');
  lines.push(
    '要呼叫工具時，整則回覆只輸出這個格式，不要加其他文字：',
    '<tools>[{"name":"工具名稱","args":{…}}]</tools>',
    '不需要工具就正常回答。',
  );
  return lines.join('\n');
}

export async function runTool(name: string, rawArgs: Record<string, unknown>, ctx: ToolCtx): Promise<ToolResult> {
  const args = rawArgs ?? {};
  if (name === 'remove_background') {
    if (!ctx.image) return { text: '要去背需要先附一張圖。', via: '地端 · 人像去背' };
    const r = await LocalModel.removeBackground({ imageBase64: stripDataUrl(ctx.image) });
    return {
      text: '去背完成，背景已變成透明。長按這張圖可以存下來。',
      images: ['data:image/png;base64,' + r.imageBase64],
      via: '地端 · 人像去背',
    };
  }
  if (name === 'upscale_image') {
    if (!ctx.image) return { text: '要放大需要先附一張圖。', via: '地端 · 圖片放大' };
    const r = await LocalModel.upscale({ imageBase64: stripDataUrl(ctx.image) });
    return {
      text: '放大了（' + r.width + '×' + r.height + '）。長按這張圖可以存下來。',
      images: ['data:image/png;base64,' + r.imageBase64],
      via: '地端 · Real-ESRGAN',
    };
  }
  if (name === 'translate_text') {
    const text = String(args.text ?? '').trim();
    if (!text) return { text: '沒有文字可以翻譯。', via: '地端 · 離線翻譯' };
    const r = await LocalModel.translateText({ text, from: 'auto', to: String(args.to ?? 'zh') });
    return { text: r.text, via: '地端 · 離線翻譯' };
  }
  if (name === 'web_search') {
    if (!ctx.online) return { text: '現在沒有網路，查不到即時資料。', via: '網路搜尋' };
    const q = String(args.query ?? '').trim();
    if (!q) return { text: '沒有搜尋關鍵字。', via: '網路搜尋' };
    const hits = await webSearch(q, ctx.settings, 5);
    const rich = await enrichHits(hits, 900, 2);
    const sources = rich.map((h) => ({ ...h, snippet: (h.snippet || '').slice(0, 600) }));
    if (!sources.length) return { text: '「' + q + '」查不到結果，換個關鍵字試試。', via: '網路搜尋' };
    const digest = sources
      .map((s, i) => '[' + (i + 1) + '] ' + s.title + '：' + (s.snippet || '').slice(0, 160))
      .join('\n');
    return { text: '查到這些資料：\n' + digest, sources, via: '網路搜尋' };
  }
  if (name === 'generate_image' || name === 'generate_image_local') {
    const prompt = String(args.prompt ?? '').trim();
    if (!prompt) return { text: '沒有生圖的描述。', via: '生圖' };
    if (name === 'generate_image_local') {
      if (!isNative()) return { text: '本機生圖要手機 App 才能用。', via: '本機生圖' };
      let ready = false;
      try {
        ready = (await LocalModel.bonsaiStatus()).ready;
      } catch {
        ready = false;
      }
      if (!ready) {
        return {
          text: '本機生圖模型還沒下載。到「設定 → 地端模型」找到「本機生圖 · Bonsai 4B」按安裝，下載完就能離線生圖。',
          via: '本機生圖',
        };
      }
      ctx.stage?.('本機生圖中…（第一張要載入模型，約 1 分鐘）');
      let handle: { remove: () => void } | null = null;
      try {
        handle = await LocalModel.addListener('imageProgress', (d) => {
          if (d?.message) ctx.stage?.('本機生圖：' + d.message);
        });
      } catch {
        handle = null;
      }
      try {
        const r = await LocalModel.bonsaiGenerate({ prompt, steps: 4 });
        return {
          text:
            '這是我在地端算的圖（' +
            prompt +
            '，' +
            Math.round(r.ms / 1000) +
            ' 秒，種子 ' +
            r.seed +
            '）。長按這張圖可以存下來。',
          images: ['data:image/png;base64,' + r.imageBase64],
          via: '本機生圖 · Bonsai 4B',
        };
      } catch (e) {
        return {
          text: '本機生圖失敗：' + (e instanceof Error ? e.message : String(e)),
          via: '本機生圖',
        };
      } finally {
        handle?.remove();
      }
    }
    const key = imageKeyOf(ctx);
    const useKey = ctx.settings.imageSource !== 'free' && key;
    const r = await generateImage(prompt, {
      provider: useKey ? (key!.provider === 'agnes' ? 'agnes' : key!.provider === 'gemini' ? 'gemini' : 'other') : 'none',
      key: useKey ? key!.apiKey : '',
      ratio: '1:1',
    });
    return { text: '這是我照「' + prompt + '」生的圖（' + r.via + '）。', images: [r.url], via: '生圖 · ' + r.via };
  }
  if (name === 'start_live_translate' || name === 'stop_live_translate') {
    if (!isNative()) return { text: '即時聽翻譯要手機 App 才能用。', via: '地端 · 即時聽譯' };
    if (name === 'stop_live_translate') {
      try {
        await LocalModel.liveStop();
      } catch {
        /* 停不下來就算了 */
      }
      ctx.setLive?.(false);
      return { text: '已停止聽翻譯。', via: '地端 · 即時聽譯' };
    }
    try {
      const st = await LocalModel.liveStatus();
      if (!st.modelReady) {
        return {
          text: '即時聽翻譯的 Whisper 模型還沒下載。到「設定 → 地端模型」找到「Whisper 小型」按安裝，裝好再跟我說一次。',
          via: '地端 · 即時聽譯',
        };
      }
      const from = String(args.from ?? 'auto');
      const to = String(args.to ?? 'zh');
      await LocalModel.liveStart({ from, to });
      ctx.setLive?.(true);
      return { text: '開始聽了，把手機放在旁邊。聽到的句子會一句一句放進對話；要停就說「停止聽翻譯」。', via: '地端 · 即時聽譯' };
    } catch (e) {
      return { text: '開不起來：' + (e instanceof Error ? e.message : String(e)), via: '地端 · 即時聽譯' };
    }
  }
  if (name === 'make_video') {
    return {
      text: '影片生成模型還沒下載（0.10.0 才有），先到「地端模型」看進度。',
      via: '地端 · LTX-Video',
    };
  }
  return { text: '不認得這個工具：' + name, via: '工具' };
}

/** 這句話看起來像要我們「動手」嗎？用來決定要不要花一次工具判斷。 */
export function looksLikeAction(text: string, hasImage: boolean): boolean {
  if (hasImage) return true;
  return /查|搜|新聞|股價|天氣|畫|生圖|生成圖片|影片|翻譯|翻成|放大|去背|幫我|上網|資料|聽譯|聽打|即時聽|停止/.test(text);
}

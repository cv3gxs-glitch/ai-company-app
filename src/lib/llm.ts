import type { KeyEntry } from './store';

export type ContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string | ContentPart[];
}

export interface LLMToolCall {
  id?: string;
  name: string;
  args: Record<string, unknown>;
}

export interface ChatResult {
  text: string;
  model: string;
  /** 這次用掉多少輸出 token（端點有回 usage 就用它，沒有就用串流段數估） */
  tokens?: number;
  seconds?: number;
  /** 每秒幾個 token */
  tps?: number;
  /** 模型決定要呼叫的工具（有值時 text 通常是空的） */
  toolCalls?: LLMToolCall[];
}

export interface ChatOptions {
  systemPrompt?: string;
  /** dataURL（data:image/jpeg;base64,...）或 https 圖片網址 */
  images?: string[];
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
  /** 有給就會用串流，邊回邊呼叫（第二個參數是目前為止的 tok/s） */
  onDelta?: (text: string, tps: number) => void;
  /** 有給就讓模型自己挑工具（OpenAI 相容的 tools 格式）；這輪不串流 */
  tools?: unknown[];
}

function joinUrl(base: string, path: string): string {
  const b = base.replace(/\/+$/, '');
  return b + path;
}

/** 模型請求的總逾時：太久沒有任何進展就中止，不要讓畫面一直轉圈 */
function withInactivity(signal: AbortSignal | undefined, ms: number): {
  signal: AbortSignal;
  touch: () => void;
  done: () => void;
  timedOut: () => boolean;
} {
  const c = new AbortController();
  let timed = false;
  let t: ReturnType<typeof setTimeout> | null = null;
  const arm = () => {
    if (t) clearTimeout(t);
    t = setTimeout(() => {
      timed = true;
      c.abort();
    }, ms);
  };
  const onAbort = () => c.abort();
  if (signal) {
    if (signal.aborted) c.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  arm();
  return {
    signal: c.signal,
    touch: () => {
      if (!timed) arm();
    },
    done: () => {
      if (t) clearTimeout(t);
      signal?.removeEventListener('abort', onAbort);
    },
    timedOut: () => timed,
  };
}

function timeoutError(label: string): Error {
  return new Error(label + ' 回應逾時（超過 2 分鐘沒有進展），請稍後再試或換一組金鑰');
}

function withImages(messages: ChatMessage[], images: string[]): ChatMessage[] {
  if (images.length === 0) return messages;
  const out = [...messages];
  for (let i = out.length - 1; i >= 0; i -= 1) {
    if (out[i].role !== 'user') continue;
    const m = out[i];
    const text = typeof m.content === 'string' ? m.content : '';
    const parts: ContentPart[] = [];
    if (text) parts.push({ type: 'text', text });
    for (const url of images) parts.push({ type: 'image_url', image_url: { url } });
    out[i] = { role: 'user', content: parts };
    break;
  }
  return out;
}

/** 把 data URL 轉成 Gemini 原生 API 的 inline_data。 */
function geminiImages(images: string[]): unknown[] {
  const out: unknown[] = [];
  for (const url of images) {
    const m = /^data:([^;]+);base64,(.+)$/.exec(url);
    if (m) out.push({ inline_data: { mime_type: m[1], data: m[2] } });
  }
  return out;
}

/**
 * Gemini 直連原生 API（跟插件同一條路）。
 * OpenAI 相容端點對 AI Studio 的 key 偶爾會 400／404，原生這條最穩；
 * 模型先用使用者填的，打不到就退 flash-lite 的 latest 別名。
 */
async function geminiNative(
  entry: KeyEntry,
  messages: ChatMessage[],
  opts: ChatOptions,
): Promise<ChatResult> {
  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const elapsed = () => ((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0) / 1000;
  const sys = [
    opts.systemPrompt ?? '',
    ...messages.filter((m) => m.role === 'system').map((m) => (typeof m.content === 'string' ? m.content : '')),
  ]
    .filter((s) => s.trim())
    .join('\n\n');
  const rest = messages.filter((m) => m.role !== 'system');
  const contents = rest.map((m, idx) => {
    const parts: unknown[] = [];
    const text = typeof m.content === 'string' ? m.content : '';
    if (text) parts.push({ text });
    if (idx === rest.length - 1 && m.role === 'user' && opts.images?.length) {
      parts.push(...geminiImages(opts.images));
    }
    return { role: m.role === 'assistant' ? 'model' : 'user', parts };
  });
  const body: Record<string, unknown> = {
    contents,
    generationConfig: {
      temperature: opts.temperature ?? 0.7,
      maxOutputTokens: opts.maxTokens ?? 2048,
    },
  };
  if (sys) body.systemInstruction = { parts: [{ text: sys }] };

  const streaming = !!opts.onDelta;
  const models = Array.from(
    new Set([entry.model || 'gemini-flash-lite-latest', 'gemini-flash-lite-latest', 'gemini-2.5-flash']),
  );
  let lastErr: unknown = null;
  for (let i = 0; i < models.length; i++) {
    const model = models[i];
    const guard = withInactivity(opts.signal, 116000);
    try {
    const action = streaming ? 'streamGenerateContent' : 'generateContent';
    const url =
      'https://generativelanguage.googleapis.com/v1beta/models/' +
      encodeURIComponent(model) +
      ':' +
      action +
      (streaming ? '?alt=sse&key=' : '?key=') +
      encodeURIComponent(entry.apiKey);
    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: guard.signal,
      });
    } catch (e) {
      if (guard.timedOut()) { lastErr = timeoutError(entry.label); continue; }
      lastErr = e;
      continue;
    }
    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      lastErr = new Error(entry.label + ' 回應 ' + res.status + '：' + errBody.slice(0, 160));
      // 模型不存在才換下一個別名；其他錯誤（金鑰、額度）直接回報
      if (res.status === 404 && i < models.length - 1) continue;
      throw lastErr;
    }

    if (streaming && res.body) {
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let text = '';
      let chunks = 0;
      let usage = 0;
      let done = false;
      while (!done) {
        guard.touch();
        const { value, done: end } = await reader.read();
        if (end) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        for (const raw of lines) {
          const line = raw.trim();
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === '[DONE]') {
            if (payload === '[DONE]') done = true;
            continue;
          }
          try {
            const json = JSON.parse(payload);
            const parts = json?.candidates?.[0]?.content?.parts ?? [];
            for (const p of parts) {
              if (p?.thought) continue;
              if (typeof p?.text === 'string' && p.text) {
                text += p.text;
                chunks += 1;
              }
            }
            if (json?.usageMetadata?.candidatesTokenCount) {
              usage = Number(json.usageMetadata.candidatesTokenCount);
            }
            if (text) {
              const sec = elapsed();
              opts.onDelta?.(text, sec > 0 ? Math.round((chunks / sec) * 10) / 10 : 0);
            }
          } catch {
            // 不完整的一段先跳過
          }
        }
      }
      if (!text.trim()) throw new Error(entry.label + ' 沒有回傳內容');
      const sec = elapsed();
      const tokens = usage || chunks;
      return {
        text,
        model,
        tokens,
        seconds: Math.round(sec * 10) / 10,
        tps: sec > 0 ? Math.round((tokens / sec) * 10) / 10 : 0,
      };
    }

    const data = await res.json();
    const parts = data?.candidates?.[0]?.content?.parts ?? [];
    const text = parts
      .filter((p: { thought?: boolean }) => !p?.thought)
      .map((p: { text?: string }) => p?.text ?? '')
      .join('');
    if (!text.trim()) throw new Error(entry.label + ' 沒有回傳內容');
    const sec = elapsed();
    const tokens = Number(data?.usageMetadata?.candidatesTokenCount) || 0;
    return {
      text,
      model,
      tokens: tokens || undefined,
      seconds: Math.round(sec * 10) / 10,
      tps: tokens > 0 && sec > 0 ? Math.round((tokens / sec) * 10) / 10 : undefined,
    };
    } catch (e) {
      if (guard.timedOut()) {
        lastErr = timeoutError(entry.label);
        continue;
      }
      throw e;
    } finally {
      guard.done();
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(entry.label + ' 沒有回傳內容');
}

/** 全部走 OpenAI 相容格式，各家與自訂都能用同一條路。 */
async function chatCompat(
  entry: KeyEntry,
  messages: ChatMessage[],
  opts: ChatOptions = {},
): Promise<ChatResult> {
  if (!entry.apiKey) throw new Error(entry.label + ' 還沒填金鑰');
  if (!entry.baseUrl) throw new Error(entry.label + ' 還沒填端點位址');
  if (!entry.model) throw new Error(entry.label + ' 還沒填模型名稱');

  const guard = withInactivity(opts.signal, 116000);
  try {
  const full: ChatMessage[] = [];
  if (opts.systemPrompt) full.push({ role: 'system', content: opts.systemPrompt });
  full.push(...withImages(messages, opts.images ?? []));

  const hasTools = Array.isArray(opts.tools) && opts.tools.length > 0;
  const streaming = !!opts.onDelta && !hasTools;
  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const res = await fetch(joinUrl(entry.baseUrl, '/chat/completions'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + entry.apiKey,
    },
    body: JSON.stringify({
      model: entry.model,
      messages: full,
      temperature: opts.temperature ?? 0.7,
      max_tokens: opts.maxTokens ?? 2048,
      ...(hasTools ? { tools: opts.tools, tool_choice: 'auto' } : {}),
      ...(streaming ? { stream: true, stream_options: { include_usage: true } } : {}),
    }),
    signal: guard.signal,
  });

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(entry.label + ' 回應 ' + res.status + '：' + body.slice(0, 200));
  }

  const elapsed = () => ((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0) / 1000;

  const ctype = (res.headers.get('content-type') || '').toLowerCase();
  if (streaming && ctype.includes('event-stream') && res.body) {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let text = '';
    let chunks = 0;
    let usageTokens = 0;
    let done = false;

    while (!done) {
      guard.touch();
      const { value, done: end } = await reader.read();
      if (end) break;
      buffer += decoder.decode(value, { stream: true });
      const parts = buffer.split('\n');
      buffer = parts.pop() ?? '';
      for (const raw of parts) {
        const line = raw.trim();
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (payload === '[DONE]') {
          done = true;
          break;
        }
        try {
          const json = JSON.parse(payload);
          const delta = json?.choices?.[0]?.delta?.content;
          if (typeof delta === 'string' && delta.length > 0) {
            text += delta;
            chunks += 1;
            const sec = elapsed();
            opts.onDelta?.(text, sec > 0 ? Math.round((chunks / sec) * 10) / 10 : 0);
          }
          if (json?.usage?.completion_tokens) usageTokens = Number(json.usage.completion_tokens);
        } catch {
          // 不是完整的一段就先跳過
        }
      }
    }
    if (!text.trim()) throw new Error(entry.label + ' 沒有回傳內容');
    const sec = elapsed();
    const tokens = usageTokens || chunks;
    return {
      text,
      model: entry.model,
      tokens,
      seconds: Math.round(sec * 10) / 10,
      tps: sec > 0 ? Math.round((tokens / sec) * 10) / 10 : 0,
    };
  }

  const data = await res.json();
  const msg = data?.choices?.[0]?.message ?? {};
  const text: string = typeof msg?.content === 'string' ? msg.content : '';
  const rawCalls = Array.isArray(msg?.tool_calls) ? msg.tool_calls : [];
  const toolCalls: LLMToolCall[] = [];
  for (const c of rawCalls) {
    const fn = c?.function ?? {};
    const name = String(fn.name ?? '');
    if (!name) continue;
    let args: Record<string, unknown> = {};
    try {
      args = typeof fn.arguments === 'string' ? JSON.parse(fn.arguments || '{}') : (fn.arguments ?? {});
    } catch {
      args = {};
    }
    toolCalls.push({ id: typeof c?.id === 'string' ? c.id : undefined, name, args });
  }
  if (!text.trim() && toolCalls.length === 0) throw new Error(entry.label + ' 沒有回傳內容');
  const sec = elapsed();
  const tokens = Number(data?.usage?.completion_tokens) || 0;
  return {
    text,
    model: entry.model,
    tokens: tokens || undefined,
    seconds: Math.round(sec * 10) / 10,
    tps: tokens > 0 && sec > 0 ? Math.round((tokens / sec) * 10) / 10 : undefined,
    toolCalls: toolCalls.length ? toolCalls : undefined,
  };
  } catch (e) {
    if (guard.timedOut()) throw timeoutError(entry.label);
    throw e;
  } finally {
    guard.done();
  }
}

/**
 * 對外入口：Gemini 先走原生 API（跟插件同一條路），其他家走 OpenAI 相容格式。
 * 原生不通時再退回相容端點試一次，兩條都不通才把原生的錯誤丟出來。
 */
export async function chat(
  entry: KeyEntry,
  messages: ChatMessage[],
  opts: ChatOptions = {},
): Promise<ChatResult> {
  const hasTools = Array.isArray(opts.tools) && opts.tools.length > 0;
  const useGeminiNative =
    entry.provider === 'gemini' &&
    entry.baseUrl.includes('generativelanguage.googleapis.com') &&
    !hasTools;
  if (useGeminiNative) {
    try {
      return await geminiNative(entry, messages, opts);
    } catch (nativeErr) {
      if (opts.signal?.aborted) throw nativeErr;
      if (nativeErr instanceof Error && /逾時/.test(nativeErr.message)) throw nativeErr;
      try {
        return await chatCompat(entry, messages, opts);
      } catch {
        throw nativeErr;
      }
    }
  }
  return chatCompat(entry, messages, opts);
}

export async function testKey(entry: KeyEntry): Promise<string> {
  const r = await chat(entry, [{ role: 'user', content: '回一個字：好' }]);
  return r.text.trim().slice(0, 40);
}

export interface ImageGenResult {
  /** 可以直接顯示的網址或 dataURL */
  url: string;
  /** 有值代表要抓下來才拿得到圖（產生器的回應是 base64） */
  dataUrl?: string;
  via: string;
}

/** 用使用者自己的金鑰生圖（OpenAI 相容的 /images/generations）。 */
export async function generateImageWithKey(
  entry: KeyEntry,
  prompt: string,
  size = '1024x1024',
): Promise<ImageGenResult> {
  if (!entry.apiKey) throw new Error(entry.label + ' 還沒填金鑰');
  const guard = withInactivity(undefined, 120000);
  let res: Response;
  try {
    res = await fetch(joinUrl(entry.baseUrl, '/images/generations'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + entry.apiKey,
      },
      body: JSON.stringify({ model: entry.model, prompt, n: 1, size }),
      signal: guard.signal,
    });
  } catch (e) {
    guard.done();
    if (guard.timedOut()) throw timeoutError(entry.label);
    throw e;
  }
  guard.done();
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(entry.label + ' 生圖失敗 ' + res.status + '：' + body.slice(0, 160));
  }
  const data = await res.json();
  const item = data?.data?.[0];
  if (item?.b64_json) {
    return {
      url: 'data:image/png;base64,' + String(item.b64_json),
      dataUrl: 'data:image/png;base64,' + String(item.b64_json),
      via: entry.label,
    };
  }
  if (item?.url) return { url: String(item.url), via: entry.label };
  throw new Error(entry.label + ' 沒有回圖');
}

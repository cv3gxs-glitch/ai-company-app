import type { KeyEntry } from './store';

export type ContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string | ContentPart[];
}

export interface ChatResult {
  text: string;
  model: string;
  /** 這次用掉多少輸出 token（端點有回 usage 就用它，沒有就用串流段數估） */
  tokens?: number;
  seconds?: number;
  /** 每秒幾個 token */
  tps?: number;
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
}

function joinUrl(base: string, path: string): string {
  const b = base.replace(/\/+$/, '');
  return b + path;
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

/** 全部走 OpenAI 相容格式，各家與自訂都能用同一條路。 */
export async function chat(
  entry: KeyEntry,
  messages: ChatMessage[],
  opts: ChatOptions = {},
): Promise<ChatResult> {
  if (!entry.apiKey) throw new Error(entry.label + ' 還沒填金鑰');
  if (!entry.baseUrl) throw new Error(entry.label + ' 還沒填端點位址');
  if (!entry.model) throw new Error(entry.label + ' 還沒填模型名稱');

  const full: ChatMessage[] = [];
  if (opts.systemPrompt) full.push({ role: 'system', content: opts.systemPrompt });
  full.push(...withImages(messages, opts.images ?? []));

  const streaming = !!opts.onDelta;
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
      ...(streaming ? { stream: true, stream_options: { include_usage: true } } : {}),
    }),
    signal: opts.signal,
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
  const text: string = data?.choices?.[0]?.message?.content ?? '';
  if (!text) throw new Error(entry.label + ' 沒有回傳內容');
  const sec = elapsed();
  const tokens = Number(data?.usage?.completion_tokens) || 0;
  return {
    text,
    model: entry.model,
    tokens: tokens || undefined,
    seconds: Math.round(sec * 10) / 10,
    tps: tokens > 0 && sec > 0 ? Math.round((tokens / sec) * 10) / 10 : undefined,
  };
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
  const res = await fetch(joinUrl(entry.baseUrl, '/images/generations'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + entry.apiKey,
    },
    body: JSON.stringify({ model: entry.model, prompt, n: 1, size }),
  });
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

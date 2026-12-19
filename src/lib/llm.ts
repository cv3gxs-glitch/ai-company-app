import type { KeyEntry } from './store';
import { paidIsolatedMessage } from './paidModelCore';
import { classifyVerifyError, recordVerifyOutcome } from './modelVerifyCore';
import { freeEvidenceOf } from './paidModelCore';
import { makeAbortError } from './appError';
import { modelStatsKey, recordModelLatency, recordModelOutcome, recordPerf } from './perf';
import { recordError } from './diagnostics';
import {
  budgetKeyFor,
  estimatePromptTokens,
  parseRetryAfterMs as parseRetryAfterValue,
  recordProviderTokenUsage,
  purposesForModel,
  softCapTokens,
  tpmBudgetFor,
} from './modelRouter';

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
  finishReason?: string;
  /** finish_reason=length：回覆被輸出上限截斷，呼叫端可提示續寫 */
  truncated?: boolean;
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
  /** 推理模型的思考程度（Groq gpt-oss 等支援的模型才用得到） */
  reasoningEffort?: 'low' | 'medium' | 'high';
  /** 等模型時每 60 秒沒有新內容回報一次（讓執行紀錄看得出還在等） */
  onWaitSeconds?: (sec: number) => void;
  /** 任務種類標籤（v0.50.79 失敗學習用）：chat/coding/general/light/probe…；
   * 沒給時推導：寫程式專用模型=coding、帶工具=tool-call、其餘=general */
  taskKind?: string;
  /** 能力探測（v0.50.79）：不進延遲／成功率／效能統計，探測不看速度也不污染路由量測 */
  skipStats?: boolean;
  /** 明確手動允許付費隔離模型（v0.50.88 最後防線）：只有使用者本人明確
   *  要求的路徑才能帶；自動路由/探測/試用一律不帶，帶了 paidIsolated 直接丟錯 */
  allowPaidManual?: boolean;
  /** 用量已由呼叫端預留（平行子任務）：llm 不再重複記 TPM 用量窗 */
  usageReserved?: boolean;
  /** 無新內容逾時（ms，v0.50.98）：大腦呼叫傳 45000，太久沒首字就中止換下一顆；
   * 缺省 116000（一般呼叫維持 2 分鐘） */
  inactivityMs?: number;
}

type LlmError = Error & {
  status?: number;
  retryAfterMs?: number;
  code?: string;
};

function joinUrl(base: string, path: string): string {
  const b = base.replace(/\/+$/, '');
  return b + path;
}

/** 背景時 WebView 會節流 setTimeout，前景服務每秒呼叫一次這個函式幫所有模型請求的逾時計時 */
const inactivityChecks = new Set<() => void>();

export function pumpLlmTimers(): void {
  for (const check of Array.from(inactivityChecks)) check();
}

/** 模型請求的總逾時：太久沒有任何進展就中止，不要讓畫面一直轉圈 */
function withInactivity(
  signal: AbortSignal | undefined,
  ms: number,
  opts?: { hardMs?: number; onSlow?: (sec: number) => void; slowAfterMs?: number },
): {
  signal: AbortSignal;
  touch: () => void;
  done: () => void;
  timedOut: () => boolean;
} {
  const c = new AbortController();
  let timed = false;
  let t: ReturnType<typeof setTimeout> | null = null;
  const startedAt = Date.now();
  let deadline = startedAt + ms;
  const hardDeadline = opts?.hardMs ? startedAt + opts.hardMs : 0;
  let lastProgressAt = startedAt;
  let lastSlowLogAt = startedAt;
  const check = () => {
    if (timed) return;
    const now = Date.now();
    if (now >= deadline || (hardDeadline && now >= hardDeadline)) {
      timed = true;
      c.abort();
      return;
    }
    const slowAfter = opts?.slowAfterMs ?? 60000;
    if (opts?.onSlow && now - lastProgressAt >= slowAfter && now - lastSlowLogAt >= slowAfter) {
      lastSlowLogAt = now;
      opts.onSlow(Math.round((now - lastProgressAt) / 1000));
    }
  };
  const arm = () => {
    if (t) clearTimeout(t);
    deadline = Date.now() + ms;
    t = setTimeout(check, ms);
  };
  const onAbort = () => c.abort();
  if (signal) {
    if (signal.aborted) c.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  arm();
  inactivityChecks.add(check);
  return {
    signal: c.signal,
    touch: () => {
      if (!timed) {
        lastProgressAt = Date.now();
        lastSlowLogAt = lastProgressAt;
        arm();
      }
    },
    done: () => {
      if (t) clearTimeout(t);
      inactivityChecks.delete(check);
      signal?.removeEventListener('abort', onAbort);
    },
    timedOut: () => timed,
  };
}

function timeoutError(label: string): Error {
  return new Error(label + ' 回應逾時（太久沒有新內容），請稍後再試或換一組金鑰');
}

export function contentText(content: ChatMessage['content']): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (part?.type === 'text' && typeof part.text === 'string' ? part.text : ''))
      .join('');
  }
  return '';
}

function withImages(messages: ChatMessage[], images: string[]): ChatMessage[] {
  if (images.length === 0) return messages;
  const out = [...messages];
  for (let i = out.length - 1; i >= 0; i -= 1) {
    if (out[i].role !== 'user') continue;
    const m = out[i];
    const existing: ContentPart[] =
      typeof m.content === 'string'
        ? m.content
          ? [{ type: 'text', text: m.content }]
          : []
        : [...m.content];
    const already = new Set(
      existing.filter((p) => p.type === 'image_url').map((p) => (p as { image_url: { url: string } }).image_url.url),
    );
    for (const url of images) {
      if (!already.has(url)) existing.push({ type: 'image_url', image_url: { url } });
    }
    out[i] = { role: 'user', content: existing };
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
    else if (/^https:\/\//i.test(url)) out.push({ file_data: { file_uri: url } });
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
    ...messages.filter((m) => m.role === 'system').map((m) => contentText(m.content)),
  ]
    .filter((s) => s.trim())
    .join('\n\n');
  const rest = messages.filter((m) => m.role !== 'system');
  const contents = rest.map((m, idx) => {
    const parts: unknown[] = [];
    const text = contentText(m.content);
    if (text) parts.push({ text });
    if (Array.isArray(m.content)) {
      const urls = m.content
        .filter((p) => p?.type === 'image_url')
        .map((p) => (p as { image_url: { url: string } }).image_url.url);
      parts.push(...geminiImages(urls));
    }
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
  // 總時限（v0.50.92）：別名重試共用 300 秒上限，不是一顆 300 秒乘三顆
  const deadline = Date.now() + 300000;
  for (let i = 0; i < models.length; i++) {
    const model = models[i];
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const guard = withInactivity(opts.signal, Math.min(opts.inactivityMs ?? 116000, remaining), { hardMs: remaining, onSlow: opts.onWaitSeconds, slowAfterMs: Math.min(60000, opts.inactivityMs ?? 60000) });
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
      if (guard.timedOut()) { lastErr = timeoutError(entry.label); break; }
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
      const handleLine = (raw: string) => {
        const line = raw.trim();
        if (!line.startsWith('data:')) return;
        const payload = line.slice(5).trim();
        if (!payload) return;
        if (payload === '[DONE]') { done = true; return; }
        try {
          const json = JSON.parse(payload);
          const cand = json?.candidates?.[0];
          const parts = cand?.content?.parts ?? [];
          let gotText = false;
          for (const part of parts) {
            if (part?.thought) continue;
            if (typeof part?.text === 'string' && part.text) {
              text += part.text;
              chunks += 1;
              gotText = true;
            }
          }
          if (gotText) guard.touch();
          if (json?.usageMetadata?.candidatesTokenCount) {
            usage = Number(json.usageMetadata.candidatesTokenCount);
          }
          if (cand?.finishReason) done = true;
          if (text) {
            const sec = elapsed();
            opts.onDelta?.(text, sec > 0 ? Math.round((chunks / sec) * 10) / 10 : 0);
          }
        } catch {
          // 不完整的一段先跳過
        }
      };
      try {
        while (!done) {
          if (opts.signal?.aborted) throw makeAbortError();
          const { value, done: end } = await reader.read();
          if (end) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() ?? '';
          for (const raw of lines) {
            handleLine(raw);
            if (done) break;
          }
        }
        buffer += decoder.decode();
        if (buffer.trim()) handleLine(buffer);
      } finally {
        await reader.cancel().catch(() => undefined);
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
        break;
      }
      throw e;
    } finally {
      guard.done();
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(entry.label + ' 沒有回傳內容');
}

function isGroqEntry(entry: KeyEntry): boolean {
  return (entry.provider || '').toLowerCase() === 'groq' || /api\.groq\.com/i.test(entry.baseUrl || '');
}

function isGroqReasoningModel(entry: KeyEntry): boolean {
  return isGroqEntry(entry) && /(gpt-oss|qwen|muse|deepseek-r1|reasoning)/i.test(entry.model || '');
}

/** 429 冷卻時間：先看 retry-after 標頭，沒有再解析錯誤訊息（Groq 的 try again in Xs） */
function parseRetryAfterMs(res: Response, bodyText = ''): number | undefined {
  return parseRetryAfterValue(res.headers.get('retry-after')) ?? parseRetryAfterValue(bodyText);
}

function reasoningEmptyError(label: string, maxTokens: number, finishReason: string): LlmError {
  const err = new Error(
    `${label}：推理模型把 ${maxTokens} 個輸出 token 用在思考，還沒產生正式回答（finish_reason=${finishReason || 'length'}）`,
  ) as LlmError;
  err.code = 'reasoning_empty';
  return err;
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

  const guard = withInactivity(opts.signal, opts.inactivityMs ?? 116000, { hardMs: 300000, onSlow: opts.onWaitSeconds, slowAfterMs: Math.min(60000, opts.inactivityMs ?? 60000) });
  try {
    const full: ChatMessage[] = [];
    if (opts.systemPrompt) full.push({ role: 'system', content: opts.systemPrompt });
    full.push(...withImages(messages, opts.images ?? []));

    const hasTools = Array.isArray(opts.tools) && opts.tools.length > 0;
    const streaming = !!opts.onDelta && !hasTools;
    const groq = isGroqEntry(entry);
    const groqReasoning = isGroqReasoningModel(entry);
    const cloudflare = entry.provider === 'cloudflare' || /api\.cloudflare\.com/i.test(entry.baseUrl || '');
    const cloudflareReasoning = cloudflare && /openai\/gpt-oss/i.test(entry.model || '');
    // Cohere North Mini Code 是推理模型：思考也算輸出 token，額度太小會只剩 reasoning、沒有正式回答
    const cohereReasoning = /north-mini-code/i.test(entry.model || '');
    const cohereThinkHigh = cohereReasoning && opts.reasoningEffort === 'high';
    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    // Groq 的推理模型（gpt-oss 等）用 max_completion_tokens；額度太小會全花在思考而回傳空的正式內容。
    let body: Record<string, unknown> = {
      model: entry.model,
      messages: full,
      temperature: opts.temperature ?? 0.7,
    };
    if (groq) {
      // Groq 免費 8000 TPM（輸入＋輸出）：max_completion_tokens 也算進去，
      // 以前推理模型最低 16384 會直接爆預算。改夾在軟上限 6000 內：
      // 輸出額度 = 軟上限 − 估計 prompt，短 prompt 給足、長 prompt 自動縮。
      const budget = tpmBudgetFor(entry.provider, entry.baseUrl);
      const estPrompt = estimatePromptTokens(full) + (hasTools ? estimatePromptTokens(JSON.stringify(opts.tools)) : 0);
      const wanted = Math.max(opts.maxTokens ?? 2048, groqReasoning ? 4096 : 0);
      const room = budget ? softCapTokens(budget) - estPrompt : wanted;
      body.max_completion_tokens = Math.max(512, Math.min(wanted, room));
      if (/gpt-oss/i.test(entry.model || '')) {
        body.reasoning_effort = opts.reasoningEffort ?? 'medium';
      }
    } else {
      body.max_tokens = cohereReasoning
        ? cohereThinkHigh
          ? Math.max(opts.maxTokens ?? 2048, 64000)
          : Math.max(opts.maxTokens ?? 2048, 16384)
        : cloudflareReasoning
          ? Math.max(opts.maxTokens ?? 2048, 4096)
          : (opts.maxTokens ?? 2048);
      if (cohereReasoning) {
        // Cohere 相容端點只接受 none（關閉思考）與 high（開啟思考）。預設關閉思考：
        // 長 prompt 下 north-mini-code 會把輸出上限全花在思考，還沒產生正式回答就被截斷。
        body.reasoning_effort = cohereThinkHigh ? 'high' : 'none';
      }
    }
    if (hasTools) {
      body.tools = opts.tools;
      body.tool_choice = 'auto';
    }
    if (streaming) {
      body.stream = true;
      body.stream_options = { include_usage: true };
    }

    // 某些模型不接受部分參數：遇到 400 指出哪個參數有問題就自動拿掉／替換後再試一次
    let res: Response | null = null;
    let lastBodyText = '';
    for (let attempt = 0; attempt < 4; attempt++) {
      if (!opts.usageReserved && tpmBudgetFor(entry.provider, entry.baseUrl)) {
        const est =
          estimatePromptTokens(full) +
          (hasTools ? estimatePromptTokens(JSON.stringify(opts.tools)) : 0);
        recordProviderTokenUsage(
          budgetKeyFor(entry.provider, entry.baseUrl),
          est + Number(body.max_completion_tokens ?? body.max_tokens ?? 0),
        );
      }
      res = await fetch(joinUrl(entry.baseUrl, '/chat/completions'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + entry.apiKey,
        },
        body: JSON.stringify(body),
        signal: guard.signal,
      });
      if (res.ok) break;
      lastBodyText = await res.text().catch(() => '');
      let changed = false;
      if (res.status === 400) {
        const curMax = Number(body.max_completion_tokens ?? body.max_tokens) || 0;
        if (/max_completion_tokens|max_tokens/i.test(lastBodyText) && /maximum|less than|at most|too large|exceeds|must be|per\s*minute|上限/i.test(lastBodyText) && curMax > 4096) {
          body = { ...body };
          const next = Math.max(4096, Math.floor(curMax / 2));
          if ('max_completion_tokens' in body) body.max_completion_tokens = next;
          else body.max_tokens = next;
          changed = true;
        } else if (/temperature/i.test(lastBodyText) && 'temperature' in body) {
          body = { ...body };
          delete body.temperature;
          changed = true;
        } else if (/reasoning_effort/i.test(lastBodyText) && 'reasoning_effort' in body) {
          body = { ...body };
          delete body.reasoning_effort;
          changed = true;
        } else if (/stream_options/i.test(lastBodyText) && 'stream_options' in body) {
          body = { ...body };
          delete body.stream_options;
          changed = true;
        } else if (/max_completion_tokens/i.test(lastBodyText) && 'max_completion_tokens' in body) {
          body = { ...body };
          body.max_tokens = body.max_completion_tokens;
          delete body.max_completion_tokens;
          changed = true;
        }
      }
      if (!changed) break;
    }
    if (!res) throw new Error(entry.label + ' 沒有回應');
    if (!res.ok) {
      const err = new Error(entry.label + ' 回應 ' + res.status + '：' + lastBodyText.slice(0, 400)) as LlmError;
      err.status = res.status;
      err.retryAfterMs = res.status === 429 ? parseRetryAfterMs(res, lastBodyText) : undefined;
      throw err;
    }

    const elapsed = () => ((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0) / 1000;
    const maxSent = Number(body.max_completion_tokens ?? body.max_tokens) || 2048;

    const ctype = (res.headers.get('content-type') || '').toLowerCase();
    if (streaming && ctype.includes('event-stream') && res.body) {
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let text = '';
      let chunks = 0;
      let usageTokens = 0;
      let finishReason = '';
      let reasoningChars = 0;
      let done = false;
      const handleLine = (raw: string) => {
        const line = raw.trim();
        if (!line.startsWith('data:')) return;
        const payload = line.slice(5).trim();
        if (!payload) return;
        if (payload === '[DONE]') { done = true; return; }
        try {
          const json = JSON.parse(payload);
          const choice = json?.choices?.[0];
          const delta = choice?.delta;
          let gotProgress = false;
          if (typeof delta?.reasoning === 'string' && delta.reasoning.length > 0) {
            reasoningChars += delta.reasoning.length;
            gotProgress = true;
          }
          if (typeof delta?.reasoning_content === 'string' && delta.reasoning_content.length > 0) {
            reasoningChars += delta.reasoning_content.length;
            gotProgress = true;
          }
          const deltaText =
            typeof delta?.content === 'string'
              ? delta.content
              : Array.isArray(delta?.content)
                ? delta.content
                    .map((part: { type?: string; text?: string }) =>
                      part?.type === 'text' && typeof part.text === 'string' ? part.text : '',
                    )
                    .join('')
                : '';
          if (deltaText) {
            text += deltaText;
            chunks += 1;
            gotProgress = true;
            const sec = elapsed();
            opts.onDelta?.(text, sec > 0 ? Math.round((chunks / sec) * 10) / 10 : 0);
          }
          if (gotProgress) guard.touch();
          if (choice?.finish_reason) {
            finishReason = String(choice.finish_reason);
            done = true;
          }
          if (json?.usage?.completion_tokens) usageTokens = Number(json.usage.completion_tokens);
        } catch {
          // 不是完整的一段就先跳過
        }
      };
      try {
        while (!done) {
          if (opts.signal?.aborted) throw makeAbortError();
          const { value, done: end } = await reader.read();
          if (end) break;
          buffer += decoder.decode(value, { stream: true });
          const parts = buffer.split('\n');
          buffer = parts.pop() ?? '';
          for (const raw of parts) {
            handleLine(raw);
            if (done) break;
          }
        }
        buffer += decoder.decode();
        if (buffer.trim()) handleLine(buffer);
      } finally {
        await reader.cancel().catch(() => undefined);
      }
      if (!text.trim()) {
        if (finishReason === 'length' || reasoningChars > 0) {
          throw reasoningEmptyError(entry.label, maxSent, finishReason);
        }
        throw new Error(entry.label + ' 沒有回傳內容');
      }
      const sec = elapsed();
      const tokens = usageTokens || chunks;
      return {
        text,
        model: entry.model,
        tokens,
        seconds: Math.round(sec * 10) / 10,
        tps: sec > 0 ? Math.round((tokens / sec) * 10) / 10 : 0,
        finishReason: finishReason || undefined,
        truncated: finishReason === 'length',
      };
    }

    const data = await res.json();
    const choice = data?.choices?.[0] ?? {};
    const msg = choice?.message ?? {};
    const text: string = contentText(msg?.content);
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
    if (!text.trim() && toolCalls.length === 0) {
      const finishReason = String(choice?.finish_reason || '');
      if (
        finishReason === 'length' ||
        (typeof msg?.reasoning === 'string' && msg.reasoning.length > 0) ||
        (typeof msg?.reasoning_content === 'string' && msg.reasoning_content.length > 0)
      ) {
        throw reasoningEmptyError(entry.label, maxSent, finishReason);
      }
      throw new Error(entry.label + ' 沒有回傳內容');
    }
    const sec = elapsed();
    const tokens = Number(data?.usage?.completion_tokens) || 0;
    return {
      text,
      model: entry.model,
      tokens: tokens || undefined,
      seconds: Math.round(sec * 10) / 10,
      tps: tokens > 0 && sec > 0 ? Math.round((tokens / sec) * 10) / 10 : undefined,
      toolCalls: toolCalls.length ? toolCalls : undefined,
      finishReason: String(choice?.finish_reason || '') || undefined,
      truncated: choice?.finish_reason === 'length',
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
  // 最後防線（v0.50.88）：付費隔離模型永遠不自動使用，任何入口漏挑都在這裡擋下
  if (entry.paidIsolated && !opts.allowPaidManual) throw new Error(paidIsolatedMessage(entry));
  const perfStart = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const startedAt = Date.now();
  let succeeded = false;
  let retryAfterMs: number | undefined;
  let lastErrorText = '';
  let lastErrorStatus: number | undefined;
  try {
    const hasTools = Array.isArray(opts.tools) && opts.tools.length > 0;
    const useGeminiNative =
      entry.provider === 'gemini' &&
      entry.baseUrl.includes('generativelanguage.googleapis.com') &&
      !hasTools;
    if (useGeminiNative) {
      try {
        const result = await geminiNative(entry, messages, opts);
        succeeded = true;
        return result;
      } catch (nativeErr) {
        if (opts.signal?.aborted) throw nativeErr;
        if (nativeErr instanceof Error && /逾時/.test(nativeErr.message)) throw nativeErr;
        try {
          const result = await chatCompat(entry, messages, opts);
          succeeded = true;
          return result;
        } catch {
          throw nativeErr;
        }
      }
    }
    const result = await chatCompat(entry, messages, opts);
    succeeded = true;
    return result;
  } catch (e) {
    retryAfterMs = (e as { retryAfterMs?: number })?.retryAfterMs;
    lastErrorText = e instanceof Error ? e.message : String(e);
    lastErrorStatus = (e as { status?: number })?.status;
    // 失敗學習（v0.50.79）：模型失敗帶身分＋任務種類進診斷，夜間歸納注意事項。
    // 探測與使用者取消不記（探測失敗由健康檢查自己處理）。
    if (!opts.skipStats && !opts.signal?.aborted) {
      const tags = purposesForModel(entry.provider, entry.model);
      const task =
        opts.taskKind ??
        (tags.length === 1 && tags[0] === 'coding'
          ? 'coding'
          : Array.isArray(opts.tools) && opts.tools.length > 0
            ? 'tool-call'
            : 'general');
      recordError('llm.chat', e, undefined, {
        provider: entry.provider || '',
        model: entry.model || '',
        task,
      });
    }
    throw e;
  } finally {
    if (!opts.skipStats) {
      const wall = Date.now() - startedAt;
      const ms = typeof performance !== 'undefined' ? performance.now() - perfStart : wall;
      const label = entry.label || entry.model || entry.provider || '';
      recordPerf('模型呼叫', ms, label);
      // 失敗不計延遲（快速出錯不代表快），改記成功率與冷卻給路由評分
      const statsKey = modelStatsKey(entry.provider, entry.model);
      if (succeeded) recordModelLatency(statsKey, ms);
      if (!opts.signal?.aborted) recordModelOutcome(statsKey, succeeded, retryAfterMs);
      // 免費實測驗證學習（v0.50.98）：真實使用成功＝已驗證免費可用；
      // 端點不相容 400／付費牆／金鑰錯誤／無內容逾時持久化，之後路由自動避開
      try {
        if (succeeded && freeEvidenceOf(entry.provider, entry.model) !== 'none') {
          // 實測成功≠免費（v0.50.103）：Pro/高階無免費證據者不標已驗證
          recordVerifyOutcome(entry.provider, entry.model, {
            status: 'verified', latencyMs: Math.round(ms), detail: '真實使用成功，實測可用＋免費證據', source: 'real',
          });
        } else if (!opts.signal?.aborted && lastErrorText) {
          const verdict = classifyVerifyError(lastErrorText, lastErrorStatus);
          if (verdict.status === 'incompatible' || verdict.status === 'paid' || verdict.status === 'auth' || verdict.status === 'timeout') {
            recordVerifyOutcome(entry.provider, entry.model, {
              status: verdict.status, latencyMs: Math.round(ms), detail: verdict.detail + '（真實使用學習）', source: 'real',
            });
          }
        }
      } catch { /* 驗證紀錄寫不進去不擋呼叫 */ }
    }
  }
}

export async function testKey(entry: KeyEntry, opts: { allowPaidManual?: boolean } = {}): Promise<string> {
  const r = await chat(entry, [{ role: 'user', content: '回一個字：好' }], {
    ...opts,
    temperature: 0,
    maxTokens: 64,
    skipStats: true,
    taskKind: 'probe',
  });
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
  opts: { allowPaidManual?: boolean } = {},
): Promise<ImageGenResult> {
  if (entry.paidIsolated && !opts.allowPaidManual) throw new Error(paidIsolatedMessage(entry));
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
    const err = guard.timedOut() ? timeoutError(entry.label) : e;
    recordError('llm.image', err);
    throw err;
  }
  guard.done();
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    const err = new Error(entry.label + ' 生圖失敗 ' + res.status + '：' + body.slice(0, 160));
    recordError('llm.image', err);
    throw err;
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

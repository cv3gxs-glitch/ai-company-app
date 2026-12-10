import type { KeyEntry } from './store';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface ChatResult {
  text: string;
  model: string;
}

function joinUrl(base: string, path: string): string {
  const b = base.replace(/\/+$/, '');
  return b + path;
}

/** 全部走 OpenAI 相容格式，四家與自訂都能用同一條路。 */
export async function chat(
  entry: KeyEntry,
  messages: ChatMessage[],
  signal?: AbortSignal,
): Promise<ChatResult> {
  if (!entry.apiKey) throw new Error(entry.label + ' 還沒填金鑰');
  if (!entry.baseUrl) throw new Error(entry.label + ' 還沒填端點位址');
  if (!entry.model) throw new Error(entry.label + ' 還沒填模型名稱');

  const res = await fetch(joinUrl(entry.baseUrl, '/chat/completions'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + entry.apiKey,
    },
    body: JSON.stringify({
      model: entry.model,
      messages,
      temperature: 0.7,
      max_tokens: 2048,
    }),
    signal,
  });

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(entry.label + ' 回應 ' + res.status + '：' + body.slice(0, 200));
  }

  const data = await res.json();
  const text: string = data?.choices?.[0]?.message?.content ?? '';
  if (!text) throw new Error(entry.label + ' 沒有回傳內容');
  return { text, model: entry.model };
}

export async function testKey(entry: KeyEntry): Promise<string> {
  const r = await chat(entry, [{ role: 'user', content: '回一個字：好' }]);
  return r.text.trim().slice(0, 40);
}

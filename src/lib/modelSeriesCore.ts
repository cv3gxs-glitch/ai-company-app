// 模型系列分組（v0.50.73，使用者規則）：同系列只用最新版，舊版只當備援。
// agnes-image-2.0/2.1/2.5-flash 同系列；agnes-2.5/3.0-flash 同系列；
// pro 與 flash 是不同系列。版本比較含日期版號。純邏輯可測。

export type ModelModality = 'text' | 'image' | 'video' | 'audio' | 'embedding' | 'other';

/** 模態偵測：生圖/生影片/語音/embedding 模型不進文字路由 */
export function modalityForModel(model?: string): ModelModality {
  const m = (model || '').toLowerCase();
  if (!m) return 'text';
  if (/embedding|embed-|rerank/.test(m)) return 'embedding';
  if (/(^|[-_/])(video|veo|sora|wan|kling|runway|pika|luma|seedance|hailuo|vidu)([-_/0-9]|$)|text-to-video|image-to-video/.test(m)) return 'video';
  if (/whisper|tts|text-to-speech|speech|audio|voice|music|suno|udio/.test(m)) return 'audio';
  if (/(^|[-_/])image([-_/0-9]|$)|dall-e|imagen|flux|sdxl|stable-diffusion|midjourney|seedream|nano-banana|gpt-image|text-to-image/.test(m)) return 'image';
  if (/moderation|guard|safety|transcri/.test(m)) return 'other';
  return 'text';
}

function stripOrg(model: string): string {
  let m = model.toLowerCase().trim();
  m = m.replace(/^@cf\//, '');
  // org/model：系列以 model 段為準（openai/gpt-oss-120b → gpt-oss-120b）
  if (m.includes('/')) m = m.split('/').slice(1).join('/');
  return m;
}

/** 版本數字元組：日期優先，其次一般版號；尺寸（70b）不算版號，latest 視為最新 */
export function versionTuple(model?: string): number[] {
  const m = stripOrg(model || '');
  if (/(^|[-_])latest($|[-_])/.test(m)) return [9999];
  const tuple: number[] = [];
  // 日期：2026-05 / 05-2026 / 20260514
  const dateMatch = m.match(/(20\d\d)[-_](\d{1,2})/) || m.match(/(\d{1,2})[-_](20\d\d)/);
  if (dateMatch) {
    const a = Number(dateMatch[1]);
    const b = Number(dateMatch[2]);
    tuple.push(a > 2000 ? a : b, a > 2000 ? b : a);
  } else {
    const compact = m.match(/(20\d\d)(\d\d)(\d\d)/);
    if (compact) tuple.push(Number(compact[1]), Number(compact[2]), Number(compact[3]));
  }
  // 一般版號：-2.5 / -3.0 / v2 / qwen3 / llama-3.3（排除 70b 尺寸與日期已吃掉的）
  const withoutSize = m.replace(/\d+(?:\.\d+)?b\b/g, ' ');
  const nums = withoutSize.match(/\d+(?:\.\d+)*/g) || [];
  for (const n of nums) {
    for (const part of n.split('.')) {
      const v = Number(part);
      if (v >= 2000 && v <= 2099) continue; // 年份已處理
      tuple.push(v);
    }
  }
  return tuple;
}

export function compareVersions(a?: string, b?: string): number {
  const ta = versionTuple(a);
  const tb = versionTuple(b);
  const len = Math.max(ta.length, tb.length);
  for (let i = 0; i < len; i++) {
    const d = (ta[i] ?? 0) - (tb[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

/**
 * 系列鍵：去掉版號/日期，保留等級詞（flash/pro/mini/lite/max…）與尺寸（70b）。
 * agnes-image-2.5-flash → agnes-image-flash；agnes-3.0-pro → agnes-pro；
 * llama-3.3-70b → llama-70b；gemini-2.5-flash-lite → gemini-flash-lite。
 */
export function seriesKey(provider: string | undefined, model?: string): string {
  let m = stripOrg(model || '');
  m = m.replace(/(^|[-_])latest($|[-_])/g, '-');
  m = m.replace(/20\d\d[-_]\d{1,2}([ -_]\d{1,2})?/g, '-');
  m = m.replace(/\d{1,2}[-_]20\d\d/g, '-');
  m = m.replace(/20\d{6}/g, '-');
  // 版號段：-2.5 / -3 / v2 / .5（尺寸 70b 保留）
  m = m.replace(/[-_]v?\d+(?:\.\d+)*(?=$|[-_])/g, (seg) => (/\d+b$/i.test(seg) ? seg : '-'));
  m = m.replace(/[-_]v?\d+(?:\.\d+)+/g, '-');
  // 黏在字母後的版號：qwen3→qwen、llama3→llama、gpt5→gpt（70b 不動）
  m = m.replace(/([a-z])\d+(?=$|[-_])/g, '$1');
  m = m.replace(/[-_]+/g, '-').replace(/^-|-$/g, '');
  // 生圖/生影片系列的 flash 是預設等級（agnes-image-2.0 與 2.5-flash 同系列）
  if (modalityForModel(model) === 'image' || modalityForModel(model) === 'video') {
    m = m.replace(/-flash$/, '');
  }
  const prov = (provider || '').toLowerCase() === 'coherecode' ? 'cohere' : (provider || '').toLowerCase();
  return prov + '|' + m;
}

export interface SeriesSplit<T> {
  newest: T[];
  older: T[];
}

/** 把條目分成每系列最新版與舊版備援（保持原順序，舊版依版本新到舊） */
export function splitSeries<T extends { provider?: string; model?: string }>(entries: T[]): SeriesSplit<T> {
  const groups = new Map<string, T[]>();
  for (const e of entries) {
    if (!e.model?.trim()) continue;
    const key = seriesKey(e.provider, e.model);
    const list = groups.get(key) || [];
    list.push(e);
    groups.set(key, list);
  }
  const newestSet = new Set<T>();
  const older: T[] = [];
  for (const list of groups.values()) {
    if (list.length === 1) {
      newestSet.add(list[0]);
      continue;
    }
    const sorted = [...list].sort((a, b) => compareVersions(b.model, a.model));
    // 同版號多顆（不同金鑰）都算最新，不誤殺
    const top = sorted[0];
    for (const e of sorted) {
      if (compareVersions(e.model, top.model) === 0) newestSet.add(e);
      else older.push(e);
    }
  }
  const newest = entries.filter((e) => !e.model?.trim() || newestSet.has(e));
  older.sort((a, b) => compareVersions(b.model, a.model));
  return { newest, older };
}

export function isOlderVersion<T extends { provider?: string; model?: string }>(
  entry: T,
  all: T[],
): boolean {
  return splitSeries(all).older.includes(entry);
}

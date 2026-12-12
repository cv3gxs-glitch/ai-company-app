// 上網工具：查網路、搜圖、生圖、抓網頁正文。
// 做法照「AI智能公司」插件：DuckDuckGo 的 html／lite 兩版當主力、Google 新聞當後備。
// App 裡一般網頁沒有 CORS 標頭，所以 capacitor.config.ts 打開了 CapacitorHttp，由原生層發請求。

export interface SearchHit {
  title: string;
  snippet: string;
  url: string;
  source?: string;
}

export interface ImageHit {
  thumb: string;
  full: string;
  title: string;
  source: string;
}

export interface WebToolSettings {
  /** 生圖來源：auto＝有金鑰就用金鑰、沒有就用免費服務 */
  imageSource: 'free' | 'key' | 'auto';
  imageKeyId: string;
  searchSource: 'free' | 'key';
  googleKey: string;
  googleCx: string;
}

export const DEFAULT_WEB_SETTINGS: WebToolSettings = {
  imageSource: 'auto',
  imageKeyId: '',
  searchSource: 'free',
  googleKey: '',
  googleCx: '',
};

const UA =
  'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36';

function timeout(ms: number): { signal: AbortSignal; done: () => void } {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), ms);
  return { signal: c.signal, done: () => clearTimeout(t) };
}

function decodeEntities(s: string): string {
  return s
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)));
}

function stripTags(s: string): string {
  return decodeEntities(String(s || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim());
}

function unwrapDdgLink(href: string): string {
  let h = decodeEntities(href).trim();
  if (h.startsWith('//')) h = 'https:' + h;
  const m = /[?&]uddg=([^&]+)/.exec(h);
  if (m) {
    try {
      return decodeURIComponent(m[1]);
    } catch {
      /* 編碼壞掉就回原字串 */
    }
  }
  return h;
}

function parseDdg(html: string, max: number, linkClass: RegExp): SearchHit[] {
  const out: SearchHit[] = [];
  const re = new RegExp('<a\\b([^>]*class=["\']' + linkClass.source + '["\'][^>]*)>([\\s\\S]*?)<\\/a>', 'gi');
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) && out.length < max) {
    const hrefM = /href=["']([^"']+)["']/i.exec(m[1]);
    if (!hrefM) continue;
    const rawHref = hrefM[1];
    const target = unwrapDdgLink(rawHref);
    if (!/^https?:\/\//i.test(target)) continue;
    if (/duckduckgo\.com\/y\.js|ad_provider=|ad_domain=/i.test(rawHref)) continue;
    try {
      if (new URL(target).hostname.endsWith('duckduckgo.com')) continue;
    } catch {
      /* 網址怪掉就跳過 */
    }
    const title = stripTags(m[2]).slice(0, 120);
    if (title.length < 2) continue;
    const rest = html.slice(re.lastIndex, re.lastIndex + 6000);
    const cut = rest.search(new RegExp('<a\\b[^>]*class=["\']' + linkClass.source + '["\']', 'i'));
    const scope = cut >= 0 ? rest.slice(0, cut) : rest;
    const snM = /class=["']result[-_]{0,2}snippet["'][^>]*>([\s\S]*?)<\/(?:a|td)>/i.exec(scope);
    const snippet = snM ? stripTags(snM[1]).slice(0, 300) : '';
    let source = '';
    try {
      source = new URL(target).hostname.replace(/^www\./, '');
    } catch {
      /* 留空 */
    }
    out.push({ title, url: target, snippet, source });
  }
  return out;
}

async function duckSearch(query: string, max: number): Promise<SearchHit[]> {
  const endpoints = [
    { url: 'https://html.duckduckgo.com/html/?q=' + encodeURIComponent(query) + '&kl=tw-tzh', cls: /result__a/ },
    { url: 'https://lite.duckduckgo.com/lite/?q=' + encodeURIComponent(query) + '&kl=tw-tzh', cls: /result-link/ },
  ];
  for (const ep of endpoints) {
    const { signal, done } = timeout(15000);
    try {
      const res = await fetch(ep.url, {
        signal,
        headers: { 'User-Agent': UA, Accept: 'text/html', 'Accept-Language': 'zh-TW,zh;q=0.9,en;q=0.8' },
      });
      if (!res.ok) continue;
      const hits = parseDdg(await res.text(), max, ep.cls);
      if (hits.length > 0) return hits;
    } catch {
      /* 換下一版 */
    } finally {
      done();
    }
  }
  return [];
}

async function googleNews(query: string, max: number): Promise<SearchHit[]> {
  const { signal, done } = timeout(15000);
  try {
    const url =
      'https://news.google.com/rss/search?q=' + encodeURIComponent(query) + '&hl=zh-TW&gl=TW&ceid=TW:zh-Hant';
    const res = await fetch(url, { signal, headers: { 'User-Agent': UA } });
    if (!res.ok) return [];
    const xml = await res.text();
    const items = xml.split('<item>').slice(1, max + 1);
    return items.map((it) => {
      const title = stripTags((/<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/.exec(it) ?? [])[1] ?? '');
      const link = ((/<link>([\s\S]*?)<\/link>/.exec(it) ?? [])[1] ?? '').trim();
      const date = ((/<pubDate>([\s\S]*?)<\/pubDate>/.exec(it) ?? [])[1] ?? '').trim();
      return { title, url: link, snippet: date, source: 'Google 新聞' };
    }).filter((h) => h.title && h.url);
  } catch {
    return [];
  } finally {
    done();
  }
}

async function googleCse(q: string, key: string, cx: string, max: number, images = false): Promise<SearchHit[]> {
  const { signal, done } = timeout(15000);
  try {
    const url =
      'https://www.googleapis.com/customsearch/v1?key=' + encodeURIComponent(key) +
      '&cx=' + encodeURIComponent(cx) + '&num=' + max + (images ? '&searchType=image' : '') +
      '&q=' + encodeURIComponent(q);
    const res = await fetch(url, { signal });
    if (!res.ok) return [];
    const data = await res.json();
    const items = Array.isArray(data?.items) ? data.items : [];
    return items.map((it: any) => ({
      title: String(it.title || ''),
      snippet: String(it.snippet || ''),
      url: String(it.link || ''),
      source: String(it.displayLink || 'Google'),
    }));
  } catch {
    return [];
  } finally {
    done();
  }
}

/** 查網路：Google CSE（有金鑰）→ DuckDuckGo → Google 新聞，三條依序試。 */
export async function webSearch(q: string, settings: WebToolSettings, max = 5): Promise<SearchHit[]> {
  const query = q.trim();
  if (!query) return [];
  if (settings.searchSource === 'key' && settings.googleKey && settings.googleCx) {
    const r = await googleCse(query, settings.googleKey, settings.googleCx, max);
    if (r.length > 0) return r;
  }
  const ddg = await duckSearch(query, max);
  if (ddg.length > 0) return ddg;
  return googleNews(query, max);
}

/** 把幾筆結果的正文抓下來，讓模型真的讀得到內容（不是只看摘要）。 */
export async function enrichHits(hits: SearchHit[], perPage = 900, howMany = 3): Promise<SearchHit[]> {
  const out: SearchHit[] = [];
  for (let i = 0; i < hits.length; i += 1) {
    const h = hits[i];
    if (i < howMany) {
      const text = await fetchPageText(h.url, perPage);
      out.push(text ? { ...h, snippet: (h.snippet ? h.snippet + ' ' : '') + text } : h);
    } else {
      out.push(h);
    }
  }
  return out;
}

/** DuckDuckGo 圖片：先拿 vqd 權杖，再打 i.js。 */
export async function imageSearch(q: string, settings: WebToolSettings): Promise<ImageHit[]> {
  const query = q.trim();
  if (!query) return [];

  if (settings.searchSource === 'key' && settings.googleKey && settings.googleCx) {
    const hits = await googleCse(query, settings.googleKey, settings.googleCx, 20, true);
    if (hits.length > 0) {
      return hits.map((h) => ({ thumb: h.url, full: h.url, title: h.title, source: 'Google' }));
    }
  }

  const { signal, done } = timeout(15000);
  try {
    const landing = await fetch('https://duckduckgo.com/?q=' + encodeURIComponent(query) + '&iax=images&ia=images', {
      signal,
      headers: { 'User-Agent': UA, Accept: 'text/html' },
    });
    const html = await landing.text();
    const vqd =
      (/vqd=["']?([-\d]+)["']?/.exec(html) ?? [])[1] ||
      (/vqd=([\d-]+)&/.exec(html) ?? [])[1] ||
      '';
    if (!vqd) return [];
    const res = await fetch(
      'https://duckduckgo.com/i.js?l=wt-wt&o=json&q=' + encodeURIComponent(query) + '&vqd=' + encodeURIComponent(vqd) + '&f=,,,&p=1',
      { signal, headers: { 'User-Agent': UA, Accept: 'application/json', Referer: 'https://duckduckgo.com/' } },
    );
    if (!res.ok) return [];
    const data = await res.json();
    const rows = Array.isArray(data?.results) ? data.results : [];
    return rows
      .filter((r: any) => r?.thumbnail && r?.image)
      .slice(0, 24)
      .map((r: any) => ({
        thumb: String(r.thumbnail),
        full: String(r.image),
        title: String(r.title || ''),
        source: String(r.source || ''),
      }));
  } catch {
    return [];
  } finally {
    done();
  }
}

/** 只用來讀公開頁面的正文（給查網路補充內容用）。 */
export async function fetchPageText(url: string, maxChars = 1500): Promise<string> {
  const { signal, done } = timeout(12000);
  try {
    const res = await fetch(url, { signal, headers: { 'User-Agent': UA } });
    if (!res.ok) return '';
    const html = await res.text();
    const text = decodeEntities(
      html
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<nav[\s\S]*?<\/nav>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim(),
    );
    return text.slice(0, maxChars);
  } catch {
    return '';
  } finally {
    done();
  }
}

// ---- 生圖 ----

export interface GeneratedImage {
  url: string;
  via: string;
}

const AGNES_URL = 'https://apihub.agnes-ai.com/v1/images/generations';
const AGNES_MODEL = 'agnes-image-2.5-flash';
const GEMINI_IMAGE_MODEL = 'gemini-2.5-flash-image';

async function agnesImage(key: string, prompt: string, ratio?: string): Promise<GeneratedImage> {
  const { signal, done } = timeout(60000);
  try {
    const body: Record<string, unknown> = {
      model: AGNES_MODEL,
      prompt,
      extra_body: { response_format: 'b64_json' },
    };
    if (ratio) body.ratio = ratio;
    else body.size = '1K';
    const res = await fetch(AGNES_URL, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    });
    if (!res.ok) {
      const t = await res.text().catch(() => '');
      throw new Error('Agnes 生圖失敗 ' + res.status + '：' + t.slice(0, 140));
    }
    const data = await res.json();
    const raw = data?.data?.[0]?.b64_json || data?.data?.[0]?.url;
    if (!raw) throw new Error('Agnes 沒有回圖');
    const url = String(raw).startsWith('http') ? String(raw) : 'data:image/png;base64,' + String(raw);
    return { url, via: 'Agnes' };
  } finally {
    done();
  }
}

async function geminiImage(key: string, prompt: string, ratio?: string): Promise<GeneratedImage> {
  const { signal, done } = timeout(60000);
  try {
    const url =
      'https://generativelanguage.googleapis.com/v1beta/models/' + GEMINI_IMAGE_MODEL + ':generateContent?key=' + encodeURIComponent(key);
    const gen: Record<string, unknown> = { responseModalities: ['IMAGE', 'TEXT'] };
    if (ratio) gen.imageConfig = { aspectRatio: ratio };
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: gen }),
      signal,
    });
    if (!res.ok) {
      const t = await res.text().catch(() => '');
      throw new Error('Gemini 生圖失敗 ' + res.status + '：' + t.slice(0, 140));
    }
    const data = await res.json();
    const parts = data?.candidates?.[0]?.content?.parts ?? [];
    for (const p of parts) {
      if (p?.inlineData?.data) {
        const mime = p.inlineData.mimeType || 'image/png';
        return { url: 'data:' + mime + ';base64,' + p.inlineData.data, via: 'Gemini' };
      }
    }
    throw new Error('Gemini 沒有回圖');
  } finally {
    done();
  }
}

/** 免金鑰生圖：Pollinations，直接吃網址。 */
export function freeImageUrl(prompt: string, size = 1024): string {
  const seed = Math.floor(Math.random() * 1_000_000);
  return (
    'https://image.pollinations.ai/prompt/' + encodeURIComponent(prompt) +
    '?width=' + size + '&height=' + size + '&nologo=true&seed=' + seed
  );
}

export async function checkFreeImage(url: string): Promise<boolean> {
  const { signal, done } = timeout(45000);
  try {
    const res = await fetch(url, { signal });
    return res.ok;
  } catch {
    return false;
  } finally {
    done();
  }
}

/**
 * 生圖：Agnes（使用者金鑰）→ Gemini（使用者金鑰）→ Pollinations（免費）。
 * 使用者選「用我的金鑰」時失敗會直接報錯，不會偷偷換掉畫質。
 */
export async function generateImage(
  prompt: string,
  opts: { provider: 'agnes' | 'gemini' | 'other' | 'none'; key: string; ratio?: string },
): Promise<GeneratedImage> {
  if (opts.provider === 'agnes' && opts.key) return agnesImage(opts.key, prompt, opts.ratio);
  if (opts.provider === 'gemini' && opts.key) return geminiImage(opts.key, prompt, opts.ratio);

  if (opts.key && opts.provider === 'other') {
    // 其他家走 OpenAI 相容的 /images/generations
    throw new Error('這組金鑰沒有生圖端點，請改用 Agnes 或 Gemini');
  }

  const url = freeImageUrl(prompt);
  const ok = await checkFreeImage(url);
  if (!ok) throw new Error('免費生圖服務現在很忙，等一下再試，或到設定填 Agnes／Gemini 金鑰');
  return { url, via: '免費服務' };
}

// ---- 生影片 ----
// Agnes 的影片模型是非同步的：先建立任務，再輪詢到完成，最後拿 mp4 網址。
// 用使用者自己的 Agnes 金鑰，跟生圖同一組。

export interface GeneratedVideo {
  url: string;
  via: string;
  seconds: number;
}

const AGNES_VIDEO_CREATE = 'https://apihub.agnes-ai.com/v1/videos';
const AGNES_VIDEO_POLL = 'https://apihub.agnes-ai.com/agnesapi';
const AGNES_VIDEO_MODEL = 'agnes-video-2.5';

export async function generateVideo(
  prompt: string,
  opts: { key: string; seconds?: number; size?: string; aspect?: string; onStage?: (s: string) => void },
): Promise<GeneratedVideo> {
  const key = (opts.key || '').trim();
  if (!key) throw new Error('生影片要用 Agnes 金鑰，請先到設定填一組 Agnes 金鑰');
  const seconds = Math.min(12, Math.max(4, Math.round(opts.seconds ?? 5)));
  const body: Record<string, unknown> = {
    model: AGNES_VIDEO_MODEL,
    prompt,
    mode: 'text',
    seconds: String(seconds),
    size: opts.size ?? '720P',
    aspect_ratio: opts.aspect ?? '16:9',
  };
  opts.onStage?.('影片任務送出中…');
  const { signal, done } = timeout(90000);
  let videoId = '';
  let lastUrl = '';
  try {
    const res = await fetch(AGNES_VIDEO_CREATE, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    });
    if (!res.ok) {
      const t = await res.text().catch(() => '');
      throw new Error('影片任務建立失敗 ' + res.status + '：' + t.slice(0, 160));
    }
    const data = await res.json();
    videoId = String(data?.video_id || data?.id || '');
    lastUrl = String(data?.url || '');
    if (data?.status === 'completed' && lastUrl) return { url: lastUrl, via: 'Agnes', seconds };
    if (!videoId) throw new Error('影片任務沒有回編號，請再試一次');
  } finally {
    done();
  }

  // 輪詢：每 3 秒問一次，最多等 8 分鐘（長片與尖峰時段會久一點）
  const deadline = Date.now() + 8 * 60 * 1000;
  let tick = 0;
  while (Date.now() < deadline) {
    tick += 1;
    opts.onStage?.(`影片生成中…（第 ${tick} 次確認，約 1～3 分鐘）`);
    await new Promise((r) => setTimeout(r, 3000));
    const ctl = timeout(20000);
    try {
      const q =
        AGNES_VIDEO_POLL +
        '?video_id=' + encodeURIComponent(videoId) +
        '&model_name=' + encodeURIComponent(AGNES_VIDEO_MODEL);
      const res = await fetch(q, {
        headers: { Authorization: 'Bearer ' + key, Accept: 'application/json' },
        signal: ctl.signal,
      });
      if (!res.ok) {
        if (res.status === 429 || res.status >= 500) continue;
        const t = await res.text().catch(() => '');
        throw new Error('影片進度查詢失敗 ' + res.status + '：' + t.slice(0, 140));
      }
      const data = await res.json();
      const status = String(data?.status || '');
      const url = String(data?.url || '');
      if (status === 'completed' && url) return { url, via: 'Agnes', seconds };
      if (status === 'failed') {
        throw new Error('影片生成失敗：' + String(data?.error || data?.message || '模型沒有回原因，請換個描述再試'));
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (/^影片(生成|進度)/.test(msg)) throw e;
      // 網路暫時斷一下就繼續等
    } finally {
      ctl.done();
    }
  }
  throw new Error('影片等超過 8 分鐘還沒好，請稍後再試一次');
}

// 三個上網工具：生圖、搜圖、查網路。
// 每個都有「免金鑰」與「金鑰」兩條路，設定頁可切；金鑰那條失敗會自動退回免金鑰。

export interface SearchHit {
  title: string;
  snippet: string;
  url: string;
}

export interface ImageHit {
  thumb: string;
  full: string;
  title: string;
  source: string;
  /** Openverse 需要標示授權 */
  license?: string;
}

export interface WebToolSettings {
  /** 生圖來源：free＝Pollinations（免金鑰）、key＝用使用者的金鑰 */
  imageSource: 'free' | 'key';
  /** 哪一組金鑰用來生圖（KeyEntry.id） */
  imageKeyId: string;
  /** 搜尋來源：free＝Wikipedia／DuckDuckGo（免金鑰）、key＝Google 自訂搜尋 */
  searchSource: 'free' | 'key';
  googleKey: string;
  googleCx: string;
}

export const DEFAULT_WEB_SETTINGS: WebToolSettings = {
  imageSource: 'free',
  imageKeyId: '',
  searchSource: 'free',
  googleKey: '',
  googleCx: '',
};

function withTimeout(ms: number): { signal: AbortSignal; done: () => void } {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), ms);
  return { signal: c.signal, done: () => clearTimeout(t) };
}

/** 免金鑰生圖：Pollinations 直接吃網址，回傳就是圖片。 */
export function freeImageUrl(prompt: string, size = 1024): string {
  const seed = Math.floor(Math.random() * 1_000_000);
  return (
    'https://image.pollinations.ai/prompt/' +
    encodeURIComponent(prompt) +
    '?width=' + size + '&height=' + size + '&nologo=true&seed=' + seed
  );
}

async function ddgInstant(q: string): Promise<SearchHit[]> {
  const { signal, done } = withTimeout(12000);
  try {
    const url =
      'https://api.duckduckgo.com/?q=' + encodeURIComponent(q) + '&format=json&no_html=1&skip_disambig=1';
    const res = await fetch(url, { signal });
    if (!res.ok) return [];
    const data = await res.json();
    const hits: SearchHit[] = [];
    if (data?.AbstractText) {
      hits.push({
        title: String(data.Heading || q),
        snippet: String(data.AbstractText),
        url: String(data.AbstractURL || ''),
      });
    }
    const related = Array.isArray(data?.RelatedTopics) ? data.RelatedTopics : [];
    for (const r of related) {
      const first = r?.Topics?.[0] ?? r;
      if (first?.Text && first?.FirstURL && hits.length < 6) {
        hits.push({ title: String(first.Text).slice(0, 60), snippet: String(first.Text), url: String(first.FirstURL) });
      }
    }
    return hits;
  } catch {
    return [];
  } finally {
    done();
  }
}

async function wikipediaSearch(q: string): Promise<SearchHit[]> {
  const langs = ['zh', 'en'];
  for (const lang of langs) {
    const { signal, done } = withTimeout(12000);
    try {
      const url =
        'https://' + lang + '.wikipedia.org/w/api.php?action=query&list=search&srsearch=' +
        encodeURIComponent(q) +
        '&format=json&origin=*&srlimit=5';
      const res = await fetch(url, { signal });
      if (!res.ok) continue;
      const data = await res.json();
      const rows = data?.query?.search ?? [];
      const hits: SearchHit[] = [];
      for (const row of rows) {
        hits.push({
          title: String(row.title),
          snippet: String(row.snippet || '').replace(/<[^>]+>/g, ''),
          url:
            'https://' + lang + '.wikipedia.org/wiki/' + encodeURIComponent(String(row.title).replace(/ /g, '_')),
        });
      }
      if (hits.length > 0) return hits;
    } catch {
      // 換下一個語言再試
    } finally {
      done();
    }
  }
  return [];
}

/** 有金鑰就走 Google 自訂搜尋，沒有或失敗就退回免金鑰那條。 */
async function googleSearch(q: string, key: string, cx: string): Promise<SearchHit[]> {
  const { signal, done } = withTimeout(12000);
  try {
    const url =
      'https://www.googleapis.com/customsearch/v1?key=' + encodeURIComponent(key) +
      '&cx=' + encodeURIComponent(cx) + '&num=8&q=' + encodeURIComponent(q);
    const res = await fetch(url, { signal });
    if (!res.ok) return [];
    const data = await res.json();
    const items = Array.isArray(data?.items) ? data.items : [];
    return items.map((it: any) => ({
      title: String(it.title || ''),
      snippet: String(it.snippet || ''),
      url: String(it.link || ''),
    }));
  } catch {
    return [];
  } finally {
    done();
  }
}

export async function webSearch(q: string, settings: WebToolSettings): Promise<SearchHit[]> {
  if (settings.searchSource === 'key' && settings.googleKey && settings.googleCx) {
    const r = await googleSearch(q, settings.googleKey, settings.googleCx);
    if (r.length > 0) return r;
  }
  const [ddg, wiki] = await Promise.all([ddgInstant(q), wikipediaSearch(q)]);
  const seen = new Set<string>();
  const out: SearchHit[] = [];
  for (const hit of [...ddg, ...wiki]) {
    if (!hit.url || seen.has(hit.url)) continue;
    seen.add(hit.url);
    out.push(hit);
    if (out.length >= 5) break;
  }
  return out;
}

async function openverseImages(q: string): Promise<ImageHit[]> {
  const { signal, done } = withTimeout(15000);
  try {
    const url = 'https://api.openverse.org/v1/images/?q=' + encodeURIComponent(q) + '&page_size=20';
    const res = await fetch(url, { signal });
    if (!res.ok) return [];
    const data = await res.json();
    const rows = Array.isArray(data?.results) ? data.results : [];
    return rows
      .filter((r: any) => r?.thumbnail && r?.url)
      .map((r: any) => ({
        thumb: String(r.thumbnail),
        full: String(r.url),
        title: String(r.title || ''),
        source: String(r.source || 'Openverse'),
        license: String(r.license || ''),
      }));
  } catch {
    return [];
  } finally {
    done();
  }
}

async function commonsImages(q: string): Promise<ImageHit[]> {
  const { signal, done } = withTimeout(15000);
  try {
    const url =
      'https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrsearch=' +
      encodeURIComponent(q) +
      '&gsrnamespace=6&gsrlimit=20&prop=imageinfo&iiprop=url&iiurlwidth=400&format=json&origin=*';
    const res = await fetch(url, { signal });
    if (!res.ok) return [];
    const data = await res.json();
    const pages = data?.query?.pages ?? {};
    const out: ImageHit[] = [];
    for (const key of Object.keys(pages)) {
      const p = pages[key];
      const info = p?.imageinfo?.[0];
      if (!info?.url) continue;
      out.push({
        thumb: String(info.thumburl || info.url),
        full: String(info.url),
        title: String(p.title || '').replace(/^File:/, ''),
        source: 'Wikimedia Commons',
      });
    }
    return out;
  } catch {
    return [];
  } finally {
    done();
  }
}

/** 搜圖：有 Google 金鑰時先試 Google 圖片，其餘走 Openverse ＋ Wikimedia。 */
export async function imageSearch(q: string, settings: WebToolSettings): Promise<ImageHit[]> {
  if (settings.searchSource === 'key' && settings.googleKey && settings.googleCx) {
    const { signal, done } = withTimeout(15000);
    try {
      const url =
        'https://www.googleapis.com/customsearch/v1?key=' + encodeURIComponent(settings.googleKey) +
        '&cx=' + encodeURIComponent(settings.googleCx) + '&searchType=image&num=20&q=' + encodeURIComponent(q);
      const res = await fetch(url, { signal });
      if (res.ok) {
        const data = await res.json();
        const items = Array.isArray(data?.items) ? data.items : [];
        if (items.length > 0) {
          return items.map((it: any) => ({
            thumb: String(it.image?.thumbnailLink || it.link || ''),
            full: String(it.link || ''),
            title: String(it.title || ''),
            source: String(it.displayLink || 'Google'),
          }));
        }
      }
    } catch {
      // 退回免金鑰
    } finally {
      done();
    }
  }
  const [open, commons] = await Promise.all([openverseImages(q), commonsImages(q)]);
  const seen = new Set<string>();
  const out: ImageHit[] = [];
  for (const hit of [...open, ...commons]) {
    if (!hit.full || seen.has(hit.full)) continue;
    seen.add(hit.full);
    out.push(hit);
    if (out.length >= 24) break;
  }
  return out;
}

/** 把一段網頁內容抓成純文字（給「查網路」用）。只抓得到公開頁面。 */
export async function fetchPageText(url: string, maxChars = 1200): Promise<string> {
  const { signal, done } = withTimeout(15000);
  try {
    const res = await fetch(url, { signal });
    if (!res.ok) return '';
    const html = await res.text();
    const text = html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/\s+/g, ' ')
      .trim();
    return text.slice(0, maxChars);
  } catch {
    return '';
  } finally {
    done();
  }
}

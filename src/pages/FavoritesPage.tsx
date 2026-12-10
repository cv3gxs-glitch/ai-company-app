import { useEffect, useState } from 'react';
import {
  addFavorite,
  loadFavorites,
  removeFavorite,
  type Favorite,
} from '../lib/favorites';
import { fetchPageText } from '../lib/web';

export default function FavoritesPage() {
  const [items, setItems] = useState<Favorite[]>([]);
  const [q, setQ] = useState('');
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [url, setUrl] = useState('');
  const [tags, setTags] = useState('');
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');
  const [open, setOpen] = useState(false);

  async function refresh() {
    setItems(await loadFavorites(true));
  }

  useEffect(() => {
    void refresh();
  }, []);

  const shown = q.trim()
    ? items.filter((f) =>
        (f.title + f.body + f.tags.join(' ') + f.url).toLowerCase().includes(q.trim().toLowerCase()),
      )
    : items;

  async function save() {
    const t = title.trim();
    if (!t && !body.trim()) {
      setErr('至少給一個標題或內容');
      return;
    }
    await addFavorite({
      title: t || body.slice(0, 20),
      body: body.trim(),
      url: url.trim(),
      tags: tags
        .split(/[,，\s]+/)
        .map((s) => s.trim())
        .filter(Boolean),
    });
    setTitle('');
    setBody('');
    setUrl('');
    setTags('');
    setErr('');
    setOpen(false);
    await refresh();
  }

  async function grabUrl() {
    const u = url.trim();
    if (!u) return;
    setBusy('fetch');
    setErr('');
    try {
      const text = await fetchPageText(u, 4000);
      if (!text) throw new Error('這個網址抓不到內容（可能擋外連），可以自己複製貼進內容欄');
      setBody(text);
      if (!title.trim()) setTitle(u.replace(/^https?:\/\//, '').slice(0, 40));
    } catch (e) {
      setErr(e instanceof Error ? e.message : '抓不到這個網址');
    } finally {
      setBusy('');
    }
  }

  return (
    <div className="page">
      <div className="card">
        <h3>收藏庫</h3>
        <p className="muted">
          存進來的資料，之後每次提問都會自動比對，相關的會被引用進答案（答案下面會標引用了哪幾筆）。全部留在這台手機。
        </p>
        <div className="row" style={{ marginTop: 10 }}>
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="搜尋收藏" />
          <button className="primary" onClick={() => setOpen(!open)}>
            {open ? '收起' : '＋ 新增'}
          </button>
        </div>
      </div>

      {open ? (
        <div className="card">
          <label>標題</label>
          <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="例：2026 投資備忘" />
          <label style={{ marginTop: 8 }}>網址（選填）</label>
          <div className="row">
            <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://…" />
            <button className="ghost small" disabled={busy === 'fetch'} onClick={() => void grabUrl()}>
              {busy === 'fetch' ? '抓取中…' : '抓內容'}
            </button>
          </div>
          <label style={{ marginTop: 8 }}>內容</label>
          <textarea value={body} onChange={(e) => setBody(e.target.value)} placeholder="貼上要留著的內容" />
          <label style={{ marginTop: 8 }}>標籤（用逗號或空白分開）</label>
          <input value={tags} onChange={(e) => setTags(e.target.value)} placeholder="例：投資 台股 ETF" />
          {err ? <div className="err" style={{ marginTop: 8 }}>{err}</div> : null}
          <div className="row" style={{ marginTop: 10 }}>
            <button className="primary" onClick={() => void save()}>
              存進收藏
            </button>
          </div>
        </div>
      ) : null}

      {shown.length === 0 ? (
        <div className="empty">{items.length === 0 ? '還沒有收藏。看到好資料就存進來，之後問問題會自動用到。' : '找不到符合的收藏。'}</div>
      ) : null}

      {shown.map((f) => (
        <div className="card" key={f.id}>
          <div className="row">
            <div className="grow">
              <div style={{ fontWeight: 600 }}>{f.title}</div>
              <div className="muted">
                {new Date(f.at).toLocaleDateString('zh-TW')}
                {f.tags.length > 0 ? ' · ' + f.tags.join('、') : ''}
              </div>
            </div>
            <button className="ghost small" onClick={() => void removeFavorite(f.id).then(refresh)}>
              刪除
            </button>
          </div>
          {f.url ? <div className="muted link">{f.url}</div> : null}
          {f.body ? <div className="fav-body">{f.body.slice(0, 400)}{f.body.length > 400 ? '…' : ''}</div> : null}
        </div>
      ))}
    </div>
  );
}

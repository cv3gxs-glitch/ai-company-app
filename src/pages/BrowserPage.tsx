import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { isNative } from '../lib/native';
import { copyText, saveImage } from '../lib/save';
import { readImageDataUrl } from '../lib/image';
import { generateImage } from '../lib/web';
import {
  SITES,
  WebAI,
  type ProgressEvent,
  type ResultEvent,
  type SiteState,
  type WebSite,
} from '../lib/webai';
import type { AppSettings, KeyEntry } from '../lib/store';

type AnswerState = 'idle' | 'running' | 'sent' | 'done' | 'error';
type SendMode = 'all' | 'single';

interface Answer {
  state: AnswerState;
  text: string;
  note: string;
}

interface Round {
  id: string;
  q: string;
  answers: Record<WebSite, Answer>;
}

interface Picture {
  id: string;
  prompt: string;
  url: string;
  via: string;
}

interface Props {
  keys: KeyEntry[];
  settings: AppSettings;
}

const STORE_KEY = 'ai_company_browser_v1';

function blank(): Answer {
  return { state: 'idle', text: '', note: '' };
}

function blankAnswers(): Record<WebSite, Answer> {
  return { chatgpt: blank(), gemini: blank(), deepseek: blank() };
}

function loadSaved(): { rounds: Round[]; pictures: Picture[] } {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (!raw) return { rounds: [], pictures: [] };
    const o = JSON.parse(raw) as { rounds?: Round[]; pictures?: Picture[] };
    return { rounds: Array.isArray(o.rounds) ? o.rounds : [], pictures: Array.isArray(o.pictures) ? o.pictures : [] };
  } catch {
    return { rounds: [], pictures: [] };
  }
}

export default function BrowserPage({ keys, settings }: Props) {
  const [site, setSite] = useState<WebSite>('chatgpt');
  const [rounds, setRounds] = useState<Round[]>(() => loadSaved().rounds);
  const [pictures, setPictures] = useState<Picture[]>(() => loadSaved().pictures);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [notice, setNotice] = useState('');
  const [toolsOpen, setToolsOpen] = useState(false);
  const [mode, setMode] = useState<SendMode>('all');
  const [plusOpen, setPlusOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [siteStates, setSiteStates] = useState<Record<string, SiteState> | null>(null);
  const [attach, setAttach] = useState<{ name: string; preview: string; base64: string } | null>(null);
  const [genBusy, setGenBusy] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);

  const bottomRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const touchY = useRef(0);
  const swiped = useRef(false);

  // ---- 存檔 ----
  useEffect(() => {
    try {
      localStorage.setItem(
        STORE_KEY,
        JSON.stringify({ rounds: rounds.slice(-40), pictures: pictures.slice(-20) }),
      );
    } catch {
      /* 存不下就算了 */
    }
  }, [rounds, pictures]);

  // ---- 原生事件 ----
  useEffect(() => {
    if (!isNative()) return;
    let pa: { remove: () => void } | null = null;
    let rb: { remove: () => void } | null = null;
    let ui: { remove: () => void } | null = null;

    void (async () => {
      pa = await WebAI.addListener('progress', (d: ProgressEvent) => {
        setRounds((prev) =>
          prev.map((r) => {
            if (r.id !== d.requestId) return r;
            const cur = r.answers[d.site];
            return {
              ...r,
              answers: {
                ...r.answers,
                [d.site]: {
                  state: d.state,
                  text: cur.text,
                  note: d.state === 'error' ? d.message || '沒有完成' : '',
                },
              },
            };
          }),
        );
      });
      rb = await WebAI.addListener('result', (d: ResultEvent) => {
        setRounds((prev) =>
          prev.map((r) =>
            r.id === d.requestId
              ? { ...r, answers: { ...r.answers, [d.site]: { state: 'done', text: d.text, note: '' } } }
              : r,
          ),
        );
      });
      ui = await WebAI.addListener('ui', () => undefined);
      for (const s of SITES) {
        void WebAI.prepare({ site: s.id }).catch(() => undefined);
      }
    })();

    return () => {
      pa?.remove();
      rb?.remove();
      ui?.remove();
    };
  }, []);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [rounds.length, site]);

  const activeSite = useMemo(() => SITES.find((s) => s.id === site) ?? SITES[0], [site]);
  const imageKey = useMemo(
    () => keys.find((k) => k.id === settings.imageKeyId) ?? keys.find((k) => k.apiKey) ?? null,
    [keys, settings.imageKeyId],
  );

  function onBarTouchStart(e: React.TouchEvent) {
    touchY.current = e.touches[0]?.clientY ?? 0;
    swiped.current = false;
  }

  function onBarTouchEnd(e: React.TouchEvent) {
    const dy = (e.changedTouches[0]?.clientY ?? touchY.current) - touchY.current;
    if (dy < -24) {
      swiped.current = true;
      setToolsOpen(true);
    } else if (dy > 24) {
      swiped.current = true;
      setToolsOpen(false);
    }
  }

  function onHandleClick() {
    if (swiped.current) {
      swiped.current = false;
      return;
    }
    setToolsOpen((v) => !v);
  }

  async function send() {
    const text = input.trim();
    if (!text || busy) return;
    if (!isNative()) {
      setErr('三個網路 AI 是網頁版視窗，要裝到手機上才打得開。');
      return;
    }
    const id = 'r' + Date.now();
    const only = mode === 'single' ? site : '';
    const targets: WebSite[] = only ? [only as WebSite] : SITES.map((s) => s.id);

    const answers = blankAnswers();
    for (const s of SITES) answers[s.id] = { state: 'idle', text: '', note: '' };
    for (const t of targets) answers[t] = { state: 'running', text: '', note: '' };

    setRounds((prev) => [...prev, { id, q: text, answers }]);
    setInput('');
    setErr('');
    setNotice('');
    setBusy(true);
    try {
      await WebAI.ask({ text, requestId: id, only });
      if (attach) {
        void WebAI.clearAttachment().catch(() => undefined);
        setAttach(null);
      }
      setNotice(targets.length > 1 ? '三家都送出去了。' : '已送給 ' + activeSite.name + '。');
      setTimeout(() => setNotice(''), 2500);
    } catch (e) {
      setErr(e instanceof Error ? e.message : '送不出去');
    } finally {
      setBusy(false);
    }
  }

  async function openSite(target: WebSite) {
    if (!isNative()) {
      setErr('要裝到手機上才打得開。');
      return;
    }
    try {
      await WebAI.show({ site: target });
    } catch (e) {
      setErr(e instanceof Error ? e.message : '打不開這個網站');
    }
  }

  async function openSettings() {
    setPlusOpen(false);
    setSettingsOpen(true);
    if (!isNative()) return;
    try {
      const r = await WebAI.state();
      setSiteStates(r.sites);
    } catch {
      setSiteStates(null);
    }
  }

  async function doLogout() {
    if (!isNative()) return;
    try {
      await WebAI.logout();
      setSiteStates(null);
      setNotice('三家的登入都清掉了，重新按「開啟」登入。');
    } catch (e) {
      setErr(e instanceof Error ? e.message : '清不掉');
    }
  }

  async function pickFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    setPlusOpen(false);
    if (!file) return;
    try {
      const dataUrl = await readImageDataUrl(file, 1400, 0.9);
      const b64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
      const name = file.name || 'image.jpg';
      if (isNative()) {
        await WebAI.setAttachment({ name, base64: b64 });
      }
      setAttach({ name, preview: dataUrl, base64: b64 });
      setNotice('已附上 ' + name + '，發送時會一起給網站。');
    } catch (e2) {
      setErr(e2 instanceof Error ? e2.message : '讀不到這個檔案');
    }
  }

  async function removeAttach() {
    setAttach(null);
    if (isNative()) void WebAI.clearAttachment().catch(() => undefined);
  }

  async function generatePicture() {
    const p = input.trim();
    setPlusOpen(false);
    if (!p) {
      setErr('先在下面打一句你想生的畫面，再按「生成圖片」。');
      return;
    }
    setGenBusy(true);
    setErr('');
    try {
      const useKey = settings.imageSource !== 'free' && imageKey;
      const provider = !useKey
        ? 'none'
        : imageKey.provider === 'agnes'
          ? 'agnes'
          : imageKey.provider === 'gemini'
            ? 'gemini'
            : 'other';
      const r = await generateImage(p, { provider, key: useKey ? imageKey.apiKey : '' });
      setPictures((prev) => [...prev, { id: 'p' + Date.now(), prompt: p, url: r.url, via: r.via }]);
      setInput('');
    } catch (e) {
      setErr(e instanceof Error ? e.message : '生圖失敗');
    } finally {
      setGenBusy(false);
    }
  }

  function deleteRound(id: string) {
    setRounds((prev) => prev.filter((r) => r.id !== id));
  }

  async function onCopy(text: string) {
    try {
      await copyText(text);
      setNotice('已複製');
      setTimeout(() => setNotice(''), 1500);
    } catch {
      setErr('複製失敗，長按文字自己選取');
    }
  }

  const running = rounds.filter(
    (r) => r.answers[site].state === 'running' || r.answers[site].state === 'sent',
  ).length;

  return (
    <div className="chat-wrap">
      <div className="sites">
        {SITES.map((s) => {
          const st = rounds.length ? rounds[rounds.length - 1].answers[s.id].state : 'idle';
          return (
            <button
              key={s.id}
              className={'site' + (site === s.id ? ' active' : '')}
              onClick={() => setSite(s.id)}
            >
              <span className={'dot ' + st} />
              {s.name}
            </button>
          );
        })}
      </div>

      <div className="thread">
        {rounds.length === 0 && pictures.length === 0 ? (
          <div className="card guide">
            <h3>三個網路 AI，一次問完</h3>
            <p className="muted">
              第一次使用：按下面的「開啟 {activeSite.name}」在視窗裡登入一次，另外兩家也各做一次。
              之後打一句話按「發送」，同一句會同時給三家；回來後點上面的分頁切換看三家的回答。
            </p>
            <p className="muted">工具列最右邊可以切成「單次發送」，就只送目前這個分頁這一家。</p>
          </div>
        ) : null}

        {pictures.map((p) => (
          <div className="msg ai" key={p.id}>
            <img src={p.url} alt={p.prompt} className="pic" />
            <div className="cite">「{p.prompt}」· {p.via}</div>
            <div className="msg-actions">
              <button onClick={() => void saveImage(p.url).catch(() => setErr('存不下來'))}>⬇ 下載</button>
              <button onClick={() => setPictures((prev) => prev.filter((x) => x.id !== p.id))}>✕ 刪除</button>
            </div>
          </div>
        ))}

        {rounds.map((r) => {
          const a = r.answers[site];
          return (
            <Fragment key={r.id}>
              <div className="msg user">{r.q}</div>
              {a.state === 'idle' ? null : a.state === 'running' ? (
                <div className="msg ai muted">正在輸入…</div>
              ) : a.state === 'sent' ? (
                <div className="msg ai muted">已送出，等 {activeSite.name} 回答…</div>
              ) : a.state === 'done' ? (
                <div className="msg ai">
                  <div className="msg-text">{a.text}</div>
                  <div className="msg-actions">
                    <button onClick={() => void onCopy(a.text)}>⧉ 複製</button>
                    <button onClick={() => void openSite(site)}>▣ 開啟對話</button>
                    <button onClick={() => deleteRound(r.id)}>✕ 刪除</button>
                  </div>
                </div>
              ) : (
                <div className="msg ai">
                  <div className="err">{a.note || '這一家沒有完成'}</div>
                  <div className="msg-actions">
                    <button onClick={() => void openSite(site)}>▣ 開啟自己看</button>
                    <button onClick={() => deleteRound(r.id)}>✕ 刪除</button>
                  </div>
                </div>
              )}
            </Fragment>
          );
        })}

        {running > 0 ? <div className="muted center">還有 {running} 家在跑，可以先切分頁看別家。</div> : null}
        {notice ? <div className="muted center">{notice}</div> : null}
        {err ? <div className="err">{err}</div> : null}
        <div ref={bottomRef} />
      </div>

      {settingsOpen ? (
        <div className="card panel-sheet">
          <div className="row">
            <div className="grow" style={{ fontWeight: 600 }}>設定</div>
            <button className="ghost small" onClick={() => setSettingsOpen(false)}>收起</button>
          </div>
          <div className="muted" style={{ marginTop: 6 }}>
            三家網站的登入狀態。顯示「未登入」就按「開啟」進去登入一次。
          </div>
          {SITES.map((s) => {
            const st = siteStates?.[s.id];
            return (
              <div className="row site-row" key={s.id}>
                <div className="grow">
                  <div>{s.name}</div>
                  <div className="muted">
                    {st ? (st.loggedIn ? '已登入' : '未登入或登入頁') + (st.ready ? '' : ' · 載入中') : s.home}
                  </div>
                </div>
                <button className="ghost small" onClick={() => void openSite(s.id)}>開啟</button>
                <button
                  className="ghost small"
                  onClick={() => void WebAI.reset({ site: s.id }).catch(() => undefined)}
                >
                  重新載入
                </button>
              </div>
            );
          })}
          <div className="row" style={{ marginTop: 10 }}>
            <button className="danger small" onClick={() => void doLogout()}>清除三家登入</button>
          </div>
        </div>
      ) : null}

      {confirmClear ? (
        <div className="card confirm">
          <div>要清掉這個頁面的紀錄嗎？三家網站裡的對話不會被刪。</div>
          <div className="row" style={{ marginTop: 8 }}>
            <button
              className="danger"
              onClick={() => {
                setRounds([]);
                setPictures([]);
                setConfirmClear(false);
              }}
            >
              清除
            </button>
            <button className="ghost" onClick={() => setConfirmClear(false)}>取消</button>
          </div>
        </div>
      ) : null}

      {attach ? (
        <div className="pending">
          <div className="pending-item">
            <img src={attach.preview} alt="待送出" />
            <button onClick={() => void removeAttach()}>✕</button>
          </div>
          <div className="muted" style={{ alignSelf: 'center' }}>{attach.name}</div>
        </div>
      ) : null}

      {plusOpen ? (
        <div className="card plus-menu">
          <button className="plus-item" onClick={() => void generatePicture()}>
            <span className="plus-ico">🖼</span>
            <span>
              生成圖片
              <em>{genBusy ? '生成中…' : '用下面打的那句當提示詞'}</em>
            </span>
          </button>
          <button
            className="plus-item"
            onClick={() => {
              setPlusOpen(false);
              setNotice('生影片要接上地端模型才能用，這版還不行。');
              setTimeout(() => setNotice(''), 3000);
            }}
          >
            <span className="plus-ico">🎬</span>
            <span>
              生成影片
              <em>尚未支援</em>
            </span>
          </button>
          <button className="plus-item" onClick={() => fileRef.current?.click()}>
            <span className="plus-ico">📎</span>
            <span>
              附加檔案
              <em>照片或檔案，發送時一起給網站</em>
            </span>
          </button>
        </div>
      ) : null}

      <div className="composer">
        {toolsOpen ? (
          <div className="tools" onTouchStart={onBarTouchStart} onTouchEnd={onBarTouchEnd}>
            <button className="tool" onClick={() => void openSite(site)}>
              ▣ 開啟 {activeSite.name}
            </button>
            <button className="tool" onClick={() => void openSettings()}>⚙ 設定</button>
            <button
              className="tool"
              disabled={rounds.length === 0 && pictures.length === 0}
              onClick={() => setConfirmClear(true)}
            >
              🗑 清除
            </button>
            <button
              className={'tool' + (mode === 'single' ? ' on' : '')}
              onClick={() => setMode(mode === 'single' ? 'all' : 'single')}
            >
              {mode === 'single' ? '單次發送' : '全部發送'}
            </button>
          </div>
        ) : null}
        <div className="tools-handle" onTouchStart={onBarTouchStart} onTouchEnd={onBarTouchEnd} onClick={onHandleClick} />
        <div className="row">
          <button
            className="plus-btn"
            onClick={() => setPlusOpen((v) => !v)}
            aria-label="更多功能"
          >
            ＋
          </button>
          <textarea
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder={mode === 'single' ? '打一句話，送給 ' + activeSite.name : '打一句話，一次送給三家…'}
            rows={1}
          />
          <button className="primary" onClick={() => void send()} disabled={busy}>
            {busy ? '發送中…' : '發送'}
          </button>
        </div>
      </div>

      <input
        ref={fileRef}
        type="file"
        accept="image/*"
        style={{ display: 'none' }}
        onChange={(e) => void pickFile(e)}
      />
    </div>
  );
}

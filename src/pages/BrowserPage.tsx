import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { isNative } from '../lib/native';
import { t, useLocale } from '../lib/i18n';
import { copyText, saveImage } from '../lib/save';
import { Markdown } from '../components/Markdown';
import { useStickToBottom } from '../lib/useStickToBottom';
import { isImageFile, readFileDataUrl, readImageDataUrl } from '../lib/image';
import {
  SITES,
  WebAI,
  type HistoryItem,
  type ProgressEvent,
  type ResultEvent,
  type SiteState,
  type WebSite,
} from '../lib/webai';
import { useDragOrder } from '../lib/useDragOrder';

type AnswerState = 'idle' | 'running' | 'sent' | 'done' | 'error';
type SendMode = 'all' | 'single';

interface Answer {
  state: AnswerState;
  text: string;
  note: string;
  images?: string[];
  /** 圖片在網頁裡的原始網址：可以拿來存「原尺寸」的檔 */
  imageUrls?: string[];
}

interface Round {
  id: string;
  q: string;
  /** 這一句是不是在叫它生圖（生圖的結果只顯示圖，不顯示底下那串文字） */
  image?: boolean;
  answers: Record<WebSite, Answer>;
}

/** 句子是不是在叫 AI 生圖（跟原生端同一套判斷，前端只用來決定卡片顯示） */
function looksLikeImageText(t: string): boolean {
  const s = t.toLowerCase();
  if (
    /生成圖片|生成一張|產生圖片|產生一張|畫一張|畫一幅|畫個|幫我畫|幫我生成|繪製|插畫|生圖|來一張圖|做一張圖|設計一張|generate an image|create an image|draw an image|draw me|make an image|make a picture|image of|picture of|imagine/.test(
      s,
    )
  ) {
    return true;
  }
  const subject = /圖|海報|貼圖|桌布|照片|image|picture|drawing/.test(s);
  const action = /生成|畫|做|設計|給我|來一張|generate|draw|make|create/.test(s);
  return subject && action;
}

const STORE_KEY = 'ai_company_browser_v1';

function blank(): Answer {
  return { state: 'idle', text: '', note: '' };
}

function blankAnswers(): Record<WebSite, Answer> {
  return { chatgpt: blank(), gemini: blank() };
}

function loadSaved(): Round[] {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (!raw) return [];
    const o = JSON.parse(raw) as { rounds?: Round[] };
    if (!Array.isArray(o.rounds)) return [];
    // 分頁換過（DeepSeek、Meta AI 都拿掉了）：舊分頁的答案直接丟掉，缺的補成空白
    return o.rounds.map((r) => ({
      ...r,
      answers: {
        chatgpt: r.answers?.chatgpt ?? blank(),
        gemini: r.answers?.gemini ?? blank(),
      },
    }));
  } catch {
    return [];
  }
}

export default function BrowserPage() {
  const locale = useLocale();
  void locale;
  const [site, setSite] = useState<WebSite>('chatgpt');
  const [rounds, setRounds] = useState<Round[]>(() => loadSaved());
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [notice, setNotice] = useState('');
  const [toolsOpen, setToolsOpen] = useState(false);
  const browserToolsDrag = useDragOrder('browser_tools', ['history', 'site', 'settings', 'clear', 'mode']);
  // 預設單次發送：只送目前這一家
  const [mode, setMode] = useState<SendMode>('single');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [siteStates, setSiteStates] = useState<Record<string, SiteState> | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const [plusOpen, setPlusOpen] = useState(false);
  const [attach, setAttach] = useState<{ name: string; preview: string; isImage: boolean } | null>(
    null,
  );
  // 紀錄：這家網站自己的對話清單
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyItems, setHistoryItems] = useState<HistoryItem[]>([]);

  const bottomRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const touchY = useRef(0);
  const swiped = useRef(false);

  useEffect(() => {
    try {
      // 圖片只是這次開著能看：base64 存進手機的暫存會很快爆掉，整個列表都會變慢
      const slim = rounds.slice(-40).map((r) => ({
        ...r,
        answers: {
          chatgpt: { ...r.answers.chatgpt, images: undefined },
          gemini: { ...r.answers.gemini, images: undefined },
        },
      }));
      localStorage.setItem(STORE_KEY, JSON.stringify({ rounds: slim }));
    } catch {
      /* 存不下就算了 */
    }
  }, [rounds]);

  // 工具列跟對話頁一樣會自己收起：4 秒沒動就收，碰畫面或打字重新計時。
  // 正在等網站回話時先不收，免得使用者想看進度又找不到。
  useEffect(() => {
    if (!toolsOpen || busy) return;
    let timer = window.setTimeout(() => setToolsOpen(false), 4000);
    const wake = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => setToolsOpen(false), 4000);
    };
    document.addEventListener('touchstart', wake, { passive: true });
    document.addEventListener('focusin', wake);
    document.addEventListener('input', wake);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('touchstart', wake);
      document.removeEventListener('focusin', wake);
      document.removeEventListener('input', wake);
    };
  }, [toolsOpen, busy]);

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
                // 只換狀態，已收到的文字、圖片、原始網址都要留著。
                // 結果與「完成」是兩個事件，整筆重組會把剛收到的圖蓋掉。
                [d.site]: {
                  ...cur,
                  state: d.state,
                  note: d.state === 'error' ? d.message || t('br_not_done') : cur.note,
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
              ? {
                  ...r,
                  answers: {
                    ...r.answers,
                    [d.site]: {
                      state: 'done',
                      text: d.text,
                      note: d.note ?? '',
                      images: d.images ?? [],
                      imageUrls: d.imageUrls ?? [],
                    },
                  },
                }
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

  // 答案長出來（或送出的站台變了）就往下跟；往上看舊對話時會停住
  useStickToBottom(
    bottomRef,
    useMemo(
      () =>
        site +
        '|' +
        rounds
          .map(
            (r) =>
              r.id +
              ':' +
              SITES.map((s) => (r.answers[s.id]?.state ?? '') + (r.answers[s.id]?.text.length ?? 0)).join(','),
          )
          .join(';'),
      [rounds, site],
    ),
  );

  // 面板一打開就把畫面推到最底，不然對話滿的時候面板會藏在下面看不到
  useEffect(() => {
    if (settingsOpen || plusOpen) {
      const t = setTimeout(() => {
        bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
      }, 80);
      return () => clearTimeout(t);
    }
    return undefined;
  }, [settingsOpen, plusOpen]);

  const activeSite = useMemo(() => SITES.find((s) => s.id === site) ?? SITES[0], [site]);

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

  async function runAsk(
    text: string,
    only: WebSite | '',
    opts?: { forceSingle?: boolean; image?: boolean },
  ) {
    if (!isNative()) {
      setErr(t('br_phone_only'));
      return;
    }
    const id = 'r' + Date.now();
    const single = opts?.forceSingle ? (only || site) : only;
    const targets: WebSite[] = single ? [single] : SITES.map((s) => s.id);
    const answers = blankAnswers();
    for (const t of targets) answers[t] = { state: 'running', text: '', note: '' };
    const image = Boolean(opts?.image) || looksLikeImageText(text);

    setRounds((prev) => [...prev, { id, q: text, image, answers }]);
    setErr('');
    setNotice('');
    setBusy(true);
    try {
      await WebAI.ask({
        text,
        requestId: id,
        only: single,
        forceSingle: opts?.forceSingle,
        image,
      });
      if (attach) {
        void WebAI.clearAttachment().catch(() => undefined);
        setAttach(null);
      }
      const nameOf = SITES.find((s) => s.id === single)?.name ?? '';
      setNotice(targets.length > 1 ? t('br_sent_all') : t('br_sent_one', { n: nameOf }));
      setTimeout(() => setNotice(''), 2500);
    } catch (e) {
      setErr(e instanceof Error ? e.message : t('br_send_fail'));
    } finally {
      setBusy(false);
    }
  }

  async function send() {
    const text = input.trim();
    if (!text || busy) return;
    // 有附檔案時只能送當下這一家：附件是那家網站自己的上傳功能
    const only: WebSite | '' = mode === 'single' || attach ? site : '';
    setInput('');
    await runAsk(text, only);
  }

  /** ＋ 裡的生成圖片：當成一句話交給目前這家網站，用網站自己的能力做，只送這一家 */
  async function askImage() {
    const p = input.trim();
    setPlusOpen(false);
    if (!p) {
      setErr(t('br_gen_need'));
      return;
    }
    setInput('');
    setMode('single');
    await runAsk('請幫我生成一張圖片：' + p, site, { forceSingle: true, image: true });
  }


  async function pickFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    setPlusOpen(false);
    if (!file) return;
    // 檔案內容要整包塞進網頁，太大會拖垮 App
    if (file.size > 8 * 1024 * 1024) {
      setErr(t('br_file_big', { s: (file.size / 1048576).toFixed(1) }));
      return;
    }
    try {
      const img = isImageFile(file);
      const dataUrl = img ? await readImageDataUrl(file, 1400, 0.9) : await readFileDataUrl(file);
      const b64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
      const name = img
        ? (file.name || 'image').replace(/\.[^.]+$/, '') + '.jpg'
        : file.name || 'file';
      const mime = img ? 'image/jpeg' : file.type || 'application/octet-stream';
      if (isNative()) await WebAI.setAttachment({ name, base64: b64, mime });
      setAttach({ name, preview: img ? dataUrl : '', isImage: img });
      setMode('single');
      setNotice(t('br_attached', { n: activeSite.name }));
      setTimeout(() => setNotice(''), 3000);
    } catch (e2) {
      setErr(e2 instanceof Error ? e2.message : t('br_file_fail'));
    }
  }

  async function removeAttach() {
    setAttach(null);
    if (isNative()) void WebAI.clearAttachment().catch(() => undefined);
  }

  async function openSite(target: WebSite) {
    if (!isNative()) {
      setErr(t('br_open_phone'));
      return;
    }
    try {
      await WebAI.show({ site: target });
    } catch (e) {
      setErr(e instanceof Error ? e.message : t('br_open_fail'));
    }
  }

  /** 按「紀錄」：讀這家網站自己的對話清單 */
  async function openHistory() {
    if (!isNative()) {
      setErr(t('br_history_phone'));
      return;
    }
    setHistoryOpen(true);
    setHistoryLoading(true);
    setHistoryItems([]);
    try {
      const r = await WebAI.history({ site });
      setHistoryItems(r.items ?? []);
    } catch {
      setHistoryItems([]);
    } finally {
      setHistoryLoading(false);
    }
  }

  /** 點清單裡的某一段：切過去，接著問的話會留在那段對話裡 */
  async function pickConversation(it: HistoryItem) {
    setHistoryOpen(false);
    try {
      await WebAI.openConversation({ site, url: it.h });
      setNotice(t('br_switched', { n: it.t }));
      setTimeout(() => setNotice(''), 4000);
    } catch (e) {
      setErr(e instanceof Error ? e.message : t('br_switch_fail'));
    }
  }

  async function openSettings() {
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
      setNotice(t('br_logout_done'));
    } catch (e) {
      setErr(e instanceof Error ? e.message : t('br_clear_fail'));
    }
  }

  function deleteRound(id: string) {
    setRounds((prev) => prev.filter((r) => r.id !== id));
  }

  /**
   * 存原尺寸的圖。
   * 一般網址就自己抓；blob 那種網址抓不到，改成直接從網頁把畫面上那張畫下來存。
   */
  async function saveOriginal(siteId: WebSite, url: string, roundId: string) {
    setErr('');
    if (!url) {
      setErr(t('br_no_orig'));
      return;
    }
    try {
      const ts = Number(roundId.slice(1)) || Date.now();
      const name = 'ai-image-' + new Date(ts).getTime();
      // 一律交給原生端判斷：一般網址直接抓原檔，頁面內的暫存圖就從頁面分塊搬回來
      await WebAI.savePage({ site: siteId, url, name });
      setNotice(t('br_save_start'));
      setTimeout(() => setNotice(''), 3000);
    } catch (e) {
      setErr(e instanceof Error ? e.message : t('br_no_orig'));
    }
  }

  async function onSaveImage(url: string) {
    setErr('');
    try {
      const r = await saveImage(url);
      setNotice(r.where);
      setTimeout(() => setNotice(''), 2500);
    } catch (e) {
      setErr(e instanceof Error ? e.message : t('save_failed'));
    }
  }

  async function onCopy(text: string) {
    try {
      await copyText(text);
      setNotice(t('copied'));
      setTimeout(() => setNotice(''), 1500);
    } catch {
      setErr(t('copy_failed'));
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
        {rounds.map((r) => {
          const a = r.answers[site];
          // 這一句沒送給這一家，就整輪不顯示（不然切到別家會看到不屬於它的對話）
          if (a.state === 'idle') return null;
          return (
            <Fragment key={r.id}>
              <div className="msg user">{r.q}</div>
              {a.state === 'running' ? (
                <div className="msg ai muted">{t('br_typing')}</div>
              ) : a.state === 'sent' ? (
                <div className="msg ai muted">{t('br_waiting', { n: activeSite.name })}</div>
              ) : a.state === 'done' ? (
                <div className="msg ai">
                  {a.images && a.images.length ? (
                    <div className="msg-images">
                      {a.images.map((src, i) => (
                        <div className="msg-image" key={i}>
                          <img className="msg-img" src={src} alt="" />
                          <button className="imgbtn" onClick={() => void onSaveImage(src)}>
                            {t('download_img')}
                          </button>
                        </div>
                      ))}
                    </div>
                  ) : null}
                  {/* 生圖的結果只給圖；網站自己加的那幾句說明不要 */}
                  {a.text && !(r.image && a.images && a.images.length > 0) ? (
                    <div className="msg-text md">
                      <Markdown text={a.text} />
                    </div>
                  ) : null}
                  {!a.text && (!a.images || a.images.length === 0) ? (
                    <div className="muted">{t('br_no_content')}</div>
                  ) : null}
                  {a.note ? (
                    <div className="muted" style={{ fontSize: 12, marginTop: 6 }}>
                      {a.note}
                    </div>
                  ) : null}
                  <div className="msg-actions">
                    <button onClick={() => void onCopy(a.text)}>{t('copy_msg')}</button>
                    {a.images && a.images.length > 0 ? (
                      <button onClick={() => void saveOriginal(site, a.imageUrls?.[0] ?? '', r.id)}>
                        {t('br_save_orig')}
                      </button>
                    ) : null}
                    <button onClick={() => void openSite(site)}>{t('br_open_chat')}</button>
                    <button onClick={() => deleteRound(r.id)}>{t('delete_msg')}</button>
                  </div>
                </div>
              ) : (
                <div className="msg ai">
                  <div className="err">{a.note || t('br_failed_one')}</div>
                  <div className="msg-actions">
                    <button onClick={() => void openSite(site)}>{t('br_open_self')}</button>
                    <button onClick={() => deleteRound(r.id)}>{t('delete_msg')}</button>
                  </div>
                </div>
              )}
            </Fragment>
          );
        })}

        {running > 0 ? (
          <div className="muted center">
            {mode === 'single'
              ? t('br_running_one', { n: running, m: activeSite.name })
              : t('br_running_all', { n: running })}
          </div>
        ) : null}
        {notice ? <div className="muted center">{notice}</div> : null}
        {err ? <div className="err">{err}</div> : null}
      </div>

      {/* 選單放在底部輸入區裡面，才會往上長、不會被它自己蓋住 */}
      <div className="composer">
      {settingsOpen ? (
        <div className="card panel-sheet">
          <div className="row">
            <div className="grow" style={{ fontWeight: 600 }}>{t('settings_btn')}</div>
            <button className="ghost small" onClick={() => setSettingsOpen(false)}>{t('collapse')}</button>
          </div>
          <div className="muted" style={{ marginTop: 6 }}>
            {t('br_login_hint')}
          </div>
          {SITES.map((s) => {
            const st = siteStates?.[s.id];
            return (
              <div className="row site-row" key={s.id}>
                <div className="grow">
                  <div>{s.name}</div>
                  <div className="muted">
                    {st ? (st.loggedIn ? t('br_logged_in') : t('br_not_logged')) + (st.ready ? '' : ' · ' + t('br_loading')) : s.home}
                  </div>
                </div>
                <button className="ghost small" onClick={() => void openSite(s.id)}>{t('br_open')}</button>
                <button
                  className="ghost small"
                  onClick={() => void WebAI.reset({ site: s.id }).catch(() => undefined)}
                >
                  {t('br_reload')}
                </button>
              </div>
            );
          })}
          <div className="row" style={{ marginTop: 10 }}>
            <button className="danger small" onClick={() => void doLogout()}>{t('br_logout')}</button>
          </div>
        </div>
      ) : null}

      {confirmClear ? (
        <div className="card confirm">
          <div>{t('br_clear_page_confirm')}</div>
          <div className="row" style={{ marginTop: 8 }}>
            <button
              className="danger"
              onClick={() => {
                setRounds([]);
                setConfirmClear(false);
              }}
            >
              {t('clear')}
            </button>
            <button className="ghost" onClick={() => setConfirmClear(false)}>{t('cancel')}</button>
          </div>
        </div>
      ) : null}

      {attach ? (
        <div className="pending">
          <div className="pending-item">
            {attach.isImage ? (
              <img src={attach.preview} alt="待送出" />
            ) : (
              <span className="pending-file">📄</span>
            )}
            <button onClick={() => void removeAttach()}>✕</button>
          </div>
          <div className="muted" style={{ alignSelf: 'center' }}>{attach.name}</div>
        </div>
      ) : null}

      {plusOpen ? (
        <div className="card plus-menu">
          <button className="plus-item" onClick={() => void askImage()}>
            <span className="plus-ico">🖼</span>
            <span>
              {t('br_gen_image')}
              <em>{t('br_gen_hint', { n: activeSite.name })}</em>
            </span>
          </button>
          <button className="plus-item" onClick={() => fileRef.current?.click()}>
            <span className="plus-ico">📎</span>
            <span>
              {t('br_attach')}
              <em>{t('br_attach_hint', { n: activeSite.name })}</em>
            </span>
          </button>
        </div>
      ) : null}

        {toolsOpen ? (
          <div
            className={'tools' + browserToolsDrag.dragClass}
            {...browserToolsDrag.bind}
            onTouchStart={onBarTouchStart}
            onTouchEnd={onBarTouchEnd}
          >
            <button
              className="tool txt"
              data-drag-id="history"
              style={browserToolsDrag.styleFor('history')}
              onClick={() => void openHistory()}
            >
              {t('br_history')}
            </button>
            <button
              className="tool txt"
              data-drag-id="site"
              style={browserToolsDrag.styleFor('site')}
              onClick={() => void openSite(site)}
            >
              {t('br_open_site', { n: activeSite.name })}
            </button>
            <button
              className="tool txt"
              data-drag-id="settings"
              style={browserToolsDrag.styleFor('settings')}
              onClick={() => void openSettings()}
            >
              ⚙ {t('settings_btn')}
            </button>
            <button
              className="tool txt"
              data-drag-id="clear"
              style={browserToolsDrag.styleFor('clear')}
              disabled={rounds.length === 0}
              onClick={() => setConfirmClear(true)}
            >
              {t('clear_chat')}
            </button>
            <button
              className={'tool txt' + (mode === 'single' ? ' on' : '')}
              data-drag-id="mode"
              style={browserToolsDrag.styleFor('mode')}
              onClick={() => setMode(mode === 'single' ? 'all' : 'single')}
            >
              {mode === 'single' ? t('br_mode_single') : t('br_mode_all')}
            </button>
          </div>
        ) : null}
        <div className="tools-handle" onTouchStart={onBarTouchStart} onTouchEnd={onBarTouchEnd} onClick={onHandleClick} />
        <div className="row">
          <button className="plus-btn" onClick={() => setPlusOpen((v) => !v)} aria-label={t('br_more')}>
            ＋
          </button>
          <textarea
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder={mode === 'single' ? t('br_ph_single', { n: activeSite.name }) : t('br_ph_all')}
            rows={1}
          />
          <button className="primary" onClick={() => void send()} disabled={busy}>
            {busy ? t('br_sending') : t('br_send')}
          </button>
        </div>
      </div>

      {historyOpen ? (
        <div className="lightbox" onClick={() => setHistoryOpen(false)}>
          <div className="lightbox-box history-box" onClick={(e) => e.stopPropagation()}>
            <div className="row">
              <div className="grow" style={{ fontWeight: 600 }}>
                {t('br_history_title', { n: activeSite.name })}
              </div>
              <button className="ghost small" onClick={() => setHistoryOpen(false)}>
                關閉
              </button>
            </div>
            <div className="muted" style={{ marginTop: 4 }}>
              {t('br_history_hint')}
            </div>
            <div className="history-list">
              {historyLoading ? <div className="muted">{t('br_reading')}</div> : null}
              {!historyLoading && historyItems.length === 0 ? (
                <div className="muted">
                  {t('br_history_empty', { n: activeSite.name })}
                </div>
              ) : null}
              {historyItems.map((it, i) => (
                <button
                  key={i}
                  className="history-item"
                  onClick={() => void pickConversation(it)}
                >
                  <span className="history-title">{it.t}</span>
                </button>
              ))}
            </div>
          </div>
        </div>
      ) : null}

      {/* 這個錨點放在整頁最末端：面板（＋、設定、清除）出現時才不會被底部輸入框蓋住 */}
      <div ref={bottomRef} />

      <input
        ref={fileRef}
        type="file"
        accept="image/*,.pdf,.txt,.md,.csv,.tsv,.json,.xml,.html,.rtf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.mp3,.wav,.m4a,.aac,.ogg,.flac,.mp4,.mov,.webm,.mkv,.avi"
        style={{ display: 'none' }}
        onChange={(e) => void pickFile(e)}
      />
    </div>
  );
}

import { Fragment, useEffect, useRef, useState } from 'react';
import { isNative } from '../lib/native';
import {
  SITES,
  WebAI,
  type ProgressEvent,
  type ResultEvent,
  type WebSite,
} from '../lib/webai';

type AnswerState = 'idle' | 'running' | 'sent' | 'done' | 'error';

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

function blank(): Answer {
  return { state: 'idle', text: '', note: '' };
}

function blankAnswers(): Record<WebSite, Answer> {
  return { chatgpt: blank(), gemini: blank(), deepseek: blank() };
}

export default function BrowserPage() {
  const [site, setSite] = useState<WebSite>('chatgpt');
  const [rounds, setRounds] = useState<Round[]>([]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [notice, setNotice] = useState('');
  const [confirmClear, setConfirmClear] = useState(false);
  const bottomRef = useRef<HTMLDivElement>(null);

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
              ? {
                  ...r,
                  answers: {
                    ...r.answers,
                    [d.site]: { state: 'done', text: d.text, note: '' },
                  },
                }
              : r,
          ),
        );
      });
      ui = await WebAI.addListener('ui', () => {
        /* 使用者按了「完成」收起視窗，這裡不用做事 */
      });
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

  const activeSite = SITES.find((s) => s.id === site) ?? SITES[0];

  async function send() {
    const text = input.trim();
    if (!text || busy) return;
    if (!isNative()) {
      setErr('三個網路 AI 是網頁版視窗，要裝到手機上才打得開。');
      return;
    }
    const id = 'r' + Date.now();
    setRounds((prev) => [
      ...prev,
      {
        id,
        q: text,
        answers: {
          chatgpt: { state: 'running', text: '', note: '' },
          gemini: { state: 'running', text: '', note: '' },
          deepseek: { state: 'running', text: '', note: '' },
        },
      },
    ]);
    setInput('');
    setErr('');
    setNotice('');
    setBusy(true);
    try {
      await WebAI.ask({ text, requestId: id });
      setNotice('三家都送出去了，等回答同時回來。');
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

  const running = rounds.filter((r) => r.answers[site].state === 'running' || r.answers[site].state === 'sent').length;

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
        {rounds.length === 0 ? (
          <div className="card guide">
            <h3>三個網路 AI，一次問完</h3>
            <p className="muted">
              第一次使用：先按下面的「開啟 {activeSite.name}」在視窗裡登入一次，另外兩家也各做一次。
              之後把問題打下面，按「送出三家」，同一句話會同時送給 ChatGPT、Gemini、DeepSeek，
              回來後點上面的分頁切換看三家的回答。
            </p>
            <p className="muted">
              登入狀態存在這支 App 裡，下次打開不用再登入。
            </p>
          </div>
        ) : null}

        {rounds.map((r) => {
          const a = r.answers[site];
          return (
            <Fragment key={r.id}>
              <div className="msg user">{r.q}</div>
              {a.state === 'idle' ? null : a.state === 'running' ? (
                <div className="msg ai muted">正在填字送出…</div>
              ) : a.state === 'sent' ? (
                <div className="msg ai muted">已送出，等 {activeSite.name} 回答…</div>
              ) : a.state === 'done' ? (
                <div className="msg ai">
                  <div className="msg-text">{a.text}</div>
                  <div className="msg-actions">
                    <button onClick={() => void openSite(site)}>開啟對話</button>
                  </div>
                </div>
              ) : (
                <div className="msg ai">
                  <div className="err">{a.note || '這一家沒有完成'}</div>
                  <div className="msg-actions">
                    <button onClick={() => void openSite(site)}>開啟自己看</button>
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

      {confirmClear ? (
        <div className="card confirm">
          <div>要清掉這個頁面的紀錄嗎？三家網站裡的對話不會被刪。</div>
          <div className="row" style={{ marginTop: 8 }}>
            <button
              className="danger"
              onClick={() => {
                setRounds([]);
                setConfirmClear(false);
              }}
            >
              清除
            </button>
            <button className="ghost" onClick={() => setConfirmClear(false)}>
              取消
            </button>
          </div>
        </div>
      ) : null}

      <div className="composer">
        <div className="tools">
          <button className="tool" onClick={() => void openSite(site)}>
            ▣ 開啟 {activeSite.name}
          </button>
          <button
            className="tool"
            disabled={rounds.length === 0}
            onClick={() => setConfirmClear(true)}
          >
            🗑 清除
          </button>
        </div>
        <div className="row">
          <textarea
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder="打一句話，一次送給三家…"
            rows={1}
          />
          <button className="primary" onClick={() => void send()} disabled={busy}>
            {busy ? '送出中…' : '送出三家'}
          </button>
        </div>
      </div>
    </div>
  );
}

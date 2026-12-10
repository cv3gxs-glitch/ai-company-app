import { useEffect, useMemo, useRef, useState } from 'react';
import { Browser } from '@capacitor/browser';
import { readImageDataUrl } from '../lib/image';
import { copyText, saveImage } from '../lib/save';
import { generateImage, imageSearch, type ImageHit } from '../lib/web';
import {
  clearChat,
  deleteMessage,
  pushNote,
  sendMessage,
  setSelectedKey,
  stopChat,
  useChatState,
} from '../lib/chatStore';
import type { AppSettings, KeyEntry } from '../lib/store';

interface Props {
  keys: KeyEntry[];
  settings: AppSettings;
}

type Panel = 'none' | 'image' | 'search';
type GenProvider = 'agnes' | 'gemini' | 'other' | 'none';

function providerOf(entry: KeyEntry | null): GenProvider {
  if (!entry) return 'none';
  if (entry.provider === 'agnes') return 'agnes';
  if (entry.provider === 'gemini') return 'gemini';
  return 'other';
}

export default function ChatPage({ keys, settings }: Props) {
  const state = useChatState();
  const [input, setInput] = useState('');
  const [pendingImages, setPendingImages] = useState<string[]>([]);
  const [useWeb, setUseWeb] = useState(settings.autoWeb);
  const [panel, setPanel] = useState<Panel>('none');
  const [promptText, setPromptText] = useState('');
  const [hits, setHits] = useState<ImageHit[]>([]);
  const [toolBusy, setToolBusy] = useState('');
  const [toolMsg, setToolMsg] = useState('');
  const [toolErr, setToolErr] = useState('');
  const [confirmClear, setConfirmClear] = useState(false);
  const [headOpen, setHeadOpen] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);

  const fileRef = useRef<HTMLInputElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const touchY = useRef(0);
  const swiped = useRef(false);

  const active = useMemo(() => {
    if (state.selectedKeyId) return keys.find((k) => k.id === state.selectedKeyId) ?? null;
    return keys.find((k) => k.apiKey) ?? null;
  }, [keys, state.selectedKeyId]);

  const imageKey = useMemo(
    () => keys.find((k) => k.id === settings.imageKeyId) ?? keys.find((k) => k.apiKey) ?? null,
    [keys, settings.imageKeyId],
  );

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [state.messages.length, state.busy, panel]);

  async function onPickFile(e: React.ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files ?? []);
    e.target.value = '';
    if (files.length === 0) return;
    try {
      const urls: string[] = [];
      for (const f of files.slice(0, 4)) urls.push(await readImageDataUrl(f));
      setPendingImages((prev) => [...prev, ...urls].slice(0, 4));
    } catch (err) {
      setToolErr(err instanceof Error ? err.message : '讀不到這張圖');
    }
  }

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

  async function send(): Promise<void> {
    const text = input.trim();
    if (!text && pendingImages.length === 0) return;
    if (!text) {
      setToolErr('先打一句話，或把圖附上再問。');
      return;
    }
    setToolErr('');
    setToolMsg('');
    const images = pendingImages;
    setInput('');
    setPendingImages([]);
    await sendMessage(active, settings, { text, images, useWeb });
  }

  async function runGenerate() {
    const p = promptText.trim();
    if (!p) return;
    setToolErr('');
    setToolBusy('generate');
    const useKey = settings.imageSource !== 'free' && imageKey;
    setToolMsg(useKey ? '用 ' + imageKey.label + ' 生圖中…' : '免費服務生圖中，大約 10～30 秒…');
    try {
      const r = await generateImage(p, {
        provider: useKey ? providerOf(imageKey) : 'none',
        key: useKey ? imageKey.apiKey : '',
      });
      pushNote('這是我照「' + p + '」生的圖（' + r.via + '）。', [r.url]);
      setPanel('none');
      setPromptText('');
      setToolMsg('');
    } catch (e) {
      setToolErr(e instanceof Error ? e.message : '生圖失敗');
    } finally {
      setToolBusy('');
    }
  }

  async function runImageSearch() {
    const q = promptText.trim();
    if (!q) return;
    setToolErr('');
    setToolBusy('search');
    setHits([]);
    try {
      const r = await imageSearch(q, settings);
      setHits(r);
      if (r.length === 0) setToolErr('找不到圖，換個關鍵字試試（中文找不到就換英文）。');
    } catch (e) {
      setToolErr(e instanceof Error ? e.message : '搜圖失敗');
    } finally {
      setToolBusy('');
    }
  }

  async function onCopy(text: string) {
    try {
      await copyText(text);
      setToolMsg('已複製');
      setTimeout(() => setToolMsg(''), 1500);
    } catch {
      setToolErr('複製失敗，長按文字自己選取');
    }
  }

  async function onDownload(url: string) {
    setToolErr('');
    try {
      const r = await saveImage(url);
      setToolMsg(r.where);
    } catch (e) {
      setToolErr(e instanceof Error ? e.message : '存不下來');
    }
  }

  return (
    <div className="chat-wrap">
      {headOpen ? (
        <div className="chat-head">
          <select value={active?.id ?? ''} onChange={(e) => setSelectedKey(e.target.value)}>
            <option value="">（自動選第一組有金鑰的）</option>
            {keys.map((k) => (
              <option key={k.id} value={k.id}>
                {k.label} · {k.model || '未填模型'}
              </option>
            ))}
          </select>
          <button className="ghost small" onClick={() => setHeadOpen(false)}>
            收起
          </button>
        </div>
      ) : (
        <button className="bar-collapsed" onClick={() => setHeadOpen(true)}>
          {active ? active.label : '選模型'} ⌄
        </button>
      )}

      {confirmClear ? (
        <div className="card confirm">
          <div>要清掉整段對話嗎？清除後救不回來。</div>
          <div className="row" style={{ marginTop: 8 }}>
            <button
              className="danger"
              onClick={() => {
                clearChat();
                setConfirmClear(false);
              }}
            >
              全部清除
            </button>
            <button className="ghost" onClick={() => setConfirmClear(false)}>
              取消
            </button>
          </div>
        </div>
      ) : null}

      <div className="thread">
        {state.messages.length === 0 ? (
          <div className="empty">
            直接問，或用下面的工具：附一張圖、生一張圖、搜圖、查網路。
          </div>
        ) : null}

        {state.messages.map((m) => (
          <div key={m.id} className={'msg ' + (m.role === 'user' ? 'user' : 'ai')}>
            {m.images.length > 0 ? (
              <div className="msg-images">
                {m.images.map((src, i) => (
                  <div className="msg-image" key={i}>
                    <img src={src} alt="圖片" />
                    <button className="imgbtn" onClick={() => void onDownload(src)}>
                      ⬇ 下載
                    </button>
                  </div>
                ))}
              </div>
            ) : null}

            {m.text ? <div className="msg-text">{m.text}</div> : null}

            {m.sources.length > 0 ? (
              <details className="sources">
                <summary>網路資料來源（{m.sources.length} 筆）</summary>
                {m.sources.map((s, i) => (
                  <button
                    key={i}
                    className="source"
                    onClick={() => void Browser.open({ url: s.url }).catch(() => undefined)}
                  >
                    {i + 1}. {s.title || s.url}
                    <span className="src-host">{s.source || ''}</span>
                  </button>
                ))}
              </details>
            ) : null}

            {m.role === 'assistant' ? (
              <div className="msg-actions">
                <button onClick={() => void onCopy(m.text)}>⧉ 複製</button>
                <button onClick={() => deleteMessage(m.id)}>✕ 刪除</button>
              </div>
            ) : null}
          </div>
        ))}

        {state.busy ? <div className="msg ai muted">{state.stage || '處理中…'}</div> : null}
        {state.error ? <div className="err">{state.error}</div> : null}
        {toolMsg ? <div className="muted center">{toolMsg}</div> : null}
        {toolErr ? <div className="err">{toolErr}</div> : null}
        <div ref={bottomRef} />
      </div>

      {pendingImages.length > 0 ? (
        <div className="pending">
          {pendingImages.map((src, i) => (
            <div key={i} className="pending-item">
              <img src={src} alt="待送出" />
              <button onClick={() => setPendingImages((prev) => prev.filter((_, j) => j !== i))}>✕</button>
            </div>
          ))}
        </div>
      ) : null}

      <div className="composer">
        {panel !== 'none' ? (
          <div className="card panel">
            <div className="row">
              <div className="grow" style={{ fontWeight: 600 }}>
                {panel === 'image' ? '生一張圖' : '搜圖'}
              </div>
              <button className="ghost small" onClick={() => setPanel('none')}>
                收起
              </button>
            </div>
            <div className="row" style={{ marginTop: 8 }}>
              <input
                value={promptText}
                onChange={(e) => setPromptText(e.target.value)}
                placeholder={panel === 'image' ? '形容你想要的畫面' : '要找什麼圖？'}
              />
              <button
                className="primary"
                disabled={toolBusy !== ''}
                onClick={() => void (panel === 'image' ? runGenerate() : runImageSearch())}
              >
                {toolBusy ? '處理中…' : panel === 'image' ? '生圖' : '找圖'}
              </button>
            </div>
            <div className="muted" style={{ marginTop: 6 }}>
              {panel === 'image'
                ? settings.imageSource !== 'free' && imageKey
                  ? '用你的金鑰生圖（' + imageKey.label + '）'
                  : '用免費服務生圖（免金鑰，慢一點）'
                : '點一張圖就會附在下一則訊息裡，可以直接問「這張是什麼」'}
            </div>

            {hits.length > 0 ? (
              <div className="grid">
                {hits.map((h, i) => (
                  <button
                    key={i}
                    className="thumb"
                    onClick={() => {
                      setPendingImages((prev) => [...prev, h.full].slice(0, 4));
                      setPanel('none');
                      setToolMsg('已附上一張圖');
                    }}
                  >
                    <img src={h.thumb} alt={h.title} loading="lazy" />
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}

        {toolsOpen ? (
          <div className="tools" onTouchStart={onBarTouchStart} onTouchEnd={onBarTouchEnd}>
            <button className="tool" aria-label="附加圖片" title="附加圖片" onClick={() => fileRef.current?.click()}>
              📎
            </button>
            <button
              className="tool"
              aria-label="生成圖片"
              title="生成圖片"
              onClick={() => setPanel(panel === 'image' ? 'none' : 'image')}
            >
              🖼
            </button>
            <button
              className="tool"
              aria-label="搜尋圖片"
              title="搜尋圖片"
              onClick={() => setPanel(panel === 'search' ? 'none' : 'search')}
            >
              🔍
            </button>
            <button
              className={'tool' + (useWeb ? ' on' : '')}
              aria-label={useWeb ? '查網路：開' : '查網路：關'}
              title={useWeb ? '查網路：開' : '查網路：關'}
              onClick={() => setUseWeb(!useWeb)}
            >
              🌐
            </button>
            <button
              className="tool"
              aria-label="清除對話"
              title="清除對話"
              disabled={state.busy || state.messages.length === 0}
              onClick={() => setConfirmClear(true)}
            >
              🗑
            </button>
          </div>
        ) : null}
        <div
          className="tools-handle"
          onTouchStart={onBarTouchStart}
          onTouchEnd={onBarTouchEnd}
          onClick={onHandleClick}
        />
        <div className="row">
          <textarea
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder="問 AI智能公司…"
            rows={1}
          />
          {state.busy ? (
            <button className="danger" onClick={stopChat}>
              停止
            </button>
          ) : (
            <button className="primary" onClick={() => void send()}>
              送出
            </button>
          )}
        </div>
      </div>

      <input ref={fileRef} type="file" accept="image/*" multiple style={{ display: 'none' }} onChange={(e) => void onPickFile(e)} />
    </div>
  );
}

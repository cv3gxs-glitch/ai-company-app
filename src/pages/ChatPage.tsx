import { useEffect, useMemo, useRef, useState } from 'react';
import { Browser } from '@capacitor/browser';
import { readImageDataUrl } from '../lib/image';
import { copyText, saveImage } from '../lib/save';
import { generateImage, imageSearch, type ImageHit } from '../lib/web';
import {
  clearChat,
  deleteMessage,
  pushLiveLine,
  pushNote,
  pushUser,
  sendMessage,
  setLiveActive,
  stopChat,
  useChatState,
} from '../lib/chatStore';
import { pickBrain } from '../lib/brains';
import { route, TOOL_LABEL, type ToolName } from '../lib/router';
import { isNative, LocalModel, type LlmStateEvent, type LlmStatus } from '../lib/native';
import type { AppSettings, KeyEntry } from '../lib/store';
import { checkAppUpdate, type AppRelease } from '../lib/updates';

interface Props {
  keys: KeyEntry[];
  settings: AppSettings;
}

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
  const [hits, setHits] = useState<ImageHit[]>([]);
  const [viewing, setViewing] = useState<ImageHit | null>(null);
  const [toolBusy, setToolBusy] = useState('');
  const [toolMsg, setToolMsg] = useState('');
  const [toolErr, setToolErr] = useState('');
  const [confirmClear, setConfirmClear] = useState(false);
  const [headOpen, setHeadOpen] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  const [online, setOnline] = useState(typeof navigator === 'undefined' ? true : navigator.onLine !== false);
  const [llmMsg, setLlmMsg] = useState('');
  const [choice, setChoice] = useState('');
  const [localStat, setLocalStat] = useState<LlmStatus>({ ready: false, loaded: false, bytes: 0 });
  const [localReady, setLocalReady] = useState({ image: false, video: false });
  const [appUpdate, setAppUpdate] = useState<AppRelease | null>(null);

  const fileRef = useRef<HTMLInputElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const touchY = useRef(0);
  const swiped = useRef(false);

  const imageKey = useMemo(
    () => keys.find((k) => k.id === settings.imageKeyId) ?? keys.find((k) => k.apiKey) ?? null,
    [keys, settings.imageKeyId],
  );

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [state.messages.length, state.busy, confirmClear]);

  useEffect(() => {
    const on = () => setOnline(true);
    const off = () => setOnline(false);
    window.addEventListener('online', on);
    window.addEventListener('offline', off);
    return () => {
      window.removeEventListener('online', on);
      window.removeEventListener('offline', off);
    };
  }, []);

  useEffect(() => {
    if (!isNative()) return;
    let h: { remove: () => void } | null = null;
    void LocalModel.addListener('llmState', (d: LlmStateEvent) => {
      setLlmMsg(d.message || '');
    }).then((handle) => {
      h = handle;
    });
    return () => {
      h?.remove();
    };
  }, []);

  // 即時聽譯：在對談裡開著的時候，把每一句原文＋翻譯放進對話
  useEffect(() => {
    if (!isNative() || !state.liveActive) return;
    let a: { remove: () => void } | null = null;
    let b: { remove: () => void } | null = null;
    void LocalModel.addListener('liveText', (d) => pushLiveLine(d.text, d.translation)).then((h) => {
      a = h;
    });
    void LocalModel.addListener('liveState', (d) => {
      if (d.state === 'idle' || d.state === 'error') {
        setLiveActive(false);
        if (d.message) pushNote(d.message, [], [], '地端 · 即時聽譯');
      }
    }).then((h) => {
      b = h;
    });
    return () => {
      a?.remove();
      b?.remove();
    };
  }, [state.liveActive]);

  // App 版本檢查：有新版本就顯示一條提示
  useEffect(() => {
    if (!isNative()) return;
    let alive = true;
    void (async () => {
      try {
        const v = await LocalModel.appVersion();
        if (!v.versionCode) return;
        const r = await checkAppUpdate(Number(v.versionCode));
        if (alive && r.hasUpdate) setAppUpdate(r.latest);
      } catch {
        /* 檢查不到就算了 */
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    if (!state.busy) setLlmMsg('');
  }, [state.busy]);

  useEffect(() => {
    if (!isNative()) return;
    void LocalModel.llmStatus().then(setLocalStat).catch(() => undefined);
    void LocalModel.listModels()
      .then((r) => {
        const ids = new Set(r.models.filter((m) => m.downloaded).map((m) => m.id));
        setLocalReady({ image: ids.has('bonsai') || ids.has('z-image'), video: ids.has('ltx-video') });
      })
      .catch(() => undefined);
  }, [online, choice]);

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

  async function runTool(tool: ToolName, body: string, images: string[]): Promise<void> {
    setToolErr('');
    setToolMsg('');
    if (!isNative() && (tool === 'bg' || tool === 'translate')) {
      setToolErr('地端能力要裝到手機才能用（網頁預覽沒有原生層）。');
      return;
    }
    if (tool === 'listen') {
      pushNote('到「地端模型」分頁最上面按「開始聽」，就會邊聽邊出中文字幕。', [], [], TOOL_LABEL.listen);
      return;
    }
    if (tool === 'genimage') {
      setInput(body);
      await runGenerate(body);
      return;
    }
    if ((tool === 'bg' || tool === 'upscale') && images.length === 0) {
      setToolErr(tool === 'bg' ? '要去背要先附一張圖。' : '要放大要先附一張圖。');
      return;
    }
    const b64 = images.length > 0 ? (images[0].includes(',') ? images[0].slice(images[0].indexOf(',') + 1) : images[0]) : '';
    setToolBusy(tool);
    try {
      if (tool === 'bg') {
        const r = await LocalModel.removeBackground({ imageBase64: b64 });
        pushNote('去背完成，背景已變成透明。長按上面那張圖可以存下來。', ['data:image/png;base64,' + r.imageBase64], [], TOOL_LABEL.bg);
      } else if (tool === 'upscale') {
        setToolMsg('放大中，大圖要分塊跑，可能要一分鐘…');
        const r = await LocalModel.upscale({ imageBase64: b64 });
        pushNote('放大了（' + r.width + '×' + r.height + '）。長按上面那張圖可以存下來。', ['data:image/png;base64,' + r.imageBase64], [], TOOL_LABEL.upscale);
        setToolMsg('');
      } else if (tool === 'translate') {
        if (!body.trim()) {
          setToolErr('要翻譯要先打一段文字，例如「/翻譯 Good morning」。');
          return;
        }
        const r = await LocalModel.translateText({ text: body, from: 'auto', to: 'zh' });
        pushNote(r.text, [], [], TOOL_LABEL.translate);
      }
    } catch (e) {
      setToolErr(e instanceof Error ? e.message : '執行失敗');
    } finally {
      setToolBusy('');
    }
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
    const r = route(text, images.length > 0);
    const manual = text.startsWith('/');
    setInput('');
    setPendingImages([]);
    if (r.tool && (manual || settings.autoRoute)) {
      pushUser(text, images);
      await runTool(r.tool, r.text, images);
      return;
    }

    // /離線 或下拉選單指定誰；其他照設定自動挑
    let manualBrain = choice === '' ? 'auto' : choice === 'local' ? 'local' : 'key:' + choice;
    if (r.prefer === 'local') manualBrain = 'local';
    if (r.prefer === 'cloud' && !online) {
      pushNote('現在沒有網路，雲端模型連不上；先連上網路，或改用 /離線 交給地端大腦。', [], [], '自動挑模型');
      return;
    }
    if (!online && choice !== '' && choice !== 'local') {
      const k = keys.find((x) => x.id === choice);
      pushNote('現在沒有網路，' + (k?.label ?? '這個雲端模型') + ' 連不上；先連上網路，或改用 /離線 交給地端大腦。', [], [], '自動挑模型');
      return;
    }
    const pick = pickBrain({
      keys,
      settings,
      online,
      needsImage: images.length > 0,
      manual: manualBrain,
    });
    if (!pick.brain) {
      pushNote(pick.reason, [], [], '自動挑模型');
      return;
    }
    if (pick.brain.kind === 'local' && isNative() && !localStat.ready) {
      pushNote(
        '這次要用地端大腦，但它還沒下載。到「地端模型」下載 Gemma 4 E2B（2.4 GB），或到「設定」填一組雲端金鑰。',
        [],
        [],
        '地端 · 未下載',
      );
      return;
    }
    await sendMessage(pick.brain, settings, {
      text: r.text,
      images,
      useWeb,
      allowTools: settings.autoRoute,
      keys,
      localImageReady: localReady.image,
      videoReady: localReady.video,
    });
  }

  async function runGenerate(raw: string) {
    const p = raw.trim();
    if (!p) {
      setToolErr('先在下面打一句話，再按生圖。');
      return;
    }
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
      setInput('');
      setToolMsg('');
    } catch (e) {
      setToolErr(e instanceof Error ? e.message : '生圖失敗');
    } finally {
      setToolBusy('');
    }
  }

  async function runImageSearch(raw: string) {
    const q = raw.trim();
    if (!q) {
      setToolErr('先在下面打一句話，再按搜圖。');
      return;
    }
    setToolErr('');
    setToolBusy('search');
    setHits([]);
    try {
      const r = await imageSearch(q, settings);
      setHits(r.slice(0, 9));
      setInput('');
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
      <div className="chat-top">
        {headOpen ? (
          <div className="chat-head grow">
            <select value={choice} onChange={(e) => setChoice(e.target.value)}>
              <option value="">自動（照設定挑）</option>
              <option value="local">
                地端 · Gemma 4 E2B{localStat.ready ? '' : '（未下載）'}
              </option>
              {keys.map((k) => (
                <option key={k.id} value={k.id}>
                  雲端 · {k.label} · {k.model || '未填模型'}
                </option>
              ))}
            </select>
            <button className="ghost small" onClick={() => setHeadOpen(false)}>
              收起
            </button>
          </div>
        ) : (
          <button className="bar-collapsed grow" onClick={() => setHeadOpen(true)}>
            {choice === ''
              ? '自動'
              : choice === 'local'
                ? '地端 · Gemma 4 E2B'
                : '雲端 · ' + (keys.find((k) => k.id === choice)?.label ?? '')}{' '}
            ⌄
          </button>
        )}
        <span className="tps">{state.tps > 0 ? state.tps + ' tok/s' : ''}</span>
      </div>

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

            {m.via ? <div className="via">{m.via}</div> : null}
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

        {llmMsg ? <div className="muted center">{llmMsg}</div> : null}
        {state.streaming ? (
          <div className="msg ai">
            <div className="via">{state.streamingVia}</div>
            <div className="msg-text">{state.streaming}</div>
          </div>
        ) : state.busy ? (
          <div className="msg ai muted">{state.stage || '處理中…'}</div>
        ) : null}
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
        {appUpdate ? (
          <div className="card" style={{ marginBottom: 8 }}>
            <div className="row">
              <div className="grow">
                <div style={{ fontWeight: 600 }}>有新版本 {appUpdate.versionName}</div>
                {appUpdate.notes ? <div className="muted">{appUpdate.notes}</div> : null}
              </div>
              <button className="ghost small" onClick={() => setAppUpdate(null)}>
                之後再說
              </button>
              <button className="primary" onClick={() => void Browser.open({ url: appUpdate.apkUrl })}>
                下載新版
              </button>
            </div>
          </div>
        ) : null}
        {state.liveActive ? (
          <div className="row" style={{ marginBottom: 8 }}>
            <span className="badge ok">🎙 正在聽翻譯</span>
            <button
              className="danger small"
              onClick={() => {
                setLiveActive(false);
                void LocalModel.liveStop().catch(() => undefined);
              }}
            >
              停止聽譯
            </button>
          </div>
        ) : null}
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

        {hits.length > 0 ? (
          <div className="card panel">
            <div className="row">
              <div className="grow" style={{ fontWeight: 600 }}>
                選一張圖
              </div>
              <button className="ghost small" onClick={() => setHits([])}>
                收起
              </button>
            </div>
            <div className="grid">
              {hits.slice(0, 9).map((h, i) => (
                <button key={i} className="thumb" onClick={() => setViewing(h)}>
                  <img src={h.thumb} alt={h.title} loading="lazy" />
                </button>
              ))}
            </div>
          </div>
        ) : null}

        {toolsOpen ? (
          <div className="tools" onTouchStart={onBarTouchStart} onTouchEnd={onBarTouchEnd}>
            <button className="tool" aria-label="附加圖片" title="附加圖片" onClick={() => fileRef.current?.click()}>
              📎
            </button>
            <button
              className={'tool' + (toolBusy === 'generate' ? ' on' : '')}
              aria-label="用下面打的字生成圖片"
              title="用下面打的字生成圖片"
              disabled={toolBusy !== ''}
              onClick={() => void runGenerate(input)}
            >
              🖼
            </button>
            <button
              className={'tool' + (toolBusy === 'search' ? ' on' : '')}
              aria-label="用下面打的字搜尋圖片"
              title="用下面打的字搜尋圖片"
              disabled={toolBusy !== ''}
              onClick={() => void runImageSearch(input)}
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
        {!online ? (
          <div className="muted center" style={{ marginBottom: 4 }}>
            目前沒有網路：一律使用地端能力
          </div>
        ) : null}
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

      {viewing ? (
        <div className="lightbox" onClick={() => setViewing(null)}>
          <div className="lightbox-box" onClick={(e) => e.stopPropagation()}>
            <img src={viewing.full} alt={viewing.title} />
            <div className="row" style={{ marginTop: 10 }}>
              <button className="primary grow" onClick={() => void onDownload(viewing.full)}>
                下載這張
              </button>
              <button className="ghost" onClick={() => setViewing(null)}>
                關閉
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

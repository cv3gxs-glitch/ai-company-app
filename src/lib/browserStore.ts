import { useSyncExternalStore } from 'react';
import { isNative } from './native';
import { t } from './i18n';
import { recordError } from './diagnostics';
import { isPersistPaused } from './persistGuard';
import { backupCorruptValue } from './storageCore';
import {
  SITES,
  WebAI,
  type ProgressEvent,
  type ResultEvent,
  type WebSite,
} from './webai';

/**
 * 網頁 AI 的對話與送出台帳放在模組層（不是頁面元件裡）：
 * 分頁條件渲染會把頁面整個卸載，以前一換分頁就把原生事件監聽拆掉，
 * 結果回來時沒人接，該輪就一直卡在「等回覆」。
 */

export type AnswerState = 'idle' | 'running' | 'sent' | 'done' | 'error';
export type SendMode = 'all' | 'single';

export interface Answer {
  state: AnswerState;
  text: string;
  note: string;
  images?: string[];
  /** 圖片在網頁裡的原始網址：可以拿來存「原尺寸」的檔 */
  imageUrls?: string[];
}

export interface Round {
  id: string;
  q: string;
  /** 這一句是不是在叫它生圖（生圖的結果只顯示圖，不顯示底下那串文字） */
  image?: boolean;
  answers: Record<WebSite, Answer>;
}

export interface BrowserAttach {
  name: string;
  preview: string;
  isImage: boolean;
}

export interface BrowserState {
  rounds: Round[];
  busy: boolean;
  attach: BrowserAttach | null;
}

const STORE_KEY = 'ai_company_browser_v1';

export function looksLikeImageText(t: string): boolean {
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

function blank(): Answer {
  return { state: 'idle', text: '', note: '' };
}

function blankAnswers(): Record<WebSite, Answer> {
  return { chatgpt: blank(), gemini: blank() };
}

function loadSaved(): Round[] {
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(STORE_KEY);
    if (!raw) return [];
    const o = JSON.parse(raw) as { rounds?: Round[] };
    if (!Array.isArray(o.rounds)) {
      backupCorruptValue(STORE_KEY, raw);
      return [];
    }
    // 分頁換過（DeepSeek、Meta AI 都拿掉了）：舊分頁的答案直接丟掉，缺的補成空白
    return o.rounds.map((r) => {
      const answers = {
        chatgpt: r.answers?.chatgpt ?? blank(),
        gemini: r.answers?.gemini ?? blank(),
      };
      // 上次 App 被關掉時還在等回覆的那幾輪不會再有結果了，改成錯誤讓人可以重送
      for (const s of SITES) {
        const a = answers[s.id];
        if (a.state === 'running' || a.state === 'sent') {
          answers[s.id] = {
            ...a,
            state: 'error',
            note: '上次送出後沒有收到結果（App 曾被關掉或網頁被關閉），可以按重送。',
          };
        }
      }
      return { ...r, answers };
    });
  } catch (e) {
    if (raw) backupCorruptValue(STORE_KEY, raw);
    recordError('browserStore.load', e, 'parse');
    return [];
  }
}

/** 同步還原後重新讀取輪次（保留執行中輪次，v0.50.89） */
export function rehydrateBrowser(): void {
  const restored = loadSaved();
  if (!state.busy) {
    set({ rounds: restored });
    return;
  }
  const restoredIds = new Set(restored.map((r) => r.id));
  const inflight = state.rounds.filter((r) => !restoredIds.has(r.id));
  set({ rounds: [...restored, ...inflight] });
}

let state: BrowserState = { rounds: loadSaved(), busy: false, attach: null };
const listeners = new Set<() => void>();
let inited = false;

function emit(): void {
  for (const l of listeners) l();
}

function set(patch: Partial<BrowserState>): void {
  state = { ...state, ...patch };
  emit();
}

function persist(): void {
  if (isPersistPaused()) return;
  try {
    // 圖片只是這次開著能看：base64 存進手機的暫存會很快爆掉，整個列表都會變慢
    const slim = state.rounds.slice(-40).map((r) => ({
      ...r,
      answers: {
        chatgpt: { ...r.answers.chatgpt, images: undefined },
        gemini: { ...r.answers.gemini, images: undefined },
      },
    }));
    localStorage.setItem(STORE_KEY, JSON.stringify({ rounds: slim }));
  } catch (e) {
    /* 存不下就算了，但至少留一筆診斷 */
    recordError('browserStore.persist', e);
  }
}

function updateRounds(fn: (prev: Round[]) => Round[]): void {
  set({ rounds: fn(state.rounds) });
  persist();
}

export function subscribeBrowser(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export function getBrowserState(): BrowserState {
  return state;
}

export function useBrowserState(): BrowserState {
  return useSyncExternalStore(subscribeBrowser, getBrowserState, getBrowserState);
}

/** 掛上原生事件監聽（只掛一次，頁面離開也不會拆） */
export function ensureBrowserInit(): void {
  if (inited) return;
  inited = true;
  if (!isNative()) return;
  void (async () => {
    try {
      await WebAI.addListener('progress', (d: ProgressEvent) => {
        if (d.state === 'error') recordError('browserStore.progress.' + d.site, new Error(d.message || 'webai error'), 'native');
        updateRounds((prev) =>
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
      await WebAI.addListener('result', (d: ResultEvent) => {
        updateRounds((prev) =>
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
      await WebAI.addListener('ui', () => undefined);
      for (const s of SITES) {
        void WebAI.prepare({ site: s.id }).catch(() => undefined);
      }
    } catch {
      /* 原生外掛不在（網頁預覽）就不管 */
    }
  })();
}

export function setBrowserAttach(a: BrowserAttach | null): void {
  set({ attach: a });
}

export function deleteBrowserRound(id: string): void {
  updateRounds((prev) => prev.filter((r) => r.id !== id));
}

export function clearBrowserRounds(): void {
  updateRounds(() => []);
}

export async function askBrowser(
  text: string,
  site: WebSite,
  only: WebSite | '',
  opts?: { forceSingle?: boolean; image?: boolean; background?: boolean },
): Promise<{ ok: boolean; error?: string; single?: WebSite | ''; targets?: WebSite[]; id?: string }> {
  if (!isNative()) {
    return { ok: false, error: t('br_phone_only') };
  }
  const id = 'r' + Date.now();
  const single = opts?.forceSingle ? only || site : only;
  const targets: WebSite[] = single ? [single] : SITES.map((s) => s.id);
  const answers = blankAnswers();
  for (const x of targets) answers[x] = { state: 'running', text: '', note: '' };
  const image = Boolean(opts?.image) || looksLikeImageText(text);

  updateRounds((prev) => [...prev, { id, q: text, image, answers }]);
  set({ busy: true });
  // 看門狗：原生端自己有 180 秒逾時，但若事件遺失（WebView 被回收等），
  // 這一輪會永遠卡在 running。210 秒後還沒結果就標成錯誤讓使用者能重送。
  // 背景模式（v0.50.96）放寬到 260 秒，讓原生 240 秒看門狗先以事件收尾。
  window.setTimeout(() => {
    const round = state.rounds.find((r) => r.id === id);
    if (!round) return;
    const stuck = targets.filter((x) => {
      const st = round.answers[x].state;
      return st === 'running' || st === 'sent';
    });
    if (stuck.length === 0) return;
    for (const x of stuck) {
      recordError('browserStore.timeout.' + x, new Error('webai timeout: no result event'), 'timeout');
    }
    updateRounds((prev) =>
      prev.map((r) => {
        if (r.id !== id) return r;
        const next = { ...r.answers };
        for (const x of stuck) {
          if (next[x].state === 'running' || next[x].state === 'sent') {
            next[x] = { ...next[x], state: 'error', note: t('br_not_done') };
          }
        }
        return { ...r, answers: next };
      }),
    );
  }, opts?.background ? 260000 : 210000);
  try {
    await WebAI.ask({
      text,
      requestId: id,
      only: single,
      forceSingle: opts?.forceSingle,
      image,
      background: opts?.background,
    });
    if (state.attach) {
      void WebAI.clearAttachment().catch(() => undefined);
      set({ attach: null });
    }
    return { ok: true, single, targets, id };
  } catch (e) {
    recordError('browserStore.ask', e, 'native');
    const msg = e instanceof Error ? e.message : t('br_send_fail');
    updateRounds((prev) =>
      prev.map((r) => {
        if (r.id !== id) return r;
        const next = { ...r.answers };
        for (const x of targets) {
          next[x] = { ...next[x], state: 'error', note: msg };
        }
        return { ...r, answers: next };
      }),
    );
    return { ok: false, error: msg };
  } finally {
    set({ busy: false });
  }
}

/**
 * 送出並等該站回答完成（v0.50.87 ask_web_ai 用）：輪詢 rounds 狀態，
 * 逾時/取消回錯誤，不讓 CEO 任務無限等。看門狗（210 秒）仍在 askBrowser 內。
 */
export async function askBrowserAndWait(
  text: string,
  site: WebSite,
  opts?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<{ ok: boolean; text: string; error?: string; latencyMs: number }> {
  const started = Date.now();
  ensureBrowserInit();
  // v0.50.96 背景模式：離屏 WebView＋前景服務，切 App／關螢幕也跑得完
  const sent = await askBrowser(text, site, site, { forceSingle: true, background: true });
  if (!sent.ok || !sent.id) {
    return { ok: false, text: '', error: sent.error || t('br_send_fail'), latencyMs: Date.now() - started };
  }
  const timeoutMs = opts?.timeoutMs ?? 240000;
  const id = sent.id;
  // 事件驅動等待（v0.50.96）：結果由原生事件經 subscribeBrowser 送達，
  // 不靠會被背景節流的 setTimeout 輪詢；計時器只作前景時的逾時備援，
  // 背景逾時由原生看門狗以 error 事件收尾。
  return new Promise((resolve) => {
    let settled = false;
    const finish = (r: { ok: boolean; text: string; error?: string }) => {
      if (settled) return;
      settled = true;
      unsub();
      window.clearTimeout(timer);
      opts?.signal?.removeEventListener('abort', onAbort);
      resolve({ ...r, latencyMs: Date.now() - started });
    };
    const check = () => {
      if (opts?.signal?.aborted) {
        finish({ ok: false, text: '', error: 'aborted' });
        return;
      }
      const round = state.rounds.find((r) => r.id === id);
      const ans = round?.answers[site];
      if (ans?.state === 'done') {
        finish({ ok: true, text: ans.text });
      } else if (ans?.state === 'error') {
        finish({ ok: false, text: '', error: ans.note || t('br_not_done') });
      } else if (Date.now() - started > timeoutMs) {
        finish({ ok: false, text: '', error: 'timeout' });
      }
    };
    const onAbort = () => finish({ ok: false, text: '', error: 'aborted' });
    const unsub = subscribeBrowser(check);
    const timer = window.setTimeout(check, timeoutMs + 1000);
    opts?.signal?.addEventListener('abort', onAbort, { once: true });
    check();
  });
}

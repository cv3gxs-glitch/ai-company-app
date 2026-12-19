// Gmail（v0.50.55）：原生 JavaMail 外掛（GmailPlugin.java）走 IMAP 993 搜尋／讀信、
// SMTP 465 寄信，用 Gmail「應用程式密碼」登入。信箱與應用程式密碼存在 Preferences，
// 與其他 API 金鑰同方式（明文、本機）；密碼不進診斷、不進工具結果，錯誤訊息先遮蔽。
// send_email 直接寄出（使用者明確不要核准層），但每一封都記 TaskMachine＋診斷。
// iOS／網頁沒有原生外掛，工具會明說不支援。

import { registerPlugin } from '@capacitor/core';
import { Preferences } from '@capacitor/preferences';
import { recordDiag, redactSecrets } from './diagnostics';
import { isAndroidNative } from './scheduleNative';
import { createTaskRecord, transitionTask } from './taskMachine';

export interface GmailCredentials {
  email: string;
  appPassword: string;
}

export interface GmailMessageSummary {
  uid: number;
  from: string;
  subject: string;
  date: number;
  unread: boolean;
  snippet: string;
}

type GmailErrorType = 'auth' | 'network' | 'other';

interface GmailNativeResult {
  ok: boolean;
  errorType?: GmailErrorType;
  error?: string;
  /** 寄信逾時但可能已送出（不要重寄） */
  possiblySent?: boolean;
  messageId?: string;
}

interface GmailNativePlugin {
  testConnection(options: { email: string; password: string }): Promise<GmailNativeResult>;
  search(options: {
    email: string;
    password: string;
    from: string;
    subject: string;
    query: string;
    days: number;
    limit: number;
  }): Promise<GmailNativeResult & { items?: GmailMessageSummary[]; total?: number }>;
  read(options: { email: string; password: string; uid: number }): Promise<
    GmailNativeResult & {
      uid?: number;
      from?: string;
      to?: string;
      subject?: string;
      date?: number;
      body?: string;
      truncated?: boolean;
      attachments?: string[];
    }
  >;
  send(options: {
    email: string;
    password: string;
    to: string;
    subject: string;
    body: string;
    messageId: string;
  }): Promise<GmailNativeResult & { to?: string }>;
}

const GmailNative = registerPlugin<GmailNativePlugin>('Gmail');

const EMAIL_KEY = 'gmail_email_v1';
const PASSWORD_KEY = 'gmail_app_password_v1';

export async function loadGmailCredentials(): Promise<GmailCredentials> {
  try {
    const email = await Preferences.get({ key: EMAIL_KEY });
    const password = await Preferences.get({ key: PASSWORD_KEY });
    return { email: email.value ?? '', appPassword: password.value ?? '' };
  } catch {
    return { email: '', appPassword: '' };
  }
}

export async function saveGmailCredentials(creds: GmailCredentials): Promise<GmailCredentials> {
  const clean: GmailCredentials = {
    email: creds.email.trim(),
    appPassword: normalizeAppPassword(creds.appPassword),
  };
  await Preferences.set({ key: EMAIL_KEY, value: clean.email });
  await Preferences.set({ key: PASSWORD_KEY, value: clean.appPassword });
  return clean;
}

// ---------- 純函式（可單元測試） ----------

/** Gmail 應用程式密碼顯示為四組四碼（xxxx xxxx xxxx xxxx），存入前去掉空白 */
export function normalizeAppPassword(raw: string): string {
  return (raw ?? '').replace(/\s+/g, '');
}

export function isValidEmail(s: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test((s ?? '').trim());
}

/** 收件人清單（逗號／分號分隔）逐一驗證，回傳不合法的那幾個 */
export function invalidRecipients(to: string): string[] {
  return (to ?? '')
    .split(/[,;]/)
    .map((s) => s.trim())
    .filter(Boolean)
    .filter((s) => !isValidEmail(s));
}

/** 錯誤分類 -> 給使用者／CEO 看的說明（不含密碼） */
export function gmailErrorText(errorType: GmailErrorType | undefined, error: string | undefined): string {
  const detail = error ? '（' + error + '）' : '';
  if (errorType === 'auth') {
    return (
      'Gmail 登入失敗' + detail + '。多半是應用程式密碼不對：請確認 Google 帳號已開啟兩步驟驗證，' +
      '並在 myaccount.google.com/apppasswords 產生一組「應用程式密碼」填進設定（不是 Google 帳號密碼）。'
    );
  }
  if (errorType === 'network') {
    return '連不上 Gmail 伺服器' + detail + '。請確認手機有網路，稍後再試。';
  }
  return 'Gmail 操作失敗' + detail + '。';
}

/** 把密碼字串從任何要顯示／記錄的文字裡剔除（含四組四碼的空白形式） */
export function scrubPassword(text: string, password: string): string {
  let out = String(text ?? '');
  const clean = normalizeAppPassword(password);
  if (clean) {
    out = out.split(clean).join('******');
    if (clean.length === 16) {
      const spaced = [0, 4, 8, 12].map((i) => clean.slice(i, i + 4)).join(' ');
      out = out.split(spaced).join('******');
    }
  }
  return redactSecrets(out);
}

/** 產生 Message-ID（寄信冪等追蹤用；逾時可能已寄出時靠它查寄件備份） */
export function makeMessageId(email: string): string {
  const domain = (email.split('@')[1] || 'ai-company.local').trim() || 'ai-company.local';
  return (
    '<ai-company-' + Date.now().toString(36) + '-' +
    Math.random().toString(36).slice(2, 10) + '@' + domain + '>'
  );
}

export interface GmailSearchArgs {
  from: string;
  subject: string;
  query: string;
  days: number;
  limit: number;
}

export function normalizeSearchArgs(args: Record<string, unknown>): GmailSearchArgs {
  const days = Number(args.days ?? 0);
  const limit = Number(args.limit ?? 10);
  return {
    from: String(args.from ?? '').trim(),
    subject: String(args.subject ?? '').trim(),
    query: String(args.query ?? args.keyword ?? args.text ?? '').trim(),
    days: Number.isFinite(days) && days > 0 ? Math.min(365, Math.floor(days)) : 0,
    limit: Number.isFinite(limit) && limit > 0 ? Math.min(30, Math.floor(limit)) : 10,
  };
}

// ---------- 操作 ----------

async function requireCredentials(): Promise<GmailCredentials | string> {
  if (!isAndroidNative()) {
    return 'Gmail 只有 Android App 能用（iOS／網頁沒有原生郵件外掛）。';
  }
  const creds = await loadGmailCredentials();
  if (!creds.email || !creds.appPassword) {
    return (
      '還沒設定 Gmail。請使用者到「設定 → App」分頁的「Gmail」卡片填入 Gmail 信箱與應用程式密碼' +
      '（Google 帳號開啟兩步驟驗證後，在 myaccount.google.com/apppasswords 產生），再按「測試連線」。'
    );
  }
  return creds;
}

export async function testGmailConnection(creds: GmailCredentials): Promise<{ ok: boolean; message: string }> {
  if (!isAndroidNative()) return { ok: false, message: 'Gmail 只有 Android App 能用。' };
  if (!isValidEmail(creds.email)) return { ok: false, message: '信箱格式不對。' };
  if (!normalizeAppPassword(creds.appPassword)) return { ok: false, message: '請填應用程式密碼。' };
  try {
    const r = await GmailNative.testConnection({
      email: creds.email.trim(),
      password: normalizeAppPassword(creds.appPassword),
    });
    if (r.ok) return { ok: true, message: '連線成功（IMAP＋SMTP 都登入成功）。' };
    return {
      ok: false,
      message: gmailErrorText(r.errorType, scrubPassword(r.error ?? '', normalizeAppPassword(creds.appPassword))),
    };
  } catch (e) {
    const msg = scrubPassword(
      e instanceof Error ? e.message : String(e),
      normalizeAppPassword(creds.appPassword),
    );
    recordDiag({ category: 'tool', source: 'gmail.test', message: '測試連線失敗：' + msg.slice(0, 200) });
    return { ok: false, message: '測試連線失敗：' + msg.slice(0, 200) };
  }
}

export async function toolSearchEmail(args: Record<string, unknown>): Promise<string> {
  const creds = await requireCredentials();
  if (typeof creds === 'string') return creds;
  const search = normalizeSearchArgs(args);
  try {
    const r = await GmailNative.search({
      email: creds.email,
      password: creds.appPassword,
      ...search,
    });
    if (!r.ok) {
      recordDiag({
        category: 'tool',
        source: 'gmail.search',
        message: 'Gmail 搜尋失敗（' + (r.errorType ?? 'other') + '）：' + scrubPassword(r.error ?? '', creds.appPassword),
      });
      return gmailErrorText(r.errorType, scrubPassword(r.error ?? '', creds.appPassword));
    }
    const items = r.items ?? [];
    if (!items.length) return '收件匣裡沒有符合條件的信。放寬 from／subject／query／days 再試。';
    const lines = items.map(
      (it) =>
        '- [uid ' + it.uid + '] ' + new Date(it.date).toLocaleString() +
        (it.unread ? '（未讀）' : '') +
        '｜' + scrubPassword(it.from, creds.appPassword) +
        '｜' + scrubPassword(it.subject, creds.appPassword) +
        (it.snippet ? '\n  ' + scrubPassword(it.snippet, creds.appPassword) : ''),
    );
    return (
      '找到 ' + (r.total ?? items.length) + ' 封，顯示最新 ' + items.length +
      ' 封（用 read_email 帶 uid 讀全文）：\n' + lines.join('\n')
    );
  } catch (e) {
    const msg = scrubPassword(e instanceof Error ? e.message : String(e), creds.appPassword);
    recordDiag({ category: 'tool', source: 'gmail.search', message: 'Gmail 搜尋失敗：' + msg.slice(0, 200) });
    return 'Gmail 搜尋失敗：' + msg.slice(0, 200);
  }
}

export async function toolReadEmail(args: Record<string, unknown>): Promise<string> {
  const creds = await requireCredentials();
  if (typeof creds === 'string') return creds;
  const uid = Number(args.uid ?? args.id ?? 0);
  if (!Number.isFinite(uid) || uid <= 0) {
    return '缺少 uid。先用 search_email 找到信，結果裡每封都有 [uid N]，再用 read_email 帶那個 uid。';
  }
  try {
    const r = await GmailNative.read({ email: creds.email, password: creds.appPassword, uid });
    if (!r.ok) {
      recordDiag({
        category: 'tool',
        source: 'gmail.read',
        message: 'Gmail 讀信失敗（' + (r.errorType ?? 'other') + '）：' + scrubPassword(r.error ?? '', creds.appPassword),
      });
      return gmailErrorText(r.errorType, scrubPassword(r.error ?? '', creds.appPassword));
    }
    const scrub = (v: string) => scrubPassword(v, creds.appPassword);
    const parts = [
      '寄件者：' + scrub(r.from ?? ''),
      '收件者：' + scrub(r.to ?? ''),
      '主旨：' + scrub(r.subject ?? ''),
      '日期：' + (r.date ? new Date(r.date).toLocaleString() : ''),
      '',
      scrub(r.body ?? '(無內文)'),
    ];
    if (r.truncated) parts.push('', '（內文過長，已截斷顯示前 8000 字）');
    if (r.attachments && r.attachments.length) {
      parts.push('', '附件（只列檔名，未下載）：' + scrub(r.attachments.join('、')));
    }
    return parts.join('\n');
  } catch (e) {
    const msg = scrubPassword(e instanceof Error ? e.message : String(e), creds.appPassword);
    recordDiag({ category: 'tool', source: 'gmail.read', message: 'Gmail 讀信失敗：' + msg.slice(0, 200) });
    return 'Gmail 讀信失敗：' + msg.slice(0, 200);
  }
}

/** 直接寄出（無核准層，使用者授權）；TaskMachine＋診斷各記一筆，不記密碼與內文 */
export async function toolSendEmail(args: Record<string, unknown>): Promise<string> {
  const creds = await requireCredentials();
  if (typeof creds === 'string') return creds;
  const to = String(args.to ?? args.recipient ?? '').trim();
  const subject = String(args.subject ?? '').trim();
  const body = String(args.body ?? args.text ?? '');
  if (!to) return '缺少 to（收件人信箱）。';
  const bad = invalidRecipients(to);
  if (bad.length) return '收件人格式不對：' + bad.join('、') + '。請給完整信箱（多人用逗號分隔）。';
  if (!subject && !body.trim()) return '主旨與內文不能同時空白。';

  const taskId = 'email-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const messageId = makeMessageId(creds.email);
  const safeTo = scrubPassword(to, creds.appPassword);
  const safeSubject = scrubPassword(subject, creds.appPassword);
  createTaskRecord({ id: taskId, kind: 'email', label: '寄信給 ' + safeTo + '：' + safeSubject.slice(0, 60) });
  transitionTask(taskId, 'running');
  try {
    const r = await GmailNative.send({
      email: creds.email,
      password: creds.appPassword,
      to,
      subject,
      body,
      messageId,
    });
    if (!r.ok) {
      const base = gmailErrorText(r.errorType, scrubPassword(r.error ?? '', creds.appPassword));
      const msg = r.possiblySent
        ? '寄信逾時，這封信可能已經寄出，請不要重寄（避免對方收到兩封）。' +
          'Message-ID：' + messageId + '，可到 Gmail 寄件備份確認。原始錯誤：' + base
        : base;
      transitionTask(taskId, 'failed', { error: msg, errorCategory: 'tool' });
      recordDiag({
        category: 'tool',
        source: 'gmail.send',
        message:
          '寄信' + (r.possiblySent ? '可能已寄出（逾時）' : '失敗') +
          ' to=' + safeTo + ' messageId=' + messageId +
          '（' + (r.errorType ?? 'other') + '）：' + scrubPassword(r.error ?? '', creds.appPassword),
      });
      return msg;
    }
    transitionTask(taskId, 'succeeded');
    recordDiag({
      category: 'tool',
      source: 'gmail.send',
      message: '已寄信 to=' + safeTo + ' subject=' + safeSubject.slice(0, 80) + ' messageId=' + messageId,
    });
    return '已寄出：收件人 ' + safeTo + '，主旨「' + (safeSubject || '(無主旨)') + '」。';
  } catch (e) {
    const msg = scrubPassword(e instanceof Error ? e.message : String(e), creds.appPassword);
    transitionTask(taskId, 'failed', { error: msg, errorCategory: 'tool' });
    recordDiag({ category: 'tool', source: 'gmail.send', message: '寄信失敗：' + msg.slice(0, 200) });
    return '寄信失敗：' + msg.slice(0, 200);
  }
}

// ---------- 註冊驗證信輪詢用（v0.50.67 providerScout） ----------

export interface GmailRawMessage {
  uid: number;
  from: string;
  subject: string;
  date: number;
  body: string;
}

/** 結構化搜尋（回傳摘要陣列；沒設定 Gmail 回空陣列與原因） */
export async function searchGmailRaw(
  args: Partial<GmailSearchArgs>,
): Promise<{ items: GmailMessageSummary[]; error?: string }> {
  const creds = await requireCredentials();
  if (typeof creds === 'string') return { items: [], error: creds };
  try {
    const r = await GmailNative.search({
      email: creds.email,
      password: creds.appPassword,
      from: args.from ?? '',
      subject: args.subject ?? '',
      query: args.query ?? '',
      days: args.days ?? 1,
      limit: Math.min(30, Math.max(1, args.limit ?? 10)),
    });
    if (!r.ok) {
      return { items: [], error: gmailErrorText(r.errorType, scrubPassword(r.error ?? '', creds.appPassword)) };
    }
    return {
      items: (r.items ?? []).map((it) => ({
        ...it,
        from: scrubPassword(it.from, creds.appPassword),
        subject: scrubPassword(it.subject, creds.appPassword),
        snippet: scrubPassword(it.snippet, creds.appPassword),
      })),
    };
  } catch (e) {
    return { items: [], error: scrubPassword(e instanceof Error ? e.message : String(e), creds.appPassword).slice(0, 200) };
  }
}

/** 結構化讀信（驗證連結/碼萃取用；內文不進診斷） */
export async function readGmailRaw(uid: number): Promise<{ message?: GmailRawMessage; error?: string }> {
  const creds = await requireCredentials();
  if (typeof creds === 'string') return { error: creds };
  try {
    const r = await GmailNative.read({ email: creds.email, password: creds.appPassword, uid });
    if (!r.ok) {
      return { error: gmailErrorText(r.errorType, scrubPassword(r.error ?? '', creds.appPassword)) };
    }
    return {
      message: {
        uid,
        from: scrubPassword(r.from ?? '', creds.appPassword),
        subject: scrubPassword(r.subject ?? '', creds.appPassword),
        date: r.date ?? 0,
        body: scrubPassword(r.body ?? '', creds.appPassword),
      },
    };
  } catch (e) {
    return { error: scrubPassword(e instanceof Error ? e.message : String(e), creds.appPassword).slice(0, 200) };
  }
}

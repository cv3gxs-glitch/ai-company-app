import { Preferences } from '@capacitor/preferences';

/**
 * 使用權狀態：三天全功能試用 → 到期鎖圓桌完整版與地端模型調用 → 付費延長。
 * 全部記在這台手機（沒有後端）；換手機用商店訂單編號向藍新查詢後恢復。
 */

const TRIAL_KEY = 'ai_company_trial_v1';
const PAID_KEY = 'ai_company_paid_until_v1';
const DEV_KEY = 'ai_company_dev_unlock_v1';
const SEEN_KEY = 'ai_company_last_seen_v1';
const ORDER_KEY = 'ai_company_orders_v1';

const DAY_MS = 24 * 60 * 60 * 1000;
export const TRIAL_MS = 3 * DAY_MS;

/**
 * 開發者解鎖碼的 SHA-256。App 裡只放雜湊，不放明文；
 * 解鎖後這台手機永久有效（換手機要重輸）。
 */
const DEV_HASH = '9e751305754cc0668680efe544255b7f9d2e4d7721075232460d443039c38668';

export interface PaidOrder {
  no: string;
  plan: string;
  days: number;
  at: number;
}

export interface Entitlement {
  /** 第一次開啟 App 的時間 */
  trialStartAt: number;
  /** 付費到期時間；0＝沒買過 */
  paidUntil: number;
  dev: boolean;
  orders: PaidOrder[];
  /** 判斷用的「現在」：往後調手機時間不會白拿 */
  now: number;
}

async function getNum(key: string): Promise<number> {
  const { value } = await Preferences.get({ key });
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

/** 讀出目前狀態；第一次開啟就開始算三天試用，時間只會往前不會倒退。 */
export async function loadEntitlement(): Promise<Entitlement> {
  const real = Date.now();
  const seen = await getNum(SEEN_KEY);
  const now = Math.max(real, seen);
  if (now !== seen) await Preferences.set({ key: SEEN_KEY, value: String(now) });

  let trialStartAt = await getNum(TRIAL_KEY);
  if (!trialStartAt) {
    trialStartAt = now;
    await Preferences.set({ key: TRIAL_KEY, value: String(trialStartAt) });
  }
  const paidUntil = await getNum(PAID_KEY);
  const { value: devRaw } = await Preferences.get({ key: DEV_KEY });
  let orders: PaidOrder[] = [];
  try {
    const { value } = await Preferences.get({ key: ORDER_KEY });
    if (value) {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed)) orders = parsed as PaidOrder[];
    }
  } catch {
    orders = [];
  }
  return { trialStartAt, paidUntil, dev: devRaw === '1', orders, now };
}

export function trialEndsAt(e: Entitlement): number {
  return e.trialStartAt + TRIAL_MS;
}

export function inTrial(e: Entitlement): boolean {
  return e.now < trialEndsAt(e);
}

/** 全功能：開發者解鎖、還在試用、或付費還沒到期 */
export function isPro(e: Entitlement): boolean {
  return e.dev || inTrial(e) || e.paidUntil > e.now;
}

/** 離到期還剩幾天（試用或付費取較晚的那個）；已過期回 0 */
export function daysLeft(e: Entitlement): number {
  if (e.dev) return 9999;
  const end = Math.max(trialEndsAt(e), e.paidUntil);
  return Math.max(0, Math.ceil((end - e.now) / DAY_MS));
}

export interface ProStatus {
  pro: boolean;
  dev: boolean;
  inTrial: boolean;
  trialEndsAt: number;
  paidUntil: number;
  daysLeft: number;
  orders: PaidOrder[];
}

export function toStatus(e: Entitlement): ProStatus {
  return {
    pro: isPro(e),
    dev: e.dev,
    inTrial: inTrial(e),
    trialEndsAt: trialEndsAt(e),
    paidUntil: e.paidUntil,
    daysLeft: daysLeft(e),
    orders: e.orders,
  };
}

/** 付款確認後把到期日往後加；同一筆訂單只加一次。 */
export async function grantPaid(plan: string, days: number, orderNo: string): Promise<Entitlement> {
  const e = await loadEntitlement();
  if (e.orders.some((o) => o.no === orderNo)) return e;
  const base = Math.max(e.now, e.paidUntil);
  const paidUntil = base + Math.max(1, days) * DAY_MS;
  const orders = [{ no: orderNo, plan, days, at: e.now }, ...e.orders].slice(0, 50);
  await Preferences.set({ key: PAID_KEY, value: String(paidUntil) });
  await Preferences.set({ key: ORDER_KEY, value: JSON.stringify(orders) });
  return { ...e, paidUntil, orders };
}

/** 比對解鎖碼；通過就記在這台手機。 */
export async function unlockDev(code: string): Promise<boolean> {
  const text = code.trim();
  if (!text) return false;
  const enc = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest('SHA-256', enc);
  const hex = Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  if (hex !== DEV_HASH) return false;
  await Preferences.set({ key: DEV_KEY, value: '1' });
  return true;
}

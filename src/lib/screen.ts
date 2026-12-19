// 畫面理解（v0.50.113）：Android 無障礙服務讀目前畫面元素、CEO 代點。
// 授權只能由使用者在系統「無障礙」設定手動開啟，App 無法代開；
// 密碼／付款元素原生端寫死拒絕（ScreenAccessibilityService.tapRefusal）。
// iOS／網頁沒有對應 API，工具會明說不支援。

import { registerPlugin } from '@capacitor/core';
import { isAndroidNative } from './scheduleNative';
import {
  findScreenElementByText,
  formatScreenSnapshot,
  screenTapRefusal,
  type ScreenSnapshot,
} from './screenCore';

export type { ScreenElement, ScreenSnapshot } from './screenCore';

export interface ScreenStatus {
  supported: boolean;
  enabled: boolean;
  running: boolean;
  package: string;
}

interface ScreenNativePlugin {
  screenStatus(): Promise<ScreenStatus>;
  screenOpenSettings(): Promise<{ ok: boolean }>;
  screenRead(): Promise<ScreenSnapshot>;
  screenTap(options: {
    elementId?: string;
    text?: string;
    x?: number;
    y?: number;
  }): Promise<{
    ok: boolean;
    refused?: boolean;
    error?: string;
    elementId?: string;
    text?: string;
    x?: number;
    y?: number;
  }>;
}

const ScreenNative = registerPlugin<ScreenNativePlugin>('Screen');

export async function screenStatus(): Promise<ScreenStatus> {
  if (!isAndroidNative()) {
    return { supported: false, enabled: false, running: false, package: '' };
  }
  try {
    return await ScreenNative.screenStatus();
  } catch {
    return { supported: true, enabled: false, running: false, package: '' };
  }
}

/** 跳系統「無障礙」設定頁（使用者手動開啟本 App 的服務） */
export async function openScreenSettings(): Promise<boolean> {
  if (!isAndroidNative()) return false;
  try {
    const r = await ScreenNative.screenOpenSettings();
    return !!r.ok;
  } catch {
    return false;
  }
}

const NOT_GRANTED =
  '還沒開啟畫面理解授權，所以讀不到目前畫面。請使用者到「設定 → CEO」分頁的「畫面理解」卡片，' +
  '點「開啟無障礙設定」，在系統設定裡找到「AI智能公司畫面理解」並開啟（Android 規定要使用者手動開，App 不能代開；只要做一次。若開關是灰的，先到系統設定→應用程式→AI智能公司→右上選單「允許受限制的設定」，再回無障礙開啟）。';

/** CEO 工具 screen_read：讀目前畫面元素清單（[eN] 格式，比照 browse_web） */
export async function toolScreenRead(): Promise<string> {
  if (!isAndroidNative()) {
    return '畫面理解只有 Android App 能用（iOS／網頁沒有無障礙讀畫面 API）。';
  }
  let snap: ScreenSnapshot;
  try {
    snap = await ScreenNative.screenRead();
  } catch (e) {
    return '讀畫面失敗：' + (e instanceof Error ? e.message : String(e));
  }
  if (!snap.ok) {
    return snap.enabled ? snap.error || '讀不到目前畫面，稍等再試。' : NOT_GRANTED;
  }
  return formatScreenSnapshot(snap);
}

/**
 * CEO 工具 screen_tap：點一個元素（elementId／text／x,y 三選一）。
 * 先讀一次新快照在 JS 擋敏感元素（給清楚理由），原生端再擋一次；
 * 點完等畫面反應後自動回新快照，模型不用再多一輪 screen_read。
 */
export async function toolScreenTap(args: Record<string, unknown>): Promise<string> {
  if (!isAndroidNative()) {
    return '畫面理解只有 Android App 能用（iOS／網頁沒有無障礙代點 API）。';
  }
  const elementId = String(args.elementId ?? args.element_id ?? args.id ?? '').trim();
  const text = String(args.text ?? '').trim();
  const x = Number(args.x);
  const y = Number(args.y);
  const hasXY = Number.isFinite(x) && Number.isFinite(y) && args.x !== undefined && args.y !== undefined;
  if (!elementId && !text && !hasXY) {
    return 'screen_tap 要給 elementId（screen_read 的 [eN]）、text（元素文字）或 x/y 座標其中一種。先 screen_read 看畫面再點。';
  }

  // 點之前先讀新快照：確認元素還在、且不是密碼／付款（原生也會再擋）
  let snap: ScreenSnapshot;
  try {
    snap = await ScreenNative.screenRead();
  } catch (e) {
    return '讀畫面失敗：' + (e instanceof Error ? e.message : String(e));
  }
  if (!snap.ok) return snap.enabled ? snap.error || '讀不到目前畫面。' : NOT_GRANTED;

  if (elementId || text) {
    const target = elementId
      ? snap.elements.find((e) => e.id === elementId.toLowerCase())
      : findScreenElementByText(snap.elements, text);
    if (!target) {
      return (
        '目前畫面找不到' + (elementId ? ' [' + elementId + ']' : '「' + text + '」') +
        '（畫面可能已變）。以下是最新畫面，重新挑一個再點：\n' + formatScreenSnapshot(snap)
      );
    }
    const refusal = screenTapRefusal(target);
    if (refusal) return '不能點：' + refusal + '。停下來告訴使用者，讓他自己操作這一步。';
  }

  let r: Awaited<ReturnType<ScreenNativePlugin['screenTap']>>;
  try {
    r = await ScreenNative.screenTap(
      elementId ? { elementId } : text ? { text } : { x: Math.round(x), y: Math.round(y) },
    );
  } catch (e) {
    return '代點失敗：' + (e instanceof Error ? e.message : String(e));
  }
  if (!r.ok) {
    return (r.refused ? '不能點：' : '代點失敗：') + (r.error || '未知原因');
  }
  const what = r.text ? '「' + r.text + '」' : r.elementId ? '[' + r.elementId + ']' : r.x + ',' + r.y;
  // 等畫面反應一下再讀新快照，模型直接看結果決定下一步
  await new Promise((resolve) => setTimeout(resolve, 900));
  try {
    const after = await ScreenNative.screenRead();
    if (after.ok) {
      return '已點 ' + what + '。點完後的畫面：\n' + formatScreenSnapshot(after);
    }
  } catch {
    /* 讀不到就只回報已點 */
  }
  return '已點 ' + what + '。請再 screen_read 確認畫面變化。';
}

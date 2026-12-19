// 工具列按鈕長按拖曳排序：順序記在 localStorage，每個工具列各自一份。
// 元素只要加 data-drag-id，flex 排列的容器套上 bind 即可。

import { useEffect, useRef, useState } from 'react';
import { backupCorruptValue } from './storageCore';

const PREFIX = 'ai_company_drag_order_v1_';

function loadOrder(key: string, ids: string[]): string[] {
  let saved: string[] = [];
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(PREFIX + key);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) saved = parsed.filter((x): x is string => typeof x === 'string');
      else backupCorruptValue(PREFIX + key, raw);
    }
  } catch {
    if (raw) backupCorruptValue(PREFIX + key, raw);
    saved = [];
  }
  return mergeOrder(saved, ids);
}

function mergeOrder(saved: string[], ids: string[]): string[] {
  const known = new Set(ids);
  const out = saved.filter((id) => known.has(id));
  for (const id of ids) if (!out.includes(id)) out.push(id);
  return out;
}

export function useDragOrder(key: string, ids: string[]) {
  const idsKey = ids.join('|');
  const [order, setOrder] = useState<string[]>(() => loadOrder(key, ids));
  const orderRef = useRef(order);
  orderRef.current = order;
  const idsRef = useRef(ids);
  idsRef.current = ids;
  const containerRef = useRef<HTMLDivElement | null>(null);
  const dragId = useRef('');
  const timer = useRef<number | null>(null);
  const startPos = useRef({ x: 0, y: 0 });
  const suppressClick = useRef(false);
  const activePid = useRef<number | null>(null);
  const unblock = useRef<(() => void) | null>(null);
  const [draggingId, setDraggingId] = useState('');

  useEffect(() => {
    setOrder((prev) => {
      const next = mergeOrder(prev, idsRef.current);
      return next.join('|') === prev.join('|') ? prev : next;
    });
  }, [idsKey]);

  useEffect(
    () => () => {
      if (timer.current) window.clearTimeout(timer.current);
      if (unblock.current) {
        unblock.current();
        unblock.current = null;
      }
    },
    [],
  );

  function releaseTouchBlock(): void {
    if (unblock.current) {
      unblock.current();
      unblock.current = null;
    }
  }

  function save(next: string[]): void {
    try {
      localStorage.setItem(PREFIX + key, JSON.stringify(next));
    } catch {
      /* 存不下就算了 */
    }
  }

  function clearTimer(): void {
    if (timer.current) {
      window.clearTimeout(timer.current);
      timer.current = null;
    }
  }

  function onPointerDown(e: React.PointerEvent<HTMLDivElement>): void {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const target = e.target as HTMLElement | null;
    const el = target?.closest?.('[data-drag-id]') as HTMLElement | null;
    if (!el || !containerRef.current?.contains(el)) return;
    const id = el.getAttribute('data-drag-id') || '';
    if (!id) return;
    const pid = e.pointerId;
    activePid.current = pid;
    startPos.current = { x: e.clientX, y: e.clientY };
    clearTimer();
    timer.current = window.setTimeout(() => {
      dragId.current = id;
      setDraggingId(id);
      // 長按後才擋住頁面滑動；還沒長按時手指滑動照常左右捲動工具列
      const block = (ev: TouchEvent) => {
        if (dragId.current) ev.preventDefault();
      };
      const endDrag = () => finish();
      document.addEventListener('touchmove', block, { passive: false });
      // 手指放開的位置不一定在工具列裡，掛在整個畫面上才不會漏掉收尾與儲存
      window.addEventListener('pointerup', endDrag);
      window.addEventListener('pointercancel', endDrag);
      unblock.current = () => {
        document.removeEventListener('touchmove', block);
        window.removeEventListener('pointerup', endDrag);
        window.removeEventListener('pointercancel', endDrag);
      };
      try {
        containerRef.current?.setPointerCapture?.(pid);
      } catch {
        /* 不能抓就算了 */
      }
      try {
        if (navigator.vibrate) navigator.vibrate(8);
      } catch {
        /* ignore */
      }
    }, 450);
  }

  function onPointerMove(e: React.PointerEvent<HTMLDivElement>): void {
    if (!dragId.current) {
      if (
        timer.current &&
        Math.hypot(e.clientX - startPos.current.x, e.clientY - startPos.current.y) > 8
      ) {
        clearTimer();
      }
      return;
    }
    e.preventDefault();
    const under = document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null;
    const over = under?.closest?.('[data-drag-id]') as HTMLElement | null;
    if (!over || !containerRef.current?.contains(over)) return;
    const overId = over.getAttribute('data-drag-id') || '';
    const cur = dragId.current;
    if (!overId || overId === cur) return;
    const prev = orderRef.current;
    const from = prev.indexOf(cur);
    const to = prev.indexOf(overId);
    if (from < 0 || to < 0) return;
    const next = prev.slice();
    next.splice(from, 1);
    next.splice(to, 0, cur);
    orderRef.current = next;
    setOrder(next);
    // 每換一次位置就馬上存，就算 App 被關掉也不會不見
    save(next);
  }

  function finish(): void {
    clearTimer();
    releaseTouchBlock();
    if (dragId.current) {
      dragId.current = '';
      setDraggingId('');
      suppressClick.current = true;
      window.setTimeout(() => {
        suppressClick.current = false;
      }, 80);
      save(orderRef.current);
      try {
        const pid = activePid.current;
        if (pid != null && containerRef.current?.hasPointerCapture?.(pid)) {
          containerRef.current.releasePointerCapture(pid);
        }
      } catch {
        /* ignore */
      }
      activePid.current = null;
    }
  }

  function onClickCapture(e: React.MouseEvent): void {
    if (suppressClick.current) {
      e.preventDefault();
      e.stopPropagation();
    }
  }

  function indexOf(id: string): number {
    const i = order.indexOf(id);
    if (i >= 0) return i;
    const j = ids.indexOf(id);
    return j >= 0 ? 1000 + j : 2000;
  }

  function styleFor(id: string): React.CSSProperties {
    const base: React.CSSProperties = { order: indexOf(id) };
    if (draggingId === id) {
      base.opacity = 0.45;
      base.transform = 'scale(0.94)';
    }
    return base;
  }

  return {
    order,
    draggingId,
    dragClass: draggingId ? ' drag-active' : '',
    indexOf,
    styleFor,
    bind: {
      ref: containerRef,
      onPointerDown,
      onPointerMove,
      onPointerUp: finish,
      onPointerCancel: finish,
      onClickCapture,
    },
  };
}

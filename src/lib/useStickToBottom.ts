import { useCallback, useEffect, useRef, type RefObject } from 'react';

/**
 * 對話頁自動捲到最新訊息：
 * - 進到頁面一律先捲到最底（分頁共用同一個捲動容器，舊位置會留著，不能再沿用）。
 * - 內容變多就往下跟，但只在使用者本來就貼著底部時才捲：
 *   正在往上看歷史時不會被拉回來；自己滑回底部就又恢復跟隨。
 * - 回傳 forceScroll()：送出訊息時呼叫，強制重新跟隨並捲到底。
 * - 用 ResizeObserver 盯內容高度，圖片、Markdown、鍵盤讓內容晚一點長高時也補捲。
 */
export function useStickToBottom(
  anchor: RefObject<HTMLElement | null>,
  trigger: unknown,
  enabled = true,
): () => void {
  const stick = useRef(true);
  const box = useRef<HTMLElement | null>(null);

  const scrollBottom = useCallback(() => {
    const el = box.current;
    if (el) el.scrollTop = el.scrollHeight;
    else window.scrollTo({ top: document.documentElement.scrollHeight });
  }, []);

  useEffect(() => {
    const node = anchor.current;
    if (!node) return;
    let el: HTMLElement | null = node.parentElement;
    while (el) {
      const s = getComputedStyle(el);
      if (/(auto|scroll)/.test(s.overflowY)) break;
      el = el.parentElement;
    }
    box.current = el;

    const onScroll = () => {
      if (el) {
        stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 160;
      } else {
        const h = document.documentElement;
        stick.current = h.scrollHeight - window.scrollY - window.innerHeight < 160;
      }
    };
    onScroll();
    // 進頁一律先當成要跟最新訊息，不管容器裡還留著上一個分頁的舊位置
    stick.current = true;
    const target: HTMLElement | Window = el ?? window;
    target.addEventListener('scroll', onScroll, { passive: true });

    let raf1 = 0;
    let raf2 = 0;
    raf1 = requestAnimationFrame(() => {
      scrollBottom();
      raf2 = requestAnimationFrame(scrollBottom);
    });

    // 內容晚長高也補捲（圖片、Markdown 重排、鍵盤彈出）
    const content = node.parentElement;
    let ro: ResizeObserver | null = null;
    if (content && typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => {
        if (stick.current && enabled) scrollBottom();
      });
      ro.observe(content);
    }
    const onResize = () => {
      if (stick.current && enabled) scrollBottom();
    };
    window.addEventListener('resize', onResize);

    return () => {
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
      ro?.disconnect();
      window.removeEventListener('resize', onResize);
      target.removeEventListener('scroll', onScroll);
      box.current = null;
    };
  }, [anchor, enabled, scrollBottom]);

  useEffect(() => {
    if (!enabled || !stick.current) return;
    const raf = requestAnimationFrame(scrollBottom);
    return () => cancelAnimationFrame(raf);
  }, [trigger, enabled, scrollBottom]);

  return useCallback(() => {
    stick.current = true;
    scrollBottom();
    requestAnimationFrame(scrollBottom);
  }, [scrollBottom]);
}

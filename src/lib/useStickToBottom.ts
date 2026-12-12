import { useEffect, useRef, type RefObject } from 'react';

/**
 * 內容變多就自動捲到最下面，但只在使用者本來就貼著底部時才捲：
 * 正在往上看歷史時不會被拉回來；自己滑回底部就又恢復跟隨。
 * 對話頁與瀏覽器頁的捲動容器都是 `.app-main`，這裡自己往上找第一個可捲動的祖先。
 */
export function useStickToBottom(
  anchor: RefObject<HTMLElement | null>,
  trigger: unknown,
  enabled = true,
) {
  const stick = useRef(true);
  const box = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const node = anchor.current;
    let el: HTMLElement | null = node?.parentElement ?? null;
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
    const target: HTMLElement | Window = el ?? window;
    target.addEventListener('scroll', onScroll, { passive: true });
    return () => target.removeEventListener('scroll', onScroll);
  }, [anchor]);

  useEffect(() => {
    if (!enabled || !stick.current) return;
    const el = box.current;
    if (el) el.scrollTop = el.scrollHeight;
    else window.scrollTo({ top: document.documentElement.scrollHeight });
  }, [trigger, enabled]);
}

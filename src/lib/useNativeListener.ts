import { useEffect, useRef } from 'react';

interface ListenerHandle {
  remove: () => void | Promise<void>;
}

/**
 * 原生事件監聽 alive guard（v0.50.92）：addListener 是 async，
 * 元件在註冊完成前卸載時，handle 一回來立刻移除，handler 也不再被呼叫。
 */
export function useNativeListener<T>(
  enabled: boolean,
  subscribe: (handler: (event: T) => void) => Promise<ListenerHandle>,
  handler: (event: T) => void,
  deps: unknown[] = [],
): void {
  const handlerRef = useRef(handler);
  handlerRef.current = handler;
  const subscribeRef = useRef(subscribe);
  subscribeRef.current = subscribe;
  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    let handle: ListenerHandle | null = null;
    void subscribeRef
      .current((event) => {
        if (alive) handlerRef.current(event);
      })
      .then((h) => {
        if (!alive) void h.remove();
        else handle = h;
      })
      .catch(() => undefined);
    return () => {
      alive = false;
      void handle?.remove();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, ...deps]);
}

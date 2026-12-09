import {
  listen,
  type EventCallback,
  type EventName,
  type Options,
  type UnlistenFn,
} from "@tauri-apps/api/event";

/**
 * React `useEffect` 安全的 Tauri 事件订阅包装：
 * 解决组件在 `listen()` Promise 尚未返回时就卸载或切换依赖导致的永久监听泄露
 * （旧写法 `let off; listen(...).then(f => off = f); return () => off?.()` 在快切时
 * cleanup 先跑、`off` 仍空，随后返回的取消函数再也无人调用）。
 */
export function safeListen<T = unknown>(
  event: EventName,
  handler: EventCallback<T>,
  options?: Options & { onError?: (err: unknown) => void },
): () => void {
  let disposed = false;
  let unlisten: UnlistenFn | null = null;
  const { onError, ...listenOptions } = options ?? {};
  const wrapped: EventCallback<T> = (ev) => {
    if (!disposed) handler(ev);
  };
  const promise =
    Object.keys(listenOptions).length > 0
      ? listen<T>(event, wrapped, listenOptions)
      : listen<T>(event, wrapped);
  void promise
    .then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    })
    .catch((err) => {
      if (!disposed) onError?.(err);
    });
  return () => {
    disposed = true;
    const fn = unlisten;
    unlisten = null;
    fn?.();
  };
}

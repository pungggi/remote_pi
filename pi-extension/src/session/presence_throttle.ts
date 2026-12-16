/**
 * Plan/182 — rate limit for presence updates (`peer_meta` frames).
 *
 * The inbox depth changes with every message. During a flood a frame per
 * change would cost more than the messages: the first change goes out at once
 * (an idle peer that just received its first message is visible to the next
 * ACK), the rest of the window collapses into one trailing frame that carries
 * the latest value. At most one frame per window, and the last value always
 * arrives.
 */

/** Window of the throttle. Also the staleness bound of a published value. */
export const PRESENCE_COALESCE_MS = 100;

export interface ThrottledPublisher<T> {
  /** Publish now, or fold into the trailing frame while a window is open. */
  push(value: T): void;
  /** Drop the trailing frame and the timer. Nothing is published afterwards. */
  dispose(): void;
}

export function throttleLatest<T>(
  publish: (value: T) => void,
  windowMs: number = PRESENCE_COALESCE_MS,
): ThrottledPublisher<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let hasTrailing = false;
  let trailing: T | undefined;
  let disposed = false;

  const openWindow = (): void => {
    if (disposed) return;
    timer = setTimeout(() => {
      timer = null;
      if (disposed || !hasTrailing) return;
      const value = trailing as T;
      hasTrailing = false;
      trailing = undefined;
      publish(value);
      openWindow();
    }, windowMs);
    // The window must not keep a finished process alive.
    timer.unref?.();
  };

  return {
    push(value: T): void {
      if (disposed) return;
      if (timer) {
        trailing = value;
        hasTrailing = true;
        return;
      }
      publish(value);
      openWindow();
    },
    dispose(): void {
      disposed = true;
      if (timer) clearTimeout(timer);
      timer = null;
      hasTrailing = false;
      trailing = undefined;
    },
  };
}

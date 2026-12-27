/** setTimeout fires immediately for delays above 2^31-1 ms. */
const MAX_TIMEOUT_MS = 2_147_483_647;

/** Throws unless `value` is usable as a deadline in ms (`0` disables it). */
export function assertTimeoutMs(name: string, value: number): void {
  if (!Number.isFinite(value) || value < 0 || value > MAX_TIMEOUT_MS) {
    throw new Error(
      `${name} must be a non-negative number up to ${MAX_TIMEOUT_MS} (0 disables); got ${value}`,
    );
  }
}

/**
 * Run `work` with a deadline. On expiry the signal passed to `work` is aborted and the returned
 * promise rejects, whether or not `work` honors the signal. `timeoutMs` 0 disables the deadline.
 */
export async function withDeadline<T>(
  label: string,
  timeoutMs: number,
  work: (signal: AbortSignal) => T | Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  // The async wrapper turns a synchronous throw from `work` into a rejection.
  const pending = (async () => work(controller.signal))();
  if (timeoutMs === 0) return pending;
  pending.catch(() => {}); // a late rejection after the deadline must not be unhandled
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`${label} timed out after ${timeoutMs}ms`);
      controller.abort(err);
      reject(err);
    }, timeoutMs);
  });
  try {
    return await Promise.race([pending, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

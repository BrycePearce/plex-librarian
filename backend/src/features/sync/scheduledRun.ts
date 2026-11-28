type StartedSync = { syncId: number } | { conflict: number };
type OnTimeout = () => void;

// Release the failed run before starting the backoff. Each retry is a fresh
// full sync, subject to the same server, schedule and exclusivity checks.
export function runWithScheduledRetries(
  start: (onTimeout: OnTimeout) => StartedSync,
  retry: (onTimeout: OnTimeout) => Promise<void>,
  defer = (callback: () => void, delayMs: number) => Deno.unrefTimer(setTimeout(callback, delayMs)),
): StartedSync {
  const delaysMinutes = [5, 15];
  function queueRetry(index: number): void {
    const minutes = delaysMinutes[index];
    if (minutes === undefined) return;
    const delayMs = minutes * 60_000 * (1 + Math.random() * 0.1);
    console.log(
      `Auto-sync: timed out; checking for retry ${index + 1} in ${Math.round(delayMs / 1000)}s`,
    );
    defer(() => {
      void retry(() => queueRetry(index + 1)).catch((err) => {
        console.error('Auto-sync: retry check failed:', err);
      });
    }, delayMs);
  }
  return start(() => queueRetry(0));
}

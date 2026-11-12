import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * The app's database is reached over HTTP, and a call can fail or stall for a moment (a session check that does not answer, a gateway
 * that times out) although the same call works a second later. Reads, and writes that are safe to repeat, go through `withRetry`. What it
 * had to do is reported to the step that is running, so that a slow service shows in the trace of the step afterwards.
 */
export const retryPolicy = {
  tries: 3,
  /** Waits before the second and before the third try. */
  pausesMs: [300, 1_200],
  /**
   * A read that has not answered by then is given up on and asked again (the platform's own limit for a call is 30 s). A write is never abandoned: an
   * attempt that is given up on may still go through, and two attempts of a write must not overlap, so a write waits for the platform's limit.
   */
  readAttemptMs: 15_000,
  /** A call that took this long is reported to the trace of the step, answered or not. */
  slowMs: 5_000,
};

const TRANSIENT_STATUSES = new Set([401, 408, 425, 429, 500, 502, 503, 504]);
const TRANSIENT_TEXT = [
  /\btimed out after \d+\s*ms\b/i,
  /^The database did not answer within\b/,
  /^(?:UserThrown:\s*)?HTTP Error (?:401|408|425|429|500|502|503|504)\b/i,
  /\b(?:fetch failed|socket hang up|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|UND_ERR_\w+|network ?error|other side closed)\b/i,
  /Failed to extract result from \w+ mutation/i,
  /\b(?:deadlock|timeout expired|temporarily unavailable|service unavailable|too many requests|throttl)/i,
];

/** Whether a failed database call is worth repeating: the service did not answer or refused for a moment, as opposed to a request it understood and rejected. */
export function isTransientDataError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const status = (error as { status?: unknown }).status;
  if (typeof status === 'number' && TRANSIENT_STATUSES.has(status)) return true;
  return TRANSIENT_TEXT.some((pattern) => pattern.test(error.message.trim()));
}

/** What the step that is running wants to know about its database calls. */
export interface DataObserver {
  slow(label: string, ms: number): void;
  retry(label: string, attempt: number, error: unknown, ms: number): void;
  /** True once the step has no time left for another attempt. */
  expired?(): boolean;
}
const observers = new AsyncLocalStorage<DataObserver>();
/** Runs `work` so that every database call it makes, however deep, reports to `observer`. */
export const observeData = <T>(observer: DataObserver, work: () => Promise<T>): Promise<T> => observers.run(observer, work);

const pause = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

export interface RetryOptions {
  /** A read is abandoned when it is slow; a write is not (see `retryPolicy.readAttemptMs`). */
  kind?: 'read' | 'write';
  tries?: number;
  /** An explicit limit for an attempt, whatever the kind. */
  attemptMs?: number;
  /** Not reported to the step: the trace of the step writes through here too, and must not make a trace event of its own writes. */
  quiet?: boolean;
}

/**
 * Runs `work` and, when the service did not answer or refused for a moment, runs it again (a few times, with short waits). A read that is slower
 * than its limit is abandoned, not cancelled; a write is waited for (the platform ends every call after 30 s), so that two attempts of a write
 * never run at once. `work` must be safe to run again.
 */
export async function withRetry<T>(label: string, work: () => Promise<T>, options: RetryOptions = {}): Promise<T> {
  const tries = options.tries ?? retryPolicy.tries;
  const limit = options.attemptMs ?? (options.kind === 'write' ? undefined : retryPolicy.readAttemptMs);
  const observer = options.quiet ? undefined : observers.getStore();
  for (let attempt = 1; ; attempt++) {
    const started = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const attemptWork = work();
      const value = limit === undefined ? await attemptWork : await Promise.race([
        attemptWork,
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`The database did not answer within ${Math.max(1, Math.round(limit / 1000))} s.`)), limit); }),
      ]);
      const took = Date.now() - started;
      if (took >= retryPolicy.slowMs) observer?.slow(label, took);
      return value;
    } catch (error) {
      if (attempt >= tries || !isTransientDataError(error) || observer?.expired?.()) throw error;
      observer?.retry(label, attempt, error, Date.now() - started);
    } finally {
      clearTimeout(timer);
    }
    await pause(retryPolicy.pausesMs[attempt - 1] ?? retryPolicy.pausesMs.at(-1) ?? 0);
  }
}

/** Runs `work` for every item, at most `size` at a time, and keeps the order of the results. The first failure stops the items that have not started. */
export async function pool<T, R>(items: readonly T[], size: number, work: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  let failed = false;
  const worker = async () => {
    for (;;) {
      const index = next++;
      if (failed || index >= items.length) return;
      try {
        results[index] = await work(items[index], index);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, worker));
  return results;
}

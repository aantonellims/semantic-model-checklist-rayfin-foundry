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
   * A read that has not answered by then is asked again, and the first request is kept: the first answer wins. A capacity that Fabric throttles delays
   * every interactive request by 20 s, so an answer that comes after 20 or 40 s is a slow one, not a lost one, and giving up on it would fail every
   * read for as long as the throttling lasts. A write is never asked again while it is running: two attempts of a write must not overlap, so a write
   * waits for the platform's limit.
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
  /** A read is asked again when it is slow, and a write is not (see `retryPolicy.readAttemptMs`). */
  kind?: 'read' | 'write';
  tries?: number;
  /** An explicit limit for an attempt, whatever the kind. */
  attemptMs?: number;
  /** Not reported to the step: the trace of the step writes through here too, and must not make a trace event of its own writes. */
  quiet?: boolean;
}

const pauseAfter = (attempt: number): number => retryPolicy.pausesMs[attempt - 1] ?? retryPolicy.pausesMs.at(-1) ?? 0;

/**
 * Runs `work` and, when the service did not answer or refused for a moment, runs it again (a few times, with short waits). A read that has not
 * answered within its limit is asked again while the first request keeps running, and the first answer is the answer: a request that is only slow
 * (a throttled capacity answers after 20 or 40 s) still succeeds, and one that is lost is replaced. A write is waited for (the platform ends every
 * call after 30 s), so that two attempts of a write never run at once. `work` must be safe to run again.
 */
export async function withRetry<T>(label: string, work: () => Promise<T>, options: RetryOptions = {}): Promise<T> {
  const tries = options.tries ?? retryPolicy.tries;
  const limit = options.attemptMs ?? (options.kind === 'write' ? undefined : retryPolicy.readAttemptMs);
  const observer = options.quiet ? undefined : observers.getStore();
  if (limit !== undefined) return await askAgain(label, work, tries, limit, observer);
  for (let attempt = 1; ; attempt++) {
    const started = Date.now();
    try {
      const value = await work();
      const took = Date.now() - started;
      if (took >= retryPolicy.slowMs) observer?.slow(label, took);
      return value;
    } catch (error) {
      if (attempt >= tries || !isTransientDataError(error) || observer?.expired?.()) throw error;
      observer?.retry(label, attempt, error, Date.now() - started);
    }
    await pause(pauseAfter(attempt));
  }
}

/**
 * The read side of `withRetry`. A request that has not answered within `limit` is followed by another one, and the first answer wins, whichever request
 * it comes from. A request that failed for a moment is followed by another one after a short wait. Once every try has been made, the call is given up
 * when the last request has had its own `limit` to answer; what answers after that is ignored.
 */
function askAgain<T>(label: string, work: () => Promise<T>, tries: number, limit: number, observer: DataObserver | undefined): Promise<T> {
  const noAnswer = () => new Error(`The database did not answer within ${Math.max(1, Math.round(limit / 1000))} s.`);
  return new Promise<T>((resolve, reject) => {
    const firstAt = Date.now();
    const timers = new Set<ReturnType<typeof setTimeout>>();
    let started = 0;
    let running = 0;
    let over = false;
    const finish = (conclude: () => void) => {
      if (over) return;
      over = true;
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      conclude();
    };
    const after = (ms: number, run: () => void) => {
      const timer = setTimeout(() => { timers.delete(timer); run(); }, ms);
      timers.add(timer);
      return timer;
    };
    const ask = () => {
      if (over) return;
      const attempt = ++started;
      const at = Date.now();
      let followed = false;
      running++;
      const patience = after(limit, () => {
        if (attempt >= tries || observer?.expired?.()) {
          finish(() => reject(noAnswer()));
          return;
        }
        followed = true;
        observer?.retry(label, attempt, noAnswer(), Date.now() - at);
        ask();
      });
      let request: Promise<T>;
      try {
        request = work();
      } catch (error) {
        request = Promise.reject(error);
      }
      request.then((value) => {
        running--;
        if (over) return;
        const took = Date.now() - firstAt;
        if (took >= retryPolicy.slowMs) observer?.slow(label, took);
        finish(() => resolve(value));
      }, (error: unknown) => {
        running--;
        if (over) return;
        clearTimeout(patience);
        timers.delete(patience);
        if (!isTransientDataError(error) || observer?.expired?.()) {
          finish(() => reject(error));
          return;
        }
        if (!followed) observer?.retry(label, attempt, error, Date.now() - at);
        if (started >= tries) {
          // Nothing more will be asked: the requests that are still running have one last limit to answer.
          if (running === 0) finish(() => reject(error));
          else after(limit, () => finish(() => reject(error)));
        } else if (!followed) {
          after(pauseAfter(attempt), ask);
        }
      });
    };
    ask();
  });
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

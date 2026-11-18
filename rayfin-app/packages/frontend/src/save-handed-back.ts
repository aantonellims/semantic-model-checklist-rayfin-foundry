import { functionOutput, message, object } from '@/review-data';
import { isSessionLost, READ_PAUSES_MS, READ_TIMEOUT_MS, SAVE_PAUSES_MS, SAVE_TIMEOUT_MS } from '@/session-recovery';

/** The server saves only results it sealed for this review and this person: when it refuses them, no later try changes that. */
const REFUSED = /do not come from this review|out-of-scope/i;

const wait = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });
export const seconds = (ms: number) => (ms < 1_000 ? 'a moment' : `${Math.round(ms / 1_000)} s`);

/**
 * The gateway refused the Rayfin session itself, which the library had already tried to renew: the session ended. A function that reports a refused
 * call to its own database arrives with another status and only the same words ("HTTP Error 401"): that is a database that did not accept the
 * request, and it may accept it a moment later (on 2026-11-12 a step could not save its verdicts for that reason, and the next call went through).
 */
const sessionEnded = (failure: unknown) => isSessionLost(failure) && (failure as { status?: unknown }).status === 401;

export type SaveOutcome =
  | { ok: true; answer: Record<string, unknown> }
  /**
   * refused: the server will never save these results; session: the Rayfin session ended; stopped: the person stopped the run while the page
   * waited; database: every try failed (the database did not answer, or refused).
   */
  | { ok: false; failure: unknown; why: 'refused' | 'session' | 'stopped' | 'database' };

/**
 * Asks the server to save the results that a step handed back, and asks again, with growing waits, when the database does not accept them:
 * the checks they came from are expensive, and the database is usually only busy. It never throws: what stopped it says why.
 */
export async function saveHandedBack(
  save: (timeoutMs: number) => Promise<unknown>,
  options: { names: string; announce: (text: string) => void; stopped: () => boolean; pauses?: readonly number[] },
): Promise<SaveOutcome> {
  const pauses = options.pauses ?? SAVE_PAUSES_MS;
  const tries = pauses.length + 1;
  for (let attempt = 1; ; attempt++) {
    options.announce(attempt === 1 ? `Saving the results of ${options.names}...` : `Saving the results of ${options.names} (try ${attempt} of ${tries})...`);
    try {
      return { ok: true, answer: object(functionOutput(await save(SAVE_TIMEOUT_MS))) };
    } catch (failure) {
      if (sessionEnded(failure)) return { ok: false, failure, why: 'session' };
      if (REFUSED.test(message(failure))) return { ok: false, failure, why: 'refused' };
      const pause = pauses[attempt - 1];
      if (pause === undefined) return { ok: false, failure, why: 'database' };
      if (options.stopped()) return { ok: false, failure, why: 'stopped' };
      options.announce(`The database is slow to accept the results of ${options.names}. Trying again in ${seconds(pause)} (try ${attempt + 1} of ${tries})...`);
      await wait(pause);
      if (options.stopped()) return { ok: false, failure, why: 'stopped' };
    }
  }
}

/**
 * Asks for something the database holds, again after a short wait when the call fails (never when the session ended): a read is safe to repeat.
 * `shouldRetry` can tell a failure that waiting will not change from one that it may. `onWait` hears of each wait before it starts, so that the
 * page can say that it is waiting.
 */
export async function readWithRetry<T>(
  read: (timeoutMs: number) => Promise<T>, pauses: readonly number[] = READ_PAUSES_MS,
  options: { shouldRetry?: (failure: unknown) => boolean; onWait?: (wait: { attempt: number; tries: number; pauseMs: number; failure: unknown }) => void } = {},
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await read(READ_TIMEOUT_MS);
    } catch (failure) {
      if (sessionEnded(failure) || attempt >= pauses.length || options.shouldRetry?.(failure) === false) throw failure;
      options.onWait?.({ attempt: attempt + 1, tries: pauses.length + 1, pauseMs: pauses[attempt], failure });
      await wait(pauses[attempt]);
    }
  }
}

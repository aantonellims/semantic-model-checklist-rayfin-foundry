import { CapacityLimitError } from '@/capacity';

/**
 * When the Rayfin session ends in the middle of a review, everything already checked is saved on the server, but the page can no
 * longer call the backend. The app remembers which review was running so that, once the session is back (a reload re-establishes
 * it, silently inside Fabric and with one sign-in on a standalone tab), that review is restored and carries on.
 */
const KEY = 'smc.interruptedReview';
/** Long enough for a sign-in and a reload, short enough that an old marker never restarts work nobody is waiting for. */
const MAX_AGE_MS = 15 * 60_000;

/** What the user reads when the session was rejected; the app also recognises it to offer the reconnect button. */
export const SESSION_ENDED = 'Your Fabric session ended, so the app could not continue.';

/** The SDK reports a rejected session as an HTTP 401 error whose text is only "HTTP Error 401", because the gateway sends no message. */
export function isSessionLost(error: unknown): boolean {
  return error instanceof Error && ((error as { status?: unknown }).status === 401 || /^(?:UserThrown:\s*)?HTTP Error 401\b/.test(error.message));
}

/**
 * A step the server never answered: the browser gave up waiting, the connection dropped or the gateway failed, the platform reports
 * that its request to the function host failed, or the server itself reports that the step ran out of time before it could answer.
 * Nothing says whether the step ran, so the page asks the server what it saved before it decides what to repeat. A lost session is
 * a different problem.
 */
export function isStepLost(error: unknown): boolean {
  // The page's own explanations quote the reason of an earlier failure, which can read like a lost step; they are final.
  if (!(error instanceof Error) || error instanceof LostStepError || error instanceof UnsavedVerdictsError || error instanceof CapacityLimitError || isSessionLost(error)) return false;
  const text = error.message.replace(/^UserThrown:\s*/, '').trim();
  return /\btimed out after \d+\s*ms\b/i.test(text)
    || /^The step did not finish in time\b/.test(text)
    // Seen on 2026-11-08: Fabric ended the request about two minutes in with this text while the step went on, finished and saved its verdict.
    || /^The request for workload '[^']+' of capacity '[^']+' failed\.?$/i.test(text)
    || /^(?:TypeError:\s*)?(?:failed to fetch|load failed|network request failed|networkerror when attempting to fetch resource\.?)$/i.test(text)
    || /^HTTP Error (?:408|500|502|503|504)$/.test(text);
}

/** How long the page waits before it repeats a step that never answered, so that a slow server step finishes (or is stopped) first. */
export const LOST_STEP_PAUSE_MS = 15_000;

/**
 * After a request is lost the step can still be running: the server stops a step by itself after 230 s and the platform aborts any call at
 * 250 s, so the page looks for the step's verdicts every `pollMs` until `stepCeilingMs` have passed since the step was sent, and repeats
 * only what is still missing then. (An object, with the clock in it, so that the tests can shorten and control the waits.)
 */
export const recoveryTiming = { pollMs: 10_000, stepCeilingMs: 240_000, now: () => Date.now() };

/** A check whose step did not answer even when repeated on its own; the message already says what to do next. */
export class LostStepError extends Error {}

/** A step that finished its checks but whose results could not be saved, not even by the page; the message already says what to do next. */
export class UnsavedVerdictsError extends Error {}

/**
 * How the page saves the results that a step handed back because the database did not accept them: the waits between its tries (the database
 * is the slow one, not the step, so these are longer than a blink) and how long one try may take. When every try fails, the results stay in
 * this browser tab until the person saves them, so the checks are never run again for want of a database that was busy.
 */
export const SAVE_PAUSES_MS: readonly number[] = [3_000, 15_000, 45_000];
export const SAVE_TIMEOUT_MS = 100_000;

/** How the page asks for the review while the database may be struggling: the tries it makes and the waits between them. */
export const READ_PAUSES_MS: readonly number[] = [2_000, 6_000];
export const READ_TIMEOUT_MS = 90_000;

/** A step is sent with the session as it is when the call is made, and the server cannot renew it: it must outlast the longest step. */
const SESSION_MARGIN_MS = 5 * 60_000;
const RENEWAL_WAIT_MS = 10_000;

interface RenewableSession {
  getSession(): { expiresAt?: Date | string | number };
  hasRefreshToken(): boolean;
  refreshSession(): Promise<unknown>;
}

/**
 * Renews the Rayfin session before a long call when it would end during it. A step that outlasts the session it was sent with loses its
 * access to the database part-way through, and nothing on the server can renew it. A renewal that fails or is slow is not reported
 * here: the call that follows reports a session that really ended.
 */
export async function renewSessionBeforeLongCall(auth: RenewableSession | undefined, now = Date.now(), waitMs = RENEWAL_WAIT_MS): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const expiresAt = auth?.getSession().expiresAt;
    const expires = expiresAt === undefined ? Number.NaN : new Date(expiresAt).getTime();
    if (!auth || !(expires - now < SESSION_MARGIN_MS) || !auth.hasRefreshToken()) return;
    await Promise.race([auth.refreshSession(), new Promise<void>((resolve) => { timer = setTimeout(resolve, waitMs); })]);
  } catch {
    // The call that follows says whether the session is really gone.
  } finally {
    clearTimeout(timer);
  }
}

export function rememberInterruptedReview(runId: string, now = Date.now()): void {
  try {
    sessionStorage.setItem(KEY, JSON.stringify({ runId, at: now }));
  } catch {
    // Without storage the user simply resumes the review by hand.
  }
}

/** The review that was running when the session ended, if that was recent. Reading does not forget it: render code may run twice. */
export function peekInterruptedReview(now = Date.now()): string | undefined {
  try {
    const raw = sessionStorage.getItem(KEY);
    const saved: unknown = raw ? JSON.parse(raw) : undefined;
    if (!saved || typeof saved !== 'object') return undefined;
    const { runId, at } = saved as { runId?: unknown; at?: unknown };
    return typeof runId === 'string' && typeof at === 'number' && now - at >= 0 && now - at < MAX_AGE_MS ? runId : undefined;
  } catch {
    return undefined;
  }
}

export function forgetInterruptedReview(): void {
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    // Nothing to forget without storage.
  }
}

/** Reloads the page so the session is established again; kept here so a test can replace it. */
export function reloadApp(): void {
  window.location.reload();
}

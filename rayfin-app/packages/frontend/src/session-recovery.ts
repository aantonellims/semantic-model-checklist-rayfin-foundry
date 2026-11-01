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

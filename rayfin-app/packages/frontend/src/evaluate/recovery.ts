import { isSessionLost, LOST_STEP_PAUSE_MS, recoveryTiming } from '@/session-recovery';

export const pause = (ms: number) => new Promise<void>((resolve) => {
  if (ms > 0) setTimeout(resolve, ms);
  else resolve();
});

/** A look that fails is not an answer: the next look may work. A lost session is the exception, because nothing can work until it is back. */
async function tryLook<T>(look: () => Promise<T | undefined>): Promise<T | undefined> {
  try {
    return await look();
  } catch (failure) {
    if (isSessionLost(failure)) throw failure;
    return undefined;
  }
}

type Waiting<T> = {
  /** When the step was sent, on the clock of `recoveryTiming`. */
  startedAt: number;
  /** Says what the page is doing while it waits. */
  announce: (text: string) => void;
  label: string;
  /** False once the page is gone, so the waiting stops. */
  active: () => boolean;
  /** Reads what the server saved: the result, or undefined while there is none. */
  look: () => Promise<T | undefined>;
};

/**
 * A step that never answered may still have been saved, or may still be running (a platform failure ends the request, not the step). This waits
 * a moment, then looks for what the step saved every `pollMs` until it can no longer be running (`stepCeilingMs` after it was sent). It returns
 * undefined when nothing was saved by then, and the caller asks again.
 */
export async function waitForSaved<T>({ startedAt, announce, label, active, look }: Waiting<T>): Promise<T | undefined> {
  announce(`The server did not answer for ${label}. Checking what it saved...`);
  await pause(LOST_STEP_PAUSE_MS);
  let found = await tryLook(look);
  while (found === undefined && active() && recoveryTiming.now() - startedAt < recoveryTiming.stepCeilingMs) {
    announce(`The server did not answer for ${label}. Waiting for the step to finish on the server...`);
    await pause(Math.min(recoveryTiming.pollMs, Math.max(0, recoveryTiming.stepCeilingMs - (recoveryTiming.now() - startedAt))));
    found = await tryLook(look);
  }
  return found;
}

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import App from '@/App';
import { CapacityLimitError } from '@/capacity';
import { isSessionLost, isStepLost, LostStepError, peekInterruptedReview, rememberInterruptedReview, reloadApp, renewSessionBeforeLongCall, SESSION_ENDED, UnsavedVerdictsError } from '@/session-recovery';
import { api, finding, resetHarness, resumeLastReview, run, seed, store } from '@/test/harness';

vi.mock('@/lib/rayfin-client', async () => ({ getRayfinClient: (await import('@/test/harness')).getClient }));
vi.mock('@/auth', async () => ({ createUserAuth: (await import('@/test/harness')).createUserAuth }));
vi.mock('@/session-recovery', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/session-recovery')>()), reloadApp: vi.fn() }));

const unauthorized = () => Object.assign(new Error('HTTP Error 401'), { status: 401 });
const items = (ids: string[]) => ids.map((id) => ({ id, text: `Check ${id}`, critical: false }));
const requested = () => api.runReviewItems.invoke.mock.calls.map(([args]) => args.itemIds);

beforeEach(() => {
  resetHarness();
  sessionStorage.clear();
});

describe('recognising a lost session', () => {
  it('treats the SDK 401 as a lost session, whichever way it is reported', () => {
    expect(isSessionLost(unauthorized())).toBe(true);
    expect(isSessionLost(new Error('HTTP Error 401'))).toBe(true);
    expect(isSessionLost(new Error('UserThrown: HTTP Error 401'))).toBe(true);
  });

  it('does not mistake other failures for a lost session', () => {
    expect(isSessionLost(new Error('HTTP Error 500'))).toBe(false);
    expect(isSessionLost(new Error('Foundry is busy.'))).toBe(false);
    expect(isSessionLost(Object.assign(new Error('Forbidden'), { status: 403 }))).toBe(false);
    expect(isSessionLost('HTTP Error 401')).toBe(false);
    expect(isSessionLost(undefined)).toBe(false);
  });
});

describe('recognising a step that never answered', () => {
  it('treats a client timeout, a dropped connection and a bare gateway failure as a lost step', () => {
    for (const text of [
      'Request timed out after 245000ms', 'UserThrown: Request timed out after 60000 ms', 'Failed to fetch', 'TypeError: Failed to fetch', 'Load failed',
      'NetworkError when attempting to fetch resource.', 'Network request failed', 'HTTP Error 408', 'HTTP Error 500', 'HTTP Error 502', 'HTTP Error 503', 'HTTP Error 504',
    ]) expect(isStepLost(new Error(text)), text).toBe(true);
  });

  it('treats the platform\'s own report that its request to the function host failed as a lost step', () => {
    for (const text of [
      "The request for workload 'FuncSet' of capacity '00000000-0000-0000-0000-000000000000' failed.",
      "UserThrown: The request for workload 'FuncSet' of capacity '00000000-0000-0000-0000-000000000000' failed.",
      "The request for workload 'BaaS' of capacity 'abc' failed",
    ]) expect(isStepLost(new Error(text)), text).toBe(true);
  });

  it('treats the server\'s own report that a step ran out of time as a lost step, but not the other answers it gives about time', () => {
    for (const text of [
      'The step did not finish in time (+0s started; +9s model loaded). Whatever it saved is kept.',
      'UserThrown: The step did not finish in time (it had not started yet). Whatever it saved is kept.',
    ]) expect(isStepLost(new Error(text)), text).toBe(true);
  });

  it('does not treat the page\'s own explanations as a lost step, even when they quote one', () => {
    expect(isStepLost(new LostStepError('Request timed out after 245000ms. The server did not answer for i01, even when it ran on its own.'))).toBe(false);
    expect(isStepLost(new UnsavedVerdictsError('i01 finished, but the results could not be saved (Request timed out after 60000ms).'))).toBe(false);
    expect(isStepLost(new CapacityLimitError('The server did not answer for i01, and Fabric says why. Request timed out after 245000ms'))).toBe(false);
  });

  it('does not mistake a lost session, or an answer the app itself gave, for one', () => {
    expect(isStepLost(unauthorized())).toBe(false);
    expect(isStepLost(new Error('UserThrown: HTTP Error 401'))).toBe(false);
    for (const text of [
      'Foundry is busy.', 'HTTP Error 403', 'HTTP Error 404', 'HTTP Error 500: the function failed',
      "The request for workload 'FuncSet' of capacity 'C8D0' was refused: the capacity is paused.",
      'The request for the workload failed.',
      'Your Microsoft account does not have access to this semantic model (any more). Ask for access, then load the model again.',
      'This step timed out. Saved results are safe; retry the unfinished check.',
      'The agent did not finish within the time available for one step. Completed results are saved; run the check again.',
    ]) expect(isStepLost(new Error(text)), text).toBe(false);
    expect(isStepLost('Request timed out after 245000ms')).toBe(false);
    expect(isStepLost(undefined)).toBe(false);
  });
});

describe('renewing a session that would end during a step', () => {
  const minutes = (count: number) => count * 60_000;
  const session = (expiresIn: number | string | undefined, options: { refreshToken?: boolean; refresh?: () => Promise<unknown> } = {}) => {
    const refresh = vi.fn(options.refresh ?? (async () => undefined));
    const expiresAt = typeof expiresIn === 'number' ? new Date(NOW + expiresIn) : expiresIn;
    return { refresh, auth: { getSession: () => ({ expiresAt }), hasRefreshToken: () => options.refreshToken ?? true, refreshSession: refresh } };
  };
  const NOW = Date.parse('2026-11-02T10:00:00Z');

  it('renews it when it ends within five minutes, and only then', async () => {
    for (const [expiresIn, renewed] of [[minutes(1), true], [-minutes(1), true], [minutes(4) + 59_000, true], [minutes(5), false], [minutes(50), false]] as const) {
      const { auth, refresh } = session(expiresIn);
      await renewSessionBeforeLongCall(auth, NOW);
      expect(refresh, `${expiresIn} ms left`).toHaveBeenCalledTimes(renewed ? 1 : 0);
    }
  });

  it('reads an expiry that was stored as text, and leaves a session alone whose expiry or refresh token is unknown', async () => {
    const stored = session(new Date(NOW + minutes(1)).toISOString());
    await renewSessionBeforeLongCall(stored.auth, NOW);
    expect(stored.refresh).toHaveBeenCalledTimes(1);
    for (const unknown of [session(undefined), session('not a date'), session(minutes(1), { refreshToken: false })]) {
      await renewSessionBeforeLongCall(unknown.auth, NOW);
      expect(unknown.refresh).not.toHaveBeenCalled();
    }
    await expect(renewSessionBeforeLongCall(undefined, NOW)).resolves.toBeUndefined();
  });

  it('never fails or holds the step back: a renewal that is refused or never answers is left to the call that follows', async () => {
    const refused = session(minutes(1), { refresh: async () => { throw new Error('REFRESH_BACKOFF'); } });
    await expect(renewSessionBeforeLongCall(refused.auth, NOW)).resolves.toBeUndefined();
    const stuck = session(minutes(1), { refresh: () => new Promise(() => undefined) });
    const started = Date.now();
    await renewSessionBeforeLongCall(stuck.auth, NOW, 30);
    expect(Date.now() - started).toBeLessThan(2_000);
    const broken = { getSession: () => { throw new Error('no session'); }, hasRefreshToken: () => true, refreshSession: async () => undefined };
    await expect(renewSessionBeforeLongCall(broken, NOW)).resolves.toBeUndefined();
  });
});

describe('remembering the interrupted review', () => {
  it('returns the review while the marker is fresh and does not forget it by being read', () => {
    rememberInterruptedReview('run-1', 1_000);
    expect(peekInterruptedReview(2_000)).toBe('run-1');
    expect(peekInterruptedReview(3_000)).toBe('run-1');
  });

  it('ignores a marker older than fifteen minutes, or one written in the future', () => {
    rememberInterruptedReview('run-1', 1_000);
    expect(peekInterruptedReview(1_000 + 15 * 60_000)).toBeUndefined();
    expect(peekInterruptedReview(500)).toBeUndefined();
  });

  it('ignores anything in storage that is not a marker', () => {
    sessionStorage.setItem('smc.interruptedReview', 'not json');
    expect(peekInterruptedReview()).toBeUndefined();
    sessionStorage.setItem('smc.interruptedReview', JSON.stringify({ runId: 7, at: Date.now() }));
    expect(peekInterruptedReview()).toBeUndefined();
  });
});

describe('a session that ends while the checks run', () => {
  async function openSavedReview() {
    render(<App />);
    await resumeLastReview();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run full checklist' })).toBeEnabled());
  }

  it('stops with a plain explanation, remembers the review and offers to reconnect', async () => {
    seed({ sections: [{ ...store.saved.sections[0], items: items(['i01', 'i02', 'i03']) }] });
    api.runReviewItems.invoke.mockRejectedValue(unauthorized());
    await openSavedReview();
    fireEvent.click(screen.getByRole('button', { name: 'Run full checklist' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(SESSION_ENDED);
    expect(alert).toHaveTextContent('Completed findings have been saved. Choose Reconnect and resume');
    expect(alert).not.toHaveTextContent('HTTP Error 401');
    expect(requested()).toEqual([['i01', 'i02', 'i03']]);
    expect(peekInterruptedReview()).toBe(run.id);
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect and resume' }));
    expect(reloadApp).toHaveBeenCalledTimes(1);
    expect(peekInterruptedReview()).toBe(run.id);
  });

  it('only offers to reconnect for a lost session', async () => {
    seed({ sections: [{ ...store.saved.sections[0], items: items(['i01']) }] });
    api.runReviewItems.invoke.mockRejectedValue(new Error('Foundry is busy.'));
    await openSavedReview();
    fireEvent.click(screen.getByRole('button', { name: 'Run full checklist' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Foundry is busy.');
    expect(screen.queryByRole('button', { name: 'Reconnect and resume' })).toBeNull();
    expect(peekInterruptedReview()).toBeUndefined();
  });

  it('restores the interrupted review after the reload and carries on with the checks that were not finished', async () => {
    seed({ sections: [{ ...store.saved.sections[0], items: items(['i01', 'i02', 'i03']) }], results: [finding('i01', 'pass')] });
    rememberInterruptedReview(run.id);
    render(<App />);
    await waitFor(() => expect(requested()).toEqual([['i02', 'i03']]));
    expect(await screen.findByText('Your Fabric session was reconnected and this review was restored where it stopped.')).toBeVisible();
    await waitFor(() => expect(screen.getByText('3 / 3 checks assessed')).toBeVisible());
    expect(peekInterruptedReview()).toBeUndefined();
    expect(api.runReviewItems.invoke).toHaveBeenCalledTimes(1);
  });

  it('carries on only once: a second visit does not start the checks again', async () => {
    seed({ sections: [{ ...store.saved.sections[0], items: items(['i01', 'i02']) }], results: [finding('i01', 'pass')] });
    rememberInterruptedReview(run.id);
    const first = render(<App />);
    await waitFor(() => expect(requested()).toEqual([['i02']]));
    first.unmount();
    seed({ sections: [{ ...store.saved.sections[0], items: items(['i01', 'i02']) }], results: [finding('i01', 'pass')] });
    render(<App />);
    expect(await screen.findByRole('button', { name: 'Resume last review' })).toBeVisible();
    expect(requested()).toEqual([['i02']]);
  });

  it('leaves a review alone when the marker belongs to another review', async () => {
    seed({ sections: [{ ...store.saved.sections[0], items: items(['i01', 'i02']) }], results: [finding('i01', 'pass')] });
    rememberInterruptedReview('some-other-run');
    render(<App />);
    expect(await screen.findByRole('button', { name: 'Resume last review' })).toBeVisible();
    expect(api.runReviewItems.invoke).not.toHaveBeenCalled();
    expect(peekInterruptedReview()).toBeUndefined();
  });

  it('does not restart work for a marker that is too old', async () => {
    seed({ sections: [{ ...store.saved.sections[0], items: items(['i01', 'i02']) }], results: [finding('i01', 'pass')] });
    rememberInterruptedReview(run.id, Date.now() - 16 * 60_000);
    render(<App />);
    expect(await screen.findByRole('button', { name: 'Resume last review' })).toBeVisible();
    expect(api.runReviewItems.invoke).not.toHaveBeenCalled();
  });

  it('keeps the marker and offers to reconnect again when the session is still not back while restoring', async () => {
    seed({ sections: [{ ...store.saved.sections[0], items: items(['i01', 'i02']) }], results: [finding('i01', 'pass')] });
    rememberInterruptedReview(run.id);
    api.reviewState.invoke.mockRejectedValueOnce(unauthorized());
    render(<App />);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(SESSION_ENDED);
    expect(screen.getByRole('button', { name: 'Reconnect and resume' })).toBeVisible();
    expect(peekInterruptedReview()).toBe(run.id);
    expect(api.runReviewItems.invoke).not.toHaveBeenCalled();
  });

  it('restores the review without running anything when every check was already assessed', async () => {
    seed({ sections: [{ ...store.saved.sections[0], items: items(['i01']) }], results: [finding('i01', 'pass')] });
    rememberInterruptedReview(run.id);
    render(<App />);
    expect(await screen.findByText('1 / 1 checks assessed')).toBeVisible();
    expect(api.runReviewItems.invoke).not.toHaveBeenCalled();
  });
});

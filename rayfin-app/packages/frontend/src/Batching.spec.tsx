import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import App from '@/App';
import { CAPACITY_LIMIT_TEXT } from '@/capacity';
import { RERUN_FAILED_MARK, type Finding, type Section } from '@/review-data';
import { peekInterruptedReview, recoveryTiming } from '@/session-recovery';
import { pendingSavesFor, rememberPendingSave } from '@/pending-saves';
import { api, authSettings, finding, getClient, guid, portal, resetHarness, resumeLastReview, reviewJson, run, sections, store, tokensBeyondLists, userAuth } from '@/test/harness';

vi.mock('@/lib/rayfin-client', async () => ({ getRayfinClient: (await import('@/test/harness')).getClient }));
vi.mock('@/auth', async () => ({ createUserAuth: (await import('@/test/harness')).createUserAuth }));
vi.mock('@/session-recovery', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/session-recovery')>()), LOST_STEP_PAUSE_MS: 0, SAVE_PAUSES_MS: [0, 0, 0], READ_PAUSES_MS: [0, 0] }));

const tokenPattern = expect.stringMatching(/^test-token-\d+$/);
const title = sections[0].title;
const done = 'Done. Open a finding or the full report.';

beforeEach(() => {
  resetHarness();
  sessionStorage.clear();
  // No waiting for a step that may still be running unless a test asks for it.
  recoveryTiming.pollMs = 0;
  recoveryTiming.stepCeilingMs = 0;
  recoveryTiming.now = () => Date.now();
});

const sectionOf = (ids: string[], id = 's1', name = title): Section => ({
  ...sections[0], id, title: name, items: ids.map((itemId) => ({ id: itemId, text: `Check ${itemId}`, critical: false })),
});
const failedFinding = (itemId: string): Finding => ({ ...finding(itemId, 'error'), fixable: false });
/** What the server saves for a check that was assessed before and whose latest run did not finish: the earlier result, under a note. */
let stamps = 0;
const keptFinding = (earlier: Finding): Finding => ({
  ...earlier, updatedAt: `2026-11-10T21:${String(++stamps % 60).padStart(2, '0')}:00.000Z`,
  evidence: `${RERUN_FAILED_MARK} (2026-11-10 21:12 UTC):** the agent ran out of time. The result below is from an earlier run on this model.\n${earlier.evidence.replace(/^- \*\*Re-run did not finish.*\n/, '')}`,
});
const requested = () => api.runReviewItems.invoke.mock.calls.map(([args]) => args.itemIds);
const tokens = () => api.runReviewItems.invoke.mock.calls.map(([args]) => args.userToken);
const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

type Response = ReturnType<typeof reviewJson>;

/**
 * Replaces the fake backend's runReviewItems. `failing` names the checks of a call (numbered from 1) that run out of their
 * backend step; every other requested check passes. A failing check is saved as `error`, unless it was assessed before:
 * then, as on the server, it keeps that result under a note.
 */
function answerWith(
  failing: (itemIds: string[], call: number) => string[] | Promise<string[]>,
  adjust: (response: Response, itemIds: string[]) => Response = (response) => response,
) {
  let calls = 0;
  api.runReviewItems.invoke.mockImplementation(async ({ itemIds }: { itemIds: string[] }) => {
    const errors = await failing(itemIds, ++calls);
    const updated = new Map(store.saved.results.map((result) => [result.itemId, result]));
    for (const id of itemIds) {
      const earlier = updated.get(id);
      if (!errors.includes(id)) updated.set(id, finding(id, 'pass'));
      else updated.set(id, earlier && earlier.status !== 'error' ? keptFinding(earlier) : failedFinding(id));
    }
    store.saved = {
      ...store.saved, run: { ...store.saved.run, status: 'partial' }, results: [...updated.values()],
      questionsReady: store.saved.questionsReady || (itemIds.includes('i70') && updated.get('i70')?.status !== 'error'),
    };
    return adjust(reviewJson(store.saved), itemIds);
  });
}

function latch() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { opened, open };
}

async function openSavedReview() {
  render(<App />);
  await resumeLastReview();
  await waitFor(() => expect(screen.getByRole('button', { name: 'Run full checklist' })).toBeEnabled());
}

describe('a check that fails inside a batch gets its own backend step', () => {
  it('retries it on its own right after the batch, then finishes the review', async () => {
    store.saved.sections = [sectionOf(['i01', 'i02', 'i03'])];
    const batch = latch();
    const solo = latch();
    answerWith(async (_ids, call) => {
      await (call === 1 ? batch : solo).opened;
      return call === 1 ? ['i02'] : [];
    });
    await openSavedReview();
    press('Run full checklist');
    expect(await screen.findByText(`Foundry agent checking ${title}: i01, i02, i03...`)).toBeVisible();
    await act(async () => { batch.open(); });
    expect(await screen.findByText(`Foundry agent re-checking ${title}: i02 on its own...`)).toBeVisible();
    expect(screen.getByText('error: 1')).toBeVisible();
    expect(api.summarizeReview.invoke).not.toHaveBeenCalled();
    await act(async () => { solo.open(); });
    await screen.findByText(done);
    expect(requested()).toEqual([['i01', 'i02', 'i03'], ['i02']]);
    expect(api.runReviewItems.invoke).toHaveBeenNthCalledWith(2, { runId: run.id, itemIds: ['i02'], userToken: tokenPattern, session: 0 }, { timeoutMs: 245_000 });
    expect(screen.getByText('3 / 3 checks assessed')).toBeVisible();
    expect(screen.getByText('pass: 3')).toBeVisible();
    expect(screen.getByText('error: 0')).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(api.summarizeReview.invoke).toHaveBeenCalledTimes(1);
  });

  it('retries each failed check of a batch in batch order before the next batch starts', async () => {
    store.saved.sections = [sectionOf(['i01', 'i02', 'i03', 'i04', 'i05'])];
    answerWith((_ids, call) => (call === 1 ? ['i01', 'i03'] : []));
    await openSavedReview();
    press('Run full checklist');
    await screen.findByText(done);
    expect(requested()).toEqual([['i01', 'i02', 'i03'], ['i01'], ['i03'], ['i04', 'i05']]);
    expect(screen.getByText('5 / 5 checks assessed')).toBeVisible();
    expect(api.summarizeReview.invoke).toHaveBeenCalledTimes(1);
  });

  it('finishes the retries of a section before moving on to the next section', async () => {
    store.saved.sections = [sectionOf(['i01', 'i02'], 's1', 'First section'), sectionOf(['i03', 'i04'], 's2', 'Second section')];
    answerWith((ids) => (ids.length === 2 ? [ids[1]] : []));
    await openSavedReview();
    press('Run full checklist');
    await screen.findByText(done);
    expect(requested()).toEqual([['i01', 'i02'], ['i02'], ['i03', 'i04'], ['i04']]);
    expect(screen.getByText('4 / 4 checks assessed')).toBeVisible();
  });

  it('retries a check only once, then reports it and leaves further attempts to an explicit retry', async () => {
    store.saved.sections = [sectionOf(['i01', 'i02', 'i03'])];
    answerWith((ids, call) => ids.filter((id) => id === 'i01' || (call === 1 && id === 'i02')));
    await openSavedReview();
    press('Run full checklist');
    expect(await screen.findByRole('alert')).toHaveTextContent('Some checks could not finish. Use Retry failed checks');
    expect(requested()).toEqual([['i01', 'i02', 'i03'], ['i01'], ['i02']]);
    expect(screen.getByText('2 / 3 checks assessed')).toBeVisible();
    expect(screen.getByText('error: 1')).toBeVisible();
    expect(api.summarizeReview.invoke).not.toHaveBeenCalled();
    press('Retry failed checks');
    await waitFor(() => expect(requested()).toHaveLength(4));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run full checklist' })).toBeEnabled());
    expect(requested()).toEqual([['i01', 'i02', 'i03'], ['i01'], ['i02'], ['i01']]);
    expect(screen.getByRole('alert')).toHaveTextContent('Some checks could not finish');
  });

  it('retries a batch of one once, on its own, and then reports it', async () => {
    store.saved.sections = [sectionOf(['i01', 'i02', 'i03', 'i04'])];
    answerWith((ids) => ids.filter((id) => id === 'i04'));
    await openSavedReview();
    press('Run full checklist');
    expect(await screen.findByRole('alert')).toHaveTextContent('Some checks could not finish');
    expect(requested()).toEqual([['i01', 'i02', 'i03'], ['i04'], ['i04']]);
    expect(screen.getByText('error: 1')).toBeVisible();
  });

  it('does not retry the checks that were not run because the model holds no data, and says why instead of reporting a failure', async () => {
    store.saved.sections = [sectionOf(['i01', 'i57', 'i69'])];
    const notRun = (itemId: string): Finding => ({ ...failedFinding(itemId), headline: 'Not run: the model holds no data yet. Refresh it, then run this check again.' });
    answerWith(
      (ids) => ids.filter((id) => id !== 'i01'),
      (response) => ({ ...response, results: response.results.map((result) => (result.status === 'error' ? notRun(result.itemId) : result)) }),
    );
    await openSavedReview();
    press('Run full checklist');
    expect(await screen.findByText('2 checks that judge values were not run because the model holds no data yet. Refresh it in Fabric, then select Retry failed checks.')).toBeVisible();
    expect(requested()).toEqual([['i01', 'i57', 'i69']]);
    expect(screen.getByText('error: 2')).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(api.summarizeReview.invoke).not.toHaveBeenCalled();
  });

  it('keeps i70 a solo batch, never retries it automatically and skips the checks that need its questions', async () => {
    store.saved.sections = [sectionOf(['i70', 'i71', 'i72'], 's8', 'Question validation')];
    answerWith((ids) => ids.filter((id) => id === 'i70'));
    await openSavedReview();
    press('Run full checklist');
    expect(await screen.findByRole('alert')).toHaveTextContent('Some checks could not finish');
    expect(requested()).toEqual([['i70']]);
    expect(screen.getByText('error: 1')).toBeVisible();
    expect(api.summarizeReview.invoke).not.toHaveBeenCalled();
  });

  it('prepares the questions first, then retries a failed dependent check on its own', async () => {
    store.saved.sections = [sectionOf(['i70', 'i71', 'i72', 'i73'], 's8', 'Question validation')];
    answerWith((ids) => (ids.length === 3 ? ['i72'] : []));
    await openSavedReview();
    press('Run full checklist');
    await screen.findByText(done);
    expect(requested()).toEqual([['i70'], ['i71', 'i72', 'i73'], ['i72']]);
    expect(screen.getByText('4 / 4 checks assessed')).toBeVisible();
  });

  it('does not retry a dependent check on its own when the prepared questions are no longer available', async () => {
    store.saved.sections = [sectionOf(['i70', 'i71', 'i72'], 's8', 'Question validation')];
    answerWith((ids) => (ids.length === 2 ? ['i72'] : []), (response, ids) => (ids.length === 2 ? { ...response, questionsReady: false } : response));
    await openSavedReview();
    press('Run full checklist');
    expect(await screen.findByRole('alert')).toHaveTextContent('Some checks could not finish');
    expect(requested()).toEqual([['i70'], ['i71', 'i72']]);
  });

  it('asks for a fresh token, with the Data Agent scopes when one is selected, for the retry as well', async () => {
    store.saved.run.dataAgentUrl = portal(guid(1), 'dataagents', guid(21));
    store.saved.sections = [sectionOf(['i01', 'i02'])];
    answerWith((_ids, call) => (call === 1 ? ['i02'] : []));
    await openSavedReview();
    press('Run full checklist');
    await screen.findByText(done);
    expect(requested()).toEqual([['i01', 'i02'], ['i02']]);
    expect(tokens().every((token) => /^test-token-\d+$/.test(token))).toBe(true);
    expect(new Set(tokens()).size).toBe(2);
    // One for the question to the capacity before the checks, and a fresh one for each step.
    expect(tokensBeyondLists()).toBe(3);
    const withAgent = userAuth.getToken.mock.calls.filter(([scopes]) => scopes.includes(authSettings.dataAgentScopes[0]));
    expect(withAgent).toHaveLength(2);
    for (const [scopes] of withAgent) expect(scopes).toEqual([...authSettings.scopes, ...authSettings.dataAgentScopes]);
  });

  it('reports a failing single-item retry like any other failed call and keeps what was saved', async () => {
    store.saved.sections = [sectionOf(['i01', 'i02', 'i03'])];
    answerWith((_ids, call) => {
      if (call === 2) throw new Error('Foundry is busy.');
      return ['i02'];
    });
    await openSavedReview();
    press('Run full checklist');
    expect(await screen.findByRole('alert')).toHaveTextContent('Foundry is busy. Completed findings have been saved. Reload the app and choose Resume last review to continue.');
    expect(requested()).toEqual([['i01', 'i02', 'i03'], ['i02']]);
    expect(screen.getByText('2 / 3 checks assessed')).toBeVisible();
  });

  it('ends the sentence of an error that has no full stop before it gives its advice', async () => {
    store.saved.sections = [sectionOf(['i01'])];
    answerWith(() => { throw new Error('Foundry is busy'); });
    await openSavedReview();
    press('Run full checklist');
    expect(await screen.findByRole('alert')).toHaveTextContent('Foundry is busy. Completed findings have been saved. Reload the app and choose Resume last review to continue.');
  });
});

describe('a check that was assessed before and does not finish when run again', () => {
  const assessed = (ids: string[], status = 'fail') => { store.saved.results = ids.map((id) => finding(id, status)); };
  const stillShown = /did not finish when run again, so it keeps the result of the earlier run on this model: i02\./;

  it('keeps its earlier result instead of an execution error, retries it on its own, and shows nothing wrong once that works', async () => {
    store.saved.sections = [sectionOf(['i01', 'i02', 'i03'])];
    assessed(['i01', 'i02', 'i03']);
    const solo = latch();
    answerWith(async (_ids, call) => {
      if (call === 2) await solo.opened;
      return call === 1 ? ['i02'] : [];
    });
    await openSavedReview();
    expect(screen.getByText('3 / 3 checks assessed')).toBeVisible();
    press('Run full checklist');
    expect(await screen.findByText(`Foundry agent re-checking ${title}: i02 on its own...`)).toBeVisible();
    // Until it is run again, the check counts with the result it had: the review never gets worse because a run did not finish.
    expect(screen.getByText('3 / 3 checks assessed')).toBeVisible();
    expect(screen.getByText('fail: 1')).toBeVisible();
    expect(screen.getByText('error: 0')).toBeVisible();
    expect(screen.getByText(stillShown)).toBeVisible();
    expect(screen.getByText('Re-run did not finish')).toBeVisible();
    await act(async () => { solo.open(); });
    await screen.findByText(done);
    expect(requested()).toEqual([['i01', 'i02', 'i03'], ['i02']]);
    expect(screen.getByText('pass: 3')).toBeVisible();
    expect(screen.queryByText(stillShown)).toBeNull();
    expect(screen.queryByText('Re-run did not finish')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(api.summarizeReview.invoke).toHaveBeenCalledTimes(1);
  });

  it('ends a pass that still did not finish it with the earlier result and a way to run it again, not with an error', async () => {
    store.saved.sections = [sectionOf(['i01', 'i02', 'i03'])];
    assessed(['i01', 'i02', 'i03'], 'warn');
    answerWith((ids, call) => ids.filter((id) => id === 'i02' && call < 3));
    await openSavedReview();
    press('Run full checklist');
    await screen.findByText(done);
    expect(requested()).toEqual([['i01', 'i02', 'i03'], ['i02']]);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText('3 / 3 checks assessed')).toBeVisible();
    expect(screen.getByText('warn: 1')).toBeVisible();
    expect(screen.getByText('error: 0')).toBeVisible();
    expect(screen.getByText(stillShown)).toBeVisible();
    expect(screen.getByRole('row', { name: /Check i02/ })).toHaveTextContent('Re-run did not finish');
    expect(screen.getByRole('row', { name: /Check i01/ })).not.toHaveTextContent('Re-run did not finish');
    // The earlier result is a real one, so the review is complete and the summary is written.
    expect(api.summarizeReview.invoke).toHaveBeenCalledTimes(1);
    press('Retry failed checks');
    await waitFor(() => expect(requested()).toHaveLength(3));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run full checklist' })).toBeEnabled());
    expect(requested().at(-1)).toEqual(['i02']);
    expect(screen.queryByText(stillShown)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry failed checks' })).toBeNull();
    expect(screen.getByText('pass: 3')).toBeVisible();
  });

  it('knows a kept result from the note the server saved, so reopening the review shows it too', async () => {
    store.saved.sections = [sectionOf(['i01', 'i02'])];
    store.saved.results = [finding('i01', 'pass'), keptFinding(finding('i02', 'fail'))];
    await openSavedReview();
    expect(screen.getByText(stillShown)).toBeVisible();
    expect(screen.getByText('2 / 2 checks assessed')).toBeVisible();
    expect(screen.getByRole('row', { name: /Check i02/ })).toHaveTextContent('Re-run did not finish');
    press('Retry failed checks');
    await waitFor(() => expect(requested()).toEqual([['i02']]));
    await waitFor(() => expect(screen.queryByText(stillShown)).toBeNull());
  });

  it('retries the kept checks one per step, with the checks that failed outright, when asked to retry', async () => {
    store.saved.sections = [sectionOf(['i01', 'i02', 'i03', 'i04'])];
    store.saved.results = [keptFinding(finding('i01', 'warn')), failedFinding('i02'), finding('i03', 'pass'), keptFinding(finding('i04', 'fail'))];
    answerWith(() => []);
    await openSavedReview();
    expect(screen.getByText('3 / 4 checks assessed')).toBeVisible();
    press('Retry failed checks');
    await waitFor(() => expect(requested()).toHaveLength(3));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run full checklist' })).toBeEnabled());
    expect(requested()).toEqual([['i01'], ['i02'], ['i04']]);
    expect(screen.getByText('4 / 4 checks assessed')).toBeVisible();
    expect(screen.queryByText(/did not finish when run again/)).toBeNull();
  });

  it('repeats a kept check on its own after a step whose answer never arrived', async () => {
    store.saved.sections = [sectionOf(['i01', 'i02'])];
    assessed(['i01', 'i02']);
    // The server finished and saved (i01 passes, i02 keeps its result) but the answer was lost on the way.
    answerWith((ids, call) => (call === 1 ? ids.filter((id) => id === 'i02') : []), (response, ids) => {
      if (ids.length === 2) throw new Error('Request timed out after 245000ms');
      return response;
    });
    await openSavedReview();
    press('Run full checklist');
    await screen.findByText(done);
    expect(requested()).toEqual([['i01', 'i02'], ['i02']]);
    expect(screen.getByText('pass: 2')).toBeVisible();
    expect(screen.queryByText(/did not finish when run again/)).toBeNull();
  });

  it('retries a failed i70 together with the checks that were waiting for its questions', async () => {
    store.saved.sections = [sectionOf(['i70', 'i71', 'i72'], 's8', 'Question validation')];
    answerWith((ids, call) => (call === 1 ? ids.filter((id) => id === 'i70') : []));
    await openSavedReview();
    press('Run full checklist');
    expect(await screen.findByRole('alert')).toHaveTextContent('Some checks could not finish');
    expect(requested()).toEqual([['i70']]);
    expect(screen.getByText('0 / 3 checks assessed')).toBeVisible();
    press('Retry failed checks');
    await screen.findByText(done);
    expect(requested()).toEqual([['i70'], ['i70'], ['i71', 'i72']]);
    expect(screen.getByText('3 / 3 checks assessed')).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(api.summarizeReview.invoke).toHaveBeenCalledTimes(1);
  });
});

describe('checks that run live queries get a backend step of their own', () => {
  const heavySection = (ids: string[], heavy: string[]): Section => ({
    ...sections[0], items: ids.map((itemId) => ({ id: itemId, text: `Check ${itemId}`, critical: false, ...(heavy.includes(itemId) ? { heavy: true } : {}) })),
  });

  it('runs the cheap checks together first, then each heavy check in a call of its own', async () => {
    store.saved.sections = [heavySection(['i01', 'i02', 'i03', 'i04', 'i05', 'i06'], ['i02', 'i03'])];
    answerWith(() => []);
    await openSavedReview();
    press('Run full checklist');
    await screen.findByText(done);
    expect(requested()).toEqual([['i01', 'i04', 'i05'], ['i06'], ['i02'], ['i03']]);
    expect(screen.getByText('6 / 6 checks assessed')).toBeVisible();
    expect(api.summarizeReview.invoke).toHaveBeenCalledTimes(1);
  });

  it('names the heavy check being run, so a long step is not mistaken for a hang', async () => {
    store.saved.sections = [heavySection(['i01', 'i02'], ['i02'])];
    const heavy = latch();
    answerWith(async (ids) => {
      if (ids.includes('i02')) await heavy.opened;
      return [];
    });
    await openSavedReview();
    press('Run full checklist');
    expect(await screen.findByText(`Foundry agent checking ${title}: i02...`)).toBeVisible();
    await act(async () => { heavy.open(); });
    await screen.findByText(done);
  });

  it('retries a heavy check that failed on its own once, then leaves further attempts to an explicit retry', async () => {
    store.saved.sections = [heavySection(['i01', 'i02', 'i03'], ['i02'])];
    answerWith((ids) => ids.filter((id) => id === 'i02'));
    await openSavedReview();
    press('Run full checklist');
    expect(await screen.findByRole('alert')).toHaveTextContent('Some checks could not finish');
    expect(requested()).toEqual([['i01', 'i03'], ['i02'], ['i02']]);
    expect(screen.getByText('2 / 3 checks assessed')).toBeVisible();
    expect(api.summarizeReview.invoke).not.toHaveBeenCalled();
  });

  it('finishes the review when a heavy check only failed once, because the service was slow that one time', async () => {
    store.saved.sections = [heavySection(['i01', 'i02', 'i03'], ['i02'])];
    const retried = latch();
    answerWith(async (ids, call) => {
      if (call === 3) await retried.opened;
      return ids.includes('i02') && call === 2 ? ['i02'] : [];
    });
    await openSavedReview();
    press('Run full checklist');
    expect(await screen.findByText(`Foundry agent re-checking ${title}: i02 on its own...`)).toBeVisible();
    expect(screen.getByText('error: 1')).toBeVisible();
    await act(async () => { retried.open(); });
    await screen.findByText(done);
    expect(requested()).toEqual([['i01', 'i03'], ['i02'], ['i02']]);
    expect(screen.getByText('3 / 3 checks assessed')).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(api.summarizeReview.invoke).toHaveBeenCalledTimes(1);
  });

  it('does not add a second automatic retry when failed checks are retried on request', async () => {
    store.saved.sections = [heavySection(['i01', 'i02', 'i03'], ['i02'])];
    answerWith((ids) => ids.filter((id) => id === 'i02'));
    await openSavedReview();
    press('Run full checklist');
    expect(await screen.findByRole('alert')).toHaveTextContent('Some checks could not finish');
    expect(requested()).toEqual([['i01', 'i03'], ['i02'], ['i02']]);
    press('Retry failed checks');
    await waitFor(() => expect(requested()).toHaveLength(4));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run full checklist' })).toBeEnabled());
    expect(requested()).toEqual([['i01', 'i03'], ['i02'], ['i02'], ['i02']]);
  });

  it('does not retry a heavy check again after the recovery of a lost step has already repeated it', async () => {
    store.saved.sections = [heavySection(['i01', 'i02'], ['i02'])];
    answerWith((_ids, call) => {
      if (call === 2) throw new Error('Request timed out after 245000ms');
      return call === 3 ? ['i02'] : [];
    });
    await openSavedReview();
    press('Run full checklist');
    expect(await screen.findByRole('alert')).toHaveTextContent('Some checks could not finish');
    expect(requested()).toEqual([['i01'], ['i02'], ['i02']]);
  });

  it('still retries a cheap check that failed inside a shared step, and leaves the heavy checks alone', async () => {
    store.saved.sections = [heavySection(['i01', 'i02', 'i03'], ['i03'])];
    answerWith((_ids, call) => (call === 1 ? ['i02'] : []));
    await openSavedReview();
    press('Run full checklist');
    await screen.findByText(done);
    expect(requested()).toEqual([['i01', 'i02'], ['i02'], ['i03']]);
  });

  it('prepares the questions first and still gives each heavy validation check its own call', async () => {
    store.saved.sections = [heavySection(['i70', 'i71', 'i72', 'i73', 'i74', 'i75'], ['i70', 'i71', 'i73', 'i74'])];
    answerWith(() => []);
    await openSavedReview();
    press('Run full checklist');
    await screen.findByText(done);
    expect(requested()).toEqual([['i70'], ['i72', 'i75'], ['i71'], ['i73'], ['i74']]);
  });

  it('asks for the item read/write permission only for the check that reads report definitions', async () => {
    store.saved.sections = [heavySection(['i13', 'i14'], ['i14'])];
    answerWith(() => []);
    await openSavedReview();
    press('Run full checklist');
    await screen.findByText(done);
    expect(requested()).toEqual([['i13'], ['i14']]);
    const withDefinitions = userAuth.getToken.mock.calls.filter(([scopes]) => scopes.includes(authSettings.dataAgentScopes[0]));
    expect(withDefinitions).toHaveLength(1);
    expect(withDefinitions[0][0]).toEqual([...authSettings.scopes, ...authSettings.dataAgentScopes]);
  });
});

describe('a step that never answers', () => {
  const lost = () => new Error('Request timed out after 245000ms');

  it('asks the server what it saved and repeats only what is missing, one check per step', async () => {
    store.saved.sections = [sectionOf(['i01', 'i02', 'i03'])];
    answerWith((_ids, call) => {
      if (call === 1) throw lost();
      return [];
    });
    await openSavedReview();
    const statesBefore = api.reviewState.invoke.mock.calls.length;
    press('Run full checklist');
    await screen.findByText(done);
    expect(requested()).toEqual([['i01', 'i02', 'i03'], ['i01'], ['i02'], ['i03']]);
    expect(api.reviewState.invoke.mock.calls.length - statesBefore).toBe(2);
    expect(screen.getByText('3 / 3 checks assessed')).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(api.summarizeReview.invoke).toHaveBeenCalledTimes(1);
  });

  it('repeats nothing when the server finished and saved the step after the page gave up', async () => {
    store.saved.sections = [sectionOf(['i01', 'i02', 'i03'])];
    answerWith((ids, call) => {
      if (call === 1) {
        store.saved = { ...store.saved, results: ids.map((id) => finding(id, 'pass')) };
        throw lost();
      }
      return [];
    });
    await openSavedReview();
    press('Run full checklist');
    await screen.findByText(done);
    expect(requested()).toEqual([['i01', 'i02', 'i03']]);
    expect(screen.getByText('3 / 3 checks assessed')).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('repeats only the checks the server did not keep', async () => {
    store.saved.sections = [sectionOf(['i01', 'i02', 'i03'])];
    answerWith((_ids, call) => {
      if (call === 1) {
        store.saved = { ...store.saved, results: [finding('i01', 'pass')] };
        throw lost();
      }
      return [];
    });
    await openSavedReview();
    press('Run full checklist');
    await screen.findByText(done);
    expect(requested()).toEqual([['i01', 'i02', 'i03'], ['i02'], ['i03']]);
  });

  it('stops with a clear message when the repeat is lost too, keeps what was saved and runs nothing else', async () => {
    store.saved.sections = [sectionOf(['i01', 'i02', 'i03', 'i04'])];
    store.saved.results = [finding('i04', 'pass')];
    answerWith((_ids, call) => {
      if (call <= 2) throw lost();
      return [];
    });
    await openSavedReview();
    press('Run full checklist');
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Request timed out after 245000ms. The server did not answer for i01, even when it ran on its own.');
    expect(alert).toHaveTextContent('Everything checked so far is saved. Run the remaining checks again with Resume remaining checks');
    expect(alert).not.toHaveTextContent('Reload the app');
    expect(requested()).toEqual([['i01', 'i02', 'i03'], ['i01']]);
    expect(api.summarizeReview.invoke).not.toHaveBeenCalled();
    expect(screen.getByText('1 / 4 checks assessed')).toBeVisible();
    expect(await screen.findByRole('button', { name: 'Resume remaining checks' })).toBeEnabled();
  });

  it('says that the page could not read what the step saved, and what to do next, when the saved state cannot be read either', async () => {
    store.saved.sections = [sectionOf(['i01', 'i02'])];
    answerWith(() => { throw lost(); });
    await openSavedReview();
    api.reviewState.invoke.mockRejectedValue(new Error('Failed to fetch'));
    press('Run full checklist');
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('The server did not answer for i01, i02, and the page could not read what it had saved.');
    expect(alert).toHaveTextContent('Everything checked before is saved: wait a minute or two, then reload the app and choose Resume last review to carry on.');
    expect(alert).not.toHaveTextContent('The Fabric capacity is over its limits');
    expect(requested()).toEqual([['i01', 'i02']]);
    // Once before the run, and once to find out why the step is silent.
    expect(api.capacityCheck.invoke).toHaveBeenCalledTimes(2);
  });

  it('does not repeat a check after an answer from the server, even a failing one', async () => {
    store.saved.sections = [sectionOf(['i01', 'i02'])];
    answerWith(() => { throw new Error('Your Microsoft account does not have access to this semantic model (any more). Ask for access, then load the model again.'); });
    await openSavedReview();
    const statesBefore = api.reviewState.invoke.mock.calls.length;
    press('Run full checklist');
    expect(await screen.findByRole('alert')).toHaveTextContent('does not have access to this semantic model');
    expect(requested()).toEqual([['i01', 'i02']]);
    expect(api.reviewState.invoke.mock.calls.length).toBe(statesBefore);
  });

  it('repeats a lost heavy check on its own, as it already was', async () => {
    store.saved.sections = [{ ...sectionOf(['i01', 'i02']), items: [{ id: 'i01', text: 'Check i01', critical: false }, { id: 'i02', text: 'Check i02', critical: false, heavy: true }] }];
    answerWith((_ids, call) => {
      if (call === 2) throw lost();
      return [];
    });
    await openSavedReview();
    press('Run full checklist');
    await screen.findByText(done);
    expect(requested()).toEqual([['i01'], ['i02'], ['i02']]);
  });
  it('treats the server\'s own report that the step ran out of time as a step that never answered', async () => {
    store.saved.sections = [sectionOf(['i01', 'i02'])];
    answerWith((_ids, call) => {
      if (call === 1) throw new Error('UserThrown: The step did not finish in time (+0s started; +0s model loaded). Whatever it saved is kept.');
      return [];
    });
    await openSavedReview();
    press('Run full checklist');
    await screen.findByText(done);
    expect(requested()).toEqual([['i01', 'i02'], ['i01'], ['i02']]);
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('a step that the platform gave up on while the server went on with it', () => {
  const platform = () => new Error("The request for workload 'FuncSet' of capacity '00000000-0000-0000-0000-000000000000' failed.");
  const before = '2026-11-08T19:00:00.000Z';
  const after = '2026-11-08T19:05:00.000Z';
  const stamped = (itemId: string, status: string, updatedAt: string): Finding => ({ ...finding(itemId, status), updatedAt });
  /** The step finishes, and the server saves its verdicts, in the middle of the page's `nth` look at what is saved (counted from this call). */
  function savesAtLook(nth: number, save: () => void) {
    let looks = 0;
    const saved = api.reviewState.invoke.getMockImplementation()!;
    api.reviewState.invoke.mockImplementation(async (...args: Parameters<typeof saved>) => {
      if (++looks === nth) save();
      return saved(...args);
    });
  }
  /** Every look at what is saved after the first one fails with `failure`. */
  function looksFailAfterTheFirst(failure: Error) {
    let looks = 0;
    const saved = api.reviewState.invoke.getMockImplementation()!;
    api.reviewState.invoke.mockImplementation(async (...args: Parameters<typeof saved>) => {
      if (++looks > 1) throw failure;
      return saved(...args);
    });
  }
  /** A clock the specs move by hand, so that no spec depends on how fast the machine is. The page reads it through `recoveryTiming.now`. */
  function fakeClock() {
    let now = 0;
    recoveryTiming.now = () => now;
    return { passes: (milliseconds: number) => { now += milliseconds; } };
  }
  /** Runs `then` before each look at what is saved: how much time a look takes, in the specs that move the clock. */
  function beforeEachLook(then: () => void) {
    const saved = api.reviewState.invoke.getMockImplementation()!;
    api.reviewState.invoke.mockImplementation(async (...args: Parameters<typeof saved>) => {
      then();
      return saved(...args);
    });
  }

  it('treats the platform\'s report that its request failed as a step that never answered', async () => {
    store.saved.sections = [sectionOf(['i01', 'i02'])];
    answerWith((_ids, call) => {
      if (call === 1) throw platform();
      return [];
    });
    await openSavedReview();
    press('Run full checklist');
    await screen.findByText(done);
    expect(requested()).toEqual([['i01', 'i02'], ['i01'], ['i02']]);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('waits for the step to save its verdicts and repeats nothing', async () => {
    recoveryTiming.stepCeilingMs = 60_000;
    store.saved.sections = [sectionOf(['i01', 'i02', 'i03'])];
    answerWith((_ids, call) => {
      if (call === 1) throw platform();
      return [];
    });
    await openSavedReview();
    const statesBefore = api.reviewState.invoke.mock.calls.length;
    // The platform answered at once with its failure; the step finishes and saves while the page is looking, as it did on 2026-11-08.
    savesAtLook(3, () => { store.saved = { ...store.saved, results: ['i01', 'i02', 'i03'].map((id) => finding(id, 'pass')) }; });
    press('Run full checklist');
    await screen.findByText(done);
    expect(requested()).toEqual([['i01', 'i02', 'i03']]);
    expect(api.reviewState.invoke.mock.calls.length - statesBefore).toBeGreaterThan(2);
    expect(screen.getByText('3 / 3 checks assessed')).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('says that it is waiting while it looks for the verdicts', async () => {
    recoveryTiming.stepCeilingMs = 60_000;
    store.saved.sections = [sectionOf(['i01'])];
    const saved = latch();
    answerWith((ids, call) => {
      if (call === 1) {
        void saved.opened.then(() => { store.saved = { ...store.saved, results: ids.map((id) => finding(id, 'pass')) }; });
        throw platform();
      }
      return [];
    });
    await openSavedReview();
    press('Run full checklist');
    expect(await screen.findByText('The server did not answer for i01. Waiting for the step to finish on the server...')).toBeVisible();
    await act(async () => { saved.open(); });
    await screen.findByText(done);
    expect(requested()).toEqual([['i01']]);
  });

  it('repeats what the server kept nothing of once a step can no longer be running, one check per step', async () => {
    recoveryTiming.stepCeilingMs = 60;
    const clock = fakeClock();
    store.saved.sections = [sectionOf(['i01', 'i02', 'i03'])];
    answerWith((_ids, call) => {
      if (call === 1) throw platform();
      return [];
    });
    await openSavedReview();
    beforeEachLook(() => clock.passes(20));
    press('Run full checklist');
    await screen.findByText(done);
    expect(requested()).toEqual([['i01', 'i02', 'i03'], ['i01'], ['i02'], ['i03']]);
    expect(screen.getByText('3 / 3 checks assessed')).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('does not wait on top of a step that already took as long as a step can last', async () => {
    recoveryTiming.stepCeilingMs = 200;
    const clock = fakeClock();
    store.saved.sections = [sectionOf(['i01', 'i02'])];
    answerWith((_ids, call) => {
      if (call === 1) {
        clock.passes(250);
        throw new Error('Request timed out after 245000ms');
      }
      return [];
    });
    await openSavedReview();
    const statesBefore = api.reviewState.invoke.mock.calls.length;
    press('Run full checklist');
    await screen.findByText(done);
    expect(requested()).toEqual([['i01', 'i02'], ['i01'], ['i02']]);
    // One look when the step was lost and one at the end of the run: no polling in between.
    expect(api.reviewState.invoke.mock.calls.length - statesBefore).toBe(2);
  });

  it('stops waiting when asked to stop after the current batch, and repeats nothing', async () => {
    recoveryTiming.stepCeilingMs = 60_000;
    store.saved.sections = [sectionOf(['i01', 'i02'], 's1', 'First section'), sectionOf(['i03'], 's2', 'Second section')];
    answerWith((_ids, call) => {
      if (call === 1) throw platform();
      return [];
    });
    await openSavedReview();
    press('Run full checklist');
    expect(await screen.findByText('The server did not answer for i01, i02. Waiting for the step to finish on the server...')).toBeVisible();
    press('Stop after current batch');
    expect(await screen.findByText(/^Stopped after the current batch\./)).toBeVisible();
    expect(requested()).toEqual([['i01', 'i02']]);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('does not take the verdict a check already had for the verdict of the step that is being waited for', async () => {
    recoveryTiming.stepCeilingMs = 60_000;
    store.saved.sections = [sectionOf(['i01', 'i02'])];
    store.saved.results = [stamped('i01', 'pass', before), stamped('i02', 'pass', before)];
    const saved = latch();
    answerWith((_ids, call) => {
      if (call === 1) {
        void saved.opened.then(() => { store.saved = { ...store.saved, results: [stamped('i01', 'fail', after), stamped('i02', 'fail', after)] }; });
        throw platform();
      }
      return [];
    });
    await openSavedReview();
    press('Run full checklist');
    // Both checks already have a verdict, and it is not the step's: the page waits for the step instead of declaring the run done.
    expect(await screen.findByText('The server did not answer for i01, i02. Waiting for the step to finish on the server...')).toBeVisible();
    expect(api.summarizeReview.invoke).not.toHaveBeenCalled();
    await act(async () => { saved.open(); });
    await screen.findByText(done);
    expect(requested()).toEqual([['i01', 'i02']]);
    expect(screen.getByText('fail: 2')).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('stops waiting as soon as the step has saved its verdict, even an execution error, and repeats that check once', async () => {
    recoveryTiming.stepCeilingMs = 60_000;
    store.saved.sections = [sectionOf(['i01'])];
    store.saved.results = [{ ...failedFinding('i01'), updatedAt: before }];
    answerWith((_ids, call) => {
      if (call === 1) throw platform();
      return [];
    });
    await openSavedReview();
    savesAtLook(2, () => { store.saved = { ...store.saved, results: [{ ...failedFinding('i01'), updatedAt: after }] }; });
    press('Retry failed checks');
    await screen.findByText(done);
    expect(requested()).toEqual([['i01'], ['i01']]);
    expect(screen.getByText('pass: 1')).toBeVisible();
  });

  it('reports a session that ended during the wait at once, and remembers the review', async () => {
    recoveryTiming.stepCeilingMs = 60_000;
    store.saved.sections = [sectionOf(['i01'])];
    answerWith((_ids, call) => {
      if (call === 1) throw platform();
      return [];
    });
    await openSavedReview();
    looksFailAfterTheFirst(Object.assign(new Error('HTTP Error 401'), { status: 401 }));
    press('Run full checklist');
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Your Fabric session ended, so the app could not continue.');
    expect(alert).toHaveTextContent('Choose Reconnect and resume');
    expect(requested()).toEqual([['i01']]);
    expect(peekInterruptedReview()).toBe(run.id);
  });

  it('repeats nothing on what it read before its looks began to fail', async () => {
    recoveryTiming.stepCeilingMs = 60;
    const clock = fakeClock();
    store.saved.sections = [sectionOf(['i01', 'i02'])];
    answerWith((_ids, call) => {
      if (call === 1) throw platform();
      return [];
    });
    await openSavedReview();
    looksFailAfterTheFirst(new Error('Failed to fetch'));
    beforeEachLook(() => clock.passes(20));
    press('Run full checklist');
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('The server did not answer for i01, i02, and the page could not read what it had saved.');
    expect(alert).toHaveTextContent('reload the app and choose Resume last review to carry on.');
    expect(requested()).toEqual([['i01', 'i02']]);
  });
});

describe('a Fabric capacity that is over its limits', () => {
  const lost = () => new Error('Request timed out after 245000ms');
  const capacityText = 'The Fabric capacity is over its limits, so Fabric is refusing requests for now.';
  const probeSays = (state: string, ms = 4_200) => api.capacityCheck.invoke.mockResolvedValue({ state, ms });
  /** The capacity takes the question that is asked before the run, and refuses the one that is asked once a step has been lost. */
  const refusesLater = () => api.capacityCheck.invoke.mockResolvedValueOnce({ state: 'ok', ms: 400 }).mockResolvedValue({ state: 'limited', ms: 4_000 });

  it('starts nothing, and says so, when Fabric tells before the run that its capacity is over its limits', async () => {
    store.saved.sections = [sectionOf(['i01', 'i02'])];
    answerWith(() => []);
    probeSays('limited');
    await openSavedReview();
    press('Run full checklist');
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(capacityText);
    expect(alert).toHaveTextContent('Nothing was started. When it has recovered, run the checks again.');
    expect(requested()).toEqual([]);
    expect(api.capacityCheck.invoke).toHaveBeenCalledWith({ modelUrl: run.modelUrl, userToken: tokenPattern }, { timeoutMs: 40_000 });
    expect(screen.getByRole('button', { name: 'Run full checklist' })).toBeEnabled();
    // Once it has recovered, the same button runs the checks.
    probeSays('ok');
    press('Run full checklist');
    await screen.findByText(done);
    expect(requested()).toEqual([['i01', 'i02']]);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('runs the checks and warns when the capacity is only slow to answer', async () => {
    store.saved.sections = [sectionOf(['i01'])];
    answerWith(() => []);
    probeSays('slow', 21_000);
    await openSavedReview();
    press('Run full checklist');
    await screen.findByText(done);
    expect(screen.getByText(/The Fabric capacity is slow to answer \(21 s for a query that reads nothing\)/)).toBeVisible();
    expect(requested()).toEqual([['i01']]);
    expect(screen.queryByRole('alert')).toBeNull();
    // The warning is about that run: the next one asks again.
    probeSays('ok');
    press('Run full checklist');
    await waitFor(() => expect(requested()).toHaveLength(2));
    await waitFor(() => expect(screen.queryByText(/The Fabric capacity is slow to answer/)).toBeNull());
  });

  it.each([
    ['cannot be asked', () => api.capacityCheck.invoke.mockRejectedValue(new Error('Request timed out after 40000ms'))],
    ['does not answer in words the page knows', () => api.capacityCheck.invoke.mockResolvedValue('<html>Bad gateway</html>')],
    ['says only that it does not know', () => api.capacityCheck.invoke.mockResolvedValue({ state: 'unknown', ms: 900 })],
  ])('runs the checks when the capacity %s', async (_name, arrange) => {
    store.saved.sections = [sectionOf(['i01'])];
    answerWith(() => []);
    arrange();
    await openSavedReview();
    press('Run full checklist');
    await screen.findByText(done);
    expect(requested()).toEqual([['i01']]);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText(/The Fabric capacity is slow to answer/)).toBeNull();
  });

  it('stops the run at the step that Fabric refused, keeps what is saved and says what to do next', async () => {
    store.saved.sections = [sectionOf(['i01', 'i02'], 's1', 'First section'), sectionOf(['i03'], 's2', 'Second section')];
    answerWith((ids) => ids.filter((id) => id === 'i02'), (response) => ({ ...response, capacityLimited: true }));
    await openSavedReview();
    press('Run full checklist');
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Fabric refused the queries of i01, i02, so the run stopped there.');
    expect(alert).toHaveTextContent(capacityText);
    expect(alert).toHaveTextContent('Everything saved so far is kept: when it has recovered, choose Resume remaining checks.');
    // Neither the check on its own again nor the next section is started: Fabric would refuse them too.
    expect(requested()).toEqual([['i01', 'i02']]);
    expect(screen.getByText('1 / 3 checks assessed')).toBeVisible();
    expect(screen.getByText('error: 1')).toBeVisible();
    expect(await screen.findByRole('button', { name: 'Resume remaining checks' })).toBeEnabled();
    expect(api.summarizeReview.invoke).not.toHaveBeenCalled();
  });

  it('says that the capacity is why a step did not answer when Fabric says so, and what to do next', async () => {
    store.saved.sections = [sectionOf(['i01', 'i02'])];
    answerWith(() => { throw lost(); });
    await openSavedReview();
    api.reviewState.invoke.mockRejectedValue(new Error('Failed to fetch'));
    refusesLater();
    press('Run full checklist');
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('The server did not answer for i01, i02, and Fabric says why.');
    expect(alert).toHaveTextContent(capacityText);
    expect(alert).toHaveTextContent('When the capacity has recovered, reload the app and choose Resume last review: it shows what was saved.');
    expect(alert).not.toHaveTextContent('Request timed out');
    expect(requested()).toEqual([['i01', 'i02']]);
    expect(api.capacityCheck.invoke).toHaveBeenCalledTimes(2);
  });

  it('adds the capacity to the explanation of a check that did not answer even on its own', async () => {
    store.saved.sections = [sectionOf(['i01', 'i02', 'i03', 'i04'])];
    store.saved.results = [finding('i04', 'pass')];
    answerWith((_ids, call) => {
      if (call <= 2) throw lost();
      return [];
    });
    await openSavedReview();
    refusesLater();
    press('Run full checklist');
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Request timed out after 245000ms. The server did not answer for i01, even when it ran on its own. The Fabric capacity is over its limits');
    expect(alert).toHaveTextContent('Run the remaining checks again with Resume remaining checks');
    expect(requested()).toEqual([['i01', 'i02', 'i03'], ['i01']]);
  });

  it('explains the checks that could not finish by the capacity when their evidence says so', async () => {
    store.saved.sections = [sectionOf(['i01', 'i02'])];
    api.runReviewItems.invoke.mockImplementation(async ({ itemIds }: { itemIds: string[] }) => {
      const updated = new Map(store.saved.results.map((result) => [result.itemId, result]));
      for (const id of itemIds) updated.set(id, id === 'i01' ? { ...failedFinding(id), evidence: `- **Reason:** ${CAPACITY_LIMIT_TEXT}` } : finding(id, 'pass'));
      store.saved = { ...store.saved, run: { ...store.saved.run, status: 'partial' }, results: [...updated.values()] };
      return reviewJson(store.saved);
    });
    await openSavedReview();
    press('Run full checklist');
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(capacityText);
    expect(alert).toHaveTextContent('Some checks could not finish because of it. Use Retry failed checks once it has recovered; an execution error is not an assessment.');
    expect(requested()).toEqual([['i01', 'i02'], ['i01']]);
    expect(screen.getByText('1 / 2 checks assessed')).toBeVisible();
  });

  it("puts the app's words on a refusal that arrives in Fabric's own", async () => {
    store.saved.sections = [sectionOf(['i01', 'i02'])];
    answerWith(() => { throw new Error("Unable to complete the action because your organization's Fabric compute capacity has exceeded its limits. Try again later."); });
    await openSavedReview();
    press('Run full checklist');
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(capacityText);
    expect(alert).toHaveTextContent('Everything checked before is saved. When the capacity has recovered, reload the app and choose Resume last review.');
    expect(alert).not.toHaveTextContent('Unable to complete the action');
    expect(requested()).toEqual([['i01', 'i02']]);
  });
});

describe('a step whose results could not be saved by the server', () => {
  const sealed = 'ab'.repeat(32);
  const payloadOf = (ids: string[], status = 'pass') => JSON.stringify({ verdicts: ids.map((itemId) => ({ itemId, status })), diagnostics: {} });
  const handedBack = (ids: string[], status = 'pass') => ({ unsaved: { payload: payloadOf(ids, status), seal: sealed }, saveError: 'HTTP Error 401', errors: {}, tools: [] });
  const handBackAlways = (status = 'pass') => api.runReviewItems.invoke.mockImplementation(async ({ itemIds }: { itemIds: string[] }) => handedBack(itemIds, status));
  const savingPasses = () => api.saveReviewFindings.invoke.mockImplementation(async () => {
    store.saved = { ...store.saved, run: { ...store.saved.run, status: 'partial' }, results: store.saved.sections.flatMap((section) => section.items).map((item) => finding(item.id, 'pass')) };
    return reviewJson(store.saved);
  });
  const waiting = () => screen.queryByRole('group', { name: 'Results waiting to be saved' });

  it('saves the results it handed back with one more call, and does not run the checks again', async () => {
    store.saved.sections = [sectionOf(['i01', 'i02', 'i03'])];
    handBackAlways();
    savingPasses();
    await openSavedReview();
    press('Run full checklist');
    await screen.findByText(done);
    expect(requested()).toEqual([['i01', 'i02', 'i03']]);
    expect(api.saveReviewFindings.invoke).toHaveBeenCalledTimes(1);
    expect(api.saveReviewFindings.invoke).toHaveBeenCalledWith({ runId: run.id, payload: payloadOf(['i01', 'i02', 'i03']), seal: sealed }, { timeoutMs: 100_000 });
    expect(screen.getByText('3 / 3 checks assessed')).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(pendingSavesFor(run.id)).toEqual([]);
  });

  it('asks again, with waits, while the database does not accept the results, and then carries on', async () => {
    store.saved.sections = [sectionOf(['i01'])];
    handBackAlways();
    savingPasses();
    const saving = api.saveReviewFindings.invoke.getMockImplementation()!;
    api.saveReviewFindings.invoke.mockRejectedValueOnce(new Error('Failed to fetch')).mockRejectedValueOnce(new Error('Request timed out after 100000ms'))
      .mockRejectedValueOnce(new Error('HTTP Error 503')).mockImplementation(saving);
    await openSavedReview();
    press('Run full checklist');
    await screen.findByText(done);
    expect(api.saveReviewFindings.invoke).toHaveBeenCalledTimes(4);
    expect(requested()).toEqual([['i01']]);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(pendingSavesFor(run.id)).toEqual([]);
  });

  it('keeps the results in this tab when the database never accepts them, and saves them later without running the checks again', async () => {
    store.saved.sections = [sectionOf(['i01', 'i02', 'i03', 'i04'])];
    store.saved.results = [finding('i04', 'pass')];
    handBackAlways();
    api.saveReviewFindings.invoke.mockRejectedValue(new Error('Request timed out after 100000ms'));
    await openSavedReview();
    press('Run full checklist');
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('i01, i02, i03 finished, but the database did not accept their results yet (Request timed out after 100000ms). They are kept in this tab, so the checks do not run again: choose Save pending results to save them. Everything checked before is saved.');
    expect(alert).not.toHaveTextContent('Reload the app');
    expect(api.saveReviewFindings.invoke).toHaveBeenCalledTimes(4);
    expect(requested()).toEqual([['i01', 'i02', 'i03']]);
    expect(api.summarizeReview.invoke).not.toHaveBeenCalled();
    expect(waiting()).toHaveTextContent('The results of i01, i02, i03 are finished but not saved yet');
    expect(pendingSavesFor(run.id)).toHaveLength(1);

    savingPasses();
    press('Save pending results');
    await waitFor(() => expect(waiting()).toBeNull());
    expect(await screen.findByText('Saved the results of i01, i02, i03.')).toBeVisible();
    expect(screen.getByText('4 / 4 checks assessed')).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(requested()).toEqual([['i01', 'i02', 'i03']]);
    expect(pendingSavesFor(run.id)).toEqual([]);
  });

  it('does not keep an execution error: that check has to run again, so there is nothing to save later', async () => {
    store.saved.sections = [sectionOf(['i01', 'i02'])];
    handBackAlways('error');
    api.saveReviewFindings.invoke.mockRejectedValue(new Error('HTTP Error 503'));
    await openSavedReview();
    press('Run full checklist');
    expect(await screen.findByRole('alert')).toHaveTextContent('i01, i02 finished, but their results could not be saved. HTTP Error 503. Everything checked before is saved. Run the remaining checks again with Resume remaining checks.');
    expect(pendingSavesFor(run.id)).toEqual([]);
    expect(waiting()).toBeNull();
  });

  it('offers to reconnect, keeps the results, and does not try again, when they cannot be saved because the session ended', async () => {
    store.saved.sections = [sectionOf(['i01', 'i02'])];
    handBackAlways();
    api.saveReviewFindings.invoke.mockRejectedValue(Object.assign(new Error('HTTP Error 401'), { status: 401 }));
    await openSavedReview();
    press('Run full checklist');
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('i01, i02 finished, but their results could not be saved yet. Your Fabric session ended, so the app could not continue. The results are kept in this tab and are saved first once you reconnect, without running the checks again. Choose Reconnect and resume.');
    expect(api.saveReviewFindings.invoke).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Reconnect and resume' })).toBeVisible();
    expect(peekInterruptedReview()).toBe(run.id);
    expect(pendingSavesFor(run.id)).toHaveLength(1);
  });

  it('asks again when the function reports a refused call to its own database, which only reads like an ended session', async () => {
    store.saved.sections = [sectionOf(['i01'])];
    handBackAlways();
    savingPasses();
    const saving = api.saveReviewFindings.invoke.getMockImplementation()!;
    // The gateway accepted the session (the call reached the function): the 401 is the database's, and it is not an ended session.
    api.saveReviewFindings.invoke.mockRejectedValueOnce(Object.assign(new Error('UserThrown: HTTP Error 401'), { status: 500 })).mockImplementation(saving);
    await openSavedReview();
    press('Run full checklist');
    await screen.findByText(done);
    expect(api.saveReviewFindings.invoke).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(peekInterruptedReview()).toBeUndefined();
    expect(pendingSavesFor(run.id)).toEqual([]);
  });

  it('keeps the results and offers to reconnect when that refusal does not go away', async () => {
    store.saved.sections = [sectionOf(['i01'])];
    handBackAlways();
    api.saveReviewFindings.invoke.mockRejectedValue(Object.assign(new Error('UserThrown: HTTP Error 401'), { status: 500 }));
    await openSavedReview();
    press('Run full checklist');
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('i01 finished, but the database did not accept their results yet. Your Fabric session ended, so the app could not continue. They are kept in this tab, so the checks do not run again: choose Reconnect and resume, or Save pending results.');
    expect(api.saveReviewFindings.invoke).toHaveBeenCalledTimes(4);
    expect(screen.getByRole('button', { name: 'Reconnect and resume' })).toBeVisible();
    expect(pendingSavesFor(run.id)).toHaveLength(1);
  });

  it('drops results that the server refuses to save, and says that the checks have to run again', async () => {
    store.saved.sections = [sectionOf(['i01'])];
    handBackAlways();
    api.saveReviewFindings.invoke.mockRejectedValue(new Error('UserThrown: These results do not come from this review, so they were not saved. Run the checks again.'));
    await openSavedReview();
    press('Run full checklist');
    expect(await screen.findByRole('alert')).toHaveTextContent('i01 finished, but the server did not accept their results. These results do not come from this review, so they were not saved. Run the checks again. Everything checked before is saved. Run the remaining checks again with Resume remaining checks.');
    expect(api.saveReviewFindings.invoke).toHaveBeenCalledTimes(1);
    expect(pendingSavesFor(run.id)).toEqual([]);
  });

  it('stops asking when the person stops the run, and keeps the results', async () => {
    store.saved.sections = [sectionOf(['i01', 'i02'])];
    handBackAlways();
    const refusing = latch();
    api.saveReviewFindings.invoke.mockImplementation(async () => {
      await refusing.opened;
      throw new Error('HTTP Error 503');
    });
    await openSavedReview();
    press('Run full checklist');
    fireEvent.click(await screen.findByRole('button', { name: 'Stop after current batch' }));
    await act(async () => { refusing.open(); });
    expect(await screen.findByRole('alert')).toHaveTextContent('Stopped while saving the results of i01, i02. They are kept in this tab: choose Save pending results to save them without running the checks again.');
    expect(api.saveReviewFindings.invoke).toHaveBeenCalledTimes(1);
    expect(pendingSavesFor(run.id)).toHaveLength(1);
    expect(waiting()).toBeVisible();
  });

  it('saves what is waiting before it runs anything, and does not run those checks again', async () => {
    store.saved.sections = [sectionOf(['i01', 'i02', 'i03', 'i04'])];
    rememberPendingSave({ runId: run.id, itemIds: ['i01', 'i02'], payload: payloadOf(['i01', 'i02']), seal: sealed, at: Date.now() });
    api.saveReviewFindings.invoke.mockImplementation(async () => {
      store.saved = { ...store.saved, run: { ...store.saved.run, status: 'partial' }, results: [finding('i01', 'pass'), finding('i02', 'pass')] };
      return reviewJson(store.saved);
    });
    answerWith(() => []);
    await openSavedReview();
    // A page that was reloaded shows what was still waiting.
    expect(waiting()).toHaveTextContent('The results of i01, i02 are finished but not saved yet');
    press('Run full checklist');
    await screen.findByText(done);
    expect(api.saveReviewFindings.invoke).toHaveBeenCalledTimes(1);
    expect(requested()).toEqual([['i03', 'i04']]);
    expect(waiting()).toBeNull();
    expect(screen.getByText('4 / 4 checks assessed')).toBeVisible();
  });

  it('drops kept results that the server will not take, and says that those checks have to run again', async () => {
    store.saved.sections = [sectionOf(['i01', 'i02'])];
    rememberPendingSave({ runId: run.id, itemIds: ['i01'], payload: payloadOf(['i01']), seal: sealed, at: Date.now() });
    api.saveReviewFindings.invoke.mockRejectedValue(new Error('UserThrown: These results do not come from this review, so they were not saved. Run the checks again.'));
    await openSavedReview();
    press('Save pending results');
    expect(await screen.findByRole('alert')).toHaveTextContent('The server did not accept the kept results of i01: they do not come from this review, so they were dropped. Run those checks again with Retry failed checks or Resume remaining checks.');
    expect(pendingSavesFor(run.id)).toEqual([]);
    expect(waiting()).toBeNull();
    expect(api.saveReviewFindings.invoke).toHaveBeenCalledTimes(1);
  });

  it('runs the checks again when the results that were waiting for them are refused', async () => {
    store.saved.sections = [sectionOf(['i01', 'i02'])];
    rememberPendingSave({ runId: run.id, itemIds: ['i01'], payload: payloadOf(['i01']), seal: sealed, at: Date.now() });
    api.saveReviewFindings.invoke.mockRejectedValue(new Error('UserThrown: These results do not come from this review, so they were not saved. Run the checks again.'));
    answerWith(() => []);
    await openSavedReview();
    press('Run full checklist');
    await screen.findByText(done);
    expect(requested()).toEqual([['i01', 'i02']]);
    expect(pendingSavesFor(run.id)).toEqual([]);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('runs nothing while the results that are waiting cannot be saved, and keeps them', async () => {
    store.saved.sections = [sectionOf(['i01', 'i02', 'i03'])];
    rememberPendingSave({ runId: run.id, itemIds: ['i01'], payload: payloadOf(['i01']), seal: sealed, at: Date.now() });
    api.saveReviewFindings.invoke.mockRejectedValue(new Error('HTTP Error 503'));
    answerWith(() => []);
    await openSavedReview();
    press('Run full checklist');
    expect(await screen.findByRole('alert')).toHaveTextContent('i01 finished, but the database did not accept their results yet (HTTP Error 503).');
    expect(requested()).toEqual([]);
    expect(pendingSavesFor(run.id)).toHaveLength(1);
  });

  it('asks for the review itself when the step saved its results but could not read them back', async () => {
    store.saved.sections = [sectionOf(['i01', 'i02', 'i03'])];
    answerWith(() => [], () => ({ stateUnavailable: true, errors: {}, tools: [] }) as unknown as Response);
    await openSavedReview();
    const statesBefore = api.reviewState.invoke.mock.calls.length;
    press('Run full checklist');
    await screen.findByText(done);
    expect(requested()).toEqual([['i01', 'i02', 'i03']]);
    expect(api.reviewState.invoke.mock.calls.length - statesBefore).toBeGreaterThanOrEqual(2);
    expect(api.saveReviewFindings.invoke).not.toHaveBeenCalled();
    expect(screen.getByText('3 / 3 checks assessed')).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('asks for the review again when reading it fails once, and does not report results that were saved as lost', async () => {
    store.saved.sections = [sectionOf(['i01', 'i02', 'i03'])];
    answerWith(() => [], () => ({ stateUnavailable: true, errors: {}, tools: [] }) as unknown as Response);
    await openSavedReview();
    const read = api.reviewState.invoke.getMockImplementation()!;
    api.reviewState.invoke.mockRejectedValueOnce(new Error('Request timed out after 90000ms')).mockRejectedValueOnce(new Error('HTTP Error 503')).mockImplementation(read);
    press('Run full checklist');
    await screen.findByText(done);
    expect(requested()).toEqual([['i01', 'i02', 'i03']]);
    expect(screen.getByText('3 / 3 checks assessed')).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('a session that would end during a step', () => {
  const session = (expiresInMs: number, refresh: () => Promise<unknown>) => ({
    getSession: () => ({ expiresAt: new Date(Date.now() + expiresInMs) }), hasRefreshToken: () => true, refreshSession: refresh,
  });

  it('is renewed before each step, so the step is sent with a session that outlasts it', async () => {
    const order: string[] = [];
    const refresh = vi.fn(async () => { order.push('renewed'); });
    getClient.mockResolvedValue({ functions: api, auth: session(60_000, refresh) });
    store.saved.sections = [sectionOf(['i01', 'i02', 'i03', 'i04'])];
    answerWith((ids) => { order.push(`step ${ids.join(',')}`); return []; });
    await openSavedReview();
    press('Run full checklist');
    await screen.findByText(done);
    expect(order).toEqual(['renewed', 'step i01,i02,i03', 'renewed', 'step i04']);
  });

  it('is left alone while it lasts longer than a step', async () => {
    const refresh = vi.fn(async () => undefined);
    getClient.mockResolvedValue({ functions: api, auth: session(40 * 60_000, refresh) });
    store.saved.sections = [sectionOf(['i01', 'i02'])];
    answerWith(() => []);
    await openSavedReview();
    press('Run full checklist');
    await screen.findByText(done);
    expect(refresh).not.toHaveBeenCalled();
  });

  it('does not stop the review when it cannot be renewed: the step that follows reports a session that really ended', async () => {
    getClient.mockResolvedValue({ functions: api, auth: session(1_000, async () => { throw new Error('REFRESH_BACKOFF'); }) });
    store.saved.sections = [sectionOf(['i01', 'i02'])];
    answerWith(() => []);
    await openSavedReview();
    press('Run full checklist');
    await screen.findByText(done);
    expect(requested()).toEqual([['i01', 'i02']]);
  });
});

describe('stopping after the current batch', () => {
  it('does not start a single-item retry when the stop was requested during the batch', async () => {
    store.saved.sections = [sectionOf(['i01', 'i02', 'i03'])];
    const batch = latch();
    answerWith(async () => {
      await batch.opened;
      return ['i02'];
    });
    await openSavedReview();
    press('Run full checklist');
    fireEvent.click(await screen.findByRole('button', { name: 'Stop after current batch' }));
    await act(async () => { batch.open(); });
    expect(await screen.findByText(/Stopped after the current batch/)).toBeVisible();
    expect(requested()).toEqual([['i01', 'i02', 'i03']]);
    expect(screen.getByText('2 / 3 checks assessed')).toBeVisible();
    expect(screen.getByText('error: 1')).toBeVisible();
    expect(api.summarizeReview.invoke).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Stop after current batch' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Retry failed checks' })).toBeEnabled();
  });

  it('stops between single-item retries when the stop is requested during one of them', async () => {
    store.saved.sections = [sectionOf(['i01', 'i02', 'i03', 'i04'])];
    const firstRetry = latch();
    answerWith(async (_ids, call) => {
      if (call === 1) return ['i01', 'i02', 'i03'];
      if (call === 2) await firstRetry.opened;
      return [];
    });
    await openSavedReview();
    press('Run full checklist');
    await waitFor(() => expect(requested()).toHaveLength(2));
    fireEvent.click(await screen.findByRole('button', { name: 'Stop after current batch' }));
    await act(async () => { firstRetry.open(); });
    expect(await screen.findByText(/Stopped after the current batch/)).toBeVisible();
    expect(requested()).toEqual([['i01', 'i02', 'i03'], ['i01']]);
    expect(screen.getByText('1 / 4 checks assessed')).toBeVisible();
    expect(screen.getByText('error: 2')).toBeVisible();
    expect(api.summarizeReview.invoke).not.toHaveBeenCalled();
  });
});

describe('retrying failed checks explicitly', () => {
  const restoreFailures = () => {
    store.saved.sections = [sectionOf(['i01', 'i02', 'i03', 'i04'])];
    store.saved.results = [failedFinding('i01'), failedFinding('i02'), failedFinding('i03'), finding('i04', 'pass')];
  };

  it('runs the failed checks one per call from the start, each with its own token', async () => {
    restoreFailures();
    answerWith(() => []);
    await openSavedReview();
    press('Retry failed checks');
    await screen.findByText(done);
    expect(requested()).toEqual([['i01'], ['i02'], ['i03']]);
    expect(new Set(tokens()).size).toBe(3);
    expect(screen.getByText('4 / 4 checks assessed')).toBeVisible();
    expect(screen.getByText('error: 0')).toBeVisible();
    expect(api.summarizeReview.invoke).toHaveBeenCalledTimes(1);
  });

  it('does not retry a check again when it fails once more during the explicit retry', async () => {
    restoreFailures();
    answerWith((ids) => ids.filter((id) => id === 'i02'));
    await openSavedReview();
    press('Retry failed checks');
    expect(await screen.findByRole('alert')).toHaveTextContent('Some checks could not finish');
    expect(requested()).toEqual([['i01'], ['i02'], ['i03']]);
    expect(screen.getByText('3 / 4 checks assessed')).toBeVisible();
    expect(api.summarizeReview.invoke).not.toHaveBeenCalled();
  });

  it('runs a selection that only holds failed checks one per call', async () => {
    restoreFailures();
    answerWith(() => []);
    await openSavedReview();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select i01' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select i02' }));
    press('Run selected');
    await waitFor(() => expect(requested()).toHaveLength(2));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run full checklist' })).toBeEnabled());
    expect(requested()).toEqual([['i01'], ['i02']]);
  });

  it('keeps batches of three when the run also holds checks that did not fail', async () => {
    restoreFailures();
    answerWith(() => []);
    await openSavedReview();
    press('Run full checklist');
    await screen.findByText(done);
    expect(requested()).toEqual([['i01', 'i02', 'i03'], ['i04']]);
  });

  it('runs the failed checks one per call even when the checks that wait for the questions of a failed i70 are retried with them', async () => {
    store.saved.sections = [sectionOf(['i13', 'i15', 'i16'], 's4', 'Performance'), sectionOf(['i70', 'i71', 'i72'], 's8', 'Question validation')];
    store.saved.results = [failedFinding('i13'), failedFinding('i15'), finding('i16', 'pass'), failedFinding('i70')];
    answerWith(() => []);
    await openSavedReview();
    press('Retry failed checks');
    await screen.findByText(done);
    // Before this was fixed the two failed checks of the first section shared a step, as they had when they failed.
    expect(requested()).toEqual([['i13'], ['i15'], ['i70'], ['i71', 'i72']]);
    expect(screen.getByText('6 / 6 checks assessed')).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('does not add a second automatic retry to a check that already ran on its own because it failed before', async () => {
    store.saved.sections = [sectionOf(['i01', 'i02', 'i03'])];
    store.saved.results = [failedFinding('i01'), finding('i02', 'pass'), finding('i03', 'pass')];
    answerWith((ids) => ids.filter((id) => id === 'i01'));
    await openSavedReview();
    press('Retry failed checks');
    expect(await screen.findByRole('alert')).toHaveTextContent('Some checks could not finish');
    expect(requested()).toEqual([['i01']]);
  });
});

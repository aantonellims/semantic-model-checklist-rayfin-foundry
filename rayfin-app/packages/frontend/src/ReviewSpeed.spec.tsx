import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import App from '@/App';
import type { Finding, Section, Tier } from '@/review-data';
import { PARALLEL_KEY, REUSE_KEY } from '@/review-schedule';
import { recoveryTiming } from '@/session-recovery';
import { api, authSettings, finding, getClient, resetHarness, resumeLastReview, reviewJson, sections, store, tokensBeyondLists, userAuth } from '@/test/harness';

vi.mock('@/lib/rayfin-client', async () => ({ getRayfinClient: (await import('@/test/harness')).getClient }));
vi.mock('@/auth', async () => ({ createUserAuth: (await import('@/test/harness')).createUserAuth }));
vi.mock('@/session-recovery', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/session-recovery')>()), LOST_STEP_PAUSE_MS: 0, SAVE_PAUSES_MS: [0, 0, 0], READ_PAUSES_MS: [0, 0] }));

// Unused doubles that the shared harness exports for other specs.
void [authSettings, getClient, sections, tokensBeyondLists, userAuth];

const done = 'Done. Open a finding or the full report.';
const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

beforeEach(() => {
  resetHarness();
  sessionStorage.clear();
  recoveryTiming.pollMs = 0;
  recoveryTiming.stepCeilingMs = 0;
  recoveryTiming.now = () => Date.now();
});

const sectionOf = (id: string, ids: string[], title = `Section ${id}`, tier: (id: string) => Tier | undefined = () => undefined, heavy: string[] = []): Section => ({
  id, title, scope: 'model',
  items: ids.map((itemId) => ({ id: itemId, text: `Check ${itemId}`, critical: false, ...(tier(itemId) ? { tier: tier(itemId) } : {}), ...(heavy.includes(itemId) ? { heavy: true } : {}) })),
});

/** The fake backend takes each step and holds it until the test ends it: `end` saves a pass for the checks of the step and answers, `fail` makes the call fail. */
function held() {
  const steps: { ids: string[]; end: (extra?: Record<string, unknown>) => void; fail: (error: Error) => void }[] = [];
  api.runReviewItems.invoke.mockImplementation(({ itemIds }: { itemIds: string[] }) => new Promise((resolve, reject) => {
    steps.push({
      ids: itemIds,
      end: (extra = {}) => {
        const updated = new Map(store.saved.results.map((result) => [result.itemId, result]));
        for (const id of itemIds) updated.set(id, { ...finding(id, 'pass'), updatedAt: new Date(Date.now()).toISOString() });
        store.saved = {
          ...store.saved, run: { ...store.saved.run, status: 'partial' }, results: [...updated.values()],
          questionsReady: store.saved.questionsReady || (itemIds.includes('i70') && true),
        };
        resolve({ ...reviewJson(store.saved), ...extra });
      },
      fail: reject,
    });
  }));
  return { steps, started: () => steps.map((step) => step.ids) };
}

async function openSavedReview() {
  render(<App />);
  await resumeLastReview();
  await waitFor(() => expect(screen.getByRole('button', { name: 'Run full checklist' })).toBeEnabled());
}
const atOnce = (steps: number) => localStorage.setItem(PARALLEL_KEY, String(steps));
const calls = () => api.runReviewItems.invoke.mock.calls.length;

describe('steps at the same time', () => {
  it('runs as many steps together as the person chose, and says which', async () => {
    atOnce(2);
    store.saved.sections = [sectionOf('s1', ['i01', 'i02', 'i03', 'i04', 'i05', 'i06', 'i08'])];
    const backend = held();
    await openSavedReview();
    press('Run full checklist');
    await waitFor(() => expect(calls()).toBe(2));
    expect(backend.started()).toEqual([['i01', 'i02', 'i03'], ['i04', 'i05', 'i06']]);
    expect(screen.getByText('Foundry agents checking 2 steps at the same time (0 of 3 done): i01, i02, i03 · i04, i05, i06...')).toBeVisible();
    await act(async () => { backend.steps[1].end(); });
    await waitFor(() => expect(calls()).toBe(3));
    expect(backend.started()[2]).toEqual(['i08']);
    await act(async () => { backend.steps[0].end(); backend.steps[2].end(); });
    await screen.findByText(done);
    expect(screen.getByText('7 / 7 checks assessed')).toBeVisible();
    expect(api.summarizeReview.invoke).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('lets one step at a time be chosen, and keeps the choice in the browser', async () => {
    store.saved.sections = [sectionOf('s1', ['i01', 'i02', 'i03', 'i04'])];
    const backend = held();
    await openSavedReview();
    const choice = screen.getByRole('combobox', { name: 'Steps at the same time' });
    expect(choice).toHaveValue('1');
    fireEvent.change(choice, { target: { value: '3' } });
    expect(localStorage.getItem(PARALLEL_KEY)).toBe('3');
    fireEvent.change(choice, { target: { value: '1' } });
    press('Run full checklist');
    await waitFor(() => expect(calls()).toBe(1));
    expect(screen.getByRole('combobox', { name: 'Steps at the same time' }), 'it cannot be changed while the checks run').toBeDisabled();
    await act(async () => { backend.steps[0].end(); });
    await waitFor(() => expect(calls()).toBe(2));
    await act(async () => { backend.steps[1].end(); });
    await screen.findByText(done);
    expect(backend.started()).toEqual([['i01', 'i02', 'i03'], ['i04']]);
  });

  it('starts with three steps at the same time when the browser kept nothing, and one is a choice', async () => {
    localStorage.removeItem(PARALLEL_KEY);
    store.saved.sections = [sectionOf('s1', ['i01', 'i02', 'i03', 'i04', 'i05', 'i06', 'i08', 'i09', 'i10', 'i11'])];
    const backend = held();
    await openSavedReview();
    expect(screen.getByRole('combobox', { name: 'Steps at the same time' })).toHaveValue('3');
    press('Run full checklist');
    await waitFor(() => expect(calls()).toBe(3));
    expect(backend.started()).toEqual([['i01', 'i02', 'i03'], ['i04', 'i05', 'i06'], ['i08', 'i09', 'i10']]);
    await act(async () => { backend.steps[0].end(); });
    await waitFor(() => expect(calls()).toBe(4));
    await act(async () => { backend.steps[1].end(); backend.steps[2].end(); backend.steps[3].end(); });
    await screen.findByText(done);
    expect(backend.started()).toEqual([['i01', 'i02', 'i03'], ['i04', 'i05', 'i06'], ['i08', 'i09', 'i10'], ['i11']]);
  });

  it('waits for the questions before it starts the checks that need them, and keeps going with the others meanwhile', async () => {
    atOnce(3);
    store.saved.sections = [sectionOf('s1', ['i01', 'i02', 'i70', 'i71'], 'Questions', () => undefined, ['i71'])];
    const backend = held();
    await openSavedReview();
    press('Run full checklist');
    await waitFor(() => expect(calls()).toBe(2));
    // The questions first, then the light step: the step that needs the questions (i71, which is long) is not started whatever its place.
    expect(backend.started()).toEqual([['i70'], ['i01', 'i02']]);
    await act(async () => { backend.steps[1].end(); });
    expect(calls(), 'a step that has nothing to do with the questions ending does not release it').toBe(2);
    await act(async () => { backend.steps[0].end(); });
    await waitFor(() => expect(calls()).toBe(3));
    expect(backend.started()[2]).toEqual(['i71']);
    await act(async () => { backend.steps[2].end(); });
    await screen.findByText(done);
    expect(screen.getByText('4 / 4 checks assessed')).toBeVisible();
  });

  it('leaves out the checks that need the questions when the question step gave none, and says what to do', async () => {
    atOnce(2);
    store.saved.sections = [sectionOf('s1', ['i70', 'i71', 'i01'], 'Questions', () => undefined, ['i71'])];
    api.runReviewItems.invoke.mockImplementation(async ({ itemIds }: { itemIds: string[] }) => {
      const updated = new Map(store.saved.results.map((result) => [result.itemId, result]));
      for (const id of itemIds) updated.set(id, id === 'i70' ? { ...finding(id, 'error'), fixable: false } : finding(id, 'pass'));
      store.saved = { ...store.saved, run: { ...store.saved.run, status: 'partial' }, results: [...updated.values()], questionsReady: false };
      return reviewJson(store.saved);
    });
    await openSavedReview();
    press('Run full checklist');
    expect(await screen.findByRole('alert')).toHaveTextContent('Some checks could not finish. Use Retry failed checks');
    const asked = api.runReviewItems.invoke.mock.calls.map(([call]) => call.itemIds);
    expect(asked, 'the checks that need the questions were never asked for, and i70 is not retried by itself').toEqual([['i70'], ['i01']]);
    expect(screen.getByText('1 / 3 checks assessed')).toBeVisible();
  });

  it('keeps the newest verdict of each check when the answers come in the order the steps end', async () => {
    atOnce(2);
    store.saved.sections = [sectionOf('s1', ['i01', 'i02', 'i03', 'i04', 'i05', 'i06', 'i08'])];
    const backend = held();
    await openSavedReview();
    press('Run full checklist');
    await waitFor(() => expect(calls()).toBe(2));
    const at = (second: number) => `2026-11-23T10:00:${String(second).padStart(2, '0')}.000Z`;
    const pass = (id: string, second: number): Finding => ({ ...finding(id, 'pass'), updatedAt: at(second) });
    // The second step is answered first, with its own verdicts. The first step is answered later with a state that was read before the second one saved: it knows
    // nothing of i04 to i06 and holds an older verdict of i04, which must not take the place of the newer one.
    await act(async () => {
      store.saved = { ...store.saved, results: [pass('i04', 20), pass('i05', 20), pass('i06', 20)] };
      backend.steps[1].end({ results: [pass('i04', 20), pass('i05', 20), pass('i06', 20)] });
    });
    await waitFor(() => expect(calls()).toBe(3));
    expect(await screen.findByText('pass: 3')).toBeVisible();
    await act(async () => {
      store.saved = { ...store.saved, results: [pass('i01', 30), pass('i02', 30), pass('i03', 30), pass('i04', 20), pass('i05', 20), pass('i06', 20)] };
      backend.steps[0].end({ results: [pass('i01', 30), pass('i02', 30), pass('i03', 30), { ...finding('i04', 'fail'), updatedAt: at(10) }] });
    });
    // Six checks have a verdict while the third step still runs, and i04 kept the one that was saved last.
    expect(await screen.findByText('pass: 6')).toBeVisible();
    expect(screen.queryByText('fail: 1')).toBeNull();
    await act(async () => { backend.steps[2].end(); });
    await screen.findByText(done);
  });

  it('runs fewer steps at the same time once the model deployment turned a run away, and says so at the end', async () => {
    atOnce(3);
    store.saved.sections = Array.from({ length: 6 }, (_, index) => sectionOf(`s${index + 1}`, [`i0${index + 1}`]));
    const backend = held();
    await openSavedReview();
    press('Run full checklist');
    await waitFor(() => expect(calls()).toBe(3));
    await act(async () => { backend.steps[0].end({ throttled: 1 }); });
    expect(calls(), 'two are still running, which is what is allowed now').toBe(3);
    await act(async () => { backend.steps[1].end(); });
    await waitFor(() => expect(calls()).toBe(4));
    await act(async () => { backend.steps[2].end(); });
    await waitFor(() => expect(calls()).toBe(5));
    expect(calls(), 'never more than two at the same time from then on').toBe(5);
    await act(async () => { backend.steps[3].end(); backend.steps[4].end(); });
    await waitFor(() => expect(calls()).toBe(6));
    await act(async () => { backend.steps[5].end(); });
    await screen.findByText(/ran 2 steps at a time instead of 3/);
    expect(screen.getByText(/raise the capacity of the model deployment \(see Model quota in the README\)/)).toBeVisible();
    expect(screen.getByText('6 / 6 checks assessed')).toBeVisible();
  });

  it('starts nothing new after Stop, lets the running steps end, and says that it stopped', async () => {
    atOnce(2);
    store.saved.sections = [sectionOf('s1', ['i01', 'i02', 'i03', 'i04', 'i05', 'i06', 'i08'])];
    const backend = held();
    await openSavedReview();
    press('Run full checklist');
    await waitFor(() => expect(calls()).toBe(2));
    fireEvent.click(await screen.findByRole('button', { name: 'Stop after current batch' }));
    await act(async () => { backend.steps[0].end(); backend.steps[1].end(); });
    expect(await screen.findByText(/Stopped after the current batch/)).toBeVisible();
    expect(calls()).toBe(2);
    expect(screen.getByText('6 / 7 checks assessed')).toBeVisible();
    expect(api.summarizeReview.invoke).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Resume remaining checks' })).toBeEnabled();
  });

  it('ends the run when a step fails, after the steps that run have ended, and keeps what they saved', async () => {
    atOnce(2);
    store.saved.sections = [sectionOf('s1', ['i01', 'i02', 'i03', 'i04', 'i05', 'i06', 'i08'])];
    const backend = held();
    await openSavedReview();
    api.reviewState.invoke.mockClear();
    press('Run full checklist');
    await waitFor(() => expect(calls()).toBe(2));
    await act(async () => { backend.steps[0].fail(new Error('The server refused the step.')); });
    expect(screen.queryByRole('alert'), 'the other step is still running').toBeNull();
    await act(async () => { backend.steps[1].end(); });
    expect(await screen.findByRole('alert')).toHaveTextContent('The server refused the step.');
    expect(calls(), 'no step was started after the failure').toBe(2);
    expect(api.reviewState.invoke, 'the review is read once more, as after a run that ends well').toHaveBeenCalledTimes(1);
    expect(screen.getByText('3 / 7 checks assessed')).toBeVisible();
    expect(api.summarizeReview.invoke).not.toHaveBeenCalled();
  });

  it('runs each retry of a check that failed on its own while the other steps go on', async () => {
    atOnce(2);
    store.saved.sections = [sectionOf('s1', ['i01', 'i02', 'i03', 'i04', 'i05', 'i06'])];
    const backend = held();
    await openSavedReview();
    press('Run full checklist');
    await waitFor(() => expect(calls()).toBe(2));
    // The first step does not finish i02: it is retried on its own, right after, as when the steps run one at a time.
    await act(async () => {
      const failed = { ...finding('i02', 'error'), fixable: false };
      store.saved = { ...store.saved, results: [finding('i01', 'pass'), failed, finding('i03', 'pass')] };
      backend.steps[0].end({ results: store.saved.results });
    });
    await waitFor(() => expect(calls()).toBe(3));
    expect(backend.started()[2]).toEqual(['i02']);
    expect(screen.getByText(/Foundry agents checking 2 steps at the same time/)).toHaveTextContent('i02 on its own · i04, i05, i06');
    await act(async () => { backend.steps[1].end(); backend.steps[2].end(); });
    await screen.findByText(done);
    expect(screen.getByText('6 / 6 checks assessed')).toBeVisible();
  });

  it('keeps the order of the checklist when one step runs at a time, whatever the checks are', async () => {
    atOnce(1);
    store.saved.sections = [sectionOf('s1', ['i47'], 'Tests', () => undefined, ['i47']), sectionOf('s2', ['i07'], 'Speed', () => undefined, ['i07']), sectionOf('s3', ['i01'])];
    const backend = held();
    await openSavedReview();
    press('Run full checklist');
    for (const turn of [1, 2, 3]) {
      await waitFor(() => expect(calls()).toBe(turn));
      await act(async () => { backend.steps[turn - 1].end(); });
    }
    await screen.findByText(done);
    expect(backend.started()).toEqual([['i47'], ['i07'], ['i01']]);
  });

  it('runs the step that times queries alone, after the others, and the step that reads the findings so far after it', async () => {
    atOnce(3);
    store.saved.sections = [sectionOf('s1', ['i47'], 'Tests', () => undefined, ['i47']), sectionOf('s2', ['i07'], 'Speed', () => undefined, ['i07']), sectionOf('s3', ['i01', 'i02', 'i03', 'i04', 'i05', 'i06'])];
    const backend = held();
    await openSavedReview();
    press('Run full checklist');
    await waitFor(() => expect(calls()).toBe(2));
    expect(backend.started()).toEqual([['i01', 'i02', 'i03'], ['i04', 'i05', 'i06']]);
    await act(async () => { backend.steps[0].end(); });
    expect(calls(), 'the queries of the step that is still running would slow the ones that are timed').toBe(2);
    await act(async () => { backend.steps[1].end(); });
    await waitFor(() => expect(calls()).toBe(3));
    expect(backend.started()[2]).toEqual(['i07']);
    expect(calls(), 'it runs alone').toBe(3);
    await act(async () => { backend.steps[2].end(); });
    await waitFor(() => expect(calls()).toBe(4));
    expect(backend.started()[3]).toEqual(['i47']);
    await act(async () => { backend.steps[3].end(); });
    await screen.findByText(done);
    expect(screen.getByText('8 / 8 checks assessed')).toBeVisible();
  });

  it('starts no retry in a step that is still running when another step failed', async () => {
    atOnce(2);
    store.saved.sections = [sectionOf('s1', ['i01', 'i02', 'i03', 'i04', 'i05', 'i06'])];
    const backend = held();
    await openSavedReview();
    press('Run full checklist');
    await waitFor(() => expect(calls()).toBe(2));
    await act(async () => { backend.steps[1].fail(new Error('The server refused the step.')); });
    // The first step does not finish i02, which would be retried on its own if nothing else had gone wrong.
    await act(async () => {
      store.saved = { ...store.saved, results: [finding('i01', 'pass'), { ...finding('i02', 'error'), fixable: false }, finding('i03', 'pass')] };
      backend.steps[0].end({ results: store.saved.results });
    });
    expect(await screen.findByRole('alert')).toHaveTextContent('The server refused the step.');
    expect(calls(), 'no call was made after the failure, the retry of i02 included').toBe(2);
  });

  it('starts no retry in a step that is still running when Fabric refused the queries of another one', async () => {
    atOnce(2);
    store.saved.sections = [sectionOf('s1', ['i01', 'i02', 'i03', 'i04', 'i05', 'i06'])];
    const backend = held();
    await openSavedReview();
    press('Run full checklist');
    await waitFor(() => expect(calls()).toBe(2));
    await act(async () => { backend.steps[1].end({ capacityLimited: true }); });
    await act(async () => {
      store.saved = { ...store.saved, results: [finding('i01', 'pass'), { ...finding('i02', 'error'), fixable: false }, finding('i03', 'pass')] };
      backend.steps[0].end({ results: store.saved.results });
    });
    expect(await screen.findByRole('alert')).toHaveTextContent('Fabric refused the queries of i04, i05, i06');
    expect(calls(), 'the run ended there').toBe(2);
  });

  it('reads the review once more when a run of several steps at a time is stopped, so that the approval, the sign-offs and the questions are those of one moment', async () => {
    atOnce(2);
    store.saved.sections = [sectionOf('s1', ['i01', 'i02', 'i03', 'i04', 'i05', 'i06', 'i08'])];
    const backend = held();
    await openSavedReview();
    api.reviewState.invoke.mockClear();
    press('Run full checklist');
    await waitFor(() => expect(calls()).toBe(2));
    fireEvent.click(await screen.findByRole('button', { name: 'Stop after current batch' }));
    await act(async () => { backend.steps[0].end(); backend.steps[1].end(); });
    expect(await screen.findByText(/Stopped after the current batch/)).toBeVisible();
    expect(api.reviewState.invoke).toHaveBeenCalledTimes(1);
    expect(screen.getByText('6 / 7 checks assessed')).toBeVisible();
  });

  it('keeps the questions as prepared when the answer of a step that read the review earlier comes in after the one that prepared them', async () => {
    atOnce(2);
    store.saved.sections = [sectionOf('s1', ['i70', 'i71', 'i01'], 'Questions', () => undefined, ['i71'])];
    const backend = held();
    await openSavedReview();
    press('Run full checklist');
    await waitFor(() => expect(calls()).toBe(2));
    expect(backend.started()).toEqual([['i70'], ['i01']]);
    await act(async () => { backend.steps[0].end(); });
    await waitFor(() => expect(calls()).toBe(3));
    expect(backend.started()[2]).toEqual(['i71']);
    // The step of i01 read the review before the questions existed, and is answered after the step that prepared them.
    await act(async () => { backend.steps[1].end({ questionsReady: false }); });
    api.reviewState.invoke.mockRejectedValueOnce(new Error('The server did not answer.'));
    await act(async () => { backend.steps[2].fail(new Error('The server refused the step.')); });
    expect(await screen.findByRole('alert')).toHaveTextContent('The server refused the step.');
    // Resuming asks for i71 alone: the page still knows that the questions exist, so it does not prepare them again.
    press('Resume remaining checks');
    await waitFor(() => expect(calls()).toBe(4));
    expect(backend.started()[3]).toEqual(['i71']);
  });
});

describe('the checks to run', () => {
  const tierOfId = (id: string): Tier => (id === 'i01' || id === 'i02' ? 'showstopper' : id === 'i03' || id === 'i04' || id === 'i05' ? 'important' : 'nice');
  const all = () => [sectionOf('s1', ['i01', 'i02', 'i03'], 'Model', tierOfId), sectionOf('s2', ['i04', 'i05', 'i06', 'i07'], 'Dax', tierOfId)];
  const open = async (results: Finding[] = []) => {
    store.saved.allSections = all();
    store.saved.sections = all();
    store.saved.scope = { tiers: ['showstopper', 'important', 'nice'], skipped: {} };
    store.saved.results = results;
    await openSavedReview();
  };
  const box = (name: RegExp) => screen.getByRole('checkbox', { name });

  it('shows how many checks there are of each kind, and that the showstoppers always run', async () => {
    await open();
    const group = screen.getByRole('group', { name: 'Checks to run' });
    expect(within(group).getAllByRole('checkbox').map((entry) => [entry.getAttribute('aria-label') ?? entry.closest('label')?.textContent, (entry as HTMLInputElement).checked, (entry as HTMLInputElement).disabled])).toEqual([
      ['Showstopper (always) · 2', true, true], ['Important · 3', true, false], ['Nice to have · 2', true, false],
    ]);
  });

  it('leaves out a kind when it is unchecked: the review shrinks, the server keeps the choice, and only what is left is run', async () => {
    await open([finding('i06', 'warn')]);
    expect(screen.getByText('1 / 7 checks assessed')).toBeVisible();
    fireEvent.click(box(/Nice to have/));
    await waitFor(() => expect(api.setReviewScope.invoke).toHaveBeenCalledWith({ runId: 'run-id', scope: 'showstopper,important' }, expect.anything()));
    expect(await screen.findByText('0 / 5 checks assessed')).toBeVisible();
    expect(box(/Nice to have/)).not.toBeChecked();
    expect(box(/Nice to have/).closest('label')).toHaveTextContent('Nice to have · 2');
    expect(screen.queryByText('Check i06')).toBeNull();
    api.runReviewItems.invoke.mockClear();
    api.runReviewItems.invoke.mockImplementation(async ({ itemIds }: { itemIds: string[] }) => {
      store.saved = { ...store.saved, results: [...store.saved.results, ...itemIds.map((id) => finding(id, 'pass'))] };
      return reviewJson(store.saved);
    });
    press('Run full checklist');
    await screen.findByText(done);
    expect(api.runReviewItems.invoke.mock.calls.flatMap(([call]) => call.itemIds).sort()).toEqual(['i01', 'i02', 'i03', 'i04', 'i05']);
    expect(screen.getByText('5 / 5 checks assessed')).toBeVisible();
  });

  it('brings the checks back when the kind is checked again, and never offers to leave out the showstoppers', async () => {
    await open();
    fireEvent.click(box(/Nice to have/));
    await waitFor(() => expect(box(/Important/)).toBeEnabled());
    expect(box(/Nice to have/)).not.toBeChecked();
    fireEvent.click(box(/Important/));
    await waitFor(() => expect(api.setReviewScope.invoke).toHaveBeenLastCalledWith({ runId: 'run-id', scope: 'showstopper' }, expect.anything()));
    expect(await screen.findByText('0 / 2 checks assessed')).toBeVisible();
    await waitFor(() => expect(box(/Important/)).toBeEnabled());
    expect(box(/Showstopper/)).toBeDisabled();
    fireEvent.click(box(/Important/));
    await waitFor(() => expect(box(/Nice to have/)).toBeEnabled());
    expect(await screen.findByText('0 / 5 checks assessed')).toBeVisible();
    fireEvent.click(box(/Nice to have/));
    await waitFor(() => expect(api.setReviewScope.invoke).toHaveBeenLastCalledWith({ runId: 'run-id', scope: 'showstopper,important,nice' }, expect.anything()));
    expect(await screen.findByText('0 / 7 checks assessed')).toBeVisible();
  });

  it('says why the choice could not be made, and leaves things as they were', async () => {
    await open();
    api.setReviewScope.invoke.mockRejectedValueOnce(new Error('The review was not found.'));
    fireEvent.click(box(/Nice to have/));
    expect(await screen.findByRole('alert')).toHaveTextContent('The review was not found.');
    expect(screen.getByText('0 / 7 checks assessed')).toBeVisible();
    expect(box(/Nice to have/)).toBeChecked();
  });

  it('cannot be changed while the checks run', async () => {
    await open();
    const backend = held();
    press('Run full checklist');
    await waitFor(() => expect(calls()).toBe(1));
    expect(screen.getByRole('group', { name: 'Checks to run' })).toBeDisabled();
    for (const index of [0, 1, 2]) {
      await waitFor(() => expect(backend.steps.length).toBeGreaterThan(index));
      await act(async () => { backend.steps[index].end(); });
    }
    await screen.findByText(done);
    expect(screen.getByRole('group', { name: 'Checks to run' })).toBeEnabled();
  });
});

describe('reusing conversations', () => {
  const sessionsAsked = () => api.runReviewItems.invoke.mock.calls.map(([call]) => call.session);
  const checkbox = () => screen.getByRole('checkbox', { name: /Reuse conversations/ });

  it('is off until the person turns it on, and every step then says that it does not ask for it', async () => {
    store.saved.sections = [sectionOf('s1', ['i01', 'i02', 'i03', 'i04'])];
    const backend = held();
    await openSavedReview();
    expect(checkbox()).not.toBeChecked();
    expect(checkbox()).toBeEnabled();
    press('Run full checklist');
    await waitFor(() => expect(calls()).toBe(1));
    await act(async () => { backend.steps[0].end(); });
    await waitFor(() => expect(calls()).toBe(2));
    await act(async () => { backend.steps[1].end(); });
    await screen.findByText(done);
    expect(sessionsAsked()).toEqual([0, 0]);
  });

  it('asks the steps of a first attempt to go on in one conversation once it is turned on, and the browser keeps the choice', async () => {
    store.saved.sections = [sectionOf('s1', ['i01', 'i02', 'i03', 'i04'])];
    const backend = held();
    await openSavedReview();
    fireEvent.click(checkbox());
    expect(checkbox()).toBeChecked();
    expect(localStorage.getItem(REUSE_KEY)).toBe('on');
    press('Run full checklist');
    await waitFor(() => expect(calls()).toBe(1));
    expect(checkbox(), 'it cannot be changed while the checks run').toBeDisabled();
    await act(async () => { backend.steps[0].end(); });
    await waitFor(() => expect(calls()).toBe(2));
    await act(async () => { backend.steps[1].end(); });
    await screen.findByText(done);
    expect(sessionsAsked()).toEqual([1, 1]);
    fireEvent.click(checkbox());
    expect(localStorage.getItem(REUSE_KEY)).toBe('off');
  });

  it('starts on when the browser kept it on, and gives each step that runs at the same time a lane of its own, the lowest one that no running step holds', async () => {
    localStorage.setItem(REUSE_KEY, 'on');
    store.saved.sections = [sectionOf('s1', ['i01', 'i02', 'i03', 'i04', 'i05', 'i06', 'i08'])];
    atOnce(2);
    const backend = held();
    await openSavedReview();
    expect(checkbox(), 'it works with several steps at once: each has a conversation of its own').toBeEnabled();
    expect(checkbox()).toBeChecked();
    expect(screen.queryByText('(one step at a time only)')).toBeNull();
    press('Run full checklist');
    await waitFor(() => expect(calls()).toBe(2));
    expect(sessionsAsked()).toEqual([1, 2]);
    // The step of the second lane ends first: the next step takes that lane, not the one that is still held.
    await act(async () => { backend.steps[1].end(); });
    await waitFor(() => expect(calls()).toBe(3));
    expect(sessionsAsked()).toEqual([1, 2, 2]);
    await act(async () => { backend.steps[0].end(); backend.steps[2].end(); });
    await screen.findByText(done);
    expect(sessionsAsked()).toEqual([1, 2, 2]);
  });

  it('is not asked for when steps run at the same time and the box is off', async () => {
    localStorage.setItem(REUSE_KEY, 'off');
    store.saved.sections = [sectionOf('s1', ['i01', 'i02', 'i03', 'i04'])];
    atOnce(2);
    const backend = held();
    await openSavedReview();
    expect(checkbox()).not.toBeChecked();
    press('Run full checklist');
    await waitFor(() => expect(calls()).toBe(2));
    await act(async () => { backend.steps[0].end(); backend.steps[1].end(); });
    await screen.findByText(done);
    expect(sessionsAsked()).toEqual([0, 0]);
  });

  it('is not asked for when failed checks are retried: a retry has a conversation of its own', async () => {
    localStorage.setItem(REUSE_KEY, 'on');
    store.saved.sections = [sectionOf('s1', ['i01', 'i02', 'i03', 'i04'])];
    store.saved.results = [finding('i01', 'error'), finding('i02', 'pass'), finding('i03', 'pass'), finding('i04', 'pass')];
    const backend = held();
    await openSavedReview();
    expect(checkbox()).toBeChecked();
    press('Retry failed checks');
    await waitFor(() => expect(calls()).toBe(1));
    await act(async () => { backend.steps[0].end(); });
    await screen.findByText(done);
    expect(sessionsAsked()).toEqual([0]);
  });
});

describe('what a run used of the model deployment', () => {
  it('is told once the run ends, adding up the steps, and not before', async () => {
    atOnce(2);
    store.saved.sections = [sectionOf('s1', ['i01', 'i02', 'i03', 'i04'])];
    const backend = held();
    await openSavedReview();
    press('Run full checklist');
    await waitFor(() => expect(calls()).toBe(2));
    expect(screen.queryByText(/The model deployment counted/)).toBeNull();
    await act(async () => {
      backend.steps[0].end({ usage: { responses: 3, input: 95_103, cached: 61_645, output: 2_022 } });
      backend.steps[1].end({ usage: { responses: 2, input: 40_000, cached: 10_000, output: 1_000 } });
    });
    await screen.findByText(done);
    expect(screen.getByText('The model deployment counted 135.1K input tokens (53 % from the prompt cache, which is billed at a fraction) and 3K output tokens for this run.')).toBeVisible();
  });

  it('says nothing when the server reports nothing that can be counted', async () => {
    store.saved.sections = [sectionOf('s1', ['i01'])];
    const backend = held();
    await openSavedReview();
    press('Run full checklist');
    await waitFor(() => expect(calls()).toBe(1));
    await act(async () => { backend.steps[0].end({ usage: 'a lot' }); });
    await screen.findByText(done);
    expect(screen.queryByText(/The model deployment counted/)).toBeNull();
  });
});

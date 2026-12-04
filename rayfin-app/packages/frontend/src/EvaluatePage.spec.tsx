import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import EvaluatePage from '@/EvaluatePage';
import { CAPACITY_LIMIT_TEXT, QUERY_BLOCK_TEXT } from '@/capacity';
import type { EvalState } from '@/eval-data';
import { forgetContext } from '@/evaluate/draft';
import { forgetAllFlights, endedCount, flightOf, lookingTiming } from '@/evaluate/flights';
import type { PageProps } from '@/page-contracts';
import { peekInterruptedReview, recoveryTiming, reloadApp, SESSION_ENDED } from '@/session-recovery';
import { coverage, coverageArea, evalState, FakeEval, finishedState, latch, pageProps, question, questions, result, run, runSummary } from '@/test/fixtures-eval';

vi.mock('@/session-recovery', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/session-recovery')>()), LOST_STEP_PAUSE_MS: 0, READ_PAUSES_MS: [0, 0], reloadApp: vi.fn() }));

const tokenPattern = expect.stringMatching(/^test-token-\d+$/);
type Gate = ReturnType<typeof latch<void>>;
const unauthorized = () => Object.assign(new Error('HTTP Error 401'), { status: 401 });
const timedOut = () => new Error('Request timed out after 245000ms');
const ALL_BATCHES = [0, 1, 2, 3, 4];

beforeEach(() => {
  sessionStorage.clear();
  vi.mocked(reloadApp).mockReset();
  recoveryTiming.pollMs = 0;
  recoveryTiming.stepCeilingMs = 0;
  recoveryTiming.now = () => Date.now();
  lookingTiming.forMs = 4 * 60_000;
  lookingTiming.everyMs = 5;
  lookingTiming.now = () => Date.now();
  forgetAllFlights();
  forgetContext();
});
afterEach(() => {
  vi.restoreAllMocks();
  Reflect.deleteProperty(URL, 'createObjectURL');
  Reflect.deleteProperty(URL, 'revokeObjectURL');
  Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
});

/** A state with `count` questions that are ready to run and all five batches written. */
const ready = (count = 5, over: Partial<EvalState> = {}) => evalState({
  questions: questions(count), set: { approved: true, source: 'generated', context: '', targetCount: 25, batchesDone: ALL_BATCHES }, ...over,
});

/** Mounts the page on a fake server and waits for it to load. */
async function open(state: EvalState = evalState(), over: Partial<PageProps> = {}) {
  const fake = new FakeEval(state);
  const props = pageProps(fake, over);
  const view = render(<EvaluatePage {...props} />);
  await screen.findByRole('heading', { name: 'Step 1: Write the test questions' });
  return { fake, props, ...view };
}
const press = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const step = (title: string) => screen.getByRole('heading', { name: title }).closest('section') as HTMLElement;
const rows = () => within(screen.getByRole('table', { name: 'Test questions' })).getAllByRole('row').slice(1);
const batchesAsked = (fake: FakeEval) => fake.functions.evalGenerate.invoke.mock.calls.map(([input]) => input.batch);
const savedList = (fake: FakeEval, call = -1) => JSON.parse(fake.functions.evalSaveQuestions.invoke.mock.calls.at(call)![0].questions) as Record<string, unknown>[];
const sleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });
const finishedRun = () => screen.findByRole('button', { name: 'Run the evaluation again' });

/** Shows the page again for the same evaluation, as the shell does when the person chooses the Evaluate tab again. */
async function comeBack(props: PageProps, over: Partial<PageProps> = {}) {
  const view = render(<EvaluatePage {...props} {...over} />);
  await screen.findByRole('heading', { name: 'Step 1: Write the test questions' });
  return view;
}

/** Holds each call of `evalGenerate` until the spec opens its latch, so that the page can be looked at between batches. */
function holdBatches(fake: FakeEval) {
  const original = fake.functions.evalGenerate.invoke.getMockImplementation()!;
  const gates = new Map<number, Gate>();
  const gateOf = (batch: number) => gates.get(batch) ?? gates.set(batch, latch()).get(batch)!;
  fake.functions.evalGenerate.invoke.mockImplementation(async (input) => {
    await gateOf(input.batch).opened;
    return original(input);
  });
  return { release: (batch: number) => act(async () => gateOf(batch).open()) };
}

/** Holds each question's answer until the spec opens its latch; the fake counts how many answers are in flight. */
function holdAnswers(fake: FakeEval) {
  const gates = new Map<string, Gate>();
  const gateOf = (id: string) => gates.get(id) ?? gates.set(id, latch()).get(id)!;
  fake.beforeAnswer = (id) => gateOf(id).opened;
  return { release: (...ids: string[]) => act(async () => ids.forEach((id) => gateOf(id).open())) };
}

/** Records what the page saves as a file instead of saving it. */
function spyOnDownloads() {
  const blobs: Blob[] = [];
  const names: string[] = [];
  Object.assign(URL, { createObjectURL: vi.fn((blob: Blob) => { blobs.push(blob); return 'blob:test'; }), revokeObjectURL: vi.fn() });
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function click(this: HTMLAnchorElement) { names.push(this.download); });
  return { blobs, names };
}

describe('opening the page', () => {
  it('shows that it is loading, then the empty evaluation with the first step ready', async () => {
    const fake = new FakeEval();
    render(<EvaluatePage {...pageProps(fake)} />);
    expect(screen.getByRole('status', { name: 'Loading the evaluation' })).toBeVisible();
    await screen.findByRole('heading', { name: 'Step 1: Write the test questions' });
    expect(fake.functions.evalState.invoke).toHaveBeenCalledWith({ runId: run.id }, expect.anything());
    expect(screen.getByRole('heading', { name: 'Test the model with real questions' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Generate 25 questions' })).toBeEnabled();
    expect(screen.getByText('No questions yet')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Run evaluation' })).toBeDisabled();
    expect(screen.getByText('Write or add at least one valid question first.')).toBeVisible();
    expect(screen.getByText('No results yet')).toBeVisible();
  });

  it('says plainly that the assistant is a simulation of Copilot, and what it can see', async () => {
    await open();
    const note = screen.getByRole('note');
    expect(note).toHaveTextContent('A simulated assistant, not Copilot.');
    expect(note).toHaveTextContent('It sees only what your model exposes to AI answers');
    expect(note).toHaveTextContent('approximates how Copilot behaves');
    expect(note).toHaveTextContent('Use the score to find gaps in the model, not as a certificate.');
    expect(screen.getByText(/Nothing in your model is changed/)).toBeVisible();
    expect(screen.getByText('How the test works')).toBeVisible();
    expect(screen.getByText(/Assistant: Simulated Copilot\./)).toBeInTheDocument();
  });

  it('says that the model holds no data when the review says so, and nothing otherwise', async () => {
    const { unmount } = await open(evalState(), { dataState: { state: 'unprocessed', table: 'Sales', checkedAt: '2026-12-04T18:00:00.000Z' } });
    const notice = screen.getByRole('status', { name: 'The model holds no data' });
    expect(notice).toHaveTextContent('The questions of an evaluation are answered with the values the model returns, so an evaluation now would only measure the empty tables.');
    expect(notice).toHaveTextContent('What to do: Refresh the model in Fabric, then select Retry failed checks on the Review page before you evaluate it.');
    unmount();
    await open(evalState(), { dataState: { state: 'ok', checkedAt: '2026-12-04T18:00:00.000Z' } });
    expect(screen.queryByRole('status', { name: 'The model holds no data' })).toBeNull();
  });

  it('reports a failed load in an alert and loads again on request', async () => {
    const fake = new FakeEval();
    fake.functions.evalState.invoke.mockRejectedValueOnce(new Error('UserThrown: Could not reach the server.'));
    render(<EvaluatePage {...pageProps(fake)} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the evaluation: Could not reach the server.');
    press('Try again');
    await screen.findByRole('heading', { name: 'Step 1: Write the test questions' });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('asks for the evaluation again by itself when the server does not answer, and shows the page as soon as one try is answered', async () => {
    const fake = new FakeEval();
    fake.functions.evalState.invoke.mockRejectedValueOnce(new Error('Request timed out after 90000ms')).mockRejectedValueOnce(new Error('HTTP Error 503'));
    render(<EvaluatePage {...pageProps(fake)} />);
    await screen.findByRole('heading', { name: 'Step 1: Write the test questions' });
    expect(fake.functions.evalState.invoke).toHaveBeenCalledTimes(3);
    expect(fake.functions.evalState.invoke).toHaveBeenLastCalledWith({ runId: run.id }, { timeoutMs: 90_000 });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('says that the database is slow, and that nothing was lost, when the server never answers; a request it refused is shown at once', async () => {
    const fake = new FakeEval();
    fake.functions.evalState.invoke.mockRejectedValue(new Error('Request timed out after 90000ms'));
    const view = render(<EvaluatePage {...pageProps(fake)} />);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Could not load the evaluation: Request timed out after 90000ms');
    expect(alert).toHaveTextContent('slow to answer, usually because the Fabric capacity is busy. Nothing was lost');
    expect(fake.functions.evalState.invoke).toHaveBeenCalledTimes(3);
    view.unmount();

    const refused = new FakeEval();
    refused.functions.evalState.invoke.mockRejectedValue(new Error('Load the semantic model successfully before running checks.'));
    render(<EvaluatePage {...pageProps(refused)} />);
    const refusal = await screen.findByRole('alert');
    expect(refusal).toHaveTextContent('Could not load the evaluation: Load the semantic model successfully before running checks.');
    expect(refusal).not.toHaveTextContent('Fabric capacity');
    expect(refused.functions.evalState.invoke).toHaveBeenCalledTimes(1);
  });

  it('refuses an answer that does not have the expected shape, with the project\'s plain error', async () => {
    const fake = new FakeEval();
    fake.functions.evalState.invoke.mockResolvedValueOnce({ state: { questions: 'q01' } } as never);
    render(<EvaluatePage {...pageProps(fake)} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the evaluation: The server returned an invalid collection.');
  });

  it('reads the state when the server hands it over as JSON text', async () => {
    const fake = new FakeEval(ready(3));
    fake.functions.evalState.invoke.mockResolvedValueOnce(JSON.stringify({ state: ready(3) }) as never);
    render(<EvaluatePage {...pageProps(fake)} />);
    await screen.findByRole('heading', { name: 'Step 1: Write the test questions' });
    expect(rows()).toHaveLength(3);
  });

  it('starts again from nothing when another model is loaded', async () => {
    const { fake, props, rerender } = await open(ready(3));
    expect(rows()).toHaveLength(3);
    fake.state = evalState();
    rerender(<EvaluatePage {...props} run={{ ...run, id: 'run-2', displayName: 'Another model' }} />);
    await screen.findByText('No questions yet');
    expect(fake.functions.evalState.invoke).toHaveBeenLastCalledWith({ runId: 'run-2' }, expect.anything());
  });

  it('shows where the evaluation stands in a flow of four steps, and jumps to a step when asked', async () => {
    const scrollIntoView = vi.fn();
    Object.assign(Element.prototype, { scrollIntoView });
    await open(ready(4));
    const flow = screen.getByRole('navigation', { name: 'Evaluation steps' });
    const items = within(flow).getAllByRole('listitem');
    expect(items.map((item) => item.getAttribute('aria-current'))).toEqual([null, 'step', null, null]);
    expect(items[1]).toHaveTextContent('4 ready');
    expect(within(items[0]).getByRole('button', { name: /^Completed: Write questions/ })).toBeVisible();
    expect(within(items[2]).getByRole('button', { name: /^Not started: Run/ })).toBeVisible();
    fireEvent.click(within(flow).getByRole('button', { name: /Run/ }));
    expect(scrollIntoView).toHaveBeenCalled();
    expect(screen.getByRole('heading', { name: 'Step 3: Run the evaluation' })).toHaveFocus();
  });
});

describe('writing the questions', () => {
  it('writes the five batches one after the other, shows which one is being written, and ends with a report', async () => {
    const { fake } = await open();
    const held = holdBatches(fake);
    press('Generate 25 questions');
    expect(await screen.findByText('Batch 1 of 5')).toBeVisible();
    expect(screen.getByRole('progressbar', { name: 'Question writing progress' })).toHaveAttribute('value', '0');
    expect(screen.getByRole('progressbar', { name: 'Question writing progress' })).toHaveAttribute('max', '5');
    for (const name of ['Generate 25 questions', 'Add my own question', 'Import CSV']) expect(screen.getByRole('button', { name })).toBeDisabled();
    await held.release(0);
    expect(await screen.findByText('Batch 2 of 5')).toBeVisible();
    expect(screen.getByText('5 new questions so far.', { exact: false })).toBeVisible();
    expect(screen.getByRole('progressbar', { name: 'Question writing progress' })).toHaveAttribute('value', '1');
    for (const batch of [1, 2, 3]) await held.release(batch);
    expect(await screen.findByText('Batch 5 of 5')).toBeVisible();
    await held.release(4);
    expect(await screen.findByText('Done: the assistant added 25 questions.')).toBeVisible();
    expect(batchesAsked(fake)).toEqual(ALL_BATCHES);
    expect(fake.functions.evalGenerate.invoke).toHaveBeenCalledWith({ runId: run.id, batch: 0, businessContext: '', userToken: tokenPattern, settings: '{"size":25,"levels":["simple","medium","complex"]}' }, { timeoutMs: 245_000 });
    expect(new Set(fake.functions.evalGenerate.invoke.mock.calls.map(([input]) => input.userToken)).size).toBe(5);
    expect(rows()).toHaveLength(25);
    expect(screen.queryByText('Batch 5 of 5')).toBeNull();
    expect(screen.getByRole('button', { name: 'Write a new set of questions' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Run evaluation' })).toBeEnabled();
  });

  it('passes the chosen number of questions and complexity levels to every batch, and names the size on the button', async () => {
    const { fake } = await open();
    const held = holdBatches(fake);
    fireEvent.change(screen.getByRole('combobox', { name: 'Number of questions' }), { target: { value: '40' } });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Very complex' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Simple' }));
    expect(screen.getByRole('checkbox', { name: 'Very complex' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Simple' })).not.toBeChecked();
    press('Generate 40 questions');
    expect(await screen.findByText('Batch 1 of 5')).toBeVisible();
    expect(fake.functions.evalGenerate.invoke).toHaveBeenCalledWith(
      expect.objectContaining({ batch: 0, settings: '{"size":40,"levels":["medium","complex","very-complex"]}' }), { timeoutMs: 245_000 },
    );
    await held.release(0);
  });

  it('never lets the last complexity level be unchecked', async () => {
    await open();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Simple' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Medium' }));
    const last = screen.getByRole('checkbox', { name: 'Complex' });
    expect(last).toBeChecked();
    expect(last).toBeDisabled();
  });

  it('keeps the chosen settings when the page is left and shown again, so that the rest of a set is written with the settings of its first batches', async () => {
    const { props, unmount } = await open();
    fireEvent.change(screen.getByRole('combobox', { name: 'Number of questions' }), { target: { value: '15' } });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Simple' }));
    unmount();
    await comeBack(props);
    expect(screen.getByRole('combobox', { name: 'Number of questions' })).toHaveValue('15');
    expect(screen.getByRole('checkbox', { name: 'Simple' })).not.toBeChecked();
    expect(screen.getByRole('button', { name: 'Generate 15 questions' })).toBeEnabled();
  });

  it('offers the settings again when a new set is about to replace the one that was written, and writes the new set with them', async () => {
    const { fake } = await open(ready(4));
    fireEvent.change(screen.getByRole('combobox', { name: 'Number of questions' }), { target: { value: '10' } });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Very complex' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Simple' }));
    press('Write a new set of questions');
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Replace and write new questions' }));
    expect(await screen.findByText(/^Done: the assistant added \d+ questions\.$/)).toBeVisible();
    expect(fake.functions.evalGenerate.invoke).toHaveBeenCalledWith(
      expect.objectContaining({ batch: 0, settings: '{"size":10,"levels":["medium","complex","very-complex"]}' }), { timeoutMs: 245_000 },
    );
  });

  it('does not offer the settings in the middle of a set: the batches that are left follow the plan of the ones that are written', async () => {
    await open(evalState({ questions: questions(10), set: { approved: true, source: 'generated', context: '', targetCount: 25, batchesDone: [0, 1] } }));
    expect(screen.queryByRole('combobox', { name: 'Number of questions' })).toBeNull();
    expect(screen.queryByRole('group', { name: 'Complexity levels' })).toBeNull();
  });

  it('moves the reader to the report when the questions are written, and offers the next step', async () => {
    const { fake } = await open();
    const held = holdBatches(fake);
    press('Generate 25 questions');
    const panel = (await screen.findByText('Batch 1 of 5')).closest('[tabindex="-1"]');
    await waitFor(() => expect(panel).toHaveFocus());
    for (const batch of ALL_BATCHES) await held.release(batch);
    const report = (await screen.findByText('Done: the assistant added 25 questions.')).closest('[tabindex="-1"]');
    await waitFor(() => expect(report).toHaveFocus());
    press('Review the questions');
    expect(screen.getByRole('heading', { name: 'Step 2: Review the questions' })).toHaveFocus();
  });

  it('sends the business context, counts its characters, and keeps what was typed', async () => {
    const { fake } = await open();
    const context = screen.getByRole('textbox', { name: /Business context/ });
    expect(screen.getByText('0 / 2000')).toBeVisible();
    fireEvent.change(context, { target: { value: 'A retailer. Fiscal year starts in July.' } });
    expect(screen.getByText('39 / 2000')).toBeVisible();
    press('Generate 25 questions');
    await screen.findByText('Done: the assistant added 25 questions.');
    expect(fake.functions.evalGenerate.invoke.mock.calls.every(([input]) => input.businessContext === 'A retailer. Fiscal year starts in July.')).toBe(true);
    expect(context).toHaveValue('A retailer. Fiscal year starts in July.');
  });

  it('lets the user review a grounded context suggestion, add it to their own text, and save it without changing Improve settings', async () => {
    const { fake } = await open();
    fake.improveContext = { consumption: 'reports', stability: 'stable', business: '' };
    const context = screen.getByRole('textbox', { name: /Business context/ });
    fireEvent.change(context, { target: { value: 'Our finance team uses this.' } });
    press('Suggest context from model');
    const suggestion = await screen.findByRole('region', { name: 'Suggested business context' });
    expect(suggestion).toHaveTextContent('The model describes sales by region.');
    expect(suggestion).toHaveTextContent('definition/tables/Sales.tmdl');
    expect(suggestion).toHaveTextContent('table Sales');
    expect(suggestion).toHaveTextContent('Who uses the model?');
    expect(context).toHaveValue('Our finance team uses this.');
    fireEvent.click(within(suggestion).getByRole('button', { name: 'Add suggestion to my context' }));
    expect(context).toHaveValue('Our finance team uses this.\n\nThe model describes sales by region.');
    press('Save context for both pages');
    await screen.findByText('Business context saved for both Evaluate and Improve.');
    expect(fake.improveContext).toEqual({ consumption: 'reports', stability: 'stable', business: 'Our finance team uses this.\n\nThe model describes sales by region.' });
    press('Generate 25 questions');
    await screen.findByText('Done: the assistant added 25 questions.');
    expect(fake.functions.evalGenerate.invoke.mock.calls.every(([input]) => input.businessContext === fake.improveContext.business)).toBe(true);
  });

  it('reports a suggestion failure without replacing the user’s context', async () => {
    const { fake } = await open();
    fake.functions.evalSuggestContext.invoke.mockRejectedValueOnce(new Error('The model could not be read.'));
    const context = screen.getByRole('textbox', { name: /Business context/ });
    fireEvent.change(context, { target: { value: 'My own context.' } });
    press('Suggest context from model');
    expect(await screen.findByRole('alert')).toHaveTextContent('The model could not be read.');
    expect(context).toHaveValue('My own context.');
    expect(fake.functions.improveSaveContext.invoke).not.toHaveBeenCalled();
  });

  it('starts from the context the server holds', async () => {
    await open(ready(2, { set: { approved: true, source: 'generated', context: 'Saved context', targetCount: 25, batchesDone: ALL_BATCHES } }));
    expect(screen.getByRole('textbox', { name: /Business context/ })).toHaveValue('Saved context');
  });

  it('stops after the batch it is writing, and writes only the rest when asked again', async () => {
    const { fake } = await open();
    const held = holdBatches(fake);
    press('Generate 25 questions');
    await held.release(0);
    await screen.findByText('Batch 2 of 5');
    press('Stop after this batch');
    expect(screen.getByRole('button', { name: 'Stopping after this batch...' })).toBeDisabled();
    await held.release(1);
    expect(await screen.findByText('Stopped after 2 of 5 batches. 10 questions added so far. Use the Generate button to write the rest.')).toBeVisible();
    expect(batchesAsked(fake)).toEqual([0, 1]);
    expect(rows()).toHaveLength(10);
    expect(screen.queryByRole('button', { name: /Stop after this batch/ })).toBeNull();
    press('Generate the remaining questions');
    await held.release(2);
    await held.release(3);
    await held.release(4);
    await screen.findByText('Done: the assistant added 15 questions.');
    expect(batchesAsked(fake)).toEqual([0, 1, 2, 3, 4]);
    expect(rows()).toHaveLength(25);
  });

  it('tells how many questions were dropped, why, and shows the server\'s notice', async () => {
    const { fake } = await open();
    const original = fake.functions.evalGenerate.invoke.getMockImplementation()!;
    fake.functions.evalGenerate.invoke.mockImplementation(async (input) => {
      const output = await original(input);
      return input.batch === 0
        ? { ...output, dropped: [{ text: 'Which region is best?', reason: 'The reference query returned no rows.' }, { text: 'Q2', reason: 'The cross-check did not match.' }, { text: 'Q3', reason: 'The query failed.' }], notice: 'Three questions were not usable.' }
        : output;
    });
    press('Generate 25 questions');
    expect(await screen.findByText('3 questions were dropped because their reference query failed or did not return an answer.')).toBeVisible();
    expect(screen.getByText('Three questions were not usable.')).toBeVisible();
    expect(screen.getByText('Which region is best?')).toBeInTheDocument();
    expect(screen.getByText(': The reference query returned no rows.', { exact: false })).toBeInTheDocument();
    expect(screen.getByText(': The cross-check did not match.', { exact: false })).toBeInTheDocument();
  });

  it('leaves out what the server says about every batch that the headline and the list of dropped questions already say, and keeps the rest', async () => {
    const { fake } = await open();
    const original = fake.functions.evalGenerate.invoke.getMockImplementation()!;
    fake.functions.evalGenerate.invoke.mockImplementation(async (input) => {
      const output = await original(input);
      const routine = `Added ${output.added} questions (batch ${input.batch + 1} of 5).`;
      return { ...output, notice: input.batch === 3 ? `${routine} The agent stopped before it finished, but its questions were kept.` : routine };
    });
    press('Generate 25 questions');
    expect(await screen.findByText('Done: the assistant added 25 questions.')).toBeVisible();
    expect(screen.getByText('The agent stopped before it finished, but its questions were kept.')).toBeVisible();
    expect(screen.queryByText(/Added 5 questions \(batch/)).toBeNull();
  });

  it('says so when the assistant writes nothing, without treating it as a failure', async () => {
    const { fake } = await open();
    fake.functions.evalGenerate.invoke.mockImplementation(async (input) => ({
      state: JSON.parse(JSON.stringify(fake.state)), added: 0, dropped: [], notice: input.batch === 0 ? 'The writer found nothing it could verify.' : '',
    }));
    press('Generate 25 questions');
    expect(await screen.findByText('The assistant did not add any questions this time. Try again, or add your own.')).toBeVisible();
    expect(screen.getByText('The writer found nothing it could verify.')).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(batchesAsked(fake)).toEqual(ALL_BATCHES);
  });

  it('renews the session before every batch, because a step cannot renew it', async () => {
    const fake = new FakeEval();
    const refresh = vi.fn(async () => undefined);
    Object.assign(fake.client, { auth: { getSession: () => ({ expiresAt: new Date(Date.now() + 60_000) }), hasRefreshToken: () => true, refreshSession: refresh } });
    render(<EvaluatePage {...pageProps(fake)} />);
    await screen.findByRole('heading', { name: 'Step 1: Write the test questions' });
    press('Generate 25 questions');
    await screen.findByText('Done: the assistant added 25 questions.');
    expect(refresh).toHaveBeenCalledTimes(5);
  });

  it('does not repeat a batch whose answer was lost when the server saved it, and goes on', async () => {
    const { fake } = await open();
    const original = fake.functions.evalGenerate.invoke.getMockImplementation()!;
    fake.functions.evalGenerate.invoke.mockImplementationOnce(async (input) => {
      await original(input);
      throw timedOut();
    });
    press('Generate 25 questions');
    expect(await screen.findByText('Done: the assistant added 25 questions.')).toBeVisible();
    expect(batchesAsked(fake)).toEqual(ALL_BATCHES);
    expect(screen.getByText('Batch 1 finished on the server although its answer did not arrive.')).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('waits for a step that is still running on the server, and repeats nothing once it has saved', async () => {
    recoveryTiming.stepCeilingMs = 60_000;
    let now = 0;
    recoveryTiming.now = () => now;
    const { fake } = await open();
    const original = fake.functions.evalGenerate.invoke.getMockImplementation()!;
    fake.functions.evalGenerate.invoke.mockImplementationOnce(async () => { throw timedOut(); });
    const read = fake.functions.evalState.invoke.getMockImplementation()!;
    let looks = 0;
    fake.functions.evalState.invoke.mockImplementation(async (...args) => {
      now += 20_000;
      // The step finishes on the server while the page is looking: the third look finds it.
      if (++looks === 3) await original({ runId: run.id, batch: 0, businessContext: '', userToken: 'server' });
      return read(...args);
    });
    press('Generate 25 questions');
    expect(await screen.findByText('Done: the assistant added 25 questions.')).toBeVisible();
    expect(batchesAsked(fake)).toEqual(ALL_BATCHES);
    expect(looks).toBeGreaterThanOrEqual(3);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('says that it is looking for what the server saved while it waits, and asks again if nothing was', async () => {
    const { fake } = await open();
    fake.functions.evalGenerate.invoke.mockImplementationOnce(async () => { throw timedOut(); });
    const read = fake.functions.evalState.invoke.getMockImplementation()!;
    const looking = latch();
    fake.functions.evalState.invoke.mockImplementation(async (...args) => {
      await looking.opened;
      return read(...args);
    });
    press('Generate 25 questions');
    expect(await screen.findByText('The server did not answer for batch 1. Checking what it saved...')).toBeVisible();
    await act(async () => looking.open());
    await screen.findByText('Done: the assistant added 25 questions.');
    expect(batchesAsked(fake)).toEqual([0, 0, 1, 2, 3, 4]);
  });

  it('asks again once for a batch the server never answered or saved, and then gives up with a way forward', async () => {
    const { fake } = await open();
    fake.functions.evalGenerate.invoke.mockImplementation(async () => { throw timedOut(); });
    press('Generate 25 questions');
    expect(await screen.findByRole('alert')).toHaveTextContent('The server did not answer for batch 1, even when it was asked again. Everything saved so far is kept. Choose the Generate button again to carry on.');
    expect(batchesAsked(fake)).toEqual([0, 0]);
    expect(screen.getByRole('button', { name: 'Generate 25 questions' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Reconnect' })).toBeNull();
  });

  it('reports a lost session with a way back, and remembers the review so that it is restored after the reconnect', async () => {
    const { fake } = await open();
    const original = fake.functions.evalGenerate.invoke.getMockImplementation()!;
    fake.functions.evalGenerate.invoke.mockImplementation(async (input) => {
      if (input.batch === 2) throw unauthorized();
      return original(input);
    });
    press('Generate 25 questions');
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(SESSION_ENDED);
    expect(alert).toHaveTextContent('Everything saved so far is kept. Choose Reconnect, then open the Evaluate tab to carry on.');
    expect(rows()).toHaveLength(10);
    expect(peekInterruptedReview()).toBe(run.id);
    fireEvent.click(within(alert).getByRole('button', { name: 'Reconnect' }));
    expect(reloadApp).toHaveBeenCalledTimes(1);
  });

  it('shows any other failure plainly, keeps the questions already written, and can be tried again', async () => {
    const { fake } = await open();
    const original = fake.functions.evalGenerate.invoke.getMockImplementation()!;
    fake.functions.evalGenerate.invoke.mockImplementationOnce(original);
    fake.functions.evalGenerate.invoke.mockRejectedValueOnce(new Error('UserThrown: The Foundry agent is busy.'));
    press('Generate 25 questions');
    expect(await screen.findByRole('alert')).toHaveTextContent('The Foundry agent is busy.');
    expect(rows()).toHaveLength(5);
    expect(screen.getByText('Stopped after 1 of 5 batches. 5 questions added so far. Use the Generate button to write the rest.')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Generate the remaining questions' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Reconnect' })).toBeNull();
  });

  it('does not let the questions be written while another operation is running', async () => {
    const { fake } = await open();
    const held = holdBatches(fake);
    press('Generate 25 questions');
    await screen.findByText('Batch 1 of 5');
    press('Generate 25 questions');
    expect(batchesAsked(fake)).toEqual([0]);
    await held.release(0);
    await held.release(1);
    await held.release(2);
    await held.release(3);
    await held.release(4);
    await screen.findByText('Done: the assistant added 25 questions.');
    expect(batchesAsked(fake)).toEqual(ALL_BATCHES);
  });
  it('offers a whole new set, not a button that does nothing, once every batch is written', async () => {
    const { fake } = await open(ready(4));
    expect(screen.queryByRole('button', { name: /^Generate/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Write a new set of questions' })).toBeEnabled();
    expect(screen.getByText('The assistant has written all 5 batches. Writing a new set replaces every question in step 2, including the ones you added or changed.')).toBeVisible();
    expect(fake.functions.evalGenerate.invoke).not.toHaveBeenCalled();
  });

  it('asks before it replaces every question, and changes nothing when the answer is no', async () => {
    const { fake } = await open(ready(4));
    const opener = screen.getByRole('button', { name: 'Write a new set of questions' });
    opener.focus();
    fireEvent.click(opener);
    const dialog = screen.getByRole('dialog', { name: 'Replace all the questions?' });
    expect(dialog).toHaveTextContent('This deletes the 4 questions in the test set, including the ones you added or changed.');
    expect(dialog).toHaveTextContent('The results of earlier runs stay in the history, but their answers are no longer listed');
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(opener).toHaveFocus();
    expect(fake.functions.evalSaveQuestions.invoke).not.toHaveBeenCalled();
    expect(fake.functions.evalGenerate.invoke).not.toHaveBeenCalled();
    expect(rows()).toHaveLength(4);
  });

  it('empties the set first, which lets the server write every batch again, and writes all five with the context on the page', async () => {
    const { fake } = await open(ready(4, { set: { approved: true, source: 'edited', context: 'The old context.', targetCount: 25, batchesDone: ALL_BATCHES } }));
    fireEvent.change(screen.getByRole('textbox', { name: /Business context/ }), { target: { value: 'A new context.' } });
    press('Write a new set of questions');
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Replace and write new questions' }));
    expect(await screen.findByText('Done: the assistant added 25 questions.')).toBeVisible();
    expect(fake.functions.evalSaveQuestions.invoke).toHaveBeenCalledTimes(1);
    expect(savedList(fake, 0)).toEqual([]);
    expect(batchesAsked(fake)).toEqual(ALL_BATCHES);
    expect(fake.functions.evalGenerate.invoke.mock.calls.every(([input]) => input.businessContext === 'A new context.')).toBe(true);
    expect(rows()).toHaveLength(25);
    expect(rows()[0]).toHaveTextContent(question(5).id);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByText('0 questions saved.')).toBeNull();
  });

  it('shows the progress of the new set where the writing is, and moves the reader there', async () => {
    const { fake } = await open(ready(4));
    const held = holdBatches(fake);
    press('Write a new set of questions');
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Replace and write new questions' }));
    const panel = (await screen.findByText('Batch 1 of 5')).closest('[tabindex="-1"]');
    await waitFor(() => expect(panel).toHaveFocus());
    expect(screen.queryByRole('table', { name: 'Test questions' })).toBeNull();
    for (const batch of ALL_BATCHES) await held.release(batch);
    await screen.findByText('Done: the assistant added 25 questions.');
  });

  it('writes nothing, and says why, when the set cannot be emptied', async () => {
    const { fake } = await open(ready(4));
    fake.functions.evalSaveQuestions.invoke.mockRejectedValueOnce(new Error('UserThrown: The question set is locked.'));
    press('Write a new set of questions');
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Replace and write new questions' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The question set is locked.');
    expect(fake.functions.evalGenerate.invoke).not.toHaveBeenCalled();
    expect(rows()).toHaveLength(4);
    expect(screen.getByRole('button', { name: 'Write a new set of questions' })).toBeEnabled();
  });

  it('writes a whole set without asking when the server says every batch is written but holds no question', async () => {
    const { fake } = await open(evalState({ set: { approved: false, source: 'none', context: '', targetCount: 25, batchesDone: ALL_BATCHES } }));
    press('Generate 25 questions');
    expect(await screen.findByText('Done: the assistant added 25 questions.')).toBeVisible();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(batchesAsked(fake)).toEqual(ALL_BATCHES);
  });

  it('does not offer to write questions the set has no room for, but still offers a new set', async () => {
    const full = { maxQuestions: 4, concurrency: 2, batches: 5 };
    const partly = await open(ready(4, { limits: full, set: { approved: true, source: 'generated', context: '', targetCount: 25, batchesDone: [0] } }));
    expect(screen.getByRole('button', { name: 'Generate the remaining questions' })).toBeDisabled();
    expect(screen.getByText('The set already holds the most questions it can (4). Delete some to add more.')).toBeVisible();
    partly.unmount();
    await open(ready(4, { limits: full }));
    expect(screen.getByRole('button', { name: 'Write a new set of questions' })).toBeEnabled();
  });

  it('offers the batches that are left, and only those, after some were written', async () => {
    const { fake } = await open(ready(10, { set: { approved: true, source: 'generated', context: '', targetCount: 25, batchesDone: [0, 1] } }));
    press('Generate the remaining questions');
    await screen.findByText('Done: the assistant added 15 questions.');
    expect(batchesAsked(fake)).toEqual([2, 3, 4]);
    expect(fake.functions.evalSaveQuestions.invoke).not.toHaveBeenCalled();
  });
});

describe('reviewing the questions', () => {
  const mixed = () => ready(0, {
    questions: [
      question(1, { difficulty: 'simple', category: 'total' }),
      question(2, { difficulty: 'medium', category: 'ranking', ordered: true, ground: undefined, text: 'Which three regions sold the most?' }),
      question(3, { difficulty: 'complex', category: 'ratio', text: 'What share of sales came from online orders?' }),
      question(4, { kind: 'unanswerable', category: 'unanswerable', referenceDax: '', ground: undefined, text: 'What will sales be next year?' }),
      question(5, { status: 'invalid', invalidReason: 'The reference query returned no rows.', ground: undefined, text: 'How many returns were there?' }),
    ],
    set: { approved: true, source: 'edited', context: '', targetCount: 25, batchesDone: ALL_BATCHES },
  });

  it('lists every question with what it is for, whether it can run, and what its expected result is', async () => {
    await open(mixed());
    const table = screen.getByRole('table', { name: 'Test questions' });
    expect(within(table).getAllByRole('columnheader').map((header) => header.textContent)).toEqual(['ID', 'Question', 'Difficulty', 'Category', 'Type', 'Status', 'Expected result', 'Actions']);
    const [first, second, third, fourth, fifth] = rows();
    expect(first).toHaveTextContent('q01');
    expect(first).toHaveTextContent('Simple');
    expect(first).toHaveTextContent('Total');
    expect(first).toHaveTextContent('Answerable');
    expect(first).toHaveTextContent('Ready');
    expect(first).toHaveTextContent('12 rows');
    expect(second).toHaveTextContent('Medium');
    expect(third).toHaveTextContent('Complex');
    expect(fourth).toHaveTextContent('Unanswerable by design');
    expect(fourth).toHaveTextContent('No answer expected');
    expect(fifth).toHaveTextContent('Invalid');
    expect(fifth).toHaveTextContent('The reference query returned no rows.');
    expect(fifth).toHaveTextContent('Not available');
    expect(screen.getByText(/5 ready to run|4 ready to run/)).toBeVisible();
  });

  it('counts the questions that cannot run and explains that they are kept but not run', async () => {
    await open(mixed());
    const review = step('Step 2: Review the questions');
    expect(within(review).getByText(/4 ready to run · 1 needs attention · Written by the assistant and edited by you/)).toBeVisible();
    expect(within(review).getByText(/1 question needs a fix before it can run/)).toBeVisible();
    expect(within(review).getByText(/Questions marked "Unanswerable by design" check that the assistant says so instead of guessing\./)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Run evaluation' })).toBeEnabled();
    expect(screen.getByText(/It takes about 1 minute per question, two at a time: about 2 minutes for 4 questions\./)).toBeVisible();
  });

  it('adds a column for the subject area when the model has areas, and says so for a question that names none', async () => {
    await open(ready(0, { questions: [question(1, { area: 'Sales' }), question(2, { area: 'Production' }), question(3)] }));
    const table = screen.getByRole('table', { name: 'Test questions' });
    expect(within(table).getAllByRole('columnheader').map((header) => header.textContent)).toEqual(['ID', 'Question', 'Area', 'Difficulty', 'Category', 'Type', 'Status', 'Expected result', 'Actions']);
    const [first, second, third] = rows().map((row) => within(row).getAllByRole('cell'));
    expect(first[2]).toHaveTextContent(/^Sales$/);
    expect(second[2]).toHaveTextContent(/^Production$/);
    expect(third[2]).toHaveTextContent(/^None$/);
    fireEvent.click(screen.getByRole('button', { name: '12 rows, show details of q01' }));
    expect(screen.getByRole('region', { name: 'Reference query' }).closest('td')).toHaveAttribute('colspan', '9');
  });

  it('has no column for the subject area when no question has one', async () => {
    await open(ready(2));
    expect(within(screen.getByRole('table', { name: 'Test questions' })).queryByRole('columnheader', { name: 'Area' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '12 rows, show details of q01' }));
    expect(screen.getByRole('region', { name: 'Reference query' }).closest('td')).toHaveAttribute('colspan', '8');
  });

  describe('how the questions spread over the model', () => {
    const lopsided = () => coverage({
      areas: [coverageArea('Sales', 12, { mentioned: true }), coverageArea('Production', 8), coverageArea('Procurement', 3), coverageArea('Inventory', 0)],
      gaps: ['Inventory'], overused: [{ measure: 'Total Sales', questions: 7 }], unclassified: 2, concentrated: { area: 'Sales', questions: 12, share: 0.52 },
    });
    const card = () => screen.getByRole('region', { name: 'Coverage of the model' });

    it('shows how many questions each subject area of the model has, and how many of its measures they use', async () => {
      await open(ready(3, { coverage: coverage() }));
      expect(within(card()).getByText('10 questions spread over 3 of 3 subject areas of the model.')).toBeVisible();
      expect(within(card()).getAllByRole('listitem').map((item) => item.textContent)).toEqual([
        'Production4 questions · 4 of 6 measures used', 'Sales3 questions · 3 of 6 measures used', 'Inventory3 questions · 3 of 6 measures used',
      ]);
      expect(within(card()).queryByRole('note')).toBeNull();
      expect(step('Step 2: Review the questions')).toContainElement(card());
    });

    it('warns that most of the questions are about one area and that nothing asks about another, and says how to spread them', async () => {
      await open(ready(3, { coverage: lopsided() }));
      expect(within(card()).getByRole('note')).toHaveTextContent(
        'Most of the questions are about Sales: 12 of 23 (52 %). The score then says little about the rest of the model. Nothing asks about Inventory. Writing a new set of questions in step 1 spreads them over every area; you can also add questions of your own about the others.',
      );
      expect(within(card()).getByText('Named in your context')).toBeVisible();
      expect(within(card()).getByText('No question yet')).toBeVisible();
      expect(within(card()).getByText('Measures that many questions are about: Total Sales (7). A few measures then carry the score.')).toBeVisible();
      expect(within(card()).getByText('2 questions could not be tied to an area: their reference query names no measure or table of one.')).toBeVisible();
    });

    it('names the areas that nothing asks about even when no area has most of the questions', async () => {
      await open(ready(3, { coverage: coverage({ areas: [coverageArea('Production', 5), coverageArea('Sales', 5), coverageArea('Inventory', 0), coverageArea('Procurement', 0)], gaps: ['Inventory', 'Procurement'] }) }));
      expect(within(card()).getByRole('note')).toHaveTextContent('No question asks about Inventory and Procurement yet, so the evaluation says nothing about those areas. Add questions of your own, or write a new set in step 1.');
      expect(within(card()).getAllByText('No question yet')).toHaveLength(2);
    });

    it('says which areas the AI assistant cannot see, and does not call them empty', async () => {
      const areas = [coverageArea('Production', 5), coverageArea('Sales', 1, { exposed: 0 }), coverageArea('Reliability', 0, { exposed: 0 })];
      await open(ready(3, { coverage: coverage({ areas, blind: ['Sales', 'Reliability'] }) }));
      expect(within(card()).getAllByText('Hidden from the AI')).toHaveLength(2);
      expect(within(card()).queryByText('No question yet')).toBeNull();
      expect(within(card()).getByText('The AI assistant cannot see the measures of Sales and Reliability: they are left out of the AI data schema. A question about those areas can only show that.')).toBeVisible();
    });

    it('lists the tables that no reference query uses, and is honest that a relationship can still reach them', async () => {
      await open(ready(3, { coverage: coverage() }));
      expect(within(card()).getByText('Tables the reference queries use: 3 of 4')).toBeInTheDocument();
      expect(within(card()).getByText('No reference query uses Assets. A table can still reach a question through a relationship.')).toBeInTheDocument();
    });

    it('has no card for a model with one subject area, or one whose areas the server could not tell', async () => {
      const { unmount } = await open(ready(3, { coverage: coverage({ areas: [coverageArea('Sales', 3)] }) }));
      expect(screen.queryByRole('region', { name: 'Coverage of the model' })).toBeNull();
      unmount();
      await open(ready(3));
      expect(screen.queryByRole('region', { name: 'Coverage of the model' })).toBeNull();
    });

    it('has no card while there are no questions to spread', async () => {
      await open(evalState({ coverage: coverage() }));
      expect(screen.queryByRole('region', { name: 'Coverage of the model' })).toBeNull();
    });
  });

  it('checks the questions it could not use again, with the list as it is, because the model may have changed since', async () => {
    const { fake } = await open(mixed());
    const review = step('Step 2: Review the questions');
    fireEvent.click(within(review).getByRole('button', { name: 'Check again' }));
    expect(await within(review).findByText('5 questions saved.')).toBeVisible();
    expect(savedList(fake).map((item) => item.id)).toEqual(['q01', 'q02', 'q03', 'q04', 'q05']);
    expect(rows()[4]).toHaveTextContent('Ready');
    expect(within(review).queryByRole('button', { name: 'Check again' })).toBeNull();
    expect(within(review).queryByText(/needs a fix before it can run/)).toBeNull();
  });

  it('shows what the server found when checking again does not help', async () => {
    const stuck = question(2, { status: 'invalid', invalidReason: 'Not checked yet: the time for this step ran out.', referenceDax: 'EVALUATE FAIL', ground: undefined });
    await open(ready(0, { questions: [question(1), stuck] }));
    const review = step('Step 2: Review the questions');
    expect(rows()[1]).toHaveTextContent('Not checked yet: the time for this step ran out.');
    fireEvent.click(within(review).getByRole('button', { name: 'Check again' }));
    await waitFor(() => expect(rows()[1]).toHaveTextContent('The reference query returned no rows.'));
    expect(within(review).getByRole('button', { name: 'Check again' })).toBeEnabled();
  });

  it('does not check again while something else is running, or when nobody is signed in', async () => {
    const { rerender, props } = await open(mixed());
    rerender(<EvaluatePage {...props} shellBusy />);
    expect(screen.getByRole('button', { name: 'Check again' })).toBeDisabled();
    rerender(<EvaluatePage {...props} signedIn={false} />);
    expect(screen.getByRole('button', { name: 'Check again' })).toBeDisabled();
  });

  it('opens a question to show its reference query and the expected result that was worked out for it', async () => {
    await open(mixed());
    const toggle = screen.getByRole('button', { name: '12 rows, show details of q01' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(toggle).toHaveTextContent('12 rows');
    fireEvent.click(toggle);
    expect(screen.getByRole('button', { name: '12 rows, hide details of q01' })).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('EVALUATE ROW("Total", [Total Sales 1])')).toBeVisible();
    expect(screen.getByRole('region', { name: 'Reference query' })).toHaveAttribute('tabindex', '0');
    const sample = screen.getByRole('region', { name: 'Expected result of q01' });
    expect(within(sample).getAllByRole('columnheader').map((header) => header.textContent)).toEqual(['Region', 'Total Sales']);
    expect(within(sample).getByText('1,200.5')).toBeVisible();
    expect(within(sample).getByText('(blank)')).toBeVisible();
    expect(screen.getByText('Showing the first 3 of 12 rows.')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '12 rows, hide details of q01' }));
    expect(screen.queryByRole('region', { name: 'Expected result of q01' })).toBeNull();
  });

  it('names the button that opens a question with the words it shows, so that a voice command and a screen reader agree', async () => {
    await open(mixed());
    for (const [id, shown] of [['q01', '12 rows'], ['q04', 'No answer expected'], ['q05', 'Not available']]) {
      const toggle = screen.getByRole('button', { name: `${shown}, show details of ${id}` });
      expect(toggle.getAttribute('aria-label')).toContain(toggle.textContent ?? '');
    }
  });

  it('explains an unanswerable question, and why an invalid one is not run', async () => {
    await open(mixed());
    fireEvent.click(screen.getByRole('button', { name: 'No answer expected, show details of q04' }));
    expect(screen.getByText(/The model has no data for this question\. The assistant passes only by saying that it cannot answer/)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Not available, show details of q05' }));
    expect(screen.getByText(/The reference query returned no rows\. Edit it to fix this, or delete it\. It is not run until it is valid\./)).toBeVisible();
  });

  it('offers to carry on to the step that runs the questions', async () => {
    await open(ready(3));
    press('Continue to step 3');
    expect(screen.getByRole('heading', { name: 'Step 3: Run the evaluation' })).toHaveFocus();
  });

  it('offers no way on when no question can run', async () => {
    await open(ready(0, { questions: [question(1, { status: 'invalid', invalidReason: 'Broken.', ground: undefined })] }));
    expect(screen.queryByRole('button', { name: 'Continue to step 3' })).toBeNull();
  });

  it('shows the empty state of the question table before there are questions', async () => {
    await open();
    const review = step('Step 2: Review the questions');
    expect(within(review).getByText('No questions yet')).toBeVisible();
    expect(within(review).queryByRole('table')).toBeNull();
    expect(within(review).queryByRole('button', { name: 'Export questions' })).toBeNull();
  });
});

describe('adding and changing a question', () => {
  const fill = (dialog: HTMLElement, text: string, dax = 'EVALUATE ROW("Orders", [Order Count])') => {
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Question' }), { target: { value: text } });
    if (dax) fireEvent.change(within(dialog).getByRole('textbox', { name: 'Reference query (DAX)' }), { target: { value: dax } });
  };

  it('adds a question through a dialog that checks it first, and sends the whole list for the server to check', async () => {
    const { fake } = await open(ready(2));
    press('Add my own question');
    const dialog = screen.getByRole('dialog', { name: 'Add your own question' });
    expect(within(dialog).getByRole('textbox', { name: 'Question' })).toHaveFocus();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add question' }));
    expect(within(dialog).getByRole('alert')).toHaveTextContent('Check the highlighted fields, then save again.');
    expect(within(dialog).getByRole('textbox', { name: 'Question' })).toHaveAttribute('aria-invalid', 'true');
    expect(within(dialog).getByRole('textbox', { name: 'Question' })).toHaveAccessibleDescription(expect.stringContaining('Write the question.'));
    expect(within(dialog).getByRole('textbox', { name: 'Reference query (DAX)' })).toHaveAccessibleDescription(expect.stringContaining('Add a reference query or a supplied expected answer.'));
    expect(fake.functions.evalSaveQuestions.invoke).not.toHaveBeenCalled();
    fill(dialog, '  How many orders were placed last year?  ');
    expect(within(dialog).queryByRole('alert')).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add question' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(fake.functions.evalSaveQuestions.invoke).toHaveBeenCalledWith({ runId: run.id, questions: expect.any(String), userToken: tokenPattern }, { timeoutMs: 245_000 });
    const list = savedList(fake);
    expect(list).toHaveLength(3);
    expect(list.slice(0, 2).map((item) => item.id)).toEqual(['q01', 'q02']);
    expect(list[2]).toEqual({
      text: 'How many orders were placed last year?', difficulty: 'medium', category: 'other', kind: 'answerable', ordered: false,
      referenceDax: 'EVALUATE ROW("Orders", [Order Count])', variantDax: [], crosscheckDax: '', origin: 'user',
    });
    expect(rows()).toHaveLength(3);
    expect(screen.getByText('3 questions saved.')).toBeVisible();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Add my own question' })).toHaveFocus());
  });

  it('requires explicit approval before a supplied expected answer is ready, and invalidates approval when edited', async () => {
    const { fake } = await open();
    press('Add my own question');
    const dialog = screen.getByRole('dialog');
    fill(dialog, 'What were sales?', '');
    fireEvent.click(within(dialog).getByRole('radio', { name: /My expected answer/ }));
    const expected = within(dialog).getByRole('textbox', { name: 'Expected answer (JSON)' });
    fireEvent.change(expected, { target: { value: '{bad json' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add question' }));
    expect(expected).toHaveAttribute('aria-invalid', 'true');
    expect(fake.functions.evalSaveQuestions.invoke).not.toHaveBeenCalled();
    fireEvent.change(expected, { target: { value: '1500' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add question' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Review and approve this supplied expected answer');
    expect(rows()[0]).toHaveTextContent('Invalid');
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /I reviewed this question and expected answer/ }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add question' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(savedList(fake)[0]).toMatchObject({ id: 'q01', expectedAnswer: '1500', approveExpected: true, referenceDax: '' });
    expect(rows()[0]).toHaveTextContent('Ready');
    press('Edit q01');
    const edit = screen.getByRole('dialog', { name: 'Edit question q01' });
    expect(within(edit).getByText(/This saved answer was approved/)).toBeVisible();
    fireEvent.change(within(edit).getByRole('textbox', { name: 'Expected answer (JSON)' }), { target: { value: '1600' } });
    expect(within(edit).queryByText(/This saved answer was approved/)).toBeNull();
    fireEvent.click(within(edit).getByRole('button', { name: 'Save changes' }));
    expect(await within(edit).findByRole('alert')).toHaveTextContent('Review and approve this supplied expected answer');
    expect(savedList(fake)[0]).not.toHaveProperty('approveExpected');
  });

  it('marks a saved DAX reference reviewed only when the user explicitly attests to its query and result', async () => {
    const { fake } = await open(ready(1));
    expect(screen.getByText(/AI-generated DAX is not independent validation/)).toBeVisible();
    press('Edit q01');
    const dialog = screen.getByRole('dialog', { name: 'Edit question q01' });
    expect(within(dialog).getByText(/Saved expected-result sample/)).toBeVisible();
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /I reviewed this reference query/ }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(savedList(fake)[0]).toMatchObject({ id: 'q01', approveReference: true });
    expect(screen.queryByText(/AI-generated DAX is not independent validation/)).toBeNull();
  });

  it('refreshes a reference result separately and clears its previous review', async () => {
    const { fake } = await open(ready(1, { questions: [question(1, { referenceReviewed: true })] }));
    press('Edit q01');
    const dialog = screen.getByRole('dialog', { name: 'Edit question q01' });
    expect(within(dialog).getByText(/marked this reference as reviewed/)).toBeVisible();
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /I reviewed this reference query/ }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Refresh expected result' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(savedList(fake)[0]).toMatchObject({ id: 'q01', refreshReference: true, approveReference: false });
    expect(screen.getByText(/was refreshed.*Review it again/)).toBeVisible();
    press('Edit q01');
    expect(within(screen.getByRole('dialog')).queryByText(/marked this reference as reviewed/)).toBeNull();
  });

  it('asks for the user\'s own token for every call that needs one, with the sign-in scopes only, and never keeps it', async () => {
    const { fake, props } = await open(ready(2));
    press('Add my own question');
    fill(screen.getByRole('dialog'), 'How many orders?');
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Add question' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    press('Run evaluation');
    await screen.findByRole('button', { name: 'Run the evaluation again' });
    // One token each for the save, the start of the run, and the answer of every question; the calls that read or finish a run need none.
    expect(props.withToken).toHaveBeenCalledTimes(1 + 1 + 3);
    for (const call of vi.mocked(props.withToken).mock.calls) expect(call).toEqual([{}, expect.any(Function)]);
    for (const name of ['evalState', 'evalFinishRun', 'evalExport', 'evalDelete'] as const) {
      for (const [input] of fake.functions[name].invoke.mock.calls as unknown[][]) expect(input).not.toHaveProperty('userToken');
    }
    expect(document.body.textContent).not.toMatch(/test-token-\d+/);
  });

  it('refuses a reference query that is not read-only before anything is sent', async () => {
    const { fake } = await open(ready(1));
    press('Add my own question');
    const dialog = screen.getByRole('dialog');
    fill(dialog, 'Delete everything?', 'DELETE FROM Sales');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add question' }));
    expect(within(dialog).getByRole('textbox', { name: 'Reference query (DAX)' })).toHaveAccessibleDescription(expect.stringMatching(/not allowed.*read-only query that starts with EVALUATE/));
    expect(fake.functions.evalSaveQuestions.invoke).not.toHaveBeenCalled();
    fill(dialog, 'Delete everything?', '// totals\nEVALUATE ROW("x", 1)');
    expect(within(dialog).queryByRole('alert')).toBeNull();
  });

  it('refuses a query that is longer than the server keeps, before anything is sent', async () => {
    const { fake } = await open(ready(1));
    press('Add my own question');
    const dialog = screen.getByRole('dialog');
    fill(dialog, 'A very long query?', `EVALUATE ROW("x", ${'1+'.repeat(3000)}1)`);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add question' }));
    expect(within(dialog).getByRole('textbox', { name: 'Reference query (DAX)' })).toHaveAccessibleDescription(expect.stringContaining('Keep the query to 6,000 characters or fewer.'));
    expect(fake.functions.evalSaveQuestions.invoke).not.toHaveBeenCalled();
    fill(dialog, 'A very long query?', `EVALUATE ROW("x", ${'1+'.repeat(2900)}1)`);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add question' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(fake.functions.evalSaveQuestions.invoke).toHaveBeenCalledTimes(1);
  });

  it('counts the characters of the question and refuses one that is too long', async () => {
    await open(ready(1));
    press('Add my own question');
    const dialog = screen.getByRole('dialog');
    fill(dialog, 'x'.repeat(301));
    expect(within(dialog).getByText(/301 \/ 300/)).toBeVisible();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add question' }));
    expect(within(dialog).getByRole('textbox', { name: 'Question' })).toHaveAccessibleDescription(expect.stringContaining('Keep the question to 300 characters or fewer.'));
  });

  it('keeps the dialog open when the server cannot use the reference query, and then saves the same question rather than adding it again', async () => {
    const { fake } = await open(ready(2));
    press('Add my own question');
    const dialog = screen.getByRole('dialog');
    fill(dialog, 'How many returns were there?', 'EVALUATE ROW("FAIL", 1)');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add question' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('The question was saved, but it is not ready to run: The reference query returned no rows.');
    expect(screen.getByRole('dialog')).toBeVisible();
    expect(rows()).toHaveLength(3);
    expect(rows()[2]).toHaveTextContent('Invalid');
    fill(dialog, 'How many returns were there?', 'EVALUATE ROW("Returns", [Return Count])');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add question' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const list = savedList(fake);
    expect(list).toHaveLength(3);
    expect(list[2]).toMatchObject({ id: 'q03', referenceDax: 'EVALUATE ROW("Returns", [Return Count])' });
    expect(rows()[2]).toHaveTextContent('Ready');
  });

  it('shows a failure inside the dialog, keeps what was typed, and leaves the page as it was', async () => {
    const { fake } = await open(ready(2));
    fake.functions.evalSaveQuestions.invoke.mockRejectedValueOnce(new Error('UserThrown: The model is not available.'));
    press('Add my own question');
    const dialog = screen.getByRole('dialog');
    fill(dialog, 'Will this work?');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add question' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('The model is not available.');
    expect(within(dialog).getByRole('textbox', { name: 'Question' })).toHaveValue('Will this work?');
    expect(within(dialog).getByRole('button', { name: 'Add question' })).toBeEnabled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(rows()).toHaveLength(2);
  });

  it('closes the dialog and shows the way back when the session ended while saving', async () => {
    const { fake } = await open(ready(2));
    fake.functions.evalSaveQuestions.invoke.mockRejectedValueOnce(unauthorized());
    press('Add my own question');
    fill(screen.getByRole('dialog'), 'Anything');
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Add question' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(await screen.findByRole('alert')).toHaveTextContent(SESSION_ENDED);
    expect(within(step('Step 2: Review the questions')).getByRole('button', { name: 'Reconnect' })).toBeVisible();
    expect(peekInterruptedReview()).toBe(run.id);
  });

  it('adds a question the model should refuse to answer, which needs no reference query', async () => {
    const { fake } = await open(ready(1));
    press('Add my own question');
    const dialog = screen.getByRole('dialog');
    fill(dialog, 'What will sales be next year?', '');
    fireEvent.click(within(dialog).getByRole('radio', { name: /Unanswerable by design/ }));
    expect(within(dialog).queryByRole('textbox', { name: 'Reference query (DAX)' })).toBeNull();
    expect(within(dialog).getByText(/No reference query is needed/)).toBeVisible();
    expect(within(dialog).getByRole('combobox', { name: 'Category' })).toHaveValue('unanswerable');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add question' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(savedList(fake).at(-1)).toMatchObject({ text: 'What will sales be next year?', kind: 'unanswerable', category: 'unanswerable', referenceDax: '', variantDax: [], crosscheckDax: '' });
    expect(rows().at(-1)).toHaveTextContent('Unanswerable by design');
  });

  it('opens a question with every field it has, and saves the change next to the questions that did not change', async () => {
    const rich = question(2, {
      text: 'Top 3 regions by sales?', difficulty: 'complex', category: 'ranking', ordered: true, referenceDax: 'EVALUATE TOPN(3, Region)',
      variantDax: ['EVALUATE TOPN(3, Region2)'], crosscheckDax: 'EVALUATE TOPN(3, Region3)', origin: 'imported',
    });
    const { fake } = await open(ready(0, { questions: [question(1), rich, question(3)] }));
    press('Edit q02');
    const dialog = screen.getByRole('dialog', { name: 'Edit question q02' });
    expect(within(dialog).getByRole('textbox', { name: 'Question' })).toHaveValue('Top 3 regions by sales?');
    expect(within(dialog).getByRole('combobox', { name: 'Difficulty' })).toHaveValue('complex');
    expect(within(dialog).getByRole('combobox', { name: 'Category' })).toHaveValue('ranking');
    expect(within(dialog).getByRole('radio', { name: /^Answerable/ })).toBeChecked();
    expect(within(dialog).getByRole('textbox', { name: 'Reference query (DAX)' })).toHaveValue('EVALUATE TOPN(3, Region)');
    expect(within(dialog).getByRole('checkbox', { name: /The order of the rows matters/ })).toBeChecked();
    expect(within(dialog).getByRole('textbox', { name: 'Accepted alternative query 1 (optional)' })).toHaveValue('EVALUATE TOPN(3, Region2)');
    expect(within(dialog).getByRole('textbox', { name: 'Accepted alternative query 2 (optional)' })).toHaveValue('');
    expect(within(dialog).getByRole('textbox', { name: 'Cross-check query (optional)' })).toHaveValue('EVALUATE TOPN(3, Region3)');
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Question' }), { target: { value: 'Top 5 regions by sales?' } });
    fireEvent.change(within(dialog).getByRole('combobox', { name: 'Difficulty' }), { target: { value: 'medium' } });
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Accepted alternative query 2 (optional)' }), { target: { value: 'EVALUATE TOPN(5, Region)' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const list = savedList(fake);
    expect(list.map((item) => item.id)).toEqual(['q01', 'q02', 'q03']);
    expect(list[1]).toEqual({
      id: 'q02', text: 'Top 5 regions by sales?', difficulty: 'medium', category: 'ranking', kind: 'answerable', ordered: true, referenceDax: 'EVALUATE TOPN(3, Region)',
      variantDax: ['EVALUATE TOPN(3, Region2)', 'EVALUATE TOPN(5, Region)'], crosscheckDax: 'EVALUATE TOPN(3, Region3)', origin: 'imported',
    });
    expect(list[0]).toMatchObject({ id: 'q01', text: question(1).text });
    expect(rows()[1]).toHaveTextContent('Top 5 regions by sales?');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Edit q02' })).toHaveFocus());
  });

  it('shows a problem in a field of the extra options by opening them', async () => {
    await open(ready(1));
    press('Edit q01');
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).queryByRole('textbox', { name: 'Cross-check query (optional)' })).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'More options' }));
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Cross-check query (optional)' }), { target: { value: 'not a query' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Fewer options' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save changes' }));
    expect(within(dialog).getByRole('textbox', { name: 'Cross-check query (optional)' })).toHaveAccessibleDescription(expect.stringContaining('The cross-check query is not allowed.'));
  });

  it('asks before it deletes a question, and leaves it alone when told to cancel', async () => {
    const { fake } = await open(ready(3));
    const opener = screen.getByRole('button', { name: 'Delete q02' });
    opener.focus();
    fireEvent.click(opener);
    const dialog = screen.getByRole('dialog', { name: 'Delete question q02?' });
    expect(within(dialog).getByText(question(2).text)).toBeVisible();
    expect(within(dialog).getByText(/The results of earlier runs are not changed\./)).toBeVisible();
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(opener).toHaveFocus();
    expect(fake.functions.evalSaveQuestions.invoke).not.toHaveBeenCalled();
    expect(rows()).toHaveLength(3);
  });

  it('deletes the question when confirmed, and puts the focus on the step because its row is gone', async () => {
    const { fake } = await open(ready(3));
    press('Delete q02');
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete question' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(savedList(fake).map((item) => item.id)).toEqual(['q01', 'q03']);
    expect(rows()).toHaveLength(2);
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Step 2: Review the questions' })).toHaveFocus());
  });

  it('shows why a question could not be deleted, inside the dialog', async () => {
    const { fake } = await open(ready(2));
    fake.functions.evalSaveQuestions.invoke.mockRejectedValueOnce(new Error('The set must keep at least one question.'));
    press('Delete q01');
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete question' }));
    expect(await within(screen.getByRole('dialog')).findByRole('alert')).toHaveTextContent('The set must keep at least one question.');
    expect(rows()).toHaveLength(2);
  });

  it('keeps the keyboard inside a dialog, closes it with Escape, and gives the focus back', async () => {
    await open(ready(2));
    const opener = screen.getByRole('button', { name: 'Edit q01' });
    opener.focus();
    fireEvent.click(opener);
    const dialog = screen.getByRole('dialog', { name: 'Edit question q01' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    const close = within(dialog).getByRole('button', { name: 'Close' });
    const save = within(dialog).getByRole('button', { name: 'Save changes' });
    save.focus();
    fireEvent.keyDown(save, { key: 'Tab' });
    expect(close).toHaveFocus();
    fireEvent.keyDown(close, { key: 'Tab', shiftKey: true });
    expect(save).toHaveFocus();
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(opener).toHaveFocus();
  });

  it('does not let the questions be changed while something else is running, or when nobody is signed in', async () => {
    const { rerender, props } = await open(ready(2));
    rerender(<EvaluatePage {...props} shellBusy />);
    for (const name of ['Edit q01', 'Delete q02', 'Add my own question', 'Import CSV']) expect(screen.getByRole('button', { name })).toBeDisabled();
    expect(screen.getByText(/The app is busy with another operation/)).toBeVisible();
    rerender(<EvaluatePage {...props} signedIn={false} />);
    for (const name of ['Edit q01', 'Add my own question', 'Write a new set of questions']) expect(screen.getByRole('button', { name })).toBeDisabled();
    expect(screen.getByText(/Sign in with Microsoft on the Review page to write, change or run questions/)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Open the Review page' }));
    expect(props.goTo).toHaveBeenCalledWith('review');
  });
});

describe('importing and exporting questions', () => {
  const upload = (csv: string, name = 'golden.csv') => fireEvent.change(screen.getByLabelText('CSV file with questions'), { target: { files: [new File([csv], name, { type: 'text/csv' })] } });

  it('imports a golden set from a CSV file, and says which rows it could not use', async () => {
    const { fake } = await open(ready(2));
    upload([
      'question,difficulty,category,reference_dax,expected_answer',
      'How many customers?,simple,count,"EVALUATE ROW(""n"", [Customers])",1200',
      ',medium,total,"EVALUATE ROW(""x"", 1)",',
      'Which month is best?,hard,ranking,DROP TABLE x,',
    ].join('\n'));
    expect(await screen.findByText(/Added 1 question from golden\.csv\./)).toBeVisible();
    const list = savedList(fake);
    expect(list).toHaveLength(3);
    expect(list[2]).toEqual({
      text: 'How many customers?', difficulty: 'simple', category: 'count', kind: 'answerable', ordered: false, referenceDax: 'EVALUATE ROW("n", [Customers])',
      variantDax: [], crosscheckDax: '', origin: 'imported',
    });
    expect(screen.getByText('Some rows were skipped:')).toBeVisible();
    expect(screen.getByText('Row 3: The question is empty.')).toBeVisible();
    expect(screen.getByText('Row 4: The reference query must start with EVALUATE (or DEFINE).')).toBeVisible();
    expect(rows()).toHaveLength(3);
    expect(within(step('Step 2: Review the questions')).getByText(/From several sources/)).toBeVisible();
  });

  it('can import the same file twice in a row', async () => {
    const { fake } = await open(ready(1));
    const input = screen.getByLabelText('CSV file with questions') as HTMLInputElement;
    upload('question\nHow many customers?');
    await screen.findByText(/Added 1 question from golden\.csv\./);
    expect(input.value).toBe('');
    upload('question\nHow many suppliers?');
    await waitFor(() => expect(fake.functions.evalSaveQuestions.invoke).toHaveBeenCalledTimes(2));
  });

  it('does not send a file that has nothing usable, and says what is wrong with it', async () => {
    const { fake } = await open(ready(2));
    upload('difficulty,category\nsimple,total', 'notes.csv');
    expect(await screen.findByText('No questions were added from notes.csv.')).toBeVisible();
    expect(screen.getByText('What was wrong with the file:')).toBeVisible();
    expect(screen.getByText('Row 1: The first row must name the columns, and one of them must be "question".')).toBeVisible();
    expect(fake.functions.evalSaveQuestions.invoke).not.toHaveBeenCalled();
    upload('', 'empty.csv');
    expect(await screen.findByText('No questions were added from empty.csv.')).toBeVisible();
    expect(screen.getByText('The file is empty.')).toBeVisible();
  });

  it('says when a file cannot be read, or is far too large, without sending anything', async () => {
    const { fake } = await open(ready(2));
    const unreadable = new File(['x'], 'broken.csv', { type: 'text/csv' });
    Object.defineProperty(unreadable, 'text', { value: () => Promise.reject(new Error('The disk went away.')) });
    fireEvent.change(screen.getByLabelText('CSV file with questions'), { target: { files: [unreadable] } });
    expect(await screen.findByText('No questions were added from broken.csv.')).toBeVisible();
    expect(screen.getByText('The file could not be read.')).toBeVisible();
    const huge = new File(['x'], 'huge.csv', { type: 'text/csv' });
    Object.defineProperty(huge, 'size', { value: 5_000_000 });
    fireEvent.change(screen.getByLabelText('CSV file with questions'), { target: { files: [huge] } });
    expect(await screen.findByText('No questions were added from huge.csv.')).toBeVisible();
    expect(screen.getByText('The file is too large. Use a file under 1 MB.')).toBeVisible();
    expect(fake.functions.evalSaveQuestions.invoke).not.toHaveBeenCalled();
  });

  it('offers the way on after an import, and not after one that added nothing', async () => {
    await open(ready(2));
    upload('question\nHow many customers?');
    await screen.findByText(/Added 1 question from golden\.csv\./);
    press('Review the questions');
    expect(screen.getByRole('heading', { name: 'Step 2: Review the questions' })).toHaveFocus();
    upload('nothing\nuseful', 'bad.csv');
    await screen.findByText('No questions were added from bad.csv.');
    expect(screen.queryByRole('button', { name: 'Review the questions' })).toBeNull();
  });

  it('adds only as many questions as the set has room for', async () => {
    const { fake } = await open(ready(3, { limits: { maxQuestions: 4, concurrency: 2, batches: 5 } }));
    upload('question\nOne?\nTwo?\nThree?');
    expect(await screen.findByText(/Added 1 question from golden\.csv\./)).toBeVisible();
    expect(savedList(fake)).toHaveLength(4);
    expect(screen.getByText('Row 3: Not added: there is room for only 1 more question.')).toBeVisible();
    expect(screen.getByText('Row 4: Not added: there is room for only 1 more question.')).toBeVisible();
    expect(screen.getByText('The set already holds the most questions it can (4). Delete some to add more.')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Add my own question' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Import CSV' })).toBeDisabled();
  });

  it('shows why an import failed, on the step where it was started', async () => {
    const { fake } = await open(ready(1));
    fake.functions.evalSaveQuestions.invoke.mockRejectedValueOnce(new Error('The questions could not be checked.'));
    upload('question\nHow many customers?');
    expect(await within(step('Step 1: Write the test questions')).findByRole('alert')).toHaveTextContent('The questions could not be checked.');
    expect(rows()).toHaveLength(1);
  });

  it('exports the questions as CSV or in the Data Agent evaluation format, with an empty run id', async () => {
    const downloads = spyOnDownloads();
    const { fake } = await open(ready(3));
    press('Export questions');
    const menu = screen.getByRole('menu', { name: 'Export questions' });
    fireEvent.click(within(menu).getByRole('menuitem', { name: /Questions as CSV/ }));
    await waitFor(() => expect(downloads.names).toEqual(['questions-csv.csv']));
    expect(fake.functions.evalExport.invoke).toHaveBeenCalledWith({ runId: run.id, evalRunId: '', format: 'csv' }, expect.anything());
    expect(downloads.blobs[0].type).toBe('text/csv');
    expect(await downloads.blobs[0].text()).toBe('exported csv');
    expect(screen.queryByRole('menu')).toBeNull();
    press('Export questions');
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: /Data Agent evaluation format/ }));
    await waitFor(() => expect(downloads.names).toEqual(['questions-csv.csv', 'questions-dataagent-csv.csv']));
    expect(fake.functions.evalExport.invoke).toHaveBeenLastCalledWith({ runId: run.id, evalRunId: '', format: 'dataagent-csv' }, expect.anything());
  });

  it('reports a failed export where the person asked for it', async () => {
    spyOnDownloads();
    const { fake } = await open(ready(1));
    fake.functions.evalExport.invoke.mockRejectedValueOnce(new Error('The export is not available.'));
    press('Export questions');
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: /Questions as CSV/ }));
    expect(await within(step('Step 2: Review the questions')).findByRole('alert')).toHaveTextContent('The export is not available.');
  });

  it('works as a menu from the keyboard: arrows move, Escape closes and gives the focus back', async () => {
    await open(ready(1));
    const trigger = screen.getByRole('button', { name: 'Export questions' });
    expect(trigger).toHaveAttribute('aria-haspopup', 'menu');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    trigger.focus();
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    const items = screen.getAllByRole('menuitem');
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(items[0]).toHaveFocus();
    fireEvent.keyDown(items[0], { key: 'ArrowDown' });
    expect(items[1]).toHaveFocus();
    fireEvent.keyDown(items[1], { key: 'ArrowDown' });
    expect(items[0]).toHaveFocus();
    fireEvent.keyDown(items[0], { key: 'ArrowUp' });
    expect(items[1]).toHaveFocus();
    fireEvent.keyDown(items[1], { key: 'Home' });
    expect(items[0]).toHaveFocus();
    fireEvent.keyDown(items[0], { key: 'End' });
    expect(items[1]).toHaveFocus();
    fireEvent.keyDown(items[1], { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(trigger).toHaveFocus();
    fireEvent.keyDown(trigger, { key: 'ArrowUp' });
    expect(screen.getAllByRole('menuitem')[1]).toHaveFocus();
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole('menu')).toBeNull();
  });
});

describe('running the evaluation', () => {
  const ids = (count: number) => questions(count).map((item) => item.id);
  const unfinished = (over: Partial<EvalState['runs'][number]> = {}, count = 5) => ready(count, {
    runs: [runSummary('ev-1', { status: 'running', finishedAt: undefined, questionCount: count, answered: 2, ...over })], latestRunId: 'ev-1',
    results: [result('q01', 'ev-1', 'pass'), result('q02', 'ev-1', 'fail')],
  });
  const finished = () => screen.findByRole('button', { name: 'Run the evaluation again' });

  it('does not start a run of questions that the model cannot answer: declining would score 100 % for nothing', async () => {
    const declining = (n: number) => question(n, { kind: 'unanswerable', category: 'unanswerable', referenceDax: '', ground: undefined, text: `Nobody knows ${n}?` });
    const { fake } = await open(ready(0, { questions: [declining(1), declining(2)] }));
    const run = screen.getByRole('button', { name: 'Run evaluation' });
    expect(run).toBeDisabled();
    expect(screen.getByText(/Every ready question is one that the model cannot answer, so a run would only show that the assistant declines/)).toBeVisible();
    fireEvent.click(run);
    expect(fake.functions.evalStartRun.invoke).not.toHaveBeenCalled();
  });

  it('answers every ready question, never more than two at a time, and then finishes the run', async () => {
    const { fake } = await open(ready(0, { questions: [...questions(6), question(7, { status: 'invalid', invalidReason: 'Broken.', ground: undefined })] }));
    const held = holdAnswers(fake);
    press('Run evaluation');
    await waitFor(() => expect(fake.inFlight).toBe(2));
    expect(fake.asked()).toEqual(['q01', 'q02']);
    expect(fake.functions.evalStartRun.invoke).toHaveBeenCalledWith({ runId: run.id, userToken: tokenPattern }, expect.anything());
    expect(fake.functions.evalRunQuestion.invoke).toHaveBeenCalledWith({ runId: run.id, evalRunId: 'ev-1', questionId: 'q01', userToken: tokenPattern }, { timeoutMs: 245_000 });
    for (const [index, id] of ids(6).entries()) {
      await held.release(id);
      if (index < 4) await waitFor(() => expect(fake.asked()).toContain(ids(6)[index + 2]));
    }
    await finished();
    expect(fake.asked()).toEqual(ids(6));
    expect(fake.maxInFlight).toBe(2);
    expect(fake.functions.evalFinishRun.invoke).toHaveBeenCalledTimes(1);
    expect(fake.functions.evalFinishRun.invoke).toHaveBeenCalledWith({ runId: run.id, evalRunId: 'ev-1' }, expect.anything());
    expect(fake.functions.evalStartRun.invoke).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('progressbar', { name: 'Evaluation progress' })).toBeNull();
    expect(screen.getByText('100 %')).toBeVisible();
  });

  it.each([[1, 1], [3, 3], [9, 4]])('with %i at a time allowed by the server it answers %i at a time', async (limit, expected) => {
    const { fake } = await open(ready(8, { limits: { maxQuestions: 60, concurrency: limit, batches: 5 } }));
    const held = holdAnswers(fake);
    press('Run evaluation');
    await waitFor(() => expect(fake.inFlight).toBe(expected));
    await held.release(...ids(8));
    await finished();
    expect(fake.maxInFlight).toBe(expected);
    expect(fake.asked()).toHaveLength(8);
  });

  it('shows how far it is, and what became of every question', async () => {
    const { fake } = await open(ready(4));
    const held = holdAnswers(fake);
    fake.verdicts.set('q01', 'fail');
    press('Run evaluation');
    expect(await screen.findByText('0 of 4 questions answered')).toBeVisible();
    const bar = screen.getByRole('progressbar', { name: 'Evaluation progress' });
    expect(bar).toHaveAttribute('value', '0');
    expect(bar).toHaveAttribute('max', '4');
    const list = screen.getByRole('list', { name: 'Progress of each question' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(4);
    await waitFor(() => expect(within(list).getAllByText('Answering')).toHaveLength(2));
    expect(within(within(list).getAllByRole('listitem')[2]).getByText('Waiting')).toBeVisible();
    expect(screen.getByText(/Keep this page open while the questions run/)).toBeVisible();
    await held.release('q01');
    expect(await screen.findByText('1 of 4 questions answered')).toBeVisible();
    expect(screen.getByRole('progressbar', { name: 'Evaluation progress' })).toHaveAttribute('value', '1');
    expect(within(within(list).getAllByRole('listitem')[0]).getByText('Failed')).toBeVisible();
    await held.release('q02', 'q03', 'q04');
    await finished();
  });

  it('stops after the questions being answered, keeps their answers, and offers to continue', async () => {
    const { fake } = await open(ready(6));
    const held = holdAnswers(fake);
    press('Run evaluation');
    await waitFor(() => expect(fake.inFlight).toBe(2));
    press('Stop after the current questions');
    expect(screen.getByRole('button', { name: 'Stopping after the current questions...' })).toBeDisabled();
    await held.release('q01', 'q02');
    await screen.findByRole('button', { name: 'Continue the evaluation' });
    expect(fake.asked()).toEqual(['q01', 'q02']);
    expect(fake.functions.evalFinishRun.invoke).toHaveBeenCalledTimes(1);
    const run3 = step('Step 3: Run the evaluation');
    expect(within(run3).getByText(/did not finish: 2 of 6 questions have an answer\./)).toBeVisible();
    expect(within(run3).getByRole('button', { name: 'Start a new run instead' })).toBeEnabled();
    expect(within(step('Step 4: Results')).getByText(/This run did not finish: 2 of 6 questions have an answer\./)).toBeVisible();
    expect(screen.getByRole('navigation', { name: 'Evaluation steps' })).toHaveTextContent('Stopped');
  });

  it('carries on where a run stopped, after the page was closed, without starting another one', async () => {
    const { fake } = await open(unfinished());
    const run3 = step('Step 3: Run the evaluation');
    expect(within(run3).getByText(/did not finish: 2 of 5 questions have an answer\./)).toBeVisible();
    expect(screen.getByText('You can carry on where it stopped. The answers already saved are kept.')).toBeVisible();
    press('Continue the evaluation');
    await finished();
    expect(fake.asked()).toEqual(['q03', 'q04', 'q05']);
    expect(fake.functions.evalStartRun.invoke).not.toHaveBeenCalled();
    expect(fake.functions.evalFinishRun.invoke).toHaveBeenCalledWith({ runId: run.id, evalRunId: 'ev-1' }, expect.anything());
    expect(screen.queryByRole('button', { name: 'Continue the evaluation' })).toBeNull();
    expect(screen.getAllByRole('button', { name: /Score \d+ %/ })).toHaveLength(5);
  });

  it('shows the answers that already exist while it carries on', async () => {
    const { fake } = await open(unfinished());
    const held = holdAnswers(fake);
    press('Continue the evaluation');
    expect(await screen.findByText('2 of 5 questions answered')).toBeVisible();
    const list = screen.getByRole('list', { name: 'Progress of each question' });
    expect(within(within(list).getAllByRole('listitem')[0]).getByText('Passed')).toBeVisible();
    expect(within(within(list).getAllByRole('listitem')[1]).getByText('Failed')).toBeVisible();
    await held.release('q03', 'q04', 'q05');
    await finished();
  });

  it('does not offer to carry on with a run of a model that has changed since', async () => {
    await open(unfinished({ current: false }));
    expect(screen.getByText(/The model has changed since then, so it cannot be continued\. Start a new run to test the model as it is now\./)).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Continue the evaluation' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Run the evaluation again' })).toBeEnabled();
  });

  it('does not offer to carry on once the questions were saved after the run started, because the server grades a run against the questions it began with', async () => {
    const state = unfinished();
    state.set.updatedAt = '2026-11-10T09:30:00.000Z';
    const { fake } = await open(state);
    expect(screen.getByText('The questions were changed after it started, so it cannot be continued. Start a new run to include the changes.')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Continue the evaluation' })).toBeNull();
    press('Run the evaluation again');
    await finished();
    expect(fake.functions.evalStartRun.invoke).toHaveBeenCalledTimes(1);
  });

  it('keeps offering to carry on when the questions were last saved before the run started', async () => {
    const state = unfinished();
    state.set.updatedAt = '2026-11-10T08:30:00.000Z';
    await open(state);
    expect(screen.getByRole('button', { name: 'Continue the evaluation' })).toBeEnabled();
  });

  it('stops offering to carry on as soon as a question is changed while the run waits', async () => {
    await open(unfinished());
    expect(screen.getByRole('button', { name: 'Continue the evaluation' })).toBeEnabled();
    press('Edit q03');
    const dialog = screen.getByRole('dialog', { name: 'Edit question q03' });
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Question' }), { target: { value: 'What is the total sales for region 3 this year?' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.queryByRole('button', { name: 'Continue the evaluation' })).toBeNull();
    expect(screen.getByText(/The questions were changed after it started/)).toBeVisible();
  });

  it('lets the list of questions that scrolls while a run goes be reached from the keyboard', async () => {
    const { fake } = await open(ready(3));
    const held = holdAnswers(fake);
    press('Run evaluation');
    expect(await screen.findByRole('list', { name: 'Progress of each question' })).toHaveAttribute('tabindex', '0');
    await held.release('q01', 'q02', 'q03');
    await finished();
  });

  it('starts a new run instead of continuing when asked', async () => {
    const { fake } = await open(unfinished());
    press('Start a new run instead');
    await finished();
    expect(fake.functions.evalStartRun.invoke).toHaveBeenCalledTimes(1);
    expect(fake.asked()).toEqual(ids(5));
    expect(fake.functions.evalFinishRun.invoke).toHaveBeenCalledWith({ runId: run.id, evalRunId: 'ev-1' }, expect.anything());
  });

  it('takes the reader to the results when the run has finished', async () => {
    const scrollIntoView = vi.fn();
    Object.assign(Element.prototype, { scrollIntoView });
    await open(ready(2));
    press('Run evaluation');
    await finished();
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Step 4: Results' })).toHaveFocus());
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
  });

  it('does not repeat a question whose answer was lost when the server had saved it', async () => {
    const { fake } = await open(ready(3, { limits: { maxQuestions: 60, concurrency: 1, batches: 5 } }));
    const original = fake.functions.evalRunQuestion.invoke.getMockImplementation()!;
    fake.functions.evalRunQuestion.invoke.mockImplementationOnce(async (input) => {
      await original(input);
      throw timedOut();
    });
    press('Run evaluation');
    await finished();
    expect(fake.asked()).toEqual(['q01', 'q02', 'q03']);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getAllByRole('button', { name: /Score \d+ %/ })).toHaveLength(3);
  });

  it('asks again once for an answer the server neither gave nor saved, and leaves the question for a Continue when it never comes', async () => {
    const { fake } = await open(ready(5, { limits: { maxQuestions: 60, concurrency: 1, batches: 5 } }));
    const original = fake.functions.evalRunQuestion.invoke.getMockImplementation()!;
    fake.functions.evalRunQuestion.invoke.mockImplementation(async (input) => {
      if (input.questionId === 'q02' || input.questionId === 'q03') throw timedOut();
      return original(input);
    });
    press('Run evaluation');
    expect(await screen.findByText('The server did not answer for q02, q03, even when it was asked twice. Choose Continue to try again.')).toBeVisible();
    expect(fake.asked()).toEqual(['q01', 'q02', 'q02', 'q03', 'q03']);
    expect(screen.getByRole('button', { name: 'Continue the evaluation' })).toBeEnabled();
    expect(fake.functions.evalFinishRun.invoke).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(within(step('Step 3: Run the evaluation')).getByText(/did not finish: 1 of 5 questions have an answer\./)).toBeVisible();
  });

  it('stops the run when Fabric refuses the queries of a question, says why, and leaves that question for a Continue', async () => {
    const { fake } = await open(ready(5, { limits: { maxQuestions: 60, concurrency: 1, batches: 5 } }));
    fake.refused.add('q03');
    press('Run evaluation');
    expect(await screen.findByText(`${CAPACITY_LIMIT_TEXT} The run stopped here and what was answered is kept. Choose “Continue the evaluation” when it has recovered.`)).toBeVisible();
    // The refusal is no verdict, and the questions after it are not asked: Fabric would refuse them too.
    expect(fake.asked()).toEqual(['q01', 'q02', 'q03']);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(fake.functions.evalFinishRun.invoke).toHaveBeenCalledTimes(1);
    expect(within(step('Step 3: Run the evaluation')).getByText(/did not finish: 2 of 5 questions have an answer\./)).toBeVisible();
    // Once the capacity has recovered, Continue asks the three questions that have no answer, the refused one included.
    fake.refused.clear();
    press('Continue the evaluation');
    await finished();
    expect(fake.asked()).toEqual(['q01', 'q02', 'q03', 'q03', 'q04', 'q05']);
    expect(screen.getAllByRole('button', { name: /Score \d+ %/ })).toHaveLength(5);
  });

  it('stops the run when Power BI blocks the account, says so in its own words and not those of the capacity, and leaves that question for a Continue', async () => {
    const { fake } = await open(ready(5, { limits: { maxQuestions: 60, concurrency: 1, batches: 5 } }));
    fake.blocked.add('q03');
    press('Run evaluation');
    expect(await screen.findByText(`${QUERY_BLOCK_TEXT} The run stopped here and what was answered is kept. Choose “Continue the evaluation” when it has recovered.`)).toBeVisible();
    expect(screen.queryByText(/capacity is over its limits/)).toBeNull();
    // The block is no verdict, and the questions after it are not asked: asking would keep the block alive.
    expect(fake.asked()).toEqual(['q01', 'q02', 'q03']);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(within(step('Step 3: Run the evaluation')).getByText(/did not finish: 2 of 5 questions have an answer\./)).toBeVisible();
    fake.blocked.clear();
    press('Continue the evaluation');
    await finished();
    expect(fake.asked()).toEqual(['q01', 'q02', 'q03', 'q03', 'q04', 'q05']);
    expect(screen.getAllByRole('button', { name: /Score \d+ %/ })).toHaveLength(5);
  });

  it('does not tell a person to continue a run that cannot be continued: it says to start a new one when the block has lifted', async () => {
    const { fake } = await open(ready(5, { limits: { maxQuestions: 60, concurrency: 1, batches: 5 } }));
    const finish = fake.functions.evalFinishRun.invoke.getMockImplementation()!;
    fake.functions.evalFinishRun.invoke.mockImplementation(async (input) => {
      const reply = await finish(input);
      // The model changed after the review was loaded, so the run belongs to a model that is not the reviewed one.
      reply.state.runs.find((entry) => entry.id === input.evalRunId)!.current = false;
      return reply;
    });
    fake.blocked.add('q02');
    press('Run evaluation');
    expect(await screen.findByText(`${QUERY_BLOCK_TEXT} The run stopped here and what was answered is kept. Start a new run when it has recovered.`)).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Continue the evaluation' })).toBeNull();
    expect(within(step('Step 3: Run the evaluation')).getByText(/The model has changed since then, so it cannot be continued\./)).toBeVisible();
  });

  it('says, when Power BI blocks a retry or does not answer one, to ask the questions again from the results, because there is nothing to continue', async () => {
    const limits = { maxQuestions: 60, concurrency: 1, batches: 5 };
    const stopped = () => {
      const state = finishedState(['pass', 'error', 'error'], { limits });
      Object.assign(state.runs[0], { status: 'stopped', answered: 3, questionCount: 3 });
      for (const key of ['confidence', 'label', 'passRate'] as const) delete state.runs[0][key];
      return state;
    };
    const blocked = await open(stopped());
    blocked.fake.blocked.add('q02');
    press('Run them again');
    expect(await screen.findByText(`${QUERY_BLOCK_TEXT} The run stopped here and what was answered is kept. When it has recovered, ask the questions that ended in an error again from the results (step 4).`)).toBeVisible();
    expect(blocked.fake.asked()).toEqual(['q02']);
    blocked.unmount();

    const silent = await open(stopped());
    const original = silent.fake.functions.evalRunQuestion.invoke.getMockImplementation()!;
    silent.fake.functions.evalRunQuestion.invoke.mockImplementation(async (input) => {
      if (input.questionId === 'q02' || input.questionId === 'q03') throw timedOut();
      return original(input);
    });
    press('Run them again');
    expect(await screen.findByText('The server did not answer for q02, q03, even when it was asked twice. Ask them again from the results (step 4) to try again.')).toBeVisible();
  });

  it('says that the capacity refused the queries even when the server cannot close the run, which it keeps for a Continue', async () => {
    const { fake } = await open(ready(3, { limits: { maxQuestions: 60, concurrency: 1, batches: 5 } }));
    fake.refused.add('q02');
    fake.functions.evalFinishRun.invoke.mockRejectedValue(new Error('The database behind this app is slow to answer.'));
    press('Run evaluation');
    expect(await screen.findByText(/The Fabric capacity is over its limits.*Choose “Continue the evaluation” when it has recovered\./)).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(fake.asked()).toEqual(['q01', 'q02']);
  });

  it('reports Fabric\'s own refusal of a question in the app\'s words, and ends the run', async () => {
    const { fake } = await open(ready(4, { limits: { maxQuestions: 60, concurrency: 1, batches: 5 } }));
    const original = fake.functions.evalRunQuestion.invoke.getMockImplementation()!;
    fake.functions.evalRunQuestion.invoke.mockImplementation(async (input) => {
      if (input.questionId === 'q02') throw new Error("Unable to complete the action because your organization's Fabric compute capacity has exceeded its limits. Try again later.");
      return original(input);
    });
    press('Run evaluation');
    const alert = await within(step('Step 3: Run the evaluation')).findByRole('alert');
    expect(alert).toHaveTextContent(CAPACITY_LIMIT_TEXT);
    expect(alert).not.toHaveTextContent('Unable to complete the action');
    expect(fake.asked()).toEqual(['q01', 'q02']);
  });

  it('reports a lost session without finishing the run, so that it can be continued after the reconnect', async () => {
    const { fake } = await open(ready(4, { limits: { maxQuestions: 60, concurrency: 1, batches: 5 } }));
    const original = fake.functions.evalRunQuestion.invoke.getMockImplementation()!;
    fake.functions.evalRunQuestion.invoke.mockImplementation(async (input) => {
      if (input.questionId === 'q02') throw unauthorized();
      return original(input);
    });
    press('Run evaluation');
    const alert = await within(step('Step 3: Run the evaluation')).findByRole('alert');
    expect(alert).toHaveTextContent(SESSION_ENDED);
    expect(fake.asked()).toEqual(['q01', 'q02']);
    expect(fake.functions.evalFinishRun.invoke).not.toHaveBeenCalled();
    expect(peekInterruptedReview()).toBe(run.id);
    expect(within(step('Step 3: Run the evaluation')).getByText(/did not finish: 1 of 4 questions have an answer\./)).toBeVisible();
    fireEvent.click(within(alert).getByRole('button', { name: 'Reconnect' }));
    expect(reloadApp).toHaveBeenCalledTimes(1);
  });

  it('stops at once when the person has no access to the model, closes the run and shows why', async () => {
    const { fake } = await open(ready(4, { limits: { maxQuestions: 60, concurrency: 1, batches: 5 } }));
    const original = fake.functions.evalRunQuestion.invoke.getMockImplementation()!;
    fake.functions.evalRunQuestion.invoke.mockImplementation(async (input) => {
      if (input.questionId === 'q02') throw new Error('UserThrown: Your Microsoft account does not have access to this semantic model (any more). Ask for access, then load the model again.');
      return original(input);
    });
    press('Run evaluation');
    expect(await within(step('Step 3: Run the evaluation')).findByRole('alert')).toHaveTextContent('Your Microsoft account does not have access to this semantic model (any more).');
    expect(fake.asked()).toEqual(['q01', 'q02']);
    expect(fake.functions.evalFinishRun.invoke).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: 'Reconnect' })).toBeNull();
    expect(screen.queryByRole('progressbar', { name: 'Evaluation progress' })).toBeNull();
  });

  it('refuses an answer that does not have the expected shape, with the project\'s plain error', async () => {
    const { fake } = await open(ready(2));
    fake.functions.evalRunQuestion.invoke.mockResolvedValue({ result: 'nothing', progress: { done: 1, total: 2 } } as never);
    press('Run evaluation');
    expect(await within(step('Step 3: Run the evaluation')).findByRole('alert')).toHaveTextContent('The server returned an invalid response.');
  });

  it('reports a run that could not be started', async () => {
    const { fake } = await open(ready(2));
    fake.functions.evalStartRun.invoke.mockRejectedValueOnce(new Error('The model definition could not be read.'));
    press('Run evaluation');
    expect(await within(step('Step 3: Run the evaluation')).findByRole('alert')).toHaveTextContent('The model definition could not be read.');
    expect(fake.asked()).toEqual([]);
    expect(screen.queryByText('Starting the evaluation')).toBeNull();
    expect(screen.getByRole('button', { name: 'Run evaluation' })).toBeEnabled();
  });

  it('renews the session before it starts the run and before every question', async () => {
    const fake = new FakeEval(ready(3));
    const refresh = vi.fn(async () => undefined);
    Object.assign(fake.client, { auth: { getSession: () => ({ expiresAt: new Date(Date.now() + 60_000) }), hasRefreshToken: () => true, refreshSession: refresh } });
    render(<EvaluatePage {...pageProps(fake)} />);
    await screen.findByRole('heading', { name: 'Step 1: Write the test questions' });
    press('Run evaluation');
    await finished();
    expect(refresh).toHaveBeenCalledTimes(4);
  });

  it('moves the reader to the progress when a run starts, because the button that started it is disabled', async () => {
    const { fake } = await open(ready(3));
    const held = holdAnswers(fake);
    press('Run evaluation');
    const panel = (await screen.findByText('0 of 3 questions answered')).closest('[tabindex="-1"]');
    await waitFor(() => expect(panel).toHaveFocus());
    expect(panel).toContainElement(screen.getByRole('button', { name: 'Stop after the current questions' }));
    await held.release('q01', 'q02', 'q03');
    await finished();
  });

  it('says that it is starting while the model is read, and that nothing can be stopped yet', async () => {
    const { fake } = await open(ready(3));
    const start = latch();
    const original = fake.functions.evalStartRun.invoke.getMockImplementation()!;
    fake.functions.evalStartRun.invoke.mockImplementation(async () => {
      await start.opened;
      return original();
    });
    press('Run evaluation');
    expect(await screen.findByText('Starting the evaluation')).toBeVisible();
    expect(screen.getByText('Reading the model as it is now...')).toBeVisible();
    expect(screen.getByRole('navigation', { name: 'Evaluation steps' })).toHaveTextContent('Starting');
    expect(screen.queryByRole('progressbar', { name: 'Evaluation progress' })).toBeNull();
    press('Stop after the current questions');
    await act(async () => start.open());
    await screen.findByRole('button', { name: 'Continue the evaluation' });
    expect(fake.asked()).toEqual([]);
    expect(fake.functions.evalFinishRun.invoke).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Start a new run instead' })).toBeEnabled();
  });

  it('waits for an answer that is still being worked out on the server, and asks nothing twice once it is saved', async () => {
    recoveryTiming.stepCeilingMs = 60_000;
    let now = 0;
    recoveryTiming.now = () => now;
    const { fake } = await open(ready(2, { limits: { maxQuestions: 60, concurrency: 1, batches: 5 } }));
    const original = fake.functions.evalRunQuestion.invoke.getMockImplementation()!;
    fake.functions.evalRunQuestion.invoke.mockImplementationOnce(async () => { throw timedOut(); });
    const read = fake.functions.evalState.invoke.getMockImplementation()!;
    let looks = 0;
    fake.functions.evalState.invoke.mockImplementation(async (...args) => {
      now += 20_000;
      // The question is answered on the server while the page is looking, as the first call only reports that the request failed.
      if (++looks === 3) await original({ runId: run.id, evalRunId: 'ev-1', questionId: 'q01', userToken: 'server' });
      return read(...args);
    });
    press('Run evaluation');
    await finished();
    expect(fake.asked()).toEqual(['q01', 'q02']);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('says which answer it is looking for while the server does not answer', async () => {
    const { fake } = await open(ready(2, { limits: { maxQuestions: 60, concurrency: 1, batches: 5 } }));
    fake.functions.evalRunQuestion.invoke.mockImplementationOnce(async () => { throw timedOut(); });
    const read = fake.functions.evalState.invoke.getMockImplementation()!;
    const looking = latch();
    fake.functions.evalState.invoke.mockImplementation(async (...args) => {
      await looking.opened;
      return read(...args);
    });
    press('Run evaluation');
    expect(await screen.findByText('The server did not answer for q01. Checking what it saved...')).toBeVisible();
    await act(async () => looking.open());
    await finished();
    expect(fake.asked()).toEqual(['q01', 'q01', 'q02']);
  });

  it('reports a session that ended while the answers were being scored, and carries on after a failure to score them', async () => {
    const { fake } = await open(ready(2));
    fake.functions.evalFinishRun.invoke.mockRejectedValueOnce(unauthorized());
    press('Run evaluation');
    expect(await within(step('Step 3: Run the evaluation')).findByRole('alert')).toHaveTextContent(SESSION_ENDED);
    expect(peekInterruptedReview()).toBe(run.id);
    expect(fake.asked()).toEqual(['q01', 'q02']);
    fake.functions.evalFinishRun.invoke.mockRejectedValueOnce(new Error('The scoring failed.'));
    press('Continue the evaluation');
    expect(await within(step('Step 3: Run the evaluation')).findByRole('alert')).toHaveTextContent('The scoring failed.');
    press('Continue the evaluation');
    await finished();
    expect(fake.asked()).toEqual(['q01', 'q02']);
    expect(fake.functions.evalFinishRun.invoke).toHaveBeenCalledTimes(3);
  });

  it('asks again the questions that ended in an error, and only those', async () => {
    const { fake } = await open(finishedState(['pass', 'error', 'fail', 'error']));
    expect(screen.getByText('2 questions ended in an error and are not in the score. That usually means the assistant could not finish, not that the model is wrong.')).toBeVisible();
    press('Run them again');
    await waitFor(() => expect(screen.queryByText(/ended in an error/)).toBeNull());
    expect(fake.asked()).toEqual(['q02', 'q04']);
    expect(fake.functions.evalStartRun.invoke).not.toHaveBeenCalled();
    expect(fake.functions.evalFinishRun.invoke).toHaveBeenCalledWith({ runId: run.id, evalRunId: 'ev-1' }, expect.anything());
    expect(screen.getByRole('button', { name: /^Passed \(3\)$/ })).toBeVisible();
    expect(screen.getByRole('button', { name: /^Errors \(0\)$/ })).toBeDisabled();
  });

  it('does not offer to ask the failed questions again for a model that has changed, or when nobody is signed in', async () => {
    const stale = finishedState(['pass', 'error']);
    stale.runs[0].current = false;
    const { rerender, props } = await open(stale);
    expect(screen.queryByRole('button', { name: 'Run it again' })).toBeNull();
    rerender(<EvaluatePage {...props} signedIn={false} />);
    expect(screen.queryByRole('button', { name: 'Run it again' })).toBeNull();
  });

  it('explains why the run cannot start: no sign-in, agents not ready, another operation, or no valid question', async () => {
    const { rerender, props } = await open(ready(2));
    rerender(<EvaluatePage {...props} signedIn={false} />);
    expect(screen.getByRole('button', { name: 'Run evaluation' })).toBeDisabled();
    expect(screen.getByText('Sign in with Microsoft on the Review page first.')).toBeVisible();
    rerender(<EvaluatePage {...props} foundryReady={false} />);
    expect(screen.getByRole('button', { name: 'Run evaluation' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Write a new set of questions' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Add my own question' })).toBeEnabled();
    expect(screen.getByText('The Foundry agents are not ready yet. The Review page shows what is missing.')).toBeVisible();
    expect(screen.getByText(/The Foundry agents are not ready, so questions cannot be written or answered yet\./)).toBeVisible();
    rerender(<EvaluatePage {...props} shellBusy />);
    expect(screen.getByRole('button', { name: 'Run evaluation' })).toBeDisabled();
    expect(screen.getByText('Wait until the Review page finishes what it is doing.')).toBeVisible();
    rerender(<EvaluatePage {...props} />);
    expect(screen.getByRole('button', { name: 'Run evaluation' })).toBeEnabled();
    expect(screen.queryByText('Sign in with Microsoft on the Review page first.')).toBeNull();
  });

  it('starts nothing more and changes nothing on the page once the page has been left', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { fake, unmount } = await open(ready(6));
    const held = holdAnswers(fake);
    press('Run evaluation');
    await waitFor(() => expect(fake.inFlight).toBe(2));
    unmount();
    await held.release(...ids(6));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(fake.asked()).toEqual(['q01', 'q02']);
    expect(fake.functions.evalFinishRun.invoke).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it('does not touch the page when a batch comes back after the page was left', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { fake, unmount } = await open();
    const held = holdBatches(fake);
    press('Generate 25 questions');
    await screen.findByText('Batch 1 of 5');
    unmount();
    await held.release(0);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(batchesAsked(fake)).toEqual([0]);
    expect(error).not.toHaveBeenCalled();
  });
});

describe('telling the shell what the page is busy with', () => {
  /** The shell is told from an effect, which runs after the page shows what changed: the guard is awaited, never assumed. */
  const busyWith = (props: PageProps, reason: string | null) => waitFor(() => expect(props.setBusy).toHaveBeenLastCalledWith(reason));

  it('says so while it writes questions, and that it is idle again once the writing has ended', async () => {
    const { fake, props } = await open();
    await busyWith(props, null);
    const held = holdBatches(fake);
    press('Generate 25 questions');
    await screen.findByText('Batch 1 of 5');
    await busyWith(props, 'Test questions are being written.');
    press('Stop after this batch');
    await held.release(0);
    expect(await screen.findByText(/^Stopped after 1 of 5 batches/)).toBeVisible();
    await busyWith(props, null);
  });

  it('says so while it answers the questions, from the moment the run starts until the answers are scored', async () => {
    const { fake, props } = await open(ready(2));
    const held = holdAnswers(fake);
    press('Run evaluation');
    await busyWith(props, 'Test questions are being answered.');
    await waitFor(() => expect(fake.inFlight).toBe(2));
    await held.release('q01', 'q02');
    await screen.findByRole('button', { name: 'Run the evaluation again' });
    await busyWith(props, null);
  });

  it('says it is busy while it writes a whole new set too, and not while it only empties the set', async () => {
    const { fake, props } = await open(ready(2));
    const held = holdBatches(fake);
    press('Write a new set of questions');
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Replace and write new questions' }));
    await screen.findByText('Batch 1 of 5');
    await busyWith(props, 'Test questions are being written.');
    for (const batch of ALL_BATCHES) await held.release(batch);
    await screen.findByText('Done: the assistant added 25 questions.');
    await busyWith(props, null);
  });

  it('says nothing about the quick actions, which are over before anyone could leave', async () => {
    const stuck = question(2, { status: 'invalid', invalidReason: 'Broken.', ground: undefined });
    const { props } = await open(ready(0, { questions: [question(1), stuck] }));
    fireEvent.click(within(step('Step 2: Review the questions')).getByRole('button', { name: 'Check again' }));
    await screen.findByText('2 questions saved.');
    expect(vi.mocked(props.setBusy!).mock.calls.every(([reason]) => reason === null)).toBe(true);
  });

  it('works in a shell that has no way to hear it', async () => {
    const { fake } = await open(ready(2), { setBusy: undefined });
    press('Run evaluation');
    await screen.findByRole('button', { name: 'Run the evaluation again' });
    expect(fake.asked()).toEqual(['q01', 'q02']);
  });
});

describe('reading the results', () => {
  const resultsStep = () => step('Step 4: Results');
  const resultButtons = () => within(resultsStep()).getAllByRole('button', { name: /Score \d+ %/ });
  const rowOf = (id: string) => resultButtons().find((button) => button.textContent?.includes(id))!.closest('li') as HTMLElement;
  /** The same finished run, as the latest one, after an earlier run with its own confidence. */
  const after = (state: EvalState, earlier: number) => {
    const latest = { ...state.runs[0], id: 'ev-2' };
    return {
      ...state, runs: [latest, runSummary('ev-1', { confidence: earlier, label: 'medium' })], latestRunId: 'ev-2',
      results: state.results.map((item) => ({ ...item, evalRunId: 'ev-2' })),
    };
  };

  it('shows the confidence as a number, a label and a scale, and says that it describes the model as it is now', async () => {
    await open(finishedState(['pass', 'pass', 'pass', 'partial', 'fail']));
    const card = resultsStep();
    expect(within(card).getByText('70 %')).toBeVisible();
    expect(within(card).getByText('Medium')).toBeVisible();
    const scale = within(card).getAllByRole('listitem').filter((item) => /^(Low|Medium|High):/.test(item.textContent ?? ''));
    expect(scale.map((item) => item.textContent)).toEqual(['Low: below 60 %', 'Medium: 60 to 79 %', 'High: 80 % or more']);
    expect(within(card).getByText('3 of 5 questions passed completely. Harder questions count more.')).toBeVisible();
    expect(within(card).getByText('The reviewed model definition matches this run; its data may have refreshed.')).toBeVisible();
    expect(within(card).getByText('How is the confidence worked out?')).toBeInTheDocument();
    expect(screen.getByRole('navigation', { name: 'Evaluation steps' })).toHaveTextContent('70 % · Medium');
  });

  it.each([
    [['pass', 'pass', 'pass', 'pass', 'fail'], '80 %', 'High'],
    [['pass', 'pass', 'pass', 'pass', 'partial'], '90 %', 'High'],
    [['pass', 'fail', 'fail', 'fail'], '25 %', 'Low'],
    [['pass', 'pass', 'abstained', 'fail'], '69 %', 'Medium'],
  ] as const)('labels %j as %s, %s', async (verdicts, score, label) => {
    await open(finishedState([...verdicts]));
    expect(within(resultsStep()).getByText(score)).toBeVisible();
    expect(within(resultsStep()).getByText(label)).toBeVisible();
  });

  it.each([
    [0.64, 'Up 6 points since the run on '],
    [0.74, 'Down 4 points since the run on '],
    [0.7, 'No change since the run on '],
  ])('compares the confidence with the run before it (%s)', async (earlier, text) => {
    await open(after(finishedState(['pass', 'pass', 'pass', 'partial', 'fail']), earlier));
    expect(within(resultsStep()).getByText(new RegExp(`^${text}`))).toBeVisible();
  });

  it('warns that the score may not fit a model that has changed since the run', async () => {
    const state = finishedState(['pass', 'fail']);
    state.runs[0].current = false;
    await open(state);
    expect(within(resultsStep()).getByText(/The model changed since this run, so the score may no longer describe it\./)).toBeVisible();
    expect(within(resultsStep()).queryByText('This run evaluated the model as it is now.')).toBeNull();
    expect(within(resultsStep()).getByText('Model changed since')).toBeVisible();
  });

  it('shows a result for every verdict, the worst first, with the reason a question lost points in plain words', async () => {
    await open(finishedState(['pass', 'partial', 'fail', 'error', 'abstained']));
    const buttons = resultButtons();
    expect(buttons.map((button) => button.textContent?.match(/q\d\d/)?.[0])).toEqual(['q04', 'q03', 'q02', 'q05', 'q01']);
    expect(buttons.map((button) => /^(Passed|Partial|Failed|Error|Abstained)/.exec(button.textContent ?? '')?.[1])).toEqual(['Error', 'Failed', 'Partial', 'Abstained', 'Passed']);
    expect(buttons.map((button) => /Score (\d+ %)/.exec(button.textContent ?? '')?.[1])).toEqual(['0 %', '0 %', '50 %', '75 %', '100 %']);
    const [error, failed, partial, , passed] = buttons.map((button) => button.closest('li') as HTMLElement);
    expect(within(error).getByText('Why q04 did not pass.')).toBeVisible();
    expect(within(error).getByText('Query error')).toBeVisible();
    expect(within(failed).getByText('Used a different measure')).toBeVisible();
    expect(within(partial).getByText('Extra rows')).toBeVisible();
    expect(within(passed).queryByText(/Why q01/)).toBeNull();
    expect(within(failed).getByText('What is the total sales for region 3?')).toBeVisible();
  });

  it('filters the results by verdict, counts each kind, and disables a filter that has nothing to show', async () => {
    await open(finishedState(['pass', 'pass', 'fail', 'partial', 'fail']));
    const group = within(resultsStep()).getByRole('group', { name: 'Show results' });
    const names = within(group).getAllByRole('button').map((button) => button.textContent);
    expect(names).toEqual(['All (5)', 'Passed (2)', 'Partial (1)', 'Failed (2)', 'Errors (0)', 'Abstained (0)']);
    expect(within(group).getByRole('button', { name: 'Errors (0)' })).toBeDisabled();
    expect(within(group).getByRole('button', { name: 'All (5)' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(within(group).getByRole('button', { name: 'Failed (2)' }));
    expect(within(group).getByRole('button', { name: 'Failed (2)' })).toHaveAttribute('aria-pressed', 'true');
    expect(within(group).getByRole('button', { name: 'All (5)' })).toHaveAttribute('aria-pressed', 'false');
    expect(resultButtons()).toHaveLength(2);
    expect(within(resultsStep()).getByText('Showing 2 of 5 results, the ones that need attention first.')).toBeVisible();
    fireEvent.click(within(group).getByRole('button', { name: 'Passed (2)' }));
    expect(resultButtons().map((button) => button.textContent?.match(/q\d\d/)?.[0])).toEqual(['q01', 'q02']);
    fireEvent.click(within(group).getByRole('button', { name: 'All (5)' }));
    expect(resultButtons()).toHaveLength(5);
  });

  it('opens a result to what was expected, what the assistant returned and said, both queries, and what would help', async () => {
    const state = finishedState(['pass', 'fail', 'pass']);
    state.results[1] = result('q02', 'ev-1', 'fail', {
      expected: { columns: ['Region', 'Total'], rows: [['East', 1200.5], ['West', 980]], rowCount: 2, truncated: false },
      actual: { columns: ['Region', 'Total'], rows: [['East', 999], ['West', 980], ['North', null]], rowCount: 40, truncated: true },
      answer: 'East sold 999 and West sold 980.', assumptions: 'Used the Sales Amount measure.', evaluatorDax: 'EVALUATE SUMMARIZECOLUMNS(Region[Name], "Total", [Sales Amount])',
      tags: ['different-measure', 'extra-rows'], hint: 'The assistant used [Sales Amount] instead of [Total Sales].',
      fix: [
        { route: 'user-config', text: 'Add an AI instruction that routes "total sales" to [Total Sales].' },
        { route: 'agent-editable', text: 'Describe [Total Sales] so that it is found for "sales".' },
      ],
      durationMs: 61_000,
    });
    const { props } = await open(state);
    const row = rowOf('q02');
    const toggle = within(row).getByRole('button', { name: /Score 0 %/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(within(row).getByText('The assistant used [Sales Amount] instead of [Total Sales].')).toBeVisible();
    expect(within(row).queryByRole('region')).toBeNull();
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const expected = within(row).getByRole('region', { name: 'Expected result of q02' });
    expect(within(expected).getByText('1,200.5')).toBeVisible();
    expect(within(expected).getByText('980')).toBeVisible();
    const actual = within(row).getByRole('region', { name: 'Result the assistant returned for q02' });
    expect(within(actual).getByText('999')).toBeVisible();
    expect(within(actual).getByText('(blank)')).toBeVisible();
    expect(within(row).getByText('Showing the first 3 of 40 rows.')).toBeVisible();
    expect(within(row).getByText('Gave an answer.')).toBeVisible();
    expect(within(row).getByText('East sold 999 and West sold 980.')).toBeVisible();
    expect(within(row).getByText('Used the Sales Amount measure.')).toBeVisible();
    expect(within(row).getByText('Query the assistant ran')).toBeVisible();
    expect(within(row).getByText('EVALUATE SUMMARIZECOLUMNS(Region[Name], "Total", [Sales Amount])')).toBeInTheDocument();
    expect(within(row).getByText('Reference query')).toBeVisible();
    expect(within(row).getByText('EVALUATE ROW("Total", [Total Sales 2])')).toBeInTheDocument();
    expect(within(row).getByText('You configure in Prep data for AI')).toBeVisible();
    expect(within(row).getByText('App can fix')).toBeVisible();
    expect(within(row).getByText('Answered in 61 s.')).toBeVisible();
    fireEvent.click(within(row).getByRole('button', { name: 'Open Improve' }));
    expect(props.goTo).toHaveBeenCalledWith('improve');
    fireEvent.click(toggle);
    expect(within(row).queryByRole('region')).toBeNull();
  });

  it('says what is missing when there is nothing to compare: an answer that was refused, an error, a question with no expected result', async () => {
    const state = finishedState(['pass', 'error']);
    state.questions[0] = question(1, { kind: 'unanswerable', category: 'unanswerable', referenceDax: '', ground: undefined, text: 'What will sales be next year?' });
    state.results[0] = result('q01', 'ev-1', 'pass', { evaluatorStatus: 'cannot_answer', answer: 'The model has no forecast data.', expected: undefined, actual: undefined });
    await open(state);
    fireEvent.click(within(rowOf('q01')).getByRole('button', { name: /Score 100 %/ }));
    expect(within(rowOf('q01')).getByText('No answer is expected: the model cannot answer this question.')).toBeVisible();
    expect(within(rowOf('q01')).getByText('Said it cannot answer.')).toBeVisible();
    expect(within(rowOf('q01')).queryByText('Reference query')).toBeNull();
    fireEvent.click(within(rowOf('q02')).getByRole('button', { name: /Score 0 %/ }));
    expect(within(rowOf('q02')).getByText('The assistant returned no data.')).toBeVisible();
    expect(within(rowOf('q02')).getByText('Gave no answer.')).toBeVisible();
  });

  it('copes with a result whose question was deleted since the run', async () => {
    const state = finishedState(['fail', 'pass']);
    state.questions = state.questions.slice(1);
    await open(state);
    expect(within(rowOf('q01')).getByText('This question was deleted after the run.')).toBeVisible();
    fireEvent.click(within(rowOf('q01')).getByRole('button', { name: /Score 0 %/ }));
    expect(within(rowOf('q01')).queryByText('Reference query')).toBeNull();
  });

  it('puts the fixes that would help the most questions first, and says who can make each one', async () => {
    const shared = { route: 'user-config' as const, text: 'Add an AI instruction that routes "total sales" to [Total Sales].' };
    const state = finishedState(['fail', 'fail', 'fail', 'pass']);
    state.results[0].fix = [{ route: 'agent-editable', text: 'Describe [Total Sales].' }, shared];
    state.results[1].fix = [shared];
    state.results[2].fix = [shared];
    state.results[3].fix = [{ route: 'process', text: 'Never shown, the question passed.' }];
    const { props } = await open(state);
    const panel = within(resultsStep()).getByRole('region', { name: 'What to fix first' });
    const items = within(panel).getAllByRole('listitem');
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveTextContent('You configure in Prep data for AI');
    expect(items[0]).toHaveTextContent('Add an AI instruction that routes "total sales" to [Total Sales].');
    expect(items[0]).toHaveTextContent('Helps q01, q02, q03');
    expect(items[1]).toHaveTextContent('App can fix');
    expect(items[1]).toHaveTextContent('Helps q01');
    expect(within(panel).queryByText(/Never shown/)).toBeNull();
    fireEvent.click(within(panel).getByRole('button', { name: 'Open Improve' }));
    expect(props.goTo).toHaveBeenCalledWith('improve');
  });

  it('has nothing to fix first when every question passed', async () => {
    await open(finishedState(['pass', 'pass']));
    expect(within(resultsStep()).queryByRole('region', { name: 'What to fix first' })).toBeNull();
  });

  it('keeps a step of the evaluation itself, such as asking a question again, out of what to fix first, and sends nobody to Improve for it', async () => {
    const again = { route: 'process' as const, text: 'Run this question again; if it keeps happening, check the status of the Foundry service.' };
    const state = finishedState(['error', 'error', 'pass']);
    state.results[0].fix = [again];
    state.results[1].fix = [again];
    await open(state);
    expect(within(resultsStep()).queryByRole('region', { name: 'What to fix first' })).toBeNull();
    fireEvent.click(within(rowOf('q01')).getByRole('button', { name: /Score 0 %/ }));
    expect(within(rowOf('q01')).getByText(again.text)).toBeVisible();
    expect(within(rowOf('q01')).getByText('Process')).toBeVisible();
    expect(within(rowOf('q01')).queryByRole('button', { name: 'Open Improve' })).toBeNull();
  });

  it('still offers Improve when some of the fixes of a result are changes to the model', async () => {
    const state = finishedState(['fail', 'pass']);
    state.results[0].fix = [
      { route: 'process', text: 'Fix or delete this question on the Evaluate page: its reference query no longer works on the model.' },
      { route: 'user-config', text: 'Add synonyms for the business terms in this question.' },
    ];
    await open(state);
    expect(within(within(resultsStep()).getByRole('region', { name: 'What to fix first' })).getAllByRole('listitem')).toHaveLength(1);
    fireEvent.click(within(rowOf('q01')).getByRole('button', { name: /Score 0 %/ }));
    expect(within(rowOf('q01')).getByText(/Fix or delete this question on the Evaluate page/)).toBeVisible();
    expect(within(rowOf('q01')).getByRole('button', { name: 'Open Improve' })).toBeVisible();
  });

  it('says how many answers are not listed because their questions changed after the run, and that the confidence still counts them', async () => {
    const state = finishedState(['pass', 'fail', 'pass', 'pass']);
    state.results = state.results.slice(0, 2);
    await open(state);
    const card = resultsStep();
    expect(within(card).getByText('2 answers are not listed, because their questions were changed or deleted after this run. The confidence still counts them. Run the evaluation again to test the questions as they are now.')).toBeVisible();
    expect(within(card).getByText('Showing 2 of 2 results, the ones that need attention first.')).toBeVisible();
  });

  it('says nothing about answers that are not listed when every answer is', async () => {
    await open(finishedState(['pass', 'fail']));
    expect(within(resultsStep()).queryByText(/not listed/)).toBeNull();
  });

  it('shows where the model is strong and where it is weak, by difficulty and by category', async () => {
    const state = finishedState(['pass', 'fail']);
    state.runs[0].byDifficulty = { complex: { total: 5, passed: 1 }, simple: { total: 9, passed: 9 }, medium: { total: 6, passed: 4 } };
    state.runs[0].byCategory = { total: { total: 4, passed: 4 }, 'multi-step': { total: 8, passed: 3 } };
    await open(state);
    const difficulty = within(resultsStep()).getByRole('heading', { name: 'By difficulty' }).parentElement as HTMLElement;
    expect(within(difficulty).getAllByRole('listitem').map((item) => item.textContent)).toEqual(['Simple9 of 9 passed', 'Medium4 of 6 passed', 'Complex1 of 5 passed']);
    const category = within(resultsStep()).getByRole('heading', { name: 'By category' }).parentElement as HTMLElement;
    expect(within(category).getAllByRole('listitem').map((item) => item.textContent)).toEqual(['Multi step3 of 8 passed', 'Total4 of 4 passed']);
  });

  it('shows how each subject area fared when the run was started with its areas, the most asked about first', async () => {
    const state = finishedState(['pass', 'fail']);
    state.runs[0].byArea = { Production: { total: 4, passed: 1 }, Sales: { total: 9, passed: 8 }, Inventory: { total: 2, passed: 2 } };
    await open(state);
    const area = within(resultsStep()).getByRole('heading', { name: 'By subject area' }).parentElement as HTMLElement;
    expect(within(area).getAllByRole('listitem').map((item) => item.textContent)).toEqual(['Sales8 of 9 passed', 'Production1 of 4 passed', 'Inventory2 of 2 passed']);
  });

  it('has no breakdown by subject area for a run from before the areas were told, or for a model with only one', async () => {
    const before = finishedState(['pass', 'fail']);
    const { unmount } = await open(before);
    expect(within(resultsStep()).getByRole('heading', { name: 'By category' })).toBeVisible();
    expect(within(resultsStep()).queryByRole('heading', { name: 'By subject area' })).toBeNull();
    unmount();
    const single = finishedState(['pass', 'fail']);
    single.runs[0].byArea = { Sales: { total: 2, passed: 1 } };
    await open(single);
    expect(within(resultsStep()).queryByRole('heading', { name: 'By subject area' })).toBeNull();
  });

  it('lists the earlier runs with their date, assistant, answers, confidence, status and whether the model has changed', async () => {
    const state = after(finishedState(['pass', 'fail']), 0.9);
    state.runs[1] = runSummary('ev-1', { confidence: 0.9, label: 'high', status: 'stopped', answered: 3, questionCount: 5, current: false });
    await open(state);
    const table = within(resultsStep()).getByRole('table', { name: 'Evaluation history, newest first' });
    expect(within(resultsStep()).getByRole('region', { name: 'Evaluation history' })).toHaveAttribute('tabindex', '0');
    const body = within(table).getAllByRole('row').slice(1);
    expect(body).toHaveLength(2);
    expect(body[0]).toHaveTextContent('Latest');
    expect(body[0]).toHaveTextContent('Simulated assistant');
    expect(body[0]).toHaveTextContent('2 of 2');
    expect(body[0]).toHaveTextContent('50 % (low)');
    expect(body[0]).toHaveTextContent('Finished');
    expect(body[0]).toHaveTextContent('Current model');
    expect(body[1]).toHaveTextContent('3 of 5');
    expect(body[1]).toHaveTextContent('90 % (high)');
    expect(body[1]).toHaveTextContent('Stopped');
    expect(body[1]).toHaveTextContent('Model changed since');
  });

  it('shows what a run that did not finish has, and takes the reader to the step that carries it on', async () => {
    const state = finishedState(['pass', 'fail', 'pass']);
    Object.assign(state.runs[0], { status: 'stopped', answered: 2, questionCount: 3, finishedAt: undefined });
    delete state.runs[0].confidence;
    await open(state);
    const card = resultsStep();
    expect(within(card).getByText('Not scored yet')).toBeVisible();
    expect(within(card).getByText(/This run did not finish: 2 of 3 questions have an answer\. The score covers only those, and the approval does not use it until a run has finished\./)).toBeVisible();
    fireEvent.click(within(card).getByRole('button', { name: 'Go to step 3' }));
    expect(screen.getByRole('heading', { name: 'Step 3: Run the evaluation' })).toHaveFocus();
  });

  it('says that a run in which too much of the weight ended in an error has no score, instead of saying that it did not finish, and points to the way to ask again', async () => {
    const state = finishedState(['pass', 'error', 'error']);
    Object.assign(state.runs[0], { status: 'stopped', answered: 3, questionCount: 3 });
    for (const key of ['confidence', 'label', 'passRate'] as const) delete state.runs[0][key];
    await open(state);
    const card = resultsStep();
    expect(within(card).getByText('Not scored yet')).toBeVisible();
    expect(within(card).getByText(/Only 1 of 3 questions could be scored: the others ended in an error, which usually means that the query service did not answer, and they hold too much of the run \(harder questions count more\) for a score to stand\. There is no score, and the approval does not use this run\. Use the button below to ask again\./)).toBeVisible();
    expect(within(card).getByRole('button', { name: 'Run them again' })).toBeEnabled();
    expect(within(card).queryByText(/did not finish/)).toBeNull();
    // Step 3 has nothing to carry on (every question was asked): it says so, and sends the person to the questions that ended in an error.
    const run = step('Step 3: Run the evaluation');
    expect(within(run).getByText(/has no score: 2 questions ended in an error\./)).toBeVisible();
    expect(within(run).getByText(/Ask those questions again from the results \(step 4\)/)).toBeVisible();
    expect(within(run).queryByText(/did not finish/)).toBeNull();
    expect(within(run).queryByRole('button', { name: 'Continue the evaluation' })).toBeNull();
    expect(within(run).getByRole('button', { name: 'Run the evaluation again' })).toBeEnabled();
  });

  it('says that one question of a few that ended in an error is the one that holds the run back, with the words for one', async () => {
    const state = finishedState(['pass', 'pass', 'error']);
    Object.assign(state.runs[0], { status: 'stopped', answered: 3, questionCount: 3 });
    for (const key of ['confidence', 'label', 'passRate'] as const) delete state.runs[0][key];
    await open(state);
    expect(within(resultsStep()).getByText(/Only 2 of 3 questions could be scored: the other one ended in an error, which usually means that the query service did not answer, and it holds too much of the run/)).toBeVisible();
    expect(within(resultsStep()).getByRole('button', { name: 'Run it again' })).toBeEnabled();
  });

  it('does not send a person to a button that is not there: with the model changed, a run without a score is asked again by a new run', async () => {
    const state = finishedState(['pass', 'error', 'error']);
    Object.assign(state.runs[0], { status: 'stopped', answered: 3, questionCount: 3, current: false });
    for (const key of ['confidence', 'label', 'passRate'] as const) delete state.runs[0][key];
    await open(state);
    const card = resultsStep();
    expect(within(card).getByText(/There is no score, and the approval does not use this run\. Run the evaluation again\./)).toBeVisible();
    expect(within(card).queryByRole('button', { name: /Run (it|them) again/ })).toBeNull();
    expect(within(step('Step 3: Run the evaluation')).getByText(/The model or the questions have changed since then\. Start a new run/)).toBeVisible();
  });

  it('offers Continue for a run that was left without a score when no question is still in an error, because closing the run is all that is left', async () => {
    // The questions that ended in an error were asked again and saved, but the run was not closed (the page was left, or the server did not answer): its summary is the old one.
    const state = finishedState(['pass', 'pass', 'pass']);
    Object.assign(state.runs[0], { status: 'stopped', answered: 3, questionCount: 3, counts: { pass: 2, partial: 0, fail: 0, error: 1, abstained: 0 } });
    for (const key of ['confidence', 'label', 'passRate'] as const) delete state.runs[0][key];
    const { fake } = await open(state);
    const run = step('Step 3: Run the evaluation');
    expect(within(run).queryByText(/has no score/)).toBeNull();
    expect(within(resultsStep()).getByText(/This run did not finish: 3 of 3 questions have an answer\./)).toBeVisible();
    press('Continue the evaluation');
    await waitFor(() => expect(fake.functions.evalFinishRun.invoke).toHaveBeenCalledTimes(1));
    expect(fake.asked()).toEqual([]);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Continue the evaluation' })).toBeNull());
  });

  it('does not say that questions ended in an error for a run that is still running', async () => {
    const state = finishedState(['pass', 'pass', 'pass']);
    Object.assign(state.runs[0], { status: 'running', answered: 3, questionCount: 3, counts: { pass: 3, partial: 0, fail: 0, error: 0, abstained: 0 } });
    delete state.runs[0].confidence;
    await open(state);
    expect(within(resultsStep()).getByText(/This run did not finish: 3 of 3 questions have an answer\./)).toBeVisible();
    expect(within(resultsStep()).queryByText(/Only \d+ of \d+ questions could be scored/)).toBeNull();
  });

  it('says that every question ended in an error when that is what happened, instead of saying the run did not finish', async () => {
    const state = finishedState(['error', 'error', 'error']);
    Object.assign(state.runs[0], { status: 'error' });
    for (const key of ['confidence', 'label', 'passRate'] as const) delete state.runs[0][key];
    await open(state);
    const card = resultsStep();
    expect(within(card).getByText('Not scored yet')).toBeVisible();
    expect(within(card).getByText(/Every question ended in an error, so there is no score\. That usually means the assistant could not run, not that the model is wrong\./)).toBeVisible();
    expect(within(card).queryByText(/did not finish/)).toBeNull();
    const flow = screen.getByRole('navigation', { name: 'Evaluation steps' });
    expect(within(flow).getAllByRole('listitem').map((item) => item.getAttribute('aria-current'))).toEqual([null, null, 'step', null]);
    expect(flow).toHaveTextContent('Stopped by an error');
    expect(within(step('Step 3: Run the evaluation')).getByRole('button', { name: 'Run the evaluation again' })).toBeEnabled();
  });

  it('says that the results appear when the run has finished, while it goes', async () => {
    const { fake } = await open(ready(2));
    const held = holdAnswers(fake);
    press('Run evaluation');
    expect(await within(resultsStep()).findByText('The results appear here when the run finishes.')).toBeVisible();
    await held.release('q01', 'q02');
    await screen.findByRole('button', { name: 'Run the evaluation again' });
    expect(within(resultsStep()).queryByText('The results appear here when the run finishes.')).toBeNull();
  });

  it.each([
    ['ok', finishedState(['pass', 'pass', 'pass', 'pass', 'fail']), /80 % meets the 80 % bar that the approval looks for\./],
    ['low', finishedState(['pass', 'fail']), /50 % is below the 80 % bar\. The approval asks you to accept that before you continue\./],
    ['stale', finishedState(['pass', 'fail'], { gate: { state: 'stale', threshold: 0.8, ackRequired: true, acknowledged: false } }), /The model changed since the last finished run\. The approval asks you to run the evaluation again, or to accept the old result\./],
    ['none', finishedState(['pass', 'fail'], { gate: { state: 'none', threshold: 0.8, ackRequired: true, acknowledged: false } }), /There is no finished evaluation yet\./],
  ])('links to the approval and says what it will make of a result that is %s', async (_state, state, text) => {
    const { props } = await open(state);
    expect(within(resultsStep()).getByText('The approval at the bottom of the Review page uses this result.')).toBeVisible();
    expect(within(resultsStep()).getByText(text)).toBeVisible();
    fireEvent.click(within(resultsStep()).getByRole('button', { name: 'Go to the approval' }));
    expect(props.goTo).toHaveBeenCalledWith('review');
  });

  it('exports the results as CSV, JSON or a Markdown report for the run that is shown', async () => {
    const downloads = spyOnDownloads();
    const { fake } = await open(finishedState(['pass', 'fail']));
    for (const [name, format, file] of [[/^CSV/, 'csv', 'evaluation-csv.csv'], [/^JSON/, 'json', 'evaluation-json.json'], [/^Markdown report/, 'md', 'evaluation-md.md']] as const) {
      press('Export results');
      fireEvent.click(within(screen.getByRole('menu', { name: 'Export results' })).getByRole('menuitem', { name }));
      await waitFor(() => expect(downloads.names).toContain(file));
      expect(fake.functions.evalExport.invoke).toHaveBeenLastCalledWith({ runId: run.id, evalRunId: 'ev-1', format }, expect.anything());
    }
    expect(downloads.blobs.map((blob) => blob.type)).toEqual(['text/csv', 'application/json', 'text/markdown']);
  });

  it('reports a failed export of the results where the person asked for it', async () => {
    spyOnDownloads();
    const { fake } = await open(finishedState(['pass', 'fail']));
    fake.functions.evalExport.invoke.mockRejectedValueOnce(new Error('The report is not available.'));
    press('Export results');
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: /^JSON/ }));
    expect(await within(resultsStep()).findByRole('alert')).toHaveTextContent('The report is not available.');
  });

  it('asks before it deletes all the evaluation data, and clears the page when confirmed', async () => {
    const { fake } = await open(finishedState(['pass', 'fail']));
    const opener = screen.getByRole('button', { name: 'Delete my evaluation data' });
    opener.focus();
    fireEvent.click(opener);
    const dialog = screen.getByRole('dialog', { name: 'Delete all your evaluation data?' });
    expect(dialog).toHaveTextContent('the run history for Sample model. It cannot be undone.');
    expect(dialog).toHaveTextContent('The Review page and its findings are not affected.');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(opener).toHaveFocus();
    expect(fake.functions.evalDelete.invoke).not.toHaveBeenCalled();
    fireEvent.click(opener);
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete my evaluation data' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(fake.functions.evalDelete.invoke).toHaveBeenCalledWith({ runId: run.id }, expect.anything());
    expect(await screen.findByText('No questions yet')).toBeVisible();
    expect(screen.getByText('No results yet')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Delete my evaluation data' })).toBeNull();
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Step 1: Write the test questions' })).toHaveFocus());
  });

  it('shows why the data could not be deleted, inside the dialog, and keeps it', async () => {
    const { fake } = await open(finishedState(['pass']));
    fake.functions.evalDelete.invoke.mockRejectedValueOnce(new Error('The data could not be deleted.'));
    press('Delete my evaluation data');
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete my evaluation data' }));
    expect(await within(screen.getByRole('dialog')).findByRole('alert')).toHaveTextContent('The data could not be deleted.');
    expect(rows()).toHaveLength(1);
  });

  it('can be deleted when there are questions but no run yet, and says that only the owner sees the data', async () => {
    await open(ready(2));
    expect(screen.getByText('The questions, answers and results are stored with this review, and only you can see them.')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Delete my evaluation data' })).toBeEnabled();
  });

  it('names every part of the page for a screen reader and leaves no control without a name', async () => {
    await open(finishedState(['pass', 'fail', 'error']));
    expect(screen.getAllByRole('heading', { level: 2 }).map((heading) => heading.textContent)).toEqual([
      'Test the model with real questions', 'Step 1: Write the test questions', 'Step 2: Review the questions', 'Step 3: Run the evaluation', 'Step 4: Results',
    ]);
    expect(screen.getAllByRole('region').map((region) => region.getAttribute('aria-labelledby') ? region.querySelector('h2')?.textContent : region.getAttribute('aria-label'))).toEqual(
      expect.arrayContaining(['Step 1: Write the test questions', 'Step 4: Results']),
    );
    expect(screen.getByRole('navigation', { name: 'Evaluation steps' })).toBeVisible();
    expect(screen.getByRole('table', { name: 'Test questions' })).toBeVisible();
    expect(screen.getByRole('table', { name: 'Evaluation history, newest first' })).toBeVisible();
    expect(screen.getByRole('group', { name: 'Show results' })).toBeVisible();
    expect(screen.getByRole('textbox', { name: /Business context/ })).toBeVisible();
    for (const control of [...screen.getAllByRole('button'), ...screen.getAllByRole('textbox')]) expect(control).toHaveAccessibleName();
    expect(document.querySelectorAll('button:not([type])')).toHaveLength(0);
    expect([...document.querySelectorAll('svg')].every((icon) => icon.getAttribute('aria-hidden') === 'true')).toBe(true);
    expect(screen.getAllByRole('status')).not.toHaveLength(0);
  });
});

describe('coming back to a step that was left running', () => {
  const LOOKING = 'The step you left was still running. Looking for its result…';
  const ids = (count: number) => questions(count).map((item) => item.id);
  const finished = () => screen.findByRole('button', { name: 'Run the evaluation again' });
  /** The state of an evaluation with 20 questions written, which leaves one batch to write. */
  const fourBatches = () => ready(20, { set: { approved: true, source: 'generated', context: '', targetCount: 25, batchesDone: [0, 1, 2, 3] } });
  /** Holds one call of a function until the spec lets it go, and then lets it through to the fake server, as a slow server would. */
  function holdCall(fake: FakeEval, name: 'evalStartRun' | 'evalFinishRun' | 'evalSaveQuestions') {
    const gate = latch();
    const invoke = fake.functions[name].invoke as unknown as ReturnType<typeof vi.fn>;
    const original = invoke.getMockImplementation()! as (...args: unknown[]) => unknown;
    invoke.mockImplementation(async (...args: unknown[]) => {
      await gate.opened;
      return original(...args);
    });
    return { release: () => act(async () => gate.open()) };
  }
  /** Leaves the page while a batch is being written, and comes back to it. */
  async function leaveWhileWriting(state: EvalState = evalState(), start = 'Generate 25 questions', batch = 'Batch 1 of 5') {
    const { fake, props, unmount } = await open(state);
    const held = holdBatches(fake);
    press(start);
    await screen.findByText(batch);
    unmount();
    const view = await comeBack(props);
    return { fake, props, held, view };
  }

  it('waits for the batch that was being written when the page was left, then shows its questions and offers to write the rest', async () => {
    const { fake, props, held } = await leaveWhileWriting();
    expect(await screen.findByText(LOOKING)).toBeVisible();
    for (const name of ['Generate 25 questions', 'Add my own question', 'Import CSV', 'Run evaluation']) expect(screen.getByRole('button', { name })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Stop waiting' })).toBeEnabled();
    expect(screen.getByText('Wait until the step you left has finished, or choose Stop waiting.')).toBeVisible();
    await waitFor(() => expect(props.setBusy).toHaveBeenLastCalledWith('A batch of test questions is still being written.'));
    expect(screen.getByText('No questions yet')).toBeVisible();
    await held.release(0);
    expect(await screen.findByText('The batch you left has finished: the set holds 5 questions. Choose “Generate the remaining questions” to write the rest.')).toBeVisible();
    expect(screen.queryByText(LOOKING)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Stop waiting' })).toBeNull();
    expect(rows()).toHaveLength(5);
    expect(screen.getByRole('button', { name: 'Generate the remaining questions' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Run evaluation' })).toBeEnabled();
    await waitFor(() => expect(props.setBusy).toHaveBeenLastCalledWith(null));
    expect(batchesAsked(fake)).toEqual([0]);
  });

  it('carries on with the remaining batches from the page that came back, and the notice goes away with the next step', async () => {
    const { fake, held } = await leaveWhileWriting();
    await screen.findByText(LOOKING);
    await held.release(0);
    await screen.findByText(/^The batch you left has finished/);
    for (const batch of [1, 2, 3, 4]) await held.release(batch);
    press('Generate the remaining questions');
    expect(screen.queryByText(/^The batch you left has finished/)).toBeNull();
    expect(await screen.findByText('Done: the assistant added 20 questions.')).toBeVisible();
    expect(batchesAsked(fake)).toEqual(ALL_BATCHES);
    expect(rows()).toHaveLength(25);
  });

  it('says that every batch is written when the one that was left was the last', async () => {
    const { held } = await leaveWhileWriting(fourBatches(), 'Generate the remaining questions', 'Batch 5 of 5');
    await screen.findByText(LOOKING);
    await held.release(4);
    expect(await screen.findByText('All 5 batches are written: the set holds 25 questions. Review them in step 2.')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Write a new set of questions' })).toBeEnabled();
  });

  it('shows what the step did without waiting when it ended while the page was away', async () => {
    const { fake, props, unmount } = await open();
    const held = holdBatches(fake);
    press('Generate 25 questions');
    await screen.findByText('Batch 1 of 5');
    unmount();
    await held.release(0);
    await waitFor(() => expect(endedCount(flightOf(run.id)!)).toBe(1));
    await comeBack(props);
    expect(await screen.findByText(/^The batch you left has finished: the set holds 5 questions\./)).toBeVisible();
    expect(screen.queryByText(LOOKING)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Stop waiting' })).toBeNull();
    expect(rows()).toHaveLength(5);
    expect(screen.getByRole('button', { name: 'Generate the remaining questions' })).toBeEnabled();
    expect(batchesAsked(fake)).toEqual([0]);
    expect(fake.functions.evalState.invoke).toHaveBeenCalledTimes(2);
  });

  it('waits for the answers that were being given when the page was left, shows each as it is saved, and offers to carry on', async () => {
    const { fake, props, unmount } = await open(ready(5));
    const held = holdAnswers(fake);
    press('Run evaluation');
    await waitFor(() => expect(fake.inFlight).toBe(2));
    unmount();
    await comeBack(props);
    expect(await screen.findByText(LOOKING)).toBeVisible();
    await waitFor(() => expect(props.setBusy).toHaveBeenLastCalledWith('Test questions are still being answered.'));
    const card = step('Step 3: Run the evaluation');
    expect(within(card).getByText(/did not finish: 0 of 5 questions have an answer\./)).toBeVisible();
    expect(within(card).getByRole('button', { name: 'Continue the evaluation' })).toBeDisabled();
    expect(within(card).getByText('Wait until the step you left has finished, or choose Stop waiting.')).toBeVisible();
    await held.release('q01');
    expect(await within(card).findByText(/did not finish: 1 of 5 questions have an answer\./)).toBeVisible();
    expect(screen.getByText(LOOKING)).toBeVisible();
    await held.release('q02');
    expect(await screen.findByText('The step you left has finished: 2 of 5 questions have an answer. Choose “Continue the evaluation” to answer the rest.')).toBeVisible();
    expect(screen.queryByText(LOOKING)).toBeNull();
    expect(within(card).getByRole('button', { name: 'Continue the evaluation' })).toBeEnabled();
    expect(within(step('Step 4: Results')).getByText(/This run did not finish: 2 of 5 questions have an answer\./)).toBeVisible();
    expect(fake.asked()).toEqual(['q01', 'q02']);
    expect(fake.functions.evalFinishRun.invoke).not.toHaveBeenCalled();
    await waitFor(() => expect(props.setBusy).toHaveBeenLastCalledWith(null));
    await held.release('q03', 'q04', 'q05');
    press('Continue the evaluation');
    await finished();
    expect(fake.asked()).toEqual(ids(5));
    expect(fake.functions.evalStartRun.invoke).toHaveBeenCalledTimes(1);
  });

  it('waits for a run that was being started when the page was left', async () => {
    const { fake, props, unmount } = await open(ready(3));
    const start = holdCall(fake, 'evalStartRun');
    press('Run evaluation');
    await screen.findByText('Reading the model as it is now...');
    unmount();
    await comeBack(props);
    await screen.findByText(LOOKING);
    await start.release();
    expect(await screen.findByText('The step you left has finished: 0 of 3 questions have an answer. Choose “Continue the evaluation” to answer the rest.')).toBeVisible();
    expect(fake.asked()).toEqual([]);
    press('Continue the evaluation');
    await finished();
    expect(fake.asked()).toEqual(ids(3));
    expect(fake.functions.evalStartRun.invoke).toHaveBeenCalledTimes(1);
  });

  it('shows the results of a run whose answers were being scored when the page was left, and asks the shell to read the gate', async () => {
    const refreshGate = vi.fn();
    const { fake, props, unmount } = await open(ready(2), { refreshGate });
    const scoring = holdCall(fake, 'evalFinishRun');
    press('Run evaluation');
    await screen.findByText('Scoring the answers...');
    unmount();
    await comeBack(props);
    await screen.findByText(LOOKING);
    expect(refreshGate).not.toHaveBeenCalled();
    await scoring.release();
    expect(await screen.findByText('The evaluation finished while you were away. The results are in step 4.')).toBeVisible();
    expect(within(step('Step 4: Results')).getAllByRole('button', { name: /Score \d+ %/ })).toHaveLength(2);
    expect(refreshGate).toHaveBeenCalledTimes(1);
  });

  it('waits for a save that was running when the page was left', async () => {
    const stuck = question(2, { status: 'invalid', invalidReason: 'Broken.', ground: undefined });
    const { fake, props, unmount } = await open(ready(0, { questions: [question(1), stuck] }));
    const saving = holdCall(fake, 'evalSaveQuestions');
    fireEvent.click(within(step('Step 2: Review the questions')).getByRole('button', { name: 'Check again' }));
    await screen.findByText('Checking the questions...');
    unmount();
    await comeBack(props);
    await screen.findByText(LOOKING);
    await waitFor(() => expect(props.setBusy).toHaveBeenLastCalledWith('Your changes to the questions are still being saved.'));
    expect(screen.getByRole('navigation', { name: 'Evaluation steps' })).toHaveTextContent('1 ready · 1 need attention');
    await saving.release();
    expect(await screen.findByText('The change you left has been saved.')).toBeVisible();
    expect(screen.getByRole('navigation', { name: 'Evaluation steps' })).toHaveTextContent('2 ready');
    expect(screen.getByRole('navigation', { name: 'Evaluation steps' })).not.toHaveTextContent('need attention');
  });

  it('does not wait, and says nothing, when nothing was running when the page was left', async () => {
    const { props, unmount } = await open(ready(3));
    unmount();
    await comeBack(props);
    expect(screen.queryByText(LOOKING)).toBeNull();
    expect(screen.queryByText(/The step you left/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Stop waiting' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Run evaluation' })).toBeEnabled();
  });

  it('does not wait for a step that was sent more than four minutes ago', async () => {
    const { props, unmount, fake } = await open();
    holdBatches(fake);
    press('Generate 25 questions');
    await screen.findByText('Batch 1 of 5');
    unmount();
    lookingTiming.now = () => Date.now() + 4 * 60_000 + 1;
    await comeBack(props);
    expect(screen.queryByText(LOOKING)).toBeNull();
    expect(screen.queryByText(/The step you left/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Generate 25 questions' })).toBeEnabled();
  });

  it('stops waiting when asked, leaves the page usable, and says that the step may still be running', async () => {
    const { props, held } = await leaveWhileWriting();
    await screen.findByText(LOOKING);
    press('Stop waiting');
    const note = await screen.findByText(/^You stopped waiting\. The step you left may still be running on the server/);
    expect(note).toBeVisible();
    await waitFor(() => expect(note).toHaveFocus());
    expect(screen.queryByText(LOOKING)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Stop waiting' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Generate 25 questions' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Add my own question' })).toBeEnabled();
    await waitFor(() => expect(props.setBusy).toHaveBeenLastCalledWith(null));
    await held.release(0);
    await sleep(30);
    expect(screen.getByText('No questions yet')).toBeVisible();
  });

  it('stops waiting when the page is left again, asks for nothing more, and waits again the next time', async () => {
    const { fake, props, held, view } = await leaveWhileWriting();
    await screen.findByText(LOOKING);
    view.unmount();
    const asked = fake.functions.evalState.invoke.mock.calls.length;
    await sleep(30);
    expect(fake.functions.evalState.invoke).toHaveBeenCalledTimes(asked);
    await comeBack(props);
    expect(await screen.findByText(LOOKING)).toBeVisible();
    await held.release(0);
    expect(await screen.findByText(/^The batch you left has finished/)).toBeVisible();
    expect(batchesAsked(fake)).toEqual([0]);
  });

  it('says that nothing was saved when the step that was left running failed', async () => {
    const { fake, props, unmount } = await open();
    const failing = latch();
    fake.functions.evalGenerate.invoke.mockImplementation(async () => {
      await failing.opened;
      throw new Error('UserThrown: The Foundry agent is busy.');
    });
    press('Generate 25 questions');
    await screen.findByText('Batch 1 of 5');
    unmount();
    await comeBack(props);
    await screen.findByText(LOOKING);
    await act(async () => failing.open());
    expect(await screen.findByText('Nothing new was saved by the step you left. You can try it again.')).toBeVisible();
    expect(screen.queryByText(LOOKING)).toBeNull();
    expect(screen.getByRole('button', { name: 'Generate 25 questions' })).toBeEnabled();
  });

  it('keeps looking when the step that was left lost its connection, until the server has finished it', async () => {
    const { fake, props, unmount } = await open();
    const original = fake.functions.evalGenerate.invoke.getMockImplementation()!;
    const dropping = latch();
    fake.functions.evalGenerate.invoke.mockImplementationOnce(async () => {
      await dropping.opened;
      throw new TypeError('Failed to fetch');
    });
    press('Generate 25 questions');
    await screen.findByText('Batch 1 of 5');
    unmount();
    await comeBack(props);
    await screen.findByText(LOOKING);
    await act(async () => dropping.open());
    const asked = fake.functions.evalState.invoke.mock.calls.length;
    await waitFor(() => expect(fake.functions.evalState.invoke.mock.calls.length).toBeGreaterThan(asked + 2));
    expect(screen.getByText(LOOKING)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Generate 25 questions' })).toBeDisabled();
    await original({ runId: run.id, batch: 0, businessContext: '', userToken: 'server' });
    expect(await screen.findByText(/^The batch you left has finished: the set holds 5 questions\./)).toBeVisible();
    expect(screen.queryByText(LOOKING)).toBeNull();
    expect(rows()).toHaveLength(5);
  });

  it('stops waiting when the time for the step is over, and says that it did', async () => {
    lookingTiming.forMs = 600;
    const { props } = await leaveWhileWriting();
    await screen.findByText(LOOKING);
    expect(await screen.findByText(/is taking longer than expected, so the page stopped waiting/)).toBeVisible();
    expect(screen.queryByText(LOOKING)).toBeNull();
    expect(screen.getByRole('button', { name: 'Generate 25 questions' })).toBeEnabled();
    await waitFor(() => expect(props.setBusy).toHaveBeenLastCalledWith(null));
  });

  it('reports a session that ended while the page waited, with the way back', async () => {
    const { fake, held } = await leaveWhileWriting();
    await screen.findByText(LOOKING);
    fake.functions.evalState.invoke.mockRejectedValue(unauthorized());
    await held.release(0);
    const card = step('Step 1: Write the test questions');
    expect(await within(card).findByRole('alert')).toHaveTextContent(SESSION_ENDED);
    expect(within(card).getByRole('button', { name: 'Reconnect' })).toBeVisible();
    expect(screen.queryByText(LOOKING)).toBeNull();
    expect(peekInterruptedReview()).toBe(run.id);
    expect(screen.getByRole('button', { name: 'Add my own question' })).toBeEnabled();
  });

  it('tells a screen reader that it is waiting, in the status line that the page keeps for such messages', async () => {
    await leaveWhileWriting();
    const line = (await screen.findByText(LOOKING)).closest('[role="status"]');
    expect(line).toHaveAttribute('aria-live', 'polite');
    expect(within(line as HTMLElement).getByRole('button', { name: 'Stop waiting' })).toBeVisible();
  });

  it('asks no question again while it waits for the answers that were being given', async () => {
    const { fake, props, unmount } = await open(ready(3));
    const held = holdAnswers(fake);
    press('Run evaluation');
    await waitFor(() => expect(fake.inFlight).toBe(2));
    unmount();
    await comeBack(props);
    await screen.findByText(LOOKING);
    await sleep(30);
    expect(fake.asked()).toEqual(['q01', 'q02']);
    expect(fake.functions.evalStartRun.invoke).toHaveBeenCalledTimes(1);
    await held.release('q01', 'q02');
    await screen.findByRole('button', { name: 'Continue the evaluation' });
    expect(fake.asked()).toEqual(['q01', 'q02']);
  });
});

describe('keeping what was typed when the page is left', () => {
  const box = () => screen.getByRole('textbox', { name: /Business context/ });

  it('uses the latest shared context after a saved draft is changed on Improve', async () => {
    const { fake, props, unmount } = await open();
    fireEvent.change(box(), { target: { value: 'Original business context' } });
    press('Save context for both pages');
    await screen.findByText('Business context saved for both Evaluate and Improve.');
    unmount();
    fake.state.sharedContext = 'Updated on Improve';
    fake.improveContext.business = 'Updated on Improve';
    await comeBack(props);
    expect(box()).toHaveValue('Updated on Improve');
  });

  it('keeps edits typed while saving an earlier context', async () => {
    const { fake, props, unmount } = await open();
    const gate = latch<void>();
    const original = fake.functions.improveSaveContext.invoke.getMockImplementation()!;
    fake.functions.improveSaveContext.invoke.mockImplementation(async (input) => {
      await gate.opened;
      return original(input);
    });
    fireEvent.change(box(), { target: { value: 'First draft' } });
    press('Save context for both pages');
    await waitFor(() => expect(fake.functions.improveSaveContext.invoke).toHaveBeenCalled());
    fireEvent.change(box(), { target: { value: 'Newer unsaved edit' } });
    await act(async () => gate.open());
    await waitFor(() => expect(fake.state.sharedContext).toBe('First draft'));
    expect(box()).toHaveValue('Newer unsaved edit');
    unmount();
    await comeBack(props);
    expect(box()).toHaveValue('Newer unsaved edit');
  });

  it('keeps the business context that was typed for the page that comes back, and counts it again', async () => {
    const { props, unmount } = await open();
    fireEvent.change(box(), { target: { value: 'A retailer. Fiscal year starts in July.' } });
    unmount();
    await comeBack(props);
    expect(box()).toHaveValue('A retailer. Fiscal year starts in July.');
    expect(screen.getByText('39 / 2000')).toBeVisible();
  });

  it('prefers what was typed to what the server holds, and shows what the server holds when nothing was typed', async () => {
    const saved = ready(2, { set: { approved: true, source: 'generated', context: 'Saved context', targetCount: 25, batchesDone: ALL_BATCHES } });
    const { props, unmount } = await open(saved);
    expect(box()).toHaveValue('Saved context');
    unmount();
    const back = await comeBack(props);
    expect(box()).toHaveValue('Saved context');
    fireEvent.change(box(), { target: { value: 'Typed since.' } });
    back.unmount();
    await comeBack(props);
    expect(box()).toHaveValue('Typed since.');
  });

  it('keeps a context that was cleared, rather than bringing the saved one back', async () => {
    const saved = ready(2, { set: { approved: true, source: 'generated', context: 'Saved context', targetCount: 25, batchesDone: ALL_BATCHES } });
    const { props, unmount } = await open(saved);
    fireEvent.change(box(), { target: { value: '' } });
    unmount();
    await comeBack(props);
    expect(box()).toHaveValue('');
  });

  it('sends the context that was kept with the questions it writes', async () => {
    const { fake, props, unmount } = await open();
    fireEvent.change(box(), { target: { value: 'Sales model for a retailer.' } });
    unmount();
    await comeBack(props);
    press('Generate 25 questions');
    await screen.findByText('Done: the assistant added 25 questions.');
    expect(fake.functions.evalGenerate.invoke.mock.calls.every(([input]) => input.businessContext === 'Sales model for a retailer.')).toBe(true);
  });

  it('starts from nothing for another model, and does not bring the text back to the first one', async () => {
    const { props, unmount } = await open();
    fireEvent.change(box(), { target: { value: 'Typed for the first model.' } });
    unmount();
    const other = await comeBack(props, { run: { ...run, id: 'run-2', displayName: 'Another model' } });
    expect(box()).toHaveValue('');
    other.unmount();
    await comeBack(props);
    expect(box()).toHaveValue('');
  });
});

describe('keeping the shell’s evaluation gate up to date', () => {
  it('asks the shell to read the gate again when a run finishes, and only then', async () => {
    const refreshGate = vi.fn();
    const { fake } = await open(ready(2), { refreshGate });
    const held = holdAnswers(fake);
    press('Run evaluation');
    await waitFor(() => expect(fake.inFlight).toBe(2));
    expect(refreshGate).not.toHaveBeenCalled();
    await held.release('q01', 'q02');
    await screen.findByRole('button', { name: 'Run the evaluation again' });
    expect(refreshGate).toHaveBeenCalledTimes(1);
  });

  it('does not ask while the gate stays what it was: writing, saving, and a run that is stopped', async () => {
    const refreshGate = vi.fn();
    const stuck = question(6, { status: 'invalid', invalidReason: 'Broken.', ground: undefined });
    const { fake } = await open(ready(0, { questions: [...questions(5), stuck] }), { refreshGate });
    fireEvent.click(within(step('Step 2: Review the questions')).getByRole('button', { name: 'Check again' }));
    await screen.findByText('6 questions saved.');
    const held = holdAnswers(fake);
    press('Run evaluation');
    await waitFor(() => expect(fake.inFlight).toBe(2));
    press('Stop after the current questions');
    await held.release('q01', 'q02');
    await screen.findByRole('button', { name: 'Continue the evaluation' });
    expect(refreshGate).not.toHaveBeenCalled();
  });

  it('asks the shell to read the gate again after the evaluation data was deleted', async () => {
    const refreshGate = vi.fn();
    await open(finishedState(['pass', 'fail']), { refreshGate });
    expect(refreshGate).not.toHaveBeenCalled();
    press('Delete my evaluation data');
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete my evaluation data' }));
    expect(await screen.findByText('No questions yet')).toBeVisible();
    expect(refreshGate).toHaveBeenCalledTimes(1);
  });

  it('asks the shell to read the gate again when the page opens on an evaluation of a model that has changed since', async () => {
    const refreshGate = vi.fn();
    const state = finishedState(['pass', 'fail'], { gate: { state: 'stale', threshold: 0.8, score: 0.5, runId: 'ev-1', ackRequired: true, acknowledged: false } });
    await open(state, { refreshGate });
    expect(refreshGate).toHaveBeenCalledTimes(1);
  });

  it('does not ask when the page opens on an evaluation that is up to date, or on none', async () => {
    const refreshGate = vi.fn();
    const { unmount } = await open(finishedState(['pass', 'pass', 'pass', 'pass', 'fail']), { refreshGate });
    unmount();
    await open(evalState(), { refreshGate });
    expect(refreshGate).not.toHaveBeenCalled();
  });

  it('does not load the evaluation again when the shell hands the page another way to read the gate', async () => {
    const { fake, props, rerender } = await open(ready(2), { refreshGate: vi.fn() });
    const later = vi.fn();
    rerender(<EvaluatePage {...props} refreshGate={later} />);
    await sleep(20);
    expect(fake.functions.evalState.invoke).toHaveBeenCalledTimes(1);
    press('Run evaluation');
    await finishedRun();
    expect(later).toHaveBeenCalledTimes(1);
  });

  it('works in a shell that has no way to read the gate again', async () => {
    const { fake } = await open(ready(2), { refreshGate: undefined });
    press('Run evaluation');
    await finishedRun();
    expect(fake.asked()).toEqual(['q01', 'q02']);
  });
});

import { StrictMode } from 'react';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ImprovePage from '@/ImprovePage';
import { forgetAllDrafts } from '@/improve/context-draft';
import { forgetAllProposals, leftProposal, PROPOSAL_WAIT_MS, startedProposal, type InFlight } from '@/improve/in-flight';
import { improveTiming } from '@/improve/timing';
import { useImprove } from '@/improve/use-improve';
import { peekInterruptedReview, reloadApp, SESSION_ENDED } from '@/session-recovery';
import { PARALLEL_KEY } from '@/review-schedule';
import {
  RUN, SCRIPTS, SUGGESTION, WORKSPACE_ID, MODEL_ID, MADE_AGAIN, backup, change, createBackend, draftProposal, operation, pageProps, planItem, proposal, reviewProposal, statePayload, type Backend, type ProposalPayload, type StatePayload,
} from '@/test/fixtures-improve';
import type { PageProps } from '@/page-contracts';

// The page asks for the plan again with waits of seconds when the server does not answer: here the waits are nothing, so that a spec does not sleep.
vi.mock('@/session-recovery', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/session-recovery')>()), reloadApp: vi.fn(), READ_PAUSES_MS: [0, 0] }));

const unauthorized = () => Object.assign(new Error('HTTP Error 401'), { status: 401 });
/** What the server says when the model deployment turns a proposal away for lack of tokens (functions/src/foundry.ts). */
const RATE_LIMIT_TEXT = 'The model deployment is out of capacity for the moment (rate limit exceeded). Completed results are saved; run the check again in a minute. If it keeps happening, the owner of the app can raise the capacity of the model deployment (see "Model quota" in the README).';
const timedOut = () => new Error('Request timed out after 245000ms');
const blockedProposal = (): ProposalPayload => proposal({
  id: 'p-blocked', itemId: 'i18', title: 'Change a data source', risk: 'blocked', summary: 'Points a table at another source.',
  ops: [{ path: 'definition/tables/Sales.tmdl', kind: 'partition', risk: 'blocked', object: 'Sales', note: 'Changes where the data comes from' }],
});
const staleProposal = (): ProposalPayload => proposal({ id: 'p-stale', itemId: 'i19', title: 'Describe the date table', stale: true });
/** What the server says when two chosen proposals change the same lines (the hint at the end differs for apply and for export). */
const OVERLAP = '"Rename 2 columns" cannot be combined with the proposals chosen before it: it changes lines that they also change after "Describe 4 measures" (the lines it expects are no longer there)';
const linked = (state: StatePayload): StatePayload => ({ ...state, plan: state.plan.map((item) => ({ ...item, ...(state.proposals.some((entry) => entry.itemId === item.itemId) ? { proposalId: state.proposals.find((entry) => entry.itemId === item.itemId)!.id } : {}) })) });
const withProposals = (...entries: ProposalPayload[]) => linked(statePayload({ proposals: entries }));
type Result = PageProps['results'][number];
const PASSING: Result = { itemId: 'i01', status: 'pass', headline: 'Fine', evidence: '', recommendation: '', fixable: false };
/** What the server leaves in the review for a check that a change from the Improve page made out of date, until the check runs again. */
const OUT_OF_DATE: Result = {
  itemId: 'i16', status: 'error', headline: 'The model changed. Run this check again.', fixable: false, recommendation: '',
  evidence: 'The model was changed from the Improve page after this check ran, so its result no longer describes the model.',
};

/** A promise that the test settles, to hold a server call at a chosen moment. */
function hold() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

/** The first argument of every call of a mock, in order. */
const calls = (mock: ReturnType<typeof vi.fn>) => mock.mock.calls.map(([value]) => value);
/** The values reported so far, waited for: they are sent by effects, which can run just after what the user sees changes. */
const eventually = (mock: ReturnType<typeof vi.fn>, expected: unknown[]) => waitFor(() => expect(calls(mock)).toEqual(expected));
/** Lets every effect run, and every wait of the page pass, before something is asserted about what did not happen. */
const settled = (ms = 20) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });

type Setup = { backend: Backend; props: ReturnType<typeof pageProps>; view: ReturnType<typeof render> };
function setup(initial: Partial<StatePayload> = {}, overrides: Partial<PageProps> = {}, tune: (backend: Backend) => void = () => undefined): Setup {
  const backend = createBackend(initial);
  tune(backend);
  const props = pageProps(backend, overrides);
  return { backend, props, view: render(<ImprovePage {...props} />) };
}
async function ready(initial: Partial<StatePayload> = {}, overrides: Partial<PageProps> = {}, tune?: (backend: Backend) => void) {
  const made = setup(initial, overrides, tune);
  await screen.findByRole('heading', { name: 'Plan' });
  return made;
}
const article = (name: string) => within(screen.getByRole('article', { name }));
const bar = () => within(screen.getByRole('region', { name: 'Apply' }));
/** The Apply bar of an operation that starts from somewhere else (a backup): it only appears once the operation has started. */
const barOnceStarted = async () => within(await screen.findByRole('region', { name: 'Apply' }));
const click = (name: string | RegExp, scope: { getByRole: typeof screen.getByRole } = screen) => fireEvent.click(scope.getByRole('button', { name }));
const typeName = (value: string) => fireEvent.change(within(screen.getByRole('dialog')).getByRole('textbox', { name: /type the name of the model/i }), { target: { value } });

const downloads: { blob: Blob; name: string }[] = [];
const readBlob = (blob: Blob) => new Promise<string>((resolve) => { const reader = new FileReader(); reader.onload = () => resolve(String(reader.result)); reader.readAsText(blob); });
const original = { pollMs: improveTiming.pollMs, retryMs: improveTiming.retryMs, recoverMs: improveTiming.recoverMs, slowLoadMs: improveTiming.slowLoadMs, throttleMs: improveTiming.throttleMs };

beforeEach(() => {
  improveTiming.pollMs = 1;
  improveTiming.retryMs = 1;
  improveTiming.recoverMs = 1;
  improveTiming.throttleMs = 1;
  // One step at a time unless a spec says otherwise: "Propose all quick wins" then asks for one proposal after another.
  localStorage.setItem(PARALLEL_KEY, '1');
  forgetAllProposals();
  forgetAllDrafts();
  downloads.length = 0;
  let current: Blob | undefined;
  Object.defineProperty(URL, 'createObjectURL', { configurable: true, writable: true, value: vi.fn((blob: Blob) => { current = blob; return 'blob:test'; }) });
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, writable: true, value: vi.fn() });
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function click(this: HTMLAnchorElement) {
    if (current) downloads.push({ blob: current, name: this.download });
  });
  vi.mocked(reloadApp).mockClear();
  sessionStorage.clear();
});
afterEach(() => {
  cleanup();
  localStorage.removeItem(PARALLEL_KEY);
  improveTiming.pollMs = original.pollMs;
  improveTiming.retryMs = original.retryMs;
  improveTiming.recoverMs = original.recoverMs;
  improveTiming.slowLoadMs = original.slowLoadMs;
  improveTiming.throttleMs = original.throttleMs;
  forgetAllProposals();
  forgetAllDrafts();
  vi.restoreAllMocks();
});

describe('opening the page', () => {
  it('shows a loading state, then the header, the steps and the cards of the page', async () => {
    const { backend } = setup();
    expect(screen.getByText('Loading the improvement plan...')).toBeVisible();
    expect(screen.queryByRole('heading', { name: 'Plan' })).toBeNull();
    await screen.findByRole('heading', { name: 'Plan' });
    expect(backend.functions.improveState.invoke).toHaveBeenCalledWith({ runId: 'run-1' }, { timeoutMs: 90_000 });
    for (const name of ['Improve the model', 'Tell the agent about your model', 'Plan', 'Review the proposals', 'Apply', 'Backups', 'After a change outside this page', 'Change log']) {
      if (name === 'Apply') expect(screen.queryByRole('region', { name })).toBeNull();
      else expect(screen.getByRole('heading', { name }), name).toBeVisible();
    }
    expect(screen.queryByText('Loading the improvement plan...')).toBeNull();
  });

  it('says in two sentences what the page does and that nothing is written without approval and a backup', async () => {
    await ready();
    const header = screen.getByRole('region', { name: 'Improve the model' });
    expect(header).toHaveTextContent('The agent proposes changes on a copy of your model, and nothing is written to the model without your approval and a backup.');
    expect(header).toHaveTextContent('Approved changes go to your pipeline (CI/CD) or, if your administrator enabled it, straight to the model.');
  });

  it('explains the three routes and where the backup is kept in a disclosure that opens and closes', async () => {
    await ready({ git: { connected: true, label: 'main' } });
    const toggle = screen.getByRole('button', { name: 'How your changes are protected' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByText('Where the backup is kept')).not.toBeVisible();
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    for (const text of ['Your pipeline (CI/CD), recommended.', 'Directly from this app.', 'Fabric Git sync.', 'Where the backup is kept']) expect(screen.getByText(text)).toBeVisible();
    expect(screen.getByText(/This workspace is connected to Git \(main\)/)).toBeVisible();
    expect(screen.getByText(/does not contain the data, permissions, role members or refresh schedules/)).toBeVisible();
    expect(screen.getByText(/The first backup of this review is marked and always kept/)).toBeVisible();
    expect(screen.getByText(/only the most recent backups are kept, so download any you want to keep for good/)).toBeVisible();
    expect(screen.queryByText(/never replaced/)).toBeNull();
    expect(screen.getByText('Right now this is turned on.')).toBeVisible();
    fireEvent.click(toggle);
    expect(screen.getByText('Where the backup is kept')).not.toBeVisible();
  });

  it('tells in that disclosure why direct apply is off when the server says so', async () => {
    await ready({ writes: { enabled: false, reason: 'MODEL_WRITES is disabled for this environment.' } });
    fireEvent.click(screen.getByRole('button', { name: 'How your changes are protected' }));
    expect(screen.getByText('MODEL_WRITES is disabled for this environment.')).toBeVisible();
    expect(screen.queryByText('Right now this is turned on.')).toBeNull();
  });

  it('says in that disclosure that direct apply is off when the server gave no reason', async () => {
    await ready({ writes: { enabled: false, reason: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'How your changes are protected' }));
    expect(screen.getByText('Right now this is turned off.')).toBeVisible();
  });

  it('shows a plain error with a way to try again when the state cannot be loaded, after asking for it again by itself', async () => {
    const { backend } = setup({}, {}, (made) => {
      let attempts = 0;
      made.before = (name) => { if (name === 'improveState' && ++attempts <= 3) throw new Error('The database is busy.'); };
    });
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('The improvement plan could not be loaded. The database is busy.');
    expect(screen.getByRole('heading', { name: 'Improve the model' })).toBeVisible();
    expect(backend.named('improveState')).toHaveLength(3);
    click('Try again');
    expect(await screen.findByRole('heading', { name: 'Plan' })).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(backend.named('improveState')).toHaveLength(4);
  });

  it('asks for the plan again by itself when the server does not answer, says so while it waits, and shows the plan with no error once a try works', async () => {
    const gate = hold();
    const { backend } = setup({}, {}, (made) => {
      let attempts = 0;
      made.before = async (name) => {
        if (name !== 'improveState') return;
        if (++attempts === 1) throw timedOut();
        if (attempts === 2) await gate.promise;
      };
    });
    expect(await screen.findByText('The server is slow to answer. Trying again in a moment (try 2 of 3)...')).toBeVisible();
    expect(screen.getByText('Loading the improvement plan...')).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
    await act(async () => gate.release());
    expect(await screen.findByRole('heading', { name: 'Plan' })).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText(/The server is slow to answer/)).toBeNull();
    expect(backend.named('improveState')).toHaveLength(2);
  });

  it('says, when no try worked, that the database is slow and usually the capacity busy, and that nothing was lost', async () => {
    const { backend } = setup({}, {}, (made) => { made.before = (name) => { if (name === 'improveState') throw new Error('Request timed out after 90000ms'); }; });
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('The improvement plan could not be loaded. Request timed out after 90000ms');
    expect(alert).toHaveTextContent('The database behind this app is slow to answer, usually because the Fabric capacity is busy. Nothing was lost: wait a minute or two and try again.');
    expect(backend.named('improveState')).toHaveLength(3);
    expect(screen.getByRole('button', { name: 'Try again' })).toBeVisible();
  });

  it('asks again by itself only when the server did not answer: a lost session is reported at once, and a request the server refused is not blamed on the database', async () => {
    const lost = setup({}, {}, (made) => { made.before = (name) => { if (name === 'improveState') throw unauthorized(); }; });
    expect(await screen.findByRole('alert')).toHaveTextContent(SESSION_ENDED);
    expect(lost.backend.named('improveState')).toHaveLength(1);
    expect(screen.getByRole('alert')).not.toHaveTextContent('slow to answer');
    cleanup();

    const refused = setup({}, {}, (made) => { made.before = (name) => { if (name === 'improveState') throw new Error('Load the semantic model successfully before running checks.'); }; });
    expect(await screen.findByRole('alert')).toHaveTextContent('The improvement plan could not be loaded. Load the semantic model successfully before running checks.');
    expect(screen.getByRole('alert')).not.toHaveTextContent('slow to answer');
    expect(refused.backend.named('improveState')).toHaveLength(1);
  });

  it('says that the plan is slow to load once it has taken a while, keeps waiting, and says nothing more when it arrives', async () => {
    improveTiming.slowLoadMs = 5;
    const gate = hold();
    setup({}, {}, (made) => { made.before = async (name) => { if (name === 'improveState') await gate.promise; }; });
    expect(await screen.findByText(/This is taking longer than usual\. The database behind the app is slow to answer, usually because the Fabric capacity is busy\. The page keeps waiting\./)).toBeVisible();
    expect(screen.getByText('Loading the improvement plan...')).toBeVisible();
    await act(async () => gate.release());
    expect(await screen.findByRole('heading', { name: 'Plan' })).toBeVisible();
    expect(screen.queryByText(/This is taking longer than usual/)).toBeNull();
  });

  it('shows a lost session when the plan is loaded, remembers the review, and offers to reconnect', async () => {
    setup({}, {}, (made) => { made.before = (name) => { if (name === 'improveState') throw unauthorized(); }; });
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(`The improvement plan could not be loaded. ${SESSION_ENDED}`);
    expect(alert).not.toHaveTextContent('HTTP Error 401');
    expect(peekInterruptedReview()).toBe('run-1');
    click('Reconnect', within(alert));
    expect(reloadApp).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Try again' })).toBeVisible();
  });

  it('refuses a malformed answer with the project\'s plain error instead of showing half a page', async () => {
    const { backend } = setup();
    backend.functions.improveState.invoke.mockResolvedValue({ state: { ...statePayload(), plan: [{ itemId: 'i1' }] } });
    cleanup();
    render(<ImprovePage {...pageProps(backend)} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('The improvement plan could not be loaded. The server returned an invalid');
    expect(screen.queryByRole('heading', { name: 'Plan' })).toBeNull();
  });

  it('works under React strict mode, which runs every effect twice', async () => {
    const backend = createBackend(withProposals(proposal()));
    render(<StrictMode><ImprovePage {...pageProps(backend)} /></StrictMode>);
    expect(await screen.findByRole('heading', { name: 'Plan' })).toBeVisible();
    click('Propose: Columns have clear names');
    await screen.findByText(/A proposal for "Columns have clear names" is ready below\./);
    expect(backend.named('improvePropose')).toHaveLength(1);
    expect(screen.getByRole('article', { name: 'Describe 4 measures' })).toBeVisible();
  });

  it('reads an answer that Rayfin hands over as a JSON string', async () => {
    const { backend } = setup({}, {}, (made) => { made.after.improveState = (answer) => JSON.stringify(answer); });
    expect(await screen.findByRole('heading', { name: 'Plan' })).toBeVisible();
    expect(typeof await backend.functions.improveState.invoke.mock.results[0].value).toBe('string');
    expect(screen.getByRole('button', { name: 'Propose: Measures have descriptions' })).toBeEnabled();
  });
});

describe('step 1: telling the agent about the model', () => {
  it('starts open when nothing was saved, with the options of the saved context chosen and a counter on the text', async () => {
    await ready({ context: { consumption: 'conversational', stability: 'changing', business: '' } });
    expect(screen.getByRole('button', { name: /Edit answers/ })).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('radio', { name: /With conversational Copilot/ })).toBeChecked();
    expect(screen.getByRole('radio', { name: /Still changing/ })).toBeChecked();
    expect(screen.getByRole('radio', { name: /In reports and dashboards/ })).not.toBeChecked();
    expect(screen.getByRole('textbox', { name: /What is the model for/ })).toHaveValue('');
    expect(screen.getByText('0 / 2,000')).toBeVisible();
    expect(screen.getByText(/For example: Sales and margin for our retail stores/)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Save answers' })).toBeDisabled();
  });

  it('starts folded, with a summary, when answers were saved, and opens on request', async () => {
    await ready({ context: { consumption: 'reports', stability: 'stable', business: 'Retail sales.' } });
    const toggle = screen.getByRole('button', { name: /Edit answers/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByText(/Saved: in reports and dashboards, stable\./)).toBeVisible();
    expect(screen.getByRole('textbox', { name: /What is the model for/, hidden: true })).not.toBeVisible();
    fireEvent.click(toggle);
    expect(screen.getByRole('textbox', { name: /What is the model for/ })).toHaveValue('Retail sales.');
  });

  it('saves the answers with the button, sends them as JSON, shows what was saved and keeps the text in the form', async () => {
    const { backend } = await ready();
    fireEvent.click(screen.getByRole('radio', { name: /In reports and dashboards/ }));
    fireEvent.click(screen.getByRole('radio', { name: /^Stable/ }));
    fireEvent.change(screen.getByRole('textbox', { name: /What is the model for/ }), { target: { value: 'Retail sales for the finance team.' } });
    expect(screen.getByText('34 / 2,000')).toBeVisible();
    expect(screen.getByText('You have changes that are not saved yet.')).toBeVisible();
    click('Save answers');
    expect(await screen.findByText('Your answers were saved. The agent uses them for the next proposals.')).toBeVisible();
    const [call] = backend.functions.improveSaveContext.invoke.mock.calls;
    expect(call[0].runId).toBe('run-1');
    expect(JSON.parse(call[0].contextJson)).toEqual({ consumption: 'reports', stability: 'stable', business: 'Retail sales for the finance team.' });
    expect(call[1]).toEqual({ timeoutMs: 100_000 });
    expect(screen.getByRole('textbox', { name: /What is the model for/ })).toHaveValue('Retail sales for the finance team.');
    expect(screen.getByRole('button', { name: 'Save answers' })).toBeDisabled();
  });

  it('sends the answers as contextJson and as nothing else, because the runtime reads a parameter named context as its own Fabric context', async () => {
    const { backend } = await ready();
    fireEvent.change(screen.getByRole('textbox', { name: /What is the model for/ }), { target: { value: 'Retail.' } });
    click('Save answers');
    expect(await screen.findByText('Your answers were saved. The agent uses them for the next proposals.')).toBeVisible();
    const [saved, ...others] = backend.named('improveSaveContext');
    expect(others).toHaveLength(0);
    expect(Object.keys(saved.input).sort()).toEqual(['contextJson', 'runId']);
    expect(typeof saved.input.contextJson).toBe('string');
    expect(JSON.parse(saved.input.contextJson as string)).toEqual({ consumption: 'both', stability: 'unknown', business: 'Retail.' });
    expect(backend.state.context.business).toBe('Retail.');
  });

  it('limits the text to 2,000 characters and shows a failure to save next to the form', async () => {
    await ready({}, {}, (backend) => { backend.before = (name) => { if (name === 'improveSaveContext') throw new Error('Your answers could not be saved.'); }; });
    expect(screen.getByRole('textbox', { name: /What is the model for/ })).toHaveAttribute('maxlength', '2000');
    fireEvent.change(screen.getByRole('textbox', { name: /What is the model for/ }), { target: { value: 'Retail.' } });
    click('Save answers');
    expect(await screen.findByRole('alert')).toHaveTextContent('Your answers could not be saved.');
    expect(screen.getByRole('textbox', { name: /What is the model for/ })).toHaveValue('Retail.');
  });
});

describe('step 1: suggesting the business context from the model', () => {
  const SUGGEST = 'Suggest context from model';
  const REGION = { name: 'Suggested business context' };
  const READING = 'Reading the model to suggest business context...';
  const business = (hidden = false) => screen.getByRole('textbox', { name: /What is the model for/, hidden });
  const holding = (gate: ReturnType<typeof hold>) => (made: Backend) => { made.before = async (name) => { if (name === 'evalSuggestContext') await gate.promise; }; };
  const savedBusiness = (backend: Backend) => JSON.parse(backend.named('improveSaveContext')[0].input.contextJson as string) as { consumption: string; stability: string; business: string };

  it('reads the model with the user\'s token while it says so and keeps every other action off, then shows what it found, with the evidence and what is not known', async () => {
    const gate = hold();
    const { backend, props } = await ready({}, {}, holding(gate));
    fireEvent.change(business(), { target: { value: 'Retail.' } });
    expect(screen.getByRole('button', { name: 'Save answers' })).toBeEnabled();
    click(SUGGEST);
    expect(await screen.findByText(READING)).toBeVisible();
    for (const control of [
      screen.getByRole('button', { name: SUGGEST }), screen.getByRole('button', { name: 'Save answers' }), screen.getByRole('button', { name: 'Propose: Measures have descriptions' }),
      screen.getByRole('button', { name: 'Propose all quick wins' }), screen.getByRole('button', { name: 'Create a backup now' }), screen.getByRole('button', { name: 'Reload the model' }),
    ]) expect(control).toBeDisabled();
    expect(screen.queryByRole('region', REGION)).toBeNull();
    await act(async () => gate.release());
    const card = await screen.findByRole('region', REGION);
    expect(screen.queryByText(READING)).toBeNull();
    expect(within(card).getByRole('heading', { name: 'Suggested context — review before using' })).toBeVisible();
    expect(card).toHaveTextContent(SUGGESTION.context);
    expect(within(card).getByText('Model evidence')).toBeVisible();
    expect(within(card).getByText('definition/tables/Store.tmdl')).toBeVisible();
    expect(within(card).getByText('table Store')).toBeVisible();
    expect(within(card).getByText('Unknowns to confirm')).toBeVisible();
    expect(within(card).getByText('Is revenue shown with or without VAT?')).toBeVisible();
    expect(screen.getByText('A suggestion for the business context is ready below. Review it before you use it.')).toBeVisible();
    expect(screen.getByRole('button', { name: SUGGEST })).toBeEnabled();
    expect(props.withToken).toHaveBeenCalledExactlyOnceWith({}, expect.any(Function));
    expect(backend.functions.evalSuggestContext.invoke).toHaveBeenCalledExactlyOnceWith({ runId: 'run-1', userToken: expect.stringMatching(/^test-token-\d+$/) }, { timeoutMs: 245_000 });
    expect(document.body.innerHTML).not.toContain('test-token');
    // It is only offered: the text of the form stays as the user wrote it, and nothing is saved.
    expect(business()).toHaveValue('Retail.');
    expect(backend.named('improveSaveContext')).toHaveLength(0);
  });

  it('puts the suggestion into the draft of an empty form, which is then unsaved, and saves it only when the user saves the answers', async () => {
    const { backend } = await ready();
    click(SUGGEST);
    click('Use suggestion as draft', within(await screen.findByRole('region', REGION)));
    expect(business()).toHaveValue(SUGGESTION.context);
    expect(business()).toHaveFocus();
    expect(screen.getByText('You have changes that are not saved yet.')).toBeVisible();
    expect(screen.queryByRole('region', REGION)).toBeNull();
    expect(screen.queryByText(/A suggestion for the business context is ready/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Save answers' })).toBeEnabled();
    expect(backend.named('improveSaveContext')).toHaveLength(0);
    click('Save answers');
    expect(await screen.findByText('Your answers were saved. The agent uses them for the next proposals.')).toBeVisible();
    expect(savedBusiness(backend)).toEqual({ consumption: 'both', stability: 'unknown', business: SUGGESTION.context });
    expect(backend.state.context.business).toBe(SUGGESTION.context);
    expect(screen.getByRole('button', { name: 'Save answers' })).toBeDisabled();
  });

  it('adds it after what the user wrote, with a blank line between, and keeps the other answers of the form', async () => {
    const { backend } = await ready();
    fireEvent.click(screen.getByRole('radio', { name: /In reports and dashboards/ }));
    fireEvent.change(business(), { target: { value: '  Our finance team uses this.  ' } });
    click(SUGGEST);
    const card = within(await screen.findByRole('region', REGION));
    expect(card.queryByRole('button', { name: 'Use suggestion as draft' })).toBeNull();
    click('Add suggestion to my context', card);
    expect(business()).toHaveValue(`Our finance team uses this.\n\n${SUGGESTION.context}`);
    expect(screen.getByRole('radio', { name: /In reports and dashboards/ })).toBeChecked();
    click('Save answers');
    await screen.findByText('Your answers were saved. The agent uses them for the next proposals.');
    expect(savedBusiness(backend)).toEqual({ consumption: 'reports', stability: 'unknown', business: `Our finance team uses this.\n\n${SUGGESTION.context}` });
  });

  it('offers a suggestion only while it fits in the 2,000 characters of the text, and says so when it would not', async () => {
    await ready({}, {}, (made) => { made.suggestion = { ...SUGGESTION, context: 'S'.repeat(300) }; });
    fireEvent.change(business(), { target: { value: 'T'.repeat(1_699) } });
    click(SUGGEST);
    const card = within(await screen.findByRole('region', REGION));
    const add = card.getByRole('button', { name: 'Add suggestion to my context' });
    expect(add).toBeDisabled();
    expect(card.getByText('The suggestion will not fit alongside your text. Edit the context first.')).toBeVisible();
    fireEvent.change(business(), { target: { value: 'T'.repeat(1_698) } });
    expect(add).toBeEnabled();
    expect(card.queryByText(/will not fit/)).toBeNull();
    fireEvent.click(add);
    expect(business()).toHaveValue(`${'T'.repeat(1_698)}\n\n${'S'.repeat(300)}`);
    expect(screen.getByText('2000 / 2,000')).toBeVisible();
  });

  it('shows the plain error next to the form when the agent fails, keeps what the user wrote and frees the other actions', async () => {
    await ready({}, {}, (made) => { made.before = (name) => { if (name === 'evalSuggestContext') throw new Error('The model could not be read.'); }; });
    fireEvent.change(business(), { target: { value: 'My own context.' } });
    click(SUGGEST);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('The model could not be read.');
    expect(within(screen.getByRole('region', { name: 'Tell the agent about your model' })).getByRole('alert')).toBe(alert);
    expect(business()).toHaveValue('My own context.');
    expect(screen.queryByRole('region', REGION)).toBeNull();
    expect(screen.queryByText(READING)).toBeNull();
    expect(screen.getByRole('button', { name: SUGGEST })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Propose all quick wins' })).toBeEnabled();
  });

  it('takes a lost sign-in session like the other calls of the page: it says so, remembers the review and offers to reconnect', async () => {
    await ready({}, {}, (made) => { made.before = (name) => { if (name === 'evalSuggestContext') throw unauthorized(); }; });
    click(SUGGEST);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(SESSION_ENDED);
    expect(alert).not.toHaveTextContent('HTTP Error 401');
    expect(peekInterruptedReview()).toBe('run-1');
    click('Reconnect', within(alert));
    expect(reloadApp).toHaveBeenCalledTimes(1);
  });

  it('replaces an earlier suggestion with the new one, and shows none while it reads the model again', async () => {
    const gate = hold();
    const { backend } = await ready();
    click(SUGGEST);
    expect(within(await screen.findByRole('region', REGION)).getByText(SUGGESTION.context)).toBeVisible();
    holding(gate)(backend);
    backend.suggestion = { ...SUGGESTION, context: 'The model describes manufacturing output.' };
    click(SUGGEST);
    await screen.findByText(READING);
    expect(screen.queryByRole('region', REGION)).toBeNull();
    await act(async () => gate.release());
    expect(within(await screen.findByRole('region', REGION)).getByText('The model describes manufacturing output.')).toBeVisible();
  });

  it('is off, and says why, until the user is signed in; and while the Foundry agents are not ready', async () => {
    const { backend } = await ready({}, { signedIn: false });
    const button = screen.getByRole('button', { name: SUGGEST });
    expect(button).toBeDisabled();
    expect(button).toHaveAccessibleDescription('Finish the Microsoft sign-in above to ask the agent to suggest context.');
    fireEvent.click(button);
    expect(backend.named('evalSuggestContext')).toHaveLength(0);
    cleanup();
    await ready({}, { foundryReady: false });
    expect(screen.getByRole('button', { name: SUGGEST })).toBeDisabled();
    expect(screen.getByRole('button', { name: SUGGEST })).toHaveAccessibleDescription('The Foundry agents are not ready yet, so the agent cannot suggest context. The status at the top of the page says why.');
  });

  it('does not ask for a suggestion when it is called without the sign-in or without the agents', async () => {
    for (const off of [{ signedIn: false }, { foundryReady: false }]) {
      const backend = createBackend();
      const props = pageProps(backend, off);
      const { result, unmount } = renderHook(() => useImprove(props));
      await waitFor(() => expect(result.current.loading).toBe(false));
      let asked: boolean | undefined;
      await act(async () => { asked = await result.current.suggestContext(); });
      expect(asked).toBe(false);
      expect(backend.named('evalSuggestContext')).toHaveLength(0);
      expect(props.withToken).not.toHaveBeenCalled();
      unmount();
    }
  });

  it('keeps the token out of what the page holds, and the suggestion only until it is cleared', async () => {
    const backend = createBackend();
    const props = pageProps(backend);
    const { result } = renderHook(() => useImprove(props));
    await waitFor(() => expect(result.current.loading).toBe(false));
    await act(async () => { await result.current.suggestContext(); });
    expect(result.current.contextSuggestion).toEqual(SUGGESTION);
    expect(JSON.stringify(result.current)).not.toContain('test-token');
    act(() => result.current.clearSuggestion());
    expect(result.current.contextSuggestion).toBeUndefined();
    expect(result.current.notes.suggest).toBeUndefined();
  });

  it('is gone when another model is opened', async () => {
    const backend = createBackend();
    const props = pageProps(backend);
    const { rerender } = render(<ImprovePage {...props} />);
    await screen.findByRole('heading', { name: 'Plan' });
    click(SUGGEST);
    await screen.findByRole('region', REGION);
    rerender(<ImprovePage {...props} run={{ ...RUN, id: 'run-2', displayName: 'Budget model' }} />);
    await screen.findByRole('heading', { name: 'Plan' });
    expect(screen.queryByRole('region', REGION)).toBeNull();
    expect(screen.queryByText(/A suggestion for the business context is ready/)).toBeNull();
  });

  it('does not open the form by itself, when the user folded it away while the agent read the model', async () => {
    const gate = hold();
    await ready({}, {}, holding(gate));
    click(SUGGEST);
    await screen.findByText(READING);
    const toggle = screen.getByRole('button', { name: /Edit answers/ });
    fireEvent.click(toggle);
    await act(async () => gate.release());
    await waitFor(() => expect(screen.queryByText(READING)).toBeNull());
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByRole('region', { ...REGION, hidden: true })).not.toBeVisible();
    fireEvent.click(toggle);
    expect(screen.getByRole('region', REGION)).toBeVisible();
  });

  it('gives the focus back to the button when the agent is done, if the focus was lost while the button was off', async () => {
    const gate = hold();
    await ready({}, {}, holding(gate));
    const button = screen.getByRole('button', { name: SUGGEST });
    button.focus();
    fireEvent.click(button);
    await screen.findByText(READING);
    expect(button).toBeDisabled();
    act(() => button.blur());
    await act(async () => gate.release());
    await screen.findByRole('region', REGION);
    expect(button).toHaveFocus();
  });

  it('leaves the focus where the user has put it while the agent read the model', async () => {
    const gate = hold();
    await ready({}, {}, holding(gate));
    fireEvent.click(screen.getByRole('button', { name: SUGGEST }));
    await screen.findByText(READING);
    business().focus();
    await act(async () => gate.release());
    await screen.findByRole('region', REGION);
    expect(business()).toHaveFocus();
  });
});

describe('step 2: the plan', () => {
  const plan = () => within(screen.getByRole('region', { name: 'Plan' }));
  /** The rows of the findings, group by group, as the page lists them; the legend of the chips has list items too, which are not rows. */
  const rows = () => plan().getAllByRole('region').flatMap((group) => within(group).getAllByRole('listitem'));
  const rowOf = (title: string) => rows().find((row) => within(row).queryByText(title))!;
  const GROUP_TITLES = ['Semantic Model Optimization · 2', 'AI Readiness · 2', 'AI Instructions (Prep for AI > Add AI instructions) · 1', 'Data Agent Configuration · 1'];

  it('groups the findings that need action by the section of the checklist they belong to, in the order of the Review page, each with its full title and its count', async () => {
    await ready();
    expect(plan().getAllByRole('heading', { level: 3 }).map((heading) => heading.textContent)).toEqual(GROUP_TITLES);
    const titles = ['Measures have descriptions', 'Columns have clear names', 'Sensitivity labels are set', 'An owner is documented', 'AI instructions are set', 'The Data Agent has instructions'];
    expect(rows().map((row) => titles.find((title) => within(row).queryByText(title)))).toEqual(titles);
    expect(within(plan().getByRole('region', { name: 'AI Readiness · 2' })).getAllByRole('listitem')).toHaveLength(2);
    expect(plan().getByRole('region', { name: 'Data Agent Configuration · 1' })).not.toHaveTextContent('Measures have descriptions');
  });

  it('no longer groups them by who can act, and says nothing about the routes in the headings', async () => {
    await ready();
    expect(plan().queryByRole('heading', { name: /The app can fix|Process|Data Agent settings|Only in the Power BI service/ })).toBeNull();
    for (const group of plan().getAllByRole('region')) expect(group).not.toHaveTextContent(/The agent proposes them and you review each one|Open the finding to see the steps/);
  });

  it('puts the findings of a check that is in no section of the checklist last, under Other checks', async () => {
    await ready({}, {}, (made) => { made.state.plan.unshift(planItem({ itemId: 'i99', title: 'A check the checklist does not list', route: 'process', proposable: false })); });
    expect(plan().getAllByRole('heading', { level: 3 }).map((heading) => heading.textContent)).toEqual([...GROUP_TITLES, 'Other checks · 1']);
    expect(within(plan().getByRole('region', { name: 'Other checks · 1' })).getByText('A check the checklist does not list')).toBeVisible();
  });

  it('keeps the order of the checks of a section inside its group, whatever order the server lists the findings in', async () => {
    await ready({}, {}, (made) => { made.state.plan.reverse(); });
    expect(plan().getAllByRole('heading', { level: 3 }).map((heading) => heading.textContent)).toEqual(GROUP_TITLES);
    const [first, second] = within(plan().getByRole('region', { name: GROUP_TITLES[0] })).getAllByRole('listitem');
    expect(first).toHaveTextContent('Measures have descriptions');
    expect(second).toHaveTextContent('Columns have clear names');
  });

  it('says on every row who can act on the finding, with a chip next to the verdict', async () => {
    await ready();
    const chips = {
      'Measures have descriptions': 'App can fix', 'Columns have clear names': 'App can fix', 'AI instructions are set': 'You configure in Prep data for AI',
      'The Data Agent has instructions': 'Data Agent setting', 'Sensitivity labels are set': 'Power BI service only', 'An owner is documented': 'Process',
    };
    for (const [title, chip] of Object.entries(chips)) expect(within(rowOf(title)).getByText(chip), title).toBeVisible();
    expect(within(rowOf('Sensitivity labels are set')).getByText('manual').parentElement).toHaveTextContent('Power BI service only');
  });

  it('says "No automatic fix" in place of "App can fix" on a row whose proposal has no change, and keeps the route chip of every other row', async () => {
    const none = proposal({ id: 'p-i16', itemId: 'i16', title: 'Describe measures', risk: 'none', ops: [], files: [], diffHtml: '', noChange: 'Only Power Query can change this.' });
    const outOfDate = proposal({ id: 'p-i17', itemId: 'i17', title: 'Rename columns', risk: 'none', ops: [], files: [], diffHtml: '', noChange: 'Only Power Query can change this.', stale: true });
    await ready(withProposals(none, outOfDate));
    const first = within(rowOf('Measures have descriptions'));
    expect(first.getByText('No automatic fix')).toBeVisible();
    expect(first.queryByText('App can fix')).toBeNull();
    // A result from before the model changed says nothing about the model as it is now.
    expect(within(rowOf('Columns have clear names')).getByText('App can fix')).toBeVisible();
    expect(within(rowOf('AI instructions are set')).getByText('You configure in Prep data for AI')).toBeVisible();
  });

  it('explains who can act on each finding in a disclosure that starts closed, with a chip and a sentence for each of the six routes', async () => {
    await ready();
    const summary = plan().getByText('Who can act on each finding');
    const legend = summary.closest('details')!;
    expect(legend).not.toHaveAttribute('open');
    expect(within(legend).getByText(/Changes to the model definition, such as descriptions, visibility and formats/)).not.toBeVisible();
    const entries = within(legend).getAllByRole('listitem');
    expect(entries).toHaveLength(6);
    ['App can fix', 'You configure in Prep data for AI', 'You configure in Power BI Desktop', 'Data Agent setting', 'Power BI service only', 'Process'].forEach((chip, index) => expect(entries[index], chip).toHaveTextContent(new RegExp(`^${chip}`)));
    fireEvent.click(summary);
    expect(legend).toHaveAttribute('open');
    expect(within(legend).getByText(/Changes to the model definition, such as descriptions, visibility and formats/)).toBeVisible();
    expect(within(legend).getByText(/Synonyms are typed in Power BI Desktop, in the Synonyms box of the Properties pane/)).toBeVisible();
    expect(within(legend).getByText('These cannot be changed from here. Open the finding to see the steps.')).toBeVisible();
    expect(within(legend).getByText('These need a decision or an owner, not a change to the model.')).toBeVisible();
  });

  it('shows for each item its verdict, its title, a showstopper badge when it is critical, and what was found', async () => {
    await ready();
    const group = within(plan().getByRole('region', { name: GROUP_TITLES[0] }));
    const [first, second] = group.getAllByRole('listitem');
    expect(within(first).getByText('warn')).toBeVisible();
    expect(within(first).getByText('Showstopper')).toBeVisible();
    expect(within(first).getByText('Measures have descriptions')).toBeVisible();
    expect(within(first).getByText('4 measures have no description')).toBeVisible();
    expect(within(second).getByText('fail')).toBeVisible();
    expect(within(second).queryByText('Showstopper')).toBeNull();
  });

  it('marks an item that is only strongly recommended in blue and in words, and never as a showstopper', async () => {
    await ready({ plan: [planItem({ itemId: 'i17', title: 'Use a star schema', status: 'fail', headline: 'The model is a snowflake', recommended: true }), planItem({ itemId: 'i22', title: 'Fix data types' })] });
    const group = within(plan().getByRole('region', { name: 'Semantic Model Optimization · 2' }));
    const [star, other] = group.getAllByRole('listitem');
    expect(within(star).getByText('Strongly recommended')).toBeVisible();
    expect(within(star).queryByText('Showstopper')).toBeNull();
    expect(within(other).queryByText(/Strongly recommended|Showstopper/)).toBeNull();
  });

  it('says first which showstoppers fail, wherever the checklist puts them, and says nothing when none of them fails', async () => {
    await ready();
    expect(plan().queryByText(/Start with the/)).toBeNull();
    cleanup();
    await ready({ plan: [planItem({ itemId: 'i57', title: 'Measures return correct results', status: 'fail', critical: true }), planItem({ itemId: 'i17', title: 'Select only relevant fields', status: 'fail', critical: true }), planItem({ itemId: 'i22', title: 'Fix data types' })] });
    expect(plan().getByText('Start with the 2 showstoppers that fail (i57, i17): they are the checks worth getting right before the model is enabled, and they are marked below. Everything else can wait.')).toBeVisible();
    cleanup();
    await ready({ plan: [planItem({ itemId: 'i57', title: 'Measures return correct results', status: 'fail', critical: true }), planItem({ itemId: 'i17', title: 'Select only relevant fields', status: 'warn', critical: true })] });
    expect(plan().getByText('Start with the showstopper that fails (i57): it is a check worth getting right before the model is enabled, and it is marked below. Everything else can wait.')).toBeVisible();
  });

  it('turns the Propose button off, with the reason in words, for an item the agent cannot work on, and offers to open the finding', async () => {
    const { props } = await ready();
    const propose = screen.getByRole('button', { name: 'Propose: Sensitivity labels are set' });
    expect(propose).toBeDisabled();
    expect(propose).toHaveAccessibleDescription('This can only be changed in the Power BI service or in reports. Open the finding to see what to do.');
    expect(screen.getByRole('button', { name: 'Propose: An owner is documented' })).toHaveAccessibleDescription(/needs a decision or a follow-up by people/);
    click('Open the finding: Sensitivity labels are set');
    expect(props.openFinding).toHaveBeenCalledWith('i50');
  });

  it('asks the agent for one proposal, with the review as it is, and shows the new proposal and where to find it', async () => {
    const { backend } = await ready();
    click('Propose: Measures have descriptions');
    expect(await screen.findByText('A proposal for "Measures have descriptions" is ready below.')).toBeVisible();
    expect(backend.functions.improvePropose.invoke).toHaveBeenCalledWith({ runId: 'run-1', itemId: 'i16' }, { timeoutMs: 245_000 });
    expect(screen.getByRole('heading', { name: 'Describe measures for i16' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'View the proposal for Measures have descriptions' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Propose: Measures have descriptions' })).toBeNull();
  });

  it('shows which item the agent is working on and keeps every other button off while it does', async () => {
    const gate = hold();
    await ready({}, {}, (backend) => { backend.before = async (name) => { if (name === 'improvePropose') await gate.promise; }; });
    click('Propose: Measures have descriptions');
    expect(await screen.findByText('Working...')).toBeVisible();
    expect(screen.getByText('The agent is working on "Measures have descriptions". This can take a few minutes...')).toBeVisible();
    for (const button of [screen.getByRole('button', { name: 'Propose: Columns have clear names' }), screen.getByRole('button', { name: 'Propose all quick wins' }), screen.getByRole('button', { name: 'Create a backup now' }), screen.getByRole('button', { name: 'Suggest context from model' })]) expect(button).toBeDisabled();
    await act(async () => gate.release());
    expect(await screen.findByText('A proposal for "Measures have descriptions" is ready below.')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Propose: Columns have clear names' })).toBeEnabled();
  });

  it('works through the quick wins one after another, showing which one it is on, and skips the ones that already have a fresh proposal', async () => {
    const gates = [hold(), hold(), hold()];
    const { backend } = await ready(withProposals(proposal()), {}, (made) => {
      made.before = async (name) => { if (name === 'improvePropose') await gates[made.named('improvePropose').length - 1].promise; };
    });
    expect(screen.getByText('The agent can work through 3 items one after another. You can stop after the current one.')).toBeVisible();
    click('Propose all quick wins');
    expect(await screen.findByText(/Proposal 1 of 3:/)).toBeVisible();
    expect(screen.getByText('Columns have clear names', { selector: 'strong' })).toBeVisible();
    expect(screen.getByRole('progressbar', { name: 'Quick wins done' })).toHaveAttribute('value', '0');
    await act(async () => gates[0].release());
    expect(await screen.findByText(/Proposal 2 of 3:/)).toBeVisible();
    expect(screen.getByRole('progressbar', { name: 'Quick wins done' })).toHaveAttribute('value', '1');
    await act(async () => { gates[1].release(); gates[2].release(); });
    expect(await screen.findByText('3 proposals are ready below.')).toBeVisible();
    expect(backend.named('improvePropose').map((call) => call.input.itemId)).toEqual(['i17', 'i30', 'i40']);
    expect(screen.queryByRole('progressbar', { name: 'Quick wins done' })).toBeNull();
  });

  it('can be told to stop after the current one, and says what was done and what was not started', async () => {
    const first = hold();
    const { backend } = await ready({}, {}, (made) => {
      made.before = async (name) => { if (name === 'improvePropose' && made.named('improvePropose').length === 1) await first.promise; };
    });
    click('Propose all quick wins');
    await screen.findByText(/Proposal 1 of 4:/);
    click('Stop after this one');
    expect(screen.getByRole('button', { name: 'Stopping after this one...' })).toBeDisabled();
    await act(async () => first.release());
    expect(await screen.findByText('1 proposal is ready. Stopped as you asked: the rest were not started.')).toBeVisible();
    expect(backend.named('improvePropose')).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Propose all quick wins' })).toBeEnabled();
  });

  it('stops at the first failure and says which item it was, how many proposals were made before it, and what went wrong', async () => {
    const { backend } = await ready({}, {}, (made) => { made.before = (name, input) => { if (name === 'improvePropose' && input.itemId === 'i17') throw new Error('The agent did not finish in time.'); }; });
    click('Propose all quick wins');
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('1 proposal is ready. Stopped at "Columns have clear names": The agent did not finish in time.');
    expect(backend.named('improvePropose').map((call) => call.input.itemId)).toEqual(['i16', 'i17']);
    expect(screen.getByRole('button', { name: 'Propose: Columns have clear names' })).toBeEnabled();
  });

  describe('with more than one step at the same time on the Review page', () => {
    beforeEach(() => { localStorage.setItem(PARALLEL_KEY, '2'); });

    it('prepares two proposals at the same time, starts the next one as soon as one is ready, and ends with every proposal listed', async () => {
      const gates = [hold(), hold(), hold()];
      const { backend } = await ready(withProposals(proposal()), {}, (made) => {
        made.before = async (name) => { if (name === 'improvePropose') await gates[made.named('improvePropose').length - 1].promise; };
      });
      expect(screen.getByText('The agent can work through 3 items 2 at a time. You can stop after the current ones.')).toBeVisible();
      click('Propose all quick wins');
      await waitFor(() => expect(backend.named('improvePropose')).toHaveLength(2));
      expect(backend.named('improvePropose').map((call) => call.input.itemId)).toEqual(['i17', 'i30']);
      expect(await screen.findByText(/Proposal 2 of 3:/)).toBeVisible();
      expect(screen.getByText(/and 1 more at the same time/)).toBeVisible();
      expect(screen.getByRole('progressbar', { name: 'Quick wins done' })).toHaveAttribute('value', '0');
      expect(screen.getAllByText('Working...')).toHaveLength(2);
      expect(screen.getByRole('button', { name: 'Stop after the current ones' })).toBeEnabled();
      await act(async () => gates[1].release());
      await waitFor(() => expect(backend.named('improvePropose')).toHaveLength(3));
      expect(backend.named('improvePropose').map((call) => call.input.itemId)).toEqual(['i17', 'i30', 'i40']);
      expect(await screen.findByRole('button', { name: 'View the proposal for AI instructions are set' })).toBeEnabled();
      expect(screen.getByRole('progressbar', { name: 'Quick wins done' })).toHaveAttribute('value', '1');
      await act(async () => { gates[0].release(); gates[2].release(); });
      expect(await screen.findByText('3 proposals are ready below.')).toBeVisible();
      for (const title of ['Columns have clear names', 'AI instructions are set', 'The Data Agent has instructions']) expect(screen.getByRole('button', { name: `View the proposal for ${title}` })).toBeEnabled();
      expect(screen.queryByRole('progressbar', { name: 'Quick wins done' })).toBeNull();
    });

    it('does not take the list that an answer carries, because an answer that comes late carries an older list: the list is read again', async () => {
      const { backend } = await ready(withProposals(proposal()), {}, (made) => {
        made.after.improvePropose = (answered) => ({ ...answered, state: { ...answered.state, proposals: [] } });
      });
      click('Propose all quick wins');
      expect(await screen.findByText('3 proposals are ready below.')).toBeVisible();
      expect(backend.named('improveState').length).toBeGreaterThan(1);
      for (const title of ['Columns have clear names', 'AI instructions are set', 'The Data Agent has instructions']) expect(screen.getByRole('button', { name: `View the proposal for ${title}` })).toBeEnabled();
    });

    it('stops starting proposals at the first failure, lets the ones that are being prepared finish and keeps them, and says what went wrong', async () => {
      const slow = hold();
      const { backend } = await ready(withProposals(proposal()), {}, (made) => {
        made.before = async (name, input) => {
          if (name !== 'improvePropose') return;
          if (input.itemId === 'i17') throw new Error('The agent did not finish in time.');
          await slow.promise;
        };
      });
      click('Propose all quick wins');
      await waitFor(() => expect(backend.named('improvePropose')).toHaveLength(2));
      await act(async () => slow.release());
      expect(await screen.findByRole('alert')).toHaveTextContent('1 proposal is ready. Stopped at "Columns have clear names": The agent did not finish in time. If the model deployment is the limit, choose fewer steps at the same time under Checks to run on the Review page');
      expect(backend.named('improvePropose').map((call) => call.input.itemId)).toEqual(['i17', 'i30']);
      expect(screen.getByRole('button', { name: 'View the proposal for AI instructions are set' })).toBeEnabled();
      expect(screen.getByRole('button', { name: 'Propose: Columns have clear names' })).toBeEnabled();
    });

    it('can be told to stop after the current ones: nothing else is started, and what was made is said', async () => {
      const gate = hold();
      const { backend } = await ready({}, {}, (made) => { made.before = async (name) => { if (name === 'improvePropose') await gate.promise; }; });
      expect(screen.getByText('The agent can work through 4 items 2 at a time. You can stop after the current ones.')).toBeVisible();
      click('Propose all quick wins');
      await waitFor(() => expect(backend.named('improvePropose')).toHaveLength(2));
      click('Stop after the current ones');
      expect(screen.getByRole('button', { name: 'Stopping after the current ones...' })).toBeDisabled();
      await act(async () => gate.release());
      expect(await screen.findByText('2 proposals are ready. Stopped as you asked: the rest were not started.')).toBeVisible();
      expect(backend.named('improvePropose')).toHaveLength(2);
      expect(screen.getByRole('button', { name: 'Propose all quick wins' })).toBeEnabled();
    });

    it('stops when the deployment still turns a proposal away at one at a time, and does not suggest fewer steps then', async () => {
      const { backend } = await ready({}, {}, (made) => {
        made.before = (name, input) => { if (name === 'improvePropose' && input.itemId === 'i17') throw new Error(RATE_LIMIT_TEXT); };
      });
      click('Propose all quick wins');
      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent('Stopped at "Columns have clear names": The model deployment is out of capacity for the moment (rate limit exceeded).');
      expect(alert).not.toHaveTextContent('choose fewer steps at the same time');
      expect(backend.named('improvePropose').filter((call) => call.input.itemId === 'i17')).toHaveLength(2);
    });

    it('steps down by one and asks again for the proposal that the model deployment turned away, and says so', async () => {
      localStorage.setItem(PARALLEL_KEY, '3');
      let turnedAway = false;
      const { backend } = await ready({}, {}, (made) => {
        made.before = (name, input) => { if (name === 'improvePropose' && input.itemId === 'i17' && !turnedAway) { turnedAway = true; throw new Error(RATE_LIMIT_TEXT); } };
      });
      click('Propose all quick wins');
      expect(await screen.findByText(/4 proposals are ready below\./)).toBeVisible();
      expect(screen.getByText(/the proposals were prepared 2 at a time instead of 3\. To prepare more at the same time, raise the capacity of the model deployment/)).toBeVisible();
      expect(screen.queryByRole('alert')).toBeNull();
      const asked = backend.named('improvePropose').map((call) => call.input.itemId).sort();
      expect(asked).toEqual(['i16', 'i17', 'i17', 'i30', 'i40']);
      for (const title of ['Measures have descriptions', 'Columns have clear names', 'AI instructions are set', 'The Data Agent has instructions']) expect(screen.getByRole('button', { name: `View the proposal for ${title}` })).toBeEnabled();
    });

    it('asks again, one at a time, for a proposal that was turned away on the last lane that was running', async () => {
      let turnedAway = false;
      const slow = hold();
      const { backend } = await ready({}, {}, (made) => {
        made.before = async (name, input) => {
          if (name !== 'improvePropose' || input.itemId !== 'i17' || turnedAway) return;
          turnedAway = true;
          await slow.promise;
          throw new Error(RATE_LIMIT_TEXT);
        };
      });
      click('Propose all quick wins');
      await waitFor(() => expect(backend.named('improvePropose').length).toBeGreaterThanOrEqual(4));
      await act(async () => slow.release());
      expect(await screen.findByText(/4 proposals are ready below\./)).toBeVisible();
      expect(screen.getByText(/the proposals were prepared one at a time instead of 2/)).toBeVisible();
      expect(backend.named('improvePropose').filter((call) => call.input.itemId === 'i17')).toHaveLength(2);
    });

    it('prepares as many as the Review page runs steps at the same time, and never more than three', async () => {
      localStorage.setItem(PARALLEL_KEY, '4');
      const gate = hold();
      const { backend } = await ready({}, {}, (made) => { made.before = async (name) => { if (name === 'improvePropose') await gate.promise; }; });
      expect(screen.getByText('The agent can work through 4 items 3 at a time. You can stop after the current ones.')).toBeVisible();
      click('Propose all quick wins');
      await waitFor(() => expect(backend.named('improvePropose')).toHaveLength(3));
      await settled();
      expect(backend.named('improvePropose')).toHaveLength(3);
      await act(async () => gate.release());
      expect(await screen.findByText('4 proposals are ready below.')).toBeVisible();
      expect(backend.named('improvePropose')).toHaveLength(4);
    });
  });

  it('turns off Propose and says why when the Foundry agents are not ready', async () => {
    await ready({}, { foundryReady: false });
    expect(screen.getByText(/The Foundry agents are not ready yet, so the agent cannot propose changes/)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Propose: Measures have descriptions' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Propose all quick wins' })).toBeDisabled();
  });

  it('keeps every action off while the shell is busy and says so', async () => {
    await ready({}, { shellBusy: true });
    expect(screen.getByText('The Review page is busy. Actions here are paused until it finishes.')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Propose: Measures have descriptions' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Propose all quick wins' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Create a backup now' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Reload the model' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Suggest context from model' })).toBeDisabled();
  });

  it('says so, and offers the Review page, when no check has a result yet', async () => {
    const { props } = await ready({ plan: [] });
    expect(screen.getByText('No actionable findings yet: run the checks on the Review page.')).toBeVisible();
    click('Open the Review page');
    expect(props.goTo).toHaveBeenCalledWith('review');
    expect(screen.queryByRole('button', { name: 'Propose all quick wins' })).toBeNull();
    expect(screen.queryByText('Who can act on each finding')).toBeNull();
  });

  it('says that nothing needs action when the checks ran and found nothing to do', async () => {
    await ready({ plan: [] }, { results: [PASSING] });
    expect(screen.getByText('Nothing needs action right now: every check passed or does not apply.')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Open the Review page' })).toBeNull();
  });

  describe('when a change from this page made the results of some checks out of date', () => {
    const planRegion = () => within(screen.getByRole('region', { name: 'Plan' }));

    it('says that the checks about the change must be run again, instead of that nothing needs action, and offers the Review page', async () => {
      const { props } = await ready({ plan: [] }, { results: [PASSING, OUT_OF_DATE] });
      expect(planRegion().getByText('The checks that were about your change must be run again on the Review page.')).toBeVisible();
      expect(planRegion().getByText('Their results were about the model as it was before the change.')).toBeVisible();
      expect(screen.queryByText(/Nothing needs action right now/)).toBeNull();
      expect(screen.queryByText(/No actionable findings yet/)).toBeNull();
      expect(planRegion().queryByRole('button', { name: 'Propose all quick wins' })).toBeNull();
      click('Open the Review page', planRegion());
      expect(props.goTo).toHaveBeenCalledTimes(1);
      expect(props.goTo).toHaveBeenCalledWith('review');
    });

    it('says it when every result of the review is out of date, as right after an apply that addressed them all', async () => {
      await ready({ plan: [] }, { results: [OUT_OF_DATE, { ...OUT_OF_DATE, itemId: 'i17' }] });
      expect(planRegion().getByText('The checks that were about your change must be run again on the Review page.')).toBeVisible();
      expect(screen.queryByText(/Nothing needs action right now/)).toBeNull();
    });

    it('does not take another error for it: a check that could not run is not about a change', async () => {
      await ready({ plan: [] }, { results: [PASSING, { ...OUT_OF_DATE, headline: 'The check could not run.', recommendation: '- **Run this check again** with the Re-run button.' }] });
      expect(screen.getByText('Nothing needs action right now: every check passed or does not apply.')).toBeVisible();
      expect(screen.queryByText(/must be run again/)).toBeNull();
      expect(screen.queryByRole('button', { name: 'Open the Review page' })).toBeNull();
    });

    it('does not take that headline for it on a check that passed or failed', async () => {
      await ready({ plan: [] }, { results: [{ ...OUT_OF_DATE, status: 'pass' }, { ...OUT_OF_DATE, itemId: 'i17', status: 'fail' }] });
      expect(screen.getByText('Nothing needs action right now: every check passed or does not apply.')).toBeVisible();
      expect(screen.queryByText(/must be run again/)).toBeNull();
    });

    it('leaves the plan as it is when there is something to propose: the findings that need action are listed, with no such message', async () => {
      await ready({}, { results: [PASSING, OUT_OF_DATE] });
      expect(screen.getByRole('button', { name: 'Propose: Measures have descriptions' })).toBeEnabled();
      expect(screen.queryByText(/must be run again/)).toBeNull();
      expect(screen.queryByText(/Nothing needs action right now/)).toBeNull();
    });

    it('goes away when the checks have run again, as the page is given the new results', async () => {
      const { props, view } = await ready({ plan: [] }, { results: [OUT_OF_DATE] });
      expect(screen.getByText('The checks that were about your change must be run again on the Review page.')).toBeVisible();
      view.rerender(<ImprovePage {...props} results={[{ ...OUT_OF_DATE, status: 'pass', headline: 'Fine' }]} />);
      expect(screen.getByText('Nothing needs action right now: every check passed or does not apply.')).toBeVisible();
      expect(screen.queryByText(/must be run again/)).toBeNull();
    });
  });

  it('shows an item whose proposal is out of date with a Propose again button', async () => {
    const { backend } = await ready(withProposals(proposal({ stale: true })));
    expect(screen.getAllByText('Proposal is out of date').length).toBeGreaterThan(0);
    click('Propose again: Measures have descriptions');
    await waitFor(() => expect(backend.named('improvePropose')).toHaveLength(1));
    expect(await screen.findByText('A proposal for "Measures have descriptions" is ready below.')).toBeVisible();
  });

  it('shows how many items are quick wins, and none when every proposal is fresh', async () => {
    await ready(linked(statePayload({ plan: [planItem()], proposals: [proposal()] })));
    expect(screen.getByText('Every item the agent can work on already has an up-to-date proposal.')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Propose all quick wins' })).toBeDisabled();
  });
});

describe('step 3: reviewing the proposals', () => {
  it('says that nothing is applied yet, explains the three risk labels, and has an empty state', async () => {
    await ready();
    expect(screen.getByText(/Nothing here has been applied/)).toBeVisible();
    const legend = within(screen.getByRole('list', { name: 'What the labels mean' }));
    expect(legend.getByText('Safe')).toBeVisible();
    expect(legend.getByText('Needs review')).toBeVisible();
    expect(legend.getByText('Blocked')).toBeVisible();
    expect(screen.getByText('No proposals yet. Choose Propose on an item above to ask the agent for one.')).toBeVisible();
  });

  it('groups the proposals under the sections of their checks, in the order of the checklist whatever order they were made in, and titles each card with a level 4 heading', async () => {
    const stray = proposal({ id: 'p-stray', itemId: 'i99', title: 'Describe a table that the checklist does not list' });
    await ready(withProposals(stray, draftProposal(), reviewProposal(), proposal()));
    const review = within(screen.getByRole('region', { name: 'Review the proposals' }));
    const AI_INSTRUCTIONS = 'AI Instructions (Prep for AI > Add AI instructions) · 1';
    expect(review.getAllByRole('heading', { level: 3 }).map((heading) => heading.textContent)).toEqual([
      'Reports that use this model', 'Semantic Model Optimization · 2', AI_INSTRUCTIONS, 'Other checks · 1',
    ]);
    const [measures, columns] = within(review.getByRole('region', { name: 'Semantic Model Optimization · 2' })).getAllByRole('article');
    expect(measures).toHaveAccessibleName('Describe 4 measures');
    expect(columns).toHaveAccessibleName('Rename 2 columns');
    expect(within(review.getByRole('region', { name: AI_INSTRUCTIONS })).getByRole('article')).toHaveAccessibleName('Draft the AI instructions');
    expect(within(review.getByRole('region', { name: 'Other checks · 1' })).getByRole('article')).toHaveAccessibleName('Describe a table that the checklist does not list');
    expect(review.getAllByRole('heading', { level: 4 }).map((heading) => heading.textContent)).toEqual([
      'Describe 4 measures', 'Rename 2 columns', 'Draft the AI instructions', 'Describe a table that the checklist does not list',
    ]);
  });

  it('keeps the headings of a draft below the title of its card', async () => {
    await ready(withProposals(draftProposal()));
    const card = article('Draft the AI instructions');
    expect(card.getByRole('heading', { name: 'AI instructions' })).toHaveProperty('tagName', 'H5');
    expect(card.getByRole('heading', { name: 'Steps' })).toHaveProperty('tagName', 'H6');
  });

  it('shows a card per proposal with its risk, its route, its summary, its warnings and each change in words', async () => {
    await ready(withProposals(proposal(), reviewProposal()));
    const safe = article('Describe 4 measures');
    expect(safe.getByText('Safe')).toBeVisible();
    expect(safe.getByText('App can fix')).toBeVisible();
    expect(safe.getByText('Adds a short description to the measures that have none.')).toBeVisible();
    expect(safe.getByText('Finding i16')).toBeVisible();
    const changes = within(safe.getByRole('list', { name: 'Changes' }));
    expect(changes.getAllByRole('listitem')).toHaveLength(2);
    expect(changes.getAllByText('Description')).toHaveLength(2);
    expect(changes.getByText('[Total Sales]')).toBeVisible();
    const review = article('Rename 2 columns');
    expect(review.getByText('Needs review')).toBeVisible();
    expect(within(review.getByRole('list', { name: 'Warnings' })).getByText('Reports that use the old names will show an error until they are updated.')).toBeVisible();
    expect(review.getByText('Rename')).toBeVisible();
    expect(review.getByText('Sales[amt] -> Sales[Amount]')).toBeVisible();
  });

  it('selects a safe proposal by default and leaves a review one off, with the acknowledgement as the label of its checkbox', async () => {
    await ready(withProposals(proposal(), reviewProposal()));
    expect(article('Describe 4 measures').getByRole('checkbox', { name: 'Include this change' })).toBeChecked();
    const review = article('Rename 2 columns').getByRole('checkbox', { name: 'Include this change. I understand this can change numbers or break reports that use these names.' });
    expect(review).not.toBeChecked();
    expect(review).toBeEnabled();
    expect(bar().getByText('1 change selected: 1 safe.')).toBeVisible();
    fireEvent.click(review);
    expect(review).toBeChecked();
    expect(bar().getByText('2 changes selected: 1 safe, 1 needs review.')).toBeVisible();
    fireEvent.click(review);
    expect(bar().getByText('1 change selected: 1 safe.')).toBeVisible();
  });

  it('lets the user unselect a safe proposal, and keeps that choice when the list refreshes', async () => {
    const { backend } = await ready(withProposals(proposal(), reviewProposal({ id: 'p-r2', itemId: 'i21', title: 'Another review change' })));
    const checkbox = article('Describe 4 measures').getByRole('checkbox', { name: 'Include this change' });
    fireEvent.click(checkbox);
    expect(checkbox).not.toBeChecked();
    expect(screen.queryByRole('region', { name: 'Apply' })).toBeNull();
    expect(screen.getByText('Select the changes you want to export or apply, and the Apply bar appears.')).toBeVisible();
    click('Propose: Columns have clear names');
    await screen.findByText(/A proposal for "Columns have clear names" is ready below\./);
    expect(backend.named('improvePropose')).toHaveLength(1);
    expect(article('Describe 4 measures').getByRole('checkbox', { name: 'Include this change' })).not.toBeChecked();
  });

  it('shows a blocked proposal with its checkbox off, never selectable, and the reason', async () => {
    await ready(withProposals(blockedProposal()));
    const card = article('Change a data source');
    expect(card.getByText('Blocked')).toBeVisible();
    const checkbox = card.getByRole('checkbox', { name: 'Include this change' });
    expect(checkbox).toBeDisabled();
    expect(checkbox).not.toBeChecked();
    expect(checkbox).toHaveAccessibleDescription(/Roles, data sources and protected files\. The app never changes these\. Make this change yourself in Power BI/);
    expect(screen.queryByRole('region', { name: 'Apply' })).toBeNull();
  });

  it('shows an out-of-date proposal with its checkbox off, the reason, and a way to propose it again', async () => {
    const { backend } = await ready(withProposals(staleProposal()), {}, (made) => { made.state.plan.push(planItem({ itemId: 'i19', title: 'Date table has a description' })); });
    const card = article('Describe the date table');
    expect(card.getByText('Out of date', { selector: 'span' })).toBeVisible();
    const checkbox = card.getByRole('checkbox', { name: 'Include this change' });
    expect(checkbox).toBeDisabled();
    expect(checkbox).not.toBeChecked();
    expect(checkbox).toHaveAccessibleDescription('This proposal is out of date or predates the current safeguards. The model, finding, or business context may have changed. Propose it again.');
    click('Propose again', card);
    await waitFor(() => expect(backend.named('improvePropose').map((call) => call.input.itemId)).toEqual(['i19']));
  });

  it('shows a proposal that has no change as "No automatic fix", says that no change was proposed, and offers to open the finding', async () => {
    const reason = 'No change to the model definition resolves this check: it is about how the reports are used, not about the model.';
    const { props } = await ready(withProposals(proposal({ id: 'p-none', itemId: 'i22', title: 'Check the fiscal calendar', risk: 'none', ops: [], files: [], diffHtml: '', noChange: reason })));
    const card = article('Check the fiscal calendar');
    expect(card.getByText('No automatic fix')).toBeVisible();
    expect(card.queryByText('App can fix')).toBeNull();
    expect(card.queryByText('No change needed')).toBeNull();
    expect(card.getByText(`No change to the model was proposed. ${reason}`)).toBeVisible();
    expect(card.queryByText(/found nothing to change/)).toBeNull();
    expect(card.queryByRole('checkbox')).toBeNull();
    click('Open the finding', card);
    expect(props.openFinding).toHaveBeenCalledExactlyOnceWith('i22');
  });

  it('offers to open the finding only where there is no change to look at', async () => {
    await ready(withProposals(proposal(), draftProposal()));
    expect(article('Describe 4 measures').queryByRole('button', { name: 'Open the finding' })).toBeNull();
    expect(article('Draft the AI instructions').queryByRole('button', { name: 'Open the finding' })).toBeNull();
  });

  it('says under the summary how the proposal answers the check and what it does not do, only for a proposal that has it', async () => {
    const grounding = { fixes: 'This check asks for descriptions. The proposal adds or changes 4 of them.', limit: 'Hiding a column does not remove it.' };
    await ready(withProposals(proposal({ grounding }), reviewProposal()));
    const card = article('Describe 4 measures');
    const block = card.getByRole('region', { name: 'How this answers the check' });
    expect(within(block).getByText(grounding.fixes)).toBeVisible();
    expect(within(block).getByText(grounding.limit)).toBeVisible();
    expect(card.getByText('Adds a short description to the measures that have none.').compareDocumentPosition(block) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(block.compareDocumentPosition(card.getByRole('list', { name: 'Changes' })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(article('Rename 2 columns').queryByText('How this answers the check')).toBeNull();
  });

  it('leaves out the limit when the server says there is none', async () => {
    await ready(withProposals(proposal({ grounding: { fixes: 'This check asks for descriptions. The proposal adds or changes 4 of them.', limit: '' } })));
    const block = within(article('Describe 4 measures').getByRole('region', { name: 'How this answers the check' }));
    expect(block.getAllByText(/\S/).map((entry) => entry.textContent)).toEqual(['How this answers the check', 'This check asks for descriptions. The proposal adds or changes 4 of them.']);
  });

  it('shows the exact changes closed for a safe proposal and open for one that needs review, inside a box that can be scrolled with the keyboard', async () => {
    await ready(withProposals(proposal(), reviewProposal()));
    const safe = article('Describe 4 measures');
    const toggle = safe.getByRole('button', { name: /Show the exact changes/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(toggle).toHaveAccessibleName(/1 file, \+2 −0/);
    expect(safe.queryByRole('region', { name: 'Exact changes: Describe 4 measures', hidden: false })).toBeNull();
    fireEvent.click(toggle);
    const diff = safe.getByRole('region', { name: 'Exact changes: Describe 4 measures' });
    expect(diff).toHaveAttribute('tabindex', '0');
    expect(diff).toHaveTextContent('definition/tables/Sales.tmdl');
    expect(diff).toHaveTextContent('/// Total net sales, without VAT.');
    expect(diff.querySelector('tr.add')).not.toBeNull();
    const review = article('Rename 2 columns');
    expect(review.getByRole('button', { name: /Hide the exact changes/ })).toHaveAttribute('aria-expanded', 'true');
    expect(review.getByRole('region', { name: 'Exact changes: Rename 2 columns' })).toBeVisible();
  });

  it('shows only the plain structure of a diff, whatever the server sent', async () => {
    const hostile = '<script>window.__pwned = 1</script><style>body{display:none}</style><img src="x" onerror="window.__pwned = 2">'
      + '<details class="file fixed inset-0 z-50" open onclick="window.__pwned = 3"><summary>one.tmdl</summary><a href="javascript:window.__pwned = 4">click</a>'
      + '<table class="diff" style="position:fixed"><tr class="add"><td class="tx" colspan="2">&lt;b&gt;text&lt;/b&gt; kept</td></tr></table></details><iframe src="https://evil.example"></iframe>';
    await ready(withProposals(reviewProposal({ diffHtml: hostile })));
    const diff = article('Rename 2 columns').getByRole('region', { name: 'Exact changes: Rename 2 columns' });
    expect(diff.querySelector('script, img, iframe, a, form')).toBeNull();
    expect(diff.querySelectorAll('style')).toHaveLength(1);
    expect(diff.querySelector('[onclick], [onerror], [style], [href]')).toBeNull();
    expect(diff.querySelector('details')?.getAttribute('class')).toBe('file');
    expect(diff.querySelector('details')?.hasAttribute('open')).toBe(true);
    expect(diff.querySelector('td')?.getAttribute('colspan')).toBe('2');
    expect(diff).toHaveTextContent('<b>text</b> kept');
    expect(diff).toHaveTextContent('click');
    expect((window as unknown as { __pwned?: number }).__pwned).toBeUndefined();
  });

  it('says so when the exact changes are too big to show, and when there is nothing to show', async () => {
    await ready(withProposals(reviewProposal({ diffHtml: 'x'.repeat(1_500_001) }), proposal({ id: 'p-b', itemId: 'i23', title: 'Describe the budget table', diffHtml: '<p></p>' })));
    expect(article('Rename 2 columns').getByText('The exact changes are too big to show here. Export them for CI/CD to read them in the patch.')).toBeVisible();
    fireEvent.click(article('Describe the budget table').getByRole('button', { name: /Show the exact changes/ }));
    expect(article('Describe the budget table').getByText('There are no file changes to show.')).toBeVisible();
  });

  it('shows the first changes of a long list and lets the user see all of them', async () => {
    const ops = Array.from({ length: 12 }, (_, index) => ({ path: 'definition/tables/Sales.tmdl', kind: 'description', risk: 'safe' as const, object: `[Measure ${index + 1}]`, note: 'Adds a description' }));
    await ready(withProposals(proposal({ ops })));
    const card = article('Describe 4 measures');
    expect(card.getAllByRole('listitem')).toHaveLength(8);
    fireEvent.click(card.getByRole('button', { name: 'Show all 12 changes' }));
    expect(card.getAllByRole('listitem')).toHaveLength(12);
    fireEvent.click(card.getByRole('button', { name: 'Show fewer changes' }));
    expect(card.getAllByRole('listitem')).toHaveLength(8);
  });

  it('describes a change kind it does not know from its name', async () => {
    await ready(withProposals(proposal({ ops: [{ path: 'definition/tables/Sales.tmdl', kind: 'someNewKind', risk: 'review', object: '[X]', note: 'Does something new' }] })));
    expect(article('Describe 4 measures').getByText('Some new kind')).toBeVisible();
  });

  it('discards a proposal only after asking again, and offers Keep it as the first choice', async () => {
    const { backend } = await ready(withProposals(proposal(), reviewProposal()));
    click('Discard the proposal: Describe 4 measures');
    const keep = screen.getByRole('button', { name: 'Keep it' });
    expect(keep).toHaveFocus();
    expect(backend.named('improveDiscard')).toHaveLength(0);
    fireEvent.click(keep);
    expect(screen.queryByRole('button', { name: 'Keep it' })).toBeNull();
    expect(screen.getByRole('article', { name: 'Describe 4 measures' })).toBeVisible();
    click('Discard the proposal: Describe 4 measures');
    click('Yes, discard');
    expect(await screen.findByText('The proposal was discarded.')).toBeVisible();
    expect(backend.functions.improveDiscard.invoke).toHaveBeenCalledWith({ runId: 'run-1', proposalId: 'p-i16' }, { timeoutMs: 100_000 });
    expect(screen.queryByRole('article', { name: 'Describe 4 measures' })).toBeNull();
    expect(screen.getByRole('article', { name: 'Rename 2 columns' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Propose: Measures have descriptions' })).toBeEnabled();
  });

  it('jumps to a proposal from its item in the plan and puts the focus on its title, calmly when the user prefers less motion', async () => {
    const scrolled = vi.fn();
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, writable: true, value: scrolled });
    await ready(withProposals(proposal()));
    click('View the proposal for Measures have descriptions');
    expect(scrolled).toHaveBeenLastCalledWith({ block: 'start', behavior: 'smooth' });
    expect(screen.getByRole('heading', { name: 'Describe 4 measures' })).toHaveFocus();
    screen.getByRole('button', { name: 'Create a backup now' }).focus();
    window.matchMedia = vi.fn(() => ({ matches: true }) as MediaQueryList);
    click('View the proposal for Measures have descriptions');
    expect(scrolled).toHaveBeenLastCalledWith({ block: 'start', behavior: 'auto' });
    delete (window as unknown as Record<string, unknown>).matchMedia;
    delete (HTMLElement.prototype as unknown as Record<string, unknown>).scrollIntoView;
  });

  it('puts the focus on the title of a draft too, and not on a heading of the draft inside the card', async () => {
    await ready(withProposals(draftProposal()));
    click('View the proposal for AI instructions are set');
    expect(screen.getByRole('heading', { name: 'Draft the AI instructions' })).toHaveFocus();
  });

  it('opens on the proposal that a fix preview of the Review page sent the person to, once, and looks for nothing that is gone', async () => {
    const scrolled = vi.fn();
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, writable: true, value: scrolled });
    render(<ImprovePage {...pageProps(createBackend(withProposals(proposal(), reviewProposal())))} focusProposal="p-i17" />);
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Rename 2 columns' })).toHaveFocus());
    expect(scrolled).toHaveBeenCalledOnce();
    click('Discard the proposal: Describe 4 measures');
    click('Yes, discard');
    expect(await screen.findByText('The proposal was discarded.')).toBeVisible();
    expect(scrolled).toHaveBeenCalledOnce();
    cleanup();
    render(<ImprovePage {...pageProps(createBackend(withProposals(proposal())))} focusProposal="p-gone" />);
    await screen.findByRole('heading', { name: 'Plan' });
    await settled();
    expect(scrolled).toHaveBeenCalledOnce();
    delete (HTMLElement.prototype as unknown as Record<string, unknown>).scrollIntoView;
  });
});

describe('drafts', () => {
  const copyable = (writeText: (text: string) => Promise<void> | void) => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  const AGENT_URL = `https://app.fabric.microsoft.com/groups/${WORKSPACE_ID}/dataagents/33333333-3333-4333-8333-333333333333`;

  it('shows the paste-ready text, where it goes and the steps, with no checkbox and no diff', async () => {
    await ready(withProposals(draftProposal()));
    const card = article('Draft the AI instructions');
    expect(card.getByText('Draft')).toBeVisible();
    expect(card.getByRole('heading', { name: 'AI instructions' })).toBeVisible();
    expect(card.getByText('A draft for you to paste. The app does not change the model or any setting.')).toBeVisible();
    expect(card.getByText('Prep data for AI > Add AI instructions')).toBeVisible();
    expect(card.getByRole('textbox', { name: 'Text to paste' })).toHaveValue('Revenue means net sales without VAT.\nFiscal year starts in July.');
    expect(card.getByRole('textbox', { name: 'Text to paste' })).toHaveAttribute('readonly');
    expect(within(card.getByRole('heading', { name: 'Steps' }).parentElement!).getAllByRole('listitem').map((item) => item.textContent)).toEqual(['Open Prep data for AI', 'Choose Add AI instructions', 'Paste the text and select Apply', expect.stringMatching(/^Back in this app, choose Reload the model on the Improve page/)]);
    expect(card.getByText('Check every sentence before you paste it.')).toBeVisible();
    expect(card.queryByRole('checkbox')).toBeNull();
    expect(card.queryByRole('button', { name: /exact changes/ })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Apply' })).toBeNull();
  });

  it('says what the draft is once, even when the server uses the draft\'s title as the summary of the proposal', async () => {
    await ready(withProposals(draftProposal({ summary: 'AI instructions' }), draftProposal({ id: 'p-b', itemId: 'i31', title: 'Draft the verified answers', summary: 'Two verified answers for the sales questions.' })));
    expect(article('Draft the AI instructions').queryByText('AI instructions', { selector: 'p' })).toBeNull();
    expect(article('Draft the verified answers').getByText('Two verified answers for the sales questions.')).toBeVisible();
  });

  it('links to Prep data for AI for a draft that goes there, safely', async () => {
    await ready(withProposals(draftProposal()));
    const link = article('Draft the AI instructions').getByRole('link', { name: 'Open Prep data for AI' });
    expect(link).toHaveAttribute('href', `https://app.fabric.microsoft.com/groups/${WORKSPACE_ID}/datasets/${MODEL_ID}/details?experience=power-bi`);
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  });

  it('links to the Data Agent for a draft of its own instructions, and says so when there is no link to give', async () => {
    const agentDraft = (overrides: Partial<ProposalPayload>) => draftProposal({ id: 'p-agent', itemId: 'i40', title: 'Draft the agent instructions', route: 'data-agent', draft: { ...draftProposal().draft!, target: 'Data Agent instructions' }, ...overrides });
    await ready(withProposals(agentDraft({})), { run: { ...RUN, dataAgentUrl: AGENT_URL } });
    const link = article('Draft the agent instructions').getByRole('link', { name: 'Open the Data Agent' });
    expect(link).toHaveAttribute('href', AGENT_URL);
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    cleanup();
    await ready(withProposals(agentDraft({})), { run: { ...RUN, dataAgentUrl: '' } });
    expect(article('Draft the agent instructions').queryByRole('link')).toBeNull();
    expect(article('Draft the agent instructions').getByText('The link to the settings page is not available.')).toBeVisible();
  });

  it('gives no link when the model address is not one it recognises', async () => {
    await ready(withProposals(draftProposal()), { run: { ...RUN, modelUrl: 'https://example.test/models/1' } });
    expect(article('Draft the AI instructions').queryByRole('link')).toBeNull();
  });

  it('copies the draft and says so', async () => {
    const writeText = vi.fn(async () => undefined);
    copyable(writeText);
    await ready(withProposals(draftProposal()));
    click('Copy', article('Draft the AI instructions'));
    expect(await screen.findByText('Copied')).toBeVisible();
    expect(writeText).toHaveBeenCalledWith('Revenue means net sales without VAT.\nFiscal year starts in July.');
  });

  it('selects the text and tells the user to copy it by hand when the clipboard is refused and the browser cannot copy either', async () => {
    copyable(vi.fn(async () => { throw new Error('denied'); }));
    document.execCommand = vi.fn(() => false);
    await ready(withProposals(draftProposal()));
    const card = article('Draft the AI instructions');
    click('Copy', card);
    expect(await screen.findByText(/Copying is not allowed here\. The text is selected: press Ctrl\+C/)).toBeVisible();
    const area = card.getByRole('textbox', { name: 'Text to paste' }) as HTMLTextAreaElement;
    expect(area.selectionStart).toBe(0);
    expect(area.selectionEnd).toBe(area.value.length);
  });

  it('falls back to the browser\'s own copy command when the clipboard API is missing', async () => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
    document.execCommand = vi.fn(() => true);
    await ready(withProposals(draftProposal()));
    click('Copy', article('Draft the AI instructions'));
    expect(await screen.findByText('Copied')).toBeVisible();
    expect(document.execCommand).toHaveBeenCalledWith('copy');
  });
});

const token = expect.stringMatching(/^test-token-\d+$/);

describe('step 4: exporting and applying', () => {
  it('shows the Apply bar with the counts and both actions once something is selected, each explained', async () => {
    await ready(withProposals(proposal()));
    expect(screen.getByRole('region', { name: 'Apply' })).toHaveTextContent('Step 4');
    expect(bar().getByText('1 change selected: 1 safe.')).toBeVisible();
    expect(bar().getByRole('button', { name: 'Export for CI/CD' })).toBeEnabled();
    expect(bar().getByRole('button', { name: 'Back up and apply 1 change' })).toBeEnabled();
    expect(bar().getByText(/Downloads a ZIP with the proposed model folder, a patch and scripts that open a pull request/)).toBeVisible();
    expect(bar().getByText(/Saves a backup, writes the changes, checks the result and puts the backup back by itself if anything differs/)).toBeVisible();
  });

  it('offers only the export, and says why, when applying straight to the model is off', async () => {
    await ready({ ...withProposals(proposal()), writes: { enabled: false, reason: 'MODEL_WRITES is disabled for this environment.' } });
    expect(bar().getByRole('button', { name: 'Export for CI/CD' })).toBeEnabled();
    expect(bar().queryByRole('button', { name: /Back up and apply/ })).toBeNull();
    expect(bar().getByText('MODEL_WRITES is disabled for this environment.')).toBeVisible();
  });

  it('gives a calm default reason when applying is off and the server gave none', async () => {
    await ready({ ...withProposals(proposal()), writes: { enabled: false, reason: '' } });
    expect(bar().getByText('Applying straight to the model is turned off for this deployment. Export for CI/CD instead: your pipeline applies the changes.')).toBeVisible();
  });

  it('turns export and apply off until the user is signed in, and says why', async () => {
    await ready(withProposals(proposal()), { signedIn: false });
    expect(bar().getByRole('button', { name: 'Export for CI/CD' })).toBeDisabled();
    expect(bar().getByRole('button', { name: 'Back up and apply 1 change' })).toBeDisabled();
    expect(bar().getByText('Finish the Microsoft sign-in above to export or apply changes.')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Create a backup now' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Reload the model' })).toBeDisabled();
  });

  it('turns export and apply off while the Review page is busy, and says why', async () => {
    await ready(withProposals(proposal()), { shellBusy: true });
    expect(bar().getByRole('button', { name: 'Export for CI/CD' })).toBeDisabled();
    expect(bar().getByRole('button', { name: 'Back up and apply 1 change' })).toBeDisabled();
    expect(bar().getByText('The Review page is busy right now. These actions are available again when it finishes.')).toBeVisible();
  });

  it('exports what is selected with the user\'s token, downloads the ZIP, and says what it holds and what to do next', async () => {
    const { backend, props } = await ready(withProposals(proposal()));
    click('Export for CI/CD', bar());
    expect(await bar().findByText('Your export was downloaded: sales-model-changes.zip')).toBeVisible();
    expect(backend.functions.improveExport.invoke).toHaveBeenCalledWith({ runId: 'run-1', proposalIds: ['p-i16@rev-original'], userToken: token }, { timeoutMs: 245_000 });
    expect(props.withToken).toHaveBeenCalledWith({}, expect.any(Function));
    expect(downloads).toHaveLength(1);
    expect(downloads[0].name).toBe('sales-model-changes.zip');
    expect(downloads[0].blob.type).toBe('application/zip');
    expect(await readBlob(downloads[0].blob)).toBe('PK-test-zip');
    expect(bar().getByText('1 change in 1 file. Descriptions for the measures of Sales.')).toBeVisible();
    expect(bar().getByText(/Unzip the file\. It holds the proposed model folder, the model as it is now, a patch, and a script \(apply-bundle\.ps1 or apply-bundle\.sh\)/)).toBeVisible();
    expect(bar().getByText(/Review and merge the pull request\. Your pipeline then applies the change and keeps its own backup\./)).toBeVisible();
    expect(bar().getByText(/come back and choose Reload the model/)).toBeVisible();
    expect(bar().getByText('Built on version abcdef012345 of the model.')).toBeVisible();
    expect(screen.getByText('Exported 1 change')).toBeVisible();
  });

  it('exports review proposals only after the user chose them', async () => {
    const { backend } = await ready(withProposals(proposal(), reviewProposal()));
    fireEvent.click(article('Rename 2 columns').getByRole('checkbox'));
    click('Export for CI/CD', bar());
    await bar().findByText(/Your export was downloaded/);
    expect(backend.named('improveExport')[0].input.proposalIds).toEqual(['p-i16@rev-original', 'p-i17@rev-original']);
  });

  it('lists what the server left out of the export, by the title of the proposal and the reason', async () => {
    const { backend } = await ready(withProposals(proposal()));
    backend.after.improveExport = (answer) => ({ ...answer, export: { ...(answer.export as object), included: [], skipped: [{ proposalId: 'p-i16', reason: 'It was built on an older version of the model.' }, { proposalId: 'p-gone', reason: 'It no longer exists.' }], files: 0 } });
    click('Export for CI/CD', bar());
    expect(await bar().findByText('Left out:')).toBeVisible();
    expect(bar().getByText('Describe 4 measures: It was built on an older version of the model.')).toBeVisible();
    expect(bar().getByText('p-gone: It no longer exists.')).toBeVisible();
    expect(bar().getByText(/0 changes in 0 files/)).toBeVisible();
  });

  it('shows a failed export where the user is looking, downloads nothing, and leaves the buttons ready to try again', async () => {
    await ready(withProposals(proposal()), {}, (backend) => { backend.before = (name) => { if (name === 'improveExport') throw new Error('The model changed since the proposal was made.'); }; });
    click('Export for CI/CD', bar());
    const alert = await bar().findByRole('alert');
    expect(alert).toHaveTextContent('The model changed since the proposal was made.');
    expect(within(alert).queryByText('What to do')).toBeNull();
    expect(downloads).toHaveLength(0);
    expect(bar().getByRole('button', { name: 'Export for CI/CD' })).toBeEnabled();
  });

  it('says what to do, next to the server text, when proposals that change the same lines are exported together', async () => {
    const { backend } = await ready(withProposals(proposal(), reviewProposal()), {}, (made) => {
      made.before = (name) => { if (name === 'improveExport') throw new Error(`${OVERLAP} Export them separately.`); };
    });
    fireEvent.click(article('Rename 2 columns').getByRole('checkbox'));
    click('Export for CI/CD', bar());
    const alert = await bar().findByRole('alert');
    expect(alert).toHaveTextContent(`${OVERLAP} Export them separately.`);
    expect(within(alert).getByText('What to do')).toBeVisible();
    expect(within(alert).getByText(/Each proposal is made on its own, from the same version of the model, so two that change the same lines cannot go in together\./)).toBeVisible();
    expect(within(alert).getByText(/Apply or export one of them first, without the others\. When that change has gone through, the model is a new version and the other proposals are out of date: propose them again/)).toBeVisible();
    expect(backend.named('improveExport')[0].input.proposalIds).toEqual(['p-i16@rev-original', 'p-i17@rev-original']);
    expect(downloads).toHaveLength(0);
    expect(bar().getByRole('button', { name: 'Export for CI/CD' })).toBeEnabled();
    expect(bar().getByText('2 changes selected: 1 safe, 1 needs review.')).toBeVisible();
  });

  it('shows a file that cannot be read as a failure instead of a download', async () => {
    const { backend } = await ready(withProposals(proposal()));
    backend.after.improveExport = (answer) => ({ ...answer, export: { ...(answer.export as object), zip: '***not base64***' } });
    click('Export for CI/CD', bar());
    expect(await bar().findByRole('alert')).toHaveTextContent('The file the server sent could not be read. Try again.');
    expect(downloads).toHaveLength(0);
  });

  it('shows a lost session as such, with a way to reconnect that remembers the review', async () => {
    await ready(withProposals(proposal()), {}, (backend) => { backend.before = (name) => { if (name === 'improveExport') throw unauthorized(); }; });
    click('Export for CI/CD', bar());
    const alert = await bar().findByRole('alert');
    expect(alert).toHaveTextContent(SESSION_ENDED);
    expect(alert).not.toHaveTextContent('HTTP Error 401');
    expect(peekInterruptedReview()).toBe('run-1');
    click('Reconnect', within(alert));
    expect(reloadApp).toHaveBeenCalledTimes(1);
  });

  it('renews the session before a long call, the way the Review page does', async () => {
    const refreshSession = vi.fn(async () => undefined);
    const auth = { getSession: () => ({ expiresAt: new Date(Date.now() + 60_000) }), hasRefreshToken: () => true, refreshSession };
    const backend = createBackend(withProposals(proposal()));
    const props = pageProps(backend);
    props.client = { functions: backend.functions, auth } as unknown as PageProps['client'];
    render(<ImprovePage {...props} />);
    await screen.findByRole('heading', { name: 'Plan' });
    click('Export for CI/CD', bar());
    await bar().findByText(/Your export was downloaded/);
    expect(refreshSession).toHaveBeenCalledTimes(1);
    expect(refreshSession.mock.invocationCallOrder[0]).toBeLessThan(backend.functions.improveExport.invoke.mock.invocationCallOrder[0]);
    click('Propose: Columns have clear names');
    await screen.findByText(/A proposal for "Columns have clear names" is ready below\./);
    expect(refreshSession).toHaveBeenCalledTimes(2);
  });

  it('lets the user dismiss the result of an export', async () => {
    await ready(withProposals(proposal()));
    click('Export for CI/CD', bar());
    await bar().findByText(/Your export was downloaded/);
    click('Dismiss', bar());
    expect(bar().queryByText(/Your export was downloaded/)).toBeNull();
    expect(bar().getByText('1 change selected: 1 safe.')).toBeVisible();
  });
});

describe('the confirmation before the app writes to the model', () => {
  async function openDialog(initial: Partial<StatePayload> = withProposals(proposal()), overrides: Partial<PageProps> = {}) {
    const made = await ready(initial, overrides);
    const trigger = bar().getByRole('button', { name: /^Back up and apply/ });
    fireEvent.click(trigger);
    return { ...made, trigger, dialog: screen.getByRole('dialog') };
  }

  it('opens with the focus on the name field, says what will happen step by step and what is included', async () => {
    const { dialog } = await openDialog();
    expect(dialog).toHaveAccessibleName('Back up and apply 1 change to “Sales model”?');
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(dialog).toHaveAccessibleDescription('This writes to the live model. Take a moment to check what will happen.');
    expect(within(dialog).getByRole('textbox', { name: /type the name of the model/i })).toHaveFocus();
    const steps = within(within(dialog).getAllByRole('list')[0]).getAllByRole('listitem').map((item) => item.textContent);
    expect(steps).toEqual([
      'The app saves a backup of the live model first and checks that the backup is complete.', 'It writes your 1 change to the model.',
      'It reads the model back and compares every file with what was expected.', 'If anything differs, it puts the backup back by itself and tells you.',
    ]);
    expect(within(within(dialog).getByRole('list', { name: 'Changes that will be applied' })).getByText('Describe 4 measures')).toBeVisible();
    expect(within(dialog).getByText('Sales model', { selector: 'code' })).toBeVisible();
    expect(within(dialog).getByText(/A backup holds the definition of the model only, not the data, permissions, role members or refresh schedules\./)).toBeVisible();
  });

  it('warns that changes needing review can change numbers, when some are included', async () => {
    await ready(withProposals(proposal(), reviewProposal()));
    fireEvent.click(article('Rename 2 columns').getByRole('checkbox'));
    fireEvent.click(bar().getByRole('button', { name: 'Back up and apply 2 changes' }));
    const dialog = screen.getByRole('dialog', { name: 'Back up and apply 2 changes to “Sales model”?' });
    expect(within(dialog).getByText(/Some of these can change numbers or break reports that use these names\. You agreed to this when you selected them\./)).toBeVisible();
    expect(within(within(dialog).getByRole('list', { name: 'Changes that will be applied' })).getAllByRole('listitem')).toHaveLength(2);
    expect(within(dialog).getByText('It writes your 2 changes to the model.')).toBeVisible();
    expect(within(dialog).queryByText(/go(es)? out of date/)).toBeNull();
  });

  it('says before the apply which other proposals of the page it puts out of date, those that are already out of date left out', async () => {
    await ready(withProposals(proposal(), reviewProposal(), draftProposal(), proposal({ id: 'p-i11', itemId: 'i11', title: 'Set default labels', stale: true })));
    fireEvent.click(bar().getByRole('button', { name: 'Back up and apply 1 change' }));
    const dialog = screen.getByRole('dialog', { name: 'Back up and apply 1 change to “Sales model”?' });
    expect(within(dialog).getByText('Afterwards the model is a new version, so the other 2 proposals on this page (i17, i30) go out of date: propose them again before you use them.')).toBeVisible();
  });

  it('keeps the confirm button off until the name is typed exactly, capital letters included, and ignores spaces around it', async () => {
    const { dialog } = await openDialog();
    const confirm = within(dialog).getByRole('button', { name: 'Back up and apply 1 change' });
    expect(confirm).toBeDisabled();
    expect(within(dialog).getByText('Type the name exactly as shown, including capital letters.')).toBeVisible();
    typeName('sales model');
    expect(confirm).toBeDisabled();
    expect(within(dialog).getByText('That does not match yet.')).toBeVisible();
    typeName('Sales model 2');
    expect(confirm).toBeDisabled();
    typeName('Sales mode');
    expect(confirm).toBeDisabled();
    typeName('  Sales model  ');
    expect(confirm).toBeEnabled();
    expect(within(dialog).getByText('That matches.')).toBeVisible();
    typeName('Sales Model');
    expect(confirm).toBeDisabled();
  });

  it('cannot be confirmed for a model that has no name, whatever is typed', async () => {
    const { dialog } = await openDialog(withProposals(proposal()), { run: { ...RUN, displayName: '' } });
    const confirm = within(dialog).getByRole('button', { name: 'Back up and apply 1 change' });
    expect(within(dialog).getByText('This model has no name to type, so it cannot be confirmed.')).toBeVisible();
    expect(confirm).toBeDisabled();
    typeName('   ');
    expect(confirm).toBeDisabled();
  });

  it('does not confirm with the Enter key, and does not close when the user clicks outside it', async () => {
    const { dialog, backend } = await openDialog();
    typeName('Sales model');
    fireEvent.keyDown(within(dialog).getByRole('textbox', { name: /type the name of the model/i }), { key: 'Enter' });
    fireEvent.keyUp(within(dialog).getByRole('textbox', { name: /type the name of the model/i }), { key: 'Enter' });
    fireEvent.click(dialog.parentElement!);
    expect(screen.getByRole('dialog')).toBeVisible();
    expect(backend.named('improveApply')).toHaveLength(0);
  });

  it('closes with Escape or Cancel, writes nothing, and puts the focus back on the button that opened it', async () => {
    const { trigger, backend } = await openDialog();
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(trigger).toHaveFocus();
    fireEvent.click(trigger);
    click('Cancel', within(screen.getByRole('dialog')));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(trigger).toHaveFocus();
    expect(backend.named('improveApply')).toHaveLength(0);
    expect(backend.named('improveAdvance')).toHaveLength(0);
  });

  it('keeps the keyboard inside it: Tab and Shift+Tab go round the dialog and never reach the page behind it', async () => {
    const { dialog } = await openDialog();
    const list = within(dialog).getByRole('list', { name: 'Changes that will be applied' });
    const cancel = within(dialog).getByRole('button', { name: 'Cancel' });
    list.focus();
    fireEvent.keyDown(list, { key: 'Tab', shiftKey: true });
    expect(cancel).toHaveFocus();
    fireEvent.keyDown(cancel, { key: 'Tab' });
    expect(list).toHaveFocus();
    typeName('Sales model');
    const confirm = within(dialog).getByRole('button', { name: 'Back up and apply 1 change' });
    fireEvent.keyDown(list, { key: 'Tab', shiftKey: true });
    expect(confirm).toHaveFocus();
    fireEvent.keyDown(confirm, { key: 'Tab' });
    expect(list).toHaveFocus();
    screen.getByRole('button', { name: 'Create a backup now' }).focus();
    fireEvent.keyDown(dialog, { key: 'Tab' });
    expect(list).toHaveFocus();
  });

  it('keeps the dialog open with the failure when the apply cannot be started, so nothing is lost', async () => {
    const { dialog, backend } = await openDialog(withProposals(proposal()));
    backend.before = (name) => { if (name === 'improveApply') throw new Error('You need Read and Write permission on the model.'); };
    typeName('Sales model');
    click('Back up and apply 1 change', within(dialog));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('You need Read and Write permission on the model.');
    expect(screen.getByRole('dialog')).toBeVisible();
    expect(within(dialog).getByRole('button', { name: 'Back up and apply 1 change' })).toBeEnabled();
    expect(backend.named('improveAdvance')).toHaveLength(0);
    expect(within(dialog).getByRole('textbox', { name: /type the name of the model/i })).toHaveValue('Sales model');
  });

  it('says what to do, next to the server text, when the apply cannot start because proposals change the same lines, and writes nothing', async () => {
    const { backend } = await ready(withProposals(proposal(), reviewProposal()));
    fireEvent.click(article('Rename 2 columns').getByRole('checkbox'));
    fireEvent.click(bar().getByRole('button', { name: 'Back up and apply 2 changes' }));
    const dialog = screen.getByRole('dialog');
    backend.before = (name) => { if (name === 'improveApply') throw new Error(`${OVERLAP} Apply them one at a time.`); };
    typeName('Sales model');
    click('Back up and apply 2 changes', within(dialog));
    const alert = await within(dialog).findByRole('alert');
    expect(alert).toHaveTextContent(`${OVERLAP} Apply them one at a time.`);
    expect(within(alert).getByText('What to do')).toBeVisible();
    expect(within(alert).getByText(/Apply or export one of them first, without the others\./)).toBeVisible();
    expect(screen.getByRole('dialog')).toBeVisible();
    expect(within(dialog).getByRole('button', { name: 'Back up and apply 2 changes' })).toBeEnabled();
    expect(backend.named('improveApply')).toHaveLength(1);
    expect(backend.named('improveAdvance')).toHaveLength(0);
    expect(backend.state.operation).toBeUndefined();
  });

  it('keeps the dialog open and asks the user to look at the Apply bar when nobody answered the start, because it may have started anyway', async () => {
    const { dialog, backend } = await openDialog(withProposals(proposal()));
    backend.before = (name) => {
      if (name !== 'improveApply') return;
      backend.state.operation = operation({ state: 'backup', message: 'Saving a backup of the live model...' });
      throw timedOut();
    };
    typeName('Sales model');
    click('Back up and apply 1 change', within(dialog));
    const alert = await within(dialog).findByRole('alert');
    expect(alert).toHaveTextContent('The server did not answer in time, so it is not clear whether this started. Close this window and look at the Apply bar');
    expect(alert).not.toHaveTextContent('timed out');
    expect(backend.named('improveState')).toHaveLength(2);
    expect(backend.named('improveApply')).toHaveLength(1);
    click('Cancel', within(dialog));
    expect(await bar().findByText(/This apply is not finished, and nothing is carrying it on right now/)).toBeVisible();
    expect(bar().queryByRole('button', { name: /^Back up and apply/ })).toBeNull();
    backend.before = undefined;
    click('Continue', bar());
    expect(await bar().findByText('The changes were applied and checked.')).toBeVisible();
    expect(backend.named('improveApply')).toHaveLength(1);
  });

  it('shows a lost session in the dialog with the way to reconnect', async () => {
    const { dialog, backend } = await openDialog(withProposals(proposal()));
    backend.before = (name) => { if (name === 'improveApply') throw unauthorized(); };
    typeName('Sales model');
    click('Back up and apply 1 change', within(dialog));
    const alert = await within(dialog).findByRole('alert');
    expect(alert).toHaveTextContent(SESSION_ENDED);
    expect(within(alert).getByRole('button', { name: 'Reconnect' })).toBeVisible();
  });
});

describe('applying the changes', () => {
  async function applying(initial: Partial<StatePayload> = withProposals(proposal()), overrides: Partial<PageProps> = {}, tune: (backend: Backend) => void = () => undefined) {
    const made = await ready(initial, overrides, tune);
    fireEvent.click(bar().getByRole('button', { name: /^Back up and apply/ }));
    typeName('Sales model');
    click(/^Back up and apply/, within(screen.getByRole('dialog')));
    return made;
  }

  it('backs up, updates, verifies and says what was checked, then refreshes the review and offers to re-run the affected checks', async () => {
    const { backend, props } = await applying();
    const result = await bar().findByText('The changes were applied and checked.');
    expect(result).toBeVisible();
    expect(backend.functions.improveApply.invoke).toHaveBeenCalledWith({ runId: 'run-1', proposalIds: ['p-i16@rev-original'], confirm: 'Sales model', userToken: token }, { timeoutMs: 120_000 });
    expect(backend.functions.improveAdvance.invoke).toHaveBeenCalledWith({ runId: 'run-1', operationId: 'op-1', userToken: token }, { timeoutMs: 245_000 });
    expect(backend.named('improveAdvance')).toHaveLength(4);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(bar().getAllByText('The changes were applied and checked.')).toHaveLength(1);
    expect(bar().getByText('Checked: 1 changed file matches what was expected, and 13 other files were read back and found unchanged.')).toBeVisible();
    expect(bar().getByText('The model as it was before is saved under Backups.')).toBeVisible();
    const steps = bar().getByRole('list', { name: 'Steps of the apply' });
    expect(within(steps).getAllByRole('listitem').map((item) => item.textContent)).toEqual(['Done: Backup', 'Done: Update', 'Done: Verify', 'Done: Done']);
    expect(bar().queryByRole('list', { name: 'Progress of the apply' })).toBeNull();
    expect(props.applyReviewState).toHaveBeenCalledTimes(1);
    expect(props.applyReviewState.mock.calls[0][0]).toMatchObject({ run: { id: 'run-1' } });
    click('Re-run the affected checks', bar());
    expect(props.rerunItems).toHaveBeenCalledWith(['i16']);
  });

  it('shows the steps as the server goes through them, with its own words, and keeps the page from being left by accident', async () => {
    const third = hold();
    await applying(withProposals(proposal()), {}, (backend) => {
      backend.before = async (name) => { if (name === 'improveAdvance' && backend.named('improveAdvance').length === 3) await third.promise; };
    });
    const steps = await bar().findByRole('list', { name: 'Progress of the apply' });
    await waitFor(() => expect(within(steps).getAllByRole('listitem')[1]).toHaveTextContent('Current step: Update'));
    const items = within(steps).getAllByRole('listitem');
    expect(items[0]).toHaveTextContent('Done: Backup');
    expect(items[1]).toHaveAttribute('aria-current', 'step');
    expect(items[2]).toHaveTextContent('Not started: Verify');
    expect(items[3]).toHaveTextContent('Not started: Done');
    expect(bar().getByText('Writing the changes to the model...')).toBeVisible();
    expect(bar().getByText(/Keep this page open until it finishes/)).toBeVisible();
    expect(bar().queryByRole('button', { name: 'Export for CI/CD' })).toBeNull();
    const leaving = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(leaving);
    expect(leaving.defaultPrevented).toBe(true);
    for (const name of ['Create a backup now', 'Reload the model']) expect(screen.getByRole('button', { name })).toBeDisabled();
    expect(article('Describe 4 measures').getByRole('checkbox')).toBeDisabled();
    expect(article('Describe 4 measures').getByRole('button', { name: /Discard the proposal/ })).toBeDisabled();
    await act(async () => third.release());
    await bar().findByText('The changes were applied and checked.');
    const after = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(after);
    expect(after.defaultPrevented).toBe(false);
  });

  it('puts the focus on the Apply heading once the apply has started, so a screen reader lands on the progress', async () => {
    const gate = hold();
    await applying(withProposals(proposal()), {}, (backend) => { backend.before = async (name) => { if (name === 'improveAdvance') await gate.promise; }; });
    await bar().findByRole('list', { name: 'Progress of the apply' });
    await waitFor(() => expect(within(screen.getByRole('region', { name: 'Apply' })).getByRole('heading', { name: 'Apply' })).toHaveFocus());
    await act(async () => gate.release());
    await bar().findByText('The changes were applied and checked.');
  });

  it('says the changes were not applied, that the model was rolled back, what differed, and where the backup is', async () => {
    const { props } = await applying(withProposals(proposal()), {}, (backend) => { backend.script = [...SCRIPTS.rolledBack]; });
    const alert = await bar().findByText('The changes were not applied. The model was put back as it was.');
    expect(alert).toBeVisible();
    expect(bar().getByText('The check found a difference, so the model was rolled back to the backup.')).toBeVisible();
    expect(bar().getByText('What the check found:')).toBeVisible();
    expect(bar().getByText('definition/tables/Sales.tmdl differs from what was expected')).toBeVisible();
    expect(bar().getByText('Your backup is listed under Backups. You can download it or restore it from there.')).toBeVisible();
    expect(bar().queryByRole('button', { name: 'Re-run the affected checks' })).toBeNull();
    expect(bar().queryByRole('list', { name: /^Steps of/ })).toBeNull();
    expect(props.applyReviewState).not.toHaveBeenCalled();
    expect(within(screen.getByRole('region', { name: 'Change log' })).getByText('Rolled back')).toBeVisible();
  });

  it('still says the model was put back when the server only records that in the change log', async () => {
    await applying(withProposals(proposal()), {}, (backend) => { backend.script = [...SCRIPTS.rolledBackWithoutFlag]; backend.outcome = 'rolled_back'; });
    await bar().findByText('The changes were not applied. The model was put back as it was.');
  });

  it('says plainly that someone has to look at the model when it could not be checked or put back by itself', async () => {
    const { props } = await applying(withProposals(proposal()), {}, (backend) => { backend.script = [...SCRIPTS.needsAttention]; });
    const alert = await bar().findByRole('alert');
    expect(alert).toHaveTextContent('This needs your attention. The model may not be in a good state.');
    expect(alert).toHaveTextContent('The model could not be checked or restored automatically');
    expect(alert).toHaveTextContent('Do not use the model until it has been checked in Fabric.');
    expect(alert).toHaveTextContent('The backup saved before this attempt is listed under Backups.');
    expect(bar().getByText('Needs your attention.')).toBeVisible();
    expect(bar().queryByText(/The changes were not applied/)).toBeNull();
    expect(bar().queryByText(/The model was put back as it was/)).toBeNull();
    expect(bar().queryByRole('button', { name: 'Re-run the affected checks' })).toBeNull();
    expect(bar().queryByRole('button', { name: 'Dismiss' })).toBeNull();
    expect(props.applyReviewState).not.toHaveBeenCalled();
    expect(within(screen.getByRole('region', { name: 'Change log' })).queryByText('Rolled back')).toBeNull();
    click('I have read this', bar());
    expect(bar().queryByRole('alert')).toBeNull();
    expect(bar().getByText('1 change selected: 1 safe.')).toBeVisible();
  });

  it('shows the way back while the app puts the backup back', async () => {
    const recovering = hold();
    await applying(withProposals(proposal()), {}, (backend) => {
      backend.script = [...SCRIPTS.rolledBack];
      backend.before = async (name) => { if (name === 'improveAdvance' && backend.named('improveAdvance').length === 4) await recovering.promise; };
    });
    const steps = await bar().findByRole('list', { name: 'Progress of the apply' });
    await waitFor(() => expect(within(steps).getAllByRole('listitem')).toHaveLength(5));
    const items = within(steps).getAllByRole('listitem');
    expect(items[2]).toHaveTextContent('Problem found: Verify');
    expect(items[3]).toHaveTextContent('Current step: Restore the backup');
    expect(bar().getByText('The check found a difference. Putting the backup back...')).toBeVisible();
    await act(async () => recovering.release());
    await bar().findByText('The changes were not applied. The model was put back as it was.');
  });

  it('does not claim a rollback when the apply stopped before anything was written', async () => {
    await applying(withProposals(proposal()), {}, (backend) => { backend.script = [...SCRIPTS.untouched]; });
    expect(await bar().findByText('The changes were not applied.')).toBeVisible();
    expect(bar().getByText('The model could not be read. Nothing was changed.')).toBeVisible();
    expect(bar().queryByText(/put back as it was/)).toBeNull();
    expect(bar().getByText('Not completed.')).toBeVisible();
    expect(bar().getByRole('button', { name: 'Dismiss' })).toBeVisible();
  });

  it('stops when the session ends during the apply, says nothing was lost, and carries on with Continue after the reconnect', async () => {
    let lost = true;
    const { backend } = await applying(withProposals(proposal()), {}, (made) => {
      made.before = (name) => { if (name === 'improveAdvance' && lost) throw unauthorized(); };
    });
    const alert = await bar().findByRole('alert');
    expect(alert).toHaveTextContent(SESSION_ENDED);
    expect(alert).toHaveTextContent('Nothing was lost: once you are reconnected, open this page and choose Continue.');
    expect(peekInterruptedReview()).toBe('run-1');
    expect(bar().getByText(/This apply is not finished, and nothing is carrying it on right now/)).toBeVisible();
    expect(backend.named('improveAdvance')).toHaveLength(1);
    lost = false;
    click('Continue', bar());
    expect(await bar().findByText('The changes were applied and checked.')).toBeVisible();
    expect(bar().queryByRole('alert')).toBeNull();
  });

  it('asks again after a call the server never answered and still finishes', async () => {
    let silent = 2;
    const { backend } = await applying(withProposals(proposal()), {}, (made) => {
      made.before = (name) => { if (name === 'improveAdvance' && silent-- > 0) throw timedOut(); };
    });
    expect(await bar().findByText('The changes were applied and checked.')).toBeVisible();
    expect(backend.named('improveAdvance')).toHaveLength(6);
    expect(bar().queryByRole('alert')).toBeNull();
  });

  it('gives up after four calls in a row that nobody answered, and says the operation may still be running', async () => {
    const { backend } = await applying(withProposals(proposal()), {}, (made) => { made.before = (name) => { if (name === 'improveAdvance') throw timedOut(); }; });
    const alert = await bar().findByRole('alert');
    expect(alert).toHaveTextContent('The server stopped answering. The operation may still be running there: choose Continue to check on it. If it already finished, the result is in the change log.');
    expect(alert).not.toHaveTextContent('timed out');
    expect(backend.named('improveAdvance')).toHaveLength(4);
    expect(bar().getByRole('button', { name: 'Continue' })).toBeEnabled();
  });

  it('shows another failure of a step as it is, and leaves the way to continue', async () => {
    await applying(withProposals(proposal()), {}, (made) => { made.before = (name) => { if (name === 'improveAdvance') throw new Error('The model changed since the proposal was made. Nothing was written.'); }; });
    expect(await bar().findByRole('alert')).toHaveTextContent('The model changed since the proposal was made. Nothing was written.');
    expect(bar().getByRole('button', { name: 'Continue' })).toBeVisible();
  });

  it('refuses an answer that does not say how the operation is going', async () => {
    const { backend } = await ready(withProposals(proposal()));
    backend.after.improveAdvance = (answer) => ({ ...answer, state: { ...answer.state, operation: undefined } });
    fireEvent.click(bar().getByRole('button', { name: /^Back up and apply/ }));
    typeName('Sales model');
    click(/^Back up and apply/, within(screen.getByRole('dialog')));
    expect(await bar().findByRole('alert')).toHaveTextContent('The server did not report how the operation is going. Look at the change log before you try again.');
  });

  it('offers to carry on with an operation that was left unfinished, and hides the other actions until it is done', async () => {
    const { backend } = await ready({ ...withProposals(proposal()), operation: operation({ state: 'updating', message: 'Writing the changes to the model...' }) });
    expect(bar().getByText('Writing the changes to the model...')).toBeVisible();
    expect(bar().getByText(/This apply is not finished, and nothing is carrying it on right now/)).toBeVisible();
    expect(bar().queryByRole('button', { name: /^Back up and apply/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Create a backup now' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Propose all quick wins' })).toBeDisabled();
    expect(backend.named('improveAdvance')).toHaveLength(0);
    backend.script = [SCRIPTS.success[3]];
    click('Continue', bar());
    expect(await bar().findByText('The changes were applied and checked.')).toBeVisible();
    expect(bar().queryByRole('button', { name: 'Re-run the affected checks' })).toBeNull();
    expect(bar().getByRole('button', { name: 'Open the Review page' })).toBeVisible();
  });

  it('says so when the refreshed review cannot be read, without hiding the result', async () => {
    const { props } = await ready(withProposals(proposal()));
    props.applyReviewState.mockImplementation(() => { throw new Error('bad review'); });
    fireEvent.click(bar().getByRole('button', { name: /^Back up and apply/ }));
    typeName('Sales model');
    click(/^Back up and apply/, within(screen.getByRole('dialog')));
    expect(await bar().findByRole('alert')).toHaveTextContent('The model changed, but this page could not read the refreshed review. Reload the app to see it.');
    expect(await bar().findByText('The changes were applied and checked.')).toBeVisible();
  });

  it('lets the user dismiss the result and go back to the selection', async () => {
    await applying();
    await bar().findByText('The changes were applied and checked.');
    click('Dismiss', bar());
    expect(bar().getByText('1 change selected: 1 safe.')).toBeVisible();
    expect(bar().getByRole('button', { name: 'Export for CI/CD' })).toBeVisible();
  });

  it('stops driving when the page goes away, and never hands a review to a page that is gone', async () => {
    const gate = hold();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { backend, props, view } = await applying(withProposals(proposal()), {}, (made) => { made.before = async (name) => { if (name === 'improveAdvance') await gate.promise; }; });
    await waitFor(() => expect(backend.named('improveAdvance')).toHaveLength(1));
    view.unmount();
    gate.release();
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(backend.named('improveAdvance')).toHaveLength(1);
    expect(props.applyReviewState).not.toHaveBeenCalled();
    expect(errors).not.toHaveBeenCalled();
  });

  it('does not update anything after the page is gone, whichever call was still running', async () => {
    const gate = hold();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { backend, view } = await ready({}, {}, (made) => { made.before = async (name) => { if (name === 'improvePropose') await gate.promise; }; });
    click('Propose: Measures have descriptions');
    await waitFor(() => expect(backend.named('improvePropose')).toHaveLength(1));
    view.unmount();
    gate.release();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(errors).not.toHaveBeenCalled();
  });
});

describe('when the server does not answer a step of the agent', () => {
  it('stops the quick wins when the session ends, says so and offers to reconnect', async () => {
    const { backend } = await ready({}, {}, (made) => { made.before = (name, input) => { if (name === 'improvePropose' && input.itemId === 'i17') throw unauthorized(); }; });
    click('Propose all quick wins');
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(`1 proposal is ready. Stopped at "Columns have clear names": ${SESSION_ENDED}`);
    expect(alert).not.toHaveTextContent('HTTP Error 401');
    expect(backend.named('improvePropose')).toHaveLength(2);
    expect(peekInterruptedReview()).toBe('run-1');
    click('Reconnect', within(alert));
    expect(reloadApp).toHaveBeenCalledTimes(1);
  });

  it('reads the list again after a step nobody answered, because the agent may still have finished, and says to look before asking again', async () => {
    const { backend } = await ready({}, {}, (made) => {
      made.before = (name) => {
        if (name !== 'improvePropose') return;
        made.state.proposals = [proposal({ id: 'p-late', itemId: 'i16', title: 'Describe measures (late)' })];
        made.state.plan[0].proposalId = 'p-late';
        throw timedOut();
      };
    });
    click('Propose: Measures have descriptions');
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('The server did not answer in time. The agent may still have finished: the list below was refreshed, so look there before you ask again.');
    expect(alert).not.toHaveTextContent('timed out');
    expect(backend.named('improveState')).toHaveLength(2);
    expect(await screen.findByRole('heading', { name: 'Describe measures (late)' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'View the proposal for Measures have descriptions' })).toBeEnabled();
  });

  it('shows another failure of the agent as it is and leaves every item ready to try again', async () => {
    await ready({}, {}, (made) => { made.before = (name) => { if (name === 'improvePropose') throw new Error('The agent did not finish within the time available for one step.'); }; });
    click('Propose: Measures have descriptions');
    expect(await screen.findByRole('alert')).toHaveTextContent('The agent did not finish within the time available for one step.');
    expect(screen.getByRole('button', { name: 'Propose: Measures have descriptions' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Propose all quick wins' })).toBeEnabled();
  });
});

describe('backups', () => {
  const two = () => ({ backups: [backup(), backup({ id: 'b2', label: 'Before the apply', reason: 'before-apply' as const, pristine: false, createdAt: '2026-11-11T09:00:00.000Z', bytes: 1536, partCount: 3, fingerprint: '' })] });

  it('lists the backups newest first with what each is, when it was made, how big it is, and which one is the first', async () => {
    await ready(two());
    const rows = within(screen.getByRole('region', { name: 'Backups' })).getAllByRole('listitem');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent('Before the apply');
    expect(rows[0]).toHaveTextContent('Before an apply');
    expect(rows[0]).toHaveTextContent('1.5 KB · 3 files');
    expect(within(rows[0]).queryByText('First backup')).toBeNull();
    expect(rows[1]).toHaveTextContent('Original model');
    expect(rows[1]).toHaveTextContent('Saved by you');
    expect(rows[1]).toHaveTextContent('20.0 KB · 14 files · version abcdef012345');
    expect(within(rows[1]).getByText('First backup')).toBeVisible();
  });

  it('says what a backup holds and what it does not hold, and which backups are kept', async () => {
    await ready();
    expect(screen.getByText(/A backup holds the definition of the model: tables, columns, measures, relationships, descriptions and AI settings\. It does not hold the data, permissions, role members or refresh schedules\./)).toBeVisible();
    expect(screen.getByText(/The first backup is always kept\. Besides it, only the most recent ones are kept, so download any you want to keep for good\./)).toBeVisible();
  });

  it('has an empty state that says when backups are made', async () => {
    await ready({ backups: [] });
    expect(screen.getByText('No backups yet. One is saved before every change, or you can create one now.')).toBeVisible();
  });

  it('downloads the ZIP of a backup, which needs no token, and says which one', async () => {
    const { backend, props } = await ready(two());
    click('Download ZIP: Original model');
    expect(await screen.findByText('The backup "Original model" was downloaded.')).toBeVisible();
    expect(backend.functions.improveBackupZip.invoke).toHaveBeenCalledWith({ runId: 'run-1', backupId: 'b0' }, { timeoutMs: 120_000 });
    expect(downloads).toHaveLength(1);
    expect(downloads[0].name).toBe('sales-model-backup.zip');
    expect(await readBlob(downloads[0].blob)).toBe('PK-backup');
    expect(props.withToken).not.toHaveBeenCalled();
  });

  it('shows a download that failed, next to the backups', async () => {
    await ready(two(), {}, (made) => { made.before = (name) => { if (name === 'improveBackupZip') throw new Error('The backup could not be read.'); }; });
    click('Download ZIP: Original model');
    expect(await screen.findByRole('alert')).toHaveTextContent('The backup could not be read.');
    expect(downloads).toHaveLength(0);
  });

  it('creates a backup now, with the user\'s token, and lists it first', async () => {
    const { backend } = await ready(two());
    click('Create a backup now');
    expect(await screen.findByText('A backup of the live model was saved.')).toBeVisible();
    expect(backend.functions.improveBackup.invoke).toHaveBeenCalledWith({ runId: 'run-1', userToken: token }, { timeoutMs: 245_000 });
    const rows = within(screen.getByRole('region', { name: 'Backups' })).getAllByRole('listitem');
    expect(rows).toHaveLength(3);
    expect(rows[0]).toHaveTextContent('Backup 1');
    expect(rows[0]).toHaveTextContent('Saved by you');
  });

  it('shows a backup that failed', async () => {
    await ready({}, {}, (made) => { made.before = (name) => { if (name === 'improveBackup') throw new Error('Your account cannot read this model (HTTP 403).'); }; });
    click('Create a backup now');
    expect(await screen.findByRole('alert')).toHaveTextContent('Your account cannot read this model (HTTP 403).');
    expect(screen.getByRole('button', { name: 'Create a backup now' })).toBeEnabled();
  });

  it('offers Restore only when the app may write, and otherwise says how to restore', async () => {
    await ready({ ...two(), writes: { enabled: false, reason: 'Off.' } });
    expect(screen.queryByRole('button', { name: /Restore this backup/ })).toBeNull();
    expect(screen.getByText('Restoring from this page is turned off. Download a backup and restore it through your pipeline.')).toBeVisible();
    expect(screen.getAllByRole('button', { name: /Download ZIP/ })).toHaveLength(2);
  });
});

describe('restoring a backup', () => {
  async function restoring() {
    const made = await ready({ backups: [backup(), backup({ id: 'b2', label: 'Before the apply', reason: 'before-apply', pristine: false, createdAt: '2026-11-11T09:00:00.000Z' })] });
    const trigger = screen.getByRole('button', { name: 'Restore this backup: Original model' });
    fireEvent.click(trigger);
    return { ...made, trigger, dialog: screen.getByRole('dialog') };
  }

  it('asks for the name of the model in a dialog that says what will happen and what is replaced', async () => {
    const { dialog } = await restoring();
    expect(dialog).toHaveAccessibleName('Restore the backup “Original model” to “Sales model”?');
    expect(dialog).toHaveAccessibleDescription('This replaces the definition of the live model with the one in this backup.');
    expect(within(dialog).getByText('The app saves a backup of the model as it is now, so that you can undo this.')).toBeVisible();
    expect(within(dialog).getByText(/Changes made to the model after this backup, by you or by others, are replaced\./)).toBeVisible();
    expect(within(dialog).getByRole('textbox', { name: /type the name of the model/i })).toHaveFocus();
    expect(within(dialog).getByRole('button', { name: 'Restore this backup' })).toBeDisabled();
  });

  it('restores the backup after the name is typed, shows the progress, verifies it, and hands the review on', async () => {
    const { backend, props } = await restoring();
    typeName('Sales model');
    click('Restore this backup', within(screen.getByRole('dialog')));
    expect(await (await barOnceStarted()).findByText('The backup was restored and checked.')).toBeVisible();
    expect(backend.functions.improveRestore.invoke).toHaveBeenCalledWith({ runId: 'run-1', backupId: 'b0', confirm: 'Sales model', userToken: token }, { timeoutMs: 120_000 });
    expect(backend.named('improveApply')).toHaveLength(0);
    expect(props.applyReviewState).toHaveBeenCalledTimes(1);
    expect(within(bar().getByRole('list', { name: 'Steps of the restore' })).getAllByRole('listitem').map((item) => item.textContent)).toEqual(['Done: Backup', 'Done: Restore', 'Done: Verify', 'Done: Done']);
    expect(bar().queryByRole('button', { name: 'Re-run the affected checks' })).toBeNull();
    click('Open the Review page', bar());
    expect(props.goTo).toHaveBeenCalledWith('review');
  });

  it('names the steps of a restore as a restore', async () => {
    const hold3 = hold();
    const made = await ready({ backups: [backup()] }, {}, (backend) => { backend.before = async (name) => { if (name === 'improveAdvance' && backend.named('improveAdvance').length === 3) await hold3.promise; }; });
    fireEvent.click(screen.getByRole('button', { name: 'Restore this backup: Original model' }));
    typeName('Sales model');
    click('Restore this backup', within(screen.getByRole('dialog')));
    const steps = await (await barOnceStarted()).findByRole('list', { name: 'Progress of the restore' });
    await waitFor(() => expect(within(steps).getAllByRole('listitem')[1]).toHaveTextContent('Current step: Restore'));
    expect(bar().getByText('Restoring a backup.')).toBeVisible();
    await act(async () => hold3.release());
    await bar().findByText('The backup was restored and checked.');
    expect(made.backend.named('improveAdvance')).toHaveLength(4);
  });

  it('leaves everything as it was when the dialog is cancelled', async () => {
    const { backend, trigger } = await restoring();
    typeName('Sales model');
    click('Cancel', within(screen.getByRole('dialog')));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(trigger).toHaveFocus();
    expect(backend.named('improveRestore')).toHaveLength(0);
  });

  it('shows in the dialog why a restore could not start, and writes nothing', async () => {
    const { backend, dialog } = await restoring();
    backend.before = (name) => { if (name === 'improveRestore') throw new Error('That backup was made for another model.'); };
    typeName('Sales model');
    click('Restore this backup', within(dialog));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('That backup was made for another model.');
    expect(backend.named('improveAdvance')).toHaveLength(0);
  });

  it('says that a restore that failed did not finish, and points to the backups', async () => {
    const { backend } = await restoring();
    backend.script = [...SCRIPTS.rolledBack];
    typeName('Sales model');
    click('Restore this backup', within(screen.getByRole('dialog')));
    expect(await (await barOnceStarted()).findByText('The restore did not finish. The model was put back as it was.')).toBeVisible();
    expect(bar().getByText('Your backup is listed under Backups. You can download it or restore it from there.')).toBeVisible();
  });
});

describe('after the pipeline has run', () => {
  it('reads the live model again with the user\'s token, says it matches, and hands the review on', async () => {
    const { backend, props } = await ready();
    click('Reload the model');
    expect(await screen.findByText('The live model matches what you exported.')).toBeVisible();
    expect(backend.functions.improveReload.invoke).toHaveBeenCalledWith({ runId: 'run-1', userToken: token }, { timeoutMs: 245_000 });
    expect(screen.getByText('The live model has the 2 changes you exported.')).toBeVisible();
    expect(props.applyReviewState).toHaveBeenCalledTimes(1);
    expect(props.applyReviewState.mock.calls[0][0]).toMatchObject({ run: { id: 'run-1' } });
    expect(screen.getByText('Reloaded the live model')).toBeVisible();
    click('Test the model with questions');
    expect(props.goTo).toHaveBeenCalledWith('evaluate');
    click('Open the Review page', within(screen.getByRole('region', { name: 'After a change outside this page' })));
    expect(props.goTo).toHaveBeenCalledWith('review');
  });

  it('says when the live model is different from what was exported, and what to do', async () => {
    await ready({}, {}, (made) => { made.reloadAnswer = { matched: 'different', message: 'Two files differ from the export.' }; });
    click('Reload the model');
    expect(await screen.findByText('The live model is different from the one that was reviewed.')).toBeVisible();
    expect(screen.getByText('Two files differ from the export.')).toBeVisible();
    expect(screen.getByText(/Someone may have changed it in another way, or the pipeline applied something else/)).toBeVisible();
    expect(screen.getByText(/load the model again on the Review page to start a new review/)).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Test the model with questions' })).toBeNull();
  });

  it('adopts a setting saved in Prep data for AI and runs the checks that read it again, on the Review page', async () => {
    const { props } = await ready({}, {}, (made) => {
      made.reloadAnswer = { matched: 'prep', message: 'The settings of Prep data for AI changed in Power BI (Copilot/Instructions/instructions.md). The review now reads them. 2 checks that read them need to be run again.', items: ['i30', 'i78'] };
    });
    click('Reload the model');
    expect(await screen.findByText('The review now reads what you saved in Prep data for AI.')).toBeVisible();
    expect(screen.getByText(/2 checks that read them need to be run again/)).toBeVisible();
    const card = within(screen.getByRole('region', { name: 'After a change outside this page' }));
    expect(card.queryByRole('button', { name: 'Open the Review page' })).toBeNull();
    click('Re-run the affected checks', card);
    expect(props.rerunItems).toHaveBeenCalledWith(['i30', 'i78']);
    click('Test the model with questions', card);
    expect(props.goTo).toHaveBeenCalledWith('evaluate');
  });
  it('re-runs every check that is out of date after a reload, the ones an earlier apply left included, in one go', async () => {
    const { props } = await ready({}, { results: [PASSING, OUT_OF_DATE] }, (made) => {
      made.reloadAnswer = { matched: 'prep', message: 'The settings of Prep data for AI changed in Power BI.', items: ['i30'] };
    });
    click('Reload the model');
    await screen.findByText('The review now reads what you saved in Prep data for AI.');
    click('Re-run the affected checks', within(screen.getByRole('region', { name: 'After a change outside this page' })));
    expect(props.rerunItems).toHaveBeenCalledWith(['i30', 'i16']);
  });
  it('says when the live model has not changed yet', async () => {
    await ready({}, {}, (made) => { made.reloadAnswer = { matched: 'unchanged', message: 'The model is as it was.' }; });
    click('Reload the model');
    expect(await screen.findByText('The live model has not changed yet.')).toBeVisible();
    expect(screen.getByText(/A pipeline may not have run, or it is still running/)).toBeVisible();
  });

  it('shows a reload that failed, next to the button, and says when the refreshed review cannot be read', async () => {
    const { props, backend } = await ready({}, {}, (made) => { made.before = (name) => { if (name === 'improveReload') throw new Error('Fabric could not read the model.'); }; });
    click('Reload the model');
    expect(await screen.findByRole('alert')).toHaveTextContent('Fabric could not read the model.');
    backend.before = () => undefined;
    props.applyReviewState.mockImplementation(() => { throw new Error('bad review'); });
    click('Reload the model');
    expect(await screen.findByRole('alert')).toHaveTextContent('The model changed, but this page could not read the refreshed review. Reload the app to see it.');
    expect(screen.getByText('The live model matches what you exported.')).toBeVisible();
  });
});

describe('the change log', () => {
  it('lists what happened newest first, with the kind, how it ended, what, when and who', async () => {
    await ready({
      changes: [
        change({ id: 'c1', at: '2026-11-10T08:00:00.000Z', kind: 'backup', summary: 'Saved the first backup' }),
        change({ id: 'c2', at: '2026-11-11T09:00:00.000Z', kind: 'apply', outcome: 'rolled_back', summary: 'The apply was rolled back', detail: 'The check found a difference.', actor: 'Ana Costa' }),
        change({ id: 'c3', at: '2026-11-11T10:00:00.000Z', kind: 'export', outcome: 'succeeded', summary: 'Exported 2 changes' }),
        change({ id: 'c4', at: '2026-11-11T08:00:00.000Z', kind: 'reload', outcome: 'info', summary: 'Reloaded the model', actor: '' }),
        change({ id: 'c5', at: '2026-11-11T07:00:00.000Z', kind: 'restore', outcome: 'failed', summary: 'The restore failed' }),
      ],
    });
    const rows = within(screen.getByRole('region', { name: 'Change log' })).getAllByRole('listitem');
    expect(rows).toHaveLength(5);
    ['Exported 2 changes', 'The apply was rolled back', 'Reloaded the model', 'The restore failed', 'Saved the first backup'].forEach((summary, index) => expect(rows[index], summary).toHaveTextContent(summary));
    expect(rows[0]).toHaveTextContent('Export');
    expect(rows[0]).toHaveTextContent('Succeeded');
    expect(rows[1]).toHaveTextContent('Apply');
    expect(rows[1]).toHaveTextContent('Rolled back');
    expect(rows[1]).toHaveTextContent('Ana Costa');
    expect(rows[1]).toHaveTextContent('The check found a difference.');
    expect(rows[2]).toHaveTextContent('Note');
    expect(rows[3]).toHaveTextContent('Failed');
    expect(rows[4]).toHaveTextContent('Backup');
  });

  it('has an empty state', async () => {
    await ready({ changes: [] });
    expect(screen.getByText('Nothing has happened yet. Exports, backups and applied changes will be listed here.')).toBeVisible();
  });

  it('says in words which checks a change touched, where the server wrote them as a list of ids', async () => {
    await ready({
      changes: [
        change({ id: 'c1', summary: 'Applied 2 proposals', detail: 'items:i16,i17' }),
        change({ id: 'c2', at: '2026-11-11T08:00:00.000Z', summary: 'Reloaded the model', detail: 'items:' }),
        change({ id: 'c3', at: '2026-11-11T07:00:00.000Z', summary: 'Exported 1 proposal', detail: 'Two files.;items:i30' }),
      ],
    });
    const log = within(screen.getByRole('region', { name: 'Change log' }));
    expect(log.getByText('Checks affected: i16, i17.')).toBeVisible();
    expect(log.getByText('Two files. Checks affected: i30.')).toBeVisible();
    expect(screen.queryByText(/items:/)).toBeNull();
  });
});

describe('keyboard focus', () => {
  it('keeps the focus on the Propose button while the agent works and when the proposal arrives', async () => {
    const gate = hold();
    const { backend } = await ready({}, {}, (made) => { made.before = async (name) => { if (name === 'improvePropose') await gate.promise; }; });
    const propose = screen.getByRole('button', { name: 'Propose: Measures have descriptions' });
    propose.focus();
    fireEvent.click(propose);
    expect(await screen.findByText('Working...')).toBeVisible();
    expect(propose).toHaveFocus();
    expect(propose).toHaveAttribute('aria-disabled', 'true');
    expect(propose).not.toBeDisabled();
    fireEvent.click(propose);
    expect(backend.named('improvePropose')).toHaveLength(1);
    await act(async () => gate.release());
    await screen.findByText('A proposal for "Measures have descriptions" is ready below.');
    expect(propose).toHaveAccessibleName('View the proposal for Measures have descriptions');
    expect(propose).toHaveTextContent('View proposal');
    expect(propose).not.toHaveAttribute('aria-disabled');
    expect(propose).toHaveFocus();
  });

  it('moves the focus to Stop while the quick wins run, and back to Propose all quick wins when they are done', async () => {
    const gate = hold();
    await ready({}, {}, (made) => { made.before = async (name) => { if (name === 'improvePropose' && made.named('improvePropose').length === 1) await gate.promise; }; });
    click('Propose all quick wins');
    const stop = await screen.findByRole('button', { name: 'Stop after this one' });
    expect(stop).toHaveFocus();
    fireEvent.click(stop);
    await act(async () => gate.release());
    await screen.findByText(/Stopped as you asked/);
    expect(screen.getByRole('button', { name: 'Propose all quick wins' })).toHaveFocus();
  });

  it('puts the focus back on Discard when the user keeps the proposal, and on the step\'s heading once it is discarded', async () => {
    await ready(withProposals(proposal(), reviewProposal()));
    click('Discard the proposal: Describe 4 measures');
    fireEvent.click(screen.getByRole('button', { name: 'Keep it' }));
    expect(screen.getByRole('button', { name: 'Discard the proposal: Describe 4 measures' })).toHaveFocus();
    click('Discard the proposal: Describe 4 measures');
    click('Yes, discard');
    await screen.findByText('The proposal was discarded.');
    expect(screen.getByRole('heading', { name: 'Review the proposals' })).toHaveFocus();
  });

  it('does not take the focus when the page opens', async () => {
    await ready(withProposals(proposal()));
    expect(document.body).toHaveFocus();
  });
});

describe('structure and accessibility', () => {
  it('puts every block of the page in a named region, in reading order', async () => {
    await ready(withProposals(proposal()));
    const names = ['Improve the model', 'Tell the agent about your model', 'Plan', 'Review the proposals', 'Apply', 'Backups', 'After a change outside this page', 'Change log'];
    const regions = names.map((name) => screen.getByRole('region', { name }));
    for (let index = 1; index < regions.length; index++) {
      expect(regions[index - 1].compareDocumentPosition(regions[index]) & Node.DOCUMENT_POSITION_FOLLOWING, names[index]).toBeTruthy();
    }
    expect(screen.queryAllByRole('heading', { level: 1 })).toHaveLength(0);
  });

  it('makes the Apply bar stick to the bottom of the screen without hiding the cards below it', async () => {
    await ready(withProposals(proposal()));
    const region = screen.getByRole('region', { name: 'Apply' });
    expect(region).toHaveClass('sticky', 'bottom-3');
    for (const ancestor of [region.parentElement!, region.parentElement!.parentElement!]) expect(ancestor.className).not.toMatch(/overflow-(hidden|auto)/);
  });

  it('gives every control a name, and every button a name that starts with its visible words', async () => {
    await ready(withProposals(proposal(), reviewProposal(), draftProposal()));
    for (const control of [...screen.getAllByRole('button'), ...screen.getAllByRole('checkbox'), ...screen.getAllByRole('radio'), ...screen.getAllByRole('textbox')]) {
      const name = control.getAttribute('aria-label') ?? control.textContent ?? '';
      expect(name.trim() || control.getAttribute('aria-labelledby') || (control as HTMLInputElement).labels?.length, control.outerHTML.slice(0, 120)).toBeTruthy();
    }
    for (const button of screen.getAllByRole('button')) {
      const label = button.getAttribute('aria-label');
      const visible = (button.textContent ?? '').replace(/\s+/g, ' ').trim();
      if (label && visible) expect(label.toLowerCase(), label).toContain(visible.split('·')[0].trim().toLowerCase().split(' ')[0]);
    }
  });

  it('announces what is running and what happened through live regions', async () => {
    await ready();
    const live = screen.getAllByRole('status');
    expect(live.length).toBeGreaterThan(3);
    expect(live[0]).toHaveAttribute('aria-live', 'polite');
  });

  it('labels the form controls of the first step and groups the options', async () => {
    await ready();
    expect(screen.getByRole('group', { name: 'How will people use this model?' })).toBeVisible();
    expect(screen.getByRole('group', { name: 'How stable is the model?' })).toBeVisible();
    expect(within(screen.getByRole('group', { name: 'How stable is the model?' })).getAllByRole('radio')).toHaveLength(3);
    expect(screen.getByRole('textbox', { name: /What is the model for/ })).toHaveAccessibleDescription(/For example: Sales and margin/);
  });

  it('starts again for another model, with nothing of the first one left', async () => {
    const backend = createBackend(withProposals(proposal(), reviewProposal()));
    const props = pageProps(backend);
    const { rerender } = render(<ImprovePage {...props} />);
    await screen.findByRole('heading', { name: 'Plan' });
    fireEvent.click(article('Rename 2 columns').getByRole('checkbox'));
    expect(bar().getByText('2 changes selected: 1 safe, 1 needs review.')).toBeVisible();
    backend.state = statePayload();
    rerender(<ImprovePage {...props} run={{ ...RUN, id: 'run-2', displayName: 'Budget model' }} />);
    expect(screen.getByText('Loading the improvement plan...')).toBeVisible();
    await screen.findByRole('heading', { name: 'Plan' });
    expect(screen.queryByRole('region', { name: 'Apply' })).toBeNull();
    expect(backend.functions.improveState.invoke).toHaveBeenLastCalledWith({ runId: 'run-2' }, { timeoutMs: 90_000 });
  });
});

describe('telling the shell what the page is doing', () => {
  describe('the number of proposals that wait, for the tab', () => {
    it('says it does not know while the plan loads, then counts every proposal that is not out of date', async () => {
      const reportCount = vi.fn();
      await ready(withProposals(proposal(), reviewProposal(), draftProposal(), blockedProposal(), staleProposal()), { reportCount });
      await eventually(reportCount, [null, 4]);
    });

    it('says it does not know when the plan cannot be loaded, and gives the number once a new try works', async () => {
      const reportCount = vi.fn();
      setup(withProposals(proposal()), { reportCount }, (made) => {
        let attempts = 0;
        made.before = (name) => { if (name === 'improveState' && ++attempts <= 3) throw new Error('The database is busy.'); };
      });
      await screen.findByRole('alert');
      await settled();
      expect(calls(reportCount)).toEqual([null]);
      click('Try again');
      await screen.findByRole('heading', { name: 'Plan' });
      await eventually(reportCount, [null, 1]);
    });

    it('gives 0 when nothing waits, follows proposals as they are made and discarded, and stays quiet when the number does not change', async () => {
      const reportCount = vi.fn();
      await ready({}, { reportCount });
      await eventually(reportCount, [null, 0]);
      click('Propose: Measures have descriptions');
      await screen.findByText('A proposal for "Measures have descriptions" is ready below.');
      await eventually(reportCount, [null, 0, 1]);
      fireEvent.change(screen.getByRole('textbox', { name: /What is the model for/ }), { target: { value: 'Retail.' } });
      click('Save answers');
      await screen.findByText('Your answers were saved. The agent uses them for the next proposals.');
      await settled();
      expect(calls(reportCount)).toEqual([null, 0, 1]);
      click('Discard the proposal: Describe measures for i16');
      click('Yes, discard');
      await screen.findByText('The proposal was discarded.');
      await eventually(reportCount, [null, 0, 1, 0]);
    });

    it('stops counting a proposal that went out of date, as the model changed after it was made', async () => {
      const reportCount = vi.fn();
      const { backend } = await ready(withProposals(proposal(), reviewProposal()), { reportCount });
      await eventually(reportCount, [null, 2]);
      backend.state.proposals = backend.state.proposals.map((entry) => ({ ...entry, stale: true }));
      click('Reload the model');
      await screen.findByText('The live model has the 2 changes you exported.');
      await eventually(reportCount, [null, 2, 0]);
    });

    it('leaves the number as it was when the page goes away, so that the tab keeps showing it, and starts from "not known" for another model', async () => {
      const reportCount = vi.fn();
      const backend = createBackend(withProposals(proposal(), reviewProposal()));
      const props = pageProps(backend, { reportCount });
      const { rerender, unmount } = render(<ImprovePage {...props} />);
      await screen.findByRole('heading', { name: 'Plan' });
      await eventually(reportCount, [null, 2]);
      backend.state = statePayload();
      rerender(<ImprovePage {...props} run={{ ...RUN, id: 'run-2', displayName: 'Budget model' }} />);
      await eventually(reportCount, [null, 2, null, 0]);
      unmount();
      await settled();
      expect(calls(reportCount)).toEqual([null, 2, null, 0]);
    });
  });

  describe('what stops when the page is left', () => {
    it('says nothing while the page only waits for the user', async () => {
      const setBusy = vi.fn();
      await ready(withProposals(proposal()), { setBusy });
      fireEvent.click(bar().getByRole('button', { name: /^Back up and apply/ }));
      typeName('Sales model');
      await settled();
      expect(setBusy).not.toHaveBeenCalled();
    });

    it('says a proposal is being prepared while the agent works, and clears it when the proposal is ready', async () => {
      const setBusy = vi.fn();
      const gate = hold();
      await ready({}, { setBusy }, (backend) => { backend.before = async (name) => { if (name === 'improvePropose') await gate.promise; }; });
      expect(setBusy).not.toHaveBeenCalled();
      click('Propose: Measures have descriptions');
      await eventually(setBusy, ['A proposal is being prepared.']);
      await act(async () => gate.release());
      await screen.findByText('A proposal for "Measures have descriptions" is ready below.');
      await eventually(setBusy, ['A proposal is being prepared.', null]);
    });

    it('says it once for the whole of "Propose all quick wins", with no gap between the proposals', async () => {
      const setBusy = vi.fn();
      const { backend } = await ready({}, { setBusy });
      click('Propose all quick wins');
      await screen.findByText('4 proposals are ready below.');
      expect(backend.named('improvePropose')).toHaveLength(4);
      await eventually(setBusy, ['A proposal is being prepared.', null]);
    });

    it('clears it when the agent fails', async () => {
      const setBusy = vi.fn();
      await ready({}, { setBusy }, (backend) => { backend.before = (name) => { if (name === 'improvePropose') throw new Error('The agent did not finish in time.'); }; });
      click('Propose: Measures have descriptions');
      await screen.findByRole('alert');
      await eventually(setBusy, ['A proposal is being prepared.', null]);
    });

    it('says a change is being applied to the model from the moment the user confirms, through every step, until the result is shown', async () => {
      const setBusy = vi.fn();
      const start = hold();
      const third = hold();
      const { backend } = await ready(withProposals(proposal()), { setBusy }, (made) => {
        made.before = async (name) => {
          if (name === 'improveApply') await start.promise;
          if (name === 'improveAdvance' && made.named('improveAdvance').length === 3) await third.promise;
        };
      });
      fireEvent.click(bar().getByRole('button', { name: /^Back up and apply/ }));
      typeName('Sales model');
      click(/^Back up and apply/, within(screen.getByRole('dialog')));
      await eventually(setBusy, ['A change is being applied to the model.']);
      expect(backend.named('improveAdvance')).toHaveLength(0);
      await act(async () => start.release());
      await waitFor(() => expect(backend.named('improveAdvance')).toHaveLength(3));
      await settled();
      expect(calls(setBusy)).toEqual(['A change is being applied to the model.']);
      await act(async () => third.release());
      await bar().findByText('The changes were applied and checked.');
      await eventually(setBusy, ['A change is being applied to the model.', null]);
    });

    it('clears it when the apply could not start, so that nothing holds the person back for nothing', async () => {
      const setBusy = vi.fn();
      await ready(withProposals(proposal()), { setBusy }, (made) => { made.before = (name) => { if (name === 'improveApply') throw new Error('You need Read and Write permission on the model.'); }; });
      fireEvent.click(bar().getByRole('button', { name: /^Back up and apply/ }));
      typeName('Sales model');
      click(/^Back up and apply/, within(screen.getByRole('dialog')));
      await within(screen.getByRole('dialog')).findByRole('alert');
      await eventually(setBusy, ['A change is being applied to the model.', null]);
    });

    it('keeps saying it while an apply that stopped half way waits for Continue, and until it is done', async () => {
      const setBusy = vi.fn();
      const { backend } = await ready({ ...withProposals(proposal()), operation: operation({ state: 'updating', message: 'Writing the changes to the model...' }) }, { setBusy });
      await eventually(setBusy, ['A change is being applied to the model.']);
      backend.script = [SCRIPTS.success[3]];
      click('Continue', bar());
      await bar().findByText('The changes were applied and checked.');
      await eventually(setBusy, ['A change is being applied to the model.', null]);
    });

    it('keeps saying it when the connection is lost during an apply, because the operation is not finished', async () => {
      const setBusy = vi.fn();
      await ready(withProposals(proposal()), { setBusy }, (made) => { made.before = (name) => { if (name === 'improveAdvance') throw unauthorized(); }; });
      fireEvent.click(bar().getByRole('button', { name: /^Back up and apply/ }));
      typeName('Sales model');
      click(/^Back up and apply/, within(screen.getByRole('dialog')));
      expect(await bar().findByText(/This apply is not finished, and nothing is carrying it on right now/)).toBeVisible();
      await settled();
      expect(calls(setBusy)).toEqual(['A change is being applied to the model.']);
    });

    it('says a backup is being restored for a restore, from the confirmation until the result', async () => {
      const setBusy = vi.fn();
      await ready({}, { setBusy });
      fireEvent.click(screen.getByRole('button', { name: 'Restore this backup: Original model' }));
      typeName('Sales model');
      click('Restore this backup', within(screen.getByRole('dialog')));
      expect(await (await barOnceStarted()).findByText('The backup was restored and checked.')).toBeVisible();
      await eventually(setBusy, ['A backup is being restored.', null]);
    });

    it('says it for a restore that was left unfinished, as soon as the page knows about it', async () => {
      const setBusy = vi.fn();
      await ready({ operation: operation({ kind: 'restore', state: 'updating', message: 'Writing the backup to the model...' }) }, { setBusy });
      await eventually(setBusy, ['A backup is being restored.']);
    });

    it('does not count the short actions: an export, a backup, a reload, saving the answers or asking for a suggestion for them', async () => {
      const setBusy = vi.fn();
      await ready(withProposals(proposal()), { setBusy });
      click('Export for CI/CD', bar());
      await bar().findByText(/Your export was downloaded/);
      click('Create a backup now');
      await screen.findByText('A backup of the live model was saved.');
      click('Reload the model');
      await screen.findByText('The live model has the 2 changes you exported.');
      click('Suggest context from model');
      await screen.findByRole('region', { name: 'Suggested business context' });
      await settled();
      expect(setBusy).not.toHaveBeenCalled();
    });

    it('clears the reason when the page is left in the middle of work, and says nothing after that', async () => {
      const setBusy = vi.fn();
      const gate = hold();
      const { view } = await ready({}, { setBusy }, (made) => { made.before = async (name) => { if (name === 'improvePropose') await gate.promise; }; });
      click('Propose: Measures have descriptions');
      await eventually(setBusy, ['A proposal is being prepared.']);
      view.unmount();
      expect(setBusy).toHaveBeenLastCalledWith(null);
      gate.release();
      await settled();
      expect(calls(setBusy)).toEqual(['A proposal is being prepared.', null]);
    });

    it('clears the reason when the page is left while an operation waits for Continue', async () => {
      const setBusy = vi.fn();
      const { view } = await ready({ ...withProposals(proposal()), operation: operation({ state: 'updating' }) }, { setBusy });
      await eventually(setBusy, ['A change is being applied to the model.']);
      view.unmount();
      expect(calls(setBusy)).toEqual(['A change is being applied to the model.', null]);
    });

    it('clears the reason when an idle page is left, so that the shell never keeps one', async () => {
      const setBusy = vi.fn();
      const { view } = await ready({}, { setBusy });
      await settled();
      view.unmount();
      expect(calls(setBusy)).toEqual([null]);
    });

    it('uses the functions the shell handed over last, even when it hands over new ones on every render', async () => {
      const first = vi.fn();
      const second = vi.fn();
      const gate = hold();
      const backend = createBackend({});
      backend.before = async (name) => { if (name === 'improvePropose') await gate.promise; };
      const props = pageProps(backend, { setBusy: first });
      const { rerender } = render(<ImprovePage {...props} />);
      await screen.findByRole('heading', { name: 'Plan' });
      rerender(<ImprovePage {...props} setBusy={second} />);
      click('Propose: Measures have descriptions');
      await waitFor(() => expect(second).toHaveBeenCalledWith('A proposal is being prepared.'));
      expect(first).not.toHaveBeenCalled();
      await act(async () => gate.release());
      await screen.findByText('A proposal for "Measures have descriptions" is ready below.');
    });

    it('sends the same values under React strict mode, which runs every effect twice', async () => {
      const setBusy = vi.fn();
      const reportCount = vi.fn();
      const backend = createBackend(withProposals(proposal()));
      render(<StrictMode><ImprovePage {...pageProps(backend, { setBusy, reportCount })} /></StrictMode>);
      await screen.findByRole('heading', { name: 'Plan' });
      await eventually(reportCount, [null, 1]);
      click('Propose: Columns have clear names');
      await screen.findByText(/A proposal for "Columns have clear names" is ready below\./);
      await waitFor(() => expect(setBusy).toHaveBeenLastCalledWith(null));
      expect(calls(setBusy).filter((reason) => reason !== null)).toEqual(['A proposal is being prepared.']);
      await eventually(reportCount, [null, 1, 2]);
    });
  });

  describe('when the shell does not offer them', () => {
    it('works the same, through a proposal, an apply and leaving the page, with no setBusy and no reportCount', async () => {
      const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const { props, view } = await ready(withProposals(proposal()));
      expect(props.setBusy).toBeUndefined();
      expect(props.reportCount).toBeUndefined();
      click('Propose: Columns have clear names');
      await screen.findByText(/A proposal for "Columns have clear names" is ready below\./);
      fireEvent.click(bar().getByRole('button', { name: /^Back up and apply/ }));
      typeName('Sales model');
      click(/^Back up and apply/, within(screen.getByRole('dialog')));
      expect(await bar().findByText('The changes were applied and checked.')).toBeVisible();
      view.unmount();
      expect(errors).not.toHaveBeenCalled();
    });
  });
});

describe('the choice of a proposal that was made again', () => {
  const consent = () => article('Rename 2 columns').getByRole('checkbox');
  /** The model changed after the proposals were made, as a reload of the live model finds out: the proposals that were made on the old version are out of date. */
  async function modelChanged(backend: Backend) {
    backend.state.proposals = backend.state.proposals.map((entry) => (entry.id === 'p-i17' ? { ...entry, stale: true } : entry));
    click('Reload the model');
    await screen.findByText('The live model has the 2 changes you exported.');
    expect(article('Rename 2 columns').getByText('Out of date', { selector: 'span' })).toBeVisible();
  }
  /** What the agent makes the second time: the server gives it the id of the first one, with other edits. */
  const otherEdits = () => reviewProposal({
    summary: 'Gives the quantity column a business name.',
    ops: [{ path: 'definition/tables/Sales.tmdl', kind: 'rename', risk: 'review', object: 'Sales[qty] -> Sales[Quantity]', note: 'Renames a column: reports that use it can break' }],
  });

  it('does not tick a proposal that was made again with the id of one the user ticked: it is another proposal, with a diff the user has not seen', async () => {
    const { backend } = await ready(withProposals(proposal(), reviewProposal()));
    fireEvent.click(consent());
    expect(consent()).toBeChecked();
    expect(bar().getByText('2 changes selected: 1 safe, 1 needs review.')).toBeVisible();
    await modelChanged(backend);
    expect(consent()).not.toBeChecked();
    expect(bar().getByText('1 change selected: 1 safe.')).toBeVisible();
    backend.propose = otherEdits;
    click('Propose again', article('Rename 2 columns'));
    expect(await screen.findByText('A proposal for "Rename 2 columns" is ready below.')).toBeVisible();
    expect(backend.state.proposals.find((entry) => entry.itemId === 'i17')?.id).toBe('p-i17');
    const card = article('Rename 2 columns');
    expect(card.getByText('Gives the quantity column a business name.')).toBeVisible();
    expect(card.getByText('Sales[qty] -> Sales[Quantity]')).toBeVisible();
    expect(consent()).toBeEnabled();
    expect(consent()).not.toBeChecked();
    expect(bar().getByText('1 change selected: 1 safe.')).toBeVisible();
    expect(bar().getByRole('button', { name: 'Back up and apply 1 change' })).toBeVisible();
    fireEvent.click(consent());
    expect(bar().getByText('2 changes selected: 1 safe, 1 needs review.')).toBeVisible();
  });

  it('shows nothing selected, and no Apply bar, when the only proposal that was ticked is made again', async () => {
    const { backend } = await ready(withProposals(reviewProposal()));
    expect(screen.queryByRole('region', { name: 'Apply' })).toBeNull();
    fireEvent.click(consent());
    expect(bar().getByText('1 change selected: 0 safe, 1 needs review.')).toBeVisible();
    await modelChanged(backend);
    expect(screen.queryByRole('region', { name: 'Apply' })).toBeNull();
    backend.propose = otherEdits;
    click('Propose again', article('Rename 2 columns'));
    expect(await screen.findByText('A proposal for "Rename 2 columns" is ready below.')).toBeVisible();
    expect(consent()).not.toBeChecked();
    expect(screen.queryByRole('region', { name: 'Apply' })).toBeNull();
    expect(screen.getByText('Select the changes you want to export or apply, and the Apply bar appears.')).toBeVisible();
  });

  it('says in the Apply bar that nothing is selected, and leaves its buttons off, when the bar is still there for an export', async () => {
    const { backend } = await ready(withProposals(reviewProposal()));
    fireEvent.click(consent());
    click('Export for CI/CD', bar());
    await bar().findByText(/Your export was downloaded/);
    await modelChanged(backend);
    backend.propose = otherEdits;
    click('Propose again', article('Rename 2 columns'));
    expect(await screen.findByText('A proposal for "Rename 2 columns" is ready below.')).toBeVisible();
    expect(consent()).not.toBeChecked();
    expect(bar().getByText('Nothing is selected.')).toBeVisible();
    expect(bar().getByRole('button', { name: 'Export for CI/CD' })).toBeDisabled();
    expect(bar().getByRole('button', { name: 'Back up and apply 0 changes' })).toBeDisabled();
  });

  it('does not tick a proposal that is proposed again after the first one was discarded', async () => {
    await ready(withProposals(proposal(), reviewProposal()));
    fireEvent.click(consent());
    expect(bar().getByText('2 changes selected: 1 safe, 1 needs review.')).toBeVisible();
    click('Discard the proposal: Rename 2 columns');
    click('Yes, discard');
    expect(await screen.findByText('The proposal was discarded.')).toBeVisible();
    expect(screen.queryByRole('article', { name: 'Rename 2 columns' })).toBeNull();
    expect(bar().getByText('1 change selected: 1 safe.')).toBeVisible();
    click('Propose: Columns have clear names');
    expect(await screen.findByText('A proposal for "Columns have clear names" is ready below.')).toBeVisible();
    expect(consent()).not.toBeChecked();
    expect(bar().getByText('1 change selected: 1 safe.')).toBeVisible();
  });

  it('starts a safe proposal that was made again from its default, which is selected, whatever was chosen before', async () => {
    const { backend } = await ready(withProposals(proposal()));
    const safe = () => article('Describe 4 measures').getByRole('checkbox');
    fireEvent.click(safe());
    expect(safe()).not.toBeChecked();
    backend.state.proposals = backend.state.proposals.map((entry) => ({ ...entry, stale: true }));
    click('Reload the model');
    await screen.findByText('The live model has the 2 changes you exported.');
    click('Propose again', article('Describe 4 measures'));
    expect(await screen.findByText('A proposal for "Describe 4 measures" is ready below.')).toBeVisible();
    expect(article('Describe measures for i16').getByRole('checkbox')).toBeChecked();
    expect(bar().getByText('1 change selected: 1 safe.')).toBeVisible();
  });

  it('keeps what was ticked on a proposal that did not change, through everything else the page does', async () => {
    const { backend } = await ready(withProposals(proposal(), reviewProposal()));
    fireEvent.click(consent());
    backend.reloadAnswer = { matched: 'unchanged', message: 'The model in Fabric is the same as the one that was reviewed. There is nothing to reload.' };
    click('Reload the model');
    await screen.findByText('The model in Fabric is the same as the one that was reviewed. There is nothing to reload.');
    click('Create a backup now');
    await screen.findByText('A backup of the live model was saved.');
    click('Propose: AI instructions are set');
    expect(await screen.findByText('A proposal for "AI instructions are set" is ready below.')).toBeVisible();
    expect(consent()).toBeChecked();
    expect(bar().getByText('2 changes selected: 1 safe, 1 needs review.')).toBeVisible();
  });
});

describe('what was typed in step 1 and not saved', () => {
  /** The text of step 1; a form that is folded away is hidden from the accessibility tree, and so is asked for with `hidden`. */
  const business = (hidden = false) => screen.getByRole('textbox', { name: /What is the model for/, hidden });
  const SAVED = { consumption: 'reports', stability: 'stable', business: 'Retail sales.' } as const;
  /** The page is opened again for the same review, as when the person goes to another tab and comes back. */
  async function comeBack(props: Setup['props'], run: PageProps['run'] = RUN) {
    const view = render(<ImprovePage {...props} run={run} />);
    await screen.findByRole('heading', { name: 'Plan' });
    return view;
  }

  it('comes back when the page is left and opened again, with the form open so that it is seen, and can still be saved', async () => {
    const first = await ready({ context: { ...SAVED } });
    fireEvent.click(screen.getByRole('button', { name: /Edit answers/ }));
    fireEvent.change(business(), { target: { value: 'Retail sales and margin for the finance team.' } });
    fireEvent.click(screen.getByRole('radio', { name: /Still changing/ }));
    first.view.unmount();
    expect(screen.queryByRole('textbox', { name: /What is the model for/ })).toBeNull();
    await comeBack(first.props);
    expect(screen.getByRole('button', { name: /Edit answers/ })).toHaveAttribute('aria-expanded', 'true');
    expect(business()).toHaveValue('Retail sales and margin for the finance team.');
    expect(business()).toBeVisible();
    expect(screen.getByRole('radio', { name: /Still changing/ })).toBeChecked();
    expect(screen.getByRole('radio', { name: /In reports and dashboards/ })).toBeChecked();
    expect(screen.getByText('You have changes that are not saved yet.')).toBeVisible();
    click('Save answers');
    expect(await screen.findByText('Your answers were saved. The agent uses them for the next proposals.')).toBeVisible();
    expect(JSON.parse(first.backend.functions.improveSaveContext.invoke.mock.calls[0][0].contextJson)).toEqual({ consumption: 'reports', stability: 'changing', business: 'Retail sales and margin for the finance team.' });
  });

  it('comes back as many times as the page is left, until it is saved', async () => {
    const first = await ready();
    fireEvent.change(business(), { target: { value: 'Retail.' } });
    first.view.unmount();
    const second = await comeBack(first.props);
    expect(business()).toHaveValue('Retail.');
    fireEvent.change(business(), { target: { value: 'Retail sales.' } });
    second.unmount();
    await comeBack(first.props);
    expect(business()).toHaveValue('Retail sales.');
    expect(screen.getByText('You have changes that are not saved yet.')).toBeVisible();
  });

  it('is let go of when it is saved: the page that comes back shows what was saved, folded', async () => {
    const first = await ready();
    fireEvent.change(business(), { target: { value: 'Retail sales.' } });
    click('Save answers');
    await screen.findByText('Your answers were saved. The agent uses them for the next proposals.');
    first.view.unmount();
    await comeBack(first.props);
    expect(screen.getByRole('button', { name: /Edit answers/ })).toHaveAttribute('aria-expanded', 'false');
    expect(business(true)).toHaveValue('Retail sales.');
    expect(screen.queryByText('You have changes that are not saved yet.')).toBeNull();
  });

  it('is let go of when it is typed back to what was saved, as there is nothing left to keep', async () => {
    const first = await ready({ context: { ...SAVED } });
    fireEvent.click(screen.getByRole('button', { name: /Edit answers/ }));
    fireEvent.change(business(), { target: { value: 'Something else.' } });
    fireEvent.change(business(), { target: { value: 'Retail sales.' } });
    first.view.unmount();
    await comeBack(first.props);
    expect(screen.getByRole('button', { name: /Edit answers/ })).toHaveAttribute('aria-expanded', 'false');
    expect(business(true)).toHaveValue('Retail sales.');
    expect(screen.queryByText('You have changes that are not saved yet.')).toBeNull();
  });

  it('is kept when saving failed, so that nothing typed is lost by a failure and a visit to another tab', async () => {
    const first = await ready({}, {}, (made) => { made.before = (name) => { if (name === 'improveSaveContext') throw new Error('Your answers could not be saved.'); }; });
    fireEvent.change(business(), { target: { value: 'Retail.' } });
    click('Save answers');
    expect(await screen.findByRole('alert')).toHaveTextContent('Your answers could not be saved.');
    first.view.unmount();
    await comeBack(first.props);
    expect(business()).toHaveValue('Retail.');
    expect(screen.getByText('You have changes that are not saved yet.')).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('belongs to its review: another review never shows it, and opening another review lets it go', async () => {
    const first = await ready();
    fireEvent.change(business(), { target: { value: 'Retail.' } });
    first.view.unmount();
    const other = await comeBack(first.props, { ...RUN, id: 'run-2', displayName: 'Budget model' });
    expect(business()).toHaveValue('');
    expect(screen.queryByText('You have changes that are not saved yet.')).toBeNull();
    other.unmount();
    await comeBack(first.props);
    expect(business()).toHaveValue('');
    expect(screen.queryByText('You have changes that are not saved yet.')).toBeNull();
  });

  it('is kept when another part of the page works, and the form is not reset by what the agent does', async () => {
    await ready();
    fireEvent.change(business(), { target: { value: 'Retail.' } });
    fireEvent.click(screen.getByRole('radio', { name: /Both/ }));
    click('Propose: Measures have descriptions');
    await screen.findByText('A proposal for "Measures have descriptions" is ready below.');
    expect(business()).toHaveValue('Retail.');
    expect(screen.getByText('You have changes that are not saved yet.')).toBeVisible();
  });
});

describe('coming back to a proposal that was being prepared when the page was left', () => {
  const BUSY = 'A proposal is being prepared.';
  const REMAINING = 'The remaining findings were not proposed: choose Propose all quick wins again.';
  const looking = (title = 'Measures have descriptions') => `A proposal for “${title}” was being prepared when you left. Looking for its result…`;
  const inFlight = (overrides: Partial<InFlight> = {}): InFlight => ({ itemId: 'i16', title: 'Measures have descriptions', queued: 0, startedAt: Date.now(), ...overrides });

  /**
   * The person leaves while the agent works on a proposal: the call goes on, on the server, and nobody is there to read what it makes.
   * `held` is the call of the agent that does not finish until the gate is released ("Propose all quick wins" makes four calls, one after the other).
   */
  async function leaveMidProposal({ initial = {}, overrides = {}, button = 'Propose: Measures have descriptions', held = 1 }: {
    initial?: Partial<StatePayload>; overrides?: Partial<PageProps>; button?: string; held?: number;
  } = {}) {
    const gate = hold();
    let asked = 0;
    const { backend, props, view } = setup(initial, overrides, (made) => {
      made.before = async (name) => { if (name === 'improvePropose' && ++asked === held) await gate.promise; };
    });
    await screen.findByRole('heading', { name: 'Plan' });
    click(button);
    await waitFor(() => expect(backend.named('improvePropose')).toHaveLength(held));
    view.unmount();
    return { backend, props, gate };
  }
  /** The page is opened again for the same review (or for another one), as when the person goes to another tab and comes back. */
  async function comeBack(props: Setup['props'], run: PageProps['run'] = RUN) {
    const view = render(<ImprovePage {...props} run={run} />);
    await screen.findByRole('heading', { name: 'Plan' });
    return view;
  }
  /** How many times the state was asked for, once the page has had time to ask again if it was going to. */
  const asked = (backend: Backend) => backend.named('improveState').length;
  const stopsAsking = async (backend: Backend) => {
    const before = asked(backend);
    await settled(30);
    expect(asked(backend)).toBe(before);
  };

  describe('when the proposal arrives', () => {
    it('says what it is looking for, asks again and again, and says in the notes that the proposal arrived, without moving the focus', async () => {
      const setBusy = vi.fn();
      const { backend, props, gate } = await leaveMidProposal({ overrides: { setBusy } });
      await eventually(setBusy, [BUSY, null]);
      expect(asked(backend)).toBe(1);
      await comeBack(props);
      expect(screen.getByText(looking())).toBeVisible();
      expect(screen.getByText(looking()).closest('[role="status"]')).toHaveAttribute('aria-live', 'polite');
      await eventually(setBusy, [BUSY, null, BUSY]);
      expect(screen.getByRole('button', { name: 'Propose: Columns have clear names' })).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Propose all quick wins' })).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Reload the model' })).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Create a backup now' })).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Save answers' })).toBeDisabled();
      await waitFor(() => expect(asked(backend)).toBeGreaterThanOrEqual(5));
      expect(screen.getByText('No proposals yet. Choose Propose on an item above to ask the agent for one.')).toBeVisible();
      expect(screen.queryByText('The proposal arrived.')).toBeNull();
      await act(async () => gate.release());
      expect(await screen.findByText('The proposal arrived.')).toBeVisible();
      expect(article('Describe measures for i16').getByText('Safe')).toBeVisible();
      expect(screen.queryByText(/Looking for its result/)).toBeNull();
      await eventually(setBusy, [BUSY, null, BUSY, null]);
      expect(screen.getByRole('button', { name: 'Propose: Columns have clear names' })).toBeEnabled();
      expect(screen.getByRole('button', { name: 'Reload the model' })).toBeEnabled();
      expect(document.body).toHaveFocus();
      await stopsAsking(backend);
    });

    it('shows the proposal in the plan too, as one that is ready to view', async () => {
      const { props, gate } = await leaveMidProposal();
      await comeBack(props);
      await act(async () => gate.release());
      await screen.findByText('The proposal arrived.');
      expect(screen.getByRole('button', { name: 'View the proposal for Measures have descriptions' })).toBeEnabled();
      expect(screen.queryByText('Working...')).toBeNull();
    });

    it('shows the item as being worked on while it looks, so that the person sees which finding it is about', async () => {
      const { props } = await leaveMidProposal();
      await comeBack(props);
      const row = within(screen.getByRole('button', { name: 'Propose: Measures have descriptions' }).closest('li') as HTMLElement);
      expect(row.getByText('Working...')).toBeVisible();
      expect(screen.getByRole('button', { name: 'Propose: Measures have descriptions' })).toHaveAttribute('aria-disabled', 'true');
    });

    it('says at once that the proposal arrived when it is already in the plan, and does not wait or hold the person back', async () => {
      const setBusy = vi.fn();
      const { backend, props, gate } = await leaveMidProposal({ overrides: { setBusy } });
      await act(async () => gate.release());
      await waitFor(() => expect(backend.state.proposals).toHaveLength(1));
      await comeBack(props);
      expect(await screen.findByText('The proposal arrived.')).toBeVisible();
      expect(screen.queryByText(/Looking for its result/)).toBeNull();
      expect(article('Describe measures for i16').getByText('Safe')).toBeVisible();
      expect(screen.getByRole('button', { name: 'Reload the model' })).toBeEnabled();
      await settled();
      expect(asked(backend)).toBe(2);
      expect(calls(setBusy)).toEqual([BUSY, null]);
    });

    it('tells the new proposal of an item from the out-of-date one it replaces, which keeps its id', async () => {
      const { backend, props, gate } = await leaveMidProposal({ initial: withProposals(proposal({ stale: true })), button: 'Propose again: Measures have descriptions' });
      expect(leftProposal('run-1')?.before).toEqual({ id: 'p-i16', createdAt: '2026-11-11T09:30:00.000Z', revision: 'rev-original' });
      await comeBack(props);
      expect(screen.getByText(looking())).toBeVisible();
      expect(screen.getAllByText('Proposal is out of date').length).toBeGreaterThan(0);
      await waitFor(() => expect(asked(backend)).toBeGreaterThanOrEqual(5));
      expect(screen.queryByText('The proposal arrived.')).toBeNull();
      expect(screen.getByText('Describe 4 measures')).toBeVisible();
      await act(async () => gate.release());
      expect(await screen.findByText('The proposal arrived.')).toBeVisible();
      expect(screen.queryByText('Describe 4 measures')).toBeNull();
      expect(article('Describe measures for i16').queryByText('Out of date', { selector: 'span' })).toBeNull();
      expect(screen.queryAllByText('Proposal is out of date')).toHaveLength(0);
    });

    it('remembers the proposal the item had before the call even when the call comes right after the page was given a newer state, before it rendered', async () => {
      const gate = hold();
      const backend = createBackend({});
      backend.before = async (name) => { if (name === 'improvePropose') await gate.promise; };
      const props = pageProps(backend);
      const { result, unmount } = renderHook(() => useImprove(props));
      await waitFor(() => expect(result.current.state).toBeDefined());
      await settled();
      expect(result.current.state?.proposals).toEqual([]);
      backend.state = withProposals(proposal({ stale: true }));
      // Inside one act scope nothing is rendered until it ends: the new state was given, and no effect has seen it yet when the call is made.
      await act(async () => {
        await result.current.reloadModel();
        void result.current.propose('i16', 'Measures have descriptions');
      });
      await waitFor(() => expect(backend.named('improvePropose')).toHaveLength(1));
      expect(leftProposal('run-1')?.before).toEqual({ id: 'p-i16', createdAt: '2026-11-11T09:30:00.000Z', revision: 'rev-original' });
      await act(async () => gate.release());
      await waitFor(() => expect(leftProposal('run-1')).toBeUndefined());
      unmount();
    });

    it('asks again when a look is not answered, without saying anything about it', async () => {
      const { backend, props, gate } = await leaveMidProposal();
      let looks = 0;
      backend.before = (name) => { if (name === 'improveState' && ++looks >= 2 && looks <= 4) throw timedOut(); };
      await comeBack(props);
      await waitFor(() => expect(looks).toBeGreaterThanOrEqual(6));
      expect(screen.queryByRole('alert')).toBeNull();
      expect(screen.getByText(looking())).toBeVisible();
      await act(async () => gate.release());
      expect(await screen.findByText('The proposal arrived.')).toBeVisible();
    });

    it('stops at a session that ended, remembers the review, and offers to reconnect', async () => {
      const setBusy = vi.fn();
      const { backend, props } = await leaveMidProposal({ overrides: { setBusy } });
      let looks = 0;
      backend.before = (name) => { if (name === 'improveState' && ++looks === 3) throw unauthorized(); };
      await comeBack(props);
      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent(SESSION_ENDED);
      expect(alert).not.toHaveTextContent('HTTP Error 401');
      expect(peekInterruptedReview()).toBe('run-1');
      click('Reconnect', within(alert));
      expect(reloadApp).toHaveBeenCalledTimes(1);
      expect(screen.queryByText(/Looking for its result/)).toBeNull();
      await eventually(setBusy, [BUSY, null, BUSY, null]);
      await stopsAsking(backend);
    });
  });

  describe('when it does not arrive', () => {
    it('stops four minutes after the proposal was asked for, and says that it did not arrive and can be asked for again', async () => {
      const setBusy = vi.fn();
      const now = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
      startedProposal('run-1', inFlight({ startedAt: now - PROPOSAL_WAIT_MS + 150 }));
      const { backend, props, view } = await ready({}, { setBusy });
      expect(screen.getByText(looking())).toBeVisible();
      clock.mockReturnValue(now + 150);
      const alert = await screen.findByRole('alert', {}, { timeout: 5_000 });
      expect(alert).toHaveTextContent('A proposal for “Measures have descriptions” was being prepared when you left. It did not arrive. You can ask for it again.');
      expect(screen.queryByText(/Looking for its result/)).toBeNull();
      expect(screen.getByRole('button', { name: 'Propose: Measures have descriptions' })).toBeEnabled();
      expect(screen.getByRole('button', { name: 'Propose all quick wins' })).toBeEnabled();
      await eventually(setBusy, [BUSY, null]);
      await stopsAsking(backend);
      const before = asked(backend);
      view.unmount();
      await comeBack(props);
      expect(screen.queryByText(/Looking for its result/)).toBeNull();
      expect(asked(backend)).toBe(before + 1);
    });

    it('lets the person ask again, and the proposal that is made then is shown the usual way', async () => {
      const now = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
      startedProposal('run-1', inFlight({ startedAt: now - PROPOSAL_WAIT_MS + 100 }));
      await ready();
      clock.mockReturnValue(now + 100);
      await screen.findByRole('alert', {}, { timeout: 5_000 });
      click('Propose: Measures have descriptions');
      expect(await screen.findByText('A proposal for "Measures have descriptions" is ready below.')).toBeVisible();
      expect(screen.queryByRole('alert')).toBeNull();
      expect(article('Describe measures for i16').getByText('Safe')).toBeVisible();
    });

    it('does not look for a proposal that was asked for more than four minutes ago', async () => {
      const setBusy = vi.fn();
      startedProposal('run-1', inFlight({ startedAt: Date.now() - PROPOSAL_WAIT_MS - 1_000 }));
      const { backend } = await ready({}, { setBusy });
      await settled();
      expect(screen.queryByText(/Looking for its result/)).toBeNull();
      expect(screen.queryByRole('alert')).toBeNull();
      expect(asked(backend)).toBe(1);
      expect(setBusy).not.toHaveBeenCalled();
    });

    it('says in the same words that the findings that were waiting were not proposed when "Propose all quick wins" was left', async () => {
      const now = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
      startedProposal('run-1', inFlight({ itemId: 'i17', title: 'Columns have clear names', queued: 2, startedAt: now - PROPOSAL_WAIT_MS + 100 }));
      await ready();
      expect(screen.getByText(`${looking('Columns have clear names')} ${REMAINING}`)).toBeVisible();
      clock.mockReturnValue(now + 100);
      const alert = await screen.findByRole('alert', {}, { timeout: 5_000 });
      expect(alert).toHaveTextContent(`A proposal for “Columns have clear names” was being prepared when you left. It did not arrive. You can ask for it again. ${REMAINING}`);
    });
  });

  describe('when the page is left again, or another review is opened', () => {
    it('stops looking when the page is left again, and looks again when it is opened once more', async () => {
      const setBusy = vi.fn();
      const { backend, props, gate } = await leaveMidProposal({ overrides: { setBusy } });
      const second = await comeBack(props);
      await waitFor(() => expect(asked(backend)).toBeGreaterThanOrEqual(4));
      second.unmount();
      await stopsAsking(backend);
      expect(setBusy).toHaveBeenLastCalledWith(null);
      expect(calls(setBusy)).toEqual([BUSY, null, BUSY, null]);
      await comeBack(props);
      expect(screen.getByText(looking())).toBeVisible();
      await act(async () => gate.release());
      expect(await screen.findByText('The proposal arrived.')).toBeVisible();
    });

    it('lets nothing happen on the page that was left: no look goes on, and nothing is reported afterwards', async () => {
      const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const setBusy = vi.fn();
      const { backend, props, gate } = await leaveMidProposal({ overrides: { setBusy } });
      const second = await comeBack(props);
      await waitFor(() => expect(asked(backend)).toBeGreaterThanOrEqual(3));
      second.unmount();
      await act(async () => gate.release());
      await stopsAsking(backend);
      expect(calls(setBusy)).toEqual([BUSY, null, BUSY, null]);
      expect(errors).not.toHaveBeenCalled();
    });

    it('does not look for a proposal of another review, and does not disturb the one that is still waiting for its own', async () => {
      const setBusy = vi.fn();
      const { backend, props, gate } = await leaveMidProposal({ overrides: { setBusy } });
      const other = await comeBack(props, { ...RUN, id: 'run-2', displayName: 'Budget model' });
      await settled();
      expect(screen.queryByText(/Looking for its result/)).toBeNull();
      expect(backend.named('improveState').map((call) => call.input.runId)).toEqual(['run-1', 'run-2']);
      expect(calls(setBusy)).toEqual([BUSY, null]);
      expect(screen.getByRole('button', { name: 'Propose: Columns have clear names' })).toBeEnabled();
      click('Propose: Columns have clear names');
      await screen.findByText(/A proposal for "Columns have clear names" is ready below\./);
      other.unmount();
      await comeBack(props);
      expect(screen.getByText(looking())).toBeVisible();
      await act(async () => gate.release());
      expect(await screen.findByText('The proposal arrived.')).toBeVisible();
    });

    it('leaves nothing to look for when the proposal came back, or failed, while the page was open', async () => {
      const { backend, props, view } = await ready({}, {}, (made) => { made.before = (name, input) => { if (name === 'improvePropose' && input.itemId === 'i17') throw new Error('The agent did not finish in time.'); }; });
      click('Propose: Measures have descriptions');
      await screen.findByText('A proposal for "Measures have descriptions" is ready below.');
      click('Propose: Columns have clear names');
      await screen.findByRole('alert');
      view.unmount();
      await comeBack(props);
      await settled();
      expect(screen.queryByText(/Looking for its result/)).toBeNull();
      expect(asked(backend)).toBe(2);
    });

    it('leaves nothing to look for when the server did not answer a call and the page said so: the person was told to look in the list', async () => {
      const { backend, props, view } = await ready({}, {}, (made) => { made.before = (name) => { if (name === 'improvePropose') throw timedOut(); }; });
      click('Propose: Measures have descriptions');
      expect(await screen.findByRole('alert')).toHaveTextContent('The server did not answer in time. The agent may still have finished');
      view.unmount();
      await comeBack(props);
      await settled();
      expect(screen.queryByText(/Looking for its result/)).toBeNull();
      expect(asked(backend)).toBe(3);
    });

    it('looks once under React strict mode, which runs every effect twice', async () => {
      const setBusy = vi.fn();
      const { props, gate } = await leaveMidProposal({ overrides: { setBusy } });
      render(<StrictMode><ImprovePage {...props} /></StrictMode>);
      await screen.findByRole('heading', { name: 'Plan' });
      expect(screen.getByText(looking())).toBeVisible();
      await act(async () => gate.release());
      expect(await screen.findByText('The proposal arrived.')).toBeVisible();
      await waitFor(() => expect(setBusy).toHaveBeenLastCalledWith(null));
      expect(calls(setBusy).filter((reason) => reason !== null)).toEqual([BUSY, BUSY]);
    });
  });

  describe('when the page was left during "Propose all quick wins"', () => {
    it('recovers the proposal that was being prepared, and says that the findings that were still waiting were not proposed', async () => {
      const { backend, props, gate } = await leaveMidProposal({ button: 'Propose all quick wins', held: 2 });
      await comeBack(props);
      expect(screen.getByText(`${looking('Columns have clear names')} ${REMAINING}`)).toBeVisible();
      expect(article('Describe measures for i16').getByText('Safe')).toBeVisible();
      await act(async () => gate.release());
      expect(await screen.findByText(`The proposal arrived. ${REMAINING}`)).toBeVisible();
      await settled();
      expect(backend.named('improvePropose').map((call) => call.input.itemId)).toEqual(['i16', 'i17']);
      expect(article('Rename 2 columns').getByText('Needs review')).toBeVisible();
      expect(screen.getByText(/The agent can work through 2 items one after another/)).toBeVisible();
      expect(screen.getByRole('button', { name: 'Propose all quick wins' })).toBeEnabled();
      expect(screen.getByRole('button', { name: 'Propose: AI instructions are set' })).toBeEnabled();
    });

    it('says nothing about the findings that were waiting when the one that was being prepared was the last', async () => {
      const { props, gate } = await leaveMidProposal({ button: 'Propose all quick wins', held: 4 });
      await comeBack(props);
      expect(screen.getByText(looking('The Data Agent has instructions'))).toBeVisible();
      expect(screen.queryByText(new RegExp(REMAINING))).toBeNull();
      await act(async () => gate.release());
      expect(await screen.findByText('The proposal arrived.')).toBeVisible();
    });

    it('goes on as usual once the person chooses it again: the findings that have no proposal yet are proposed', async () => {
      const { backend, props, gate } = await leaveMidProposal({ button: 'Propose all quick wins', held: 2 });
      await comeBack(props);
      await act(async () => gate.release());
      await screen.findByText(`The proposal arrived. ${REMAINING}`);
      click('Propose all quick wins');
      expect(await screen.findByText('2 proposals are ready below.')).toBeVisible();
      expect(backend.named('improvePropose').map((call) => call.input.itemId)).toEqual(['i16', 'i17', 'i30', 'i40']);
    });
  });
});

describe('telling the shell that the evaluation may be out of date', () => {
  /** The user chooses to apply, types the name of the model and confirms. */
  const confirmApply = () => {
    fireEvent.click(bar().getByRole('button', { name: /^Back up and apply/ }));
    typeName('Sales model');
    click(/^Back up and apply/, within(screen.getByRole('dialog')));
  };
  const confirmRestore = () => {
    fireEvent.click(screen.getByRole('button', { name: 'Restore this backup: Original model' }));
    typeName('Sales model');
    click('Restore this backup', within(screen.getByRole('dialog')));
  };
  /** Holds the answer of one step of an operation (the fourth is the last of a successful one), so that a test can look at what happens before and after it. */
  const holdAdvance = (nth: number, gate: ReturnType<typeof hold>) => (made: Backend) => {
    made.before = async (name) => { if (name === 'improveAdvance' && made.named('improveAdvance').length === nth) await gate.promise; };
  };
  /** Whether the call came after the review was handed over: the shell drops a read that was started before a reply that replaced the approval. */
  const cameAfter = (later: ReturnType<typeof vi.fn>, earlier: ReturnType<typeof vi.fn>) => expect(later.mock.invocationCallOrder[0]).toBeGreaterThan(earlier.mock.invocationCallOrder[0]);

  describe('after an apply or a restore', () => {
    it('asks once the apply was checked, and not before, after the refreshed review was handed over', async () => {
      const refreshGate = vi.fn();
      const last = hold();
      const { backend, props } = await ready(withProposals(proposal()), { refreshGate }, holdAdvance(4, last));
      confirmApply();
      await waitFor(() => expect(backend.named('improveAdvance')).toHaveLength(4));
      await settled();
      expect(refreshGate).not.toHaveBeenCalled();
      expect(props.applyReviewState).not.toHaveBeenCalled();
      await act(async () => last.release());
      expect(await bar().findByText('The changes were applied and checked.')).toBeVisible();
      expect(refreshGate).toHaveBeenCalledTimes(1);
      expect(props.applyReviewState).toHaveBeenCalledTimes(1);
      cameAfter(refreshGate, props.applyReviewState);
      await settled();
      expect(refreshGate).toHaveBeenCalledTimes(1);
    });

    it('asks once an apply ended in a rollback: the model was changed and put back, and the shell reads what the server says', async () => {
      const refreshGate = vi.fn();
      const { backend } = await ready(withProposals(proposal()), { refreshGate });
      backend.script = [...SCRIPTS.rolledBack];
      confirmApply();
      expect(await bar().findByText(/rolled back to the backup/)).toBeVisible();
      expect(refreshGate).toHaveBeenCalledTimes(1);
    });

    it('asks once an apply ended with a model that has to be looked at: it may be half way through a change', async () => {
      const refreshGate = vi.fn();
      const { backend } = await ready(withProposals(proposal()), { refreshGate });
      backend.script = [...SCRIPTS.needsAttention];
      confirmApply();
      expect(await bar().findByText('Needs your attention.')).toBeVisible();
      expect(refreshGate).toHaveBeenCalledTimes(1);
    });

    it('asks also when an apply ended without having written anything: reading again costs nothing, and the shell shows what the server has', async () => {
      const refreshGate = vi.fn();
      const { backend } = await ready(withProposals(proposal()), { refreshGate });
      backend.script = [...SCRIPTS.untouched];
      confirmApply();
      expect(await bar().findByText('Not completed.')).toBeVisible();
      expect(refreshGate).toHaveBeenCalledTimes(1);
    });

    it('asks once a restore was checked', async () => {
      const refreshGate = vi.fn();
      const { props } = await ready({}, { refreshGate });
      confirmRestore();
      expect(await (await barOnceStarted()).findByText('The backup was restored and checked.')).toBeVisible();
      expect(refreshGate).toHaveBeenCalledTimes(1);
      cameAfter(refreshGate, props.applyReviewState);
    });

    it('asks once an operation that was left unfinished is carried on and is done', async () => {
      const refreshGate = vi.fn();
      const { backend } = await ready({ ...withProposals(proposal()), operation: operation({ state: 'updating', message: 'Writing the changes to the model...' }) }, { refreshGate });
      await settled();
      expect(refreshGate).not.toHaveBeenCalled();
      backend.script = [SCRIPTS.success[3]];
      click('Continue', bar());
      expect(await bar().findByText('The changes were applied and checked.')).toBeVisible();
      expect(refreshGate).toHaveBeenCalledTimes(1);
    });

    it('asks all the same when the page was left while the last step was being answered: the model has changed', async () => {
      const refreshGate = vi.fn();
      const last = hold();
      const { backend, view } = await ready(withProposals(proposal()), { refreshGate }, holdAdvance(4, last));
      confirmApply();
      await waitFor(() => expect(backend.named('improveAdvance')).toHaveLength(4));
      view.unmount();
      expect(refreshGate).not.toHaveBeenCalled();
      last.release();
      await waitFor(() => expect(refreshGate).toHaveBeenCalledTimes(1));
      await settled();
      expect(refreshGate).toHaveBeenCalledTimes(1);
    });

    it('does not ask when the page was left before the last step, as the operation is not finished and nothing carries it on', async () => {
      const refreshGate = vi.fn();
      const third = hold();
      const { backend, view } = await ready(withProposals(proposal()), { refreshGate }, holdAdvance(3, third));
      confirmApply();
      await waitFor(() => expect(backend.named('improveAdvance')).toHaveLength(3));
      view.unmount();
      third.release();
      await settled(40);
      expect(backend.named('improveAdvance')).toHaveLength(3);
      expect(refreshGate).not.toHaveBeenCalled();
    });

    it('does not ask while the operation is not finished, when it could not start, or when the connection was lost on the way', async () => {
      const refreshGate = vi.fn();
      const { backend } = await ready(withProposals(proposal()), { refreshGate });
      backend.before = (name) => { if (name === 'improveApply') throw new Error('You need Read and Write permission on the model.'); };
      confirmApply();
      await within(screen.getByRole('dialog')).findByRole('alert');
      backend.before = (name) => { if (name === 'improveAdvance') throw unauthorized(); };
      click('Cancel', within(screen.getByRole('dialog')));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      confirmApply();
      expect(await bar().findByText(/This apply is not finished, and nothing is carrying it on right now/)).toBeVisible();
      await settled();
      expect(refreshGate).not.toHaveBeenCalled();
    });
  });

  describe('after a reload of the live model', () => {
    it.each(['expected', 'different'] as const)('asks when the model in Fabric is not the one that was reviewed (%s), after the refreshed review was handed over', async (matched) => {
      const refreshGate = vi.fn();
      const { backend, props } = await ready(withProposals(proposal()), { refreshGate });
      backend.reloadAnswer = { matched, message: 'The live model is not the one that was reviewed.' };
      click('Reload the model');
      expect(await screen.findByText('The live model is not the one that was reviewed.')).toBeVisible();
      expect(refreshGate).toHaveBeenCalledTimes(1);
      expect(props.applyReviewState).toHaveBeenCalledTimes(1);
      cameAfter(refreshGate, props.applyReviewState);
    });

    it('does not ask when the model in Fabric is the one that was reviewed: nothing changed', async () => {
      const refreshGate = vi.fn();
      const { backend } = await ready(withProposals(proposal()), { refreshGate });
      backend.reloadAnswer = { matched: 'unchanged', message: 'The model in Fabric is the same as the one that was reviewed. There is nothing to reload.' };
      click('Reload the model');
      expect(await screen.findByText('The model in Fabric is the same as the one that was reviewed. There is nothing to reload.')).toBeVisible();
      await settled();
      expect(refreshGate).not.toHaveBeenCalled();
    });

    it('does not ask when the reload failed', async () => {
      const refreshGate = vi.fn();
      await ready(withProposals(proposal()), { refreshGate }, (made) => { made.before = (name) => { if (name === 'improveReload') throw new Error('The live model could not be read.'); }; });
      click('Reload the model');
      expect(await screen.findByRole('alert')).toHaveTextContent('The live model could not be read.');
      expect(refreshGate).not.toHaveBeenCalled();
    });
  });

  describe('after what does not change the model', () => {
    it('does not ask for an export, a backup, saving the answers, a proposal or discarding one', async () => {
      const refreshGate = vi.fn();
      await ready(withProposals(proposal()), { refreshGate });
      click('Export for CI/CD', bar());
      await bar().findByText(/Your export was downloaded/);
      click('Create a backup now');
      await screen.findByText('A backup of the live model was saved.');
      fireEvent.change(screen.getByRole('textbox', { name: /What is the model for/ }), { target: { value: 'Retail.' } });
      click('Save answers');
      await screen.findByText('Your answers were saved. The agent uses them for the next proposals.');
      click('Propose: Columns have clear names');
      await screen.findByText('A proposal for "Columns have clear names" is ready below.');
      click('Discard the proposal: Describe 4 measures');
      click('Yes, discard');
      await screen.findByText('The proposal was discarded.');
      await settled();
      expect(refreshGate).not.toHaveBeenCalled();
    });
  });

  describe('when the shell does not offer it', () => {
    it('works the same through an apply, a restore and a reload, with no refreshGate', async () => {
      const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const { backend, props } = await ready(withProposals(proposal()));
      expect(props.refreshGate).toBeUndefined();
      confirmApply();
      expect(await bar().findByText('The changes were applied and checked.')).toBeVisible();
      click('Reload the model');
      expect(await screen.findByText('The live model has the 2 changes you exported.')).toBeVisible();
      backend.script = [...SCRIPTS.success];
      confirmRestore();
      expect(await (await barOnceStarted()).findByText('The backup was restored and checked.')).toBeVisible();
      expect(errors).not.toHaveBeenCalled();
    });
  });
});

describe('a proposal that was made again after the user looked at it', () => {
  const FIRST = 'p-i16@rev-original';
  const SECOND = 'p-i17@rev-second';
  const REFUSED_APPLY = `${MADE_AGAIN} Reload the page and choose again.`;
  const NEW_SUMMARY = 'Gives the quantity column a business name.';
  /** The safe proposal, and the one that needs review, each with its own revision. */
  const two = () => withProposals(proposal(), reviewProposal({ revision: 'rev-second' }));
  const tickRename = () => fireEvent.click(article('Rename 2 columns').getByRole('checkbox'));
  /** The agent makes a proposal again behind the page's back: the same id, other edits and a new revision. */
  const madeAgain = (backend: Backend) => {
    backend.state.proposals = backend.state.proposals.map((entry) => (entry.id === 'p-i17' ? { ...entry, revision: 'rev-new', summary: NEW_SUMMARY } : entry));
  };
  const askToApply = (name: string) => {
    fireEvent.click(bar().getByRole('button', { name }));
    typeName('Sales model');
    return screen.getByRole('dialog');
  };

  describe('what the page sends', () => {
    it('names each proposal of an apply by its id and revision', async () => {
      const { backend } = await ready(two());
      tickRename();
      click('Back up and apply 2 changes', within(askToApply('Back up and apply 2 changes')));
      expect(await bar().findByText('The changes were applied and checked.')).toBeVisible();
      expect(backend.named('improveApply')).toHaveLength(1);
      expect(backend.named('improveApply')[0].input.proposalIds).toEqual([FIRST, SECOND]);
    });

    it('names each proposal of an export the same way', async () => {
      const { backend } = await ready(two());
      tickRename();
      click('Export for CI/CD', bar());
      await bar().findByText(/Your export was downloaded/);
      expect(backend.named('improveExport')[0].input.proposalIds).toEqual([FIRST, SECOND]);
      expect(bar().getByText('2 changes in 1 file. Descriptions for the measures of Sales.')).toBeVisible();
    });

    it('sends only what is selected: a proposal that needs review and was not ticked is not named', async () => {
      const { backend } = await ready(two());
      click('Export for CI/CD', bar());
      await bar().findByText(/Your export was downloaded/);
      expect(backend.named('improveExport')[0].input.proposalIds).toEqual([FIRST]);
    });
  });

  describe('when an apply is refused', () => {
    it('shows the text of the server in the dialog, starts nothing, and puts the new proposal on the page to look at', async () => {
      const { backend } = await ready(two());
      tickRename();
      const dialog = askToApply('Back up and apply 2 changes');
      madeAgain(backend);
      click('Back up and apply 2 changes', within(dialog));
      expect(await within(dialog).findByRole('alert')).toHaveTextContent(REFUSED_APPLY);
      expect(backend.named('improveApply')).toHaveLength(1);
      expect(backend.named('improveApply')[0].input.proposalIds).toEqual([FIRST, SECOND]);
      expect(backend.named('improveAdvance')).toHaveLength(0);
      expect(backend.state.operation).toBeUndefined();
      expect(bar().queryByText('Applying your changes to the model.')).toBeNull();
      expect(screen.getByRole('dialog')).toBeVisible();
      expect(within(dialog).getByRole('button', { name: 'Back up and apply 2 changes' })).toBeEnabled();
      expect(backend.named('improveState')).toHaveLength(2);
      expect(article('Rename 2 columns').getByText(NEW_SUMMARY)).toBeVisible();
      expect(article('Rename 2 columns').getByRole('checkbox')).not.toBeChecked();
    });

    it('lets the user close the dialog, look at the new proposal, choose it again, and apply it as the new proposal', async () => {
      const { backend } = await ready(two());
      tickRename();
      const dialog = askToApply('Back up and apply 2 changes');
      madeAgain(backend);
      click('Back up and apply 2 changes', within(dialog));
      await within(dialog).findByRole('alert');
      click('Cancel', within(dialog));
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(bar().getByText('1 change selected: 1 safe.')).toBeVisible();
      expect(bar().getByRole('button', { name: 'Back up and apply 1 change' })).toHaveFocus();
      expect(screen.getByRole('button', { name: 'Create a backup now' })).toBeEnabled();
      tickRename();
      expect(bar().getByText('2 changes selected: 1 safe, 1 needs review.')).toBeVisible();
      click('Back up and apply 2 changes', within(askToApply('Back up and apply 2 changes')));
      expect(await bar().findByText('The changes were applied and checked.')).toBeVisible();
      expect(backend.named('improveApply')).toHaveLength(2);
      expect(backend.named('improveApply')[1].input.proposalIds).toEqual([FIRST, 'p-i17@rev-new']);
      expect(backend.named('improveAdvance').length).toBeGreaterThan(0);
    });

    it('moves the focus to the proposals when nothing is selected any more, because the button that opened the dialog is gone', async () => {
      const { backend } = await ready(withProposals(reviewProposal({ revision: 'rev-second' })));
      tickRename();
      const dialog = askToApply('Back up and apply 1 change');
      madeAgain(backend);
      click('Back up and apply 1 change', within(dialog));
      expect(await within(dialog).findByRole('alert')).toHaveTextContent(REFUSED_APPLY);
      click('Cancel', within(dialog));
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(screen.queryByRole('region', { name: 'Apply' })).toBeNull();
      expect(screen.getByRole('heading', { name: 'Review the proposals' })).toHaveFocus();
      expect(article('Rename 2 columns').getByRole('checkbox')).not.toBeChecked();
      expect(screen.getByText('Select the changes you want to export or apply, and the Apply bar appears.')).toBeVisible();
    });

    it('does not read the list again for a refusal about something else', async () => {
      const { backend } = await ready(two());
      const dialog = askToApply('Back up and apply 1 change');
      backend.before = (name) => { if (name === 'improveApply') throw new Error('It was made for an older version of the model. Propose it again. Reload the page and choose again.'); };
      click('Back up and apply 1 change', within(dialog));
      expect(await within(dialog).findByRole('alert')).toHaveTextContent('It was made for an older version of the model. Propose it again.');
      expect(backend.named('improveState')).toHaveLength(1);
    });
  });

  describe('when an export is refused or leaves one out', () => {
    it('shows the text of the server in the Apply bar when it is the only proposal selected, downloads nothing, and puts the new proposal on the page', async () => {
      const { backend } = await ready(withProposals(reviewProposal({ revision: 'rev-second' })));
      tickRename();
      madeAgain(backend);
      click('Export for CI/CD', bar());
      expect(await bar().findByRole('alert')).toHaveTextContent(`None of the selected proposals can be exported. ${MADE_AGAIN}`);
      expect(backend.named('improveExport')[0].input.proposalIds).toEqual([SECOND]);
      expect(downloads).toHaveLength(0);
      expect(backend.named('improveState')).toHaveLength(2);
      expect(article('Rename 2 columns').getByText(NEW_SUMMARY)).toBeVisible();
      expect(article('Rename 2 columns').getByRole('checkbox')).not.toBeChecked();
      expect(bar().getByText('Nothing is selected.')).toBeVisible();
      expect(bar().getByRole('button', { name: 'Export for CI/CD' })).toBeDisabled();
    });

    it('exports the new proposal once the user chose it again, under its new revision, and the message goes away', async () => {
      const { backend } = await ready(withProposals(reviewProposal({ revision: 'rev-second' })));
      tickRename();
      madeAgain(backend);
      click('Export for CI/CD', bar());
      await bar().findByRole('alert');
      tickRename();
      click('Export for CI/CD', bar());
      await bar().findByText(/Your export was downloaded/);
      expect(backend.named('improveExport')[1].input.proposalIds).toEqual(['p-i17@rev-new']);
      expect(bar().queryByRole('alert')).toBeNull();
      expect(downloads).toHaveLength(1);
    });

    it('exports the proposals that were not made again, and lists the one that was by its title with the reason of the server', async () => {
      const { backend } = await ready(two());
      tickRename();
      madeAgain(backend);
      click('Export for CI/CD', bar());
      expect(await bar().findByText('Left out:')).toBeVisible();
      expect(bar().getByText(`Rename 2 columns: ${MADE_AGAIN}`)).toBeVisible();
      expect(bar().getByText('1 change in 1 file. Descriptions for the measures of Sales.')).toBeVisible();
      expect(bar().queryByRole('alert')).toBeNull();
      expect(downloads).toHaveLength(1);
      expect(backend.named('improveExport')[0].input.proposalIds).toEqual([FIRST, SECOND]);
      expect(backend.named('improveState')).toHaveLength(1);
      expect(article('Rename 2 columns').getByText(NEW_SUMMARY)).toBeVisible();
      expect(article('Rename 2 columns').getByRole('checkbox')).not.toBeChecked();
      expect(bar().getByText('1 change selected: 1 safe.')).toBeVisible();
    });

    it('does not read the list again for a refusal about something else', async () => {
      const { backend } = await ready(two());
      backend.before = (name) => { if (name === 'improveExport') throw new Error('None of the selected proposals can be exported. It proposes no change.'); };
      click('Export for CI/CD', bar());
      expect(await bar().findByRole('alert')).toHaveTextContent('None of the selected proposals can be exported. It proposes no change.');
      expect(backend.named('improveState')).toHaveLength(1);
    });
  });
});


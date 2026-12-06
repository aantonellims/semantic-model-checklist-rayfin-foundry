import { StrictMode } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '@/App';
import { versionLine } from '@/review-data';
import type { ImprovePageProps } from '@/ImprovePage';
import type { PageProps } from '@/page-contracts';
import { peekInterruptedReview, reloadApp, SESSION_ENDED } from '@/session-recovery';
import { ROUTE_TONES } from '@/status-tones';
import {
  api, authSettings, chooseModel, evaluation, finding, gate, getClient, guid, health, listDisabled, loadChosenModel, pages, pick, portal, readiness, resetHarness, resumeLastReview, reviewJson, routed, run, sections, seed, store, userAuth,
} from '@/test/harness';

vi.mock('@/lib/rayfin-client', async () => ({ getRayfinClient: (await import('@/test/harness')).getClient }));
vi.mock('@/auth', async () => ({ createUserAuth: (await import('@/test/harness')).createUserAuth }));
vi.mock('@/ImprovePage', async () => ({ default: (await import('@/test/harness')).ImprovePageDouble }));
vi.mock('@/EvaluatePage', async () => ({ default: (await import('@/test/harness')).EvaluatePageDouble }));
vi.mock('@/session-recovery', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/session-recovery')>()), READ_PAUSES_MS: [0, 0], reloadApp: vi.fn() }));

const tokenPattern = expect.stringMatching(/^test-token-\d+$/);

beforeEach(resetHarness);
// A review remembered after a lost session would otherwise be restored by the next spec.
afterEach(() => sessionStorage.clear());

async function openSavedReview() {
  render(<App />);
  await resumeLastReview();
  await waitFor(() => expect(screen.getByRole('button', { name: 'Run full checklist' })).toBeEnabled());
}

describe('Foundry-backed Fabric checklist', () => {
  it('uses the Foundry edition without GitHub sign-in or a localhost iframe', async () => {
    api.getHostedState.invoke.mockResolvedValue({ sections, run: null, auth: authSettings });
    const { container } = render(<App />);
    expect(await screen.findByText(/Microsoft Foundry agents ready/)).toBeVisible();
    expect(screen.getByText(/No GitHub account or Copilot subscription/)).toBeVisible();
    expect(screen.queryByRole('button', { name: /Sign in with GitHub/ })).toBeNull();
    expect(container.querySelector('iframe')).toBeNull();
    expect(screen.getByRole('button', { name: 'Run full checklist' })).toBeDisabled();
    expect(screen.queryByRole('textbox', { name: 'Semantic model URL' })).toBeNull();
    expect(screen.queryByText(/app owner's permissions/)).toBeNull();
    expect(screen.getByText(/with your own Microsoft sign-in/)).toBeVisible();
  });

  it('surfaces initialization failures and recovers using Reload app', async () => {
    api.getHostedState.invoke.mockRejectedValueOnce(new Error('Data service unavailable'));
    render(<App />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Data service unavailable');
    fireEvent.click(screen.getByRole('button', { name: 'Reload app' }));
    await resumeLastReview();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run full checklist' })).toBeEnabled());
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('does not leave the agent banner in an endless checking state after a client configuration failure', async () => {
    getClient.mockRejectedValueOnce(new Error('Missing API configuration'));
    render(<App />);
    expect(await screen.findByText(/Could not initialize.*Missing API configuration/)).toBeVisible();
    expect(screen.queryByText('Checking Microsoft Foundry agents...')).toBeNull();
    expect(screen.getByText(/Microsoft Foundry agents are not ready/)).toBeVisible();
  });

  it('restores findings even if Foundry is unavailable, rather than losing the report or staying in loading', async () => {
    store.saved.results = [finding('i01')];
    api.foundryStatus.invoke.mockRejectedValue(new Error('Foundry permission denied'));
    render(<App />);
    await resumeLastReview();
    expect(await screen.findByText('Finding for i01')).toBeVisible();
    expect(screen.getByRole('alert')).toHaveTextContent('Foundry permission denied');
    expect(screen.getByRole('button', { name: 'Run full checklist' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Open full report' })).toBeEnabled();
    expect(screen.queryByText('Loading app...')).toBeNull();
  });

  it('offers a jump to each section of a review once it has several, with how many checks of each have a verdict', async () => {
    store.saved.sections = [
      sections[0],
      { id: 's9', title: 'AI Readiness', scope: 'model', items: [{ id: 'i78', text: 'The Q&A setting is on', critical: true }] },
    ];
    store.saved.results = [finding('i01')];
    await openSavedReview();
    const jump = screen.getByRole('navigation', { name: 'Checklist sections' });
    expect(within(jump).getAllByRole('button').map((chip) => chip.getAttribute('aria-label'))).toEqual([
      'Semantic Model Optimization: 1 of 1 assessed',
      'AI Readiness: 0 of 1 assessed',
    ]);
  });

  it('loads the chosen model through the current typed function contract with canonical portal URLs and a user token', async () => {
    api.getHostedState.invoke.mockResolvedValue({ sections, run: null, auth: authSettings });
    render(<App />);
    await screen.findByText(/Microsoft Foundry agents ready/);
    expect(screen.getByRole('button', { name: 'Load model' })).toBeDisabled();
    await chooseModel(guid(1), guid(11));
    fireEvent.click(screen.getByRole('button', { name: 'Load model' }));
    await waitFor(() => expect(api.prepareReview.invoke).toHaveBeenCalledWith({
      modelUrl: portal(guid(1), 'semanticmodels', guid(11)), dataAgentUrl: '', userToken: tokenPattern,
    }, { timeoutMs: 240_000 }));
    expect(await screen.findByText('Loaded model')).toBeVisible();
    expect(userAuth.getToken).toHaveBeenLastCalledWith(authSettings.scopes, undefined);
  });

  it('records a single check on its exact row and makes counters equal the displayed findings', async () => {
    await openSavedReview();
    fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    expect(await screen.findByText('Finding for i01')).toBeVisible();
    expect(screen.getByText('1 / 1 checks assessed')).toBeVisible();
    expect(screen.getByText('warn: 1')).toBeVisible();
    expect(screen.queryByText(/^manual:/)).toBeNull();
    expect(screen.getByRole('progressbar', { name: 'Checklist progress' })).toHaveAttribute('value', '1');
    await screen.findByText('Done. Open a finding or the full report.');
  });

  it('keeps a manual counter only for a legacy saved review that still contains a manual finding', async () => {
    store.saved.results = [{ ...finding('i01'), status: 'manual' }];
    await openSavedReview();
    expect(await screen.findByText('manual: 1')).toBeVisible();
  });

  it('runs batches of at most three in order, and summarizes only after every check is assessed', async () => {
    store.saved.sections = [{ ...sections[0], items: Array.from({ length: 7 }, (_, index) => ({ id: `i0${index + 1}`, text: `Check ${index + 1}`, critical: false })) }];
    await openSavedReview();
    fireEvent.click(screen.getByRole('button', { name: 'Run full checklist' }));
    await screen.findByText('Done. Open a finding or the full report.');
    expect(api.runReviewItems.invoke.mock.calls.map(([args]) => args.itemIds)).toEqual([
      ['i01', 'i02', 'i03'], ['i04', 'i05', 'i06'], ['i07'],
    ]);
    expect(api.summarizeReview.invoke).toHaveBeenCalledTimes(1);
    expect(screen.getByText('7 / 7 checks assessed')).toBeVisible();
  });

  it('prepares question-to-DAX cases before the dependent checks, including a selected dependent item', async () => {
    store.saved.sections = [{ ...sections[0], id: 's8', items: ['i70', 'i71', 'i72'].map((id) => ({ id, text: `Check ${id}`, critical: false })) }];
    await openSavedReview();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select i71' }));
    fireEvent.click(screen.getByRole('button', { name: 'Run selected' }));
    await waitFor(() => expect(api.runReviewItems.invoke).toHaveBeenCalledTimes(2));
    expect(api.runReviewItems.invoke.mock.calls.map(([args]) => args.itemIds)).toEqual([['i70'], ['i71']]);
    await waitFor(() => expect(screen.getByText('2 / 3 checks assessed')).toBeVisible());
    expect(api.summarizeReview.invoke).not.toHaveBeenCalled();
  });

  it('does not count execution errors as completed assessments, and can retry just those checks', async () => {
    // The check fails, the page retries it once on its own, and it fails again: what is left is for the user to retry.
    const failing = async () => {
      store.saved = { ...store.saved, results: [{ ...finding('i01'), status: 'error', fixable: false }], run: { ...run, status: 'partial' } };
      return reviewJson(store.saved);
    };
    api.runReviewItems.invoke.mockImplementationOnce(failing).mockImplementationOnce(failing);
    await openSavedReview();
    fireEvent.click(screen.getByRole('button', { name: 'Run full checklist' }));
    const retry = await screen.findByRole('button', { name: 'Retry failed checks' });
    await waitFor(() => expect(retry).toBeEnabled());
    expect(api.runReviewItems.invoke).toHaveBeenCalledTimes(2);
    expect(screen.getByText('0 / 1 checks assessed')).toBeVisible();
    expect(screen.getByText('error: 1')).toBeVisible();
    expect(screen.queryByText(/^manual:/)).toBeNull();
    expect(api.summarizeReview.invoke).not.toHaveBeenCalled();
    fireEvent.click(retry);
    await screen.findByText('Done. Open a finding or the full report.');
    expect(api.runReviewItems.invoke).toHaveBeenCalledTimes(3);
    expect(screen.getByText('error: 0')).toBeVisible();
  });

  it('resumes only missing checks instead of re-running persisted results', async () => {
    store.saved.sections = [{ ...sections[0], items: [...sections[0].items, { id: 'i02', text: 'Check types', critical: false }] }];
    store.saved.results = [finding('i01')];
    await openSavedReview();
    fireEvent.click(screen.getByRole('button', { name: 'Resume remaining checks' }));
    await screen.findByText('Done. Open a finding or the full report.');
    expect(api.runReviewItems.invoke).toHaveBeenCalledWith({ runId: run.id, itemIds: ['i02'], userToken: tokenPattern, session: 0 }, { timeoutMs: 245_000 });
  });

  it('allows summary recovery without rerunning all completed checks', async () => {
    api.summarizeReview.invoke.mockRejectedValueOnce(new Error('Summary timed out'));
    await openSavedReview();
    fireEvent.click(screen.getByRole('button', { name: 'Run full checklist' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Summary timed out');
    fireEvent.click(screen.getByRole('button', { name: 'Generate summary' }));
    await screen.findByText('Done. Open a finding or the full report.');
    expect(api.runReviewItems.invoke).toHaveBeenCalledTimes(1);
    expect(api.summarizeReview.invoke).toHaveBeenCalledTimes(2);
  });

  it('stops after the current batch without starting a summary or losing saved findings', async () => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    api.runReviewItems.invoke.mockImplementationOnce(async () => {
      await pending;
      store.saved = { ...store.saved, run: { ...run, status: 'partial' }, results: [finding('i01')] };
      return reviewJson(store.saved);
    });
    await openSavedReview();
    fireEvent.click(screen.getByRole('button', { name: 'Run full checklist' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Stop after current batch' }));
    await act(async () => { finish(); });
    expect(await screen.findByText(/Stopped after the current batch/)).toBeVisible();
    expect(screen.getByText('1 / 1 checks assessed')).toBeVisible();
    expect(api.summarizeReview.invoke).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Generate summary' })).toBeEnabled();
  });

  it('blocks stale inputs and disables the pickers while an invocation is in flight', async () => {
    let finish!: (value: ReturnType<typeof reviewJson>) => void;
    api.getHostedState.invoke.mockResolvedValue({ sections, run: null, auth: authSettings });
    render(<App />);
    await loadChosenModel(guid(1), guid(11));
    expect(screen.getByRole('button', { name: 'Run full checklist' })).toBeEnabled();
    pick(screen.getByRole('listbox', { name: 'Semantic model' }), guid(12));
    expect(screen.getByRole('button', { name: 'Run full checklist' })).toBeDisabled();
    expect(screen.getByText(/Inputs changed\. Load model again/)).toBeVisible();
    pick(screen.getByRole('listbox', { name: 'Semantic model' }), guid(11));
    expect(screen.getByRole('button', { name: 'Run full checklist' })).toBeEnabled();
    api.runReviewItems.invoke.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    fireEvent.click(screen.getByRole('button', { name: 'Run full checklist' }));
    expect(listDisabled(screen.getByRole('listbox', { name: 'Workspace' }))).toBe(true);
    expect(listDisabled(screen.getByRole('listbox', { name: 'Semantic model' }))).toBe(true);
    expect(screen.getByRole('button', { name: 'Load model' })).toBeDisabled();
    await act(async () => { finish(reviewJson(store.saved)); });
    await waitFor(() => expect(listDisabled(screen.getByRole('listbox', { name: 'Semantic model' }))).toBe(false));
  });

  it('shows a resumed model by name and lets the user keep it or change it', async () => {
    await openSavedReview();
    expect(screen.getByText('Sample model')).toBeVisible();
    expect(screen.queryByRole('listbox', { name: 'Workspace' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Change model' }));
    expect(await screen.findByRole('listbox', { name: 'Workspace' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Run full checklist' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Load model' })).toBeDisabled();
    expect(screen.getByText(/Choose a workspace and a semantic model/)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Keep current model' }));
    expect(screen.queryByRole('listbox', { name: 'Workspace' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Run full checklist' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Change model' }));
    await chooseModel(guid(2), guid(13));
    fireEvent.click(screen.getByRole('button', { name: 'Load model' }));
    expect(await screen.findByText('Loaded model')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Run full checklist' })).toBeEnabled();
  });

  it('does not tell the user to reload when the review belongs to an earlier sign-in and must be loaded again', async () => {
    store.saved.results = [];
    api.runReviewItems.invoke.mockRejectedValueOnce(new Error('This review was started before per-user sign-in. Load the model again to start a new review under your own access.'));
    await openSavedReview();
    fireEvent.click(screen.getByRole('button', { name: 'Run full checklist' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Load the model again to start a new review under your own access.');
    expect(alert).not.toHaveTextContent('Reload the app');
  });

  it('still tells the user that completed findings were saved when a run fails for another reason', async () => {
    api.runReviewItems.invoke.mockRejectedValueOnce(new Error('Foundry is busy.'));
    await openSavedReview();
    fireEvent.click(screen.getByRole('button', { name: 'Run full checklist' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Foundry is busy. Completed findings have been saved. Reload the app and choose Resume last review to continue.');
  });

  it('rejects duplicate or out-of-scope findings rather than displaying misleading counters', async () => {
    store.saved.results = [finding('unknown')];
    render(<App />);
    await resumeLastReview();
    expect(await screen.findByRole('alert')).toHaveTextContent('saved findings do not match');
    expect(screen.getByText('0 / 1 checks assessed')).toBeVisible();
  });

  it('starts on the pickers and offers the last review for resuming instead of showing it as loaded', async () => {
    store.saved.results = [finding('i01')];
    render(<App />);
    expect(await screen.findByRole('listbox', { name: 'Workspace' })).toBeVisible();
    expect(screen.getByRole('group', { name: 'Last review' })).toHaveTextContent('Last review: Sample model');
    expect(screen.queryByText(/^Loaded:/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Change model' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Load model' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Run full checklist' })).toBeDisabled();
    expect(screen.queryByText('Finding for i01')).toBeNull();
    expect(api.reviewState.invoke).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Resume last review' }));
    expect(await screen.findByText('Finding for i01')).toBeVisible();
    expect(api.reviewState.invoke).toHaveBeenCalledWith({ runId: run.id }, { timeoutMs: 90_000 });
    expect(screen.queryByRole('group', { name: 'Last review' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Change model' })).toBeVisible();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run full checklist' })).toBeEnabled());
  });

  it('offers nothing to resume when the server has no review this account can continue', async () => {
    api.getHostedState.invoke.mockResolvedValue({ sections, run: null, auth: authSettings });
    render(<App />);
    await screen.findByRole('listbox', { name: 'Workspace' });
    expect(screen.queryByRole('group', { name: 'Last review' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Resume last review' })).toBeNull();
    expect(screen.queryByRole('group', { name: 'Reviews of other models' })).toBeNull();
  });

  it('also offers the newest review of each other model, and resumes the one that is chosen instead of the last', async () => {
    const other = { ...run, id: 'run-other', displayName: 'Other model', status: 'complete', createdAt: '2026-11-01T09:12:00.000Z' };
    store.saved.results = [finding('i01')];
    store.earlier = [other, { ...other, id: 'run-partial', displayName: 'Half-checked model', status: 'partial' }];
    render(<App />);
    expect(await screen.findByRole('group', { name: 'Last review' })).toHaveTextContent('Last review: Sample model');
    const list = screen.getByRole('group', { name: 'Reviews of other models' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(2);
    expect(list).toHaveTextContent(/Other model · started .*2026.* · every check has a result/);
    expect(list).toHaveTextContent('Half-checked model');
    expect(list).toHaveTextContent('partly checked');
    expect(api.reviewState.invoke).not.toHaveBeenCalled();

    fireEvent.click(within(list).getByRole('button', { name: /^Resume the review of Other model/ }));
    expect(await screen.findByText('Finding for i01')).toBeVisible();
    expect(api.reviewState.invoke).toHaveBeenCalledWith({ runId: 'run-other' }, { timeoutMs: 90_000 });
    expect(api.reviewState.invoke).not.toHaveBeenCalledWith({ runId: run.id }, expect.anything());
    expect(screen.queryByRole('group', { name: 'Reviews of other models' })).toBeNull();
    expect(screen.queryByRole('group', { name: 'Last review' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Change model' })).toBeVisible();
  });

  it('offers the earlier reviews even when the last one cannot be resumed, and keeps them when a chosen one cannot be restored', async () => {
    const other = { ...run, id: 'run-other', displayName: 'Other model', status: 'complete' };
    api.getHostedState.invoke.mockResolvedValue({ sections, run: { ...run, status: 'error' }, earlier: [other], auth: authSettings });
    api.reviewState.invoke.mockRejectedValueOnce(new Error('Data service unavailable'));
    render(<App />);
    const list = await screen.findByRole('group', { name: 'Reviews of other models' });
    expect(within(list).getByText('Earlier reviews')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Resume last review' })).toBeNull();
    fireEvent.click(within(list).getByRole('button', { name: /^Resume the review of Other model/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Data service unavailable');
    expect(screen.getByRole('group', { name: 'Reviews of other models' })).toBeVisible();
    fireEvent.click(within(screen.getByRole('group', { name: 'Reviews of other models' })).getByRole('button', { name: /^Resume the review of Other model/ }));
    expect(await screen.findByRole('button', { name: 'Change model' })).toBeVisible();
    expect(api.reviewState.invoke).toHaveBeenLastCalledWith({ runId: 'run-other' }, { timeoutMs: 90_000 });
  });

  it('ignores a list of earlier reviews that is not a list of reviews, and drops it once a model is loaded', async () => {
    for (const earlier of ['nope', [null, 5, { id: '', displayName: '' }], undefined]) {
      api.getHostedState.invoke.mockResolvedValue({ sections, run: null, earlier, auth: authSettings });
      const view = render(<App />);
      await screen.findByRole('listbox', { name: 'Workspace' });
      expect(screen.queryByRole('group', { name: 'Reviews of other models' })).toBeNull();
      view.unmount();
    }
    store.earlier = [{ ...run, id: 'run-other', displayName: 'Other model', status: 'complete' }];
    api.getHostedState.invoke.mockImplementation(async () => ({ sections: store.saved.sections, run: store.saved.run, earlier: store.earlier, owner: 'owner', auth: authSettings }));
    render(<App />);
    await screen.findByRole('group', { name: 'Reviews of other models' });
    await loadChosenModel(guid(1), guid(11));
    expect(screen.queryByRole('group', { name: 'Reviews of other models' })).toBeNull();
  });

  it('does not offer a review that is still being prepared or ended in an error', async () => {
    for (const status of ['preparing', 'error']) {
      api.getHostedState.invoke.mockResolvedValue({ sections, run: { ...run, status }, auth: authSettings });
      const view = render(<App />);
      await screen.findByRole('listbox', { name: 'Workspace' });
      expect(screen.queryByRole('button', { name: 'Resume last review' })).toBeNull();
      view.unmount();
    }
  });

  it('says when the last review was started, and drops the offer once another model is loaded', async () => {
    store.saved.run = { ...store.saved.run, createdAt: '2026-11-01T09:12:00.000Z' };
    render(<App />);
    expect(await screen.findByRole('group', { name: 'Last review' })).toHaveTextContent(/Sample model · started .*2026/);
    await loadChosenModel(guid(1), guid(11));
    expect(screen.queryByRole('group', { name: 'Last review' })).toBeNull();
    expect(api.reviewState.invoke).not.toHaveBeenCalledWith({ runId: run.id }, expect.anything());
  });

  it('keeps offering the review when it cannot be restored, and says why', async () => {
    api.reviewState.invoke.mockRejectedValueOnce(new Error('Data service unavailable'));
    render(<App />);
    await resumeLastReview();
    expect(await screen.findByRole('alert')).toHaveTextContent('Data service unavailable');
    expect(screen.getByRole('button', { name: 'Resume last review' })).toBeEnabled();
    await resumeLastReview();
    expect(await screen.findByRole('button', { name: 'Change model' })).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('asks for the last review again by itself when the server does not answer, and restores it when one try is answered', async () => {
    api.reviewState.invoke.mockRejectedValueOnce(new Error('Request timed out after 90000ms')).mockRejectedValueOnce(new Error('HTTP Error 503'));
    render(<App />);
    await resumeLastReview();
    expect(await screen.findByRole('button', { name: 'Change model' })).toBeVisible();
    expect(api.reviewState.invoke).toHaveBeenCalledTimes(3);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('says that the database is slow, and that nothing was lost, when the last review never answers, and keeps offering it', async () => {
    api.reviewState.invoke.mockRejectedValue(new Error('Request timed out after 90000ms'));
    render(<App />);
    await resumeLastReview();
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Request timed out after 90000ms');
    expect(alert).toHaveTextContent('slow to answer, usually because the Fabric capacity is busy. Nothing was lost');
    expect(api.reviewState.invoke).toHaveBeenCalledTimes(3);
    expect(screen.getByRole('button', { name: 'Resume last review' })).toBeEnabled();
  });

  it('keeps the loaded review when the app is reloaded, rather than offering it again', async () => {
    await openSavedReview();
    fireEvent.click(screen.getByRole('button', { name: 'Reload app' }));
    await waitFor(() => expect(api.getHostedState.invoke).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Reload app' })).toBeEnabled());
    expect(screen.queryByRole('group', { name: 'Last review' })).toBeNull();
    expect(screen.getByText('Sample model')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Run full checklist' })).toBeEnabled();
  });

  it('accepts JSON-encoded outputs as well as decoded outputs and survives Strict Mode initialization', async () => {
    api.getHostedState.invoke.mockResolvedValue(JSON.stringify({ sections, run: null, auth: authSettings }));
    api.foundryStatus.invoke.mockResolvedValue(JSON.stringify(health));
    api.listWorkspaces.invoke.mockResolvedValue(JSON.stringify({ items: [{ id: guid(1), name: 'Finance' }], truncated: false }));
    render(<StrictMode><App /></StrictMode>);
    expect(await screen.findByText(/Microsoft Foundry agents ready/)).toBeVisible();
    expect(screen.getByRole('heading', { name: sections[0].title })).toBeVisible();
    expect(await screen.findByRole('option', { name: 'Finance' })).toBeVisible();
  });

  it('opens sandboxed reports and read-only fix previews and surfaces preview errors inside the dialog', async () => {
    store.saved.results = [finding('i01')];
    api.previewReviewFix.invoke
      .mockResolvedValueOnce({ summary: 'Proposed edit', warnings: ['Review before applying'], noFix: '', html: '<p>Diff</p>', patch: 'patch', zip: 'UEs=' })
      .mockRejectedValueOnce(new Error('Fix timed out'));
    await openSavedReview();
    fireEvent.click(screen.getByRole('button', { name: 'Open full report' }));
    expect(await screen.findByRole('dialog', { name: 'Full readiness report' })).toBeVisible();
    expect(screen.getByTitle('Full readiness report')).toHaveAttribute('sandbox', '');
    fireEvent.click(screen.getByRole('button', { name: 'Close report' }));
    fireEvent.click(screen.getByRole('button', { name: /Use a star schema$/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Preview fix' }));
    expect(await screen.findByRole('heading', { name: 'Proposed edit' })).toBeVisible();
    expect(screen.queryByRole('button', { name: /Download/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Preview fix' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Fix timed out');
    expect(screen.queryByRole('heading', { name: 'Proposed edit' })).toBeNull();
  });
});

const improvePage = () => pages.improve as PageProps;
const evaluatePage = () => pages.evaluate as PageProps;
type TabName = 'Review' | 'Improve' | 'Evaluate';
const tab = (name: TabName) => screen.getByRole('tab', { name });
const FIVE = ['i01', 'i02', 'i03', 'i04', 'i05'].map((id) => ({ id, text: `Check ${id}`, critical: false }));
const ALL_ROUTES = [
  routed('i01', 'agent-editable', 'fail'), routed('i02', 'user-config', 'warn'), routed('i03', 'data-agent', 'manual'),
  routed('i04', 'service-only', 'warn'), routed('i05', 'process', 'fail'),
];
const rowOf = (itemId: string) => screen.getByRole('checkbox', { name: `Select ${itemId}` }).closest('tr') as HTMLElement;
async function showPage(name: Exclude<TabName, 'Review'>) {
  fireEvent.click(tab(name));
  await screen.findByRole('region', { name: `${name} page` });
}

describe('the pages of a loaded review', () => {
  it('shows the page tabs only once a model is loaded, and starts on Review', async () => {
    api.getHostedState.invoke.mockResolvedValue({ sections, run: null, auth: authSettings });
    render(<App />);
    await screen.findByRole('listbox', { name: 'Workspace' });
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(screen.queryByRole('tabpanel')).toBeNull();
    await loadChosenModel(guid(1), guid(11));
    expect(screen.getByRole('tablist', { name: 'Pages' })).toBeVisible();
    expect(screen.getAllByRole('tab').map((entry) => entry.textContent?.replace(/\d.*$/, ''))).toEqual(['Review', 'Improve', 'Evaluate']);
    expect(tab('Review')).toHaveAttribute('aria-selected', 'true');
  });

  it('shows the tabs for a resumed review too, with the Review page in the Review tab panel', async () => {
    await openSavedReview();
    const panel = screen.getByRole('tabpanel', { name: 'Review' });
    expect(tab('Review')).toHaveAttribute('aria-controls', panel.id);
    expect(within(panel).getByRole('heading', { name: 'Choose a semantic model' })).toBeVisible();
    expect(within(panel).getByRole('button', { name: 'Run full checklist' })).toBeEnabled();
    expect(within(panel).getByRole('heading', { name: sections[0].title })).toBeVisible();
    expect(within(panel).getByRole('progressbar', { name: 'Checklist progress' })).toBeInTheDocument();
  });

  it('counts a check that a change made out of date as a check to run again, not as an error', async () => {
    store.saved.sections = [{ ...sections[0], items: FIVE }];
    store.saved.results = [finding('i01'), { ...finding('i02'), status: 'error', headline: 'The model changed. Run this check again.' }, { ...finding('i03'), status: 'error' }];
    await openSavedReview();
    expect(screen.getByText('1 / 5 checks assessed')).toBeVisible();
    expect(screen.getByText('to run again: 1')).toBeVisible();
    expect(screen.getByText('error: 1')).toBeVisible();
  });

  it('says how many checks have a result on the Review tab, and which model it is about', async () => {
    store.saved.sections = [{ ...sections[0], items: FIVE }];
    store.saved.results = [finding('i01'), finding('i02'), { ...finding('i03'), status: 'error' }];
    await openSavedReview();
    expect(tab('Review')).toHaveAccessibleDescription('2 of 5 checks assessed.');
    expect(screen.getByText('Model: Sample model')).toBeVisible();
    expect(screen.getByText('Sample model')).toBeVisible();
  });

  it.each([
    ['has been run and is fine', evaluation('ok'), 'Latest evaluation: 86 %, high confidence.'],
    ['has not been run', evaluation('none'), 'No evaluation has been run on this model yet.'],
    ['is out of date', evaluation('stale'), 'The latest evaluation scored 86 %, but the model changed since.'],
    ['is below the threshold', evaluation('low'), 'Latest evaluation: 62 %, medium confidence, below the 80 % threshold.'],
  ])('shows on the Evaluate tab that the evaluation %s', async (_name, gateState, description) => {
    store.saved.evaluation = gateState;
    await openSavedReview();
    expect(tab('Evaluate')).toHaveAccessibleDescription(description);
  });

  it('shows nothing on the Evaluate tab when the server reports no evaluation', async () => {
    await openSavedReview();
    expect(tab('Evaluate')).not.toHaveAccessibleDescription();
  });

  it('opens the Improve page with what it needs from the review', async () => {
    store.saved.results = [finding('i01')];
    await openSavedReview();
    await showPage('Improve');
    expect(tab('Improve')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('region', { name: 'Improve page' })).toHaveTextContent('Improve page of Sample model');
    const props = improvePage();
    expect(props.run).toMatchObject({ id: run.id, displayName: 'Sample model' });
    expect(props.sections).toEqual(store.saved.sections);
    expect(props.results.map((result) => result.itemId)).toEqual(['i01']);
    expect(props).toMatchObject({ signedIn: true, accountName: 'Test User', foundryReady: true, shellBusy: false });
    expect(props.client.functions).toBe(api);
    for (const callback of [props.withToken, props.applyReviewState, props.openFinding, props.rerunItems, props.goTo]) expect(callback).toBeTypeOf('function');
  });

  it('opens the Evaluate page the same way', async () => {
    store.saved.results = [finding('i01')];
    await openSavedReview();
    await showPage('Evaluate');
    expect(tab('Evaluate')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('region', { name: 'Evaluate page' })).toHaveTextContent('Evaluate page of Sample model');
    expect(evaluatePage()).toMatchObject({ signedIn: true, accountName: 'Test User', foundryReady: true, shellBusy: false });
    expect(evaluatePage().run.id).toBe(run.id);
  });

  it('hides the Review page while another page is shown, and shows it again as it was', async () => {
    store.saved.sections = [{ ...sections[0], items: FIVE }];
    store.saved.results = [finding('i01')];
    await openSavedReview();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select i02' }));
    await showPage('Improve');
    expect(screen.queryByRole('button', { name: 'Run full checklist' })).toBeNull();
    expect(screen.queryByRole('tabpanel', { name: 'Review' })).toBeNull();
    expect(screen.getByText('Finding for i01')).not.toBeVisible();
    fireEvent.click(tab('Review'));
    expect(screen.getByRole('tabpanel', { name: 'Review' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Run full checklist' })).toBeEnabled();
    expect(screen.getByText('Finding for i01')).toBeVisible();
    expect(screen.getByRole('checkbox', { name: 'Select i02' })).toBeChecked();
    expect(screen.getByText('1 / 5 checks assessed')).toBeVisible();
    expect(screen.queryByRole('region', { name: 'Improve page' })).toBeNull();
  });

  it('shows one page at a time, and removes a page when it is left so that it asks the server again when it is opened', async () => {
    await openSavedReview();
    await showPage('Evaluate');
    await showPage('Improve');
    expect(screen.queryByRole('region', { name: 'Evaluate page' })).toBeNull();
    expect(screen.getAllByRole('tabpanel')).toHaveLength(1);
    fireEvent.click(tab('Evaluate'));
    expect(await screen.findByRole('region', { name: 'Evaluate page' })).toBeVisible();
    expect(screen.queryByRole('region', { name: 'Improve page' })).toBeNull();
  });

  it('keeps the checks running while another page is shown, and says on that page what they are doing', async () => {
    let finish!: () => void;
    api.runReviewItems.invoke.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => { finish = resolve; });
      store.saved = { ...store.saved, run: { ...run, status: 'partial' }, results: [finding('i01')] };
      return reviewJson(store.saved);
    });
    await openSavedReview();
    fireEvent.click(screen.getByRole('button', { name: 'Run full checklist' }));
    await waitFor(() => expect(api.runReviewItems.invoke).toHaveBeenCalledTimes(1));
    await showPage('Improve');
    const status = await screen.findByRole('status');
    expect(status).toHaveTextContent('On the Review page: Foundry agent checking Semantic Model Optimization: i01');
    expect(improvePage().shellBusy).toBe(true);
    await act(async () => { finish(); });
    await waitFor(() => expect(improvePage().shellBusy).toBe(false));
    expect(screen.queryByText(/On the Review page:/)).toBeNull();
    fireEvent.click(tab('Review'));
    expect(await screen.findByText('Done. Open a finding or the full report.')).toBeVisible();
    expect(screen.getByText('1 / 1 checks assessed')).toBeVisible();
  });

  it('lets a page send the person back to Review, and puts the keyboard focus on the Review tab', async () => {
    await openSavedReview();
    await showPage('Improve');
    const back = screen.getByRole('button', { name: 'Improve: back to Review' });
    back.focus();
    fireEvent.click(back);
    expect(tab('Review')).toHaveAttribute('aria-selected', 'true');
    expect(tab('Review')).toHaveFocus();
    expect(screen.queryByRole('region', { name: 'Improve page' })).toBeNull();
    act(() => improvePage().goTo('evaluate'));
    expect(await screen.findByRole('region', { name: 'Evaluate page' })).toBeVisible();
    expect(tab('Evaluate')).toHaveFocus();
  });

  it('does not take the focus when the review is loaded, only when the page changes', async () => {
    await openSavedReview();
    expect(tab('Review')).not.toHaveFocus();
    expect(document.body).toHaveFocus();
  });

  it('brings the tabs back into view when the person had scrolled past them, and only then', async () => {
    const scrollTo = vi.spyOn(window, 'scrollTo').mockImplementation(() => undefined);
    const scrolled = Object.getOwnPropertyDescriptor(window, 'scrollY');
    Object.defineProperty(window, 'scrollY', { value: 900, configurable: true });
    try {
      await openSavedReview();
      await showPage('Improve');
      vi.spyOn(tab('Review'), 'getBoundingClientRect').mockReturnValue({ top: -300 } as DOMRect);
      act(() => improvePage().goTo('review'));
      expect(scrollTo).toHaveBeenCalledExactlyOnceWith({ top: 900 - 300 - 16, behavior: 'auto' });
      scrollTo.mockClear();
      await showPage('Evaluate');
      vi.spyOn(tab('Review'), 'getBoundingClientRect').mockReturnValue({ top: 40 } as DOMRect);
      act(() => evaluatePage().goTo('review'));
      expect(scrollTo).not.toHaveBeenCalled();
    } finally {
      if (scrolled) Object.defineProperty(window, 'scrollY', scrolled); else Reflect.deleteProperty(window, 'scrollY');
      scrollTo.mockRestore();
    }
  });

  it('never scrolls above the top of the page', async () => {
    const scrollTo = vi.spyOn(window, 'scrollTo').mockImplementation(() => undefined);
    try {
      await openSavedReview();
      await showPage('Improve');
      vi.spyOn(tab('Review'), 'getBoundingClientRect').mockReturnValue({ top: -4 } as DOMRect);
      act(() => improvePage().goTo('review'));
      expect(scrollTo).toHaveBeenCalledExactlyOnceWith({ top: 0, behavior: 'auto' });
    } finally {
      scrollTo.mockRestore();
    }
  });

  it('opens the details of a finding on the Review page when a page asks for it', async () => {
    store.saved.results = [finding('i01')];
    await openSavedReview();
    await showPage('Improve');
    act(() => improvePage().openFinding('i01'));
    expect(await screen.findByRole('dialog', { name: 'Finding details' })).toBeVisible();
    expect(api.itemDetails.invoke).toHaveBeenCalledExactlyOnceWith({ runId: run.id, itemId: 'i01' });
    expect(tab('Review')).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByRole('region', { name: 'Improve page' })).toBeNull();
  });

  it('only goes to Review when the finding it is asked for has no result yet', async () => {
    await openSavedReview();
    await showPage('Improve');
    act(() => improvePage().openFinding('i01'));
    expect(tab('Review')).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByRole('dialog', { name: 'Finding details' })).toBeNull();
    expect(api.itemDetails.invoke).not.toHaveBeenCalled();
  });

  it('stays where it is when it is asked for a finding the checklist does not have', async () => {
    store.saved.results = [finding('i01')];
    await openSavedReview();
    await showPage('Improve');
    act(() => improvePage().openFinding('i99'));
    expect(tab('Improve')).toHaveAttribute('aria-selected', 'true');
    expect(api.itemDetails.invoke).not.toHaveBeenCalled();
  });

  it('runs checks again on the Review page when a page asks for it', async () => {
    store.saved.results = [finding('i01')];
    await openSavedReview();
    await showPage('Improve');
    act(() => improvePage().rerunItems(['i01']));
    expect(tab('Review')).toHaveAttribute('aria-selected', 'true');
    await waitFor(() => expect(api.runReviewItems.invoke).toHaveBeenCalledWith({ runId: run.id, itemIds: ['i01'], userToken: tokenPattern, session: 0 }, { timeoutMs: 245_000 }));
    expect(await screen.findByText('Done. Open a finding or the full report.')).toBeVisible();
  });

  it('only goes to Review when the checks cannot run, as the Run buttons there cannot either', async () => {
    api.foundryStatus.invoke.mockRejectedValue(new Error('Foundry permission denied'));
    store.saved.results = [finding('i01')];
    render(<App />);
    await resumeLastReview();
    await screen.findByRole('tablist', { name: 'Pages' });
    await showPage('Improve');
    expect(improvePage().foundryReady).toBe(false);
    act(() => improvePage().rerunItems(['i01']));
    expect(tab('Review')).toHaveAttribute('aria-selected', 'true');
    expect(api.runReviewItems.invoke).not.toHaveBeenCalled();
  });

  it('takes the review a page hands it and shows it on both sides', async () => {
    await openSavedReview();
    await showPage('Improve');
    store.saved = { ...store.saved, results: [finding('i01', 'pass')] };
    act(() => improvePage().applyReviewState(reviewJson(store.saved)));
    await waitFor(() => expect(improvePage().results).toHaveLength(1));
    fireEvent.click(tab('Review'));
    expect(screen.getByText('1 / 1 checks assessed')).toBeVisible();
    expect(tab('Review')).toHaveAccessibleDescription('1 of 1 checks assessed.');
  });

  it('takes a review sent as JSON text as well', async () => {
    await openSavedReview();
    await showPage('Evaluate');
    store.saved = { ...store.saved, results: [finding('i01', 'fail')] };
    act(() => evaluatePage().applyReviewState(JSON.stringify(reviewJson(store.saved))));
    await waitFor(() => expect(evaluatePage().results).toHaveLength(1));
    expect(evaluatePage().results[0]).toMatchObject({ itemId: 'i01', status: 'fail' });
  });

  it('refuses a review it cannot read, and keeps the one it has', async () => {
    store.saved.results = [finding('i01')];
    await openSavedReview();
    await showPage('Improve');
    expect(() => improvePage().applyReviewState({ run: 5 })).toThrow('The server returned an invalid response.');
    expect(() => improvePage().applyReviewState({ ...reviewJson(store.saved), results: [finding('unknown')] })).toThrow('saved findings do not match');
    expect(improvePage().results.map((result) => result.itemId)).toEqual(['i01']);
    expect(improvePage().run.displayName).toBe('Sample model');
  });

  it('opens on Review when the review under a page is another one, and the page then starts again on that review', async () => {
    await openSavedReview();
    await showPage('Improve');
    store.saved = { ...store.saved, run: { ...run, id: 'another-run', displayName: 'Another model' } };
    act(() => improvePage().applyReviewState(reviewJson(store.saved)));
    await waitFor(() => expect(tab('Review')).toHaveAttribute('aria-selected', 'true'));
    expect(screen.queryByRole('region', { name: 'Improve page' })).toBeNull();
    expect(screen.getByText('Model: Another model')).toBeVisible();
    fireEvent.click(tab('Improve'));
    expect(await screen.findByRole('region', { name: 'Improve page' })).toHaveTextContent('Improve page of Another model');
  });

  it('keeps the evaluation it knows when a reply does not mention it, for the same review only', async () => {
    store.saved.evaluation = evaluation('ok');
    await openSavedReview();
    await showPage('Improve');
    const withoutIt = Object.fromEntries(Object.entries(gate(store.saved)).filter(([key]) => key !== 'evaluation'));
    act(() => improvePage().applyReviewState({ ...reviewJson(store.saved), approval: withoutIt }));
    expect(tab('Evaluate')).toHaveAccessibleDescription('Latest evaluation: 86 %, high confidence.');
    const other = { ...store.saved, run: { ...run, id: 'another-run' } };
    act(() => improvePage().applyReviewState({ ...reviewJson(other), approval: withoutIt }));
    await waitFor(() => expect(tab('Evaluate')).not.toHaveAccessibleDescription());
  });

  it('gives a page the token of the signed-in person, with the extra permissions it asks for', async () => {
    await openSavedReview();
    await showPage('Improve');
    await expect(improvePage().withToken({}, async (userToken) => userToken)).resolves.toMatch(/^test-token-\d+$/);
    expect(userAuth.getToken).toHaveBeenLastCalledWith(authSettings.scopes, undefined);
    await improvePage().withToken({ dataAgent: true }, async () => undefined);
    expect(userAuth.getToken).toHaveBeenLastCalledWith([...authSettings.scopes, ...authSettings.dataAgentScopes], undefined);
  });

  it('tells a page that nobody is signed in, and shows the sign-in on that page', async () => {
    store.user = undefined;
    render(<App />);
    await resumeLastReview();
    await screen.findByRole('tablist', { name: 'Pages' });
    await showPage('Improve');
    expect(improvePage()).toMatchObject({ signedIn: false, accountName: '' });
    expect(screen.getByRole('button', { name: 'Sign in with Microsoft' })).toBeVisible();
    fireEvent.click(tab('Review'));
    expect(screen.getAllByRole('button', { name: 'Sign in with Microsoft' })).toHaveLength(1);
  });

  it('shows no sign-in on another page while the person is signed in', async () => {
    await openSavedReview();
    await showPage('Improve');
    expect(screen.queryByRole('button', { name: /Sign in/ })).toBeNull();
    expect(screen.getByText(/Signed in as/)).not.toBeVisible();
  });

  it('points out an error of the Review page on the other pages without repeating it, and goes back to it on request', async () => {
    api.runReviewItems.invoke.mockRejectedValue(new Error('Foundry is busy.'));
    await openSavedReview();
    fireEvent.click(screen.getByRole('button', { name: 'Run full checklist' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Foundry is busy.');
    await showPage('Improve');
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('The last operation on the Review page did not complete.');
    expect(alert).not.toHaveTextContent('Foundry is busy.');
    fireEvent.click(within(alert).getByRole('button', { name: 'Open the Review page' }));
    expect(tab('Review')).toHaveAttribute('aria-selected', 'true');
    expect(await screen.findByRole('alert')).toHaveTextContent('Foundry is busy.');
  });

  it('offers to reconnect on the other pages when the session ended during the checks', async () => {
    api.runReviewItems.invoke.mockRejectedValue(Object.assign(new Error('HTTP Error 401'), { status: 401 }));
    await openSavedReview();
    fireEvent.click(screen.getByRole('button', { name: 'Run full checklist' }));
    await screen.findByRole('alert');
    await showPage('Evaluate');
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent(SESSION_ENDED);
    fireEvent.click(within(alert).getByRole('button', { name: 'Reconnect and resume' }));
    expect(reloadApp).toHaveBeenCalledTimes(1);
    expect(peekInterruptedReview()).toBe(run.id);
  });

  it('keeps the hero counting the agents the server found, now that there are more of them', async () => {
    await openSavedReview();
    expect(screen.getByText(/Microsoft Foundry agents ready · model test-deployment · 8 agents\./)).toBeVisible();
  });

  it('says which version is deployed: the build of the page, and the build of the functions only when it is another one', async () => {
    api.foundryStatus.invoke.mockResolvedValue({ ...health, build: { commit: 'abc1234', time: '2026-01-01T00:00:00.000Z' } });
    await openSavedReview();
    expect(screen.getByText('Version abc1234')).toBeVisible();
    expect(versionLine({ commit: 'abc1234' }, { commit: 'def5678' })).toBe('Version abc1234 · functions def5678');
    expect(versionLine({ commit: 'abc1234' })).toBe('Version abc1234');
  });
});

/** What a page does when it starts or ends work that stops when it is left. */
function setBusy(page: PageProps, reason: string | null | undefined) {
  const report = page.setBusy;
  if (!report) throw new Error('The shell gave the page no setBusy.');
  act(() => report(reason as string | null));
}
/** What the Improve page does when it knows how many proposals wait for review. */
function reportCount(count: unknown) {
  const report = improvePage().reportCount;
  if (!report) throw new Error('The shell gave the Improve page no reportCount.');
  act(() => report(count as number | null));
}
const anotherReview = () => ({ ...store.saved, run: { ...run, id: 'another-run', displayName: 'Another model' } });

describe('leaving a page that is busy', () => {
  const APPLYING = 'A change is being applied to the model.';
  const WHAT_HAPPENS = 'If you leave this page, the step that is running now finishes on the server and its result is kept, but the next steps wait until you come back and continue.';
  const WORKING = 'Working…';
  const question = () => screen.queryByRole('alertdialog');
  const stay = () => screen.getByRole('button', { name: 'Stay on this page' });
  const leave = () => screen.getByRole('button', { name: 'Leave this page' });
  const strip = () => screen.getByRole('tablist').parentElement as HTMLElement;
  const liveMessage = () => strip().querySelector('[aria-live="polite"]') as HTMLElement;

  /** A complete review with the given page open and busy. */
  async function busyOn(name: 'Improve' | 'Evaluate' = 'Improve', reason = APPLYING) {
    store.saved.results = [finding('i01')];
    await openSavedReview();
    await showPage(name);
    setBusy(name === 'Improve' ? improvePage() : evaluatePage(), reason);
  }

  it('gives each page a way to say that it is busy, and only the Improve page a way to count its proposals', async () => {
    await openSavedReview();
    await showPage('Improve');
    expect(improvePage().setBusy).toBeTypeOf('function');
    expect(improvePage().reportCount).toBeTypeOf('function');
    await showPage('Evaluate');
    expect(evaluatePage().setBusy).toBeTypeOf('function');
    expect(evaluatePage().reportCount).toBeUndefined();
  });

  it('gives a page the same function for as long as it is open, and a new one each time it is opened', async () => {
    await openSavedReview();
    await showPage('Improve');
    const first = improvePage().setBusy;
    setBusy(improvePage(), APPLYING);
    setBusy(improvePage(), null);
    expect(improvePage().setBusy).toBe(first);
    await showPage('Evaluate');
    await showPage('Improve');
    expect(improvePage().setBusy).not.toBe(first);
  });

  it('goes to another page at once while the page has not said that it is busy', async () => {
    await openSavedReview();
    await showPage('Improve');
    fireEvent.click(tab('Evaluate'));
    expect(question()).toBeNull();
    expect(await screen.findByRole('region', { name: 'Evaluate page' })).toBeVisible();
    expect(tab('Evaluate')).toHaveAttribute('aria-selected', 'true');
  });

  it('asks before leaving a page that is busy, and says what is going on and what will happen', async () => {
    await busyOn();
    fireEvent.click(tab('Review'));
    const dialog = screen.getByRole('alertdialog', { name: 'Leave this page?' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(dialog).toHaveAccessibleDescription(`${APPLYING} ${WHAT_HAPPENS}`);
    expect(within(dialog).getAllByRole('button').map((entry) => entry.textContent)).toEqual(['Stay on this page', 'Leave this page']);
    expect(tab('Improve')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('region', { name: 'Improve page' })).toBeVisible();
  });

  it('puts the keyboard focus on Stay on this page, and keeps the page behind the question out of reach', async () => {
    await busyOn();
    fireEvent.click(tab('Review'));
    expect(stay()).toHaveFocus();
    const behind = document.querySelector('[inert]');
    expect(behind?.querySelector('[role="tablist"]')).not.toBeNull();
    expect(behind?.contains(screen.getByRole('alertdialog'))).toBe(false);
  });

  it('stays on the page, as it was, when the person chooses to stay, and gives the keyboard focus back to what asked', async () => {
    await busyOn();
    const region = screen.getByRole('region', { name: 'Improve page' });
    tab('Review').focus();
    fireEvent.click(tab('Review'));
    fireEvent.click(stay());
    expect(question()).toBeNull();
    expect(screen.getByRole('region', { name: 'Improve page' })).toBe(region);
    expect(tab('Improve')).toHaveAttribute('aria-selected', 'true');
    expect(within(tab('Improve')).getByText(WORKING)).toBeInTheDocument();
    await waitFor(() => expect(tab('Review')).toHaveFocus());
    expect(document.querySelector('[inert]')).toBeNull();
  });

  it('gives the focus back to the tab of the open page when nothing had it, as after a click in a browser that does not focus buttons', async () => {
    await busyOn();
    (document.activeElement as HTMLElement).blur();
    expect(document.body).toHaveFocus();
    fireEvent.click(tab('Review'));
    fireEvent.click(stay());
    await waitFor(() => expect(tab('Improve')).toHaveFocus());
  });

  it('asks again each time the person tries to leave after staying', async () => {
    await busyOn();
    fireEvent.click(tab('Review'));
    fireEvent.click(stay());
    fireEvent.click(tab('Evaluate'));
    expect(question()).not.toBeNull();
    fireEvent.click(leave());
    expect(await screen.findByRole('region', { name: 'Evaluate page' })).toBeVisible();
  });

  it('leaves the page when the person chooses to leave, with the keyboard focus on the tab of the page shown next', async () => {
    await busyOn();
    fireEvent.click(tab('Evaluate'));
    fireEvent.click(leave());
    expect(question()).toBeNull();
    expect(await screen.findByRole('region', { name: 'Evaluate page' })).toBeVisible();
    expect(screen.queryByRole('region', { name: 'Improve page' })).toBeNull();
    expect(tab('Evaluate')).toHaveAttribute('aria-selected', 'true');
    expect(tab('Evaluate')).toHaveFocus();
    expect(screen.queryByText(WORKING)).toBeNull();
    expect(document.querySelector('[inert]')).toBeNull();
  });

  it('does not ask again about the page that was left, nor about the one that is opened next, which has said nothing', async () => {
    await busyOn();
    fireEvent.click(tab('Review'));
    fireEvent.click(leave());
    fireEvent.click(tab('Improve'));
    expect(await screen.findByRole('region', { name: 'Improve page' })).toBeVisible();
    expect(screen.queryByText(WORKING)).toBeNull();
    fireEvent.click(tab('Review'));
    expect(question()).toBeNull();
    expect(tab('Review')).toHaveAttribute('aria-selected', 'true');
  });

  it('means stay on Escape', async () => {
    await busyOn();
    fireEvent.click(tab('Review'));
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Escape' });
    expect(question()).toBeNull();
    expect(tab('Improve')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('region', { name: 'Improve page' })).toBeVisible();
    expect(screen.getByText(WORKING)).toBeInTheDocument();
  });

  it('never leaves because of a click outside the question, nor because of Enter pressed on the dialog', async () => {
    await busyOn();
    fireEvent.click(tab('Review'));
    const dialog = screen.getByRole('alertdialog');
    const backdrop = dialog.parentElement as HTMLElement;
    fireEvent.mouseDown(backdrop);
    fireEvent.click(backdrop);
    fireEvent.keyDown(dialog, { key: 'Enter' });
    expect(question()).toBe(dialog);
    expect(tab('Improve')).toHaveAttribute('aria-selected', 'true');
    expect(stay()).toHaveFocus();
  });

  it('keeps Tab inside the question', async () => {
    await busyOn();
    fireEvent.click(tab('Review'));
    expect(fireEvent.keyDown(stay(), { key: 'Tab' })).toBe(false);
    expect(leave()).toHaveFocus();
    expect(fireEvent.keyDown(leave(), { key: 'Tab' })).toBe(false);
    expect(stay()).toHaveFocus();
  });

  it('asks for a tab chosen with the keyboard as it does for a click: moving to the tab asks nothing, opening it does', async () => {
    await busyOn();
    tab('Improve').focus();
    fireEvent.keyDown(tab('Improve'), { key: 'ArrowRight' });
    expect(tab('Evaluate')).toHaveFocus();
    expect(question()).toBeNull();
    fireEvent.click(document.activeElement as HTMLElement);
    expect(stay()).toHaveFocus();
    fireEvent.keyDown(stay(), { key: 'Escape' });
    await waitFor(() => expect(tab('Evaluate')).toHaveFocus());
    expect(tab('Improve')).toHaveAttribute('aria-selected', 'true');
    fireEvent.click(tab('Evaluate'));
    fireEvent.click(leave());
    expect(await screen.findByRole('region', { name: 'Evaluate page' })).toBeVisible();
    expect(tab('Evaluate')).toHaveFocus();
  });

  it('does not ask when the tab chosen is the one that is open', async () => {
    await busyOn();
    fireEvent.click(tab('Improve'));
    expect(question()).toBeNull();
    expect(tab('Improve')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText(WORKING)).toBeInTheDocument();
  });

  it.each([[null], [undefined]])('goes to another page at once again when the page says that it is idle (%s)', async (idle) => {
    await busyOn();
    setBusy(improvePage(), idle);
    expect(screen.queryByText(WORKING)).toBeNull();
    fireEvent.click(tab('Review'));
    expect(question()).toBeNull();
    expect(tab('Review')).toHaveAttribute('aria-selected', 'true');
  });

  it('forgets what a page said when it is left, and ignores what that page says afterwards', async () => {
    await busyOn();
    const left = improvePage();
    fireEvent.click(tab('Review'));
    fireEvent.click(leave());
    setBusy(left, 'A late word from the page that was left.');
    expect(screen.queryByText(WORKING)).toBeNull();
    fireEvent.click(tab('Evaluate'));
    expect(question()).toBeNull();
    expect(await screen.findByRole('region', { name: 'Evaluate page' })).toBeVisible();
    setBusy(left, 'And another.');
    expect(screen.queryByText(WORKING)).toBeNull();
    fireEvent.click(tab('Review'));
    expect(question()).toBeNull();
  });

  it('forgets the reason when another review replaces the page, so that the page is not busy when its review comes back', async () => {
    await busyOn();
    act(() => improvePage().applyReviewState(reviewJson(anotherReview())));
    await waitFor(() => expect(tab('Review')).toHaveAttribute('aria-selected', 'true'));
    expect(screen.queryByText(WORKING)).toBeNull();
    act(() => improvePage().applyReviewState(reviewJson(store.saved)));
    expect(await screen.findByRole('region', { name: 'Improve page' })).toHaveTextContent('Improve page of Sample model');
    expect(screen.queryByText(WORKING)).toBeNull();
    fireEvent.click(tab('Review'));
    expect(question()).toBeNull();
  });

  it.each([
    ['only blanks', '   ', 'Work on this page is still running.'],
    ['spaces around its sentence', '  Applying the change  ', 'Applying the change.'],
    ['a very long text', 'x'.repeat(400), `${'x'.repeat(300)}.`],
  ])('asks with a plain sentence when the page gave %s', async (_what, reason, sentence) => {
    await busyOn('Improve', reason);
    fireEvent.click(tab('Review'));
    expect(screen.getByRole('alertdialog')).toHaveAccessibleDescription(`${sentence} ${WHAT_HAPPENS}`);
  });

  it('asks when the page itself sends the person to another page, and goes there only when the person agrees', async () => {
    await busyOn();
    act(() => improvePage().goTo('evaluate'));
    expect(screen.getByRole('alertdialog')).toHaveAccessibleDescription(`${APPLYING} ${WHAT_HAPPENS}`);
    expect(screen.getByRole('region', { name: 'Improve page' })).toBeVisible();
    fireEvent.click(leave());
    expect(await screen.findByRole('region', { name: 'Evaluate page' })).toBeVisible();
    expect(tab('Evaluate')).toHaveFocus();
  });

  it('asks when a button of the page itself goes back to Review', async () => {
    await busyOn();
    fireEvent.click(screen.getByRole('button', { name: 'Improve: back to Review' }));
    expect(question()).not.toBeNull();
    expect(tab('Improve')).toHaveAttribute('aria-selected', 'true');
    fireEvent.click(leave());
    expect(tab('Review')).toHaveAttribute('aria-selected', 'true');
  });

  it('opens the details of a finding that a page asked for only once the person agreed to leave', async () => {
    await busyOn();
    act(() => improvePage().openFinding('i01'));
    expect(question()).not.toBeNull();
    expect(api.itemDetails.invoke).not.toHaveBeenCalled();
    fireEvent.click(leave());
    expect(await screen.findByRole('dialog', { name: 'Finding details' })).toBeVisible();
    expect(api.itemDetails.invoke).toHaveBeenCalledExactlyOnceWith({ runId: run.id, itemId: 'i01' });
    expect(tab('Review')).toHaveAttribute('aria-selected', 'true');
    expect(question()).toBeNull();
  });

  it('stays where it is, without asking, when a page asks for a finding the checklist does not have', async () => {
    await busyOn();
    act(() => improvePage().openFinding('i99'));
    expect(question()).toBeNull();
    expect(tab('Improve')).toHaveAttribute('aria-selected', 'true');
  });

  it('runs checks again that a page asked for only once the person agreed to leave', async () => {
    await busyOn();
    act(() => improvePage().rerunItems(['i01']));
    expect(question()).not.toBeNull();
    expect(api.runReviewItems.invoke).not.toHaveBeenCalled();
    fireEvent.click(leave());
    expect(tab('Review')).toHaveAttribute('aria-selected', 'true');
    await waitFor(() => expect(api.runReviewItems.invoke).toHaveBeenCalledWith({ runId: run.id, itemIds: ['i01'], userToken: tokenPattern, session: 0 }, { timeoutMs: 245_000 }));
  });

  it('forgets what a page asked for when the person stays, and does not do it later on another request to leave', async () => {
    await busyOn();
    act(() => improvePage().rerunItems(['i01']));
    fireEvent.click(stay());
    expect(api.runReviewItems.invoke).not.toHaveBeenCalled();
    expect(tab('Improve')).toHaveAttribute('aria-selected', 'true');
    fireEvent.click(tab('Evaluate'));
    fireEvent.click(leave());
    expect(await screen.findByRole('region', { name: 'Evaluate page' })).toBeVisible();
    expect(api.runReviewItems.invoke).not.toHaveBeenCalled();
  });

  it('asks when the person goes back to Review from the notice that the Review page has an error', async () => {
    api.runReviewItems.invoke.mockRejectedValue(new Error('Foundry is busy.'));
    await openSavedReview();
    fireEvent.click(screen.getByRole('button', { name: 'Run full checklist' }));
    await screen.findByRole('alert');
    await showPage('Improve');
    setBusy(improvePage(), APPLYING);
    fireEvent.click(within(screen.getByRole('alert')).getByRole('button', { name: 'Open the Review page' }));
    expect(question()).not.toBeNull();
    expect(tab('Improve')).toHaveAttribute('aria-selected', 'true');
    fireEvent.click(leave());
    expect(tab('Review')).toHaveAttribute('aria-selected', 'true');
    expect(await screen.findByRole('alert')).toHaveTextContent('Foundry is busy.');
  });

  it('says that the work is over when the page finished it while the question was open, and does not leave by itself', async () => {
    await busyOn();
    fireEvent.click(tab('Review'));
    setBusy(improvePage(), null);
    expect(screen.getByRole('alertdialog')).toHaveAccessibleDescription('The work on this page has finished, so you can leave it now.');
    expect(screen.queryByText(WORKING)).toBeNull();
    expect(tab('Improve')).toHaveAttribute('aria-selected', 'true');
    fireEvent.click(leave());
    expect(tab('Review')).toHaveAttribute('aria-selected', 'true');
  });

  it('follows what the page says about its work while the question is open', async () => {
    await busyOn();
    fireEvent.click(tab('Review'));
    setBusy(improvePage(), 'The proposal is ready to look at.');
    expect(screen.getByRole('alertdialog')).toHaveAccessibleDescription(`The proposal is ready to look at. ${WHAT_HAPPENS}`);
  });

  it('closes the question when the page goes away while it is open, and does not bring it back with the page', async () => {
    await busyOn();
    fireEvent.click(tab('Review'));
    expect(question()).not.toBeNull();
    act(() => improvePage().applyReviewState(reviewJson(anotherReview())));
    await waitFor(() => expect(question()).toBeNull());
    expect(document.querySelector('[inert]')).toBeNull();
    expect(tab('Review')).toHaveAttribute('aria-selected', 'true');
    act(() => improvePage().applyReviewState(reviewJson(store.saved)));
    expect(await screen.findByRole('region', { name: 'Improve page' })).toBeVisible();
    expect(question()).toBeNull();
    expect(document.querySelector('[inert]')).toBeNull();
  });

  it('never asks about the checks of the Review page, which go on while another page is shown', async () => {
    let finish!: () => void;
    api.runReviewItems.invoke.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => { finish = resolve; });
      store.saved = { ...store.saved, run: { ...run, status: 'partial' }, results: [finding('i01')] };
      return reviewJson(store.saved);
    });
    await openSavedReview();
    fireEvent.click(screen.getByRole('button', { name: 'Run full checklist' }));
    await waitFor(() => expect(api.runReviewItems.invoke).toHaveBeenCalledTimes(1));
    fireEvent.click(tab('Improve'));
    expect(question()).toBeNull();
    expect(await screen.findByRole('region', { name: 'Improve page' })).toBeVisible();
    expect(improvePage().shellBusy).toBe(true);
    expect(screen.queryByText(WORKING)).toBeNull();
    fireEvent.click(tab('Review'));
    expect(question()).toBeNull();
    expect(tab('Review')).toHaveAttribute('aria-selected', 'true');
    await act(async () => { finish(); });
    expect(await screen.findByText('Done. Open a finding or the full report.')).toBeVisible();
  });

  it('marks the tab of the page that is busy with Working…, and tells a screen reader politely', async () => {
    await openSavedReview();
    await showPage('Improve');
    expect(liveMessage()).toBeEmptyDOMElement();
    expect(screen.queryByText(WORKING)).toBeNull();
    setBusy(improvePage(), APPLYING);
    expect(within(tab('Improve')).getByText(WORKING)).toHaveAttribute('aria-hidden', 'true');
    expect(tab('Improve')).toHaveAccessibleDescription(`Working. ${APPLYING}`);
    expect(liveMessage()).toHaveTextContent(`Improve is working. ${APPLYING}`);
    setBusy(improvePage(), 'A proposal is being prepared.');
    expect(liveMessage()).toHaveTextContent('Improve is working. A proposal is being prepared.');
    setBusy(improvePage(), null);
    expect(screen.queryByText(WORKING)).toBeNull();
    expect(liveMessage()).toBeEmptyDOMElement();
    expect(tab('Improve')).not.toHaveAccessibleDescription();
  });

  it('does the same for the Evaluate page, and asks about it the same way', async () => {
    await busyOn('Evaluate', 'Questions are being written.');
    expect(within(tab('Evaluate')).getByText(WORKING)).toBeInTheDocument();
    expect(liveMessage()).toHaveTextContent('Evaluate is working. Questions are being written.');
    fireEvent.click(tab('Review'));
    expect(screen.getByRole('alertdialog')).toHaveAccessibleDescription(`Questions are being written. ${WHAT_HAPPENS}`);
    fireEvent.click(leave());
    expect(tab('Review')).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByText(WORKING)).toBeNull();
  });

  it('keeps the name of the tab to its word, and does not mix the live message up with the notices of the shell', async () => {
    await busyOn();
    expect(screen.getByRole('tab', { name: 'Improve' })).toBeVisible();
    expect(screen.queryByRole('status')).toBeNull();
  });
});

describe('the proposals that wait for review, on the Improve tab', () => {
  const waiting = (count: number) => `${count} ${count === 1 ? 'proposal is' : 'proposals are'} waiting for your review.`;

  it('shows no number until the Improve page says how many proposals wait', async () => {
    await openSavedReview();
    expect(tab('Improve')).not.toHaveAccessibleDescription();
    await showPage('Improve');
    expect(tab('Improve')).not.toHaveAccessibleDescription();
    expect(within(tab('Improve')).queryByText(/^\d+$/)).toBeNull();
  });

  it('shows the number on the Improve tab, as a badge and in words for a screen reader, and follows it', async () => {
    await openSavedReview();
    await showPage('Improve');
    reportCount(3);
    expect(within(tab('Improve')).getByText('3')).toHaveAttribute('aria-hidden', 'true');
    expect(tab('Improve')).toHaveAccessibleDescription(waiting(3));
    reportCount(1);
    expect(within(tab('Improve')).getByText('1')).toBeVisible();
    expect(tab('Improve')).toHaveAccessibleDescription(waiting(1));
    reportCount(12);
    expect(within(tab('Improve')).getByText('12')).toBeVisible();
  });

  it('keeps the name of the tab to its word', async () => {
    await openSavedReview();
    await showPage('Improve');
    reportCount(3);
    expect(screen.getByRole('tab', { name: 'Improve' })).toBeVisible();
  });

  it.each([[0], [null], [-1], [2.5], [Number.NaN], [Number.POSITIVE_INFINITY], ['3']])('shows no badge for %s', async (count) => {
    await openSavedReview();
    await showPage('Improve');
    reportCount(2);
    expect(tab('Improve')).toHaveAccessibleDescription(waiting(2));
    reportCount(count);
    expect(tab('Improve')).not.toHaveAccessibleDescription();
    expect(within(tab('Improve')).queryByText(/^\d+$/)).toBeNull();
  });

  it('keeps it while another page is shown, and when the Improve page is opened again', async () => {
    await openSavedReview();
    await showPage('Improve');
    reportCount(2);
    fireEvent.click(tab('Review'));
    expect(tab('Improve')).toHaveAccessibleDescription(waiting(2));
    await showPage('Evaluate');
    expect(tab('Improve')).toHaveAccessibleDescription(waiting(2));
    await showPage('Improve');
    expect(tab('Improve')).toHaveAccessibleDescription(waiting(2));
    reportCount(0);
    expect(tab('Improve')).not.toHaveAccessibleDescription();
  });

  it('does not show the count of another review, and ignores a page of the review that was replaced', async () => {
    await openSavedReview();
    await showPage('Improve');
    const replaced = improvePage().reportCount;
    reportCount(2);
    act(() => improvePage().applyReviewState(reviewJson(anotherReview())));
    await waitFor(() => expect(tab('Review')).toHaveAttribute('aria-selected', 'true'));
    expect(tab('Improve')).not.toHaveAccessibleDescription();
    act(() => replaced?.(7));
    expect(tab('Improve')).not.toHaveAccessibleDescription();
  });

  it('shows the count together with Working… on the same tab', async () => {
    await openSavedReview();
    await showPage('Improve');
    reportCount(2);
    setBusy(improvePage(), 'A proposal is being prepared.');
    expect(tab('Improve')).toHaveAccessibleDescription(`${waiting(2)} Working. A proposal is being prepared.`);
    expect(within(tab('Improve')).getByText('2')).toBeVisible();
    expect(within(tab('Improve')).getByText('Working…')).toBeVisible();
  });

  it('does not give the Evaluate page a way to count, so that nothing but the Improve tab can show a number', async () => {
    await openSavedReview();
    await showPage('Evaluate');
    expect(evaluatePage().reportCount).toBeUndefined();
  });
});

describe('the evaluation gate, read again', () => {
  const OK = 'Latest evaluation: 86 %, high confidence.';
  const NOT_RUN = 'No evaluation has been run on this model yet.';
  const OUT_OF_DATE = 'The latest evaluation scored 86 %, but the model changed since.';
  const approvalPanel = () => within(screen.getByRole('region', { name: 'Final approval – Copilot readiness', hidden: true }));
  const acceptButton = () => approvalPanel().queryByRole('button', { name: 'I accept this evaluation result', hidden: true });
  const settingButtons = () => approvalPanel().getAllByRole('button', { name: /^(I enabled this setting|Apply automatically)/, hidden: true });
  const pending = () => new Promise<unknown>(() => undefined);
  const ask = (page: PageProps) => {
    const read = page.refreshGate;
    if (!read) throw new Error('The shell gave the page no refreshGate.');
    act(() => read());
  };
  /** A review that can go ahead to the approval: its only check passed. */
  async function openFine(gateState: ReturnType<typeof evaluation> = evaluation('ok')) {
    store.saved.results = [finding('i01', 'pass')];
    store.saved.evaluation = gateState;
    await openSavedReview();
  }
  /** What the server says from now on: the evaluation data was deleted, or a change made the evaluation old. */
  const serverSays = (gateState: ReturnType<typeof evaluation>) => { store.saved = { ...store.saved, evaluation: gateState }; };
  /** Gives the tab and the approval time to change, when they are not meant to. */
  const settled = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

  it('gives both pages refreshGate, the same function for as long as the review is the same', async () => {
    await openSavedReview();
    await showPage('Improve');
    const first = improvePage().refreshGate;
    expect(first).toBeTypeOf('function');
    setBusy(improvePage(), 'Working.');
    setBusy(improvePage(), null);
    expect(improvePage().refreshGate).toBe(first);
    await showPage('Evaluate');
    expect(evaluatePage().refreshGate).toBe(first);
  });

  it('returns at once, so that a page has nothing to wait for', async () => {
    await openSavedReview();
    await showPage('Improve');
    expect(improvePage().refreshGate?.()).toBeUndefined();
    await waitFor(() => expect(api.approvalState.invoke).toHaveBeenCalledTimes(1));
  });

  it('shows the evaluation the server has now, in the tab and in the final approval, when a page asks for it to be read again', async () => {
    await openFine(evaluation('ok'));
    expect(tab('Evaluate')).toHaveAccessibleDescription(OK);
    expect(approvalPanel().getByText('86 % (high) on the current model')).toBeInTheDocument();
    expect(acceptButton()).toBeNull();
    for (const action of settingButtons()) expect(action).toBeEnabled();
    await showPage('Evaluate');
    serverSays(evaluation('none'));
    ask(evaluatePage());
    await waitFor(() => expect(tab('Evaluate')).toHaveAccessibleDescription(NOT_RUN));
    expect(approvalPanel().getByText('Not evaluated')).toBeInTheDocument();
    expect(acceptButton()).toBeEnabled();
    for (const action of settingButtons()) expect(action).toBeEnabled();
    expect(api.approvalState.invoke).toHaveBeenCalledExactlyOnceWith({ runId: run.id }, { timeoutMs: 60_000 });
  });

  it('shows that the evaluation is out of date once a change was made to the model, and then asks for it to be accepted', async () => {
    await openFine(evaluation('ok'));
    await showPage('Improve');
    serverSays(evaluation('stale'));
    ask(improvePage());
    await waitFor(() => expect(tab('Evaluate')).toHaveAccessibleDescription(OUT_OF_DATE));
    expect(approvalPanel().getByText('The model changed since the last evaluation')).toBeInTheDocument();
    fireEvent.click(tab('Review'));
    const accept = within(screen.getByRole('region', { name: 'Final approval – Copilot readiness' })).getByRole('button', { name: 'I accept this evaluation result' });
    expect(accept).toBeEnabled();
  });

  it('reads an approval that comes wrapped as { approval }, as the other replies are read', async () => {
    await openFine(evaluation('ok'));
    await showPage('Evaluate');
    serverSays(evaluation('none'));
    api.approvalState.invoke.mockImplementationOnce(async () => ({ approval: gate(store.saved) }));
    ask(evaluatePage());
    await waitFor(() => expect(tab('Evaluate')).toHaveAccessibleDescription(NOT_RUN));
  });

  it('keeps the evaluation it knows when the reply does not mention one', async () => {
    await openFine(evaluation('ok'));
    await showPage('Evaluate');
    const withoutIt = Object.fromEntries(Object.entries(gate(store.saved)).filter(([key]) => key !== 'evaluation'));
    api.approvalState.invoke.mockResolvedValueOnce(withoutIt);
    ask(evaluatePage());
    await waitFor(() => expect(api.approvalState.invoke).toHaveBeenCalledTimes(1));
    await settled();
    expect(tab('Evaluate')).toHaveAccessibleDescription(OK);
    expect(approvalPanel().getByText('86 % (high) on the current model')).toBeInTheDocument();
  });

  it.each([
    ['an error', () => Promise.reject(new Error('Data service unavailable'))],
    ['a session that ended', () => Promise.reject(Object.assign(new Error('HTTP Error 401'), { status: 401 }))],
    ['a reply that is not an approval', () => Promise.resolve({ ready: true })],
    ['a reply that is not even JSON', () => Promise.resolve('Service unavailable')],
  ])('keeps the gate it has, and says nothing, when reading it fails with %s', async (_what, answer) => {
    await openFine(evaluation('ok'));
    await showPage('Evaluate');
    serverSays(evaluation('none'));
    api.approvalState.invoke.mockImplementationOnce(answer);
    ask(evaluatePage());
    await waitFor(() => expect(api.approvalState.invoke).toHaveBeenCalledTimes(1));
    await settled();
    expect(tab('Evaluate')).toHaveAccessibleDescription(OK);
    expect(approvalPanel().getByText('86 % (high) on the current model')).toBeInTheDocument();
    expect(acceptButton()).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('status')).toBeNull();
    expect(evaluatePage().shellBusy).toBe(false);
    ask(evaluatePage());
    await waitFor(() => expect(tab('Evaluate')).toHaveAccessibleDescription(NOT_RUN));
    expect(acceptButton()).toBeEnabled();
  });

  it('shows nothing while it reads, and the person can go on', async () => {
    await openFine(evaluation('ok'));
    await showPage('Improve');
    api.approvalState.invoke.mockImplementationOnce(pending);
    ask(improvePage());
    await waitFor(() => expect(api.approvalState.invoke).toHaveBeenCalledTimes(1));
    expect(improvePage().shellBusy).toBe(false);
    expect(screen.queryByRole('status')).toBeNull();
    fireEvent.click(tab('Evaluate'));
    expect(await screen.findByRole('region', { name: 'Evaluate page' })).toBeVisible();
    expect(evaluatePage().shellBusy).toBe(false);
  });

  it('drops the answer when another review took over while it was on its way', async () => {
    await openFine(evaluation('ok'));
    await showPage('Improve');
    let answer!: (value: unknown) => void;
    api.approvalState.invoke.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    serverSays(evaluation('low'));
    ask(improvePage());
    act(() => improvePage().applyReviewState(reviewJson({ ...anotherReview(), evaluation: evaluation('none') })));
    await waitFor(() => expect(tab('Evaluate')).toHaveAccessibleDescription(NOT_RUN));
    await act(async () => { answer(gate(store.saved)); });
    expect(tab('Evaluate')).toHaveAccessibleDescription(NOT_RUN);
    expect(api.approvalState.invoke).toHaveBeenCalledTimes(1);
  });

  it('ignores a read that a page of a review that is gone asks for late', async () => {
    await openFine(evaluation('ok'));
    await showPage('Improve');
    const stale = improvePage().refreshGate;
    const gateOfTheFirst = gate(store.saved);
    act(() => improvePage().applyReviewState(reviewJson({ ...anotherReview(), evaluation: evaluation('none') })));
    await waitFor(() => expect(tab('Evaluate')).toHaveAccessibleDescription(NOT_RUN));
    api.approvalState.invoke.mockImplementationOnce(async () => gateOfTheFirst);
    act(() => stale?.());
    await waitFor(() => expect(api.approvalState.invoke).toHaveBeenCalledExactlyOnceWith({ runId: run.id }, { timeoutMs: 60_000 }));
    await settled();
    expect(tab('Evaluate')).toHaveAccessibleDescription(NOT_RUN);
  });

  it('lets a newer read win over an older one that is answered late', async () => {
    await openFine(evaluation('ok'));
    await showPage('Evaluate');
    let late!: (value: unknown) => void;
    api.approvalState.invoke.mockImplementationOnce(() => new Promise((resolve) => { late = resolve; }));
    const older = gate(store.saved);
    ask(evaluatePage());
    serverSays(evaluation('none'));
    ask(evaluatePage());
    await waitFor(() => expect(tab('Evaluate')).toHaveAccessibleDescription(NOT_RUN));
    await act(async () => { late(older); });
    expect(tab('Evaluate')).toHaveAccessibleDescription(NOT_RUN);
    expect(acceptButton()).toBeEnabled();
  });

  it('does not let a read that is answered late replace a reply that came before it', async () => {
    await openFine(evaluation('ok'));
    await showPage('Improve');
    let late!: (value: unknown) => void;
    api.approvalState.invoke.mockImplementationOnce(() => new Promise((resolve) => { late = resolve; }));
    const older = gate(store.saved);
    ask(improvePage());
    serverSays(evaluation('stale'));
    act(() => improvePage().applyReviewState(reviewJson(store.saved)));
    await waitFor(() => expect(tab('Evaluate')).toHaveAccessibleDescription(OUT_OF_DATE));
    await act(async () => { late(older); });
    expect(tab('Evaluate')).toHaveAccessibleDescription(OUT_OF_DATE);
  });

  it('does not let the read that starts on the way back to Review undo a sign-off made right after', async () => {
    store.saved.results = [finding('i01', 'warn')];
    await openSavedReview();
    await showPage('Improve');
    let late!: (value: unknown) => void;
    api.approvalState.invoke.mockImplementationOnce(() => new Promise((resolve) => { late = resolve; }));
    const older = gate(store.saved);
    fireEvent.click(tab('Review'));
    await waitFor(() => expect(api.approvalState.invoke).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Mark i01 done' }));
    expect(await screen.findByText('Remediation: 1 of 1 actionable items marked done')).toBeVisible();
    await act(async () => { late(older); });
    expect(screen.getByText('Remediation: 1 of 1 actionable items marked done')).toBeVisible();
  });

  describe('when the person comes back to the Review page', () => {
    it('reads the gate again by itself, so that a change the page did not report shows', async () => {
      await openFine(evaluation('ok'));
      await showPage('Evaluate');
      serverSays(evaluation('none'));
      await settled();
      expect(api.approvalState.invoke).not.toHaveBeenCalled();
      fireEvent.click(tab('Review'));
      await waitFor(() => expect(tab('Evaluate')).toHaveAccessibleDescription(NOT_RUN));
      expect(api.approvalState.invoke).toHaveBeenCalledExactlyOnceWith({ runId: run.id }, { timeoutMs: 60_000 });
      const panel = within(screen.getByRole('region', { name: 'Final approval – Copilot readiness' }));
      expect(panel.getByRole('button', { name: 'I accept this evaluation result' })).toBeEnabled();
      for (const action of settingButtons()) expect(action).toBeEnabled();
    });

    it('does so when a page sends the person back, too', async () => {
      await openFine(evaluation('ok'));
      await showPage('Improve');
      serverSays(evaluation('stale'));
      fireEvent.click(screen.getByRole('button', { name: 'Improve: back to Review' }));
      await waitFor(() => expect(tab('Evaluate')).toHaveAccessibleDescription(OUT_OF_DATE));
      expect(api.approvalState.invoke).toHaveBeenCalledTimes(1);
    });

    it('does so when the person left a page that was busy, once they agreed to leave it', async () => {
      await openFine(evaluation('ok'));
      await showPage('Improve');
      setBusy(improvePage(), 'A change is being applied to the model.');
      serverSays(evaluation('stale'));
      fireEvent.click(tab('Review'));
      await settled();
      expect(api.approvalState.invoke).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: 'Leave this page' }));
      await waitFor(() => expect(tab('Evaluate')).toHaveAccessibleDescription(OUT_OF_DATE));
      expect(api.approvalState.invoke).toHaveBeenCalledTimes(1);
    });

    it('does not read it when the person goes from one of the other pages to the other', async () => {
      await openFine(evaluation('ok'));
      await showPage('Improve');
      await showPage('Evaluate');
      await settled();
      expect(api.approvalState.invoke).not.toHaveBeenCalled();
    });

    it('does not read it when the review is loaded, nor when the tab of the page that is open is chosen', async () => {
      await openFine(evaluation('ok'));
      fireEvent.click(tab('Review'));
      await settled();
      expect(api.approvalState.invoke).not.toHaveBeenCalled();
    });

    it('does not read it for a review that replaced the one the person was on', async () => {
      await openFine(evaluation('ok'));
      await showPage('Improve');
      act(() => improvePage().applyReviewState(reviewJson(anotherReview())));
      await waitFor(() => expect(tab('Review')).toHaveAttribute('aria-selected', 'true'));
      await settled();
      expect(api.approvalState.invoke).not.toHaveBeenCalled();
    });

    it('does not read it by itself while nobody is signed in, but still reads it when a page asks', async () => {
      store.user = undefined;
      store.saved.results = [finding('i01', 'pass')];
      store.saved.evaluation = evaluation('ok');
      render(<App />);
      await resumeLastReview();
      await screen.findByRole('tablist', { name: 'Pages' });
      await showPage('Improve');
      fireEvent.click(tab('Review'));
      await settled();
      expect(api.approvalState.invoke).not.toHaveBeenCalled();
      await showPage('Evaluate');
      serverSays(evaluation('none'));
      ask(evaluatePage());
      await waitFor(() => expect(tab('Evaluate')).toHaveAccessibleDescription(NOT_RUN));
      expect(api.approvalState.invoke).toHaveBeenCalledTimes(1);
    });
  });
});

describe('the readiness on the Review page', () => {
  const CARD = /Ready to enable|Can be enabled, with caveats|Almost ready|Not ready yet|Finish the review/;
  const stepper = () => within(screen.getByRole('navigation', { name: 'Review progress' }));
  const approvalPanel = () => within(screen.getByRole('region', { name: 'Final approval – Copilot readiness' }));

  it('shows the readiness between the run bar and the next steps once the server reports one', async () => {
    store.saved.results = [finding('i01', 'pass')];
    store.saved.readiness = readiness({ verdict: 'ready', score: 91, band: 'high', caveats: [] });
    await openSavedReview();
    const card = screen.getByRole('region', { name: CARD });
    expect(within(card).getByRole('heading', { name: 'Ready to enable' })).toBeVisible();
    expect(within(card).getByText('Readiness score:').parentElement).toHaveTextContent('91 %');
    const next = screen.getByRole('region', { name: 'Improve the model, then test it with questions' });
    expect(card.compareDocumentPosition(next) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('shows nothing of it for a server that does not report it, and the review still works', async () => {
    store.saved.results = [finding('i01', 'pass')];
    await openSavedReview();
    expect(screen.queryByRole('region', { name: CARD })).toBeNull();
    expect(screen.getByRole('region', { name: 'Final approval – Copilot readiness' })).toBeVisible();
  });

  it('says in the rail that a showstopper has to be fixed, and that none stops the approval once none does', async () => {
    store.saved.results = [finding('i01', 'fail')];
    store.saved.readiness = readiness({ verdict: 'blocked', score: 79, band: 'medium', cap: { at: 79, reason: 'blocked' }, blocking: ['i01'], caveats: [], showstoppers: [{ itemId: 'i01', status: 'fail', state: 'failing', why: 'Because.', gain: 7.5 }] });
    await openSavedReview();
    expect(stepper().getByText('1 showstopper to fix')).toBeVisible();
    expect(approvalPanel().getByText(/Worth knowing before you approve \(none of this stops you/)).toBeVisible();
    expect(approvalPanel().queryByText('Final approval is not available yet:')).toBeNull();
    expect(approvalPanel().getByText(/1 showstopper still fails \(i01\)/)).toBeVisible();
    // What the server will say once the tick is saved.
    store.saved.readiness = readiness({ verdict: 'conditional', blocking: [], confirmed: ['i01'], showstoppers: [{ itemId: 'i01', status: 'fail', state: 'confirmed', why: 'Because.', gain: 3.8 }] });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Mark i01 done' }));
    await waitFor(() => expect(stepper().getByText('No showstopper stops you')).toBeVisible());
    expect(approvalPanel().getByText(/no showstopper fails/)).toBeVisible();
  });

  it('opens the finding of a showstopper from the card, with the reason it stops the approval', async () => {
    store.saved.sections = [{ ...sections[0], items: [{ id: 'i01', text: '⚠️Use a star schema', critical: true, tier: 'showstopper' }] }];
    store.saved.results = [finding('i01', 'fail')];
    store.saved.readiness = readiness({
      verdict: 'blocked', score: 79, band: 'medium', cap: { at: 79, reason: 'blocked' }, blocking: ['i01'], caveats: [],
      showstoppers: [{ itemId: 'i01', status: 'fail', state: 'failing', why: 'Copilot joins facts to dimensions through the relationships.', gain: 7.5 }],
    });
    api.itemDetails.invoke.mockResolvedValue('<p>The finding.</p>');
    await openSavedReview();
    fireEvent.click(within(screen.getByRole('region', { name: CARD })).getByRole('button', { name: 'Open the finding of i01' }));
    const drawer = await screen.findByRole('dialog', { name: 'Finding details' });
    expect(within(drawer).getByText('Showstopper')).toBeVisible();
    expect(within(drawer).getByText('Copilot joins facts to dimensions through the relationships.')).toBeVisible();
    expect(api.itemDetails.invoke).toHaveBeenCalledWith({ runId: run.id, itemId: 'i01' });
  });

  it('marks a showstopper and a nice-to-have check on their rows, and an important one with nothing', async () => {
    store.saved.sections = [{ ...sections[0], items: [
      { id: 'i01', text: '⚠️Use a star schema', critical: true, tier: 'showstopper' }, { id: 'i02', text: 'Fix data types', critical: false, tier: 'important' },
      { id: 'i03', text: 'Add synonyms', critical: false, tier: 'nice' },
    ] }];
    store.saved.results = [finding('i01', 'pass'), finding('i02', 'pass'), finding('i03', 'pass')];
    await openSavedReview();
    const row = (id: string) => screen.getByRole('checkbox', { name: `Select ${id}` }).closest('tr') as HTMLElement;
    expect(within(row('i01')).getByText('Showstopper')).toBeVisible();
    expect(within(row('i02')).queryByText(/Showstopper|Nice to have/)).toBeNull();
    expect(within(row('i03')).getByText('Nice to have')).toBeVisible();
    expect(within(row('i01')).queryByText('Critical')).toBeNull();
  });

  it('marks a strongly recommended check on its row and in its drawer, with the reason, and never as a showstopper', async () => {
    const why = 'A clear star schema gives the most reliable numbers. It never stops you.';
    store.saved.sections = [{ ...sections[0], items: [
      { id: 'i01', text: 'Use a star schema', critical: false, tier: 'important', recommended: why }, { id: 'i02', text: 'Fix data types', critical: false, tier: 'important' },
    ] }];
    store.saved.results = [finding('i01', 'fail'), finding('i02', 'pass')];
    api.itemDetails.invoke.mockResolvedValue('<p>The finding.</p>');
    await openSavedReview();
    const row = (id: string) => screen.getByRole('checkbox', { name: `Select ${id}` }).closest('tr') as HTMLElement;
    expect(within(row('i01')).getByText('Strongly recommended')).toBeVisible();
    expect(within(row('i01')).queryByText('Showstopper')).toBeNull();
    expect(within(row('i02')).queryByText(/Strongly recommended|Showstopper|Nice to have/)).toBeNull();
    fireEvent.click(within(row('i01')).getByRole('button', { name: /Use a star schema/ }));
    const drawer = await screen.findByRole('dialog', { name: 'Finding details' });
    expect(within(drawer).getByText('Strongly recommended')).toBeVisible();
    expect(within(drawer).getByText(why)).toBeVisible();
    expect(within(drawer).queryByText('Showstopper')).toBeNull();
  });

  it('lists a showstopper that was marked done by its title, without the warning sign of the checklist source', async () => {
    store.saved.sections = [{ ...sections[0], items: [{ id: 'i01', text: '⚠️Use a star schema', critical: true, tier: 'showstopper' }] }];
    store.saved.results = [finding('i01', 'fail')];
    store.saved.signoffs = { i01: { done: true, decision: 'done', updatedAt: '2026-11-18T12:00:00.000Z' } };
    store.saved.readiness = readiness({ verdict: 'conditional', confirmed: ['i01'], showstoppers: [{ itemId: 'i01', status: 'fail', state: 'confirmed', why: 'Because.', gain: 3.8 }] });
    await openSavedReview();
    expect(approvalPanel().getByText('These showstoppers still report a problem, and you marked them done or kept them as they are (this does not stop you):')).toBeVisible();
    expect(approvalPanel().getByText('i01: Use a star schema (fail, marked done, not re-verified)')).toBeVisible();
  });

  it('tells in the remediation summary that marking an item done or keeping it as it is counts as handled, and that none of it is needed', async () => {
    store.saved.results = [finding('i01', 'warn')];
    store.saved.readiness = readiness();
    await openSavedReview();
    const summary = within(screen.getByRole('region', { name: 'Remediation' }));
    expect(summary.getByText('Remediation: 0 of 1 actionable items marked done')).toBeVisible();
    expect(summary.getByText(/both count as handled in the score\. Both are optional, and none is needed for the final approval\./)).toBeVisible();
  });
});

describe('the next steps once every check has a result', () => {
  const NEXT = 'Improve the model, then test it with questions';

  it('is not offered before every check has a result, nor while one ended in an error', async () => {
    store.saved.sections = [{ ...sections[0], items: FIVE }];
    store.saved.results = [finding('i01'), finding('i02'), finding('i03'), finding('i04'), { ...finding('i05'), status: 'error' }];
    await openSavedReview();
    expect(screen.queryByRole('region', { name: NEXT })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Open Improve' })).toBeNull();
  });

  it('is offered for a saved review that is complete, with a button for each page', async () => {
    store.saved.results = [finding('i01')];
    await openSavedReview();
    const next = screen.getByRole('region', { name: NEXT });
    expect(within(next).getByText('Next steps')).toBeVisible();
    fireEvent.click(within(next).getByRole('button', { name: 'Open Improve' }));
    expect(await screen.findByRole('region', { name: 'Improve page' })).toBeVisible();
    expect(tab('Improve')).toHaveAttribute('aria-selected', 'true');
    expect(tab('Improve')).toHaveFocus();
    fireEvent.click(tab('Review'));
    fireEvent.click(within(screen.getByRole('region', { name: NEXT })).getByRole('button', { name: 'Open Evaluate' }));
    expect(await screen.findByRole('region', { name: 'Evaluate page' })).toBeVisible();
    expect(tab('Evaluate')).toHaveAttribute('aria-selected', 'true');
  });

  it('appears when a run of the checklist finishes', async () => {
    await openSavedReview();
    expect(screen.queryByRole('region', { name: NEXT })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Run full checklist' }));
    expect(await screen.findByRole('region', { name: NEXT })).toBeVisible();
  });
});

describe('routes on the findings', () => {
  it('shows who can make the change beside the verdict of every finding that asks for action', async () => {
    store.saved.sections = [{ ...sections[0], items: FIVE }];
    store.saved.results = ALL_ROUTES;
    await openSavedReview();
    const labels = { i01: 'App can fix', i02: 'You configure in Prep data for AI', i03: 'Data Agent setting', i04: 'Power BI service only', i05: 'Process' };
    const routes = { i01: 'agent-editable', i02: 'user-config', i03: 'data-agent', i04: 'service-only', i05: 'process' } as const;
    for (const [itemId, label] of Object.entries(labels) as [keyof typeof labels, string][]) {
      const badge = within(rowOf(itemId)).getByText(label);
      expect(badge).toBeVisible();
      expect(badge).toHaveAttribute('title', ROUTE_TONES[routes[itemId]].hint);
    }
  });

  it('shows no route for a finding that passes, or one the server gave no route', async () => {
    store.saved.sections = [{ ...sections[0], items: FIVE.slice(0, 2) }];
    store.saved.results = [{ ...routed('i01', 'agent-editable'), status: 'pass' }, finding('i02', 'fail')];
    await openSavedReview();
    for (const itemId of ['i01', 'i02']) expect(within(rowOf(itemId)).queryByText(/App can fix|Prep data for AI|Data Agent setting|Power BI service only|^Process$/)).toBeNull();
  });

  it('counts the findings that ask for action by who can make the change', async () => {
    store.saved.sections = [{ ...sections[0], items: [...FIVE, { id: 'i06', text: 'Check i06', critical: false }] }];
    store.saved.results = [...ALL_ROUTES, routed('i06', 'agent-editable', 'warn')];
    await openSavedReview();
    const summary = within(screen.getByRole('region', { name: 'Remediation' }));
    expect(summary.getByText('Who can make the change:')).toBeVisible();
    const entries = summary.getAllByRole('listitem').map((entry) => entry.textContent);
    expect(entries).toEqual(['App can fix: 2', 'You configure in Prep data for AI: 1', 'Data Agent setting: 1', 'Power BI service only: 1', 'Process: 1']);
    expect(summary.getByText('Remediation: 0 of 6 actionable items marked done')).toBeVisible();
  });

  it('does not count a finding that passes, and shows no counts when no finding has a route', async () => {
    store.saved.results = [{ ...routed('i01', 'agent-editable'), status: 'pass' }];
    await openSavedReview();
    expect(within(screen.getByRole('region', { name: 'Remediation' })).queryByRole('list')).toBeNull();
  });

  it('refuses a route it does not know rather than showing the checklist with a wrong one', async () => {
    store.saved.results = [{ ...finding('i01'), route: 'elsewhere' } as never];
    render(<App />);
    await resumeLastReview();
    expect(await screen.findByRole('alert')).toHaveTextContent('The server returned an invalid finding route.');
    expect(screen.queryByRole('tablist')).toBeNull();
  });

  it('shows the route in the finding details, with what it means in words', async () => {
    store.saved.results = [routed('i01', 'user-config', 'warn')];
    await openSavedReview();
    fireEvent.click(screen.getByRole('button', { name: /Use a star schema$/ }));
    const dialog = await screen.findByRole('dialog', { name: 'Finding details' });
    expect(within(dialog).getByText('You configure in Prep data for AI')).toBeVisible();
    expect(within(dialog).getByText(ROUTE_TONES['user-config'].hint)).toBeVisible();
  });

  it('shows no route in the details of a finding that has none', async () => {
    store.saved.results = [finding('i01', 'pass')];
    await openSavedReview();
    fireEvent.click(screen.getByRole('button', { name: /Use a star schema$/ }));
    const dialog = await screen.findByRole('dialog', { name: 'Finding details' });
    expect(within(dialog).queryByText(/App can fix|Prep data for AI|Process/)).toBeNull();
  });
});

describe('previews and drafts in the finding details', () => {
  const draft = {
    target: 'AI instructions', title: 'Time periods',
    text: 'The fiscal year starts in July.\nWhen no period is named, use the last 12 months.',
    steps: ['Open Prep data for AI.', 'Choose Add AI instructions.', 'Paste the text and select Apply.'], warnings: ['Check the dates against your calendar first.'],
  };
  const draftOutput = (overrides: Record<string, unknown> = {}) => ({ summary: draft.title, warnings: draft.warnings, noFix: '', html: '', patch: '', zip: '', draft, ...overrides });
  const openDetails = async () => {
    fireEvent.click(screen.getByRole('button', { name: /Use a star schema$/ }));
    return screen.findByRole('dialog', { name: 'Finding details' });
  };

  it('offers to preview a fix for a change the app can make', async () => {
    store.saved.results = [routed('i01', 'agent-editable', 'fail')];
    await openSavedReview();
    const dialog = await openDetails();
    expect(within(dialog).getByRole('button', { name: 'Preview fix' })).toBeEnabled();
    expect(within(dialog).queryByRole('button', { name: 'Draft it' })).toBeNull();
  });

  it('offers to draft a setting the person configures themselves', async () => {
    store.saved.results = [routed('i01', 'data-agent', 'warn')];
    await openSavedReview();
    const dialog = await openDetails();
    expect(within(dialog).getByRole('button', { name: 'Draft it' })).toBeEnabled();
    expect(within(dialog).queryByRole('button', { name: 'Preview fix' })).toBeNull();
  });

  it('offers neither for a finding the app cannot help with', async () => {
    store.saved.results = [routed('i01', 'process', 'fail')];
    await openSavedReview();
    const dialog = await openDetails();
    expect(within(dialog).queryByRole('button', { name: /Preview fix|Draft it/ })).toBeNull();
  });

  it('disables the button while the agents are not ready', async () => {
    api.foundryStatus.invoke.mockResolvedValue({ ...health, ready: false, missing: ['improve'], message: 'Missing Foundry agents: improve. Run the deployment script.' });
    store.saved.results = [routed('i01', 'user-config', 'warn')];
    render(<App />);
    await resumeLastReview();
    fireEvent.click(await screen.findByRole('button', { name: /Use a star schema$/ }));
    expect(within(await screen.findByRole('dialog', { name: 'Finding details' })).getByRole('button', { name: 'Draft it' })).toBeDisabled();
  });

  it('shows a draft as text to paste, with its steps and where to go, and no diff or download', async () => {
    let release!: () => void;
    api.previewReviewFix.invoke.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => { release = resolve; });
      return draftOutput();
    });
    store.saved.results = [routed('i01', 'user-config', 'warn')];
    await openSavedReview();
    const dialog = await openDetails();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Draft it' }));
    expect(await within(dialog).findByText('Foundry agent is drafting the text for you to paste. Nothing in the semantic model or its settings is changed...')).toBeVisible();
    expect(within(dialog).getByRole('button', { name: 'Draft it' })).toBeDisabled();
    expect(api.previewReviewFix.invoke).toHaveBeenCalledExactlyOnceWith({ runId: run.id, itemId: 'i01' }, { timeoutMs: 245_000 });
    await act(async () => { release(); });
    const card = await within(dialog).findByRole('region', { name: 'Time periods' });
    expect(within(card).getByRole('textbox', { name: 'Text to paste' })).toHaveValue(draft.text);
    expect(within(card).getByText('AI instructions')).toBeVisible();
    expect(within(card).getAllByRole('listitem').map((item) => item.textContent)).toEqual([...draft.steps, expect.stringMatching(/^Back in this app, choose Reload the model on the Improve page/), ...draft.warnings]);
    const link = within(card).getByRole('link', { name: 'Open Prep data for AI' });
    expect(link).toHaveAttribute('href', gate(store.saved).settingsUrl);
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    expect(within(dialog).queryByRole('region', { name: 'Proposed fix' })).toBeNull();
    expect(within(dialog).queryByRole('button', { name: /Download/ })).toBeNull();
    expect(within(dialog).queryByText(/Preview only/)).toBeNull();
    expect(within(dialog).queryByRole('button', { name: 'Apply or export in Improve' })).toBeNull();
    expect(within(dialog).getByRole('button', { name: 'Draft it' })).toBeEnabled();
  });

  it('sends the instructions of the Data Agent to the Data Agent', async () => {
    store.saved.run = { ...store.saved.run, dataAgentUrl: portal(guid(1), 'dataagents', guid(21)) };
    api.previewReviewFix.invoke.mockResolvedValueOnce(draftOutput({ draft: { ...draft, target: 'Data Agent instructions', title: 'Data sources' } }));
    store.saved.results = [routed('i01', 'data-agent', 'warn')];
    await openSavedReview();
    const dialog = await openDetails();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Draft it' }));
    const card = await within(dialog).findByRole('region', { name: 'Data sources' });
    expect(within(card).getByRole('link', { name: 'Open the Data Agent' })).toHaveAttribute('href', portal(guid(1), 'dataagents', guid(21)));
    expect(within(card).queryByRole('link', { name: 'Open Prep data for AI' })).toBeNull();
  });

  it('copies the draft, and says so', async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    try {
      api.previewReviewFix.invoke.mockResolvedValueOnce(draftOutput());
      store.saved.results = [routed('i01', 'user-config', 'warn')];
      await openSavedReview();
      const dialog = await openDetails();
      fireEvent.click(within(dialog).getByRole('button', { name: 'Draft it' }));
      const card = await within(dialog).findByRole('region', { name: 'Time periods' });
      await act(async () => { fireEvent.click(within(card).getByRole('button', { name: 'Copy' })); });
      expect(writeText).toHaveBeenCalledExactlyOnceWith(draft.text);
      expect(within(card).getByText('Copied')).toBeVisible();
    } finally {
      Reflect.deleteProperty(navigator, 'clipboard');
    }
  });

  it('says so when the draft cannot be copied here, and leaves the text selected', async () => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: vi.fn(async () => { throw new DOMException('Blocked.', 'NotAllowedError'); }) }, configurable: true });
    try {
      api.previewReviewFix.invoke.mockResolvedValueOnce(draftOutput());
      store.saved.results = [routed('i01', 'user-config', 'warn')];
      await openSavedReview();
      const dialog = await openDetails();
      fireEvent.click(within(dialog).getByRole('button', { name: 'Draft it' }));
      const card = await within(dialog).findByRole('region', { name: 'Time periods' });
      await act(async () => { fireEvent.click(within(card).getByRole('button', { name: 'Copy' })); });
      expect(within(card).getByText(/Copying is not allowed here/)).toBeVisible();
      expect(within(card).queryByText('Copied')).toBeNull();
      expect(within(card).getByRole('textbox', { name: 'Text to paste' })).toHaveFocus();
    } finally {
      Reflect.deleteProperty(navigator, 'clipboard');
    }
  });

  it('shows why a draft could not be prepared, inside the details', async () => {
    api.previewReviewFix.invoke.mockRejectedValueOnce(new Error('Draft timed out'));
    store.saved.results = [routed('i01', 'user-config', 'warn')];
    await openSavedReview();
    const dialog = await openDetails();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Draft it' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Draft timed out');
    expect(within(dialog).queryByRole('region', { name: /Time periods/ })).toBeNull();
    expect(within(dialog).getByRole('button', { name: 'Draft it' })).toBeEnabled();
  });

  it('refuses a draft that cannot be read', async () => {
    api.previewReviewFix.invoke.mockResolvedValueOnce(draftOutput({ draft: { ...draft, text: '' } }));
    store.saved.results = [routed('i01', 'user-config', 'warn')];
    await openSavedReview();
    const dialog = await openDetails();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Draft it' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('The server returned an empty draft.');
  });

  it('starts again when another preview is asked for: the draft of the last one goes away while the new one is made', async () => {
    api.previewReviewFix.invoke.mockResolvedValueOnce(draftOutput()).mockImplementationOnce(() => new Promise(() => undefined));
    store.saved.results = [routed('i01', 'user-config', 'warn')];
    await openSavedReview();
    const dialog = await openDetails();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Draft it' }));
    await within(dialog).findByRole('region', { name: 'Time periods' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Draft it' }));
    await waitFor(() => expect(within(dialog).queryByRole('region', { name: 'Time periods' })).toBeNull());
  });

  it('shows a fix preview read-only, with its diff and its risk, nothing to download, and the way to apply or export it in Improve', async () => {
    api.previewReviewFix.invoke.mockResolvedValueOnce({
      summary: 'Proposed edit', warnings: [], noFix: '', html: '<p>Diff</p>', patch: 'patch', zip: 'UEs=', proposalId: 'p-i01', reused: false, risk: 'review',
    });
    store.saved.results = [routed('i01', 'agent-editable', 'fail')];
    await openSavedReview();
    const dialog = await openDetails();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Preview fix' }));
    const fix = await within(dialog).findByRole('region', { name: 'Proposed fix' });
    expect(within(fix).getByText('Diff')).toBeVisible();
    expect(within(fix).getByText('Needs review')).toBeVisible();
    expect(within(fix).getByText(/Preview only: the change is made on a copy, and nothing is written to your model\./)).toBeVisible();
    expect(within(dialog).queryByRole('button', { name: /Download/ })).toBeNull();
    expect(within(fix).getByText(/Changes are applied, or exported for your pipeline, on the Improve page/)).toBeVisible();
    expect(within(fix).getByRole('button', { name: 'Apply or export in Improve' })).toBeEnabled();
    expect(within(dialog).queryByRole('region', { name: 'Time periods' })).toBeNull();
    expect(within(dialog).queryByRole('region', { name: 'How this answers the check' })).toBeNull();
  });

  it('takes the person to the Improve page on the same proposal, once: opening Improve again later does not jump to it', async () => {
    api.previewReviewFix.invoke.mockResolvedValueOnce({ summary: 'Proposed edit', warnings: [], noFix: '', html: '<p>Diff</p>', proposalId: 'p-i01', reused: true, risk: 'safe' });
    store.saved.results = [routed('i01', 'agent-editable', 'fail')];
    await openSavedReview();
    const dialog = await openDetails();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Preview fix' }));
    const fix = await within(dialog).findByRole('region', { name: 'Proposed fix' });
    expect(within(fix).getByText(/This is the proposal already saved for this finding\./)).toBeVisible();
    fireEvent.click(within(fix).getByRole('button', { name: 'Apply or export in Improve' }));
    expect(screen.queryByRole('dialog', { name: 'Finding details' })).toBeNull();
    expect(await screen.findByRole('region', { name: 'Improve page' })).toBeVisible();
    expect(tab('Improve')).toHaveAttribute('aria-selected', 'true');
    expect((improvePage() as ImprovePageProps).focusProposal).toBe('p-i01');
    fireEvent.click(screen.getByRole('button', { name: 'Improve: back to Review' }));
    await showPage('Improve');
    expect((improvePage() as ImprovePageProps).focusProposal).toBeUndefined();
  });

  it('offers nothing to apply for a change the app never makes, and says to make it yourself', async () => {
    api.previewReviewFix.invoke.mockResolvedValueOnce({ summary: 'Points a table at another source', warnings: [], noFix: '', html: '<p>Diff</p>', proposalId: 'p-i01', reused: false, risk: 'blocked' });
    store.saved.results = [routed('i01', 'agent-editable', 'fail')];
    await openSavedReview();
    const dialog = await openDetails();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Preview fix' }));
    const fix = await within(dialog).findByRole('region', { name: 'Proposed fix' });
    expect(within(fix).getByText('Blocked')).toBeVisible();
    expect(within(fix).getByText(/Never applied\. It is shown so you can see what the agent wanted: make this change yourself/)).toBeVisible();
    expect(within(fix).queryByRole('button', { name: 'Apply or export in Improve' })).toBeNull();
  });

  it('says under the heading of a fix preview how it answers the check and what it does not do, when the server says it', async () => {
    api.previewReviewFix.invoke.mockResolvedValueOnce({
      summary: 'Proposed edit', warnings: [], noFix: '', html: '<p>Diff</p>', patch: 'patch', zip: 'UEs=',
      grounding: { fixes: 'This check asks for descriptions. The proposal adds or changes 4 of them.', limit: 'Hiding a column does not remove it.' },
    });
    store.saved.results = [routed('i01', 'agent-editable', 'fail')];
    await openSavedReview();
    const dialog = await openDetails();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Preview fix' }));
    const fix = await within(dialog).findByRole('region', { name: 'Proposed fix' });
    const block = within(fix).getByRole('region', { name: 'How this answers the check' });
    expect(within(block).getByText('This check asks for descriptions. The proposal adds or changes 4 of them.')).toBeVisible();
    expect(within(block).getByText('Hiding a column does not remove it.')).toBeVisible();
    expect(within(fix).getByRole('heading', { name: 'Proposed edit' }).compareDocumentPosition(block) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(block.compareDocumentPosition(within(fix).getByText(/Preview only/)) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('leaves out the limit of a fix preview when it is empty, and shows the preview when the grounding cannot be read', async () => {
    api.previewReviewFix.invoke
      .mockResolvedValueOnce({ summary: 'Proposed edit', warnings: [], noFix: '', html: '<p>Diff</p>', patch: 'patch', zip: 'UEs=', grounding: { fixes: 'This check asks for descriptions.', limit: '' } })
      .mockResolvedValueOnce({ summary: 'Proposed edit', warnings: [], noFix: '', html: '<p>Diff</p>', patch: 'patch', zip: 'UEs=', grounding: 'not an object' });
    store.saved.results = [routed('i01', 'agent-editable', 'fail')];
    await openSavedReview();
    const dialog = await openDetails();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Preview fix' }));
    const block = await within(dialog).findByRole('region', { name: 'How this answers the check' });
    expect(within(block).getAllByText(/\S/).map((entry) => entry.textContent)).toEqual(['How this answers the check', 'This check asks for descriptions.']);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Preview fix' }));
    await waitFor(() => expect(within(dialog).queryByRole('region', { name: 'How this answers the check' })).toBeNull());
    expect(await within(dialog).findByRole('heading', { name: 'Proposed edit' })).toBeVisible();
    expect(within(dialog).queryByRole('alert')).toBeNull();
  });

  it('says "No automatic fix for this check" for a preview with no proposal, and gives the reason in a paragraph under it', async () => {
    const reason = 'No change to the model definition resolves this check: it is about how the reports are used, not about the model.';
    api.previewReviewFix.invoke.mockResolvedValueOnce({ summary: '', warnings: [], noFix: reason, html: '', patch: '', zip: '' });
    store.saved.results = [routed('i01', 'agent-editable', 'fail')];
    await openSavedReview();
    const dialog = await openDetails();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Preview fix' }));
    const fix = await within(dialog).findByRole('region', { name: 'Proposed fix' });
    const heading = within(fix).getByRole('heading', { name: 'No automatic fix for this check' });
    expect(within(fix).queryByRole('heading', { name: reason })).toBeNull();
    const paragraph = within(fix).getByText(reason);
    expect(paragraph.tagName).toBe('P');
    expect(heading.compareDocumentPosition(paragraph) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(fix).queryByRole('region', { name: 'How this answers the check' })).toBeNull();
    expect(within(fix).queryByRole('button', { name: /Download/ })).toBeNull();
    expect(within(fix).queryByText(/Preview only/)).toBeNull();
    expect(within(fix).queryByRole('button', { name: 'Apply or export in Improve' })).toBeNull();
  });
});

describe('a model that holds no data', () => {
  it('says so under the model, with the table that Power BI named, what still runs, what to do and a link to the model in Fabric', async () => {
    seed({ dataState: { state: 'unprocessed', table: 'Sales', checkedAt: '2026-12-04T18:00:00.000Z' } });
    await openSavedReview();
    const notice = screen.getByRole('status', { name: 'The model holds no data' });
    expect(within(notice).getByText('Sample model holds no data yet')).toBeVisible();
    expect(notice).toHaveTextContent("Power BI says that its table 'Sales' needs to be recalculated or refreshed: the model has not been refreshed since it was published or changed.");
    expect(notice).toHaveTextContent('The checks that read the definition (names, descriptions, relationships, DAX patterns, Prep for AI) run as usual.');
    expect(notice).toHaveTextContent('What to do: Refresh the model in Fabric, then select Retry failed checks.');
    expect(within(notice).getByRole('link', { name: 'Open the model in Fabric' })).toHaveAttribute('href', `https://app.fabric.microsoft.com/groups/${guid(1)}/datasets/${guid(2)}/details?experience=power-bi`);
  });

  it('says that Power BI counted no rows, and the likely cause, when every table is empty', async () => {
    seed({ dataState: { state: 'empty', checkedAt: '2026-12-04T18:00:00.000Z' } });
    await openSavedReview();
    expect(screen.getByRole('status', { name: 'The model holds no data' })).toHaveTextContent('Power BI counted no rows in any of its tables: the model was probably never refreshed after it was published, or its sources hold no data.');
  });

  it('says nothing for a model that holds data, for an open question, and for a review loaded before the app asked', async () => {
    for (const dataState of [{ state: 'ok' as const, checkedAt: '' }, { state: 'unknown' as const, checkedAt: '' }, undefined]) {
      seed(dataState ? { dataState } : {});
      const view = render(<App />);
      await resumeLastReview();
      await waitFor(() => expect(screen.getByRole('button', { name: 'Run full checklist' })).toBeEnabled());
      expect(screen.queryByRole('status', { name: 'The model holds no data' })).toBeNull();
      view.unmount();
    }
  });

  it('hands the data state to the other pages, so that Evaluate can say it too', async () => {
    seed({ dataState: { state: 'unprocessed', table: 'Sales', checkedAt: '2026-12-04T18:00:00.000Z' } });
    await openSavedReview();
    await showPage('Evaluate');
    expect(evaluatePage().dataState).toEqual({ state: 'unprocessed', table: 'Sales', checkedAt: '2026-12-04T18:00:00.000Z' });
  });
});

describe('the finding details as a dialog', () => {
  async function openDetailsFrom(opener: HTMLElement) {
    opener.focus();
    fireEvent.click(opener);
    return screen.findByRole('dialog', { name: 'Finding details' });
  }
  const titleButton = () => screen.getByRole('button', { name: /Use a star schema$/ });

  it('takes the keyboard focus when it opens, and gives it back to what opened it when it closes', async () => {
    store.saved.results = [finding('i01')];
    await openSavedReview();
    const opener = titleButton();
    const dialog = await openDetailsFrom(opener);
    await waitFor(() => expect(dialog).toHaveFocus());
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close details' }));
    expect(screen.queryByRole('dialog', { name: 'Finding details' })).toBeNull();
    await waitFor(() => expect(opener).toHaveFocus());
  });

  it('closes with Escape, and gives the focus back', async () => {
    store.saved.results = [finding('i01')];
    await openSavedReview();
    const opener = titleButton();
    const dialog = await openDetailsFrom(opener);
    await waitFor(() => expect(dialog).toHaveFocus());
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'Finding details' })).toBeNull();
    await waitFor(() => expect(opener).toHaveFocus());
  });

  it('closes when the person clicks outside it, as before', async () => {
    store.saved.results = [finding('i01')];
    await openSavedReview();
    const dialog = await openDetailsFrom(titleButton());
    fireEvent.click(dialog.previousElementSibling as HTMLElement);
    expect(screen.queryByRole('dialog', { name: 'Finding details' })).toBeNull();
  });

  it('gives the focus to the Review tab when what opened it is gone, as when another page asked for the details', async () => {
    store.saved.results = [finding('i01')];
    await openSavedReview();
    await showPage('Improve');
    screen.getByRole('button', { name: 'Improve: back to Review' }).focus();
    act(() => improvePage().openFinding('i01'));
    const dialog = await screen.findByRole('dialog', { name: 'Finding details' });
    await waitFor(() => expect(dialog).toHaveFocus());
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(tab('Review')).toHaveFocus());
  });

  it('does not close with Escape while a preview is being made, because closing is not possible then either', async () => {
    api.previewReviewFix.invoke.mockImplementationOnce(() => new Promise(() => undefined));
    store.saved.results = [routed('i01', 'user-config', 'warn')];
    await openSavedReview();
    const dialog = await openDetailsFrom(titleButton());
    fireEvent.click(within(dialog).getByRole('button', { name: 'Draft it' }));
    await within(dialog).findByText(/Foundry agent is drafting the text/);
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(screen.getByRole('dialog', { name: 'Finding details' })).toBeVisible();
    expect(within(dialog).getByRole('button', { name: 'Close details' })).toBeDisabled();
  });

  it('ignores the other keys', async () => {
    store.saved.results = [finding('i01')];
    await openSavedReview();
    const dialog = await openDetailsFrom(titleButton());
    fireEvent.keyDown(dialog, { key: 'Enter' });
    fireEvent.keyDown(dialog, { key: 'a' });
    expect(screen.getByRole('dialog', { name: 'Finding details' })).toBeVisible();
  });

  it('keeps the page behind it out of reach while it is open, and in reach again after', async () => {
    store.saved.results = [finding('i01')];
    await openSavedReview();
    expect(document.querySelector('[inert]')).toBeNull();
    const dialog = await openDetailsFrom(titleButton());
    const behind = document.querySelector('[inert]');
    expect(behind).not.toBeNull();
    expect(behind?.contains(dialog)).toBe(false);
    expect(behind?.querySelector('[role="tablist"]')).not.toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close details' }));
    expect(document.querySelector('[inert]')).toBeNull();
  });
});

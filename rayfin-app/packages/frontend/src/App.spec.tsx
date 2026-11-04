import { StrictMode } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import App from '@/App';
import {
  api, authSettings, chooseModel, finding, getClient, guid, health, listDisabled, loadChosenModel, pick, portal, resetHarness, resumeLastReview, reviewJson, run, sections, store, userAuth,
} from '@/test/harness';

vi.mock('@/lib/rayfin-client', async () => ({ getRayfinClient: (await import('@/test/harness')).getClient }));
vi.mock('@/auth', async () => ({ createUserAuth: (await import('@/test/harness')).createUserAuth }));

const tokenPattern = expect.stringMatching(/^test-token-\d+$/);

beforeEach(resetHarness);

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
    expect(api.runReviewItems.invoke).toHaveBeenCalledWith({ runId: run.id, itemIds: ['i02'], userToken: tokenPattern }, { timeoutMs: 245_000 });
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
    expect(api.reviewState.invoke).toHaveBeenCalledWith({ runId: run.id }, { timeoutMs: 60_000 });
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

  it('opens sandboxed reports and copy-only fix previews and surfaces preview errors inside the dialog', async () => {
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
    expect(screen.getByRole('button', { name: 'Download .patch' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Preview fix' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Fix timed out');
    expect(screen.queryByRole('button', { name: 'Download .patch' })).toBeNull();
  });
});

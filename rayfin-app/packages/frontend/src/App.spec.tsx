import { StrictMode } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import App from '@/App';

const api = vi.hoisted(() => ({
  getHostedState: { invoke: vi.fn() },
  foundryStatus: { invoke: vi.fn() },
  prepareReview: { invoke: vi.fn() },
  reviewState: { invoke: vi.fn() },
  runReviewItems: { invoke: vi.fn() },
  summarizeReview: { invoke: vi.fn() },
  itemDetails: { invoke: vi.fn() },
  reviewReport: { invoke: vi.fn() },
  previewReviewFix: { invoke: vi.fn() },
}));
const getClient = vi.hoisted(() => vi.fn());
vi.mock('@/lib/rayfin-client', () => ({ getRayfinClient: getClient }));

const modelUrl = 'https://app.powerbi.com/groups/00000000-0000-0000-0000-000000000001/modeling/00000000-0000-0000-0000-000000000002';
const sections = [{
  id: 's1', title: 'Semantic Model Optimization', scope: 'model',
  items: [{ id: 'i01', text: 'Use a star schema', critical: true }],
}];
const run = { id: 'run-id', displayName: 'Sample model', modelUrl, dataAgentUrl: '', agentModel: 'test-deployment', status: 'ready' };
const health = { ready: true, model: 'test-deployment', agents: ['model', 'dax', 'prepai', 'summary', 'fix'], missing: [], message: '' };
const finding = (itemId: string) => ({
  itemId, status: 'warn', headline: `Finding for ${itemId}`, evidence: '- Evidence',
  recommendation: '- Review this object.', fixable: true,
});
let saved: { sections: typeof sections; run: typeof run; results: ReturnType<typeof finding>[]; questionsReady: boolean };

beforeEach(() => {
  vi.resetAllMocks();
  getClient.mockResolvedValue({ functions: api });
  saved = { sections, run: { ...run }, results: [], questionsReady: false };
  api.getHostedState.invoke.mockImplementation(async () => ({ sections: saved.sections, run: saved.run }));
  api.foundryStatus.invoke.mockResolvedValue(health);
  api.prepareReview.invoke.mockImplementation(async () => saved);
  api.reviewState.invoke.mockImplementation(async () => saved);
  api.runReviewItems.invoke.mockImplementation(async ({ itemIds }: { itemIds: string[] }) => {
    const updated = new Map(saved.results.map((result) => [result.itemId, result]));
    for (const id of itemIds) updated.set(id, finding(id));
    saved = { ...saved, run: { ...saved.run, status: 'partial' }, results: [...updated.values()], questionsReady: saved.questionsReady || itemIds.includes('i70') };
    return saved;
  });
  api.summarizeReview.invoke.mockImplementation(async () => {
    saved = { ...saved, run: { ...saved.run, status: 'complete' } };
    return '### Verdict\nOne improvement needed.';
  });
  api.itemDetails.invoke.mockResolvedValue('<p>Finding evidence</p>');
  api.reviewReport.invoke.mockResolvedValue({ html: '<h1>Report</h1>', markdown: '# Report\nEvidence' });
});

async function openSavedReview() {
  render(<App />);
  await waitFor(() => expect(screen.getByRole('button', { name: 'Run full checklist' })).toBeEnabled());
}

describe('Foundry-backed Fabric checklist', () => {
  it('uses the Foundry edition without GitHub sign-in or a localhost iframe', async () => {
    api.getHostedState.invoke.mockResolvedValue({ sections, run: null });
    const { container } = render(<App />);
    expect(await screen.findByText(/Microsoft Foundry agents ready/)).toBeVisible();
    expect(screen.getByText(/No GitHub account or Copilot subscription/)).toBeVisible();
    expect(screen.queryByRole('button', { name: /Sign in with GitHub/ })).toBeNull();
    expect(container.querySelector('iframe')).toBeNull();
    expect(screen.getByRole('button', { name: 'Run full checklist' })).toBeDisabled();
  });

  it('surfaces initialization failures and recovers using Reload app', async () => {
    api.getHostedState.invoke.mockRejectedValueOnce(new Error('Data service unavailable'));
    render(<App />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Data service unavailable');
    fireEvent.click(screen.getByRole('button', { name: 'Reload app' }));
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
    saved.results = [finding('i01')];
    api.foundryStatus.invoke.mockRejectedValue(new Error('Foundry permission denied'));
    render(<App />);
    expect(await screen.findByText('Finding for i01')).toBeVisible();
    expect(screen.getByRole('alert')).toHaveTextContent('Foundry permission denied');
    expect(screen.getByRole('button', { name: 'Run full checklist' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Open full report' })).toBeEnabled();
    expect(screen.queryByText('Loading app...')).toBeNull();
  });

  it('loads the supplied URL through the current typed function contract', async () => {
    api.getHostedState.invoke.mockResolvedValue({ sections, run: null });
    render(<App />);
    await screen.findByText(/Microsoft Foundry agents ready/);
    fireEvent.change(screen.getByRole('textbox', { name: 'Semantic model URL' }), { target: { value: ` ${modelUrl} ` } });
    fireEvent.click(screen.getByRole('button', { name: 'Load model' }));
    await waitFor(() => expect(api.prepareReview.invoke).toHaveBeenCalledWith(
      { modelUrl, dataAgentUrl: '' }, { timeoutMs: 240_000 },
    ));
    expect(await screen.findByText('Sample model')).toBeVisible();
  });

  it('records a single check on its exact row and makes counters equal the displayed findings', async () => {
    await openSavedReview();
    fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    expect(await screen.findByText('Finding for i01')).toBeVisible();
    expect(screen.getByText('1 / 1 checks assessed')).toBeVisible();
    expect(screen.getByText('warn: 1')).toBeVisible();
    expect(screen.getByText('manual: 0')).toBeVisible();
    expect(screen.getByRole('progressbar')).toHaveAttribute('value', '1');
    await screen.findByText('Done. Open a finding or the full report.');
  });

  it('runs batches of at most three in order, and summarizes only after every check is assessed', async () => {
    saved.sections = [{ ...sections[0], items: Array.from({ length: 7 }, (_, index) => ({ id: `i0${index + 1}`, text: `Check ${index + 1}`, critical: false })) }];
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
    saved.sections = [{ ...sections[0], id: 's8', items: ['i70', 'i71', 'i72'].map((id) => ({ id, text: `Check ${id}`, critical: false })) }];
    await openSavedReview();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select i71' }));
    fireEvent.click(screen.getByRole('button', { name: 'Run selected' }));
    await waitFor(() => expect(api.runReviewItems.invoke).toHaveBeenCalledTimes(2));
    expect(api.runReviewItems.invoke.mock.calls.map(([args]) => args.itemIds)).toEqual([['i70'], ['i71']]);
    await waitFor(() => expect(screen.getByText('2 / 3 checks assessed')).toBeVisible());
    expect(api.summarizeReview.invoke).not.toHaveBeenCalled();
  });

  it('does not count execution errors as manual or completed, and can retry just those checks', async () => {
    api.runReviewItems.invoke.mockImplementationOnce(async () => {
      saved = { ...saved, results: [{ ...finding('i01'), status: 'error', fixable: false }], run: { ...run, status: 'partial' } };
      return saved;
    });
    await openSavedReview();
    fireEvent.click(screen.getByRole('button', { name: 'Run full checklist' }));
    const retry = await screen.findByRole('button', { name: 'Retry failed checks' });
    await waitFor(() => expect(retry).toBeEnabled());
    expect(screen.getByText('0 / 1 checks assessed')).toBeVisible();
    expect(screen.getByText('error: 1')).toBeVisible();
    expect(screen.getByText('manual: 0')).toBeVisible();
    expect(api.summarizeReview.invoke).not.toHaveBeenCalled();
    fireEvent.click(retry);
    await screen.findByText('Done. Open a finding or the full report.');
    expect(api.runReviewItems.invoke).toHaveBeenCalledTimes(2);
    expect(screen.getByText('error: 0')).toBeVisible();
  });

  it('resumes only missing checks instead of re-running persisted results', async () => {
    saved.sections = [{ ...sections[0], items: [...sections[0].items, { id: 'i02', text: 'Check types', critical: false }] }];
    saved.results = [finding('i01')];
    await openSavedReview();
    fireEvent.click(screen.getByRole('button', { name: 'Resume remaining checks' }));
    await screen.findByText('Done. Open a finding or the full report.');
    expect(api.runReviewItems.invoke).toHaveBeenCalledWith({ runId: run.id, itemIds: ['i02'] }, { timeoutMs: 245_000 });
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
      saved = { ...saved, run: { ...run, status: 'partial' }, results: [finding('i01')] };
      return saved;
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

  it('blocks stale inputs and disables editing inputs while an invocation is in flight', async () => {
    let finish!: (value: typeof saved) => void;
    api.runReviewItems.invoke.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    await openSavedReview();
    fireEvent.change(screen.getByRole('textbox', { name: 'Semantic model URL' }), { target: { value: `${modelUrl}?changed=1` } });
    expect(screen.getByRole('button', { name: 'Run full checklist' })).toBeDisabled();
    fireEvent.change(screen.getByRole('textbox', { name: 'Semantic model URL' }), { target: { value: modelUrl } });
    fireEvent.click(screen.getByRole('button', { name: 'Run full checklist' }));
    expect(screen.getByRole('textbox', { name: 'Semantic model URL' })).toBeDisabled();
    await act(async () => { finish(saved); });
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Semantic model URL' })).toBeEnabled());
  });

  it('rejects duplicate or out-of-scope findings rather than displaying misleading counters', async () => {
    saved.results = [finding('unknown')];
    render(<App />);
    expect(await screen.findByRole('alert')).toHaveTextContent('saved findings do not match');
    expect(screen.getByText('0 / 1 checks assessed')).toBeVisible();
  });

  it('accepts JSON-encoded outputs as well as decoded outputs and survives Strict Mode initialization', async () => {
    api.getHostedState.invoke.mockResolvedValue(JSON.stringify({ sections, run: null }));
    api.foundryStatus.invoke.mockResolvedValue(JSON.stringify(health));
    render(<StrictMode><App /></StrictMode>);
    expect(await screen.findByText(/Microsoft Foundry agents ready/)).toBeVisible();
    expect(screen.getByRole('heading', { name: sections[0].title })).toBeVisible();
  });

  it('opens sandboxed reports and copy-only fix previews and surfaces preview errors inside the dialog', async () => {
    saved.results = [finding('i01')];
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

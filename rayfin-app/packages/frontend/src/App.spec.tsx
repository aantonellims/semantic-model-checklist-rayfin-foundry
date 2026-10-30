import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import App from '@/App';

const api = vi.hoisted(() => ({
  getHostedState: { invoke: vi.fn() },
  prepareReview: { invoke: vi.fn() },
  reviewState: { invoke: vi.fn() },
  copilotModels: { invoke: vi.fn() },
  runReviewItems: { invoke: vi.fn() },
  summarizeReview: { invoke: vi.fn() },
  itemDetails: { invoke: vi.fn() },
  reviewReport: { invoke: vi.fn() },
  signOutGithub: { invoke: vi.fn() },
  previewReviewFix: { invoke: vi.fn() },
  beginGithubSignIn: { invoke: vi.fn() },
  completeGithubSignIn: { invoke: vi.fn() },
  githubSignInStatus: { invoke: vi.fn() },
}));
const statusQuery = vi.hoisted(() => ({
  select: vi.fn(), where: vi.fn(), first: vi.fn(), execute: vi.fn(),
}));
vi.mock('@/lib/rayfin-client', () => ({
  getRayfinClient: async () => ({ functions: api, data: { AgentSession: statusQuery } }),
}));

const modelUrl = 'https://app.powerbi.com/groups/00000000-0000-0000-0000-000000000001/modeling/00000000-0000-0000-0000-000000000002';
const sections = [{
  id: 's1', title: 'Semantic Model Optimization', scope: 'model',
  items: [{ id: 'i01', text: 'Use a star schema', critical: true }],
}];
const run = { id: 'run-id', displayName: 'Sample model', modelUrl, dataAgentUrl: '', copilotModel: '', status: 'ready' };
const session = { id: 'session-id', status: 'authenticated', login: 'sample-user' };
const finding = { itemId: 'i01', status: 'warn', headline: 'Review one relationship', evidence: '- Evidence', recommendation: '- Fix relationship', fixable: true };

beforeEach(() => {
  vi.clearAllMocks();
  api.getHostedState.invoke.mockResolvedValue({ sections, run: null, session: null });
  api.prepareReview.invoke.mockResolvedValue({ sections, run, results: [] });
  api.reviewState.invoke.mockResolvedValue({ sections, run, results: [] });
  api.copilotModels.invoke.mockResolvedValue([{ id: 'example-model', name: 'Example model' }]);
  api.runReviewItems.invoke.mockResolvedValue({ results: [finding], tools: [] });
  api.summarizeReview.invoke.mockResolvedValue('### Verdict\nOne improvement needed.');
  api.signOutGithub.invoke.mockResolvedValue(undefined);
  api.beginGithubSignIn.invoke.mockResolvedValue('session-id');
  api.completeGithubSignIn.invoke.mockResolvedValue(session);
  api.githubSignInStatus.invoke.mockResolvedValue(session);
  statusQuery.select.mockReturnValue(statusQuery);
  statusQuery.where.mockReturnValue(statusQuery);
  statusQuery.first.mockReturnValue(statusQuery);
  statusQuery.execute.mockResolvedValue([session]);
});

describe('hosted checklist app', () => {
  it('uses the native Fabric functions UI instead of a localhost iframe', async () => {
    const { container } = render(<App />);
    expect(await screen.findByRole('heading', { name: 'Semantic Model Checklist Agent' })).toBeVisible();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Sign in with GitHub' })).toBeEnabled());
    expect(container.querySelector('iframe')).toBeNull();
    expect(screen.getByText(/Hosted entirely in Fabric/)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Run full checklist' })).toBeDisabled();
  });

  it('surfaces initialization failures rather than rendering a blank page', async () => {
    api.getHostedState.invoke.mockRejectedValue(new Error('Data service unavailable'));
    render(<App />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Data service unavailable');
  });

  it('loads the exact supplied model using the typed function contract', async () => {
    render(<App />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Sign in with GitHub' })).toBeEnabled());
    fireEvent.change(screen.getByRole('textbox', { name: 'Semantic model URL' }), { target: { value: modelUrl } });
    fireEvent.click(screen.getByRole('button', { name: 'Load model' }));
    await waitFor(() => expect(api.prepareReview.invoke).toHaveBeenCalledWith(
      { modelUrl, dataAgentUrl: '', copilotModel: '' }, { timeoutMs: 240_000 },
    ));
    expect(await screen.findByText('Sample model')).toBeVisible();
  });

  it('resumes saved results and populates the Copilot model picker', async () => {
    api.getHostedState.invoke.mockResolvedValue({ sections, run, session });
    api.reviewState.invoke.mockResolvedValue({ sections, run, results: [finding] });
    render(<App />);
    expect(await screen.findByText('Review one relationship')).toBeVisible();
    expect(await screen.findByRole('option', { name: 'Example model' })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run full checklist' })).toBeEnabled());
  });

  it('executes bounded function calls and requests a summary after all checks have results', async () => {
    api.getHostedState.invoke.mockResolvedValue({ sections, run, session });
    api.reviewState.invoke
      .mockResolvedValueOnce({ sections, run, results: [] })
      .mockResolvedValueOnce({ sections, run: { ...run, status: 'complete' }, results: [finding] });
    render(<App />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run full checklist' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Run full checklist' }));
    await waitFor(() => expect(api.runReviewItems.invoke).toHaveBeenCalledWith(
      { runId: 'run-id', sessionId: 'session-id', itemIds: ['i01'] }, { timeoutMs: 240_000 },
    ));
    await waitFor(() => expect(api.summarizeReview.invoke).toHaveBeenCalledTimes(1));
    expect(await screen.findByText('Done. Open a finding or the full report.')).toBeVisible();
  });

  it('does not execute an old review after its model URL or LLM selection changes', async () => {
    api.getHostedState.invoke.mockResolvedValue({ sections, run, session });
    render(<App />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run full checklist' })).toBeEnabled());
    fireEvent.change(screen.getByRole('textbox', { name: 'Semantic model URL' }), { target: { value: `${modelUrl}?changed=1` } });
    expect(screen.getByRole('button', { name: 'Run full checklist' })).toBeDisabled();
    expect(screen.getByText(/Inputs changed/)).toBeVisible();
  });

  it('removes the stored GitHub session and disables execution on sign-out', async () => {
    api.getHostedState.invoke.mockResolvedValue({ sections, run, session });
    render(<App />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Sign out of GitHub' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Sign out of GitHub' }));
    await waitFor(() => expect(api.signOutGithub.invoke).toHaveBeenCalledWith({ sessionId: 'session-id' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Sign in with GitHub' })).toBeEnabled());
    expect(screen.getByRole('button', { name: 'Run full checklist' })).toBeDisabled();
    expect(screen.queryByRole('option', { name: 'Example model' })).not.toBeInTheDocument();
  });

  it('also accepts JSON text from a transport that has not decoded the output', async () => {
    api.getHostedState.invoke.mockResolvedValue(JSON.stringify({ sections, run: null, session: null }));
    render(<App />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Sign in with GitHub' })).toBeEnabled());
    expect(screen.getByRole('heading', { name: 'Semantic Model Optimization' })).toBeVisible();
  });

  it('opens reports and fix previews from already-decoded function outputs', async () => {
    api.getHostedState.invoke.mockResolvedValue({ sections, run, session });
    api.reviewState.invoke.mockResolvedValue({ sections, run, results: [finding] });
    api.itemDetails.invoke.mockResolvedValue('<p>Finding evidence</p>');
    api.reviewReport.invoke.mockResolvedValue({ html: '<h1>Report</h1>', markdown: '# Report' });
    api.previewReviewFix.invoke.mockResolvedValue({
      summary: 'Proposed relationship edit', warnings: [], noFix: '', html: '<p>Diff</p>', patch: 'patch', zip: '',
    });
    render(<App />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Open full report' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Open full report' }));
    expect(await screen.findByRole('dialog', { name: 'Full readiness report' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Close report' }));
    fireEvent.click(screen.getByRole('button', { name: /Use a star schema$/ }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Preview fix' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Preview fix' }));
    expect(await screen.findByRole('heading', { name: 'Proposed relationship edit' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Download .patch' })).toBeEnabled();
  });

  it('starts GitHub authorization, reads its structured status, and loads models', async () => {
    render(<App />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Sign in with GitHub' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Sign in with GitHub' }));
    await waitFor(() => expect(api.completeGithubSignIn.invoke).toHaveBeenCalledWith(
      { sessionId: 'session-id' }, { timeoutMs: 245_000 },
    ));
    expect(statusQuery.where).toHaveBeenCalledWith({ id: { eq: 'session-id' } });
    expect(statusQuery.first).toHaveBeenCalledWith(1);
    expect(api.githubSignInStatus.invoke).not.toHaveBeenCalled();
    expect(await screen.findByText('GitHub Copilot: sample-user')).toBeVisible();
    expect(await screen.findByRole('option', { name: 'Example model' })).toBeInTheDocument();
  });

  it('identifies session-creation failures instead of showing an unqualified internal error', async () => {
    api.beginGithubSignIn.invoke.mockRejectedValue(new Error('InternalError: execution failed'));
    render(<App />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Sign in with GitHub' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Sign in with GitHub' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Create GitHub sign-in session: InternalError: execution failed');
  });

  it('displays the device code while the authorization function is still running', async () => {
    let finish: () => void = () => { throw new Error('Authorization has not started'); };
    const completion = new Promise((resolve) => { finish = () => resolve(session); });
    api.completeGithubSignIn.invoke.mockReturnValue(completion);
    statusQuery.execute
      .mockResolvedValueOnce([{ ...session, status: 'pending', userCode: 'TEST-CODE', message: 'Authorize this code' }])
      .mockResolvedValue([session]);
    render(<App />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Sign in with GitHub' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Sign in with GitHub' }));
    expect(await screen.findByText('TEST-CODE')).toBeVisible();
    expect(screen.getByRole('link', { name: "GitHub's device sign-in page" })).toHaveAttribute('href', 'https://github.com/login/device');
    expect(api.githubSignInStatus.invoke).not.toHaveBeenCalled();
    expect(api.copilotModels.invoke).not.toHaveBeenCalled();
    finish();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Sign out of GitHub' })).toBeEnabled(), { timeout: 5000 });
  });

  it('surfaces a missing owner-scoped sign-in record instead of waiting indefinitely', async () => {
    statusQuery.execute.mockResolvedValue([]);
    render(<App />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Sign in with GitHub' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Sign in with GitHub' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Read GitHub authorization status: This sign-in session is not available');
  });
});

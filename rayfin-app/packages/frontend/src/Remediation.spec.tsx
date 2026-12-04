import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '@/App';
import { peekInterruptedReview, reloadApp, SESSION_ENDED } from '@/session-recovery';
import type { EvaluationGate } from '@/review-data';
import { account, api, authSettings, evaluation, finding, gate, readiness, resetHarness, resumeLastReview, reviewJson, run, seed, store, tokensBeyondLists, userAuth } from '@/test/harness';

vi.mock('@/lib/rayfin-client', async () => ({ getRayfinClient: (await import('@/test/harness')).getClient }));
vi.mock('@/auth', async () => ({ createUserAuth: (await import('@/test/harness')).createUserAuth }));
vi.mock('@/ImprovePage', async () => ({ default: (await import('@/test/harness')).ImprovePageDouble }));
vi.mock('@/EvaluatePage', async () => ({ default: (await import('@/test/harness')).EvaluatePageDouble }));
vi.mock('@/session-recovery', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/session-recovery')>()), reloadApp: vi.fn() }));

const tokenPattern = expect.stringMatching(/^test-token-\d+$/);
const items = ['i01', 'i02', 'i03', 'i04', 'i05', 'i06'].map((id) => ({ id, text: `Check ${id}`, critical: false }));
const signedOff = (...ids: string[]) => Object.fromEntries(ids.map((id) => [id, { done: true, decision: 'done' as const, updatedAt: '2026-10-31T12:00:00.000Z' }]));

/** Saves a review whose checks have the given statuses and whose listed items are already marked done. */
function seedReview(statuses: Record<string, string>, done: string[] = []) {
  seed({
    sections: [{ id: 's1', title: 'Semantic Model Optimization', scope: 'model', items: items.filter((item) => item.id in statuses) }],
    results: Object.entries(statuses).map(([id, status]) => finding(id, status)),
    signoffs: signedOff(...done),
  });
}
async function openReview() {
  render(<App />);
  await resumeLastReview();
  await waitFor(() => expect(screen.getByRole('button', { name: 'Run full checklist' })).toBeEnabled());
}
const finalApproval = () => screen.getByRole('region', { name: 'Final approval – Copilot readiness' });
const card = (name: string) => within(screen.getByRole('region', { name }));

beforeEach(resetHarness);
// A review remembered after a lost session would otherwise be restored by the next spec.
afterEach(() => sessionStorage.clear());

describe('remediation sign-off', () => {
  it('lets the user mark only warnings, failures and manual checks as done', async () => {
    seedReview({ i01: 'warn', i02: 'pass', i03: 'fail', i04: 'manual', i05: 'error' });
    store.saved.sections[0].items.push(items[5]);
    await openReview();
    for (const id of ['i01', 'i03', 'i04']) expect(screen.getByRole('checkbox', { name: `Mark ${id} done` })).toBeEnabled();
    const passing = screen.getByRole('checkbox', { name: 'Mark i02 done' });
    expect(passing).toBeDisabled();
    expect(passing.closest('[title]')).toHaveAttribute('title', 'Nothing to fix: this check passed or does not apply.');
    const notRun = screen.getByRole('checkbox', { name: 'Mark i06 done' });
    expect(notRun).toBeDisabled();
    expect(notRun.closest('[title]')).toHaveAttribute('title', 'Run this check before marking it done.');
    expect(screen.queryByRole('checkbox', { name: 'Mark i05 done' })).toBeNull();
    expect(screen.getByText('Re-run required')).toBeVisible();
  });

  it('records a sign-off, persists it through the backend and updates the remediation summary', async () => {
    seedReview({ i01: 'warn', i02: 'pass', i03: 'manual' });
    await openReview();
    expect(screen.getByText('Remediation: 0 of 2 actionable items marked done')).toBeVisible();
    expect(screen.getByRole('progressbar', { name: 'Remediation progress' })).toHaveAttribute('value', '0');
    expect(screen.getByRole('progressbar', { name: 'Remediation progress' })).toHaveAttribute('max', '2');

    fireEvent.click(screen.getByRole('checkbox', { name: 'Mark i01 done' }));
    await waitFor(() => expect(api.setItemDecision.invoke).toHaveBeenCalledWith({ runId: 'run-id', itemId: 'i01', decision: 'done' }, expect.anything()));
    expect(await screen.findByText('Remediation: 1 of 2 actionable items marked done')).toBeVisible();
    expect(screen.getByRole('checkbox', { name: 'Mark i01 done' })).toBeChecked();
    expect(screen.getByRole('progressbar', { name: 'Remediation progress' })).toHaveAttribute('value', '1');

    fireEvent.click(screen.getByRole('checkbox', { name: 'Mark i01 done' }));
    await waitFor(() => expect(api.setItemDecision.invoke).toHaveBeenLastCalledWith({ runId: 'run-id', itemId: 'i01', decision: 'none' }, expect.anything()));
    expect(await screen.findByText('Remediation: 0 of 2 actionable items marked done')).toBeVisible();
    expect(screen.getByRole('checkbox', { name: 'Mark i01 done' })).not.toBeChecked();
  });

  it('orders the checks of a section by what they cost the score, says what each finding costs, and what a decision added', async () => {
    seedReview({ i01: 'fail', i02: 'pass', i03: 'warn', i04: 'fail' });
    store.saved.signoffs = { i04: { done: true, decision: 'kept', updatedAt: '2026-10-31T12:00:00.000Z' } };
    store.saved.readiness = readiness({
      impact: { i01: { weight: 0.5, cost: 0.5, gain: 0.5 }, i02: { weight: 4.3, cost: 0, gain: 0 }, i03: { weight: 4.3, cost: 2.1, gain: 2.1 }, i04: { weight: 0.5, cost: 0.3, gain: 0 } },
    });
    await openReview();
    expect(screen.getAllByRole('checkbox', { name: /^Select i0\d$/ }).map((box) => box.getAttribute('aria-label'))).toEqual(['Select i03', 'Select i01', 'Select i04', 'Select i02']);
    expect(screen.getByText(/ordered by what each check costs the score/)).toBeVisible();
    const row = (id: string) => within(screen.getByRole('checkbox', { name: `Select ${id}` }).closest('tr') as HTMLElement);
    expect(row('i03').getByText('+2.1 pts')).toHaveAttribute('title', expect.stringMatching(/^What this check costs the score now: 2\.1 pts of the 4\.3 pts it is worth\./));
    expect(row('i01').getByText('+0.5 pts')).toBeVisible();
    expect(row('i04').getByText('+0.3 pts counted')).toHaveAttribute('title', 'Your decision counts this check as handled: it added 0.3 pts to the score.');
    expect(row('i02').queryByText(/pts/)).toBeNull();
  });

  it('keeps a finding as it is: it counts as handled, done and keep exclude each other, and taking the choice back leaves the finding pending', async () => {
    seedReview({ i01: 'fail', i02: 'pass', i03: 'warn' });
    await openReview();
    const keep = () => screen.getByRole('checkbox', { name: 'Keep i01 as it is' });
    const done = () => screen.getByRole('checkbox', { name: 'Mark i01 done' });
    expect(screen.queryByRole('checkbox', { name: 'Keep i02 as it is' })).toBeNull();
    expect(keep().closest('[title]')).toHaveAttribute('title', expect.stringMatching(/^Tick when you have read this finding and decide to keep the model as it is/));

    fireEvent.click(keep());
    await waitFor(() => expect(api.setItemDecision.invoke).toHaveBeenCalledWith({ runId: 'run-id', itemId: 'i01', decision: 'kept' }, expect.anything()));
    expect(await screen.findByText('Remediation: 1 of 2 actionable items handled (0 marked done, 1 kept as it is)')).toBeVisible();
    expect(keep()).toBeChecked();
    expect(done()).not.toBeChecked();
    expect(screen.queryByText('Not re-verified – re-run to confirm')).toBeNull();

    fireEvent.click(done());
    await waitFor(() => expect(api.setItemDecision.invoke).toHaveBeenLastCalledWith({ runId: 'run-id', itemId: 'i01', decision: 'done' }, expect.anything()));
    expect(await screen.findByText('Remediation: 1 of 2 actionable items marked done')).toBeVisible();
    expect(done()).toBeChecked();
    expect(keep()).not.toBeChecked();

    fireEvent.click(done());
    await waitFor(() => expect(api.setItemDecision.invoke).toHaveBeenLastCalledWith({ runId: 'run-id', itemId: 'i01', decision: 'none' }, expect.anything()));
    expect(await screen.findByText('Remediation: 0 of 2 actionable items marked done')).toBeVisible();
    expect(keep()).not.toBeChecked();
    expect(done()).not.toBeChecked();
  });

  it('restores saved sign-offs and keeps them after a re-run of the item', async () => {
    seedReview({ i01: 'warn', i03: 'manual' }, ['i03']);
    await openReview();
    expect(screen.getByRole('checkbox', { name: 'Mark i03 done' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Mark i01 done' })).not.toBeChecked();
    expect(screen.getByText('Remediation: 1 of 2 actionable items marked done')).toBeVisible();
    fireEvent.click(screen.getAllByRole('button', { name: 'Re-run' })[1]);
    await waitFor(() => expect(api.runReviewItems.invoke).toHaveBeenCalledWith({ runId: 'run-id', itemIds: ['i03'], userToken: tokenPattern, session: 0 }, expect.anything()));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run full checklist' })).toBeEnabled());
    expect(screen.getByRole('checkbox', { name: 'Mark i03 done' })).toBeChecked();
  });

  it('shows the change immediately, ignores a second click while saving, and rolls back with the error when saving fails', async () => {
    seedReview({ i01: 'warn', i02: 'pass', i03: 'manual' });
    let fail!: (reason: Error) => void;
    api.setItemDecision.invoke.mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
    await openReview();
    const box = screen.getByRole('checkbox', { name: 'Mark i01 done' });
    fireEvent.click(box);
    expect(box).toBeChecked();
    expect(box).toHaveAttribute('aria-busy', 'true');
    fireEvent.click(box);
    expect(box).toBeChecked();
    await waitFor(() => expect(api.setItemDecision.invoke).toHaveBeenCalledTimes(1));
    await act(async () => fail(new Error('Only warnings, failures and manual checks can be marked done.')));
    expect(await screen.findByRole('alert')).toHaveTextContent('Only warnings, failures and manual checks can be marked done.');
    expect(api.setItemDecision.invoke).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('checkbox', { name: 'Mark i01 done' })).not.toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Mark i01 done' })).toBeEnabled();
    expect(screen.getByRole('checkbox', { name: 'Mark i01 done' })).not.toHaveAttribute('aria-busy');
    expect(screen.getByText('Remediation: 0 of 2 actionable items marked done')).toBeVisible();
  });

  it('keeps keyboard focus on the checkbox while its sign-off is saved', async () => {
    seedReview({ i01: 'warn', i03: 'manual' });
    let release!: () => void;
    api.setItemDecision.invoke.mockImplementationOnce(async ({ itemId, decision }: { itemId: string; decision: string }) => {
      await new Promise<void>((resolve) => { release = resolve; });
      store.saved = { ...store.saved, signoffs: { [itemId]: { done: decision !== 'none', decision: decision === 'kept' ? 'kept' as const : 'done' as const, updatedAt: '2026-10-31T12:00:00.000Z' } } };
      return { signoffs: store.saved.signoffs, approval: gate(store.saved) };
    });
    await openReview();
    const box = screen.getByRole('checkbox', { name: 'Mark i01 done' });
    box.focus();
    fireEvent.click(box);
    expect(box).toHaveFocus();
    await waitFor(() => expect(release).toBeTypeOf('function'));
    await act(async () => release());
    expect(await screen.findByText('Remediation: 1 of 2 actionable items marked done')).toBeVisible();
    expect(screen.getByRole('checkbox', { name: 'Mark i01 done' })).toHaveFocus();
  });

  it('saves quick successive ticks one at a time, in order, without losing a tick while an earlier answer arrives', async () => {
    seedReview({ i01: 'warn', i03: 'fail', i04: 'manual' });
    const turns: (() => void)[] = [];
    api.setItemDecision.invoke.mockImplementation(async ({ itemId, decision }: { itemId: string; decision: string }) => {
      await new Promise<void>((resolve) => { turns.push(resolve); });
      store.saved = { ...store.saved, signoffs: { ...store.saved.signoffs, [itemId]: { done: decision !== 'none', decision: decision === 'kept' ? 'kept' as const : 'done' as const, updatedAt: '2026-10-31T12:00:00.000Z' } } };
      return { signoffs: store.saved.signoffs, approval: gate(store.saved) };
    });
    await openReview();
    for (const id of ['i01', 'i03', 'i04']) fireEvent.click(screen.getByRole('checkbox', { name: `Mark ${id} done` }));
    for (const id of ['i01', 'i03', 'i04']) expect(screen.getByRole('checkbox', { name: `Mark ${id} done` })).toBeChecked();
    await waitFor(() => expect(turns).toHaveLength(1));
    expect(api.setItemDecision.invoke).toHaveBeenCalledTimes(1);
    expect(api.setItemDecision.invoke).toHaveBeenLastCalledWith({ runId: 'run-id', itemId: 'i01', decision: 'done' }, expect.anything());

    await act(async () => turns[0]());
    await waitFor(() => expect(turns).toHaveLength(2));
    expect(api.setItemDecision.invoke).toHaveBeenCalledTimes(2);
    expect(api.setItemDecision.invoke).toHaveBeenLastCalledWith({ runId: 'run-id', itemId: 'i03', decision: 'done' }, expect.anything());
    expect(screen.getByRole('checkbox', { name: 'Mark i03 done' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Mark i04 done' })).toBeChecked();
    expect(screen.getByText('Remediation: 1 of 3 actionable items marked done')).toBeVisible();

    await act(async () => turns[1]());
    await waitFor(() => expect(turns).toHaveLength(3));
    expect(api.setItemDecision.invoke).toHaveBeenLastCalledWith({ runId: 'run-id', itemId: 'i04', decision: 'done' }, expect.anything());
    await act(async () => turns[2]());
    expect(await screen.findByText('Remediation: 3 of 3 actionable items marked done')).toBeVisible();
    for (const id of ['i01', 'i03', 'i04']) {
      expect(screen.getByRole('checkbox', { name: `Mark ${id} done` })).toBeChecked();
      expect(screen.getByRole('checkbox', { name: `Mark ${id} done` })).not.toHaveAttribute('aria-busy');
    }
  });

  it('rolls back only the tick that failed and still saves the ticks queued behind it', async () => {
    seedReview({ i01: 'warn', i03: 'manual' });
    api.setItemDecision.invoke.mockRejectedValueOnce(new Error('The data service is unavailable.'));
    await openReview();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Mark i01 done' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Mark i03 done' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The data service is unavailable.');
    await waitFor(() => expect(api.setItemDecision.invoke).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByRole('checkbox', { name: 'Mark i03 done' })).not.toHaveAttribute('aria-busy'));
    expect(screen.getByRole('checkbox', { name: 'Mark i01 done' })).not.toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Mark i03 done' })).toBeChecked();
    expect(screen.getByText('Remediation: 1 of 2 actionable items marked done')).toBeVisible();
  });

  it('rolls an unticked item back to done when removing the sign-off fails', async () => {
    seedReview({ i01: 'warn', i03: 'manual' }, ['i01']);
    api.setItemDecision.invoke.mockRejectedValueOnce(new Error('The data service is unavailable.'));
    await openReview();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Mark i01 done' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The data service is unavailable.');
    expect(screen.getByRole('checkbox', { name: 'Mark i01 done' })).toBeChecked();
  });

  it('flags a ticked item whose latest automated check still reports a problem', async () => {
    seedReview({ i01: 'warn', i03: 'manual' }, ['i01', 'i03']);
    await openReview();
    expect(screen.getAllByText('Not re-verified – re-run to confirm')).toHaveLength(1);
    const row = screen.getByRole('checkbox', { name: 'Mark i01 done' }).closest('tr');
    expect(within(row as HTMLElement).getByText('Not re-verified – re-run to confirm')).toBeVisible();
  });

  it('disables sign-offs while the user is changing the model', async () => {
    seedReview({ i01: 'warn', i03: 'manual' });
    await openReview();
    fireEvent.click(screen.getByRole('button', { name: 'Change model' }));
    expect(screen.getByRole('checkbox', { name: 'Mark i01 done' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Keep current model' }));
    expect(screen.getByRole('checkbox', { name: 'Mark i01 done' })).toBeEnabled();
  });
});

describe('final approval panel', () => {
  it('appears only once at least one finding exists', async () => {
    seed();
    await openReview();
    expect(screen.queryByRole('heading', { name: 'Final approval – Copilot readiness' })).toBeNull();
    expect(screen.queryByText(/^Remediation:/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Run full checklist' }));
    expect(await screen.findByRole('heading', { name: 'Final approval – Copilot readiness' })).toBeVisible();
    expect(screen.getByText(/^Remediation:/)).toBeVisible();
  });

  it('lists what is worth knowing before approving as advice, and keeps every action enabled', async () => {
    seedReview({ i01: 'warn', i03: 'manual', i04: 'pass' });
    store.saved.sections[0].items.push(items[4]);
    await openReview();
    const panel = within(finalApproval());
    expect(panel.getByText(/Worth knowing before you approve \(none of this stops you/)).toBeVisible();
    expect(panel.queryByText('Final approval is not available yet:')).toBeNull();
    expect(panel.getByText('1 check has not been run yet.')).toBeVisible();
    expect(panel.getByText('2 items still need to be marked done.')).toBeVisible();
    for (const button of [...panel.getAllByRole('button', { name: 'I enabled this setting' }), panel.getByRole('button', { name: 'Apply automatically (experimental)' })]) {
      expect(button).toBeEnabled();
    }
  });

  it('only informs about items that were ticked but not re-verified, with no checkbox and no hold on any action', async () => {
    seedReview({ i01: 'warn', i03: 'manual' }, ['i01', 'i03']);
    await openReview();
    const panel = within(finalApproval());
    expect(panel.queryByText('Final approval is not available yet:')).toBeNull();
    expect(panel.getByText(/marked done, but their latest automated check still reports a problem/)).toBeVisible();
    expect(panel.getByText('i01: Check i01 (warn, marked done, not re-verified)')).toBeVisible();
    expect(panel.queryByRole('checkbox')).toBeNull();
    const actions = [...panel.getAllByRole('button', { name: 'I enabled this setting' }), panel.getByRole('button', { name: 'Apply automatically (experimental)' })];
    for (const button of actions) expect(button).toBeEnabled();
  });

  it('needs no acknowledgement when every ticked item is a manual check', async () => {
    seedReview({ i01: 'pass', i03: 'manual' }, ['i03']);
    await openReview();
    const panel = within(finalApproval());
    expect(panel.getByText('Every check has a result and every item that needs action is marked done.')).toBeVisible();
    expect(panel.queryByRole('checkbox')).toBeNull();
    expect(panel.getByRole('button', { name: 'Apply automatically (experimental)' })).toBeEnabled();
  });

  it('describes the manual route for Approved for Copilot and opens the model settings safely', async () => {
    seedReview({ i01: 'pass', i03: 'manual' }, ['i03']);
    await openReview();
    const approved = card('Approved for Copilot');
    const link = approved.getByRole('link', { name: 'Open model settings' });
    expect(link).toHaveAttribute('href', gate(store.saved).copilotSettingsUrl);
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    expect(approved.getByText('Steps: open the Approved for Copilot section → tick the box → Apply')).toBeVisible();
    expect(approved.queryByRole('button', { name: 'Apply automatically (experimental)' })).toBeNull();
    expect(approved.getByRole('button', { name: 'I enabled this setting' })).toBeEnabled();
    expect(card("Copilot and Microsoft's MCP tools").getByRole('link', { name: 'Open model settings to verify' })).toHaveAttribute('rel', 'noopener noreferrer');
  });

  it('does not render a settings link that is not https', async () => {
    seedReview({ i01: 'pass', i03: 'manual' }, ['i03']);
    api.reviewState.invoke.mockImplementation(async () => ({ ...reviewJson(store.saved), approval: { ...gate(store.saved), copilotSettingsUrl: 'javascript:alert(1)' } }));
    await openReview();
    expect(screen.queryByRole('link', { name: /Open model settings/ })).toBeNull();
    expect(card('Approved for Copilot').getByText('The model settings link is not available.')).toBeVisible();
  });

  it('asks for confirmation in the page, never window.confirm, and records nothing when cancelled', async () => {
    const nativeConfirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    seedReview({ i01: 'pass', i03: 'manual' }, ['i03']);
    await openReview();
    const trigger = card('Approved for Copilot').getByRole('button', { name: 'I enabled this setting' });
    fireEvent.click(trigger);
    const dialog = await screen.findByRole('dialog', { name: 'Confirm: Approved for Copilot' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(dialog).toHaveTextContent('records that you turned on "Approved for Copilot" in the settings of "Sample model"');
    expect(dialog).toHaveTextContent('recorded with your Microsoft identity (Test User)');
    expect(dialog).toHaveFocus();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog', { name: /Confirm/ })).toBeNull();
    expect(trigger).toHaveFocus();
    fireEvent.click(trigger);
    fireEvent.keyDown(await screen.findByRole('dialog', { name: 'Confirm: Approved for Copilot' }), { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: /Confirm/ })).toBeNull();
    expect(api.applyCopilotApproval.invoke).not.toHaveBeenCalled();
    expect(tokensBeyondLists()).toBe(0);
    expect(nativeConfirm).not.toHaveBeenCalled();
  });

  it('records a manual confirmation with the user token after Confirm, without asking for the approval permission', async () => {
    seedReview({ i01: 'pass', i03: 'manual' }, ['i03']);
    await openReview();
    const approved = card('Approved for Copilot');
    expect(approved.getByText('Not requested yet')).toBeVisible();
    fireEvent.click(approved.getByRole('button', { name: 'I enabled this setting' }));
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Confirm: Approved for Copilot' })).getByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(api.applyCopilotApproval.invoke).toHaveBeenCalledWith({
      runId: 'run-id', setting: 'approvedForCopilot', method: 'attest', userToken: tokenPattern,
    }, expect.anything()));
    expect(userAuth.getToken).toHaveBeenLastCalledWith(authSettings.scopes, undefined);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(approved.getByText('Confirmed manually by Test User')).toBeVisible();
    expect(approved.getByText(/State: attested · Method: Manual · At: /)).toBeVisible();
    expect(card("Copilot and Microsoft's MCP tools").getByText('Not requested yet')).toBeVisible();
  });

  it('asks Power BI through the experimental route only after Confirm, requesting the approval permission when needed', async () => {
    seedReview({ i01: 'pass', i03: 'manual' }, ['i03']);
    await openReview();
    const mcp = card("Copilot and Microsoft's MCP tools");
    expect(mcp.getByText(/undocumented Power BI endpoint/)).toBeVisible();
    fireEvent.click(mcp.getByRole('button', { name: 'Apply automatically (experimental)' }));
    const dialog = await screen.findByRole('dialog', { name: 'Confirm: Apply automatically (experimental)' });
    expect(dialog).toHaveTextContent('turn on "Copilot and Microsoft\'s MCP tools" for "Sample model"');
    expect(dialog).toHaveTextContent('undocumented Power BI endpoint');
    expect(dialog).toHaveTextContent('extra permission (Dataset.ReadWrite.All)');
    expect(dialog).toHaveTextContent('recorded with your Microsoft identity (Test User)');
    expect(tokensBeyondLists()).toBe(0);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(api.applyCopilotApproval.invoke).toHaveBeenCalledWith({
      runId: 'run-id', setting: 'copilotMcpAccess', method: 'api', userToken: tokenPattern,
    }, expect.anything()));
    expect(userAuth.getToken).toHaveBeenLastCalledWith([...authSettings.scopes, ...authSettings.approvalScopes], undefined);
    expect(await mcp.findByText('Requested via API – verify in model settings')).toBeVisible();
    expect(mcp.getByText(/State: requested · Method: API · At: /)).toBeVisible();
    expect(screen.queryByText(/\bverified\b/i)).toBeNull();
  });

  it('records a manual confirmation for the MCP setting too', async () => {
    seedReview({ i01: 'pass', i03: 'manual' }, ['i03']);
    await openReview();
    const mcp = card("Copilot and Microsoft's MCP tools");
    fireEvent.click(mcp.getByRole('button', { name: 'I enabled this setting' }));
    fireEvent.click(within(await screen.findByRole('dialog', { name: "Confirm: Copilot and Microsoft's MCP tools" })).getByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(api.applyCopilotApproval.invoke).toHaveBeenCalledWith({
      runId: 'run-id', setting: 'copilotMcpAccess', method: 'attest', userToken: tokenPattern,
    }, expect.anything()));
    expect(userAuth.getToken).toHaveBeenLastCalledWith(authSettings.scopes, undefined);
    expect(await mcp.findByText('Confirmed manually by Test User')).toBeVisible();
  });

  it('shows a failed request with its message and points to the manual route', async () => {
    seedReview({ i01: 'pass', i03: 'manual' }, ['i03']);
    api.applyCopilotApproval.invoke.mockImplementationOnce(async () => {
      store.saved.settings = {
        ...store.saved.settings,
        copilotMcpAccess: { state: 'failed', method: 'api', at: '2026-10-31T12:30:00.000Z', message: 'Power BI rejected the request (HTTP 403). Use the manual steps instead.' },
      };
      return { approval: gate(store.saved) };
    });
    await openReview();
    const mcp = card("Copilot and Microsoft's MCP tools");
    fireEvent.click(mcp.getByRole('button', { name: 'Apply automatically (experimental)' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Confirm' }));
    expect(await mcp.findByText('Power BI rejected the request (HTTP 403). Use the manual steps instead.')).toBeVisible();
    expect(mcp.getByText(/State: failed · Method: API/)).toBeVisible();
    expect(mcp.getByRole('button', { name: 'I enabled this setting' })).toBeEnabled();
    expect(screen.getByText(/This app cannot read these settings back from Power BI/)).toBeVisible();
  });

  it('adds the manual-route suggestion to a recorded failure that does not already give one', async () => {
    seedReview({ i01: 'pass', i03: 'manual' }, ['i03']);
    store.saved.settings = {
      approvedForCopilot: { state: 'failed', method: 'api', at: '2026-10-30T09:00:00.000Z' },
      copilotMcpAccess: { state: 'failed', method: 'api', at: '2026-10-30T09:05:00.000Z', message: 'Power BI is unavailable.' },
    };
    await openReview();
    expect(card('Approved for Copilot').getByText('The request did not succeed. Use the manual route instead.')).toBeVisible();
    expect(card("Copilot and Microsoft's MCP tools").getByText('Power BI is unavailable. Use the manual route instead.')).toBeVisible();
  });

  it('keeps the dialog open and shows the error when recording fails, and allows another try', async () => {
    seedReview({ i01: 'pass', i03: 'manual' }, ['i03']);
    api.applyCopilotApproval.invoke.mockRejectedValueOnce(new Error('Sign in again: your Microsoft sign-in is missing, expired or not valid for this app.'));
    await openReview();
    fireEvent.click(card('Approved for Copilot').getByRole('button', { name: 'I enabled this setting' }));
    const dialog = await screen.findByRole('dialog', { name: 'Confirm: Approved for Copilot' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Confirm' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Sign in again');
    expect(within(dialog).getByRole('button', { name: 'Confirm' })).toBeEnabled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(api.applyCopilotApproval.invoke).toHaveBeenCalledTimes(2);
    expect(userAuth.getToken).toHaveBeenLastCalledWith(authSettings.scopes, { forceRefresh: true });
  });

  it('disables the actions until the user is signed in', async () => {
    store.user = undefined;
    seedReview({ i01: 'pass', i03: 'manual' }, ['i03']);
    api.getHostedState.invoke.mockImplementation(async () => ({ sections: store.saved.sections, run: store.saved.run, owner: 'owner', auth: authSettings }));
    const leaving = render(<App />);
    await resumeLastReview();
    expect(await screen.findByText('Finish the Microsoft sign-in above to record an approval.')).toBeVisible();
    const disabled = within(finalApproval());
    for (const button of [...disabled.getAllByRole('button', { name: 'I enabled this setting' }), disabled.getByRole('button', { name: 'Apply automatically (experimental)' })]) {
      expect(button).toBeDisabled();
    }
    fireEvent.click(screen.getByRole('button', { name: 'Sign in with Microsoft' }));
    expect(await screen.findByText('Taking you to Microsoft to finish signing in...')).toBeVisible();
    // Signing in sends the whole page to Microsoft; it comes back signed in and starts again.
    leaving.unmount();
    store.user = account;
    render(<App />);
    await resumeLastReview();
    const panel = within(await screen.findByRole('region', { name: 'Final approval – Copilot readiness' }));
    await waitFor(() => expect(panel.getByRole('button', { name: 'Apply automatically (experimental)' })).toBeEnabled());
  });

  it('shows a setting that was already recorded in an earlier session', async () => {
    seedReview({ i01: 'pass', i03: 'manual' }, ['i03']);
    store.saved.settings = {
      approvedForCopilot: { state: 'attested', method: 'manual', at: '2026-10-30T09:00:00.000Z' },
      copilotMcpAccess: { state: 'requested', method: 'api', at: '2026-10-30T09:05:00.000Z' },
    };
    await openReview();
    expect(card('Approved for Copilot').getByText('Confirmed manually by Test User')).toBeVisible();
    expect(card("Copilot and Microsoft's MCP tools").getByText('Requested via API – verify in model settings')).toBeVisible();
    expect(screen.getAllByText(/^State: /)).toHaveLength(2);
  });

  it('keeps the approval actions disabled while the model selection is stale', async () => {
    seedReview({ i01: 'pass', i03: 'manual' }, ['i03']);
    await openReview();
    fireEvent.click(screen.getByRole('button', { name: 'Change model' }));
    expect(card('Approved for Copilot').getByRole('button', { name: 'I enabled this setting' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Keep current model' }));
    expect(card('Approved for Copilot').getByRole('button', { name: 'I enabled this setting' })).toBeEnabled();
  });
});

describe('the evaluation in the final approval', () => {
  const accept = () => within(finalApproval()).getByRole('button', { name: 'I accept this evaluation result' });
  const actions = () => {
    const panel = within(finalApproval());
    return [...panel.getAllByRole('button', { name: 'I enabled this setting' }), panel.getByRole('button', { name: 'Apply automatically (experimental)' })];
  };
  // The evaluation is advice: no state of it ever holds an approval action.
  const expectNeverHeld = () => {
    for (const action of actions()) expect(action).toBeEnabled();
  };
  async function openApproval(gateState?: EvaluationGate) {
    seedReview({ i01: 'pass', i03: 'manual' }, ['i03']);
    if (gateState) store.saved.evaluation = gateState;
    await openReview();
  }
  const accepted = () => within(finalApproval()).findByText('You accepted this evaluation result.');

  it('asks for nothing when the server reports no evaluation', async () => {
    await openApproval();
    expect(within(finalApproval()).queryByText('Evaluation:')).toBeNull();
    expectNeverHeld();
  });

  it('never holds the approval for a model that was never evaluated, and says what that means', async () => {
    await openApproval(evaluation('none'));
    const panel = within(finalApproval());
    expect(panel.getByText('Not evaluated')).toBeVisible();
    expect(panel.getByText(/has not been tested with questions yet/)).toBeVisible();
    expectNeverHeld();
  });

  it.each([
    ['below the threshold', evaluation('low'), '62 %, below the 80 % threshold'],
    ['made before the model changed', evaluation('stale'), 'The model changed since the last evaluation'],
  ])('never holds the approval for an evaluation that is %s', async (_name, gateState, text) => {
    await openApproval(gateState);
    expect(within(finalApproval()).getByText(text)).toBeVisible();
    expectNeverHeld();
  });

  it('lets a model that was evaluated and is fine go ahead without asking', async () => {
    await openApproval(evaluation('ok'));
    expect(within(finalApproval()).getByText('86 % (high) on the current model')).toBeVisible();
    expect(within(finalApproval()).queryByRole('button', { name: 'I accept this evaluation result' })).toBeNull();
    expectNeverHeld();
  });

  it('shows the evaluation next to the advisory reasons while the other checks are still open, and holds nothing', async () => {
    seedReview({ i01: 'warn', i03: 'manual' });
    store.saved.evaluation = evaluation('none');
    await openReview();
    const panel = within(finalApproval());
    expect(panel.getByText(/Worth knowing before you approve \(none of this stops you/)).toBeVisible();
    expect(panel.queryByText('Final approval is not available yet:')).toBeNull();
    expect(panel.getByText('Not evaluated')).toBeVisible();
    expect(accept()).toBeEnabled();
    expectNeverHeld();
  });

  it('records the acceptance with the token of the person, for the evaluation shown, then reads the approval again and lets it go ahead', async () => {
    await openApproval(evaluation('low'));
    fireEvent.click(accept());
    await waitFor(() => expect(api.evalAcknowledge.invoke).toHaveBeenCalledWith({ runId: 'run-id', evalRunId: 'eval-run-1', userToken: tokenPattern }, { timeoutMs: 60_000 }));
    expect(await accepted()).toBeVisible();
    expect(api.approvalState.invoke).toHaveBeenCalledExactlyOnceWith({ runId: 'run-id' }, { timeoutMs: 60_000 });
    expect(userAuth.getToken).toHaveBeenLastCalledWith(authSettings.scopes, undefined);
    expect(within(finalApproval()).queryByRole('button', { name: 'I accept this evaluation result' })).toBeNull();
    expectNeverHeld();
  });

  it('names no evaluation run when the model was never evaluated', async () => {
    await openApproval(evaluation('none'));
    fireEvent.click(accept());
    await waitFor(() => expect(api.evalAcknowledge.invoke).toHaveBeenCalledWith({ runId: 'run-id', evalRunId: '', userToken: tokenPattern }, { timeoutMs: 60_000 }));
    expect(await accepted()).toBeVisible();
  });

  it('says that it is recording while it does, and holds everything else meanwhile', async () => {
    let finish!: () => void;
    api.evalAcknowledge.invoke.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => { finish = resolve; });
      store.saved = { ...store.saved, evaluation: { ...evaluation('none'), acknowledged: true } };
      return {};
    });
    await openApproval(evaluation('none'));
    fireEvent.click(accept());
    expect(await screen.findByText('Recording your confirmation...')).toBeVisible();
    expect(accept()).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Run full checklist' })).toBeDisabled();
    await act(async () => { finish(); });
    expect(await accepted()).toBeVisible();
    expect(screen.queryByText('Recording your confirmation...')).toBeNull();
    expectNeverHeld();
  });

  it('goes on to record the approval itself as before once the evaluation was accepted, and keeps what was accepted', async () => {
    await openApproval(evaluation('none'));
    fireEvent.click(accept());
    await accepted();
    fireEvent.click(card('Approved for Copilot').getByRole('button', { name: 'I enabled this setting' }));
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Confirm: Approved for Copilot' })).getByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(api.applyCopilotApproval.invoke).toHaveBeenCalledWith({
      runId: 'run-id', setting: 'approvedForCopilot', method: 'attest', userToken: tokenPattern,
    }, expect.anything()));
    expect(await card('Approved for Copilot').findByText('Confirmed manually by Test User')).toBeVisible();
    expect(within(finalApproval()).getByText('You accepted this evaluation result.')).toBeVisible();
  });

  it('asks again when the model changes after the acceptance', async () => {
    await openApproval(evaluation('none'));
    fireEvent.click(accept());
    await accepted();
    api.runReviewItems.invoke.mockImplementationOnce(async () => {
      store.saved = { ...store.saved, results: [finding('i01', 'pass'), finding('i03', 'manual')], evaluation: evaluation('stale') };
      return reviewJson(store.saved);
    });
    fireEvent.click(screen.getAllByRole('button', { name: 'Re-run' })[0]);
    expect(await within(finalApproval()).findByText('The model changed since the last evaluation')).toBeVisible();
    expect(accept()).toBeEnabled();
    expectNeverHeld();
  });

  it('shows why recording failed next to the button, not at the top of the page, and lets the person try again', async () => {
    api.evalAcknowledge.invoke.mockRejectedValueOnce(new Error('The data service is unavailable.'));
    await openApproval(evaluation('low'));
    fireEvent.click(accept());
    expect(await within(finalApproval()).findByRole('alert')).toHaveTextContent('The data service is unavailable.');
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(accept()).toBeEnabled();
    expectNeverHeld();
    fireEvent.click(accept());
    expect(await accepted()).toBeVisible();
    expect(api.evalAcknowledge.invoke).toHaveBeenCalledTimes(2);
    expect(within(finalApproval()).queryByRole('alert')).toBeNull();
  });

  it('offers to reconnect when the session ended while recording, and remembers the review', async () => {
    api.evalAcknowledge.invoke.mockRejectedValueOnce(Object.assign(new Error('HTTP Error 401'), { status: 401 }));
    await openApproval(evaluation('none'));
    fireEvent.click(accept());
    const alert = await within(finalApproval()).findByRole('alert');
    expect(alert).toHaveTextContent(SESSION_ENDED);
    expect(alert).not.toHaveTextContent('HTTP Error 401');
    fireEvent.click(within(alert).getByRole('button', { name: 'Reconnect and resume' }));
    expect(reloadApp).toHaveBeenCalledTimes(1);
    expect(peekInterruptedReview()).toBe(run.id);
  });

  it('says that the choice was saved when the approval cannot be read again, and a later try works', async () => {
    api.approvalState.invoke.mockRejectedValueOnce(new Error('Data service unavailable'));
    await openApproval(evaluation('none'));
    fireEvent.click(accept());
    const alert = await within(finalApproval()).findByRole('alert');
    expect(alert).toHaveTextContent('Your choice was saved, but the approval could not be read again. Data service unavailable. Try again, or reload the app.');
    expect(accept()).toBeEnabled();
    fireEvent.click(accept());
    expect(await accepted()).toBeVisible();
  });

  it('reports a session that ended while the approval was read again as such', async () => {
    api.approvalState.invoke.mockRejectedValueOnce(Object.assign(new Error('HTTP Error 401'), { status: 401 }));
    await openApproval(evaluation('none'));
    fireEvent.click(accept());
    const alert = await within(finalApproval()).findByRole('alert');
    expect(alert).toHaveTextContent(SESSION_ENDED);
    expect(alert).not.toHaveTextContent('Your choice was saved');
    expect(within(alert).getByRole('button', { name: 'Reconnect and resume' })).toBeVisible();
  });

  it('reads an approval that comes wrapped as { approval }', async () => {
    api.approvalState.invoke.mockImplementation(async () => ({ approval: gate(store.saved) }));
    await openApproval(evaluation('none'));
    fireEvent.click(accept());
    expect(await accepted()).toBeVisible();
    expectNeverHeld();
  });

  it('refuses an approval it cannot read after the acceptance, rather than showing a guess', async () => {
    api.approvalState.invoke.mockResolvedValueOnce({ ready: true });
    await openApproval(evaluation('none'));
    fireEvent.click(accept());
    expect(await within(finalApproval()).findByRole('alert')).toHaveTextContent('The server returned an invalid response.');
    expect(accept()).toBeEnabled();
    expectNeverHeld();
  });

  it('holds the acceptance while another operation is running', async () => {
    let finish!: () => void;
    api.runReviewItems.invoke.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => { finish = resolve; });
      return reviewJson(store.saved);
    });
    await openApproval(evaluation('none'));
    fireEvent.click(screen.getAllByRole('button', { name: 'Re-run' })[0]);
    await waitFor(() => expect(api.runReviewItems.invoke).toHaveBeenCalledTimes(1));
    expect(accept()).toBeDisabled();
    await act(async () => { finish(); });
    await waitFor(() => expect(accept()).toBeEnabled());
  });

  it('disables the acceptance until the person is signed in', async () => {
    store.user = undefined;
    seedReview({ i01: 'pass', i03: 'manual' }, ['i03']);
    store.saved.evaluation = evaluation('none');
    render(<App />);
    await resumeLastReview();
    const panel = within(await screen.findByRole('region', { name: 'Final approval – Copilot readiness' }));
    expect(panel.getByRole('button', { name: 'I accept this evaluation result' })).toBeDisabled();
    expect(panel.getByText('Finish the Microsoft sign-in above to record an approval.')).toBeVisible();
  });

  it('keeps the gate when a reply to a tick or to an approval does not mention the evaluation', async () => {
    const withoutEvaluation = () => Object.fromEntries(Object.entries(gate(store.saved)).filter(([key]) => key !== 'evaluation'));
    api.setItemDecision.invoke.mockImplementationOnce(async ({ itemId, decision }: { itemId: string; decision: string }) => {
      store.saved = { ...store.saved, signoffs: { ...store.saved.signoffs, [itemId]: { done: decision !== 'none', decision: decision === 'kept' ? 'kept' as const : 'done' as const, updatedAt: '2026-10-31T12:00:00.000Z' } } };
      return { signoffs: store.saved.signoffs, approval: withoutEvaluation() };
    });
    seedReview({ i01: 'manual', i03: 'manual' }, ['i03']);
    store.saved.evaluation = evaluation('none');
    await openReview();
    expect(accept()).toBeEnabled();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Mark i01 done' }));
    expect(await within(finalApproval()).findByText('Every check has a result and every item that needs action is marked done.')).toBeVisible();
    expect(within(finalApproval()).getByText('Not evaluated')).toBeVisible();
    expect(accept()).toBeEnabled();
    expectNeverHeld();

    fireEvent.click(accept());
    await accepted();
    api.applyCopilotApproval.invoke.mockImplementationOnce(async () => ({ approval: withoutEvaluation() }));
    fireEvent.click(card('Approved for Copilot').getByRole('button', { name: 'I enabled this setting' }));
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Confirm: Approved for Copilot' })).getByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(api.applyCopilotApproval.invoke).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(within(finalApproval()).getByText('You accepted this evaluation result.')).toBeVisible();
  });

  it('opens the Evaluate page from the approval', async () => {
    await openApproval(evaluation('stale'));
    fireEvent.click(within(finalApproval()).getByRole('button', { name: 'Open the Evaluate tab' }));
    expect(await screen.findByRole('region', { name: 'Evaluate page' })).toBeVisible();
    expect(screen.getByRole('tab', { name: 'Evaluate' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByRole('region', { name: 'Final approval – Copilot readiness' })).toBeNull();
  });

  it('refuses an evaluation it cannot read, rather than going on without the question', async () => {
    seedReview({ i01: 'pass', i03: 'manual' }, ['i03']);
    store.saved.evaluation = { state: 'fine' } as never;
    render(<App />);
    await resumeLastReview();
    expect(await screen.findByRole('alert')).toHaveTextContent('The server returned an invalid evaluation state.');
    expect(screen.queryByRole('region', { name: 'Final approval – Copilot readiness' })).toBeNull();
  });
});

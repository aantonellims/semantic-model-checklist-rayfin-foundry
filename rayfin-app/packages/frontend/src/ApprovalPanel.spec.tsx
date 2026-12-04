import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ApprovalPanel } from '@/ApprovalPanel';
import { approvalFrom } from '@/review-data';
import { SESSION_ENDED } from '@/session-recovery';

const settings = { approvedForCopilot: { state: 'not_requested' }, copilotMcpAccess: { state: 'not_requested' } };
const SETTINGS_URL = 'https://app.fabric.microsoft.com/groups/ws/datasets/model/details?experience=power-bi';
const COPILOT_SETTINGS_URL = 'https://app.fabric.microsoft.com/groups/ws/settings/datasets/model?experience=power-bi';

const approval = (overrides: Record<string, unknown> = {}) => approvalFrom({
  ready: true, reasons: [], actionable: 2, done: 2, kept: 0, pendingItems: [], unverified: [], settingsUrl: SETTINGS_URL, copilotSettingsUrl: COPILOT_SETTINGS_URL, settings, ...overrides,
});
const gateOf = (overrides: Record<string, unknown> = {}) => ({ state: 'none', threshold: 0.8, ackRequired: true, acknowledged: false, ...overrides });
const NONE = gateOf();
const STALE = gateOf({ state: 'stale', score: 0.86, runId: 'eval-run-1' });
const LOW = gateOf({ state: 'low', score: 0.62, runId: 'eval-run-1' });
const OK = gateOf({ state: 'ok', score: 0.86, runId: 'eval-run-1', ackRequired: false });

type Handlers = { onAcknowledgeEvaluation: () => Promise<void>; onOpenEvaluate: () => void; onReconnect: () => void };
function setup(overrides: Record<string, unknown> = {}, panel: Partial<{ signedIn: boolean; disabled: boolean }> = {}, handlers: Partial<Handlers> = {}) {
  const calls = {
    onApply: vi.fn(async () => undefined),
    onAcknowledgeEvaluation: vi.fn(async () => undefined),
    onOpenEvaluate: vi.fn(),
    onReconnect: vi.fn(),
    ...handlers,
  };
  const element = (next: Record<string, unknown> = overrides) => (
    <ApprovalPanel approval={approval(next)} modelName="Sales model" userName="Test User" extraPermissions={[]} signedIn={panel.signedIn ?? true} disabled={panel.disabled ?? false}
      itemText={(itemId) => itemId} {...calls} />
  );
  const view = render(element());
  return { ...calls, rerender: (next: Record<string, unknown>) => view.rerender(element(next)) };
}

const accept = () => screen.getByRole('button', { name: 'I accept this evaluation result' });
const approvalActions = () => [...screen.getAllByRole('button', { name: 'I enabled this setting' }), screen.getByRole('button', { name: 'Apply automatically (experimental)' })];
const expectActions = (enabled: boolean) => {
  for (const action of approvalActions()) {
    if (enabled) expect(action).toBeEnabled(); else expect(action).toBeDisabled();
  }
};

describe('the evaluation in the final approval', () => {
  it('asks nothing about an evaluation when the server reports none', () => {
    setup();
    expect(screen.queryByText('Evaluation:')).toBeNull();
    expect(screen.queryByRole('button', { name: 'I accept this evaluation result' })).toBeNull();
    expectActions(true);
  });

  it('says that the model was evaluated, and lets the approval go ahead without asking', () => {
    const { onOpenEvaluate } = setup({ evaluation: OK });
    expect(screen.getByText('Evaluation:')).toBeVisible();
    expect(screen.getByText('86 % (high) on the current model')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'I accept this evaluation result' })).toBeNull();
    expectActions(true);
    fireEvent.click(screen.getByRole('button', { name: 'Open the Evaluate tab' }));
    expect(onOpenEvaluate).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['not evaluated', NONE, 'Not evaluated', /has not been tested with questions yet.*accept this result/],
    ['evaluated before the model changed', STALE, 'The model changed since the last evaluation', /The last evaluation, which scored 86 %, was made before the model changed\. Test it again, or accept this result to continue\./],
    ['below the threshold', LOW, '62 %, below the 80 % threshold', /questions the assistant got wrong.*accept this result/i],
  ])('offers to accept a model that is %s when the server asks, and never holds the approval', (_name, evaluation, status, help) => {
    setup({ evaluation });
    expect(screen.getByText('Evaluation:')).toBeVisible();
    expect(screen.getByText(status)).toBeVisible();
    expect(screen.getByText(help)).toBeVisible();
    expect(accept()).toBeEnabled();
    expectActions(true);
  });

  it.each([['not evaluated', NONE], ['evaluated before the model changed', STALE], ['below the threshold', LOW]])('does not ask for any acceptance of a model that is %s when the server says none is needed', (_name, evaluation) => {
    setup({ evaluation: { ...evaluation, ackRequired: false } });
    expect(screen.getByText('Evaluation:')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'I accept this evaluation result' })).toBeNull();
    expect(screen.queryByText(/accept this result/)).toBeNull();
    expectActions(true);
  });

  it('tells a person whose old evaluation has no score what to do too', () => {
    setup({ evaluation: gateOf({ state: 'stale', runId: 'eval-run-1' }) });
    expect(screen.getByText('The last evaluation was made before the model changed. Test it again, or accept this result to continue.')).toBeVisible();
  });

  it('leaves every approval button enabled and without a hold description when the evaluation is missing', () => {
    setup({ evaluation: NONE });
    for (const action of approvalActions()) {
      expect(action).toBeEnabled();
      expect(action).not.toHaveAttribute('aria-describedby');
    }
  });

  it('links to the Evaluate tab from every state', () => {
    for (const evaluation of [NONE, STALE, LOW, OK]) {
      const { onOpenEvaluate } = setup({ evaluation });
      fireEvent.click(screen.getByRole('button', { name: 'Open the Evaluate tab' }));
      expect(onOpenEvaluate).toHaveBeenCalledTimes(1);
      cleanup();
    }
  });

  it.each([['not evaluated', NONE], ['evaluated before the model changed', STALE], ['below the threshold', LOW]])('lets the approval go ahead once a model that is %s was accepted', (_name, evaluation) => {
    setup({ evaluation: { ...evaluation, acknowledged: true } });
    expect(screen.queryByRole('button', { name: 'I accept this evaluation result' })).toBeNull();
    expect(screen.getByText('You accepted this evaluation result.')).toBeVisible();
    expect(screen.queryByText(/accept this result/)).toBeNull();
    expectActions(true);
  });

  it('never holds the approval when the server says no acknowledgment is needed', () => {
    setup({ evaluation: { ...LOW, ackRequired: false } });
    expect(screen.queryByRole('button', { name: 'I accept this evaluation result' })).toBeNull();
    expect(screen.queryByText('You accepted this evaluation result.')).toBeNull();
    expectActions(true);
  });

  it('never holds the approval for a model that was evaluated and is fine, even if the server asks', () => {
    setup({ evaluation: { ...OK, ackRequired: true } });
    expect(screen.queryByRole('button', { name: 'I accept this evaluation result' })).toBeNull();
    expectActions(true);
  });

  it('shows the evaluation and the other reasons as advice before the other checks are done too', () => {
    setup({ ready: false, reasons: ['3 checks have not been run yet.'], evaluation: NONE });
    expect(screen.getByText(/Worth knowing before you approve \(none of this stops you/)).toBeVisible();
    expect(screen.getByText('3 checks have not been run yet.')).toBeVisible();
    expect(screen.getByText('Not evaluated')).toBeVisible();
    expect(accept()).toBeEnabled();
    expectActions(true);
  });

  it('only informs about items marked done that still report a problem, with no checkbox, and never holds the approval', () => {
    setup({ unverified: [{ itemId: 'i01', status: 'warn', decision: 'done' }], evaluation: { ...NONE, acknowledged: true } });
    expect(screen.getByText(/marked done, but their latest automated check still reports a problem \(this does not stop you\)/)).toBeVisible();
    expect(screen.queryByRole('checkbox')).toBeNull();
    expectActions(true);
  });

  it('disables the acceptance until the person is signed in, and says why', () => {
    setup({ evaluation: NONE }, { signedIn: false });
    expect(accept()).toBeDisabled();
    expect(screen.getByText('Finish the Microsoft sign-in above to record an approval.')).toBeVisible();
  });

  it('says to sign in only once when the approval is also ready', () => {
    setup({ evaluation: NONE }, { signedIn: false });
    expect(screen.getAllByText('Finish the Microsoft sign-in above to record an approval.')).toHaveLength(1);
  });

  it('disables the acceptance while the page is busy', () => {
    setup({ evaluation: NONE }, { disabled: true });
    expect(accept()).toBeDisabled();
  });

  it('records the acceptance once, shows that it is recording, and ignores a second click meanwhile', async () => {
    let finish!: () => void;
    const onAcknowledgeEvaluation = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    const { rerender } = setup({ evaluation: NONE }, {}, { onAcknowledgeEvaluation });
    fireEvent.click(accept());
    expect(onAcknowledgeEvaluation).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Recording...')).toBeVisible();
    expect(accept()).toBeDisabled();
    fireEvent.click(accept());
    expect(onAcknowledgeEvaluation).toHaveBeenCalledTimes(1);
    await act(async () => { finish(); });
    await act(async () => { rerender({ evaluation: { ...NONE, acknowledged: true } }); });
    expect(screen.queryByText('Recording...')).toBeNull();
    expect(screen.getByText('You accepted this evaluation result.')).toBeVisible();
    expectActions(true);
  });

  it('moves the keyboard focus to the line that confirms the acceptance, because the button it was on is gone', async () => {
    const { rerender } = setup({ evaluation: NONE });
    accept().focus();
    fireEvent.click(accept());
    await act(async () => { rerender({ evaluation: { ...NONE, acknowledged: true } }); });
    expect(screen.getByText('You accepted this evaluation result.')).toHaveFocus();
  });

  it('does not take the focus when the panel is shown with the acceptance already recorded', () => {
    setup({ evaluation: { ...NONE, acknowledged: true } });
    expect(screen.getByText('You accepted this evaluation result.')).not.toHaveFocus();
  });

  it('shows why the acceptance failed next to its button, and lets the person try again', async () => {
    const onAcknowledgeEvaluation = vi.fn().mockRejectedValueOnce(new Error('The data service is unavailable.')).mockResolvedValueOnce(undefined);
    setup({ evaluation: LOW }, {}, { onAcknowledgeEvaluation });
    await act(async () => { fireEvent.click(accept()); });
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('The data service is unavailable.');
    expect(within(alert).queryByRole('button', { name: 'Reconnect and resume' })).toBeNull();
    expect(accept()).toBeEnabled();
    expectActions(true);
    await act(async () => { fireEvent.click(accept()); });
    expect(onAcknowledgeEvaluation).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('does not take the focus when the acceptance failed', async () => {
    setup({ evaluation: LOW }, {}, { onAcknowledgeEvaluation: vi.fn().mockRejectedValue(new Error('Not now.')) });
    accept().focus();
    await act(async () => { fireEvent.click(accept()); });
    expect(accept()).toHaveFocus();
  });

  it('offers to reconnect, and says what ended, when the session ended during the acceptance', async () => {
    const onReconnect = vi.fn();
    const ended = Object.assign(new Error('HTTP Error 401'), { status: 401 });
    setup({ evaluation: NONE }, {}, { onAcknowledgeEvaluation: vi.fn().mockRejectedValue(ended), onReconnect });
    await act(async () => { fireEvent.click(accept()); });
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent(SESSION_ENDED);
    fireEvent.click(within(alert).getByRole('button', { name: 'Reconnect and resume' }));
    expect(onReconnect).toHaveBeenCalledTimes(1);
  });

  it('follows the evaluation it is given when that changes, as when the shell reads the approval again', () => {
    const { rerender } = setup({ evaluation: OK });
    expect(screen.queryByRole('button', { name: 'I accept this evaluation result' })).toBeNull();
    expectActions(true);
    rerender({ evaluation: NONE });
    expect(screen.getByText('Not evaluated')).toBeVisible();
    expect(accept()).toBeEnabled();
    expectActions(true);
    rerender({ evaluation: STALE });
    expect(screen.getByText('The model changed since the last evaluation')).toBeVisible();
    expect(accept()).toBeEnabled();
    expectActions(true);
    rerender({ evaluation: OK });
    expect(screen.queryByRole('button', { name: 'I accept this evaluation result' })).toBeNull();
    expectActions(true);
  });

  it('shows the rest of the approval as it was', () => {
    setup({ evaluation: OK });
    expect(screen.getByRole('heading', { name: 'Final approval – Copilot readiness' })).toBeVisible();
    expect(screen.getByText('Every check has a result and every item that needs action is marked done.')).toBeVisible();
    expect(screen.getByRole('link', { name: 'Open model settings to verify' })).toHaveAttribute('rel', 'noopener noreferrer');
    // Both links of the panel lead to the settings page of the model (where the two settings are), not to its model page.
    for (const link of screen.getAllByRole('link', { name: /^Open model settings/ })) expect(link).toHaveAttribute('href', COPILOT_SETTINGS_URL);
  });
});

describe('the final approval with the readiness', () => {
  const tier = (name: string, over: Record<string, unknown> = {}) => ({ tier: name, total: 2, applicable: 2, passed: 2, warned: 0, failed: 0, notAssessed: 0, points: 10, max: 10, ...over });
  const readiness = (over: Record<string, unknown> = {}) => ({
    verdict: 'conditional', score: 74, band: 'medium',
    tiers: { showstopper: tier('showstopper', { points: 45, max: 45 }), important: tier('important', { max: 15 }), nice: tier('nice', { max: 5 }) },
    evaluation: { state: 'ok', score: 0.86, counted: true, points: 30.1, max: 35 },
    showstoppers: [], blocking: [], confirmed: [], missing: 0, errored: 0, caveats: [], ...over,
  });

  it('says what the readiness is, in place of asking for every item to be marked done', () => {
    setup({ evaluation: OK, actionable: 12, done: 0, pendingItems: ['i02', 'i03'], readiness: readiness() });
    expect(screen.getByText(/Every check has a result and no showstopper fails\./)).toBeVisible();
    expect(screen.getByText('74 % (medium), can be enabled, with caveats.')).toBeVisible();
    expect(screen.getByText(/The other open items only lower the score; none of them stops you\./)).toBeVisible();
    expect(screen.queryByText(/The score is low/)).toBeNull();
    expect(screen.queryByText('Every check has a result and every item that needs action is marked done.')).toBeNull();
    expectActions(true);
  });

  it('says that the score is low, and to read the caveats first, when nothing stops the approval but the readiness is low', () => {
    setup({ evaluation: OK, readiness: readiness({ score: 32, band: 'low' }) });
    expect(screen.getByText('32 % (low), can be enabled, with caveats.')).toBeVisible();
    expect(screen.getByText(/The score is low, so read the caveats on the Review page before you continue\./)).toBeVisible();
    expect(screen.getByText(/The other open items only lower the score; none of them stops you\./)).toBeVisible();
    expectActions(true);
  });

  it('says the score in the points the card shows while no evaluation counts: out of 50, from the checks alone', () => {
    setup({ evaluation: OK, readiness: readiness({ score: 37, band: 'medium', checksOnly: true, checksMax: 50, evaluation: { state: 'none', counted: false, points: 0, max: 50 } }) });
    expect(screen.getByText('37 of 50 from the checks alone (medium), can be enabled, with caveats.')).toBeVisible();
    expect(screen.queryByText(/37 %/)).toBeNull();
  });

  it('shows the reasons of the server, which name the showstoppers that fail, as advice that never holds the approval', () => {
    setup({ ready: false, reasons: ['1 showstopper still fails (i01). Fix it, or mark it done once you have checked it yourself.'], evaluation: OK, readiness: readiness({ verdict: 'blocked', blocking: ['i01'] }) });
    expect(screen.getByText(/Worth knowing before you approve \(none of this stops you/)).toBeVisible();
    expect(screen.getByText(/1 showstopper still fails \(i01\)/)).toBeVisible();
    expect(screen.queryByText('Final approval is not available yet:')).toBeNull();
    expectActions(true);
  });

  it('only informs about a showstopper that still fails and was marked done or kept as it is, not about the other items that were ticked', () => {
    setup({
      evaluation: OK, readiness: readiness({ confirmed: ['i01', 'i17'] }),
      unverified: [{ itemId: 'i01', status: 'fail', decision: 'done' }, { itemId: 'i17', status: 'fail', decision: 'kept' }, { itemId: 'i02', status: 'warn', decision: 'kept' }],
    });
    expect(screen.getByText(/These showstoppers still report a problem, and you marked them done or kept them as they are \(this does not stop you\):/)).toBeVisible();
    expect(screen.getByText('i01: i01 (fail, marked done, not re-verified)')).toBeVisible();
    expect(screen.getByText('i17: i17 (fail, kept as it is)')).toBeVisible();
    expect(screen.queryByText(/i02: i02/)).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
    expectActions(true);
  });

  it('shows nothing when the only items that were ticked and still report a problem are not showstoppers', () => {
    setup({ evaluation: OK, unverified: [{ itemId: 'i02', status: 'warn', decision: 'done' }], readiness: readiness() });
    expect(screen.queryByText(/still report a problem/)).toBeNull();
    expectActions(true);
  });

  it('informs about every ticked item when the server reports no readiness, without a checkbox', () => {
    setup({ evaluation: OK, unverified: [{ itemId: 'i02', status: 'warn', decision: 'done' }] });
    expect(screen.getByText(/These items are marked done, but their latest automated check still reports a problem \(this does not stop you\):/)).toBeVisible();
    expect(screen.queryByRole('checkbox')).toBeNull();
    expectActions(true);
  });
});

import { describe, expect, it } from 'vitest';
import { CAPACITY_LIMIT_TEXT } from '@/capacity';
import {
  approvalFrom, authSettingsFrom, byImpact, carryEvaluation, checkTitle, dataAgentUrlOf, dataStateFrom, draftFrom, earlierRunsFrom, EVERY_KIND, evaluationChip, evaluationFrom, evaluationLabel, evaluationStatus, findingsFrom, fixFrom, functionOutput, groundingFrom, holdsNoData, httpsLink,
  isRoute, keptAfterFailedRerun, lastRunFailed, listingFrom, MAX_EARLIER_REVIEWS, message, modelUrlOf, NEEDS_QUESTIONS, percentText, planBatches, planSection, readinessTitle, RERUN_FAILED_MARK, ROUTES, scopeFrom, scoreText, sectionsFrom, signoffsFrom, tierOf,
  type Readiness,
} from '@/review-data';

const setting = (state = 'not_requested', extra: Record<string, unknown> = {}) => ({ state, ...extra });
const approval = (overrides: Record<string, unknown> = {}) => ({
  ready: true, reasons: [], actionable: 2, done: 2, pendingItems: [], unverified: [{ itemId: 'i01', status: 'warn' }],
  settingsUrl: 'https://app.fabric.microsoft.com/groups/ws/datasets/model/details?experience=power-bi',
  copilotSettingsUrl: 'https://app.fabric.microsoft.com/groups/ws/settings/datasets/model?experience=power-bi',
  settings: { approvedForCopilot: setting(), copilotMcpAccess: setting('requested', { method: 'api', at: '2026-10-31T12:00:00.000Z', message: 'Accepted.' }) },
  ...overrides,
});
const auth = (overrides: Record<string, unknown> = {}) => ({
  clientId: 'client', tenantId: 'tenant', authority: 'https://login.microsoftonline.com/tenant',
  scopes: ['https://analysis.windows.net/powerbi/api/Workspace.Read.All'], dataAgentScopes: [], approvalScopes: [], ...overrides,
});

describe('server data decoding', () => {
  it('decodes decoded and JSON-encoded function outputs alike', () => {
    expect(functionOutput({ a: 1 })).toEqual({ a: 1 });
    expect(functionOutput('{"a":1}')).toEqual({ a: 1 });
  });

  it('reads the reviews of other models that the server offers, leaving out what is not a review and keeping the list short', () => {
    const entry = (id: string, extra: Record<string, unknown> = {}) => ({ id, displayName: `Model ${id}`, modelUrl: `https://app.powerbi.com/groups/w/modeling/${id}`, dataAgentUrl: '', agentModel: 'm', status: 'complete', ...extra });
    expect(earlierRunsFrom(undefined)).toEqual([]);
    expect(earlierRunsFrom('nope')).toEqual([]);
    expect(earlierRunsFrom({ id: 'x' })).toEqual([]);
    expect(earlierRunsFrom([entry('a', { createdAt: '2026-11-01T09:12:00.000Z' }), null, 5, 'x', { id: 'b' }, { displayName: 'No id' }, entry('a'), entry('c', { status: 'partial' })])).toEqual([
      { id: 'a', displayName: 'Model a', modelUrl: 'https://app.powerbi.com/groups/w/modeling/a', dataAgentUrl: '', agentModel: 'm', status: 'complete', createdAt: '2026-11-01T09:12:00.000Z' },
      { id: 'c', displayName: 'Model c', modelUrl: 'https://app.powerbi.com/groups/w/modeling/c', dataAgentUrl: '', agentModel: 'm', status: 'partial' },
    ]);
    expect(earlierRunsFrom(Array.from({ length: 20 }, (_, index) => entry(`r${index}`)))).toHaveLength(MAX_EARLIER_REVIEWS);
  });

  it('decodes the approval contract, keeping optional setting fields only when present', () => {
    expect(approvalFrom(approval())).toEqual({
      ready: true, reasons: [], actionable: 2, done: 2, kept: 0, pendingItems: [], unverified: [{ itemId: 'i01', status: 'warn', decision: 'done' }],
      settingsUrl: 'https://app.fabric.microsoft.com/groups/ws/datasets/model/details?experience=power-bi',
      copilotSettingsUrl: 'https://app.fabric.microsoft.com/groups/ws/settings/datasets/model?experience=power-bi',
      settings: {
        approvedForCopilot: { state: 'not_requested' },
        copilotMcpAccess: { state: 'requested', method: 'api', at: '2026-10-31T12:00:00.000Z', message: 'Accepted.' },
      },
    });
  });

  it('reads which items were kept as they are, and treats a server that does not say as one where none was', () => {
    const decided = approvalFrom(approval({ kept: 1, unverified: [{ itemId: 'i01', status: 'fail', decision: 'kept' }, { itemId: 'i02', status: 'warn', decision: 'done' }] }));
    expect([decided.kept, decided.unverified]).toEqual([1, [{ itemId: 'i01', status: 'fail', decision: 'kept' }, { itemId: 'i02', status: 'warn', decision: 'done' }]]);
    expect(approvalFrom(approval({ kept: -1 })).kept).toBe(0);
    expect(approvalFrom(approval({ unverified: [{ itemId: 'i01', status: 'warn', decision: 'maybe' }] })).unverified[0].decision).toBe('done');
  });

  it('rejects an approval that does not follow the contract', () => {
    expect(() => approvalFrom(approval({ settings: { approvedForCopilot: setting('verified'), copilotMcpAccess: setting() } }))).toThrow(/invalid approval state/);
    expect(() => approvalFrom(approval({ done: -1 }))).toThrow(/invalid count/);
    expect(() => approvalFrom(approval({ actionable: 1.5 }))).toThrow(/invalid count/);
    expect(() => approvalFrom(approval({ settings: {} }))).toThrow(/invalid response/);
    expect(() => approvalFrom(approval({ reasons: 'none' }))).toThrow(/invalid collection/);
    expect(() => approvalFrom(null)).toThrow(/invalid response/);
  });

  it.each(['javascript:alert(1)', 'http://app.fabric.microsoft.com/groups', 'data:text/html,hi', 'not a url', '', 42])(
    'never keeps %s as a model settings link', (value) => {
      expect(approvalFrom(approval({ settingsUrl: value })).settingsUrl).toBe('');
      expect(approvalFrom(approval({ copilotSettingsUrl: value })).copilotSettingsUrl).toBe('');
    },
  );

  it('decodes sign-offs and treats a missing map as empty', () => {
    expect(signoffsFrom(undefined)).toEqual({});
    expect(signoffsFrom(null)).toEqual({});
    expect(signoffsFrom({ i01: { done: true, updatedAt: '2026-10-31T12:00:00.000Z' }, i02: { done: 'yes' }, i03: { done: true, decision: 'kept', updatedAt: '2026-10-31T12:00:00.000Z' } }))
      .toEqual({
        i01: { done: true, decision: 'done', updatedAt: '2026-10-31T12:00:00.000Z' }, i02: { done: false, decision: 'done', updatedAt: '' },
        i03: { done: true, decision: 'kept', updatedAt: '2026-10-31T12:00:00.000Z' },
      });
    expect(() => signoffsFrom({ i01: 'done' })).toThrow(/invalid response/);
  });

  it('decodes picker lists and rejects malformed ones', () => {
    expect(listingFrom({ items: [{ id: 'a', name: 'Alpha' }], truncated: true })).toEqual({ items: [{ id: 'a', name: 'Alpha' }], truncated: true });
    expect(listingFrom({ items: [] })).toEqual({ items: [], truncated: false });
    expect(() => listingFrom({ items: [{ id: 'a' }] })).toThrow(/invalid text field/);
    expect(() => listingFrom({})).toThrow(/invalid collection/);
  });

  it('treats a missing sign-in registration as not configured and rejects an incomplete one', () => {
    expect(authSettingsFrom(null)).toBeNull();
    expect(authSettingsFrom(undefined)).toBeNull();
    expect(authSettingsFrom(auth())).toEqual(auth());
    expect(() => authSettingsFrom(auth({ scopes: [] }))).toThrow(/incomplete Microsoft sign-in configuration/);
    expect(() => authSettingsFrom(auth({ clientId: ' ' }))).toThrow(/incomplete Microsoft sign-in configuration/);
    expect(() => authSettingsFrom(auth({ authority: 'http://login.example.com/tenant' }))).toThrow(/incomplete Microsoft sign-in configuration/);
    expect(() => authSettingsFrom(auth({ scopes: 'all' }))).toThrow(/invalid collection/);
  });

  it('builds canonical portal URLs from the pickers and uses the model workspace for a Data Agent by default', () => {
    const workspace = { id: 'ws-1', name: 'Finance' };
    expect(modelUrlOf({})).toBe('');
    expect(modelUrlOf({ workspace })).toBe('');
    expect(modelUrlOf({ workspace, model: { id: 'm-1', name: 'Sales' } })).toBe('https://app.fabric.microsoft.com/groups/ws-1/semanticmodels/m-1');
    expect(dataAgentUrlOf({ workspace })).toBe('');
    expect(dataAgentUrlOf({ workspace, agent: { id: 'a-1', name: 'Agent' } })).toBe('https://app.fabric.microsoft.com/groups/ws-1/dataagents/a-1');
    expect(dataAgentUrlOf({ workspace, agentWorkspace: { id: 'ws-2', name: 'Ops' }, agent: { id: 'a-1', name: 'Agent' } }))
      .toBe('https://app.fabric.microsoft.com/groups/ws-2/dataagents/a-1');
    expect(modelUrlOf({ workspace: { id: 'a/b', name: 'x' }, model: { id: '?c', name: 'y' } })).toBe('https://app.fabric.microsoft.com/groups/a%2Fb/semanticmodels/%3Fc');
  });

  it('drops the plumbing prefix of an error message, and nothing else', () => {
    expect(message(new Error('UserThrown: The Fabric capacity that hosts this model is paused.'))).toBe('The Fabric capacity that hosts this model is paused.');
    expect(message(new Error('UserThrown:Sign in again: expired.'))).toBe('Sign in again: expired.');
    expect(message(new Error('Function invocation failed: UserThrown: kept as is'))).toBe('Function invocation failed: UserThrown: kept as is');
    expect(message(new Error('A plain failure'))).toBe('A plain failure');
    expect(message('not an error')).toBe('Unexpected operation failure.');
  });

  it('says in plain words that the session ended instead of showing the bare HTTP error', () => {
    expect(message(new Error('HTTP Error 401'))).toBe('Your Fabric session ended, so the app could not continue.');
    expect(message(Object.assign(new Error('Authentication required'), { status: 401 }))).toBe('Your Fabric session ended, so the app could not continue.');
    expect(message(new Error('HTTP Error 500'))).toBe('HTTP Error 500');
  });

  it("puts the app's words on Fabric's own report that its capacity is over its limits, and leaves a text that already has them as it is", () => {
    expect(message(new Error("UserThrown: Unable to complete the action because your organization's Fabric compute capacity has exceeded its limits. Try again later."))).toBe(CAPACITY_LIMIT_TEXT);
    expect(message(new Error('The workload failed: CapacityLimitExceeded'))).toBe(CAPACITY_LIMIT_TEXT);
    expect(message(new Error(`Fabric refused the queries of i01, so the run stopped there. ${CAPACITY_LIMIT_TEXT} Everything saved so far is kept.`)))
      .toBe(`Fabric refused the queries of i01, so the run stopped there. ${CAPACITY_LIMIT_TEXT} Everything saved so far is kept.`);
    expect(message(new Error('The Fabric capacity that hosts this model is paused.'))).toBe('The Fabric capacity that hosts this model is paused.');
  });

  it('keeps the heavy flag of a check only when the server set it', () => {
    const [section] = sectionsFrom([{ id: 's1', title: 'Model', scope: 'model', items: [
      { id: 'i01', text: 'Light', critical: false }, { id: 'i02', text: 'Heavy', critical: true, heavy: true }, { id: 'i03', text: 'Not really', critical: false, heavy: 'yes' },
    ] }]);
    expect(section.items).toEqual([
      { id: 'i01', text: 'Light', critical: false }, { id: 'i02', text: 'Heavy', critical: true, heavy: true }, { id: 'i03', text: 'Not really', critical: false },
    ]);
  });

  it('plans cheap checks first in shared groups, then each heavy check on its own, keeping the checklist order within each kind', () => {
    const item = (id: string, heavy = false) => ({ id, text: id, critical: false, ...(heavy ? { heavy: true } : {}) });
    const ids = (batches: { id: string }[][]) => batches.map((batch) => batch.map((entry) => entry.id));
    expect(ids(planBatches([item('i01'), item('i02', true), item('i03'), item('i04'), item('i05', true), item('i06'), item('i07')], 3)))
      .toEqual([['i01', 'i03', 'i04'], ['i06', 'i07'], ['i02'], ['i05']]);
    expect(ids(planBatches([item('i01'), item('i02'), item('i03')], 1))).toEqual([['i01'], ['i02'], ['i03']]);
    expect(ids(planBatches([item('i01', true), item('i02', true)], 3))).toEqual([['i01'], ['i02']]);
    expect(planBatches([], 3)).toEqual([]);
  });

  it('plans a section: i70 first and alone, failed checks one per step when the run is a retry or holds nothing else, the rest in shared steps', () => {
    const item = (id: string, heavy = false) => ({ id, text: id, critical: false, ...(heavy ? { heavy: true } : {}) });
    const ids = (batches: { id: string }[][]) => batches.map((batch) => batch.map((entry) => entry.id));
    const items = [item('i70'), item('i71'), item('i72'), item('i73'), item('i74', true)];
    const failed = new Set(['i71', 'i72']);
    const failedBefore = (id: string) => failed.has(id);
    // An ordinary run: everything shares steps, whatever failed before.
    expect(ids(planSection(items, { failedBefore, retrying: false, onlyFailed: false }).batches)).toEqual([['i70'], ['i71', 'i72', 'i73'], ['i74']]);
    // A retry on request: the checks that failed run one per step, and what never ran (the checks that waited for i70) still shares steps.
    const retry = planSection(items, { failedBefore, retrying: true, onlyFailed: false });
    expect(ids(retry.batches)).toEqual([['i70'], ['i71'], ['i72'], ['i73'], ['i74']]);
    expect([...retry.alone].sort()).toEqual(['i71', 'i72']);
    // A run that holds nothing but failed checks does the same without being asked.
    expect(ids(planSection([item('i01'), item('i02'), item('i03')], { failedBefore: () => true, retrying: false, onlyFailed: true }).batches)).toEqual([['i01'], ['i02'], ['i03']]);
    // The checks that never ran are shared in threes, after the ones that run alone.
    const mixed = planSection([item('i01'), item('i02'), item('i03'), item('i04'), item('i05')], { failedBefore: (id) => id === 'i02', retrying: true, onlyFailed: false });
    expect(ids(mixed.batches)).toEqual([['i02'], ['i01', 'i03', 'i04'], ['i05']]);
    expect(planSection([], { failedBefore, retrying: true, onlyFailed: false }).batches).toEqual([]);
  });

  it('drops the warning sign the checklist source puts in front of a critical check, and nothing else', () => {
    expect(checkTitle('\u26A0\uFE0F Is the model a star schema?')).toBe('Is the model a star schema?');
    expect(checkTitle('\u26A0 Are relationships defined?')).toBe('Are relationships defined?');
    expect(checkTitle('  \u26A0\uFE0F  \u26A0\uFE0F Spaced out')).toBe('Spaced out');
    expect(checkTitle('Is a \u26A0\uFE0F inside kept?')).toBe('Is a \u26A0\uFE0F inside kept?');
    expect(checkTitle('A plain check')).toBe('A plain check');
  });
});

const rawFinding = (overrides: Record<string, unknown> = {}) => ({
  itemId: 'i01', status: 'warn', headline: 'Headline', evidence: 'Evidence', recommendation: 'Recommendation', fixable: true, ...overrides,
});

describe('a check whose latest run did not finish', () => {
  const [kept] = findingsFrom([rawFinding({ status: 'fail', evidence: `${RERUN_FAILED_MARK} (2026-11-10 21:12 UTC):** ran out of time. The result below is from an earlier run on this model.\n- **Column:** A[ID]` })]);
  const [plain] = findingsFrom([rawFinding()]);
  const [failed] = findingsFrom([rawFinding({ status: 'error', evidence: '- **Reason:** ran out of time' })]);

  it('is told by the note the server puts in front of the earlier result, and only when there is an earlier result', () => {
    expect(keptAfterFailedRerun(kept)).toBe(true);
    expect(keptAfterFailedRerun(plain)).toBe(false);
    expect(keptAfterFailedRerun(failed)).toBe(false);
    expect(keptAfterFailedRerun({ ...plain, evidence: `The agent wrote: ${RERUN_FAILED_MARK}` })).toBe(false);
    expect(keptAfterFailedRerun({ ...failed, evidence: `${RERUN_FAILED_MARK} (2026-11-10 21:12 UTC):** a note over an error is no kept result` })).toBe(false);
  });

  it('has to be run again whether it has no result or only the earlier one', () => {
    expect([kept, failed, plain].map(lastRunFailed)).toEqual([true, true, false]);
  });

  it('knows which checks cannot run before the validation questions exist', () => {
    expect(['i70', 'i71', 'i75', 'i76', 'i06'].map((id) => NEEDS_QUESTIONS.test(id))).toEqual([false, true, true, false, false]);
  });
});

describe('findings with a route', () => {
  it('keeps a known route and the draftable flag of a finding that asks for action', () => {
    expect(findingsFrom([rawFinding({ route: 'user-config', draftable: true, fixable: false })])).toEqual([
      { itemId: 'i01', status: 'warn', headline: 'Headline', evidence: 'Evidence', recommendation: 'Recommendation', fixable: false, route: 'user-config', draftable: true },
    ]);
  });

  it.each(ROUTES)('accepts the route %s', (route) => {
    expect(findingsFrom([rawFinding({ route })])[0].route).toBe(route);
    expect(isRoute(route)).toBe(true);
  });

  it('leaves the finding as it was when the server sends no route, a null route, or draftable that is not true', () => {
    const [plain] = findingsFrom([rawFinding()]);
    expect(plain).not.toHaveProperty('route');
    expect(plain).not.toHaveProperty('draftable');
    expect(findingsFrom([rawFinding({ route: null, draftable: false })])[0]).toEqual(plain);
    expect(findingsFrom([rawFinding({ draftable: 'yes' })])[0]).not.toHaveProperty('draftable');
  });

  it.each(['elsewhere', '', 'Process', 7, true, {}])('rejects %j as a route', (route) => {
    expect(() => findingsFrom([rawFinding({ route })])).toThrow('The server returned an invalid finding route.');
    expect(isRoute(route)).toBe(false);
  });

  it('still rejects an unknown status before it looks at the route', () => {
    expect(() => findingsFrom([rawFinding({ status: 'great', route: 'process' })])).toThrow(/invalid finding status/);
  });
});

const rawDraft = (overrides: Record<string, unknown> = {}) => ({
  target: 'AI instructions', title: 'Time periods', text: 'Fiscal year starts in July.', steps: ['Open Prep data for AI.', 'Paste the text.'], warnings: ['Check the dates first.'], ...overrides,
});

describe('drafts and fix previews', () => {
  it('decodes a draft', () => {
    expect(draftFrom(rawDraft())).toEqual(rawDraft());
  });

  it('treats missing warnings as none, and keeps the other fields strict', () => {
    expect(draftFrom(rawDraft({ warnings: undefined })).warnings).toEqual([]);
    expect(draftFrom(rawDraft({ warnings: null })).warnings).toEqual([]);
    expect(() => draftFrom(rawDraft({ steps: 'Paste it.' }))).toThrow(/invalid collection/);
    expect(() => draftFrom(rawDraft({ title: 4 }))).toThrow(/invalid text field/);
    expect(() => draftFrom(rawDraft({ target: undefined }))).toThrow(/invalid text field/);
    expect(() => draftFrom('text')).toThrow(/invalid response/);
  });

  it('cuts what is only displayed to a sensible length but never the text that is pasted', () => {
    const draft = draftFrom(rawDraft({
      target: 'T'.repeat(300), title: 'H'.repeat(900), steps: Array.from({ length: 14 }, (_, index) => `${index}${'s'.repeat(900)}`), warnings: Array.from({ length: 14 }, () => 'w'.repeat(900)),
    }));
    expect(draft.target).toHaveLength(80);
    expect(draft.title).toHaveLength(200);
    expect(draft.steps).toHaveLength(10);
    expect(draft.steps.every((step) => step.length === 500)).toBe(true);
    expect(draft.warnings).toHaveLength(10);
    const text = 'x'.repeat(20_000);
    expect(draftFrom(rawDraft({ text })).text).toBe(text);
    expect(() => draftFrom(rawDraft({ text: `${text}x` }))).toThrow('The server returned a draft that is too long to show.');
  });

  it('refuses a draft with nothing to paste', () => {
    expect(() => draftFrom(rawDraft({ text: '' }))).toThrow('The server returned an empty draft.');
    expect(() => draftFrom(rawDraft({ text: ' \n\t ' }))).toThrow('The server returned an empty draft.');
  });

  const rawFix = (overrides: Record<string, unknown> = {}) => ({
    summary: 'Proposed edit', warnings: ['Review it'], noFix: '', html: '<p>Diff</p>', ...overrides,
  });

  it('keeps the shape of a fix preview that has no draft', () => {
    expect(fixFrom(rawFix())).toEqual(rawFix());
    expect(fixFrom(rawFix({ draft: null }))).toEqual(rawFix());
    expect(() => fixFrom(rawFix({ html: undefined }))).toThrow(/invalid text field/);
    expect(() => fixFrom(rawFix({ warnings: 'x' }))).toThrow(/invalid collection/);
    expect(() => fixFrom(null)).toThrow(/invalid response/);
  });

  it('leaves out the patch and the ZIP that an older server sends: a change is exported from the Improve page only', () => {
    expect(fixFrom(rawFix({ patch: 'diff --git a/x b/x', zip: 'UEs=' }))).toEqual(rawFix());
  });

  it('reads whether the model holds data, and nothing that is not a data state', () => {
    expect(dataStateFrom({ state: 'unprocessed', table: ' Sales ', checkedAt: '2026-12-04T18:00:00.000Z', detail: 'x' })).toEqual({ state: 'unprocessed', table: 'Sales', checkedAt: '2026-12-04T18:00:00.000Z' });
    expect(dataStateFrom({ state: 'ok', checkedAt: 'x', table: '' })).toEqual({ state: 'ok', checkedAt: 'x' });
    for (const value of [undefined, null, 'unprocessed', [], { state: 'gone', checkedAt: 'x' }, { state: 'ok' }]) expect(dataStateFrom(value), JSON.stringify(value)).toBeUndefined();
    expect([holdsNoData({ state: 'unprocessed', checkedAt: '' }), holdsNoData({ state: 'empty', checkedAt: '' }), holdsNoData({ state: 'ok', checkedAt: '' }), holdsNoData({ state: 'unknown', checkedAt: '' }), holdsNoData(undefined)])
      .toEqual([true, true, false, false, false]);
    // A model whose dimensions hold rows and whose fact tables hold none: the notice names the fact tables.
    expect(dataStateFrom({ state: 'empty', checkedAt: 'x', detail: 'The fact tables hold no rows: Sales, Returns' })).toEqual({ state: 'empty', checkedAt: 'x', facts: 'Sales, Returns' });
    expect(dataStateFrom({ state: 'empty', checkedAt: 'x', detail: 'something else' })).toEqual({ state: 'empty', checkedAt: 'x' });
  });

  it('gives a draft no diff, whether or not the server sent one', () => {
    const fix = fixFrom({ summary: 'Time periods', warnings: [], noFix: '', draft: rawDraft() });
    expect(fix).toEqual({ summary: 'Time periods', warnings: [], noFix: '', html: '', draft: rawDraft() });
    expect(fixFrom(rawFix({ draft: rawDraft() }))).toEqual({ ...rawFix(), html: '', draft: rawDraft() });
  });

  it('refuses a fix preview whose draft cannot be read', () => {
    expect(() => fixFrom(rawFix({ draft: { target: 'AI instructions' } }))).toThrow(/invalid text field/);
    expect(() => fixFrom(rawFix({ draft: 'paste this' }))).toThrow(/invalid response/);
  });

  const GROUNDING = { fixes: 'This check asks for descriptions. The proposal adds or changes 4 of them.', limit: 'Hiding a column does not remove it.' };

  it('reads how a proposal answers the check: why it is a fix and what it does not do, which may be nothing', () => {
    expect(groundingFrom(GROUNDING)).toEqual(GROUNDING);
    expect(groundingFrom({ fixes: GROUNDING.fixes, limit: '' })).toEqual({ fixes: GROUNDING.fixes, limit: '' });
    expect(groundingFrom({ fixes: GROUNDING.fixes })).toEqual({ fixes: GROUNDING.fixes, limit: '' });
    expect(groundingFrom({ fixes: GROUNDING.fixes, limit: null })).toEqual({ fixes: GROUNDING.fixes, limit: '' });
    expect(groundingFrom({ fixes: '', limit: GROUNDING.limit })).toEqual({ fixes: '', limit: GROUNDING.limit });
  });

  it('cuts each text of it to 600 characters, and leaves out what it cannot trust, never failing for it', () => {
    const cut = groundingFrom({ fixes: 'f'.repeat(900), limit: 'l'.repeat(900) })!;
    expect([cut.fixes.length, cut.limit.length]).toEqual([600, 600]);
    expect(cut.fixes.endsWith('…')).toBe(true);
    expect(groundingFrom({ fixes: 'f'.repeat(600), limit: 'l'.repeat(600) })).toEqual({ fixes: 'f'.repeat(600), limit: 'l'.repeat(600) });
    for (const malformed of [undefined, null, 'text', 7, true, [], [GROUNDING], {}, { limit: 'x' }, { fixes: 5, limit: 'x' }, { fixes: 'x', limit: 5 }, { fixes: '', limit: '' }, { fixes: ' \n', limit: ' ' }]) {
      expect(groundingFrom(malformed), JSON.stringify(malformed)).toBeUndefined();
    }
  });

  it('keeps the grounding of a fix preview, and a malformed one does not fail the preview', () => {
    expect(fixFrom(rawFix({ grounding: GROUNDING }))).toEqual(rawFix({ grounding: GROUNDING }));
    expect(fixFrom(rawFix())).not.toHaveProperty('grounding');
    expect(fixFrom(rawFix({ grounding: 'text' }))).toEqual(rawFix());
    expect(fixFrom(rawFix({ grounding: { fixes: 5 } }))).toEqual(rawFix());
  });
});

const rawGate = (overrides: Record<string, unknown> = {}) => ({
  state: 'ok', score: 0.86, threshold: 0.8, runId: 'eval-run-1', finishedAt: '2026-11-10T09:30:00.000Z', ackRequired: false, acknowledged: false, ...overrides,
});

describe('the evaluation gate', () => {
  it('decodes every state', () => {
    expect(evaluationFrom(rawGate())).toEqual(rawGate());
    expect(evaluationFrom(rawGate({ state: 'low', score: 0.62, ackRequired: true }))).toMatchObject({ state: 'low', score: 0.62, ackRequired: true, acknowledged: false });
    expect(evaluationFrom(rawGate({ state: 'stale', ackRequired: true, acknowledged: true }))).toMatchObject({ state: 'stale', acknowledged: true });
    expect(evaluationFrom({ state: 'none', threshold: 0.8, ackRequired: true, acknowledged: false })).toEqual({ state: 'none', threshold: 0.8, ackRequired: true, acknowledged: false });
  });

  it('keeps the run and the time only when the server sent them, and the score only when there is one', () => {
    const gate = evaluationFrom(rawGate({ score: null, runId: '', finishedAt: 5 }));
    expect(gate).not.toHaveProperty('score');
    expect(gate).not.toHaveProperty('runId');
    expect(gate).not.toHaveProperty('finishedAt');
    expect(evaluationFrom(rawGate({ runId: null }))).not.toHaveProperty('runId');
  });

  it.each([
    ['an unknown state', { state: 'fine' }, /invalid evaluation state/],
    ['a missing state', { state: undefined }, /invalid evaluation state/],
    ['a score above 1', { score: 1.2 }, /invalid evaluation score/],
    ['a negative score', { score: -0.1 }, /invalid evaluation score/],
    ['a score that is text', { score: '0.5' }, /invalid evaluation score/],
    ['a score that is not a number', { score: Number.NaN }, /invalid evaluation score/],
    ['a missing threshold', { threshold: undefined }, /invalid evaluation threshold/],
    ['a threshold above 1', { threshold: 80 }, /invalid evaluation threshold/],
    ['a run id that is not text', { runId: 12 }, /invalid evaluation run/],
    ['a missing acknowledgment flag', { acknowledged: undefined }, /invalid evaluation flag/],
    ['a flag that is text', { ackRequired: 'true' }, /invalid evaluation flag/],
  ])('rejects %s', (_name, overrides, error) => {
    expect(() => evaluationFrom(rawGate(overrides))).toThrow(error);
  });

  it('is rejected, not ignored, when the approval carries one that cannot be read', () => {
    expect(() => approvalFrom(approval({ evaluation: { state: 'fine' } }))).toThrow(/invalid evaluation state/);
    expect(() => approvalFrom(approval({ evaluation: 'ok' }))).toThrow(/invalid response/);
  });

  it('is part of the approval only when the server reports one', () => {
    expect(approvalFrom(approval())).not.toHaveProperty('evaluation');
    expect(approvalFrom(approval({ evaluation: null }))).not.toHaveProperty('evaluation');
    expect(approvalFrom(approval({ evaluation: rawGate({ state: 'low', score: 0.5, ackRequired: true }) })).evaluation).toMatchObject({ state: 'low', score: 0.5 });
  });

  it.each([[1, 'high'], [0.8, 'high'], [0.799, 'medium'], [0.6, 'medium'], [0.599, 'low'], [0, 'low']] as const)('labels a score of %s as %s', (score, label) => {
    expect(evaluationLabel(score)).toBe(label);
  });

  it.each([[0.86, undefined, '86 %'], [0.5, undefined, '50 %'], [1, 0.8, '100 %'], [0.62, 0.8, '62 %'], [0.8, 0.8, '80 %'], [0.7996, 0.8, '79.9 %'], [0.7999999, 0.8, '79.9 %'], [0.796, 0.8, '79.6 %'], [0.795, 0.8, '79.5 %'], [0.7949, 0.8, '79 %']] as const)(
    'writes a score of %s against a threshold of %s as "%s"', (score, threshold, text) => {
      expect(percentText(score, threshold)).toBe(text);
    },
  );

  const gate = (overrides: Record<string, unknown> = {}) => evaluationFrom(rawGate(overrides));
  it.each([
    [{ state: 'ok', score: 0.86 }, '86 % (high) on the current model'],
    [{ state: 'ok', score: 0.7 }, '70 % (medium) on the current model'],
    [{ state: 'ok', score: null }, 'Passed on the current model'],
    [{ state: 'low', score: 0.62 }, '62 %, below the 80 % threshold'],
    [{ state: 'low', score: null }, 'Below the 80 % threshold'],
    [{ state: 'stale' }, 'The model changed since the last evaluation'],
    [{ state: 'none', score: null }, 'Not evaluated'],
  ])('says %j as "%s"', (overrides, text) => {
    expect(evaluationStatus(gate(overrides))).toBe(text);
  });

  it.each([
    [{ state: 'none', score: null }, { text: 'Not run', tone: 'none' }],
    [{ state: 'none', score: 0.9 }, { text: 'Not run', tone: 'none' }],
    [{ state: 'ok', score: 0.86 }, { text: '86 %', tone: 'good' }],
    [{ state: 'low', score: 0.7 }, { text: '70 %', tone: 'fair' }],
    [{ state: 'low', score: 0.4 }, { text: '40 %', tone: 'poor' }],
    [{ state: 'stale', score: 0.86 }, { text: '86 % · out of date', tone: 'old' }],
    [{ state: 'ok', score: null }, { text: 'Not run', tone: 'none' }],
  ])('shows %j on the Evaluate tab as %j', (overrides, expected) => {
    expect(evaluationChip(gate(overrides))).toMatchObject(expected);
  });

  it('describes the chip in words, and shows nothing when the server reports no evaluation', () => {
    expect(evaluationChip(undefined)).toBeUndefined();
    expect(evaluationChip(gate({ state: 'ok', score: 0.86 }))?.description).toBe('Latest evaluation: 86 %, high confidence.');
    expect(evaluationChip(gate({ state: 'low', score: 0.7 }))?.description).toBe('Latest evaluation: 70 %, medium confidence, below the 80 % threshold.');
    expect(evaluationChip(gate({ state: 'stale', score: 0.86 }))?.description).toBe('The latest evaluation scored 86 %, but the model changed since.');
    expect(evaluationChip(gate({ state: 'none', score: null }))?.description).toBe('No evaluation has been run on this model yet.');
  });
});

describe('links', () => {
  it('keeps only https links', () => {
    expect(httpsLink('https://app.fabric.microsoft.com/groups/a')).toBe('https://app.fabric.microsoft.com/groups/a');
    for (const value of ['http://app.fabric.microsoft.com', 'javascript:alert(1)', 'not a url', '', undefined, 7]) expect(httpsLink(value)).toBe('');
  });
});

describe('an approval that does not mention the evaluation', () => {
  const known = approvalFrom(approval({ evaluation: rawGate({ state: 'low', score: 0.5, ackRequired: true, acknowledged: true }) }));

  it('keeps the evaluation the page already knows', () => {
    const next = approvalFrom(approval({ done: 1 }));
    expect(carryEvaluation(next, known)).toEqual({ ...next, evaluation: known.evaluation });
    expect(carryEvaluation(next, known).done).toBe(1);
  });

  it('takes the evaluation the reply brings, whatever the page knew', () => {
    const next = approvalFrom(approval({ evaluation: rawGate({ state: 'ok', score: 0.9 }) }));
    expect(carryEvaluation(next, known)).toBe(next);
  });

  it('has nothing to keep when the page knew none, or knew no approval at all', () => {
    const next = approvalFrom(approval());
    expect(carryEvaluation(next, approvalFrom(approval()))).toBe(next);
    expect(carryEvaluation(next, undefined)).toBe(next);
  });
});

describe('findings that counted what is in place', () => {
  const progress = { parts: [{ what: 'tables', done: 12, of: 13 }, { what: 'columns', done: 81, of: 83 }], percent: 95, earns: 95 };

  it('keeps what a warning or a failure counted, with how far along it is and what it earns', () => {
    const [counted] = findingsFrom([rawFinding({ progress })]);
    expect(counted.progress).toEqual(progress);
    expect(findingsFrom([rawFinding({ status: 'fail', progress: { ...progress, percent: 30.4, earns: 30.4 } })])[0].progress).toEqual({ ...progress, percent: 30, earns: 30 });
  });

  it('leaves the finding as it was when nothing was counted, and ignores anything that does not read as expected instead of stopping the page', () => {
    const [plain] = findingsFrom([rawFinding()]);
    expect(plain).not.toHaveProperty('progress');
    for (const odd of [null, 'most', [], {}, { parts: [], percent: 50, earns: 50 }, { ...progress, parts: [{ what: 'tables', done: 5, of: 4 }] },
      { ...progress, parts: [{ what: '', done: 1, of: 4 }] }, { ...progress, parts: [{ what: 'tables', done: 1.5, of: 4 }] }, { ...progress, parts: Array.from({ length: 5 }, () => ({ what: 'tables', done: 1, of: 4 })) },
      { ...progress, percent: 101 }, { ...progress, earns: -1 }, { ...progress, percent: '95' }]) {
      expect(findingsFrom([rawFinding({ progress: odd })])[0], JSON.stringify(odd)).toEqual(plain);
    }
  });
});

describe('the scope of a review, when the server tells it', () => {
  it('is read as the kinds of check that run and how many checks of each kind were left out', () => {
    expect(scopeFrom({ tiers: ['showstopper', 'important'], skipped: { nice: 18 } })).toEqual({ tiers: ['showstopper', 'important'], skipped: { nice: 18 } });
    expect(scopeFrom({ tiers: ['showstopper', 'important', 'nice'], skipped: {} })).toEqual(EVERY_KIND);
  });

  it('always runs the showstoppers, whatever the server says', () => {
    expect(scopeFrom({ tiers: [], skipped: {} }).tiers).toEqual(['showstopper']);
    expect(scopeFrom({ tiers: ['nice'], skipped: {} }).tiers).toEqual(['showstopper', 'nice']);
  });

  it('runs every kind when the server tells nothing usable, as with an older deployment', () => {
    for (const odd of [undefined, null, 'all', 3, [], {}, { tiers: 'important' }, { skipped: { nice: 2 } }]) expect(scopeFrom(odd), JSON.stringify(odd)).toEqual(EVERY_KIND);
  });

  it('ignores a count that cannot be used, and a kind it does not know', () => {
    expect(scopeFrom({ tiers: ['important', 'optional'], skipped: { nice: 2.5, important: -1, showstopper: 'many', other: 4 } })).toEqual({ tiers: ['showstopper', 'important'], skipped: {} });
    expect(scopeFrom({ tiers: ['important'], skipped: 7 }).skipped).toEqual({});
  });
});

describe('the readiness', () => {
  const rawTier = (tier: string, over: Record<string, unknown> = {}) => ({ tier, total: 4, applicable: 4, passed: 3, warned: 1, failed: 0, notAssessed: 0, points: 10.5, max: 15, ...over });
  const rawReadiness = (over: Record<string, unknown> = {}) => ({
    verdict: 'conditional', score: 74, band: 'medium',
    tiers: { showstopper: rawTier('showstopper', { max: 45, points: 45 }), important: rawTier('important'), nice: rawTier('nice', { max: 5, points: 2.5 }) },
    evaluation: { state: 'ok', score: 0.9, counted: true, points: 31.5, max: 35 },
    showstoppers: [{ itemId: 'i01', status: 'warn', state: 'warning', why: 'Because.' }],
    blocking: [], confirmed: ['i57'], missing: 0, errored: 0, caveats: ['One thing.'], ...over,
  });

  it('is read from the approval, with the score, the points of each part and the showstoppers', () => {
    const readiness = approvalFrom(approval({ readiness: rawReadiness() })).readiness;
    expect(readiness).toMatchObject({ verdict: 'conditional', score: 74, band: 'medium', blocking: [], confirmed: ['i57'], caveats: ['One thing.'] });
    expect(readiness?.cap).toBeUndefined();
    expect(approvalFrom(approval({ readiness: rawReadiness({ cap: { at: 79, reason: 'confirmed' } }) })).readiness?.cap).toEqual({ at: 79, reason: 'confirmed' });
    expect(approvalFrom(approval({ readiness: rawReadiness({ cap: { at: 79, reason: 'evaluation' } }) })).readiness?.cap).toEqual({ at: 79, reason: 'evaluation' });
    expect(readiness?.tiers.important).toEqual({ tier: 'important', total: 4, applicable: 4, passed: 3, warned: 1, failed: 0, notAssessed: 0, points: 10.5, max: 15 });
    expect(readiness?.evaluation).toEqual({ state: 'ok', score: 0.9, counted: true, points: 31.5, max: 35 });
    expect(readiness?.showstoppers).toEqual([{ itemId: 'i01', status: 'warn', state: 'warning', why: 'Because.', gain: 0 }]);
  });

  it('says what the fixes are worth and whether the model is close, and reads a server that says neither', () => {
    const blocked = approvalFrom(approval({ readiness: rawReadiness({
      verdict: 'blocked', potential: 92, close: true, showstoppers: [{ itemId: 'i57', status: 'fail', state: 'failing', why: 'Because.', gain: 7.5 }],
    }) })).readiness;
    expect([blocked?.potential, blocked?.close, blocked?.showstoppers[0].gain]).toEqual([92, true, 7.5]);
    expect(readinessTitle(blocked as Readiness)).toBe('Almost ready');
    const plain = approvalFrom(approval({ readiness: rawReadiness({ verdict: 'blocked' }) })).readiness as Readiness;
    expect([plain.potential, plain.close, plain.showstoppers[0].gain]).toEqual([undefined, undefined, 0]);
    expect(readinessTitle(plain)).toBe('Not ready yet');
    expect(readinessTitle({ verdict: 'conditional' })).toBe('Can be enabled, with caveats');
    expect(approvalFrom(approval({ readiness: rawReadiness({ close: 'yes', potential: null }) })).readiness).not.toHaveProperty('close');
  });

  it('is absent when the server does not report one, as with an older deployment', () => {
    expect(approvalFrom(approval()).readiness).toBeUndefined();
    expect(approvalFrom(approval({ readiness: null })).readiness).toBeUndefined();
  });

  it('reads the score with one decimal and what each check weighs, and leaves out what it cannot use', () => {
    const read = approvalFrom(approval({ readiness: rawReadiness({
      exact: 38.3, impact: { i01: { weight: 0.5, cost: 0.3, gain: 0 }, i57: { weight: 4.3, cost: 4.3, gain: 4.3 }, i02: { weight: -1, cost: 0, gain: 0 }, i03: 'x' },
    }) })).readiness as Readiness;
    expect(read.exact).toBe(38.3);
    expect(read.impact).toEqual({ i01: { weight: 0.5, cost: 0.3, gain: 0 }, i57: { weight: 4.3, cost: 4.3, gain: 4.3 } });
    const older = approvalFrom(approval({ readiness: rawReadiness({ exact: 'x', impact: [] }) })).readiness as Readiness;
    expect([older.exact, older.impact]).toEqual([undefined, undefined]);
    expect([scoreText(38), scoreText(38.3)]).toEqual(['38', '38.3']);
  });

  it('reads what was earned underneath a held score and what each check gained since the review was first complete, and leaves out what it cannot use', () => {
    const read = approvalFrom(approval({ readiness: rawReadiness({
      earned: 43.2, since: '2026-12-06T10:00:00.000Z', gains: [{ itemId: 'i11', points: 0.2 }, { itemId: 'i65', points: -0.3 }, { itemId: 'x', points: 1 }, { itemId: 'i02', points: 'a' }, { itemId: 'i03', points: 0 }],
    }) })).readiness as Readiness;
    expect([read.earned, read.since, read.gains]).toEqual([43.2, '2026-12-06T10:00:00.000Z', [{ itemId: 'i11', points: 0.2 }, { itemId: 'i65', points: -0.3 }]]);
    const older = approvalFrom(approval({ readiness: rawReadiness({ earned: -1, gains: [{ itemId: 'i11', points: 0.2 }] }) })).readiness as Readiness;
    expect([older.earned, older.since, older.gains], 'gains without the date of the baseline are left out').toEqual([undefined, undefined, undefined]);
  });

  it('orders the checks of a section by what their results cost, then by what they weigh, then as in the checklist', () => {
    const items = ['i01', 'i02', 'i03', 'i04', 'i05'].map((id) => ({ id, text: `Check ${id}`, critical: false }));
    const impact = { i01: { weight: 0.5, cost: 0.3, gain: 0 }, i02: { weight: 4.3, cost: 0, gain: 0 }, i03: { weight: 0.5, cost: 0.3, gain: 0.3 }, i04: { weight: 4.3, cost: 4.3, gain: 2.1 } };
    expect(byImpact(items, impact).map((item) => item.id)).toEqual(['i04', 'i01', 'i03', 'i02', 'i05']);
    expect(byImpact(items).map((item) => item.id), 'without the readiness, the checklist order').toEqual(['i01', 'i02', 'i03', 'i04', 'i05']);
  });

  it('says how many checks of a kind the review left out, and that the checks can earn less when a whole kind was', () => {
    const left = approvalFrom(approval({ readiness: rawReadiness({
      checksOnly: true, checksMax: 45,
      tiers: { showstopper: rawTier('showstopper', { max: 30, points: 30 }), important: rawTier('important'), nice: rawTier('nice', { total: 0, applicable: 0, passed: 0, warned: 0, points: 0, max: 0, skipped: 18 }) },
    }) })).readiness;
    expect(left?.tiers.nice).toEqual({ tier: 'nice', total: 0, applicable: 0, passed: 0, warned: 0, failed: 0, notAssessed: 0, points: 0, max: 0, skipped: 18 });
    expect(left?.tiers.important, 'a kind that was not left out says nothing about it').not.toHaveProperty('skipped');
    expect([left?.checksOnly, left?.checksMax]).toEqual([true, 45]);
    const odd = approvalFrom(approval({ readiness: rawReadiness({ tiers: {
      showstopper: rawTier('showstopper', { skipped: -2 }), important: rawTier('important', { skipped: 'some' }), nice: rawTier('nice', { skipped: 1.5 }),
    } }) })).readiness;
    expect(odd, 'a count that cannot be used does not take the card with it').toBeDefined();
    for (const tier of ['showstopper', 'important', 'nice'] as const) expect(odd?.tiers[tier]).not.toHaveProperty('skipped');
  });

  it('says how many checks of a tier counted what is in place and how far along they are, and leaves a tier that did not say so alone', () => {
    const counted = approvalFrom(approval({ readiness: rawReadiness({ tiers: {
      showstopper: rawTier('showstopper', { counted: 3, inPlace: 88.4 }), important: rawTier('important'), nice: rawTier('nice', { counted: 0, inPlace: 90 }),
    } }) })).readiness;
    expect([counted?.tiers.showstopper.counted, counted?.tiers.showstopper.inPlace]).toEqual([3, 88]);
    expect(counted?.tiers.important).not.toHaveProperty('counted');
    expect(counted?.tiers.nice, 'a count of nothing says nothing').not.toHaveProperty('counted');
    const odd = approvalFrom(approval({ readiness: rawReadiness({ tiers: {
      showstopper: rawTier('showstopper', { counted: 2, inPlace: 140 }), important: rawTier('important', { counted: 'some', inPlace: 50 }), nice: rawTier('nice', { counted: 1 }),
    } }) })).readiness;
    expect(odd, 'a decoration that cannot be read does not take the card with it').toBeDefined();
    expect(odd?.tiers.showstopper).not.toHaveProperty('counted');
    expect(odd?.tiers.important).not.toHaveProperty('counted');
    expect(odd?.tiers.nice).not.toHaveProperty('counted');
  });

  it('is left out when it cannot be read, and the gate that decides on its own stays', () => {
    const broken = [
      rawReadiness({ verdict: 'fine' }), rawReadiness({ band: 'great' }), rawReadiness({ score: -1 }), rawReadiness({ score: '74' }),
      rawReadiness({ tiers: { showstopper: rawTier('showstopper') } }), rawReadiness({ tiers: { showstopper: rawTier('showstopper'), important: rawTier('important'), nice: rawTier('nice', { points: 'many' }) } }),
      rawReadiness({ evaluation: { state: 'later', counted: false, points: 0, max: 35 } }), rawReadiness({ evaluation: { state: 'ok', score: 3, counted: true, points: 0, max: 35 } }),
      rawReadiness({ showstoppers: [{ itemId: 'i01', status: 'warn', state: 'worrying', why: 'x' }] }), rawReadiness({ blocking: 'i01' }), rawReadiness({ missing: -2 }),
      rawReadiness({ cap: { at: 59, reason: 'because' } }), rawReadiness({ cap: { at: 'low', reason: 'blocked' } }),
    ];
    for (const readiness of broken) {
      const parsed = approvalFrom(approval({ readiness }));
      expect(parsed.readiness).toBeUndefined();
      expect(parsed.ready).toBe(true);
    }
  });

  it('is carried along with the evaluation it was worked out from, when a reply mentions neither', () => {
    const known = approvalFrom(approval({ evaluation: rawGate({ state: 'ok', score: 0.9 }), readiness: rawReadiness() }));
    const next = approvalFrom(approval({ done: 1 }));
    expect(carryEvaluation(next, known)).toEqual({ ...next, evaluation: known.evaluation, readiness: known.readiness });
    const fresh = approvalFrom(approval({ readiness: rawReadiness({ score: 80 }) }));
    expect(carryEvaluation(fresh, known)).toEqual({ ...fresh, evaluation: known.evaluation });
    expect(carryEvaluation(fresh, known).readiness?.score).toBe(80);
  });

  it('reads the tier of a check, and lets the critical mark decide when the server says none', () => {
    const [section] = sectionsFrom([{ id: 's1', title: 'T', scope: 'model', items: [
      { id: 'i01', text: 'A', critical: true, tier: 'showstopper' }, { id: 'i02', text: 'B', critical: false, tier: 'nice' },
      { id: 'i03', text: 'C', critical: true }, { id: 'i04', text: 'D', critical: false, tier: 'sometimes' },
    ] }]);
    expect(section.items.map((item) => item.tier)).toEqual(['showstopper', 'nice', undefined, undefined]);
    expect(section.items.map(tierOf)).toEqual(['showstopper', 'nice', 'showstopper', 'important']);
  });

  it('reads why a check is strongly recommended when the server says so, and ignores anything that is not a sentence', () => {
    const [section] = sectionsFrom([{ id: 's1', title: 'T', scope: 'model', items: [
      { id: 'i01', text: 'A', critical: false, tier: 'important', recommended: 'It never stops you.' }, { id: 'i02', text: 'B', critical: false, tier: 'important' },
      { id: 'i03', text: 'C', critical: false, tier: 'important', recommended: true }, { id: 'i04', text: 'D', critical: false, tier: 'important', recommended: '' },
      { id: 'i05', text: 'E', critical: false, tier: 'important', recommended: 'x'.repeat(900) },
    ] }]);
    expect(section.items.map((item) => item.recommended)).toEqual(['It never stops you.', undefined, undefined, undefined, 'x'.repeat(500)]);
  });
});

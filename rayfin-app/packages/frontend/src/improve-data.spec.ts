import { describe, expect, it } from 'vitest';
import {
  advanceFrom, affectedChecks, backupFrom, backupMadeFrom, backupZipFrom, changeFrom, checksToRunAgain, choiceKey, chosenEntry, exportFrom, formatBytes, formatWhen, gapsAdvice, gapsText, groupPlanBySection, groupProposalsBySection, improveEnvelopeFrom, improveStateFrom, includeText, isQuickWin, isSelectable,
  isSelected, isMadeAgainError, isOutOfDateCheck, isOverlapError, keptChoices, kindLabel, namesOf, operationFrom, OVERLAP_HELP, planItemFrom, plainDetail, plural, progressSteps, proposalAnchor, proposalFor, proposalFrom, proposalIdOf, proposedFrom, readyProposals, reloadFrom, reportsCaution, safeFilename, scanGaps, selectedProposals,
  settingsUrlOf, MAX_BUSINESS_CHARS, type Proposal,
} from '@/improve-data';
import { MODEL_ID, SECTIONS, WORKSPACE_ID, backup, change, draftProposal, impact, operation, planItem, proposal, reportHit, reportUse, reportsSummary, reviewProposal, statePayload } from '@/test/fixtures-improve';

const parsed = (overrides: Partial<Proposal> = {}): Proposal => proposalFrom({ ...proposal(), ...overrides });

describe('reading the state of the Improve page', () => {
  it('accepts a complete state and keeps every field the page shows', () => {
    const payload = statePayload({
      proposals: [proposal(), reviewProposal(), draftProposal()], operation: operation({ state: 'verifying', message: 'Reading the model back...' }), git: { connected: true, label: 'main' },
      context: { consumption: 'reports', stability: 'stable', business: 'Retail sales.' },
    });
    const state = improveStateFrom(payload);
    expect(state.writes).toEqual({ enabled: true, reason: '' });
    expect(state.context).toEqual({ consumption: 'reports', stability: 'stable', business: 'Retail sales.' });
    expect(state.plan).toHaveLength(6);
    expect(state.plan[0]).toMatchObject({ itemId: 'i16', route: 'agent-editable', critical: true, recommended: false, proposable: true });
    expect(state.proposals.map((entry) => entry.id)).toEqual(['p-i16', 'p-i17', 'p-i30']);
    expect(state.proposals[0]).toMatchObject({ risk: 'safe', stale: false, diffTooLarge: false });
    expect(state.proposals[0].ops[0]).toEqual({ path: 'definition/tables/Sales.tmdl', kind: 'description', risk: 'safe', object: '[Total Sales]', note: 'Adds a description' });
    expect(state.proposals[2].draft?.steps).toHaveLength(3);
    expect(state.backups[0]).toMatchObject({ id: 'b0', pristine: true, reason: 'manual' });
    expect(state.operation).toMatchObject({ id: 'op-1', state: 'verifying', done: false });
    expect(state.git).toEqual({ connected: true, label: 'main' });
  });

  it('leaves out what the server did not send: no operation, no Git, no proposal link, no draft', () => {
    const state = improveStateFrom(statePayload());
    expect(state.operation).toBeUndefined();
    expect(state.git).toBeUndefined();
    expect(state.plan[0].proposalId).toBeUndefined();
    expect(parsed().draft).toBeUndefined();
    expect(parsed().noChange).toBeUndefined();
  });

  it('reads whether an item of the plan is strongly recommended as a flag that an older server leaves off, and refuses anything that is not a flag', () => {
    expect(planItemFrom({ ...planItem(), recommended: true }).recommended).toBe(true);
    expect(planItemFrom({ ...planItem(), recommended: false }).recommended).toBe(false);
    const older: Record<string, unknown> = { ...planItem() };
    delete older.recommended;
    expect(planItemFrom(older).recommended).toBe(false);
    expect(() => planItemFrom({ ...planItem(), recommended: 'yes' })).toThrow('invalid flag');
  });

  it('reads the same answer whether Rayfin hands over a JSON string or the decoded object', () => {
    const payload = { state: statePayload({ proposals: [proposal()] }), proposalId: 'p-i16' };
    expect(improveEnvelopeFrom(JSON.stringify(payload)).state).toEqual(improveEnvelopeFrom(payload).state);
    expect(proposedFrom(JSON.stringify(payload)).proposalId).toBe('p-i16');
  });

  it('refuses an answer that is not JSON, not an object, or has no state, with the project\'s plain wording', () => {
    expect(() => improveEnvelopeFrom('<html>Bad gateway</html>')).toThrow('The server returned an invalid response.');
    expect(() => improveEnvelopeFrom('"text"')).toThrow('The server returned an invalid response.');
    expect(() => improveEnvelopeFrom([])).toThrow('The server returned an invalid response.');
    expect(() => improveEnvelopeFrom({})).toThrow('The server returned an invalid response.');
    expect(() => improveEnvelopeFrom({ state: 'x' })).toThrow('The server returned an invalid response.');
  });

  it('refuses values it cannot trust: unknown route, risk, status, operation state, outcome or reason', () => {
    expect(() => planItemFrom({ ...planItem(), route: 'robot' })).toThrow('invalid route');
    expect(() => planItemFrom({ ...planItem(), status: 'pass' })).toThrow('invalid finding status');
    expect(() => proposalFrom({ ...proposal(), risk: 'harmless' })).toThrow('invalid risk level');
    expect(() => proposalFrom({ ...proposal(), ops: [{ ...proposal().ops[0], risk: 'none' }] })).toThrow('invalid risk level');
    expect(() => operationFrom({ ...operation(), state: 'sleeping' })).toThrow('invalid operation state');
    expect(() => operationFrom({ ...operation(), kind: 'delete' })).toThrow('invalid operation');
    expect(() => changeFrom({ ...change(), outcome: 'great' })).toThrow('invalid outcome');
    expect(() => backupFrom({ ...backup(), reason: 'whim' })).toThrow('invalid backup reason');
    expect(() => improveStateFrom({ ...statePayload(), context: { consumption: 'x', stability: 'stable', business: '' } })).toThrow('invalid consumption');
  });

  it('refuses a flag that is not a real boolean, so a text never turns writes on', () => {
    expect(() => improveStateFrom({ ...statePayload(), writes: { enabled: 'true', reason: '' } })).toThrow('invalid flag');
    expect(() => proposalFrom({ ...proposal(), stale: 'no' })).toThrow('invalid flag');
    expect(() => planItemFrom({ ...planItem(), proposable: 1 })).toThrow('invalid flag');
    expect(() => operationFrom({ ...operation(), done: 'false' })).toThrow('invalid flag');
  });

  it('refuses counts that are negative, fractional or not numbers', () => {
    for (const bytes of [-1, 1.5, '10', null, Number.NaN]) expect(() => backupFrom({ ...backup(), bytes }), String(bytes)).toThrow('invalid count');
    expect(() => proposalFrom({ ...proposal(), files: [{ path: 'a', added: -1, removed: 0 }] })).toThrow('invalid count');
  });

  it('refuses collections of the wrong shape, text fields of the wrong type and empty identifiers', () => {
    expect(() => improveStateFrom({ ...statePayload(), plan: {} })).toThrow('invalid collection');
    expect(() => proposalFrom({ ...proposal(), ops: 'none' })).toThrow('invalid collection');
    expect(() => proposalFrom({ ...proposal(), title: 7 })).toThrow('invalid text field');
    expect(() => proposalFrom({ ...proposal(), id: '' })).toThrow('invalid identifier');
    expect(() => proposalFrom({ ...proposal(), warnings: [1] })).toThrow('invalid text field');
    expect(() => planItemFrom({ ...planItem(), itemId: ' ' })).toThrow('invalid identifier');
  });

  it('refuses a plan or a proposal list that is too big for the page, and cuts only the lists that are just for reading', () => {
    expect(() => improveStateFrom({ ...statePayload(), plan: Array.from({ length: 301 }, (_, index) => planItem({ itemId: `i${index}` })) })).toThrow('more entries than this page can show');
    expect(() => proposalFrom({ ...proposal(), ops: Array.from({ length: 501 }, () => proposal().ops[0]) })).toThrow('more entries than this page can show');
    const state = improveStateFrom({ ...statePayload(), changes: Array.from({ length: 600 }, (_, index) => change({ id: `c${index}` })), backups: Array.from({ length: 150 }, (_, index) => backup({ id: `b${index}` })) });
    expect(state.changes).toHaveLength(500);
    expect(state.backups).toHaveLength(100);
  });

  it('clips long text for display, but refuses a draft that is too long to be pasted whole', () => {
    expect(parsed({ title: 'x'.repeat(900) }).title).toHaveLength(400);
    expect(parsed({ title: 'x'.repeat(900) }).title.endsWith('…')).toBe(true);
    expect(parsed({ warnings: ['w'.repeat(2_000)] }).warnings[0]).toHaveLength(800);
    expect(improveStateFrom({ ...statePayload(), context: { consumption: 'both', stability: 'stable', business: 'b'.repeat(5_000) } }).context.business).toHaveLength(MAX_BUSINESS_CHARS);
    const draft = draftProposal().draft!;
    expect(parsed({ draft: { ...draft, text: 'x'.repeat(100_000) } }).draft?.text).toHaveLength(100_000);
    expect(() => parsed({ draft: { ...draft, text: 'x'.repeat(100_001) } })).toThrow('invalid draft');
  });

  it('does not take a diff that is too big for the page: it says so instead', () => {
    const big = parsed({ diffHtml: 'x'.repeat(1_500_001) });
    expect(big.diffHtml).toBe('');
    expect(big.diffTooLarge).toBe(true);
    expect(parsed().diffTooLarge).toBe(false);
    expect(parsed({ diffHtml: undefined as unknown as string }).diffHtml).toBe('');
  });

  it('keeps a draft with its target, steps and warnings, and refuses one whose steps are not text', () => {
    const draft = parsed(draftProposal()).draft!;
    expect(draft).toMatchObject({ target: 'Prep data for AI > Add AI instructions', title: 'AI instructions' });
    expect(draft.text).toContain('Revenue means net sales');
    expect(draft.warnings).toEqual(['Check every sentence before you paste it.']);
    expect(() => parsed({ draft: { ...draft, steps: [1] as unknown as string[] } })).toThrow('invalid text field');
    expect(() => parsed({ draft: 'text' as unknown as Proposal['draft'] })).toThrow('invalid response');
  });

  it('keeps the note of a proposal that has nothing to change, and ignores an empty one', () => {
    expect(parsed({ risk: 'none', ops: [], noChange: 'Every measure already has a description.' }).noChange).toBe('Every measure already has a description.');
    expect(parsed({ noChange: '' }).noChange).toBeUndefined();
  });

  it('reads how a proposal answers the check, cut to 600 characters, and shows a proposal without it when it cannot be read instead of failing', () => {
    const grounding = { fixes: 'This check asks for descriptions. The proposal adds or changes 4 of them.', limit: 'Hiding a column does not remove it.' };
    expect(parsed({ grounding }).grounding).toEqual(grounding);
    expect(parsed({ grounding: { fixes: grounding.fixes, limit: '' } }).grounding).toEqual({ fixes: grounding.fixes, limit: '' });
    expect(parsed({ grounding: { fixes: 'f'.repeat(900), limit: 'l'.repeat(900) } }).grounding).toEqual({ fixes: `${'f'.repeat(599)}…`, limit: `${'l'.repeat(599)}…` });
    expect(parsed()).not.toHaveProperty('grounding');
    expect(parsed({ grounding: 'text' as unknown as Proposal['grounding'] })).not.toHaveProperty('grounding');
    expect(parsed({ grounding: { fixes: 5 } as unknown as Proposal['grounding'] })).toMatchObject({ id: 'p-i16', title: 'Describe 4 measures' });
    expect(parsed({ grounding: { fixes: 5 } as unknown as Proposal['grounding'] })).not.toHaveProperty('grounding');
  });

  it('reads the verification of an operation and refuses a malformed one', () => {
    const done = operationFrom(operation({ state: 'done', done: true, ok: true, backupId: 'b9', verification: { ok: true, problems: [], changedPaths: ['a', 'b'], unchangedChecked: 7 } }));
    expect(done.verification).toEqual({ ok: true, problems: [], changedPaths: ['a', 'b'], unchangedChecked: 7 });
    expect(done.backupId).toBe('b9');
    expect(() => operationFrom({ ...operation(), verification: { ok: true, problems: [], changedPaths: 'a', unchangedChecked: 1 } })).toThrow('invalid collection');
  });

  it('reads the flags a server only sends when they are true, and leaves them out otherwise', () => {
    const stopped = operationFrom({ ...operation({ state: 'failed', done: true }), rolledBack: true, needsAttention: true });
    expect(stopped.rolledBack).toBe(true);
    expect(stopped.needsAttention).toBe(true);
    const plain = operationFrom({ ...operation({ state: 'failed', done: true }), rolledBack: false, needsAttention: null });
    expect(plain).not.toHaveProperty('rolledBack');
    expect(plain).not.toHaveProperty('needsAttention');
    expect(operationFrom(operation())).toEqual(operation());
    expect(() => operationFrom({ ...operation(), needsAttention: 'yes' })).toThrow('invalid flag');
    expect(() => operationFrom({ ...operation(), rolledBack: 1 })).toThrow('invalid flag');
  });
});

describe('reading the answers of the other improve functions', () => {
  const state = statePayload();

  it('needs the id of the proposal that was made, and of the backup that was saved', () => {
    expect(proposedFrom({ state, proposalId: 'p1' }).proposalId).toBe('p1');
    expect(() => proposedFrom({ state })).toThrow('invalid text field');
    expect(backupMadeFrom({ state, backupId: 'b7' }).backupId).toBe('b7');
    expect(() => backupMadeFrom({ state, backupId: '' })).toThrow('invalid identifier');
  });

  it('reads an export with its file, what was included and what was left out', () => {
    const answer = exportFrom({
      state, export: { filename: 'x.zip', zip: 'UEs=', summary: 'Two changes.', baseFingerprint: 'abc', included: ['p1'], skipped: [{ proposalId: 'p2', reason: 'Out of date' }], files: 3 },
    });
    expect(answer.bundle).toEqual({ filename: 'x.zip', zip: 'UEs=', summary: 'Two changes.', baseFingerprint: 'abc', included: ['p1'], skipped: [{ proposalId: 'p2', reason: 'Out of date' }], files: 3 });
  });

  it('reads a proposal of an export by its id, also when the answer names it the way the page asked for it, with the moment it was made', () => {
    const answer = exportFrom({
      state, export: {
        filename: 'x.zip', zip: 'UEs=', summary: '', baseFingerprint: '', included: ['p1@2026-11-11T09:30:00.000Z', 'p3'], files: 1,
        skipped: [{ proposalId: 'p2@2026-11-11T09:31:00.000Z', reason: 'It was made again after you looked at it. Look at the new proposal and choose it again.' }, { proposalId: 'p4', reason: 'It proposes no change.' }],
      },
    });
    expect(answer.bundle.included).toEqual(['p1', 'p3']);
    expect(answer.bundle.skipped.map((entry) => entry.proposalId)).toEqual(['p2', 'p4']);
    expect(answer.bundle.skipped[0].reason).toBe('It was made again after you looked at it. Look at the new proposal and choose it again.');
  });

  it('refuses an export without a file, or one whose shape is wrong', () => {
    const base = { filename: 'x.zip', zip: 'UEs=', summary: '', baseFingerprint: '', included: [], skipped: [], files: 0 };
    expect(() => exportFrom({ state, export: { ...base, zip: '' } })).toThrow('invalid download');
    expect(() => exportFrom({ state, export: { ...base, zip: 5 } })).toThrow('invalid text field');
    expect(() => exportFrom({ state, export: { ...base, files: -1 } })).toThrow('invalid count');
    expect(() => exportFrom({ state })).toThrow('invalid response');
    expect(() => exportFrom({ state, export: { ...base, skipped: [{ reason: 'x' }] } })).toThrow('invalid text field');
  });

  it('reads the ZIP of a backup and refuses an empty one', () => {
    expect(backupZipFrom(JSON.stringify({ filename: 'b.zip', zip: 'UEs=' }))).toEqual({ filename: 'b.zip', zip: 'UEs=' });
    expect(() => backupZipFrom({ filename: 'b.zip', zip: '' })).toThrow('invalid download');
    expect(() => backupZipFrom('nope')).toThrow('invalid response');
  });

  it('hands the review of an advance or a reload on untouched, and checks what the page itself reads', () => {
    const review = { run: { id: 'x' }, anything: [1, 2] };
    expect(advanceFrom({ state, review }).review).toBe(review);
    expect(advanceFrom({ state }).review).toBeUndefined();
    expect(reloadFrom({ state, review, matched: 'different', message: 'Another change was found.' })).toMatchObject({ matched: 'different', message: 'Another change was found.', review });
    expect(() => reloadFrom({ state, review, matched: 'maybe', message: '' })).toThrow('invalid result');
    expect(reloadFrom({ state, review, matched: 'prep', message: 'Changed in Prep data for AI.', items: ['i30', 'i78'] })).toMatchObject({ matched: 'prep', items: ['i30', 'i78'] });
    expect(reloadFrom({ state, review, matched: 'expected', message: '' }).items).toEqual([]);
  });
});

describe('the rules the page applies', () => {
  const grouped = (groups: { section: { title: string }; items: { itemId: string }[] }[]) => groups.map((group) => [group.section.title, group.items.map((item) => item.itemId)]);

  it('groups the plan by the sections of the checklist, in their order, and each section\'s findings in the order of its checks', () => {
    const plan = improveStateFrom(statePayload()).plan;
    const expected = [
      ['Semantic Model Optimization', ['i16', 'i17']], ['AI Readiness', ['i50', 'i60']], ['AI Instructions (Prep for AI > Add AI instructions)', ['i30']], ['Data Agent Configuration', ['i40']],
    ];
    expect(grouped(groupPlanBySection(plan, SECTIONS))).toEqual(expected);
    expect(grouped(groupPlanBySection([...plan].reverse(), SECTIONS))).toEqual(expected);
    expect(groupPlanBySection(plan, SECTIONS)[1].section).toBe(SECTIONS[3]);
  });

  it('leaves out the sections with no finding, and puts the findings of no section last, in a group of their own, in the order they came', () => {
    const plan = improveStateFrom(statePayload()).plan;
    const strays = [planItemFrom(planItem({ itemId: 'i98' })), planItemFrom(planItem({ itemId: 'i99' }))];
    const groups = groupPlanBySection([strays[1], ...plan, strays[0]], SECTIONS);
    expect(groups.map((group) => group.section.title)).toEqual([
      'Semantic Model Optimization', 'AI Readiness', 'AI Instructions (Prep for AI > Add AI instructions)', 'Data Agent Configuration', 'Other checks',
    ]);
    expect(groups[4].items).toEqual([strays[1], strays[0]]);
    expect(grouped(groupPlanBySection(plan.slice(0, 2), []))).toEqual([['Other checks', ['i16', 'i17']]]);
    expect(groupPlanBySection([], SECTIONS)).toEqual([]);
  });

  it('puts a finding in one group only, even when the checklist lists its check twice', () => {
    const [first, ...rest] = SECTIONS;
    const repeated = [{ ...first, items: [...first.items, first.items[0]] }, ...rest.map((section) => (section.id === 's4' ? { ...section, items: [first.items[0], ...section.items] } : section))];
    expect(grouped(groupPlanBySection(improveStateFrom(statePayload()).plan, repeated))).toEqual([
      ['Semantic Model Optimization', ['i16', 'i17']], ['AI Readiness', ['i50', 'i60']], ['AI Instructions (Prep for AI > Add AI instructions)', ['i30']], ['Data Agent Configuration', ['i40']],
    ]);
  });

  it('puts the proposals in the order of the checklist, the way it groups the plan, with the proposals of no section last', () => {
    const [first, second, third, fourth] = [parsed(draftProposal()), parsed(reviewProposal()), parsed(), parsed({ id: 'p-x', itemId: 'i99' })];
    expect(grouped(groupProposalsBySection([first, fourth, second, third], SECTIONS))).toEqual([
      ['Semantic Model Optimization', ['i16', 'i17']], ['AI Instructions (Prep for AI > Add AI instructions)', ['i30']], ['Other checks', ['i99']],
    ]);
    expect(groupProposalsBySection([], SECTIONS)).toEqual([]);
  });

  it('finds the proposal of a plan item by its link first and by its finding second', () => {
    const [first, second] = [parsed(), parsed({ id: 'other', itemId: 'i99' })];
    expect(proposalFor(planItemFrom(planItem({ proposalId: 'other' })), [first, second])).toBe(second);
    expect(proposalFor(planItemFrom(planItem()), [first, second])).toBe(first);
    expect(proposalFor(planItemFrom(planItem({ itemId: 'i77' })), [first, second])).toBeUndefined();
  });

  it('counts as a quick win what the agent can work on and has no up-to-date proposal yet', () => {
    const fresh = parsed();
    const stale = parsed({ stale: true });
    expect(isQuickWin(planItem(), [])).toBe(true);
    expect(isQuickWin(planItem(), [fresh])).toBe(false);
    expect(isQuickWin(planItem(), [stale])).toBe(true);
    expect(isQuickWin(planItem({ route: 'user-config' }), [])).toBe(true);
    expect(isQuickWin(planItem({ route: 'data-agent' }), [])).toBe(true);
    expect(isQuickWin(planItem({ route: 'service-only', proposable: false }), [])).toBe(false);
    expect(isQuickWin(planItem({ route: 'process' }), [])).toBe(false);
    expect(isQuickWin(planItem({ proposable: false }), [])).toBe(false);
  });

  it('selects a safe proposal by default, never a review one, and lets a choice win either way', () => {
    const safe = parsed();
    const review = parsed(reviewProposal());
    expect(isSelected(safe, {})).toBe(true);
    expect(isSelected(review, {})).toBe(false);
    expect(isSelected(safe, { [choiceKey(safe)]: false })).toBe(false);
    expect(isSelected(review, { [choiceKey(review)]: true })).toBe(true);
    expect(selectedProposals([safe, review], { [choiceKey(review)]: true }).map((entry) => entry.id)).toEqual(['p-i16', 'p-i17']);
  });

  it('keeps a choice for the proposal as it was made: the same id with other edits is a new proposal, and starts from its default', () => {
    const consented = parsed(reviewProposal());
    const again = parsed(reviewProposal({ revision: 'rev-new', summary: 'Other edits.' }));
    expect(again.id).toBe(consented.id);
    expect(choiceKey(again)).not.toBe(choiceKey(consented));
    const choices = { [choiceKey(consented)]: true };
    expect(isSelected(consented, choices)).toBe(true);
    expect(isSelected(again, choices)).toBe(false);
    const safe = parsed();
    const safeAgain = parsed({ revision: 'rev-new' });
    expect(isSelected(safeAgain, { [choiceKey(safe)]: false })).toBe(true);
    expect(selectedProposals([safe, again], choices).map((entry) => entry.id)).toEqual(['p-i16']);
  });

  it('drops the choices of proposals that are no longer in the list, and keeps the very same object when nothing is dropped', () => {
    const safe = parsed();
    const review = parsed(reviewProposal());
    const choices = { [choiceKey(safe)]: false, [choiceKey(review)]: true, 'p-gone:2026-11-11T09:30:00.000Z': true, [`${review.id}:2000-01-01T00:00:00.000Z`]: true };
    expect(keptChoices(choices, [safe, review])).toEqual({ [choiceKey(safe)]: false, [choiceKey(review)]: true });
    expect(keptChoices(choices, [])).toEqual({});
    const clean = { [choiceKey(safe)]: false };
    expect(keptChoices(clean, [safe, review])).toBe(clean);
    expect(keptChoices({}, [safe])).toEqual({});
  });

  it('never selects what cannot be applied, including a legacy proposal with no revision', () => {
    const blocked = parsed({ risk: 'blocked' });
    const stale = parsed({ stale: true });
    const draft = parsed(draftProposal());
    const nothing = parsed({ risk: 'none', ops: [], noChange: 'Nothing to change.' });
    const empty = parsed({ ops: [] });
    const legacy = parsed({ revision: undefined });
    for (const entry of [blocked, stale, draft, nothing, empty, legacy]) {
      expect(isSelectable(entry), entry.id).toBe(false);
      expect(isSelected(entry, { [choiceKey(entry)]: true }), entry.id).toBe(false);
    }
  });

  it('names a proposal for the server by the exact revision the person saw', () => {
    expect(chosenEntry(parsed())).toBe('p-i16@rev-original');
    expect(chosenEntry({ id: 'p-i17', revision: 'rev-2' })).toBe('p-i17@rev-2');
    expect(chosenEntry(parsed({ id: 'p-i17', revision: 'rev-new' }))).not.toBe(chosenEntry(parsed({ id: 'p-i17' })));
  });

  it('reads the id of such an entry, and of a bare id, as the server does: up to the first @', () => {
    expect(proposalIdOf('p-i16@2026-11-11T09:30:00.000Z')).toBe('p-i16');
    expect(proposalIdOf('p-i16')).toBe('p-i16');
    expect(proposalIdOf('p-i16@2026-11-11T09:30:00.000Z@x')).toBe('p-i16');
    expect(proposalIdOf(chosenEntry(parsed()))).toBe(parsed().id);
    expect(proposalIdOf('')).toBe('');
  });

  it('recognises the refusal of the server for a proposal that was made again, as apply and export word it, and nothing else', () => {
    const reason = 'It was made again after you looked at it. Look at the new proposal and choose it again.';
    expect(isMadeAgainError(`${reason} Reload the page and choose again.`)).toBe(true);
    expect(isMadeAgainError(`None of the selected proposals can be exported. ${reason}`)).toBe(true);
    expect(isMadeAgainError('IT WAS MADE AGAIN AFTER YOU LOOKED AT IT.')).toBe(true);
    for (const other of ['', 'It was made for an older version of the model. Propose it again.', 'The proposal no longer exists.', 'None of the selected proposals can be exported. It proposes no change.', 'The model changed since the proposal was made.']) {
      expect(isMadeAgainError(other), other).toBe(false);
    }
  });

  it('counts the proposals that wait for the user: every one made on the model as it is now, whatever its kind', () => {
    const ready = [parsed(), parsed(reviewProposal()), parsed(draftProposal()), parsed({ id: 'p-blocked', risk: 'blocked' }), parsed({ id: 'p-none', risk: 'none', ops: [], noChange: 'Nothing to change.' })];
    const stale = [parsed({ id: 'p-old-1', stale: true }), parsed({ id: 'p-old-2', stale: true })];
    expect(readyProposals([])).toBe(0);
    expect(readyProposals(ready)).toBe(5);
    expect(readyProposals([...ready, ...stale])).toBe(5);
    expect(readyProposals(stale)).toBe(0);
  });

  it('recognises a check that a change from this page made out of date: an error with the headline the server leaves for it, and nothing else', () => {
    const left = { status: 'error', headline: 'The model changed. Run this check again.' };
    expect(isOutOfDateCheck(left)).toBe(true);
    expect(isOutOfDateCheck({ ...left, headline: '  the model changed.  Run this check again  ' })).toBe(true);
    const others = [
      { ...left, status: 'pass' }, { ...left, status: 'warn' }, { ...left, status: 'fail' }, { ...left, status: 'manual' }, { ...left, status: 'not_applicable' },
      { ...left, headline: 'The check could not run.' }, { ...left, headline: '' }, { ...left, headline: 'The model changed since the proposal was made.' },
      { ...left, headline: 'The model changed. Run this check again. Then look at the change log.' },
    ];
    for (const other of others) expect(isOutOfDateCheck(other), JSON.stringify(other)).toBe(false);
  });

  it('counts the checks that have to be run again after a change, and none when there is no such check', () => {
    const left = { status: 'error', headline: 'The model changed. Run this check again.' };
    expect(checksToRunAgain([])).toBe(0);
    expect(checksToRunAgain([{ status: 'pass', headline: 'Fine' }, { status: 'error', headline: 'The check could not run.' }])).toBe(0);
    expect(checksToRunAgain([left])).toBe(1);
    expect(checksToRunAgain([left, { status: 'pass', headline: 'Fine' }, left, { status: 'error', headline: 'The check could not run.' }])).toBe(2);
  });

  it('runs again, after a change of a measure, the checks of measure values that name it, passing ones included, and only those', () => {
    const fix = { itemId: 'i57', ops: [{ path: 'definition/tables/Sales.tmdl', kind: 'dax', risk: 'review' as const, object: '[Sales Previous Year], [Sales Year over Year]', note: '' }] };
    const finding = (itemId: string, status: string, evidence: string) => ({ itemId, status, headline: 'A finding', evidence, recommendation: '' });
    const findings = [
      finding('i57', 'fail', 'Sales Previous Year is blank for 2025.'),
      finding('i69', 'fail', 'Year filters break `Sales Previous Year` and both year-over-year measures.'),
      finding('i73', 'warn', 'The prior-year comparison is wrong: SALES PREVIOUS YEAR returns blank.'),
      finding('i71', 'pass', 'Sales Previous Year returns plausible values.'),
      finding('i67', 'pass', 'Total Sales returns BLANK where there are no sales.'),
      finding('i58', 'not_applicable', 'Sales Previous Year divides nothing.'),
      finding('i74', 'warn', 'Total Sales took 2 seconds.'),
      finding('i32', 'fail', 'Sales Previous Year overlaps with Sales Year over Year.'),
    ];
    // A pass measured on the old expression no longer says anything about the new one; a check that names another measure, or that is not about values, stays.
    expect(affectedChecks([fix], findings)).toEqual(['i57', 'i69', 'i73', 'i71']);
    const describe = { itemId: 'i09', ops: [{ path: 'definition/tables/Sales.tmdl', kind: 'description', risk: 'safe' as const, object: '[Sales Previous Year]', note: '' }] };
    expect(affectedChecks([describe], findings)).toEqual(['i09']);
  });

  it('runs again, after the date table is marked, every open check of measure values: time intelligence returns other values without a change of its DAX', () => {
    const finding = (itemId: string, status: string, evidence: string) => ({ itemId, status, headline: 'A finding', evidence, recommendation: '' });
    const findings = [
      finding('i57', 'fail', 'Sales Previous Year is blank for 2025.'),
      finding('i65', 'warn', 'Date[Date] is not marked as the key of the Date table.'),
      finding('i69', 'pass', 'Ratios recompute at totals.'),
      finding('i77', 'warn', 'Northeast is in two columns.'),
      finding('i09', 'warn', 'Three measures have no description.'),
    ];
    const mark = { itemId: 'i65', ops: [{ path: 'definition/tables/Date.tmdl', kind: 'key', risk: 'review' as const, object: 'Date[Date]', note: '' }] };
    expect(affectedChecks([mark], findings)).toEqual(['i65', 'i57', 'i77']);
    const category = { itemId: 'i65', ops: [{ path: 'definition/tables/Date.tmdl', kind: 'dataCategory', risk: 'safe' as const, object: "'Date'", note: '' }] };
    expect(affectedChecks([category], findings)).toEqual(['i65', 'i57', 'i77']);
  });

  it('runs again, after a new name or description, the open checks of how questions find a field that name the column or measure it changes', () => {
    const describe = { itemId: 'i77', ops: [{ path: 'definition/tables/Store.tmdl', kind: 'description', risk: 'safe' as const, object: 'Salesperson[Region], Store[Region]', note: '' }] };
    const finding = (itemId: string, status: string, evidence: string) => ({ itemId, status, headline: 'A finding', evidence, recommendation: '' });
    const findings = [
      finding('i77', 'warn', 'Region does not resolve.'),
      finding('i75', 'warn', 'Northeast sales are 34,416 by Store[Region] and 33,124 by Salesperson[Region].'),
      finding('i76', 'pass', 'Store[Region] answers every wording the same way.'),
      finding('i30', 'warn', "Terms differ: 'Store'[Region] is called area in the instructions."),
      finding('i37', 'warn', 'The instructions never say which region to use.'),
      finding('i10', 'warn', 'Store[Region] has no synonyms.'),
      finding('i57', 'warn', 'Order Count by Store[Region] is ambiguous.'),
    ];
    expect(affectedChecks([describe], findings)).toEqual(['i77', 'i75', 'i30']);
    const rename = { itemId: 'i08', ops: [{ path: 'definition/tables/Store.tmdl', kind: 'rename', risk: 'review' as const, object: 'Store[Region] -> Store[Store Region]', note: '' }] };
    expect(affectedChecks([rename], findings)).toEqual(['i08', 'i75', 'i30']);
    const hide = { itemId: 'i06', ops: [{ path: 'definition/tables/Store.tmdl', kind: 'hidden', risk: 'safe' as const, object: 'Store[Region]', note: '' }] };
    expect(affectedChecks([hide], findings)).toEqual(['i06']);
  });

  it('runs again every check that validates the question set when the check that writes it runs again: a new set puts all of them out of date', () => {
    // As on the sample sales model: the guard of Sales Year over Year is named by the questions of i70 and by i71, so i70 writes a new set, and i72 and i74,
    // which name nothing that changed, were left in error ("The question set changed") until they also ran again.
    const guard = { itemId: 'i57', ops: [{ path: 'definition/tables/Sales.tmdl', kind: 'dax', risk: 'review' as const, object: '[Sales Year over Year]', note: '' }] };
    const finding = (itemId: string, status: string, evidence: string) => ({ itemId, status, headline: 'A finding', evidence, recommendation: '' });
    const findings = [
      finding('i57', 'warn', 'Sales Year over Year shows 48,432 for 2024.'),
      finding('i70', 'pass', 'Ten questions, one about Sales Year over Year.'),
      finding('i71', 'pass', 'Sales Year over Year returns plausible values.'),
      finding('i72', 'pass', 'Every question reuses an existing measure.'),
      finding('i73', 'pass', 'Three answers match their cross-checks.'),
      finding('i74', 'pass', 'Every query ran in under a second.'),
      finding('i75', 'not_applicable', 'No question was answered badly.'),
      finding('i09', 'pass', 'Every measure has a description.'),
    ];
    expect(affectedChecks([guard], findings)).toEqual(['i57', 'i70', 'i71', 'i72', 'i73', 'i74', 'i75']);
    const elsewhere = { itemId: 'i57', ops: [{ path: 'definition/tables/Sales.tmdl', kind: 'dax', risk: 'review' as const, object: '[Order Count]', note: '' }] };
    expect(affectedChecks([elsewhere], findings), 'without i70, the question set stays and so do the checks that name nothing that changed').toEqual(['i57']);
  });

  it('recognises the error of the server for proposals that change the same lines, for apply and for export', () => {
    const apply = '"Rename 2 columns" cannot be combined with the proposals chosen before it: it changes lines that they also change after "Describe 4 measures" (the line is no longer there) Apply them one at a time.';
    expect(isOverlapError(apply)).toBe(true);
    expect(isOverlapError(apply.replace('Apply them one at a time.', 'Export them separately.'))).toBe(true);
    expect(isOverlapError('Proposals CANNOT BE COMBINED here.')).toBe(true);
    for (const other of ['', 'The model changed since the proposal was made.', 'You need Read and Write permission on the model.', 'Choose the proposals to use.']) expect(isOverlapError(other), other).toBe(false);
  });

  it('explains in plain words why such proposals cannot go in together and what to do, without a term of the model format', () => {
    expect(OVERLAP_HELP.why).toContain('same version of the model');
    expect(OVERLAP_HELP.what).toContain('Apply or export one of them first');
    expect(OVERLAP_HELP.what).toContain('out of date');
    expect(OVERLAP_HELP.what).toContain('propose them again');
    for (const text of Object.values(OVERLAP_HELP)) expect(text).not.toMatch(/tmdl|fingerprint|baseline/i);
  });

  it('describes the steps of an apply from where it stands, and shows a problem and the way back while it recovers', () => {
    const marks = (kind: 'apply' | 'restore', state: Parameters<typeof progressSteps>[0]['state']) => progressSteps({ kind, state }).map((step) => `${step.label}:${step.mark}`);
    expect(marks('apply', 'new')).toEqual(['Backup:current', 'Update:todo', 'Verify:todo', 'Done:todo']);
    expect(marks('apply', 'backup')).toEqual(['Backup:current', 'Update:todo', 'Verify:todo', 'Done:todo']);
    expect(marks('apply', 'updating')).toEqual(['Backup:done', 'Update:current', 'Verify:todo', 'Done:todo']);
    expect(marks('apply', 'verifying')).toEqual(['Backup:done', 'Update:done', 'Verify:current', 'Done:todo']);
    expect(marks('apply', 'recovering')).toEqual(['Backup:done', 'Update:done', 'Verify:problem', 'Restore the backup:current', 'Done:todo']);
    expect(marks('apply', 'done')).toEqual(['Backup:done', 'Update:done', 'Verify:done', 'Done:done']);
    expect(marks('restore', 'updating')[1]).toBe('Restore:current');
  });

  it('puts a change kind in words, including one it does not know', () => {
    expect(kindLabel('description')).toBe('Description');
    expect(kindLabel('newMeasure')).toBe('New measure');
    expect(kindLabel('dax')).toBe('DAX change');
    expect(kindLabel('sortByColumn')).toBe('Sort by column');
    expect(kindLabel('someNewKind')).toBe('Some new kind');
    expect(kindLabel('snake_case-kind')).toBe('Snake case kind');
    expect(kindLabel('')).toBe('Change');
  });

  it('builds the "Prep data for AI" address only from a model address it recognises', () => {
    const expected = `https://app.fabric.microsoft.com/groups/${WORKSPACE_ID}/datasets/${MODEL_ID}/details?experience=power-bi`;
    expect(settingsUrlOf(`https://app.fabric.microsoft.com/groups/${WORKSPACE_ID}/semanticmodels/${MODEL_ID}`)).toBe(expected);
    expect(settingsUrlOf(`https://app.powerbi.com/groups/${WORKSPACE_ID}/modeling/${MODEL_ID}`)).toBe(expected);
    expect(settingsUrlOf(`https://app.powerbi.com/groups/${WORKSPACE_ID}/datasets/${MODEL_ID}/details`)).toBe(expected);
    expect(settingsUrlOf(`https://evil.example/groups/${WORKSPACE_ID}/semanticmodels/${MODEL_ID}`)).toBe('');
    expect(settingsUrlOf(`http://app.fabric.microsoft.com/groups/${WORKSPACE_ID}/semanticmodels/${MODEL_ID}`)).toBe('');
    expect(settingsUrlOf(`https://app.fabric.microsoft.com/groups/not-a-guid/semanticmodels/${MODEL_ID}`)).toBe('');
    expect(settingsUrlOf(`https://app.fabric.microsoft.com/groups/${WORKSPACE_ID}/semanticmodels/${MODEL_ID}x`)).toBe('');
    expect(settingsUrlOf('')).toBe('');
  });

  it('makes a file name the browser can be trusted with, and keeps its extension when it has to shorten it', () => {
    expect(safeFilename('sales-model-changes.zip', 'x.zip')).toBe('sales-model-changes.zip');
    expect(safeFilename('../../etc/passwd', 'x.zip')).toBe('_.._etc_passwd');
    expect(safeFilename('a\\b:c*d?.zip', 'x.zip')).toBe('a_b_c_d_.zip');
    expect(safeFilename('...', 'x.zip')).toBe('x.zip');
    expect(safeFilename('', 'x.zip')).toBe('x.zip');
    const long = safeFilename(`${'n'.repeat(300)}.zip`, 'x.zip');
    expect(long).toHaveLength(120);
    expect(long.endsWith('.zip')).toBe(true);
  });

  it('formats sizes, dates and counts for people', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(20_480)).toBe('20.0 KB');
    expect(formatBytes(5 * 1024 * 1024)).toBe('5.0 MB');
    expect(formatWhen('not a date')).toBe('not a date');
    expect(formatWhen('2026-11-11T09:30:00.000Z')).toMatch(/2026/);
    expect(plural(1, 'change')).toBe('1 change');
    expect(plural(3, 'change')).toBe('3 changes');
    expect(plural(0, 'file')).toBe('0 files');
  });

  it('makes an anchor id out of any proposal id', () => {
    expect(proposalAnchor('p-i16')).toBe('improve-proposal-p-i16');
    expect(proposalAnchor('a b/c"d')).toBe('improve-proposal-a_b_c_d');
  });

  it('says the checks a change touched in words, whatever else the detail holds', () => {
    expect(plainDetail('items:i16,i17')).toBe('Checks affected: i16, i17.');
    expect(plainDetail('Two files.;items:i30')).toBe('Two files. Checks affected: i30.');
    expect(plainDetail('items:')).toBe('');
    expect(plainDetail('')).toBe('');
    expect(plainDetail('14 files')).toBe('14 files');
    expect(plainDetail('items:I16;ITEMS:i1')).toBe('items:I16 ITEMS:i1');
  });
});

describe('the reports a change can reach', () => {
  const review = (overrides: Partial<Proposal> = {}): Proposal => parsed(reviewProposal({ impact: impact(), ...overrides }));
  const hits = (...names: string[]) => names.map((name, index) => reportHit({ id: `r${index + 1}`, name }));

  it('reads which reports a change reaches and what the last reading of the workspace found', () => {
    const state = improveStateFrom(statePayload({ proposals: [proposal(), reviewProposal({ impact: impact() })], reports: reportsSummary() }));
    expect(state.reports).toEqual(reportsSummary());
    expect(state.proposals[0].impact).toBeUndefined();
    expect(state.proposals[1].impact).toEqual(impact());
    expect(improveStateFrom(statePayload()).reports).toBeUndefined();
  });

  it('leaves out what it cannot read about the reports, instead of failing the page that does not need them', () => {
    const bad = improveStateFrom({ ...statePayload({ proposals: [reviewProposal({ impact: impact() })] }), reports: { checkedAt: 5 } });
    expect(bad.reports).toBeUndefined();
    expect(bad.proposals).toHaveLength(1);
    expect(parsed(reviewProposal({ impact: { targets: 'x' } as never })).impact).toBeUndefined();
    expect(parsed(reviewProposal({ impact: impact({ reports: [{ id: '', name: 'x', uses: [], more: 0 }] }) })).impact).toBeUndefined();
    expect(parsed(reviewProposal({ impact: { ...impact(), reports: [reportHit({ uses: [reportUse({ effect: 'explodes' as never })] })] } })).impact).toBeUndefined();
    expect(parsed(reviewProposal({ impact: null as never })).impact).toBeUndefined();
    expect(parsed(reviewProposal()).title).toBe('Rename 2 columns');
  });

  it('cuts the lists of a long answer instead of refusing it, and shortens long names', () => {
    const many = Array.from({ length: 70 }, (_, index) => reportHit({ id: `r${index}`, name: `Report ${index}`, uses: Array.from({ length: 20 }, () => reportUse()) }));
    const read = parsed(reviewProposal({ impact: impact({ reports: many }) })).impact!;
    expect(read.reports).toHaveLength(50);
    expect(read.reports[0].uses).toHaveLength(12);
    expect(parsed(reviewProposal({ impact: impact({ reports: [reportHit({ name: 'n'.repeat(500) })] }) })).impact!.reports[0].name).toHaveLength(200);
  });

  it('lists the first names of a list of reports, in words', () => {
    expect(namesOf(['A'])).toBe('A');
    expect(namesOf(['A', 'B'])).toBe('A and B');
    expect(namesOf(['A', 'B', 'C'])).toBe('A, B and C');
    expect(namesOf(['A', 'B', 'C', 'D', 'E'])).toBe('A, B, C and 2 more');
    expect(namesOf(['A', 'B', 'C', 'D', 'E'], 5)).toBe('A, B, C, D and E');
    expect(namesOf([])).toBe('');
  });

  it('keeps the general warning next to the box of a change until the reports were read, and only a change that needs review has one', () => {
    expect(includeText(parsed())).toBe('Include this change');
    expect(includeText(parsed({ risk: 'blocked' }))).toBe('Include this change');
    expect(includeText(parsed(reviewProposal()))).toBe('Include this change. I understand this can change numbers or break reports that use these names.');
  });

  it('names the reports at stake next to the box once they were read, and says so when there are none', () => {
    expect(includeText(review())).toBe('Include this change. I understand it can break or change 1 report that uses these names (Sales overview).');
    expect(includeText(review({ impact: impact({ reports: hits('Sales overview', 'Store ranking') }) })))
      .toBe('Include this change. I understand it can break or change 2 reports that use these names (Sales overview and Store ranking).');
    expect(includeText(review({ impact: impact({ reports: hits('A', 'B', 'C', 'D') }) }))).toContain('(A, B, C and 1 more)');
    expect(includeText(review({ impact: impact({ reports: [] }) }))).toBe('Include this change. No report in this workspace uses these names, and I understand that reports elsewhere may.');
  });

  it('does not say that nothing is affected when part of the change cannot be tied to a report, or when nothing in it could be', () => {
    const general = 'Include this change. I understand this can change numbers or break reports that use these names.';
    expect(includeText(review({ impact: impact({ reports: [], unmapped: 2 }) }))).toBe(general);
    expect(includeText(review({ impact: impact({ reports: [], targets: [] }) }))).toBe(general);
  });

  it('says nothing about reports in the confirmation when no selected change needs review', () => {
    expect(reportsCaution([parsed()], reportsSummary())).toBe('');
    expect(reportsCaution([], undefined)).toBe('');
  });

  it('says in the confirmation that the reports were not checked, when they were not', () => {
    expect(reportsCaution([review()], undefined)).toBe('You have not checked which reports use these names.');
  });

  it('names the reports that the selected changes reach, each once, in the confirmation', () => {
    const second = review({ id: 'p-i21', itemId: 'i21', impact: impact({ reports: [reportHit({ id: 'r2', name: 'Store ranking' }), reportHit()] }) });
    expect(reportsCaution([review()], reportsSummary())).toBe('1 report in this workspace uses what these changes touch: Sales overview.');
    expect(reportsCaution([review(), second], reportsSummary())).toBe('2 reports in this workspace use what these changes touch: Sales overview and Store ranking.');
  });

  it('says in the confirmation that none of the connected reports uses what the changes touch, and that others may', () => {
    expect(reportsCaution([review({ impact: impact({ reports: [] }) })], reportsSummary({ connected: 2 })))
      .toBe('None of the 2 reports connected to this model in this workspace uses a field that these changes can break or change. Reports elsewhere may.');
  });

  it('says in the confirmation that no report is connected, rather than "none of the 0 reports"', () => {
    expect(reportsCaution([review({ impact: impact({ reports: [] }) })], reportsSummary({ connected: 0 })))
      .toBe('No report in this workspace is connected to this model. Reports elsewhere may use these names.');
  });

  it('admits in the confirmation that it could not tell, whenever one of the selected changes cannot be tied to the reports', () => {
    const unknown = 'The app could not tell which reports use all of these changes.';
    expect(reportsCaution([review({ impact: impact({ reports: [], unmapped: 1 }) })], reportsSummary())).toBe(unknown);
    expect(reportsCaution([review(), parsed(reviewProposal({ id: 'p-no-impact', itemId: 'i77' }))], reportsSummary())).toBe(unknown);
  });

  it('counts the reports that nothing can be said about: unreadable, not read at all, read in part', () => {
    expect(scanGaps(undefined)).toEqual({ unreadable: 0, notRead: 0, partial: 0, total: 0, more: false });
    expect(scanGaps(reportsSummary())).toMatchObject({ total: 0 });
    expect(scanGaps(reportsSummary({ unreadableCount: 3, workspaceReports: 9, inspected: 6, partial: 1 }))).toEqual({ unreadable: 3, notRead: 3, partial: 1, total: 7, more: false });
    // The names that are listed count even when the server sent no total.
    expect(scanGaps(reportsSummary({ unreadable: [{ name: 'A', reason: '' }, { name: 'B', reason: '' }] })).unreadable).toBe(2);
    // A list that was cut with nothing left over to count is at least one report that was not read.
    expect(scanGaps(reportsSummary({ truncated: true }))).toMatchObject({ notRead: 1, more: true, total: 1 });
    expect(scanGaps(reportsSummary({ timedOut: true, workspaceReports: 10, inspected: 4 }))).toMatchObject({ notRead: 6, more: false });
  });

  it('says what could not be read in words, and what to do about it', () => {
    expect(gapsText(scanGaps(reportsSummary({ unreadableCount: 1 })))).toBe('1 report could not be read');
    expect(gapsText(scanGaps(reportsSummary({ unreadableCount: 2, partial: 1, workspaceReports: 5, inspected: 4 })))).toBe('2 reports could not be read, 1 report was read in part only and 1 report was not read');
    expect(gapsText(scanGaps(reportsSummary({ truncated: true })))).toBe('some reports were not read');
    expect(gapsAdvice(scanGaps(reportsSummary({ unreadableCount: 1 })))).toBe('1 report could not be read, so it may use what this changes. Check it by hand, or in the lineage view of the workspace.');
    expect(gapsAdvice(scanGaps(reportsSummary({ truncated: true })))).toBe('Some reports were not read, so they may use what this changes. Check them by hand, or in the lineage view of the workspace.');
  });

  it('keeps the general warning next to the box, and not "no report uses these names", when some reports could not be read', () => {
    const general = 'Include this change. I understand this can change numbers or break reports that use these names.';
    const none = review({ impact: impact({ reports: [] }) });
    expect(includeText(none, reportsSummary())).toBe('Include this change. No report in this workspace uses these names, and I understand that reports elsewhere may.');
    expect(includeText(none, reportsSummary({ unreadableCount: 1 }))).toBe(general);
    expect(includeText(none, reportsSummary({ partial: 1 }))).toBe(general);
    expect(includeText(none, reportsSummary({ truncated: true }))).toBe(general);
  });

  it('counts the reports that a list leaves out, next to the box and in the confirmation', () => {
    const cut = review({ impact: impact({ moreReports: 4 }) });
    expect(includeText(cut)).toBe('Include this change. I understand it can break or change 5 reports that use these names (Sales overview).');
    expect(reportsCaution([cut], reportsSummary())).toBe('5 reports in this workspace use what these changes touch: Sales overview.');
  });

  it('adds to the confirmation that some reports could not be read, whether or not a report was found', () => {
    const gaps = reportsSummary({ unreadableCount: 2 });
    expect(reportsCaution([review()], gaps)).toBe('1 report in this workspace uses what these changes touch: Sales overview. 2 reports could not be read, so they may use what this changes. Check them by hand, or in the lineage view of the workspace.');
    expect(reportsCaution([review({ impact: impact({ reports: [] }) })], gaps)).toBe(
      'None of the 2 reports connected to this model that could be read uses a field that these changes can break or change. 2 reports could not be read, so they may use what this changes. Check them by hand, or in the lineage view of the workspace. Reports elsewhere may too.',
    );
  });

  it('reads what an older server did not send: no count of unreadable reports, none read in part, no reports left out, no worst effect', () => {
    const state = improveStateFrom({
      ...statePayload({ proposals: [reviewProposal({ impact: { targets: [], unmapped: 0, reports: [] } as never })] }),
      reports: { ...reportsSummary(), unreadable: [{ name: 'A', reason: 'no' }], unreadableCount: undefined, partial: undefined },
    });
    expect(state.reports).toMatchObject({ unreadableCount: 1, partial: 0 });
    expect(state.proposals[0].impact).toEqual({ targets: [], unmapped: 0, reports: [], moreReports: 0 });
  });
});

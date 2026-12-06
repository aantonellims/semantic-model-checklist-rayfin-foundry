import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ReadinessCard } from '@/ReadinessCard';
import { ProgressChip } from '@/ProgressChip';
import { describeProgress, earnsReason, type Readiness, type ShowstopperEntry } from '@/review-data';
import { TierBadge } from '@/TierBadge';
import { readiness as readinessOf } from '@/test/harness';

const sections = [{
  id: 's1', title: 'Semantic Model Optimization', scope: 'model',
  items: [
    { id: 'i01', text: '⚠️Use star schema with clear fact and dimension tables', critical: true },
    { id: 'i57', text: '⚠️Measures return correct results', critical: true },
    { id: 'i70', text: '⚠️Write 8-10 realistic business questions', critical: true },
    { id: 'i22', text: '⚠️Ensure selected tables match the Data Agent', critical: true },
  ],
}];
const entry = (itemId: string, state: ShowstopperEntry['state'], status: string, why = `Why ${itemId} matters.`, gain = 0): ShowstopperEntry => ({ itemId, state, status, why, gain });

function setup(readiness: Readiness) {
  const calls = { onOpenItem: vi.fn(), onOpenEvaluate: vi.fn() };
  render(<ReadinessCard readiness={readiness} sections={sections} {...calls} />);
  return { ...calls, card: within(screen.getByRole('region', { name: /Ready to enable|Can be enabled|Almost ready|Not ready yet|Finish the review/ })) };
}

describe('the readiness card', () => {
  it('says that a model can be enabled, with the score, its band and what to look at', () => {
    const { card } = setup(readinessOf({ caveats: ['The model has not been tested with questions yet. Evaluate it to earn up to 35 more points.'] }));
    expect(screen.getByRole('heading', { name: 'Can be enabled, with caveats' })).toBeVisible();
    expect(card.getByText('Copilot readiness')).toBeVisible();
    expect(card.getByText('Readiness score:').parentElement).toHaveTextContent('74 %');
    expect(card.getByText('Medium')).toBeVisible();
    expect(card.getByText(/Nothing stops you from enabling this model\. There is one caveat below/)).toBeVisible();
    const caveats = card.getByRole('group', { name: 'Worth a look' });
    expect(within(caveats).getByText(/has not been tested with questions yet/)).toBeVisible();
    expect(card.getByText(/You do not need 100 %\. Nothing stops you from enabling the model/)).toBeVisible();
  });

  it('says that the score is low, next to a verdict that nothing stops the model, so that the two never seem to disagree', () => {
    const { card } = setup(readinessOf({ score: 32, band: 'low', caveats: ['The model has not been tested with questions yet. Evaluate it to earn up to 35 more points.'] }));
    expect(screen.getByRole('heading', { name: 'Can be enabled, with caveats' })).toBeVisible();
    expect(card.getByText('Readiness score:').parentElement).toHaveTextContent('32 %');
    expect(card.getByText(/Nothing stops you from enabling this model, but the score is low: there is little evidence yet that Copilot will answer well\. Read the caveat below, then decide\./)).toBeVisible();
  });

  it('reassures about a model that is ready, and has nothing to look at', () => {
    const { card } = setup(readinessOf({ verdict: 'ready', score: 92, band: 'high', caveats: [], evaluation: { state: 'ok', score: 0.9, counted: true, points: 31.5, max: 35 } }));
    expect(screen.getByRole('heading', { name: 'Ready to enable' })).toBeVisible();
    expect(card.getByText(/No showstopper is open and the model did well when it was tested/)).toBeVisible();
    expect(card.queryByRole('group', { name: 'Worth a look' })).toBeNull();
    expect(card.getByText('Readiness score:').parentElement).toHaveTextContent('92 %');
  });

  it('shows where the score comes from: the points of each part, and how the checks of each kind stand', () => {
    const { card } = setup(readinessOf({ evaluation: { state: 'ok', score: 0.93, counted: true, points: 32.6, max: 35 } }));
    const parts = card.getByRole('list', { name: 'Where the score comes from' });
    const rows = within(parts).getAllByRole('listitem').map((row) => row.textContent);
    expect(rows[0]).toContain('Showstoppers');
    expect(rows[0]).toContain('2 of 2 pass');
    expect(rows[0]).toContain('45 of 45');
    expect(rows[1]).toContain('93 % on the current model');
    expect(rows[1]).toContain('32.6 of 35');
    expect(rows[2]).toContain('6 of 10 pass, 2 warn, 2 fail');
    expect(rows[2]).toContain('10.5 of 15');
    expect(rows[3]).toContain('3 of 6 pass, 1 warn, 2 fail');
    expect(within(parts).getByRole('progressbar', { name: 'Showstoppers: 45 of 45 points' })).toHaveAttribute('max', '45');
    expect(within(parts).getByRole('progressbar', { name: 'Important checks: 10.5 of 15 points' })).toHaveAttribute('value', '10.5');
  });

  it('offers to evaluate the model when no evaluation counts, and says why one that is old does not', () => {
    const { card, onOpenEvaluate } = setup(readinessOf());
    expect(card.getByText('Not evaluated yet')).toBeVisible();
    fireEvent.click(card.getByRole('button', { name: 'Open Evaluate' }));
    expect(onOpenEvaluate).toHaveBeenCalledTimes(1);
  });

  it('does not count an evaluation made before the model changed, and offers the same way on', () => {
    const { card } = setup(readinessOf({ evaluation: { state: 'stale', score: 0.9, counted: false, points: 0, max: 35 } }));
    expect(card.getByText('Out of date: the model changed since')).toBeVisible();
    expect(card.getByRole('button', { name: 'Open Evaluate' })).toBeVisible();
  });

  it('lists a showstopper that fails with why it matters, holds the score, and opens its finding', () => {
    const { card, onOpenItem } = setup(readinessOf({
      verdict: 'blocked', score: 74, band: 'medium', blocking: ['i57'], caveats: [],
      showstoppers: [entry('i01', 'passed', 'pass'), entry('i57', 'failing', 'fail', 'If key measures return errors, every answer built on them is wrong.', 7.5)],
    }));
    expect(screen.getByRole('heading', { name: 'Not ready yet' })).toBeVisible();
    expect(card.getByText(/1 showstopper is worth fixing first, or checking and marking done\. Everything else can wait, and nothing here stops you from enabling the model/)).toBeVisible();
    const list = card.getByRole('list', { name: 'Showstoppers' });
    const failing = within(list).getAllByRole('listitem').find((item) => item.getAttribute('data-state') === 'failing');
    expect(failing).toHaveTextContent('Measures return correct results');
    expect(failing).toHaveTextContent('Fails: worth fixing first · worth about 7.5 points');
    expect(failing).toHaveTextContent('If key measures return errors, every answer built on them is wrong.');
    fireEvent.click(within(failing as HTMLElement).getByRole('button', { name: 'Open the finding of i57' }));
    expect(onOpenItem).toHaveBeenCalledExactlyOnceWith('i57');
    const passed = within(list).getAllByRole('listitem').find((item) => item.getAttribute('data-state') === 'passed');
    expect(within(passed as HTMLElement).queryByRole('button')).toBeNull();
    expect(passed).not.toHaveTextContent('Why i01 matters');
    expect(passed).not.toHaveTextContent('worth about');
  });

  it('says that a model which answers well is almost ready, with what its showstopper is worth, and holds the score below High and no lower', () => {
    const { card } = setup(readinessOf({
      verdict: 'blocked', close: true, score: 79, band: 'medium', cap: { at: 79, reason: 'blocked' }, potential: 92, blocking: ['i57'], caveats: [],
      evaluation: { state: 'ok', score: 0.9, counted: true, points: 31.5, max: 35 },
      showstoppers: [entry('i01', 'passed', 'pass'), entry('i57', 'failing', 'fail', 'If key measures return errors, every answer built on them is wrong.', 7.5)],
    }));
    expect(screen.getByRole('heading', { name: 'Almost ready' })).toBeVisible();
    expect(screen.getByRole('region', { name: 'Almost ready' })).toHaveAttribute('data-verdict', 'blocked');
    expect(card.getByText('On its test questions the model scored 90 %. One showstopper is still open: fix it, or check it and mark it done. You can enable the model at any time. Putting it right would lift the score to about 92 %.')).toBeVisible();
    expect(card.getByText('Readiness score:').parentElement).toHaveTextContent('79 %');
    expect(card.getByText('Medium')).toBeVisible();
    expect(card.getByText('Held at 79 % while a showstopper fails (i57).')).toBeVisible();
    expect(card.getByText(/Fails: worth fixing first · worth about 7\.5 points/)).toBeVisible();
  });

  it('says that a score that no test questions stand behind is provisional', () => {
    const { card } = setup(readinessOf({
      verdict: 'blocked', score: 38, band: 'low', blocking: ['i57', 'i17'], caveats: [], evaluation: { state: 'none', counted: false, points: 0, max: 35 },
      showstoppers: [entry('i57', 'failing', 'fail', 'Why.', 7.5), entry('i17', 'failing', 'fail', 'Why.', 7.5)],
    }));
    expect(card.getByText('2 showstoppers are worth fixing first, or checking and marking done. Everything else can wait, and nothing here stops you from enabling the model: it is your decision. The score is provisional: no test questions stand behind it yet, and Evaluate is worth up to 35 more points.')).toBeVisible();
  });

  it('no longer says so once the model was tested', () => {
    const { card } = setup(readinessOf({
      verdict: 'blocked', score: 59, band: 'low', blocking: ['i57', 'i17'], caveats: [], evaluation: { state: 'low', score: 0.6, counted: true, points: 21, max: 35 },
      showstoppers: [entry('i57', 'failing', 'fail', 'Why.', 7.5), entry('i17', 'failing', 'fail', 'Why.', 7.5)],
    }));
    expect(card.getByText(/2 showstoppers are worth fixing first/)).toBeVisible();
    expect(card.queryByText(/The score is provisional/)).toBeNull();
  });

  it('says how many showstoppers stand in the way of a model that is almost ready, and what fixing them is worth', () => {
    const { card } = setup(readinessOf({
      verdict: 'blocked', close: true, score: 79, band: 'medium', cap: { at: 79, reason: 'blocked' }, potential: 96, blocking: ['i57', 'i70'], caveats: [],
      evaluation: { state: 'ok', score: 0.93, counted: true, points: 32.6, max: 35 },
      showstoppers: [entry('i57', 'failing', 'fail', 'Why.', 7.5), entry('i70', 'failing', 'fail', 'Why.', 7.5)],
    }));
    expect(card.getByText(/On its test questions the model scored 93 %\. 2 showstoppers are still open: fix them, or check them and mark them done\. You can enable the model at any time\. Putting them right would lift the score to about 96 %\./)).toBeVisible();
  });

  it('does not promise a lift that the score could not show, and does not repeat what it earned', () => {
    const { card } = setup(readinessOf({
      verdict: 'blocked', close: true, score: 79, band: 'medium', cap: { at: 79, reason: 'blocked' }, potential: 79, blocking: ['i57'], caveats: [],
      evaluation: { state: 'ok', score: 0.9, counted: true, points: 31.5, max: 35 }, showstoppers: [entry('i57', 'failing', 'fail', 'Why.', 7.5)],
    }));
    expect(card.getByText('On its test questions the model scored 90 %. One showstopper is still open: fix it, or check it and mark it done. You can enable the model at any time.')).toBeVisible();
    expect(card.queryByText(/would lift the score/)).toBeNull();
  });

  it('puts what stops the approval first, then what waits, then what passes', () => {
    const { card } = setup(readinessOf({
      showstoppers: [entry('i01', 'passed', 'pass'), entry('i70', 'warning', 'warn', 'Why.', 3.8), entry('i57', 'failing', 'fail', 'Why.', 7.5), entry('i22', 'not_assessed', 'not run')],
    }));
    const items = within(card.getByRole('list', { name: 'Showstoppers' })).getAllByRole('listitem');
    expect(items.map((item) => item.getAttribute('data-item'))).toEqual(['i57', 'i22', 'i70', 'i01']);
    expect(items[2]).toHaveTextContent('Warning: does not stop you · worth about 3.8 points');
  });

  it('says that a score is held while a showstopper that still fails counts as handled only by the person\'s decision, or while the evaluation is below its threshold', () => {
    const { card } = setup(readinessOf({ score: 79, band: 'medium', cap: { at: 79, reason: 'confirmed' }, confirmed: ['i57'], showstoppers: [entry('i57', 'confirmed', 'fail')] }));
    expect(card.getByText('Held at 79 % while a showstopper that still fails counts as handled only by your decision (i57).')).toBeVisible();
    expect(card.queryByText(/while a showstopper fails/)).toBeNull();
  });

  it('says what the person decided about a showstopper, and how many points the decisions add to the score', () => {
    const { card } = setup(readinessOf({
      score: 79, band: 'medium', confirmed: ['i57'], decisions: { done: 1, kept: 2, points: 4.6 },
      showstoppers: [{ ...entry('i57', 'confirmed', 'fail'), decision: 'kept' }, { ...entry('i70', 'warning', 'warn'), decision: 'kept' }, { ...entry('i01', 'warning', 'warn'), decision: 'done' }],
    }));
    const items = within(card.getByRole('list', { name: 'Showstoppers' })).getAllByRole('listitem');
    expect(items.map((item) => item.getAttribute('data-item'))).toEqual(['i57', 'i70', 'i01']);
    expect(items[0]).toHaveTextContent('Fails, but you kept it as it is');
    expect(items[1]).toHaveTextContent('Warning, kept as it is: counts as handled');
    expect(items[1]).not.toHaveTextContent('worth about');
    expect(items[2]).toHaveTextContent('Warning, marked done: counts as handled');
    expect(card.getByText('Your decisions count as handled: 2 findings kept as they are and 1 finding marked done add 4.6 points to the score.')).toBeVisible();
  });

  it('says nothing about decisions when the person made none', () => {
    const { card } = setup(readinessOf());
    expect(card.queryByText(/Your decisions count as handled/)).toBeNull();
  });

  it('shows the score with one decimal, so that half a point shows', () => {
    const { card } = setup(readinessOf({ score: 38, exact: 38.3, band: 'medium', checksOnly: true, checksMax: 50 }));
    expect(card.getByText('Readiness score:').parentElement).toHaveTextContent('38.3 of 50');
  });

  it('shows the whole score when an older server sends no decimal', () => {
    const { card } = setup(readinessOf({ score: 38, band: 'medium', checksOnly: true, checksMax: 50 }));
    expect(card.getByText('Readiness score:').parentElement).toHaveTextContent('38 of 50');
  });

  it('says that a score is held while the last evaluation is below its threshold', () => {
    const { card } = setup(readinessOf({ score: 79, band: 'medium', cap: { at: 79, reason: 'evaluation' }, evaluation: { state: 'low', score: 0.6, counted: true, points: 21, max: 35 } }));
    expect(card.getByText('Held at 79 % while the last evaluation is below its threshold.')).toBeVisible();
  });

  it('says what was earned underneath a held score and what each check gained, so that fixes that do not move the number are seen to count', () => {
    const { card } = setup(readinessOf({
      verdict: 'blocked', score: 39, exact: 39, earned: 43.2, band: 'medium', checksOnly: true, checksMax: 50, cap: { at: 39, reason: 'blocked' }, blocking: ['i57'], caveats: [],
      since: '2026-12-06T10:00:00.000Z', gains: [{ itemId: 'i01', points: 0.3 }, { itemId: 'i70', points: -0.1 }],
      showstoppers: [entry('i01', 'passed', 'pass'), entry('i57', 'failing', 'fail', 'Why.', 6), entry('i70', 'warning', 'warn', 'Why.', 1)],
    }));
    expect(card.getByText('Readiness score:').parentElement).toHaveTextContent('39 of 50');
    expect(card.getByText('Held at 39 of 50 while a showstopper fails (i57).')).toBeVisible();
    expect(card.getByText(/^Underneath, the points earned are/)).toHaveTextContent('Underneath, the points earned are 43.2 of 50: every fix still adds to them, and the score shows them once nothing holds it.');
    expect(card.getByText(/^Since the review was first complete \(.+\), the checks gained 0\.2 points, underneath the hold:$/)).toBeVisible();
    const gains = within(card.getByRole('list', { name: 'What each check gained or lost since the review was first complete' })).getAllByRole('listitem');
    expect(gains.map((row) => row.textContent)).toEqual(['+0.3i01 Use star schema with clear fact and dimension tables', '−0.1i70 Write 8-10 realistic business questions']);
  });

  it('totals every check that moved, and names twelve of them with one line for the rest', () => {
    const gains = Array.from({ length: 15 }, (_, index) => ({ itemId: `i${String(index + 10).padStart(2, '0')}`, points: 0.2 }));
    const { card } = setup(readinessOf({ since: '2026-12-06T10:00:00.000Z', gains }));
    expect(card.getByText(/^Since the review was first complete \(.+\), the checks gained 3 points:$/)).toBeVisible();
    const rows = within(card.getByRole('list', { name: 'What each check gained or lost since the review was first complete' })).getAllByRole('listitem');
    expect(rows).toHaveLength(13);
    expect(rows[12]).toHaveTextContent('and 3 more checks (+0.6)');
  });

  it('says what the fixes earned without speaking of a hold when nothing holds the score', () => {
    const { card } = setup(readinessOf({ since: '2026-12-06T10:00:00.000Z', gains: [{ itemId: 'i57', points: 6 }] }));
    expect(card.getByText(/^Since the review was first complete \(.+\), the checks gained 6 points:$/)).toBeVisible();
    expect(card.queryByText(/Underneath, the points earned/)).toBeNull();
  });

  it('says nothing about what was earned underneath or since when an older server does not tell it', () => {
    const { card } = setup(readinessOf({ cap: { at: 79, reason: 'evaluation' }, score: 79 }));
    expect(card.queryByText(/Underneath, the points earned/)).toBeNull();
    expect(card.queryByText(/Since the review was first complete/)).toBeNull();
  });

  it('never writes an evaluation under its threshold as the threshold: 79.6 % is not "80 %"', () => {
    const { card } = setup(readinessOf({ score: 79, band: 'medium', cap: { at: 79, reason: 'evaluation' }, evaluation: { state: 'low', score: 0.796, counted: true, points: 27.9, max: 35 } }));
    const rows = within(card.getByRole('list', { name: 'Where the score comes from' })).getAllByRole('listitem').map((row) => row.textContent);
    expect(rows[1]).toContain('79.6 % on the current model');
  });

  it('says in words, never only in colour, what each showstopper stands for', () => {
    const { card } = setup(readinessOf({
      showstoppers: [entry('i01', 'passed', 'pass'), entry('i57', 'warning', 'warn'), entry('i70', 'confirmed', 'fail'), entry('i22', 'not_applicable', 'not_applicable')],
    }));
    const list = card.getByRole('list', { name: 'Showstoppers' });
    const items = within(list).getAllByRole('listitem');
    expect(items).toHaveLength(3);
    expect(items[0]).toHaveTextContent('Fails, but you marked it done: not re-verified');
    expect(items[1]).toHaveTextContent('Warning: does not stop you');
    expect(items[2]).toHaveTextContent('Passed');
    expect(card.getByText('Does not apply to this review: i22.')).toBeVisible();
  });

  it('calls a review that is not complete provisional, and says how many checks have no result', () => {
    const { card } = setup(readinessOf({ verdict: 'incomplete', missing: 3, errored: 1, caveats: [] }));
    expect(screen.getByRole('heading', { name: 'Finish the review' })).toBeVisible();
    expect(card.getByText('4 checks have no result yet, so the score is provisional.')).toBeVisible();
    expect(card.getByText('Provisional until every check has a result.')).toBeVisible();
  });

  it('shows the score out of 50, with a note, while no evaluation counts yet', () => {
    const { card } = setup(readinessOf({ score: 41, band: 'medium', checksOnly: true, checksMax: 50 }));
    expect(card.getByText('Readiness score:').parentElement).toHaveTextContent('Readiness score: 41 of 50');
    expect(card.getByText(/From the checks alone: the evaluation can add up to \d+ more points, and none of it is needed to enable the model\./)).toBeVisible();
  });

  it('shows the score as a percentage once an evaluation counts', () => {
    const { card } = setup(readinessOf({ score: 74, band: 'medium' }));
    expect(card.getByText('Readiness score:').parentElement).toHaveTextContent('Readiness score: 74 %');
    expect(card.queryByText(/From the checks alone/)).toBeNull();
  });

  it('names a kind of check that was left out instead of showing a bar for it, and says that the score covers only what was checked', () => {
    const base = readinessOf();
    const { card } = setup(readinessOf({
      score: 38, band: 'medium', checksOnly: true, checksMax: 45,
      tiers: { ...base.tiers, nice: { ...base.tiers.nice, total: 0, applicable: 0, passed: 0, warned: 0, failed: 0, points: 0, max: 0, skipped: 18 } },
      caveats: ['18 checks were skipped by choice (nice to have), so the score covers only the checks that ran. Include them again to complete the review.'],
    }));
    const parts = within(card.getByRole('list', { name: 'Where the score comes from' }));
    expect(parts.getAllByRole('listitem').map((row) => row.textContent)[3]).toBe('Nice to have Skipped by choice (18 checks)');
    expect(parts.queryByRole('progressbar', { name: /Nice to have/ })).toBeNull();
    expect(card.getByText('Readiness score:').parentElement).toHaveTextContent('Readiness score: 38 of 45');
    expect(within(card.getByRole('group', { name: 'Worth a look' })).getByText(/18 checks were skipped by choice/)).toBeVisible();
    expect(card.getByText('How is the score worked out?').closest('details')).toHaveTextContent('Checks that you chose to skip are not scored: when a whole kind is skipped, its points are left out');
  });

  it('says how many checks of a kind were skipped when the others of the kind were checked, and keeps the explanation to itself when nothing was', () => {
    const base = readinessOf();
    const { card } = setup(readinessOf({ tiers: { ...base.tiers, important: { ...base.tiers.important, skipped: 4 } } }));
    expect(within(card.getByRole('list', { name: 'Where the score comes from' })).getAllByRole('listitem')[2]).toHaveTextContent('6 of 10 pass, 2 warn, 2 fail · 4 skipped by choice');
    expect(within(card.getByRole('list', { name: 'Where the score comes from' })).getByRole('progressbar', { name: 'Important checks: 10.5 of 15 points' })).toBeVisible();
  });

  it('does not talk about skipped checks when none were', () => {
    const { card } = setup(readinessOf());
    expect(card.getByText('How is the score worked out?').closest('details')).not.toHaveTextContent('skip');
  });

  it('explains how the score is worked out', () => {
    const { card } = setup(readinessOf());
    const how = card.getByText('How is the score worked out?').closest('details') as HTMLElement;
    expect(how).toHaveTextContent('up to 50 (30 for the showstoppers, 15 for the important checks and 5 for the nice-to-have ones)');
    expect(how).toHaveTextContent('the evaluation of the model on questions earns the other 50');
    expect(how).toHaveTextContent('A warning earns at least half of it, and more when the check counted what is already in place: a warning that is 90 % in place earns 90 % of its share (only a pass earns all of it).');
    expect(how).toHaveTextContent('A failure earns what is in place, up to 45 %, when the check counted it, and nothing otherwise. A warning or a failure that you mark done, or keep as it is after reading it, counts as handled and earns its whole share, except a showstopper that still fails: it earns at least half, until a run confirms it.');
    expect(how).toHaveTextContent('it is held at 79 then, and never lower than the points that were earned');
  });

  it('says how far along the open checks of a kind are when some of them counted what is already in place, and says nothing of the others', () => {
    const base = readinessOf();
    const { card } = setup(readinessOf({ tiers: { ...base.tiers, important: { ...base.tiers.important, counted: 3, inPlace: 88 } } }));
    const rows = within(card.getByRole('list', { name: 'Where the score comes from' })).getAllByRole('listitem').map((row) => row.textContent);
    expect(rows[2]).toContain('6 of 10 pass, 2 warn, 2 fail · already in place: 88 % on average in the 3 open checks that measure it');
    expect(rows[0]).not.toContain('already in place');
    expect(rows[3]).not.toContain('already in place');
  });

  it('says it of one open check without an average', () => {
    const base = readinessOf();
    const { card } = setup(readinessOf({ tiers: { ...base.tiers, important: { ...base.tiers.important, counted: 1, inPlace: 75 } } }));
    const rows = within(card.getByRole('list', { name: 'Where the score comes from' })).getAllByRole('listitem').map((row) => row.textContent);
    expect(rows[2]).toContain('· already in place: 75 % in the open check that measures it');
  });
});

describe('what a warning or a failure counted as in place', () => {
  const progress = { parts: [{ what: 'tables', done: 12, of: 13 }, { what: 'columns', done: 81, of: 83 }], percent: 95, earns: 95 };

  it('is a chip next to the verdict that says how far along the check is, and what was counted and what it earns are in its tooltip', () => {
    render(<ProgressChip progress={progress} />);
    const chip = screen.getByText('95 % in place');
    expect(chip).toHaveAttribute('title', 'In place: tables 12 of 13, columns 81 of 83. This check earns 95 % of its points.');
    expect(describeProgress(progress)).toBe('tables 12 of 13, columns 81 of 83');
  });

  it('says why a check earns another share than what is in place: the half a warning keeps, or the most a warning or a failure earns', () => {
    expect(earnsReason({ percent: 0, earns: 50 })).toBe(': a warning keeps at least half of them');
    expect(earnsReason({ percent: 99, earns: 95 })).toBe(': a warning earns 95 % of them at most');
    expect(earnsReason({ percent: 75, earns: 45 })).toBe(': a failure earns 45 % of them at most');
    expect(earnsReason({ percent: 80, earns: 80 })).toBe('');
    render(<ProgressChip progress={{ parts: [{ what: 'dimension tables', done: 0, of: 4 }], percent: 0, earns: 50 }} />);
    expect(screen.getByText('0 % in place')).toHaveAttribute('title', 'In place: dimension tables 0 of 4. This check earns 50 % of its points: a warning keeps at least half of them.');
  });
});

describe('the tier badge', () => {
  it('marks a showstopper and a nice-to-have check with words, and leaves an important one without a badge', () => {
    const { container } = render(<><TierBadge tier="showstopper" /><TierBadge tier="nice" /><TierBadge tier="important" /></>);
    expect(screen.getByText('Showstopper')).toHaveAttribute('title', expect.stringContaining('It never stops you from enabling the model.'));
    expect(screen.getByText('Nice to have')).toHaveAttribute('title', expect.stringContaining('never stops the final approval'));
    expect(container.textContent).toBe('Showstopper: Nice to have: ');
  });
});

import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ReadinessCard } from '@/ReadinessCard';
import type { Readiness, ShowstopperEntry } from '@/review-data';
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
const entry = (itemId: string, state: ShowstopperEntry['state'], status: string, why = `Why ${itemId} matters.`): ShowstopperEntry => ({ itemId, state, status, why });

function setup(readiness: Readiness) {
  const calls = { onOpenItem: vi.fn(), onOpenEvaluate: vi.fn() };
  render(<ReadinessCard readiness={readiness} sections={sections} {...calls} />);
  return { ...calls, card: within(screen.getByRole('region', { name: /Ready to enable|Can be enabled|Not ready yet|Finish the review/ })) };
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
    expect(card.getByText(/You do not need 100 %\. Only a failing showstopper stops the final approval/)).toBeVisible();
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
      verdict: 'blocked', score: 59, band: 'low', cap: { at: 59, reason: 'blocked' }, blocking: ['i57'], caveats: [],
      showstoppers: [entry('i01', 'passed', 'pass'), entry('i57', 'failing', 'fail', 'If key measures return errors, every answer built on them is wrong.')],
    }));
    expect(screen.getByRole('heading', { name: 'Not ready yet' })).toBeVisible();
    expect(card.getByText(/1 showstopper must be fixed first, or checked and marked done by you\. Everything else can wait/)).toBeVisible();
    expect(card.getByText('Held at 59 while a showstopper stops the final approval.')).toBeVisible();
    const list = card.getByRole('list', { name: 'Showstoppers' });
    const failing = within(list).getAllByRole('listitem').find((item) => item.getAttribute('data-state') === 'failing');
    expect(failing).toHaveTextContent('Measures return correct results');
    expect(failing).toHaveTextContent('Fails: stops the final approval');
    expect(failing).toHaveTextContent('If key measures return errors, every answer built on them is wrong.');
    fireEvent.click(within(failing as HTMLElement).getByRole('button', { name: 'Open the finding of i57' }));
    expect(onOpenItem).toHaveBeenCalledExactlyOnceWith('i57');
    const passed = within(list).getAllByRole('listitem').find((item) => item.getAttribute('data-state') === 'passed');
    expect(within(passed as HTMLElement).queryByRole('button')).toBeNull();
    expect(passed).not.toHaveTextContent('Why i01 matters');
  });

  it('says that a score is held until the showstoppers that were marked done are checked again', () => {
    const { card } = setup(readinessOf({ score: 79, band: 'medium', cap: { at: 79, reason: 'confirmed' }, confirmed: ['i57'], showstoppers: [entry('i57', 'confirmed', 'fail')] }));
    expect(card.getByText('Held at 79 until the showstoppers you marked done are checked again.')).toBeVisible();
    expect(card.queryByText(/while a showstopper stops the final approval/)).toBeNull();
  });

  it('says in words, never only in colour, what each showstopper stands for', () => {
    const { card } = setup(readinessOf({
      showstoppers: [entry('i01', 'passed', 'pass'), entry('i57', 'warning', 'warn'), entry('i70', 'confirmed', 'fail'), entry('i22', 'not_applicable', 'not_applicable')],
    }));
    const list = card.getByRole('list', { name: 'Showstoppers' });
    const items = within(list).getAllByRole('listitem');
    expect(items).toHaveLength(3);
    expect(items[0]).toHaveTextContent('Passed');
    expect(items[1]).toHaveTextContent('Warning: does not stop you');
    expect(items[2]).toHaveTextContent('Fails, but you marked it done: not re-verified');
    expect(card.getByText('Does not apply to this review: i22.')).toBeVisible();
  });

  it('calls a review that is not complete provisional, and says how many checks have no result', () => {
    const { card } = setup(readinessOf({ verdict: 'incomplete', missing: 3, errored: 1, caveats: [] }));
    expect(screen.getByRole('heading', { name: 'Finish the review' })).toBeVisible();
    expect(card.getByText('4 checks have no result yet, so the score is provisional.')).toBeVisible();
    expect(card.getByText('Provisional until every check has a result.')).toBeVisible();
  });

  it('explains how the score is worked out', () => {
    const { card } = setup(readinessOf());
    const how = card.getByText('How is the score worked out?').closest('details') as HTMLElement;
    expect(how).toHaveTextContent('45 for the showstoppers, 35 for the evaluation');
    expect(how).toHaveTextContent('the score is held at 59');
  });
});

describe('the tier badge', () => {
  it('marks a showstopper and a nice-to-have check with words, and leaves an important one without a badge', () => {
    const { container } = render(<><TierBadge tier="showstopper" /><TierBadge tier="nice" /><TierBadge tier="important" /></>);
    expect(screen.getByText('Showstopper')).toHaveAttribute('title', expect.stringContaining('the final approval stays locked'));
    expect(screen.getByText('Nice to have')).toHaveAttribute('title', expect.stringContaining('never stops the final approval'));
    expect(container.textContent).toBe('Showstopper: Nice to have: ');
  });
});

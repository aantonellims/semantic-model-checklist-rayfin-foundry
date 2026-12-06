import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CategoryScores } from '@/CategoryScores';
import type { CheckImpact, Finding, Section } from '@/review-data';
import { categoryScores } from '@/sections';

const sections: Section[] = [
  { id: 's1', title: 'Semantic Model Optimization', scope: 'model', items: [{ id: 'i01', text: 'Star schema', critical: false }, { id: 'i02', text: 'Names', critical: false }, { id: 'i03', text: 'Memory', critical: false }] },
  { id: 's2', title: 'AI Data Schema (Prep for AI > Simplify data schema)', scope: 'model', items: [{ id: 'i17', text: 'Lean schema', critical: true }, { id: 'i18', text: 'Dependencies', critical: false }] },
  { id: 's3', title: 'Verified Answers (Prep for AI > Verified answers)', scope: 'model', items: [{ id: 'i25', text: 'Trigger questions', critical: false }] },
  { id: 's4', title: 'DAX Best Practices', scope: 'model', items: [{ id: 'i57', text: 'Key measures', critical: true }] },
];
const result = (itemId: string, status: string): Finding => ({ itemId, status, headline: '', evidence: '', recommendation: '', fixable: false });
const results = [result('i01', 'pass'), result('i02', 'warn'), result('i03', 'error'), result('i17', 'fail'), result('i18', 'pass'), result('i25', 'not_applicable'), result('i57', 'pass')];
const impact: Record<string, CheckImpact> = {
  i01: { weight: 0.5, cost: 0, gain: 0 }, i02: { weight: 0.5, cost: 0.2, gain: 0.2 }, i03: { weight: 0.3, cost: 0.3, gain: 0.3 },
  i17: { weight: 5, cost: 5, gain: 5 }, i18: { weight: 0.5, cost: 0, gain: 0 }, i57: { weight: 5, cost: 0, gain: 0 },
};

afterEach(() => vi.restoreAllMocks());

describe('the score of each category', () => {
  it('adds up what each check of a category earns and is worth, counts its verdicts, and leaves out the checks that do not apply', () => {
    const [model, schema, answers, dax] = categoryScores(sections, results, impact);
    expect(model).toMatchObject({ earned: 0.8, max: 1.3, passed: 1, warned: 1, failed: 0, open: 1, notApplicable: 0 });
    expect(schema).toMatchObject({ earned: 0.5, max: 5.5, passed: 1, failed: 1 });
    expect(answers).toMatchObject({ earned: 0, max: 0, notApplicable: 1 });
    expect(dax).toMatchObject({ earned: 5, max: 5, passed: 1 });
  });

  it('counts a decision as the readiness does: what is still to earn is what the decision did not add', () => {
    const [model] = categoryScores(sections, results, { ...impact, i02: { weight: 0.5, cost: 0.2, gain: 0 } });
    expect(model.earned).toBe(1);
  });

  it('adds up the unrounded shares, so that the categories make the score of the checks where rounded weights would not', () => {
    // Three checks worth 5 / 9 each in the first category and six in the second: rounded to 0.6, they would add up to 5.4 for 5 points.
    const many: Section[] = [
      { id: 'a', title: 'A', scope: 'model', items: ['i01', 'i02', 'i03'].map((id) => ({ id, text: id, critical: false })) },
      { id: 'b', title: 'B', scope: 'model', items: ['i04', 'i05', 'i06', 'i07', 'i08', 'i09'].map((id) => ({ id, text: id, critical: false })) },
    ];
    const share = 5 / 9;
    const exact = Object.fromEntries(many.flatMap((section) => section.items).map(({ id }, n) => [id, { weight: 0.6, cost: n === 0 ? 0.6 : 0, gain: n === 0 ? 0.6 : 0, share, earns: n === 0 ? 0 : share }]));
    const all = many.flatMap((section) => section.items).map(({ id }, n) => result(id, n === 0 ? 'fail' : 'pass'));
    const [a, b] = categoryScores(many, all, exact);
    expect([a.max, b.max, a.max + b.max]).toEqual([1.7, 3.3, 5]);
    expect([a.earned, b.earned]).toEqual([1.1, 3.3]);
    const [olderA, olderB] = categoryScores(many, all, Object.fromEntries(Object.entries(exact).map(([id, { weight, cost, gain }]) => [id, { weight, cost, gain }])));
    expect([olderA.max, olderB.max], 'a readiness saved before the unrounded shares still adds up its rounded weights').toEqual([1.8, 3.6]);
  });
});

describe('the card of the categories', () => {
  it('shows each category with its share, its band, its verdicts and its points, and one that does not apply as such', () => {
    render(<CategoryScores sections={sections} results={results} impact={impact} />);
    const card = screen.getByRole('region', { name: 'Readiness by category' });
    const tile = (id: string) => card.querySelector(`[data-category="${id}"]`) as HTMLElement;
    expect(tile('s1')).toHaveTextContent('Semantic Model Optimization62 %Medium1 pass · 1 warn · 1 not run0.8 of 1.3 pts');
    expect(tile('s1')).toHaveAttribute('data-band', 'medium');
    expect(tile('s2')).toHaveTextContent('AI Data Schema9 %Low1 pass · 1 fail0.5 of 5.5 pts');
    expect(tile('s3')).toHaveTextContent('Verified AnswersNot scored: its checks do not apply here, or could not be assessed in this run');
    expect(within(tile('s3')).getByRole('button', { name: 'Show the checks of Verified Answers' })).toBeVisible();
    expect(tile('s4')).toHaveAttribute('data-band', 'high');
    expect(within(tile('s4')).getByRole('img', { name: 'DAX Best Practices: 5 of 5 points' })).toBeVisible();
  });

  it('takes the person to the checks of a category', () => {
    const anchor = document.createElement('section');
    anchor.id = 'section-s2';
    anchor.innerHTML = '<h2 tabindex="-1">AI Data Schema</h2>';
    document.body.append(anchor);
    const scroll = vi.spyOn(window, 'scrollTo').mockImplementation(() => undefined);
    render(<CategoryScores sections={sections} results={results} impact={impact} />);
    fireEvent.click(screen.getByRole('button', { name: 'Show the checks of AI Data Schema' }));
    expect(scroll).toHaveBeenCalledOnce();
    expect(anchor.querySelector('h2')).toHaveFocus();
    anchor.remove();
  });

  it('shows nothing for a checklist of one category', () => {
    const { container } = render(<CategoryScores sections={sections.slice(0, 1)} results={results} impact={impact} />);
    expect(container).toBeEmptyDOMElement();
  });
});

import type { CheckImpact, Finding, Section } from '@/review-data';

/** The id of the card a section sits on, so the jump bar and the card agree on it. */
export const sectionAnchor = (section: Section) => `section-${section.id}`;

/** How many checks of a section have a verdict; one that could not finish does not count. */
export const assessedIn = (section: Section, results: Finding[]) =>
  section.items.filter((item) => results.some((result) => result.itemId === item.id && result.status !== 'error')).length;

/** "AI Data Schema (Prep for AI > Simplify data schema)" is "AI Data Schema" on a chip; the full title stays in the name and the tooltip. */
export const shortTitle = (title: string) => title.replace(/\s*\(.*\)\s*$/, '') || title;

/** Room kept above a section when the page scrolls to it. */
const MARGIN_ABOVE = 16;

/** Scrolls the app's own window (not the page around it when it is embedded) to a section and puts the keyboard focus on its title. */
export function jumpToSection(section: Section) {
  const target = document.getElementById(sectionAnchor(section));
  if (!target) return;
  const calm = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
  window.scrollTo({ top: Math.max(0, target.getBoundingClientRect().top + window.scrollY - MARGIN_ABOVE), behavior: calm ? 'auto' : 'smooth' });
  target.querySelector<HTMLElement>('h2')?.focus({ preventScroll: true });
}

/** How one category of the checklist stands: the points its checks earn of the points they are worth (on the scale of the score), and its verdicts. */
export type CategoryScore = {
  section: Section;
  earned: number;
  max: number;
  passed: number;
  warned: number;
  failed: number;
  notApplicable: number;
  /** Checks without a verdict yet: not run, or a run that could not finish. */
  open: number;
};

/**
 * Rounds each value to a tenth so that the rounded values add up to the rounded total, as a person adding up the categories expects: each is rounded down,
 * and the tenths left over go to the values that lost the most to that (largest remainder).
 */
function tenthsAddingUp(values: readonly number[]): number[] {
  const tenths = values.map((value) => value * 10);
  const floors = tenths.map((value) => Math.floor(value + 1e-9));
  let left = Math.round(tenths.reduce((sum, value) => sum + value, 0)) - floors.reduce((sum, value) => sum + value, 0);
  const order = tenths.map((value, index) => ({ index, rest: value - floors[index] })).sort((a, b) => b.rest - a.rest || a.index - b.index);
  for (const { index } of order) {
    if (left <= 0) break;
    floors[index] += 1;
    left -= 1;
  }
  return floors.map((value) => value / 10);
}

/**
 * The score of each category: every check that applies is worth its share of the score (`share` in the readiness, or `weight` in one saved before it), and earns
 * what its result and the person's decision earn (`earns`, or `weight - gain`), so the categories add up to the score of the checks: they are summed unrounded
 * and rounded together. A check that does not apply has no share.
 */
export function categoryScores(sections: readonly Section[], results: readonly Finding[], impact: Readonly<Record<string, CheckImpact>>): CategoryScore[] {
  const statusOf = new Map(results.map((result) => [result.itemId, result.status]));
  const scores = sections.map((section) => {
    const score: CategoryScore = { section, earned: 0, max: 0, passed: 0, warned: 0, failed: 0, notApplicable: 0, open: 0 };
    for (const item of section.items) {
      const status = statusOf.get(item.id);
      if (status === 'not_applicable') { score.notApplicable += 1; continue; }
      if (status === 'pass') score.passed += 1;
      else if (status === 'warn' || status === 'manual') score.warned += 1;
      else if (status === 'fail') score.failed += 1;
      else score.open += 1;
      const share = impact[item.id];
      if (share) {
        const exact = share.share !== undefined && share.earns !== undefined;
        score.max += exact ? share.share as number : share.weight;
        score.earned += exact ? share.earns as number : Math.max(0, share.weight - share.gain);
      }
    }
    return score;
  });
  const max = tenthsAddingUp(scores.map((score) => score.max));
  const earned = tenthsAddingUp(scores.map((score) => score.earned));
  return scores.map((score, index) => ({ ...score, max: max[index], earned: Math.min(earned[index], max[index]) }));
}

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
 * The score of each category: every check that applies is worth its share of the score (`weight` in the readiness), and earns that share less what is still
 * to earn (`gain`, which counts the person's decisions), so the categories add up to the score of the checks. A check that does not apply has no share.
 */
export function categoryScores(sections: readonly Section[], results: readonly Finding[], impact: Readonly<Record<string, CheckImpact>>): CategoryScore[] {
  const statusOf = new Map(results.map((result) => [result.itemId, result.status]));
  return sections.map((section) => {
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
        score.max += share.weight;
        score.earned += Math.max(0, share.weight - share.gain);
      }
    }
    return { ...score, earned: Math.round(score.earned * 10) / 10, max: Math.round(score.max * 10) / 10 };
  });
}

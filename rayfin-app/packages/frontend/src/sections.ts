import type { Finding, Section } from '@/review-data';

/** The id of the card a section sits on, so the jump bar and the card agree on it. */
export const sectionAnchor = (section: Section) => `section-${section.id}`;

/** How many checks of a section have a verdict; one that could not finish does not count. */
export const assessedIn = (section: Section, results: Finding[]) =>
  section.items.filter((item) => results.some((result) => result.itemId === item.id && result.status !== 'error')).length;

/** "AI Data Schema (Prep for AI > Simplify data schema)" is "AI Data Schema" on a chip; the full title stays in the name and the tooltip. */
export const shortTitle = (title: string) => title.replace(/\s*\(.*\)\s*$/, '') || title;

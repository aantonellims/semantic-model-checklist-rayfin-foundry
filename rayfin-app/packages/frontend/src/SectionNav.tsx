import type { Finding, Section } from '@/review-data';
import { assessedIn, sectionAnchor, shortTitle } from '@/sections';
import { card } from '@/ui';

const focusRing = 'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring';
/** Room kept above a section when the page scrolls to it. */
const MARGIN_ABOVE = 16;

/** Scrolls the app's own window (not the page around it when it is embedded) to a section and puts the keyboard focus on its title. */
function jumpTo(section: Section) {
  const target = document.getElementById(sectionAnchor(section));
  if (!target) return;
  const calm = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
  window.scrollTo({ top: Math.max(0, target.getBoundingClientRect().top + window.scrollY - MARGIN_ABOVE), behavior: calm ? 'auto' : 'smooth' });
  target.querySelector<HTMLElement>('h2')?.focus({ preventScroll: true });
}

/** One chip per section of the checklist, with how many of its checks have a verdict, so a long page can be crossed in one click. */
export function SectionNav({ sections, results }: { sections: Section[]; results: Finding[] }) {
  if (sections.length < 2) return null;
  return (
    <nav aria-label="Checklist sections" className={`${card} rise flex flex-wrap items-center gap-x-4 gap-y-2.5 px-5 py-4`}>
      <p className="text-sm font-semibold text-slate-900">Jump to a section</p>
      <ul className="flex flex-wrap gap-2">
        {sections.map((section) => {
          const assessed = assessedIn(section, results);
          const total = section.items.length;
          const complete = total > 0 && assessed === total;
          return (
            <li key={section.id}>
              <button type="button" title={section.title} aria-label={`${section.title}: ${assessed} of ${total} assessed`} onClick={() => jumpTo(section)}
                className={`inline-flex items-center gap-2 rounded-full border px-3 py-1.5 text-xs font-medium transition-colors ${focusRing} ${complete
                  ? 'border-emerald-200 bg-emerald-50 text-emerald-900 hover:bg-emerald-100'
                  : 'border-slate-200 bg-white text-slate-700 hover:border-primary/50 hover:bg-primary/5 hover:text-primary'}`}>
                <span>{shortTitle(section.title)}</span>
                <span className="tabular-nums opacity-70" aria-hidden>{assessed}/{total}</span>
              </button>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

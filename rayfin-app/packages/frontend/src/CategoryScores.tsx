import { ArrowDown, LayoutGrid } from 'lucide-react';
import { useId } from 'react';
import type { CheckImpact, Finding, Section } from '@/review-data';
import { categoryScores, jumpToSection, shortTitle, type CategoryScore } from '@/sections';
import { button, card, compact, iconTile } from '@/ui';

const MEDIUM_AT = 0.6;
const HIGH_AT = 0.8;

/** The band of a category, in the words and colours of the score: High from 80 %, Medium from 60 %. */
function bandOf(score: CategoryScore): { label: string; text: string; bar: string } {
  const share = score.max > 0 ? score.earned / score.max : 0;
  if (share >= HIGH_AT) return { label: 'High', text: 'text-emerald-700', bar: 'bg-emerald-500' };
  if (share >= MEDIUM_AT) return { label: 'Medium', text: 'text-amber-700', bar: 'bg-amber-500' };
  return { label: 'Low', text: 'text-rose-700', bar: 'bg-rose-500' };
}

const pts = (value: number) => (Number.isInteger(value) ? String(value) : value.toFixed(1));

/** "12 pass · 2 warn · 1 fail · 3 not run": how the checks of a category came out. */
function verdicts(score: CategoryScore): string {
  return [
    `${score.passed} pass`, ...(score.warned ? [`${score.warned} warn`] : []), ...(score.failed ? [`${score.failed} fail`] : []),
    ...(score.open ? [`${score.open} not run`] : []), ...(score.notApplicable ? [`${score.notApplicable} n/a`] : []),
  ].join(' · ');
}

/**
 * How each category of the checklist stands, next to the score of the whole model: the share of its points that its checks earn, its verdicts and a way to its
 * checks. The categories add up to the score of the checks, so a person sees at a glance what is in good shape and where the points are lost.
 */
export function CategoryScores({ sections, results, impact }: { sections: Section[]; results: Finding[]; impact: Readonly<Record<string, CheckImpact>> }) {
  const headingId = useId();
  const scores = categoryScores(sections, results, impact);
  if (scores.length < 2) return null;
  return (
    <section aria-labelledby={headingId} className={`${card} rise space-y-4 px-6 py-5`}>
      <div className="flex items-start gap-3">
        <span className={iconTile}><LayoutGrid className="size-[18px]" aria-hidden /></span>
        <div className="min-w-0">
          <h2 id={headingId} className="text-lg font-semibold text-slate-900">Readiness by category</h2>
          <p className="mt-0.5 text-sm text-slate-600">Each category of the checklist, with the share of its points that its checks earn. Together they make the score of the checks. Select a category to see its checks.</p>
        </div>
      </div>
      <ul className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {scores.map((score) => {
          const title = shortTitle(score.section.title);
          if (score.max <= 0) {
            // Every check of it is not applicable: either it does not apply, or it could not be assessed in this run (verified answers that Power BI would
            // not export). Its checks say which, so the tile does not claim either and leads to them.
            return (
              <li key={score.section.id} className="flex flex-col justify-between gap-2 rounded-xl border border-slate-200 bg-slate-50/70 p-4" data-category={score.section.id}>
                <p className="text-sm font-semibold text-slate-700" title={score.section.title}>{title}</p>
                <p className="text-xs text-slate-500">{score.open ? 'No result yet' : 'Not scored: its checks do not apply here, or could not be assessed in this run'}</p>
                {!score.open && (
                  <div className="mt-auto flex justify-end pt-1">
                    <button type="button" className={`${button} ${compact}`} aria-label={`Show the checks of ${title}`} onClick={() => jumpToSection(score.section)}>Checks<ArrowDown className="size-3.5" aria-hidden /></button>
                  </div>
                )}
              </li>
            );
          }
          const band = bandOf(score);
          const share = Math.round((score.earned / score.max) * 100);
          return (
            <li key={score.section.id} className="flex flex-col gap-2 rounded-xl border border-slate-200 bg-white p-4" data-category={score.section.id} data-band={band.label.toLowerCase()}>
              <p className="text-sm font-semibold text-slate-900" title={score.section.title}>{title}</p>
              <p className="flex items-baseline gap-2">
                <span className={`text-2xl font-semibold tabular-nums ${band.text}`}>{share} %</span>
                <span className={`text-xs font-semibold ${band.text}`}>{band.label}</span>
              </p>
              <div className="h-2 overflow-hidden rounded-full bg-slate-100" role="img" aria-label={`${title}: ${pts(score.earned)} of ${pts(score.max)} points`}>
                <div className={`h-full rounded-full ${band.bar}`} style={{ width: `${Math.min(100, share)}%` }} />
              </div>
              <p className="text-xs text-slate-600">{verdicts(score)}</p>
              <div className="mt-auto flex items-center justify-between gap-2 pt-1">
                <span className="text-xs tabular-nums text-slate-500">{pts(score.earned)} of {pts(score.max)} pts</span>
                <button type="button" className={`${button} ${compact}`} aria-label={`Show the checks of ${title}`} onClick={() => jumpToSection(score.section)}>Checks<ArrowDown className="size-3.5" aria-hidden /></button>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

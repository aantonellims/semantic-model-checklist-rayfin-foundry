import { Layers, TriangleAlert } from 'lucide-react';
import { percent, plural, type CoverageArea, type EvalCoverage } from '@/eval-data';
import { Chip } from '@/evaluate/chips';
import { callout } from '@/ui';

/** "Sales", "Sales and Stock", "Sales, Stock and Orders": names as a person would say them, and not a long list. */
function said(names: string[], max = 4): string {
  const shown = names.length > max ? names.slice(0, max) : names;
  const text = shown.length < 2 ? shown.join('') : `${shown.slice(0, -1).join(', ')} and ${shown.at(-1)}`;
  return names.length > max ? `${shown.join(', ')} and ${names.length - max} more` : text;
}

function AreaRow({ area, most, blind }: { area: CoverageArea; most: number; blind: boolean }) {
  const none = area.questions === 0;
  return (
    <li className="space-y-1">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 text-sm">
        <span className="flex flex-wrap items-center gap-2 font-medium text-slate-900">
          {area.name}
          {area.mentioned && <Chip tone="sky" title="The business context names this area, so it gets a larger share of the questions.">Named in your context</Chip>}
          {blind && <Chip tone="amber" title="None of its measures is in the AI data schema, so the assistant cannot see them.">Hidden from the AI</Chip>}
          {none && !blind && <Chip tone="rose">No question yet</Chip>}
        </span>
        <span className="tabular-nums text-slate-600">
          {plural(area.questions, 'question')}
          {area.measures > 0 && ` · ${area.measuresUsed} of ${plural(area.measures, 'measure')} used`}
        </span>
      </div>
      <div aria-hidden className="h-2 overflow-hidden rounded-full bg-slate-200">
        <div className={`h-full rounded-full ${none ? 'bg-rose-400' : 'bg-primary/70'}`} style={{ width: `${(area.questions / most) * 100}%` }} />
      </div>
    </li>
  );
}

/**
 * How the questions of the set spread over the subject areas of the model, so that a set that asks only about sales is seen for what it is before it is
 * run: an evaluation says nothing about an area that no question asks about.
 */
export function CoverageCard({ coverage }: { coverage: EvalCoverage }) {
  const { areas, classified, unclassified, concentrated, gaps, blind, overused, tables } = coverage;
  if (areas.length < 2) return null;
  const most = Math.max(1, ...areas.map((area) => area.questions));
  const reached = areas.filter((area) => area.questions > 0).length;
  return (
    <section aria-label="Coverage of the model" className="space-y-3 rounded-xl border border-slate-200 bg-slate-50/60 p-4">
      <div className="flex items-start gap-2.5">
        <Layers className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden />
        <div>
          <h3 className="text-sm font-semibold text-slate-900">Coverage of the model</h3>
          <p className="text-xs text-slate-600">
            {classified
              ? `${plural(classified, 'question')} spread over ${reached} of ${plural(areas.length, 'subject area')} of the model.`
              : 'No question is tied to a subject area of the model yet.'}
          </p>
        </div>
      </div>
      {concentrated && (
        <div role="note" className={callout.warn}>
          <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
          <p className="min-w-0 flex-1">
            {`Most of the questions are about ${concentrated.area}: ${concentrated.questions} of ${classified} (${percent(concentrated.share)}). The score then says little about the rest of the model.`}
            {gaps.length > 0 && ` Nothing asks about ${said(gaps)}.`}
            {' Writing a new set of questions in step 1 spreads them over every area; you can also add questions of your own about the others.'}
          </p>
        </div>
      )}
      {!concentrated && gaps.length > 0 && (
        <div role="note" className={callout.warn}>
          <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
          <p className="min-w-0 flex-1">
            {`No question asks about ${said(gaps)} yet, so the evaluation says nothing about ${gaps.length === 1 ? 'that area' : 'those areas'}. Add questions of your own, or write a new set in step 1.`}
          </p>
        </div>
      )}
      <ul className="space-y-2.5">
        {areas.map((area) => <AreaRow key={area.name} area={area} most={most} blind={blind.includes(area.name)} />)}
      </ul>
      {blind.length > 0 && (
        <p className="text-xs text-slate-600">
          {`The AI assistant cannot see the measures of ${said(blind)}: they are left out of the AI data schema. A question about ${blind.length === 1 ? 'that area' : 'those areas'} can only show that.`}
        </p>
      )}
      {overused.length > 0 && (
        <p className="text-xs text-slate-600">
          {`Measures that many questions are about: ${said(overused.map((entry) => `${entry.measure} (${entry.questions})`))}. A few measures then carry the score.`}
        </p>
      )}
      {unclassified > 0 && (
        <p className="text-xs text-slate-600">{`${plural(unclassified, 'question')} could not be tied to an area: ${unclassified === 1 ? 'its' : 'their'} reference query names no measure or table of one.`}</p>
      )}
      {(tables.used.length > 0 || tables.unused.length > 0) && (
        <details className="text-xs text-slate-600">
          <summary className="w-fit cursor-pointer rounded font-medium text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
            {`Tables the reference queries use: ${tables.used.length} of ${tables.used.length + tables.unused.length}`}
          </summary>
          <p className="mt-1.5 leading-relaxed">
            {tables.unused.length
              ? `No reference query uses ${said(tables.unused, 12)}. A table can still reach a question through a relationship.`
              : 'Every table of the model is used by at least one reference query.'}
          </p>
        </details>
      )}
    </section>
  );
}

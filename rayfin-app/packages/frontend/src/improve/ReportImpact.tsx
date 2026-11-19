import { Ban, CircleCheck, LayoutDashboard, ScanSearch, TriangleAlert } from 'lucide-react';
import { gapsAdvice, namesOf, plural, scanGaps, type Effect, type Proposal, type ReportHit, type ReportUse, type ReportsSummary } from '@/improve-data';
import { button, callout } from '@/ui';

type Props = {
  proposal: Proposal;
  /** What the last reading of the reports found; nothing until they were read. */
  summary?: ReportsSummary;
  canCheck: boolean;
  onCheck: () => void;
};

const EFFECT_TEXT: Record<Effect, { word: string; tone: string }> = {
  breaks: { word: 'stops working', tone: 'text-rose-800' },
  numbers: { word: 'shows other numbers', tone: 'text-amber-900' },
  order: { word: 'may sort differently', tone: 'text-amber-900' },
  other: { word: 'may change', tone: 'text-slate-700' },
};

/** Where a report uses a field, in words: its visuals and their pages, its filters, the measures of its own. */
function whereText(use: ReportUse): string {
  const parts: string[] = [];
  if (use.visuals) parts.push(`${plural(use.visuals, 'visual')}${use.pages.length ? ` on ${namesOf(use.pages)}` : ''}`);
  else if (use.pages.length) parts.push(`the filters of ${namesOf(use.pages)}`);
  if (use.shared && use.visuals) parts.push('its filters');
  else if (use.shared && !use.pages.length) parts.push('a filter or bookmark of the report');
  if (use.measures.length) parts.push(`its own ${use.measures.length === 1 ? 'measure' : 'measures'} ${namesOf(use.measures)}`);
  return parts.join(', ') || 'the report';
}

const USES_SHOWN = 4;

function Hit({ hit }: { hit: ReportHit }) {
  const shown = hit.uses.slice(0, USES_SHOWN);
  const hidden = hit.uses.length - shown.length + hit.more;
  return (
    <li className="space-y-1">
      <p className="font-medium text-slate-900">{hit.name}</p>
      <ul className="space-y-0.5 pl-4 text-[13px] leading-relaxed text-slate-700">
        {shown.map((use, index) => (
          <li key={`${index}-${use.field}-${use.label}`} className="list-disc">
            <code className="break-all font-mono text-[12.5px] text-slate-900">{use.field}</code>{' '}
            <span className={`font-medium ${EFFECT_TEXT[use.effect].tone}`}>{use.via ? `${EFFECT_TEXT.numbers.word} (it is made of ${use.via})` : `${EFFECT_TEXT[use.effect].word} (${use.change})`}</span>
            <span className="text-slate-600">, used in {whereText(use)}</span>
          </li>
        ))}
        {hidden > 0 && <li className="list-disc text-slate-600">and {plural(hidden, 'more use')}</li>}
      </ul>
    </li>
  );
}

/**
 * Under a change that needs review: which reports of the workspace use what it changes, once the reports were read, and a way to read them when they were not.
 * The sentence is the one thing a person needs before ticking the box: nobody breaks a report on purpose, and nobody can tell without looking.
 */
export function ReportImpact({ proposal, summary, canCheck, onCheck }: Props) {
  if (proposal.risk !== 'review' || proposal.stale || proposal.draft || proposal.noChange) return null;
  const impact = proposal.impact;
  if (!summary) {
    return (
      <div className={`${callout.info} flex-wrap items-center`}>
        <LayoutDashboard className="mt-0.5 size-4 shrink-0" aria-hidden />
        <p className="min-w-0 flex-1"><strong className="font-semibold">Reports that may be affected: not checked yet.</strong> This change can break reports that use these names. Read the reports of this workspace to see which ones do.</p>
        <button type="button" className={button} disabled={!canCheck} onClick={onCheck}><ScanSearch className="size-4" aria-hidden />Check which reports use this model</button>
      </div>
    );
  }
  if (!impact) {
    return <p className={callout.warn}><TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />The app could not work out which reports this change reaches. Treat every report that uses this model as possibly affected.</p>;
  }
  const unknown = impact.unmapped > 0
    ? <p className="text-xs leading-relaxed text-slate-700">The app cannot tell which reports use {plural(impact.unmapped, 'other change')}, so a report may be affected by those too.</p>
    : null;
  // Reports that could not be read, or not in full, or were not read: whatever is said about the others, nothing is known about these.
  const gaps = scanGaps(summary);
  const missed = gaps.total > 0 ? <p className="text-xs leading-relaxed text-slate-700">{gapsAdvice(gaps)}</p> : null;
  if (!impact.reports.length) {
    if (!impact.targets.length || impact.unmapped > 0) {
      return (
        <div className={`${callout.warn} flex-col`}>
          <p className="flex items-start gap-2 font-semibold"><TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />Reports that may be affected: the app cannot tell.</p>
          {impact.targets.length > 0 && <p className="text-xs leading-relaxed text-slate-700">It found no report that uses the parts of this change it could place.</p>}
          {unknown}
          {missed}
        </div>
      );
    }
    if (gaps.total > 0) {
      return (
        <div className={`${callout.warn} flex-col`}>
          <p className="flex items-start gap-2 font-semibold"><TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />Reports that may be affected: none found among the reports that could be read.</p>
          {missed}
        </div>
      );
    }
    return (
      <div className={`${callout.success} flex-col`}>
        <p className="flex items-start gap-2">
          <CircleCheck className="mt-0.5 size-4 shrink-0 text-emerald-600" aria-hidden />
          <span>
            <strong className="font-semibold">Reports that may be affected: none found.</strong>{' '}
            {summary.connected
              ? `None of the ${plural(summary.connected, 'report')} connected to this model in this workspace uses a field that this change can break or change.`
              : 'No report in this workspace is connected to this model.'}
            {' '}Reports elsewhere (other workspaces, Excel, paginated reports) are not covered.
          </span>
        </p>
      </div>
    );
  }
  const breaks = impact.worst === 'breaks' || impact.reports.some((report) => report.uses.some((use) => use.effect === 'breaks'));
  const total = impact.reports.length + impact.moreReports;
  return (
    <div className={`${breaks ? callout.error : callout.warn} flex-col`}>
      <p className="flex items-start gap-2 font-semibold">
        {breaks ? <Ban className="mt-0.5 size-4 shrink-0" aria-hidden /> : <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />}
        Reports that may be affected: {plural(total, 'report')} of {plural(summary.connected, 'connected report')}.
      </p>
      <p>{breaks ? 'A renamed name stops working in the report that uses it, until the report is edited to use the new name.' : 'These reports can show other numbers, another order or an error where they use these names.'} The app cannot repair a report.</p>
      <ul aria-label="Reports that use what this changes" className="space-y-2.5">{impact.reports.map((hit) => <Hit key={hit.id} hit={hit} />)}</ul>
      {impact.moreReports > 0 && <p className="text-xs leading-relaxed text-slate-700">And {plural(impact.moreReports, 'more report')} that use{impact.moreReports === 1 ? 's' : ''} it, which this list leaves out.</p>}
      {unknown}
      {missed}
    </div>
  );
}

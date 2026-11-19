import { LayoutDashboard, LoaderCircle, ScanSearch } from 'lucide-react';
import { useEffect, useId, useRef } from 'react';
import { formatWhen, plural, type ReportsSummary } from '@/improve-data';
import { ErrorCallout, NoteLine } from '@/improve/parts';
import { button, callout } from '@/ui';

type Props = {
  summary?: ReportsSummary;
  /** Reading the reports needs the Microsoft sign-in, and nothing else running. */
  canCheck: boolean;
  checking: boolean;
  /** Why the check is off, when it is not simply that something is running. */
  blockReason: string;
  error?: string; note?: string; runId: string;
  onCheck: () => void;
};

/** What the check does not see, in words: the same on the card and in the guide, so that nobody takes "none found" for "none exist". */
export const NOT_SEEN = 'It reads the reports of this workspace that are connected to this model. It cannot see reports in other workspaces, Excel workbooks, paginated reports, dashboards, apps or models built on this one. The impact analysis of the model in Fabric (the lineage view of the workspace) counts those.';

/** The reports of the model's workspace that use this model, and a way to read them again: which reports a change can break is not a guess when it has been looked up. */
export function ReportsCard({ summary, canCheck, checking, blockReason, error, note, runId, onCheck }: Props) {
  const headingId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const wasChecking = useRef(false);
  // The button that was pressed can be gone when the reading ends (the one under a change is replaced by what was found): the focus must not fall to the page.
  useEffect(() => {
    if (wasChecking.current && !checking && (!document.activeElement || document.activeElement === document.body)) heading.current?.focus();
    wasChecking.current = checking;
  }, [checking]);
  const lead = !summary
    ? 'Reports keep the names of the tables, columns and measures they use: a rename breaks them, and a new calculation changes what they show. Read the reports of this workspace to see which ones use what the changes below touch.'
    : summary.connected
      ? `Read ${formatWhen(summary.checkedAt)}: ${plural(summary.connected, 'report')} in this workspace ${summary.connected === 1 ? 'uses' : 'use'} this model.`
      : `Read ${formatWhen(summary.checkedAt)}: no report in this workspace is connected to this model.`;
  const unreadable = summary?.unreadableCount ?? 0;
  return (
    <section aria-labelledby={headingId} className="space-y-3 rounded-xl border border-slate-200 bg-slate-50/70 px-4 py-3.5">
      <div className="flex flex-wrap items-start gap-x-4 gap-y-2">
        <LayoutDashboard className="mt-0.5 size-4 shrink-0 text-slate-500" aria-hidden />
        <div className="min-w-0 flex-1">
          <h3 id={headingId} ref={heading} tabIndex={-1} className="text-sm font-semibold text-slate-900 outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">Reports that use this model</h3>
          <p className="mt-0.5 text-sm leading-relaxed text-slate-600">{lead}</p>
        </div>
        <button type="button" className={button} disabled={!canCheck || checking} onClick={onCheck}>
          {checking ? <LoaderCircle className="size-4 animate-spin" aria-hidden /> : <ScanSearch className="size-4" aria-hidden />}
          {summary ? 'Check the reports again' : 'Check which reports use this model'}
        </button>
      </div>
      {!!blockReason && <p className="text-xs leading-relaxed text-slate-600">{blockReason}</p>}
      {!!summary?.list.length && (
        <ul aria-label="Reports connected to this model" className="space-y-1 text-sm text-slate-700">
          {summary.list.map((report) => (
            <li key={report.id} className="flex flex-wrap items-baseline gap-x-2">
              <span className="font-medium text-slate-900">{report.name}</span>
              <span className="text-xs text-slate-600">{plural(report.pages, 'page')}, {plural(report.visuals, 'visual')}, {plural(report.fields, 'field')} of the model</span>
            </li>
          ))}
        </ul>
      )}
      {unreadable > 0 && !!summary && (
        <div className={`${callout.warn} flex-col`}>
          <p className="font-medium">{plural(unreadable, 'report')} could not be read, so what {unreadable === 1 ? 'it uses is' : 'they use is'} not known:</p>
          <ul className="list-disc space-y-0.5 pl-5">
            {summary.unreadable.map((report, index) => <li key={`${index}-${report.name}`}><strong className="font-semibold">{report.name}</strong>{report.reason ? `: ${report.reason}` : ''}</li>)}
            {unreadable > summary.unreadable.length && <li>and {plural(unreadable - summary.unreadable.length, 'other report')}</li>}
          </ul>
          <p>Reading a report needs Read and Write permission on it. Ask its owner, or check it by hand before you change what it may use.</p>
        </div>
      )}
      {!!summary && summary.partial > 0 && (
        <p className={callout.warn}>
          {plural(summary.partial, 'report')} {summary.partial === 1 ? 'was' : 'were'} read in part only ({summary.partial === 1 ? 'it is' : 'they are'} larger than the app reads): what {summary.partial === 1 ? 'it uses' : 'they use'} may be missing from what is said below.
        </p>
      )}
      {!!summary && (summary.truncated || summary.timedOut) && (
        <p className={callout.warn}>
          {summary.timedOut ? 'The time limit ended the reading early' : 'This workspace has more reports than are read at once'}: {summary.inspected} of its {summary.workspaceReports} reports {summary.inspected === 1 ? 'was' : 'were'} read. The others may use what a change touches.
        </p>
      )}
      <p className="text-xs leading-relaxed text-slate-600"><strong className="font-semibold text-slate-800">What this does not see.</strong> {NOT_SEEN}</p>
      <NoteLine note={note} />
      <ErrorCallout error={error} runId={runId} />
    </section>
  );
}

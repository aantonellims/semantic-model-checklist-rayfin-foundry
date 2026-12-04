import { ClipboardCheck, TriangleAlert } from 'lucide-react';
import { useId } from 'react';
import { ACTIONABLE, ROUTES, type Approval, type Decision, type Finding } from '@/review-data';
import { RouteBadge } from '@/RouteBadge';
import { card, iconTile } from '@/ui';

type CellProps = {
  itemId: string; status?: string;
  /** What the person decided, when they did: "done" or "kept". */
  decision?: Decision;
  unverified: boolean; pending: boolean; disabled: boolean;
  /** The new decision, or "none" when the person takes theirs back. */
  onChange: (decision: Decision | 'none') => void;
};

const KEEP_HINT = 'Tick when you have read this finding and decide to keep the model as it is, for example because the change is not worth it for you. It counts as handled in the score, and the report says that you kept it.';
const checkbox = 'size-4 cursor-pointer accent-emerald-600 disabled:cursor-not-allowed disabled:opacity-40';

/**
 * The "Done" cell of a checklist row: only findings that ask the person to act can be marked done (fixed, or checked) or kept as they are (read, and
 * the model stays as it is). Either counts the check as handled in the score; the two are one choice, so ticking one takes the other back.
 */
export function SignoffCell({ itemId, status, decision, unverified, pending, disabled, onChange }: CellProps) {
  if (status === 'error') return <span className="inline-flex items-center rounded-full bg-rose-50 px-2 py-0.5 text-xs font-medium text-rose-800 ring-1 ring-inset ring-rose-200">Re-run required</span>;
  const eligible = !!status && ACTIONABLE.includes(status);
  const hint = !status
    ? 'Run this check before marking it done.'
    : eligible ? 'Tick when you have fixed this, or checked it yourself.' : 'Nothing to fix: this check passed or does not apply.';
  if (!eligible) {
    return (
      <span title={hint} className="inline-flex">
        <input type="checkbox" className={checkbox} aria-label={`Mark ${itemId} done`} checked={false} disabled onChange={() => undefined} />
      </span>
    );
  }
  return (
    <div className="space-y-1.5">
      <label title={hint} className="flex w-fit cursor-pointer items-center gap-1.5 text-xs text-slate-700">
        <input type="checkbox" className={checkbox} aria-label={`Mark ${itemId} done`} aria-busy={pending || undefined}
          checked={decision === 'done'} disabled={disabled} onChange={(event) => onChange(event.target.checked ? 'done' : 'none')} />
        <span aria-hidden>Done</span>
      </label>
      <label title={KEEP_HINT} className="flex w-fit cursor-pointer items-center gap-1.5 text-xs text-slate-700">
        <input type="checkbox" className={checkbox} aria-label={`Keep ${itemId} as it is`} aria-busy={pending || undefined}
          checked={decision === 'kept'} disabled={disabled} onChange={(event) => onChange(event.target.checked ? 'kept' : 'none')} />
        <span aria-hidden>Keep as is</span>
      </label>
      {decision === 'done' && unverified && (
        <p className="flex max-w-40 items-start gap-1 text-xs leading-snug text-amber-800"><TriangleAlert className="mt-px size-3.5 shrink-0" aria-hidden />Not re-verified – re-run to confirm</p>
      )}
    </div>
  );
}

type SummaryProps = {
  approval: Approval;
  /** The findings, to show how many of the actionable ones each kind of person can act on. */
  results?: Finding[];
};

export function RemediationSummary({ approval, results = [] }: SummaryProps) {
  const routesId = useId();
  const byRoute = ROUTES.map((route) => ({ route, count: results.filter((result) => result.route === route && ACTIONABLE.includes(result.status)).length }))
    .filter((entry) => entry.count > 0);
  const { kept } = approval;
  return (
    <section aria-label="Remediation" className={`${card} rise flex items-center gap-4 px-5 py-4`}>
      <span className={`${iconTile} bg-emerald-50 text-emerald-700`}><ClipboardCheck className="size-[18px]" aria-hidden /></span>
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium text-slate-900">
          {kept
            ? `Remediation: ${approval.done} of ${approval.actionable} actionable items handled (${approval.done - kept} marked done, ${kept} kept as ${kept === 1 ? 'it is' : 'they are'})`
            : `Remediation: ${approval.done} of ${approval.actionable} actionable items marked done`}
        </p>
        {approval.readiness && <p className="mt-0.5 text-xs text-slate-600">Mark an item done once it is fixed, or keep it as it is once you have read it and decided to leave the model as it is: both count as handled in the score. Both are optional, and none is needed for the final approval.</p>}
        <progress aria-label="Remediation progress" className="meter meter-success mt-2" value={approval.done} max={approval.actionable || 1} />
        {!!byRoute.length && (
          <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-2">
            <p id={routesId} className="text-xs font-medium text-slate-600">Who can make the change:</p>
            <ul aria-labelledby={routesId} className="flex flex-wrap gap-x-3 gap-y-2">
              {byRoute.map(({ route, count }) => (
                <li key={route} className="inline-flex items-center gap-1.5">
                  <RouteBadge route={route} />
                  <span className="text-xs font-semibold tabular-nums text-slate-700"><span className="sr-only">: </span>{count}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </section>
  );
}

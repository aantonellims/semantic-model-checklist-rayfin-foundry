import { ClipboardCheck, TriangleAlert } from 'lucide-react';
import { ACTIONABLE, type Approval } from '@/review-data';
import { card, iconTile } from '@/ui';

type CellProps = {
  itemId: string; status?: string; done: boolean; unverified: boolean; pending: boolean; disabled: boolean; onChange: (done: boolean) => void;
};

/** The "Done" cell of a checklist row: only findings that ask the person to act can be marked done. */
export function SignoffCell({ itemId, status, done, unverified, pending, disabled, onChange }: CellProps) {
  if (status === 'error') return <span className="inline-flex items-center rounded-full bg-rose-50 px-2 py-0.5 text-xs font-medium text-rose-800 ring-1 ring-inset ring-rose-200">Re-run required</span>;
  const eligible = !!status && ACTIONABLE.includes(status);
  const hint = !status
    ? 'Run this check before marking it done.'
    : eligible ? 'Tick when you have fixed this, or checked it yourself.' : 'Nothing to fix: this check passed or does not apply.';
  return (
    <div className="space-y-1.5">
      <span title={hint} className="inline-flex">
        <input type="checkbox" className="size-4 cursor-pointer accent-emerald-600 disabled:cursor-not-allowed disabled:opacity-40" aria-label={`Mark ${itemId} done`} aria-busy={pending || undefined}
          checked={eligible && done} disabled={!eligible || disabled} onChange={(event) => onChange(event.target.checked)} />
      </span>
      {eligible && done && unverified && (
        <p className="flex max-w-40 items-start gap-1 text-xs leading-snug text-amber-800"><TriangleAlert className="mt-px size-3.5 shrink-0" aria-hidden />Not re-verified – re-run to confirm</p>
      )}
    </div>
  );
}

export function RemediationSummary({ approval }: { approval: Approval }) {
  return (
    <section aria-label="Remediation" className={`${card} rise flex items-center gap-4 px-5 py-4`}>
      <span className={`${iconTile} bg-emerald-50 text-emerald-700`}><ClipboardCheck className="size-[18px]" aria-hidden /></span>
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium text-slate-900">Remediation: {approval.done} of {approval.actionable} actionable items marked done</p>
        <progress aria-label="Remediation progress" className="meter meter-success mt-2" value={approval.done} max={approval.actionable || 1} />
      </div>
    </section>
  );
}

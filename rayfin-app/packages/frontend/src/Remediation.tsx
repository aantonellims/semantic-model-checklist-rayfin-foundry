import { ACTIONABLE, type Approval } from '@/review-data';

type CellProps = {
  itemId: string; status?: string; done: boolean; unverified: boolean; pending: boolean; disabled: boolean; onChange: (done: boolean) => void;
};

/** The "Done" cell of a checklist row: only findings that ask the person to act can be marked done. */
export function SignoffCell({ itemId, status, done, unverified, pending, disabled, onChange }: CellProps) {
  if (status === 'error') return <span className="text-sm">Re-run required</span>;
  const eligible = !!status && ACTIONABLE.includes(status);
  const hint = !status
    ? 'Run this check before marking it done.'
    : eligible ? 'Tick when you have fixed this, or checked it yourself.' : 'Nothing to fix: this check passed or does not apply.';
  return (
    <div className="space-y-1">
      <span title={hint}>
        <input type="checkbox" aria-label={`Mark ${itemId} done`} aria-busy={pending || undefined} checked={eligible && done} disabled={!eligible || disabled}
          onChange={(event) => onChange(event.target.checked)} />
      </span>
      {eligible && done && unverified && <p className="text-xs text-amber-700">Not re-verified – re-run to confirm</p>}
    </div>
  );
}

export function RemediationSummary({ approval }: { approval: Approval }) {
  return (
    <section aria-label="Remediation" className="rounded border bg-white p-4">
      <p>Remediation: {approval.done} of {approval.actionable} actionable items marked done</p>
      <progress aria-label="Remediation progress" className="mt-2 h-2 w-full" value={approval.done} max={approval.actionable || 1} />
    </section>
  );
}

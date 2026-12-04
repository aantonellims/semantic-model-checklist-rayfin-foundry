import { ArrowRight, Info } from 'lucide-react';
import { GroundingNote } from '@/GroundingNote';
import { RISK_ACTION, RISK_TEXT, type ProposalRisk } from '@/improve-data';
import { RiskBadge } from '@/improve/parts';
import type { Fix } from '@/review-data';
import { callout, primary } from '@/ui';

/** The heading of a preview that has no proposal, and that says why in the paragraph under it. */
export const NO_AUTOMATIC_FIX = 'No automatic fix for this check';

const RISKS: readonly ProposalRisk[] = ['safe', 'review', 'blocked'];

/**
 * The fix of a finding as the Review page shows it: what the proposal changes, how that answers the check and its risk, read-only. The Review page
 * says what is wrong and what a fix would look like; the Improve page is the one place where a change is applied or exported (with its backup, the
 * reports it can affect and a way back), so a change that can be applied leads there, to the same saved proposal, in the words of that page.
 */
export function FixPreview({ fix, disabled, onOpenInImprove }: { fix: Fix; disabled: boolean; onOpenInImprove: (proposalId: string) => void }) {
  const risk = RISKS.find((entry) => entry === fix.risk);
  const changes = !!fix.html;
  const proposalId = fix.proposalId;
  return (
    <section aria-label="Proposed fix" className="space-y-3 rounded-2xl border border-slate-200 bg-slate-50/60 p-4">
      <h3 className="font-semibold text-slate-900">{fix.summary || (fix.noFix ? NO_AUTOMATIC_FIX : '')}</h3>
      {!fix.summary && !!fix.noFix && <p className="text-sm text-slate-700">{fix.noFix}</p>}
      {fix.grounding && <GroundingNote grounding={fix.grounding} />}
      {risk && <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-slate-700"><RiskBadge risk={risk} /><span>{RISK_TEXT[risk].note}</span></p>}
      {!!fix.warnings.length && <ul className="list-disc space-y-1 pl-5 text-sm text-amber-900">{fix.warnings.map((warning) => <li key={warning}>{warning}</li>)}</ul>}
      {changes && <p className={`${callout.info} text-sm`}><Info className="mt-0.5 size-4 shrink-0" aria-hidden />Preview only: the change is made on a copy, and nothing is written to your model.</p>}
      {changes && <div className="overflow-auto" dangerouslySetInnerHTML={{ __html: fix.html }} />}
      {changes && risk === 'blocked' && <p className="text-sm text-slate-700">{RISK_ACTION.blocked}</p>}
      {changes && risk !== 'blocked' && !!proposalId && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-3 border-t border-slate-200 pt-3">
          <p className="min-w-0 flex-1 basis-72 text-sm text-slate-600">
            Changes are applied, or exported for your pipeline, on the Improve page: it backs up the model first, shows which reports use what a change touches, and can put the model back.
            {fix.reused ? ' This is the proposal already saved for this finding.' : ' This proposal is saved there for you.'}
          </p>
          <button type="button" className={primary} disabled={disabled} onClick={() => onOpenInImprove(proposalId)}>Apply or export in Improve<ArrowRight className="size-4" aria-hidden /></button>
        </div>
      )}
    </section>
  );
}

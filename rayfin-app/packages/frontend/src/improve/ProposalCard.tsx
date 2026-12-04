import { ChevronDown, FileDiff, Trash2 } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { DraftCard } from '@/DraftCard';
import { GroundingNote } from '@/GroundingNote';
import { includeText, isSelectable, kindLabel, plural, proposalAnchor, RISK_TEXT, selectionLine, type Proposal, type ReportsSummary } from '@/improve-data';
import { DiffView } from '@/improve/DiffView';
import { RiskBadge, RouteChip } from '@/improve/parts';
import { ReportImpact } from '@/improve/ReportImpact';
import { button, quiet } from '@/ui';

type Props = {
  proposal: Proposal; selected: boolean;
  /** An action is running: the buttons that start work are off. */
  disabled: boolean;
  /** An apply or a restore is running: what is selected must not change under it. */
  locked: boolean; canPropose: boolean;
  /** Where "Prep data for AI" opens for this model, and the Data Agent of the review, for a draft that goes there. */
  settingsUrl: string; dataAgentUrl: string;
  /** What the last reading of the reports of the workspace found, and whether they can be read now. */
  reports?: ReportsSummary; canCheckReports: boolean;
  onSelect: (on: boolean) => void; onDiscard: () => void; onProposeAgain: () => void; onCheckReports: () => void;
  /** Opens the finding on the Review page, where it says what to do when the agent has no change to propose. */
  onOpenFinding: () => void;
};

const SHOWN_CHANGES = 8;

export function ProposalCard({ proposal, selected, disabled, locked, canPropose, settingsUrl, dataAgentUrl, reports, canCheckReports, onSelect, onDiscard, onProposeAgain, onCheckReports, onOpenFinding }: Props) {
  const titleId = useId();
  const reasonId = useId();
  const diffId = useId();
  const keep = useRef<HTMLButtonElement>(null);
  const discard = useRef<HTMLButtonElement>(null);
  const asked = useRef(false);
  const [showDiff, setShowDiff] = useState(proposal.risk === 'review' || proposal.risk === 'blocked');
  const [allChanges, setAllChanges] = useState(false);
  const [confirming, setConfirming] = useState(false);
  // Asking replaces the Discard button by the question, so the focus goes to the safe answer, and back to Discard when the user keeps the proposal.
  useEffect(() => {
    if (confirming) keep.current?.focus();
    else if (asked.current) discard.current?.focus();
    asked.current = confirming;
  }, [confirming]);

  const { draft, noChange, stale, risk } = proposal;
  const selectable = isSelectable(proposal);
  const hasInclude = !draft && !noChange && risk !== 'none';
  const added = proposal.files.reduce((sum, file) => sum + file.added, 0);
  const removed = proposal.files.reduce((sum, file) => sum + file.removed, 0);
  const shown = allChanges ? proposal.ops : proposal.ops.slice(0, SHOWN_CHANGES);
  // Each change carries its own label only when they differ: the label of the proposal already says it when they do not.
  const mixedRisk = new Set(proposal.ops.map((op) => op.risk)).size > 1;
  const reason = stale
    ? 'This proposal is out of date or predates the current safeguards. The model, finding, or business context may have changed. Propose it again.'
    : risk === 'blocked' ? `${RISK_TEXT.blocked.note} Make this change yourself in Power BI, or through your own review process.` : '';
  // What a person does with a change that can be applied: the same words as the guide at the top of the page, until the box no longer says what it said by default.
  const action = !reason && (risk === 'safe' || risk === 'review') ? selectionLine(risk, selected) : '';
  // The check still fails, so this is not "no change needed": the app just has no automatic fix for it.
  const badge = draft ? 'Draft' : noChange ? 'No automatic fix' : undefined;

  return (
    <article id={proposalAnchor(proposal.id)} aria-labelledby={titleId}
      className={`space-y-3.5 rounded-2xl border bg-white p-4 shadow-xs sm:p-5 ${selected ? 'border-primary/50 ring-1 ring-primary/20' : 'border-slate-200'}`}>
      <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <RiskBadge risk={risk} label={badge} />
          {!(noChange && proposal.route === 'agent-editable') && <RouteChip route={proposal.route} />}
          <span className="text-xs text-slate-500">Finding {proposal.itemId}</span>
          {stale && <span className="inline-flex items-center rounded-md bg-amber-50 px-1.5 py-0.5 text-[11px] font-medium text-amber-900 ring-1 ring-inset ring-amber-300">Out of date</span>}
        </div>
        <h4 id={titleId} tabIndex={-1} className="break-words text-base font-semibold leading-snug text-slate-900 outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">{proposal.title}</h4>
        {proposal.summary && proposal.summary !== draft?.title && <p className="break-words text-sm leading-relaxed text-slate-700">{proposal.summary}</p>}
        {proposal.grounding && <GroundingNote grounding={proposal.grounding} />}
      </div>
      {!!proposal.warnings.length && (
        <ul aria-label="Warnings" className="list-disc space-y-1 break-words rounded-xl border border-amber-200 bg-amber-50/70 py-2.5 pl-8 pr-3.5 text-sm leading-relaxed text-amber-950">
          {proposal.warnings.map((warning, index) => <li key={`${index}-${warning}`}>{warning}</li>)}
        </ul>
      )}
      {noChange && (
        <div className="space-y-2.5">
          <p className="rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-sm leading-relaxed text-slate-700">No change to the model was proposed. {noChange}</p>
          <button type="button" className={button} onClick={onOpenFinding}>Open the finding</button>
        </div>
      )}
      {draft && <DraftCard draft={draft} settingsUrl={settingsUrl} dataAgentUrl={dataAgentUrl} headingLevel={5} />}
      {!draft && !!proposal.ops.length && (
        <div className="space-y-2">
          <p className="text-sm font-medium text-slate-900">What this proposal changes</p>
          <ul aria-label="Changes" className="space-y-1.5">
            {shown.map((op, index) => (
              <li key={`${op.path}-${index}`} className="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-sm">
                <span className="inline-flex shrink-0 items-center rounded-md bg-slate-100 px-1.5 py-0.5 text-[11px] font-medium text-slate-700 ring-1 ring-inset ring-slate-200">{kindLabel(op.kind)}</span>
                <code className="break-all font-mono text-[12.5px] text-slate-900">{op.object}</code>
                <span className="break-words text-slate-600">{op.note}</span>
                {mixedRisk && <RiskBadge risk={op.risk} />}
              </li>
            ))}
          </ul>
          {proposal.ops.length > SHOWN_CHANGES && (
            <button type="button" className={`${quiet} px-0!`} aria-expanded={allChanges} onClick={() => setAllChanges((value) => !value)}>
              {allChanges ? 'Show fewer changes' : `Show all ${proposal.ops.length} changes`}
            </button>
          )}
        </div>
      )}
      {!draft && (!!proposal.diffHtml || proposal.diffTooLarge) && (
        <div className="space-y-2">
          <button type="button" className={`${button} whitespace-normal! text-left!`} aria-expanded={showDiff} aria-controls={diffId} onClick={() => setShowDiff((value) => !value)}>
            <FileDiff className="size-4" aria-hidden />
            {showDiff ? 'Hide' : 'Show'} the exact changes
            {!!proposal.files.length && <span className="font-normal text-slate-500">· {plural(proposal.files.length, 'file')}, +{added} −{removed}</span>}
            <ChevronDown className={`size-4 transition-transform ${showDiff ? 'rotate-180' : ''}`} aria-hidden />
          </button>
          <div id={diffId} hidden={!showDiff}>
            {showDiff && (proposal.diffTooLarge
              ? <p className="text-sm text-slate-600">The exact changes are too big to show here. Export them for CI/CD to read them in the patch.</p>
              : <DiffView html={proposal.diffHtml} label={`Exact changes: ${proposal.title}`} />)}
          </div>
        </div>
      )}
      <ReportImpact proposal={proposal} summary={reports} canCheck={canCheckReports && !disabled} onCheck={onCheckReports} />
      <div className="flex flex-wrap items-center gap-x-4 gap-y-3 border-t border-slate-100 pt-3.5">
        {hasInclude && (
          <div className="min-w-0 flex-1 space-y-1.5">
            <label className={`flex items-start gap-2.5 rounded-xl border px-3.5 py-2.5 text-sm ${risk === 'review' && selectable ? 'border-amber-300 bg-amber-50 text-amber-950' : 'border-slate-200 bg-slate-50/70 text-slate-800'} ${selectable ? 'cursor-pointer' : 'cursor-not-allowed opacity-80'}`}>
              <input type="checkbox" className="mt-0.5 size-4 accent-primary" checked={selected} disabled={!selectable || locked} aria-describedby={reason || action ? reasonId : undefined}
                onChange={(event) => onSelect(event.target.checked)} />
              <span>{includeText(proposal, reports)}</span>
            </label>
            {(reason || action) && <p id={reasonId} className="text-xs leading-relaxed text-slate-600">{reason || action}</p>}
          </div>
        )}
        {!hasInclude && <span className="flex-1" />}
        <div className="flex flex-wrap items-center gap-2">
          {stale && <button type="button" className={button} disabled={disabled || !canPropose} onClick={onProposeAgain}>Propose again</button>}
          {confirming ? (
            <span role="group" aria-label="Confirm discarding this proposal" className="inline-flex flex-wrap items-center gap-2 rounded-xl border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-sm text-rose-900">
              Discard this proposal?
              <button ref={keep} type="button" className={`${button} px-2.5! py-1!`} onClick={() => setConfirming(false)}>Keep it</button>
              <button type="button" className={`${button} px-2.5! py-1! border-rose-300! text-rose-800!`} disabled={disabled} onClick={() => { setConfirming(false); onDiscard(); }}>Yes, discard</button>
            </span>
          ) : (
            <button ref={discard} type="button" className={quiet} aria-label={`Discard the proposal: ${proposal.title}`} disabled={disabled || locked} onClick={() => setConfirming(true)}><Trash2 className="size-4" aria-hidden />Discard</button>
          )}
        </div>
      </div>
    </article>
  );
}

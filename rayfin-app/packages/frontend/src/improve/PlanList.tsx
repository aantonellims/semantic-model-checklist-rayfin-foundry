import { ListChecks, LoaderCircle, Sparkles, Square } from 'lucide-react';
import { useEffect, useId, useRef, type ReactNode } from 'react';
import { groupPlan, isQuickWin, proposalFor, QUICK_ROUTES, ROUTE_TEXT, type PlanItem, type Proposal, type Route } from '@/improve-data';
import { CriticalBadge, ErrorCallout, NoteLine, StepCard } from '@/improve/parts';
import type { Progress } from '@/improve/use-improve';
import { checkTitle } from '@/review-data';
import { StatusBadge } from '@/status';
import { button, callout, compact, primary, quiet, stop } from '@/ui';

type Props = {
  plan: PlanItem[]; proposals: Proposal[];
  /** Whether any check of the review has a result: it tells "nothing to do" from "nothing has been checked". */
  checked: boolean;
  /** How many checks have to be run again because a change from this page made their result out of date: an empty plan is not "nothing to do" then. */
  rerun: number;
  /** The item the agent is working on right now. */
  working: string; progress?: Progress; stopping: boolean;
  /** Something is running (here or in the shell): actions that start work are off. */
  disabled: boolean; canPropose: boolean; proposeBlock: string;
  error?: string; note?: string; runId: string;
  onPropose: (item: PlanItem) => void; onProposeAll: (items: PlanItem[]) => void; onStop: () => void;
  onView: (proposal: Proposal) => void; onOpenFinding: (itemId: string) => void; onGoToReview: () => void;
};

function Row({ item, proposal, working, disabled, canPropose, onPropose, onView, onOpenFinding }: {
  item: PlanItem; proposal?: Proposal; working: boolean; disabled: boolean; canPropose: boolean;
  onPropose: () => void; onView: () => void; onOpenFinding: () => void;
}) {
  const title = checkTitle(item.title);
  const reasonId = useId();
  const fresh = !!proposal && !proposal.stale;
  const verb = proposal ? 'Propose again' : 'Propose';
  // One button for every state keeps the keyboard focus on it while the agent works and when its proposal arrives: a button that is replaced loses the focus.
  const off = !fresh && (!item.proposable || disabled || !canPropose);
  return (
    <li className="flex flex-wrap items-start gap-x-4 gap-y-2.5 py-3.5">
      <div className="min-w-[12rem] flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <StatusBadge status={item.status} />
          {item.critical && <CriticalBadge />}
          {proposal?.stale && <span className="inline-flex items-center rounded-md bg-amber-50 px-1.5 py-0.5 text-[11px] font-medium text-amber-900 ring-1 ring-inset ring-amber-300">Proposal is out of date</span>}
        </div>
        <p className="break-words font-medium leading-snug text-slate-900">{title}</p>
        <p className="break-words text-sm leading-snug text-slate-600">{item.headline}</p>
        {!item.proposable && <p id={reasonId} className="text-xs leading-snug text-slate-600">{ROUTE_TEXT[item.route].whyNot} Open the finding to see what to do.</p>}
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-2">
        {working && <span role="status" className="inline-flex items-center gap-2 text-sm text-slate-600"><LoaderCircle className="size-4 animate-spin text-primary" aria-hidden />Working...</span>}
        <button type="button" className={`${button} ${compact} aria-disabled:pointer-events-none aria-disabled:opacity-45`} aria-label={fresh ? `View the proposal for ${title}` : `${verb}: ${title}`}
          aria-describedby={item.proposable ? undefined : reasonId} disabled={off && !working} aria-disabled={working || undefined}
          onClick={() => { if (!working) (fresh ? onView : onPropose)(); }}>
          {fresh ? 'View proposal' : verb}
        </button>
        {!item.proposable && <button type="button" className={`${quiet} ${compact}`} aria-label={`Open the finding: ${title}`} onClick={onOpenFinding}>Open finding</button>}
      </div>
    </li>
  );
}

/** Step 2: the findings that need action, by who can act on them, and the way to ask the agent about one of them or about all the quick ones. */
export function PlanList({ plan, proposals, checked, rerun, working, progress, stopping, disabled, canPropose, proposeBlock, error, note, runId, onPropose, onProposeAll, onStop, onView, onOpenFinding, onGoToReview }: Props) {
  const headingId = useId();
  const groups = groupPlan(plan);
  const quick = plan.filter((item) => isQuickWin(item, proposals));
  const workable = plan.some((item) => item.proposable && QUICK_ROUTES.includes(item.route));
  const proposing = !!progress;
  const stopButton = useRef<HTMLButtonElement>(null);
  const allButton = useRef<HTMLButtonElement>(null);
  const was = useRef(false);
  // The button the user pressed is replaced while the quick wins run, so the focus follows it to the Stop button and comes back when the run ends.
  useEffect(() => {
    if (proposing) stopButton.current?.focus();
    else if (was.current && document.activeElement === document.body) allButton.current?.focus();
    was.current = proposing;
  }, [proposing]);
  return (
    <StepCard id={headingId} step={2} title="Plan" note="These are the findings that need action. Ask the agent about one, or let it work through the quick wins. Each proposal takes about one to three minutes.">
      {!canPropose && !!proposeBlock && <p className={callout.info}>{proposeBlock}</p>}
      {!plan.length && (
        <div className="space-y-3 rounded-xl border border-dashed border-slate-300 bg-slate-50/70 px-4 py-8 text-center">
          {rerun > 0 ? (
            <div className="space-y-1">
              <p className="text-sm font-medium text-slate-900">The checks that were about your change must be run again on the Review page.</p>
              <p className="text-sm text-slate-600">Their results were about the model as it was before the change.</p>
            </div>
          ) : (
            <p className="text-sm text-slate-600">
              {checked ? 'Nothing needs action right now: every check passed or does not apply.' : 'No actionable findings yet: run the checks on the Review page.'}
            </p>
          )}
          {(rerun > 0 || !checked) && <button type="button" className={button} onClick={onGoToReview}><ListChecks className="size-4" aria-hidden />Open the Review page</button>}
        </div>
      )}
      {!!plan.length && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-3 rounded-xl border border-slate-200 bg-slate-50/70 px-4 py-3">
          {proposing ? (
            <div role="status" aria-live="polite" className="min-w-[16rem] flex-1 space-y-2">
              <p className="text-sm text-slate-900">Proposal {progress.index} of {progress.total}: <strong className="font-semibold">{checkTitle(progress.title)}</strong></p>
              <progress aria-label="Quick wins done" className="meter" value={progress.index - 1} max={progress.total} />
            </div>
          ) : (
            <p className="min-w-[16rem] flex-1 text-sm leading-relaxed text-slate-600">
              <strong className="font-semibold text-slate-900">Quick wins.</strong>{' '}
              {quick.length
                ? `The agent can work through ${quick.length === 1 ? '1 item' : `${quick.length} items`} one after another. You can stop after the current one.`
                : workable ? 'Every item the agent can work on already has an up-to-date proposal.' : 'The agent has nothing it can propose for these items. Open a finding to see what to do.'}
            </p>
          )}
          {proposing
            ? <button ref={stopButton} type="button" className={stop} disabled={stopping} onClick={onStop}><Square className="size-3.5" aria-hidden />{stopping ? 'Stopping after this one...' : 'Stop after this one'}</button>
            : <button ref={allButton} type="button" className={primary} disabled={disabled || !canPropose || !quick.length} onClick={() => onProposeAll(quick)}><Sparkles className="size-4" aria-hidden />Propose all quick wins</button>}
        </div>
      )}
      {groups.map(({ route, items }) => (
        <PlanGroup key={route} route={route} items={items}>
          {items.map((item) => (
            <Row key={item.itemId} item={item} proposal={proposalFor(item, proposals)} working={working === item.itemId} disabled={disabled} canPropose={canPropose}
              onPropose={() => onPropose(item)} onView={() => { const proposal = proposalFor(item, proposals); if (proposal) onView(proposal); }} onOpenFinding={() => onOpenFinding(item.itemId)} />
          ))}
        </PlanGroup>
      ))}
      <NoteLine note={note} />
      <ErrorCallout error={error} runId={runId} />
    </StepCard>
  );
}

function PlanGroup({ route, items, children }: { route: Route; items: PlanItem[]; children: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="space-y-1">
      <div>
        <h3 id={id} className="text-sm font-semibold text-slate-900">{ROUTE_TEXT[route].group} <span className="font-normal text-slate-500">· {items.length}</span></h3>
        <p className="text-xs leading-relaxed text-slate-600">{ROUTE_TEXT[route].note}</p>
      </div>
      <ul className="divide-y divide-slate-100">{children}</ul>
    </section>
  );
}

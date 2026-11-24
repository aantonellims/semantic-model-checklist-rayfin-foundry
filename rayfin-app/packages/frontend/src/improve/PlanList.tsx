import { ListChecks, LoaderCircle, Sparkles, Square } from 'lucide-react';
import { useEffect, useId, useRef } from 'react';
import { groupPlanBySection, hasNoFix, isQuickWin, proposalFor, QUICK_ROUTES, ROUTE_TEXT, ROUTES, type PlanItem, type Proposal } from '@/improve-data';
import { CheckGroup, ErrorCallout, NoFixChip, NoteLine, RecommendedBadge, RouteChip, ShowstopperBadge, StepCard } from '@/improve/parts';
import type { Progress } from '@/improve/use-improve';
import { checkTitle, type Section } from '@/review-data';
import { StatusBadge } from '@/status';
import { button, callout, compact, primary, quiet, stop } from '@/ui';

type Props = {
  plan: PlanItem[]; proposals: Proposal[];
  /** The checklist as the Review page shows it: the findings are grouped by its sections, in its order. */
  sections: readonly Section[];
  /** Whether any check of the review has a result: it tells "nothing to do" from "nothing has been checked". */
  checked: boolean;
  /** How many checks have to be run again because a change from this page made their result out of date: an empty plan is not "nothing to do" then. */
  rerun: number;
  /** The items the agent is working on right now. */
  working: readonly string[]; progress?: Progress; stopping: boolean;
  /** How many proposals "Propose all quick wins" prepares at the same time. */
  lanes: number;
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
          {hasNoFix(item, proposal) ? <NoFixChip /> : <RouteChip route={item.route} />}
          {item.critical && <ShowstopperBadge />}
          {!item.critical && item.recommended && <RecommendedBadge />}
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

/** What each chip on a row says, for the person who wants to know who can act on a finding. Closed until asked for: the chips are mostly self-explanatory. */
function RouteLegend() {
  return (
    <details className="rounded-xl border border-slate-200 bg-slate-50/70 px-4 py-3 text-sm">
      <summary className="w-fit cursor-pointer rounded font-medium text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">Who can act on each finding</summary>
      <ul className="mt-3 space-y-2">
        {ROUTES.map((route) => (
          <li key={route} className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1">
            <RouteChip route={route} />
            <span className="min-w-0 flex-1 text-xs leading-relaxed text-slate-600">{ROUTE_TEXT[route].note}</span>
          </li>
        ))}
      </ul>
    </details>
  );
}

/** Step 2: the findings that need action, by the checklist section they belong to and with who can act on each, and the way to ask the agent about one of them or about all the quick ones. */
export function PlanList({ plan, proposals, sections, checked, rerun, working, progress, stopping, lanes, disabled, canPropose, proposeBlock, error, note, runId, onPropose, onProposeAll, onStop, onView, onOpenFinding, onGoToReview }: Props) {
  const headingId = useId();
  const groups = groupPlanBySection(plan, sections);
  const quick = plan.filter((item) => isQuickWin(item, proposals));
  // The showstoppers that fail are the way to a model that can be enabled: they are said first, wherever the checklist puts them (the page does not know which of them were marked done).
  const blockers = plan.filter((item) => item.critical && item.status === 'fail').map((item) => item.itemId);
  const workable = plan.some((item) => item.proposable && QUICK_ROUTES.includes(item.route));
  const proposing = !!progress;
  const together = Math.min(lanes, quick.length);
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
              <p className="text-sm text-slate-900">Proposal {progress.index} of {progress.total}: <strong className="font-semibold">{checkTitle(progress.title)}</strong>{progress.alongside > 0 ? ` and ${progress.alongside} more at the same time` : ''}</p>
              <progress aria-label="Quick wins done" className="meter" value={progress.done} max={progress.total} />
            </div>
          ) : (
            <p className="min-w-[16rem] flex-1 text-sm leading-relaxed text-slate-600">
              <strong className="font-semibold text-slate-900">Quick wins.</strong>{' '}
              {quick.length
                ? `The agent can work through ${quick.length === 1 ? '1 item' : `${quick.length} items`} ${together > 1 ? `${together} at a time` : 'one after another'}. You can stop after ${together > 1 ? 'the current ones' : 'the current one'}.`
                : workable ? 'Every item the agent can work on already has an up-to-date proposal.' : 'The agent has nothing it can propose for these items. Open a finding to see what to do.'}
            </p>
          )}
          {proposing
            ? <button ref={stopButton} type="button" className={stop} disabled={stopping} onClick={onStop}><Square className="size-3.5" aria-hidden />{stopping ? `Stopping after ${lanes > 1 ? 'the current ones' : 'this one'}...` : `Stop after ${lanes > 1 ? 'the current ones' : 'this one'}`}</button>
            : <button ref={allButton} type="button" className={primary} disabled={disabled || !canPropose || !quick.length} onClick={() => onProposeAll(quick)}><Sparkles className="size-4" aria-hidden />Propose all quick wins</button>}
        </div>
      )}
      {!!blockers.length && (
        <p className={callout.info}>
          {blockers.length === 1
            ? `Start with the showstopper that fails (${blockers[0]}): it is a check worth getting right before the model is enabled, and it is marked below. Everything else can wait.`
            : `Start with the ${blockers.length} showstoppers that fail (${blockers.join(', ')}): they are the checks worth getting right before the model is enabled, and they are marked below. Everything else can wait.`}
        </p>
      )}
      {!!plan.length && <RouteLegend />}
      {groups.map(({ section, items }) => (
        <CheckGroup key={section.id} title={section.title} count={items.length}>
          <ul className="divide-y divide-slate-100">
            {items.map((item) => (
              <Row key={item.itemId} item={item} proposal={proposalFor(item, proposals)} working={working.includes(item.itemId)} disabled={disabled} canPropose={canPropose}
                onPropose={() => onPropose(item)} onView={() => { const proposal = proposalFor(item, proposals); if (proposal) onView(proposal); }} onOpenFinding={() => onOpenFinding(item.itemId)} />
            ))}
          </ul>
        </CheckGroup>
      ))}
      <NoteLine note={note} />
      <ErrorCallout error={error} runId={runId} />
    </StepCard>
  );
}

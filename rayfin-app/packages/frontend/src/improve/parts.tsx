import { Ban, CircleAlert, CircleCheck, FileText, RotateCw, ShieldCheck, TriangleAlert, type LucideIcon } from 'lucide-react';
import { useId, type ReactNode } from 'react';
import { ROUTE_TEXT, RISK_TEXT, OVERLAP_HELP, isOverlapError, type ProposalRisk, type Route } from '@/improve-data';
import { SESSION_ENDED, reloadApp, rememberInterruptedReview } from '@/session-recovery';
import { TierBadge } from '@/TierBadge';
import { button, callout, card, iconTile } from '@/ui';

type StepCardProps = {
  id: string; title: string; note?: ReactNode; step?: number; icon?: LucideIcon; aside?: ReactNode; children: ReactNode;
  /** Lets the header's button show and hide the content: its id, and whether the content is hidden now. */
  body?: { id: string; hidden: boolean };
};

/** One block of the page: a header with its step number or icon, and the content under it. */
export function StepCard({ id, title, note, step, icon: Icon, aside, children, body }: StepCardProps) {
  return (
    <section aria-labelledby={id} className={`${card} rise`}>
      <div className="flex flex-wrap items-start gap-x-4 gap-y-3 border-b border-slate-100 bg-slate-50/70 px-5 py-4 sm:px-6">
        <span className={iconTile}>{step ? <span className="text-sm font-semibold" aria-hidden>{step}</span> : Icon && <Icon className="size-[18px]" aria-hidden />}</span>
        <div className="min-w-0 flex-1">
          {step && <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">Step {step}</p>}
          <h2 id={id} tabIndex={-1} className="text-base font-semibold text-slate-900 outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">{title}</h2>
          {note && <p className="mt-0.5 text-sm leading-relaxed text-slate-600">{note}</p>}
        </div>
        {aside}
      </div>
      <div id={body?.id} hidden={body?.hidden} className="space-y-4 px-5 py-5 sm:px-6">{children}</div>
    </section>
  );
}

const RISK_LOOK: Record<ProposalRisk, { icon: LucideIcon; badge: string }> = {
  safe: { icon: ShieldCheck, badge: 'bg-emerald-50 text-emerald-800 ring-emerald-200' },
  review: { icon: TriangleAlert, badge: 'bg-amber-50 text-amber-900 ring-amber-300' },
  blocked: { icon: Ban, badge: 'bg-rose-50 text-rose-800 ring-rose-200' },
  none: { icon: FileText, badge: 'bg-slate-100 text-slate-700 ring-slate-200' },
};

/** The risk of a change as a pill: the word always comes with the colour. */
export function RiskBadge({ risk, label }: { risk: ProposalRisk; label?: string }) {
  const look = RISK_LOOK[risk];
  const Icon = look.icon;
  return (
    <strong className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-semibold ring-1 ring-inset ${look.badge}`}>
      <Icon className="size-3.5" aria-hidden />
      {label ?? RISK_TEXT[risk].label}
    </strong>
  );
}

const CHIP = 'inline-flex items-center rounded-md bg-slate-100 px-1.5 py-0.5 text-[11px] font-medium text-slate-700 ring-1 ring-inset ring-slate-200';

export function RouteChip({ route }: { route: Route }) {
  return <span className={CHIP}>{ROUTE_TEXT[route].chip}</span>;
}

/** What the agent found for a finding that the app can fix in principle: it has no change to propose, so this takes the place of the chip that says "App can fix". */
export function NoFixChip() {
  return <span className={CHIP}>No automatic fix</span>;
}

/** The findings or proposals of one checklist section, under its full title and how many there are, as the Review page groups the checks. */
export function CheckGroup({ title, count, children }: { title: string; count: number; children: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="space-y-2">
      <h3 id={id} className="text-sm font-semibold text-slate-900">{title} <span className="font-normal text-slate-500">· {count}</span></h3>
      {children}
    </section>
  );
}

/** A showstopper in the plan, marked the way the Review page marks it. */
export function ShowstopperBadge() {
  return <TierBadge tier="showstopper" />;
}

/** A strongly recommended check in the plan, marked the way the Review page marks it. */
export function RecommendedBadge() {
  return <TierBadge tier="important" recommended />;
}

/** A failure next to the action that caused it; a session that ended also offers to reconnect, the way the Review page does. */
export function ErrorCallout({ error, runId }: { error?: string; runId: string }) {
  if (!error) return null;
  return (
    <div role="alert" className={`${callout.error} whitespace-pre-wrap`}>
      <CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
      <div className="min-w-0 flex-1 space-y-2">
        <p>{error}</p>
        {isOverlapError(error) && (
          <div className="space-y-1 whitespace-normal rounded-lg bg-white/80 px-3 py-2 text-slate-800 ring-1 ring-inset ring-rose-200">
            <p className="font-semibold text-slate-900">What to do</p>
            <p>{OVERLAP_HELP.why}</p>
            <p>{OVERLAP_HELP.what}</p>
          </div>
        )}
      </div>
      {error.includes(SESSION_ENDED) && (
        <button type="button" className={button} onClick={() => { rememberInterruptedReview(runId); reloadApp(); }}><RotateCw className="size-4" aria-hidden />Reconnect</button>
      )}
    </div>
  );
}

/** A confirmation that something worked; its container is always there so that screen readers announce the text when it appears. */
export function NoteLine({ note }: { note?: string }) {
  return (
    <div role="status" aria-live="polite">
      {note && <p className={callout.success}><CircleCheck className="mt-0.5 size-4 shrink-0 text-emerald-600" aria-hidden />{note}</p>}
    </div>
  );
}

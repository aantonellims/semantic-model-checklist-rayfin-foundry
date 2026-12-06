import { CircleCheck, CircleDashed, CircleX, FlaskConical, Hourglass, ShieldAlert, ShieldCheck, ShieldX, TriangleAlert, type LucideIcon } from 'lucide-react';
import { useId, type ReactNode } from 'react';
import { LabelChip } from '@/evaluate/chips';
import { checkTitle, percentText, readinessTitle, scoreText, type Readiness, type ReadinessVerdict, type Section, type ShowstopperEntry, type ShowstopperState, type TierSummary } from '@/review-data';
import { button, callout, card, compact, iconTile } from '@/ui';

type Props = {
  readiness: Readiness;
  /** The checklist, for the title of each showstopper. */
  sections: Section[];
  /** Opens the finding of a check. */
  onOpenItem: (itemId: string) => void;
  /** Shows the Evaluate tab. */
  onOpenEvaluate: () => void;
};

const MEDIUM_AT = 60;
const HIGH_AT = 80;
const ZONES = [
  { label: 'Low', text: `below ${MEDIUM_AT} %`, tone: 'bg-rose-200' },
  { label: 'Medium', text: `${MEDIUM_AT} to ${HIGH_AT - 1} %`, tone: 'bg-amber-200' },
  { label: 'High', text: `${HIGH_AT} % or more`, tone: 'bg-emerald-200' },
] as const;

type VerdictLook = { icon: LucideIcon; tile: string; header: string };
const VERDICTS: Record<ReadinessVerdict, VerdictLook> = {
  ready: { icon: ShieldCheck, tile: 'bg-emerald-100 text-emerald-700', header: 'from-emerald-50' },
  conditional: { icon: ShieldAlert, tile: 'bg-amber-100 text-amber-800', header: 'from-amber-50' },
  blocked: { icon: ShieldX, tile: 'bg-rose-100 text-rose-700', header: 'from-rose-50' },
  incomplete: { icon: Hourglass, tile: 'bg-slate-100 text-slate-600', header: 'from-slate-50' },
};
/** A blocked model that answers well is not shown in the colour of one that does not: it has a little left to do, and the card says so. */
const CLOSE_LOOK: VerdictLook = { icon: ShieldAlert, tile: 'bg-amber-100 text-amber-800', header: 'from-amber-50' };

const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

function lead(readiness: Readiness): string {
  const { verdict, blocking, missing, errored, potential, evaluation } = readiness;
  const one = readiness.caveats.length === 1;
  const it = blocking.length === 1 ? 'it' : 'them';
  const lift = potential !== undefined && potential > (readiness.exact ?? readiness.score) && evaluation.counted ? ` Putting ${it} right would lift the score to about ${potential} %.` : '';
  // Before the model is tested with questions, a third of the points are still to be earned: the number is where it stands, not a judgement of the model.
  const untested = evaluation.state === 'none' ? ` The score is provisional: no test questions stand behind it yet, and Evaluate is worth up to ${evaluation.max} more points.` : '';
  switch (verdict) {
    case 'ready': return 'No showstopper is open and the model did well when it was tested. What is left would only make it better, and none of it stops you.';
    // Nothing stops the model, but a low score says that there is little evidence yet: the card says both, so that the verdict and the number never seem to disagree.
    case 'conditional': return readiness.band === 'low'
      ? `Nothing stops you from enabling this model, but the score is low: there is little evidence yet that Copilot will answer well. Read ${one ? 'the caveat' : 'the caveats'} below, then decide.`
      : `Nothing stops you from enabling this model. ${one ? 'There is one caveat' : 'There are some caveats'} below: read ${one ? 'it' : 'them'}, then decide.`;
    case 'blocked': return readiness.close && evaluation.score !== undefined
      ? `On its test questions the model scored ${percentText(evaluation.score)}. ${blocking.length === 1 ? 'One showstopper is still open' : `${plural(blocking.length, 'showstopper')} are still open`}: fix ${it}, or check ${it} and mark ${it} done. You can enable the model at any time.${lift}`
      : `${plural(blocking.length, 'showstopper')} ${blocking.length === 1 ? 'is' : 'are'} worth fixing first, or checking and marking done. Everything else can wait, and nothing here stops you from enabling the model: it is your decision.${lift}${untested}`;
    case 'incomplete': return `${plural(missing + errored, 'check')} ${missing + errored === 1 ? 'has' : 'have'} no result yet, so the score is provisional.`;
  }
}

const CAP_NOTES: Record<NonNullable<Readiness['cap']>['reason'], string> = {
  blocked: 'while a showstopper fails',
  confirmed: 'while a showstopper that still fails counts as handled only by your decision',
  evaluation: 'while the last evaluation is below its threshold',
};

/** "of 50" before an evaluation counts, "%" after: the scale of the score. */
const outOf = (readiness: Readiness) => (readiness.checksOnly ? ` of ${readiness.checksMax ?? 50}` : ' %');

/**
 * Why the number does not move: what holds it, and what was earned underneath, so that a fix that adds points while a showstopper still fails is not read
 * as a fix that did nothing (39, 39, 39, while the points underneath went 42.7, 42.9, 43.2).
 */
function HeldNote({ readiness }: { readiness: Readiness }) {
  const cap = readiness.cap!;
  const underneath = readiness.earned !== undefined && readiness.earned > cap.at;
  const which = cap.reason === 'blocked' && readiness.blocking.length ? ` (${readiness.blocking.join(', ')})` : cap.reason === 'confirmed' && readiness.confirmed.length ? ` (${readiness.confirmed.join(', ')})` : '';
  return (
    <div className="space-y-1 text-sm text-slate-600">
      <p>Held at {scoreText(cap.at)}{outOf(readiness)} {CAP_NOTES[cap.reason]}{which}.</p>
      {underneath && <p>Underneath, the points earned are <strong className="font-semibold text-slate-900">{scoreText(readiness.earned!)}{outOf(readiness)}</strong>: every fix still adds to them, and the score shows them once nothing holds it.</p>}
    </div>
  );
}

const signed = (points: number) => `${points > 0 ? '+' : '−'}${scoreText(Math.abs(points))}`;

/** How many checks the card lists by name; the rest are counted in one line, and the total always covers all of them. */
const GAINS_SHOWN = 12;

/** What each check gained or lost since the review was first complete: what the fixes earned, check by check, even while the score is held. */
function GainsNote({ readiness, titles }: { readiness: Readiness; titles: Map<string, string> }) {
  const gains = readiness.gains ?? [];
  const sum = (entries: readonly { points: number }[]) => Math.round(entries.reduce((total, entry) => total + entry.points, 0) * 10) / 10;
  const total = sum(gains);
  const rest = gains.slice(GAINS_SHOWN);
  const when = readiness.since ? new Date(readiness.since) : undefined;
  const date = when && !Number.isNaN(when.getTime()) ? ` (${when.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })})` : '';
  return (
    <div className="space-y-1 text-sm text-slate-600">
      <p>Since the review was first complete{date}, the checks {total >= 0 ? 'gained' : 'lost'} {scoreText(Math.abs(total))} {Math.abs(total) === 1 ? 'point' : 'points'}{readiness.cap ? ', underneath the hold' : ''}:</p>
      <ul aria-label="What each check gained or lost since the review was first complete" className="space-y-0.5 text-xs">
        {gains.slice(0, GAINS_SHOWN).map((entry) => (
          <li key={entry.itemId} className="flex gap-2">
            <span className={`w-10 shrink-0 text-right font-medium tabular-nums ${entry.points > 0 ? 'text-emerald-700' : 'text-rose-700'}`}>{signed(entry.points)}</span>
            <span className="min-w-0"><span className="text-slate-500">{entry.itemId}</span> {titles.get(entry.itemId) ?? ''}</span>
          </li>
        ))}
        {!!rest.length && <li className="pl-12 text-slate-500">and {rest.length} more {rest.length === 1 ? 'check' : 'checks'} ({signed(sum(rest))})</li>}
      </ul>
    </div>
  );
}

/** "14 of 36 pass, 8 warn, 2 fail": how a tier stands, and how far along its open checks are when some of them counted what is already in place. */
function tierResult(tier: TierSummary): string {
  if (!tier.applicable) return tier.total ? 'None applies' : tier.skipped ? `Skipped by choice (${tier.skipped} ${tier.skipped === 1 ? 'check' : 'checks'})` : 'None in this review';
  const standing = [`${tier.passed} of ${tier.applicable} pass`, ...(tier.warned ? [`${tier.warned} warn`] : []), ...(tier.failed ? [`${tier.failed} fail`] : []), ...(tier.notAssessed ? [`${tier.notAssessed} not assessed`] : [])].join(', ');
  const counted = tier.counted && tier.inPlace !== undefined ? `${standing} · ${inPlaceText(tier.counted, tier.inPlace)}` : standing;
  return tier.skipped ? `${counted} · ${tier.skipped} skipped by choice` : counted;
}

/** "already in place: 32 % on average in the 3 open checks that measure it": how far along the warnings and failures that counted their parts are. */
const inPlaceText = (counted: number, inPlace: number) => counted === 1
  ? `already in place: ${inPlace} % in the open check that measures it`
  : `already in place: ${inPlace} % on average in the ${counted} open checks that measure it`;

const points = (value: number) => (Number.isInteger(value) ? String(value) : value.toFixed(1));

type PartProps = { name: string; result: string; earned: number; max: number; action?: ReactNode };
function Part({ name, result, earned, max, action }: PartProps) {
  // A kind of check that was left out has no points to earn: it is named, and has no bar.
  if (max <= 0) return <li className="text-sm"><span className="font-semibold text-slate-900">{name}</span> <span className="text-slate-600">{result}</span></li>;
  const full = earned / max >= 0.8;
  return (
    <li className="space-y-1.5">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <p className="text-sm"><span className="font-semibold text-slate-900">{name}</span> <span className="text-slate-600">{result}</span></p>
        <p className="flex items-center gap-2.5 text-xs font-medium tabular-nums text-slate-600">{action}<span><span className="sr-only">Points: </span>{points(earned)} of {max}</span></p>
      </div>
      <progress aria-label={`${name}: ${points(earned)} of ${max} points`} className={`meter ${full ? 'meter-success' : ''}`} value={earned} max={max} />
    </li>
  );
}

const SHOWSTOPPER_LOOK: Record<ShowstopperState, { icon: LucideIcon; tone: string; text: string }> = {
  passed: { icon: CircleCheck, tone: 'text-emerald-600', text: 'Passed' },
  not_applicable: { icon: CircleDashed, tone: 'text-slate-400', text: 'Does not apply' },
  warning: { icon: TriangleAlert, tone: 'text-amber-600', text: 'Warning: does not stop you' },
  failing: { icon: CircleX, tone: 'text-rose-600', text: 'Fails: worth fixing first' },
  confirmed: { icon: TriangleAlert, tone: 'text-amber-600', text: 'Fails, but you marked it done: not re-verified' },
  not_assessed: { icon: CircleDashed, tone: 'text-slate-500', text: 'No result yet' },
};
/** How a showstopper looks: a decision of the person changes what a warning or a failure says. */
function lookOf(entry: ShowstopperEntry): { icon: LucideIcon; tone: string; text: string } {
  const look = SHOWSTOPPER_LOOK[entry.state];
  if (entry.decision === 'kept' && entry.state === 'confirmed') return { ...look, text: 'Fails, but you kept it as it is' };
  if (entry.decision === 'kept' && entry.state === 'warning') return { ...look, tone: 'text-slate-500', text: 'Warning, kept as it is: counts as handled' };
  if (entry.decision === 'done' && entry.state === 'warning') return { ...look, tone: 'text-slate-500', text: 'Warning, marked done: counts as handled' };
  return look;
}
/** "Your decisions count as handled: 2 findings kept as they are and 1 marked done add 1.4 points to the score." */
function decisionsText(decisions: NonNullable<Readiness['decisions']>): string {
  const parts = [
    ...(decisions.kept ? [`${plural(decisions.kept, 'finding')} kept as ${decisions.kept === 1 ? 'it is' : 'they are'}`] : []),
    ...(decisions.done ? [`${plural(decisions.done, 'finding')} marked done`] : []),
  ];
  return `Your decisions count as handled: ${parts.join(' and ')} ${decisions.done + decisions.kept === 1 ? 'adds' : 'add'} ${points(decisions.points)} ${decisions.points === 1 ? 'point' : 'points'} to the score.`;
}
/** What to look at first: the showstoppers that stop the approval, then the ones that only wait for a check, then the ones that pass. */
const ATTENTION: Record<ShowstopperState, number> = { failing: 0, confirmed: 1, not_assessed: 2, warning: 3, passed: 4, not_applicable: 5 };
const byAttention = (a: ShowstopperEntry, b: ShowstopperEntry) => ATTENTION[a.state] - ATTENTION[b.state];

/** The answer to "can I enable this model for Copilot?": the verdict, the score and where it comes from, and the showstoppers that decide it. */
export function ReadinessCard({ readiness, sections, onOpenItem, onOpenEvaluate }: Props) {
  const headingId = useId();
  const look = readiness.close ? CLOSE_LOOK : VERDICTS[readiness.verdict];
  const Icon = look.icon;
  const titles = new Map(sections.flatMap((section) => section.items).map((item) => [item.id, checkTitle(item.text)]));
  const { tiers, evaluation } = readiness;
  // The score with one decimal, so that a decision that adds half a point shows; an older server sends only the whole score.
  const shown = readiness.exact ?? readiness.score;
  const applicable = readiness.showstoppers.filter((entry) => entry.state !== 'not_applicable').sort(byAttention);
  const notApplicable = readiness.showstoppers.filter((entry) => entry.state === 'not_applicable').map((entry) => entry.itemId);
  const evaluationResult = evaluation.counted && evaluation.score !== undefined
    ? `${percentText(evaluation.score, evaluation.state === 'low' ? HIGH_AT / 100 : undefined)} on the current model`
    : evaluation.state === 'stale' ? 'Out of date: the model changed since' : 'Not evaluated yet';
  return (
    <section aria-labelledby={headingId} data-verdict={readiness.verdict} className={`${card} rise overflow-hidden`}>
      <div className={`flex items-start gap-3 border-b border-slate-100 bg-gradient-to-r ${look.header} via-transparent to-transparent px-6 py-5`}>
        <span className={`${iconTile} ${look.tile}`}><Icon className="size-[18px]" aria-hidden /></span>
        <div className="min-w-0">
          <p className="text-xs font-semibold uppercase tracking-wider text-slate-500">Copilot readiness</p>
          <h2 id={headingId} className="mt-0.5 text-lg font-semibold text-slate-900">{readinessTitle(readiness)}</h2>
          <p className="mt-1 text-sm leading-relaxed text-slate-600">{lead(readiness)}</p>
        </div>
      </div>
      <div className="grid gap-6 px-6 py-5 lg:grid-cols-[minmax(0,15rem)_minmax(0,1fr)]">
        <div className="space-y-2.5">
          <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">Score</p>
          <p className="text-5xl font-semibold tabular-nums text-slate-900"><span className="sr-only">Readiness score:</span>{' '}{scoreText(shown)}{readiness.checksOnly ? <span className="text-2xl font-medium text-slate-500"> of {readiness.checksMax ?? 50}</span> : ' %'}</p>
          {readiness.checksOnly && <p className="text-sm text-slate-600">From the checks alone: the evaluation can add up to {readiness.evaluation.max} more points, and none of it is needed to enable the model.</p>}
          <LabelChip label={readiness.band} />
          {readiness.verdict === 'incomplete' && <p className="text-sm text-slate-600">Provisional until every check has a result.</p>}
          <div className="relative pt-1">
            <div className="flex h-3 overflow-hidden rounded-full" aria-hidden>
              <div className="w-[60%] bg-rose-200" /><div className="w-[20%] bg-amber-200" /><div className="flex-1 bg-emerald-200" />
            </div>
            <div aria-hidden className="absolute top-0 h-5 w-1 -translate-x-1/2 rounded bg-slate-900 ring-2 ring-white" style={{ left: `${Math.min(readiness.checksOnly ? (shown / (readiness.checksMax ?? 50)) * 100 : shown, 100)}%` }} />
          </div>
          <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-600">
            {ZONES.map((zone) => (
              <li key={zone.label} className="flex items-center gap-1.5"><span className={`size-2.5 rounded-full ${zone.tone}`} aria-hidden /><span><strong className="font-semibold">{zone.label}:</strong> {zone.text}</span></li>
            ))}
          </ul>
          {readiness.cap && <HeldNote readiness={readiness} />}
          {!!readiness.gains?.length && <GainsNote readiness={readiness} titles={titles} />}
        </div>
        <div className="min-w-0 space-y-5">
          <div className="space-y-3">
            <h3 className="text-sm font-semibold text-slate-900">Where the score comes from</h3>
            <ul aria-label="Where the score comes from" className="space-y-3">
              <Part name="Showstoppers" result={tierResult(tiers.showstopper)} earned={tiers.showstopper.points} max={tiers.showstopper.max} />
              <Part name="Evaluation" result={evaluationResult} earned={evaluation.points} max={evaluation.max}
                action={!evaluation.counted && <button type="button" className={`${button} ${compact}`} onClick={onOpenEvaluate}><FlaskConical className="size-3.5" aria-hidden />Open Evaluate</button>} />
              <Part name="Important checks" result={tierResult(tiers.important)} earned={tiers.important.points} max={tiers.important.max} />
              <Part name="Nice to have" result={tierResult(tiers.nice)} earned={tiers.nice.points} max={tiers.nice.max} />
            </ul>
            {readiness.decisions && <p className="text-xs leading-relaxed text-slate-600">{decisionsText(readiness.decisions)}</p>}
          </div>
          {!!readiness.caveats.length && (
            <div role="group" aria-label="Worth a look" className={`${callout.warn} flex-col`}>
              <p className="flex items-center gap-2 font-medium"><TriangleAlert className="size-4 shrink-0" aria-hidden />Worth a look</p>
              <ul className="list-disc space-y-1 pl-5">{readiness.caveats.map((caveat) => <li key={caveat}>{caveat}</li>)}</ul>
            </div>
          )}
          {!!applicable.length && (
            <div className="space-y-1">
              <h3 className="text-sm font-semibold text-slate-900">Showstoppers: what must be right</h3>
              <ul aria-label="Showstoppers" className="divide-y divide-slate-100">
                {applicable.map((entry) => {
                  const state = lookOf(entry);
                  const StateIcon = state.icon;
                  const open = entry.state === 'failing' || entry.state === 'warning' || entry.state === 'confirmed';
                  return (
                    <li key={entry.itemId} data-state={entry.state} data-item={entry.itemId} className="flex flex-wrap items-start gap-x-3 gap-y-1 py-2.5">
                      <StateIcon className={`mt-0.5 size-4 shrink-0 ${state.tone}`} aria-hidden />
                      <div className="min-w-0 flex-1">
                        <p className="text-sm text-slate-900"><span className="font-medium">{titles.get(entry.itemId) ?? entry.itemId}</span> <span className="text-xs text-slate-500">{entry.itemId}</span></p>
                        <p className="text-xs text-slate-600">{state.text}{open && entry.gain > 0 && <> · worth about {points(entry.gain)} points</>}</p>
                        {open && <p className="mt-1 text-xs leading-relaxed text-slate-600">{entry.why}</p>}
                      </div>
                      {open && (
                        <button type="button" className={`${button} ${compact}`} aria-label={`Open the finding of ${entry.itemId}`} onClick={() => onOpenItem(entry.itemId)}>Open</button>
                      )}
                    </li>
                  );
                })}
              </ul>
              {!!notApplicable.length && <p className="pt-1 text-xs text-slate-500">Does not apply to this review: {notApplicable.join(', ')}.</p>}
            </div>
          )}
          <p className="text-sm leading-relaxed text-slate-600">You do not need 100 %. Nothing stops you from enabling the model: a failing showstopper is the first thing to fix, and every other open item only lowers the score. It is a guide, not a certificate.</p>
          <details className="text-sm text-slate-700">
            <summary className="w-fit cursor-pointer rounded font-medium text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">How is the score worked out?</summary>
            <p className="mt-2 leading-relaxed">
              The score has 100 points in two halves: the checks earn up to 50 (30 for the showstoppers, 15 for the important checks and 5 for the nice-to-have ones) and the evaluation of the model on questions earns the other 50. Until you evaluate, the score is shown out of 50 and judged against that, so a model is not called low for not having been tested.
              A check that passes earns its whole share. A warning earns at least half of it, and more when the check counted what is already in place: a warning that is 90 % in place earns 90 % of its share (only a pass earns all of it). A failure earns what is in place, up to 45 %, when the check counted it, and nothing otherwise. A warning or a failure that you mark done, or keep as it is after reading it, counts as handled and earns its whole share, except a showstopper that still fails: it earns at least half, until a run confirms it. A check that does not apply is left out, and a check without a result earns nothing.
              An evaluation made before the model changed earns nothing until you evaluate again. The score is never High while a showstopper still fails, while one counts as handled only by your decision,
              or while the last evaluation is below its threshold: it is held at {HIGH_AT - 1} then, and never lower than the points that were earned. High is {HIGH_AT} and above, medium {MEDIUM_AT} and above.
              {Object.values(tiers).some((tier) => tier.skipped) && ' Checks that you chose to skip are not scored: when a whole kind is skipped, its points are left out and the score is read out of the points of the kinds that were checked.'}
            </p>
          </details>
        </div>
      </div>
    </section>
  );
}

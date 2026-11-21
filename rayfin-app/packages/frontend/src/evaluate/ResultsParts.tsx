import { ArrowRight, CircleCheck, Equal, TrendingDown, TrendingUp, TriangleAlert } from 'lucide-react';
import {
  HIGH_AT, labelFor, MEDIUM_AT, percent, percentOf, plural,
  type EvalRunSummary, type EvaluationGate, type FixGroup, type Tally,
} from '@/eval-data';
import { LabelChip, RouteTag } from '@/evaluate/chips';
import { formatDay, formatWhen } from '@/evaluate/format';
import { backendLabel, categoryLabel, difficultyLabel, RUN_STATUS_LABEL } from '@/evaluate/labels';
import { percentText } from '@/review-data';
import { button, callout, primary } from '@/ui';

const ZONES = [
  { label: 'Low', text: `below ${percentOf(MEDIUM_AT)} %`, tone: 'bg-rose-200' },
  { label: 'Medium', text: `${percentOf(MEDIUM_AT)} to ${percentOf(HIGH_AT) - 1} %`, tone: 'bg-amber-200' },
  { label: 'High', text: `${percentOf(HIGH_AT)} % or more`, tone: 'bg-emerald-200' },
] as const;

type CardProps = {
  run: EvalRunSummary; previous?: EvalRunSummary; onJumpToRun: () => void;
  /** Every question has an answer, but too much of the run ended in an error for a score (`hasNoScore`). */
  noScore?: boolean;
  /** The questions that ended in an error can be asked again from the results: there is one listed, and the model has not changed. */
  canRetry?: boolean;
};

/** The score, in words and on a scale, with what it is compared with and whether it still describes the model. */
export function ConfidenceCard({ run, previous, onJumpToRun, noScore = false, canRetry = false }: CardProps) {
  const score = run.confidence;
  const label = run.label ?? (score === undefined ? undefined : labelFor(score));
  const delta = score !== undefined && previous?.confidence !== undefined ? percentOf(score) - percentOf(previous.confidence) : undefined;
  const Trend = delta === undefined || delta === 0 ? Equal : delta > 0 ? TrendingUp : TrendingDown;
  const passed = run.counts?.pass;
  // A question that ended in an error is in no score: the server leaves it out (summarizeRun), so the counts here do too.
  const unscored = run.counts?.error ?? 0;
  const scoredQuestions = Math.max(0, run.answered - unscored);
  return (
    <div className="space-y-4">
      {run.status !== 'complete' && (
        <div className={`${callout.warn} flex-wrap items-center`}>
          <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
          <p className="min-w-0 flex-1">
            {run.status === 'error'
              ? 'Every question ended in an error, so there is no score. That usually means the assistant could not run, not that the model is wrong. Run the evaluation again.'
              : noScore
                ? `Only ${scoredQuestions} of ${run.questionCount} questions could be scored: ${run.questionCount - scoredQuestions === 1 ? 'the other one ended' : 'the others ended'} in an error, which usually means that the query service did not answer, and ${run.questionCount - scoredQuestions === 1 ? 'it holds' : 'they hold'} too much of the run (harder questions count more) for a score to stand. There is no score, and the approval does not use this run. ${canRetry ? 'Use the button below to ask again.' : 'Run the evaluation again.'}`
                : `This run did not finish: ${run.answered} of ${run.questionCount} questions have an answer. The score covers only those, and the approval does not use it until a run has finished.`}
          </p>
          <button type="button" className={button} onClick={onJumpToRun}>Go to step 3<ArrowRight className="size-4" aria-hidden /></button>
        </div>
      )}
      <div className="grid gap-6 lg:grid-cols-[minmax(0,15rem)_minmax(0,1fr)]">
        <div className="space-y-2">
          <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">Confidence</p>
          {score === undefined ? <p className="text-lg text-slate-600">Not scored yet</p> : (
            <>
              <p className="text-5xl font-semibold tabular-nums text-slate-900"><span className="sr-only">Confidence:</span>{' '}{percent(score)}</p>
              {label && <LabelChip label={label} />}
              {delta !== undefined && previous && (
                <p className="flex items-center gap-1.5 text-sm text-slate-600">
                  <Trend className="size-4 shrink-0" aria-hidden />
                  <span>{delta === 0 ? 'No change' : `${delta > 0 ? 'Up' : 'Down'} ${plural(Math.abs(delta), 'point')}`} since the run on {formatDay(previous.finishedAt ?? previous.createdAt)}</span>
                </p>
              )}
            </>
          )}
        </div>
        <div className="space-y-3">
          {score !== undefined && (
            <div className="space-y-2">
              <div className="relative">
                <div className="flex h-3 overflow-hidden rounded-full" aria-hidden>
                  <div className="w-[60%] bg-rose-200" /><div className="w-[20%] bg-amber-200" /><div className="flex-1 bg-emerald-200" />
                </div>
                <div aria-hidden className="absolute -top-1 h-5 w-1 -translate-x-1/2 rounded bg-slate-900 ring-2 ring-white" style={{ left: `${percentOf(score)}%` }} />
              </div>
              <ul className="flex flex-wrap gap-x-5 gap-y-1 text-xs text-slate-600">
                {ZONES.map((zone) => (
                  <li key={zone.label} className="flex items-center gap-1.5"><span className={`size-2.5 rounded-full ${zone.tone}`} aria-hidden /><span><strong className="font-semibold">{zone.label}:</strong> {zone.text}</span></li>
                ))}
              </ul>
            </div>
          )}
          {passed !== undefined && <p className="text-sm text-slate-700">{`${passed} of ${plural(scoredQuestions, 'question')} passed completely. Harder questions count more.`}</p>}
          {run.current
            ? <p className="flex items-center gap-1.5 text-sm text-emerald-800"><CircleCheck className="size-4 shrink-0" aria-hidden />The reviewed model definition matches this run; its data may have refreshed.</p>
            : <p className={callout.warn}><TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />The model changed since this run, so the score may no longer describe it. Run the evaluation again to test the model as it is now.</p>}
          <details className="text-sm text-slate-700">
            <summary className="w-fit cursor-pointer rounded font-medium text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">How is the confidence worked out?</summary>
            <p className="mt-2 leading-relaxed">
              Every question earns points: all of them for a correct answer, about half for a partly right one, 75 % for rightly asking what was meant by an ambiguous question, and none for a wrong answer
              or an answer to a question the model cannot answer. Harder questions count more (simple 1, medium 2, complex 3). The confidence is the share of all the points that were earned.
              A question that could not be checked, because its reference query does not run or Power BI did not answer, says nothing about the model, so it is left out of the confidence and of the groups below. When the questions that could be scored hold less than 80 % of the weight of all the questions of the run, what is missing could change the result too much, so the run has no score until they are asked again.
              It finds gaps in the model; it is not a certificate.
            </p>
          </details>
        </div>
      </div>
    </div>
  );
}

const share = (tally: Tally) => (tally.total ? tally.passed / tally.total : 0);
const barTone = (value: number) => (value >= HIGH_AT ? 'bg-emerald-500' : value >= MEDIUM_AT ? 'bg-amber-400' : 'bg-rose-500');

function Bars({ title, entries }: { title: string; entries: [string, Tally][] }) {
  if (!entries.length) return null;
  return (
    <div className="space-y-2.5">
      <h3 className="text-sm font-semibold text-slate-900">{title}</h3>
      <ul className="space-y-2.5">
        {entries.map(([name, tally]) => (
          <li key={name} className="space-y-1">
            <div className="flex items-baseline justify-between gap-3 text-sm">
              <span className="text-slate-800">{name}</span>
              <span className="tabular-nums text-slate-600">{tally.passed} of {tally.total} passed</span>
            </div>
            <div aria-hidden className="h-2 overflow-hidden rounded-full bg-slate-200"><div className={`h-full rounded-full ${barTone(share(tally))}`} style={{ width: `${share(tally) * 100}%` }} /></div>
          </li>
        ))}
      </ul>
    </div>
  );
}

const DIFFICULTY_ORDER = ['simple', 'medium', 'complex', 'very-complex'];

/** How the questions fared by difficulty, by category and by subject area: where the model is strong, and where it is not. */
export function Breakdown({ run }: { run: EvalRunSummary }) {
  const byDifficulty = Object.entries(run.byDifficulty ?? {}).sort(([a], [b]) => DIFFICULTY_ORDER.indexOf(a) - DIFFICULTY_ORDER.indexOf(b)).map(([name, tally]): [string, Tally] => [difficultyLabel(name), tally]);
  const byCategory = Object.entries(run.byCategory ?? {}).sort(([, a], [, b]) => b.total - a.total).map(([name, tally]): [string, Tally] => [categoryLabel(name), tally]);
  // One area would only repeat the whole run, and a run from before the areas were told has none.
  const byArea = Object.entries(run.byArea ?? {}).sort(([, a], [, b]) => b.total - a.total);
  if (!byDifficulty.length && !byCategory.length) return null;
  return (
    <div className="grid gap-6 sm:grid-cols-2">
      <Bars title="By difficulty" entries={byDifficulty} />
      <Bars title="By category" entries={byCategory} />
      {byArea.length > 1 && <Bars title="By subject area" entries={byArea} />}
    </div>
  );
}

/** The few changes that would help the most questions, with who can make each one. */
export function FixFirst({ groups, onImprove }: { groups: FixGroup[]; onImprove: () => void }) {
  if (!groups.length) return null;
  return (
    <section aria-label="What to fix first" className="space-y-3 rounded-xl border border-slate-200 bg-slate-50/60 p-4">
      <div>
        <h3 className="text-sm font-semibold text-slate-900">What to fix first</h3>
        <p className="text-xs text-slate-500">Suggestions that would help several questions come first.</p>
      </div>
      <ol className="space-y-3">
        {groups.slice(0, 5).map((group) => (
          <li key={`${group.route}-${group.text}`} className="flex flex-col items-start gap-1.5 text-sm sm:flex-row sm:gap-3">
            <span className="shrink-0 sm:w-56"><RouteTag route={group.route} /></span>
            <span className="min-w-0 flex-1 text-slate-800">{group.text}<span className="block text-xs text-slate-500">{`Helps ${group.questionIds.join(', ')}`}</span></span>
          </li>
        ))}
      </ol>
      <button type="button" className={primary} onClick={onImprove}>Open Improve<ArrowRight className="size-4" aria-hidden /></button>
    </section>
  );
}

/** Every run of this model: when, how far it got, and how well it did. */
export function RunHistory({ runs, latestId }: { runs: EvalRunSummary[]; latestId?: string }) {
  if (!runs.length) return null;
  return (
    <div className="space-y-2.5">
      <h3 className="text-sm font-semibold text-slate-900">Earlier runs</h3>
      <div role="region" aria-label="Evaluation history" tabIndex={0} className="overflow-x-auto rounded-xl border border-slate-200 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
        <table className="w-full min-w-[40rem] text-sm">
          <caption className="sr-only">Evaluation history, newest first</caption>
          <thead>
            <tr className="bg-slate-50/70 text-left text-[11px] font-semibold uppercase tracking-wider text-slate-500">
              <th scope="col" className="px-3 py-2">Started</th>
              <th scope="col" className="px-3 py-2">Assistant</th>
              <th scope="col" className="px-3 py-2">Answered</th>
              <th scope="col" className="px-3 py-2">Confidence</th>
              <th scope="col" className="px-3 py-2">Status</th>
              <th scope="col" className="px-3 py-2">Model</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {runs.map((entry) => (
              <tr key={entry.id} className={entry.id === latestId ? 'bg-primary/5' : ''}>
                <td className="px-3 py-2 whitespace-nowrap text-slate-800">{formatWhen(entry.createdAt)}{entry.id === latestId && <span className="ml-2 text-xs font-semibold text-primary">Latest</span>}</td>
                <td className="px-3 py-2 text-slate-600">{backendLabel(entry.backend)}</td>
                <td className="px-3 py-2 tabular-nums text-slate-600">{entry.answered} of {entry.questionCount}</td>
                <td className="px-3 py-2 tabular-nums text-slate-800">{entry.confidence === undefined ? '–' : `${percent(entry.confidence)}${entry.label ? ` (${entry.label})` : ''}`}</td>
                <td className="px-3 py-2 text-slate-600">{RUN_STATUS_LABEL[entry.status]}</td>
                <td className={`px-3 py-2 ${entry.current ? 'text-slate-600' : 'font-medium text-amber-800'}`}>{entry.current ? 'Current model' : 'Model changed since'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/** Where the score goes next: the approval at the bottom of the Review page. */
export function ApprovalLink({ gate, onGo }: { gate: EvaluationGate; onGo: () => void }) {
  const bar = percent(gate.threshold);
  const detail = gate.state === 'ok' && gate.score !== undefined ? `${percent(gate.score)} meets the ${bar} bar that the approval looks for.`
    : gate.state === 'low' && gate.score !== undefined ? `${percentText(gate.score, gate.threshold)} is below the ${bar} bar. The approval asks you to accept that before you continue.`
      : gate.state === 'stale' ? 'The model changed since the last finished run. The approval asks you to run the evaluation again, or to accept the old result.'
        : 'There is no finished evaluation yet. The approval asks you to accept that before you continue.';
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-xl border border-slate-200 bg-white px-4 py-3">
      <p className="min-w-0 flex-1 text-sm text-slate-700">
        <strong className="font-semibold text-slate-900">The approval at the bottom of the Review page uses this result.</strong>{' '}{detail}
      </p>
      <button type="button" className={button} onClick={onGo}>Go to the approval<ArrowRight className="size-4" aria-hidden /></button>
    </div>
  );
}

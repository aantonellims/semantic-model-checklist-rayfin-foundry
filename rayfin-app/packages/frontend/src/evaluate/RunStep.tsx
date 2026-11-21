import { Clock, LoaderCircle, Play, Square } from 'lucide-react';
import { useEffect, useRef } from 'react';
import { latestRunOf, plural, validQuestions, whyNotContinue, type EvalState } from '@/eval-data';
import { Chip, VerdictBadge } from '@/evaluate/chips';
import { formatWhen, minutesFor } from '@/evaluate/format';
import { Alert, StepCard } from '@/evaluate/Frame';
import { CONTINUE_LABEL } from '@/evaluate/labels';
import { isAnswered, type Problem, type QuestionState, type RunView } from '@/evaluate/use-evaluation';
import { button, callout, primary, stop } from '@/ui';

type Props = {
  state: EvalState;
  runView?: RunView;
  notice: string;
  problem?: Problem;
  /** Why a run cannot be started or continued now; empty when it can. */
  blocked: string;
  onRun: () => void;
  onContinue: () => void;
  onStop: () => void;
  onReconnect: () => void;
};

const NUMBER_WORDS = ['none', 'one', 'two', 'three', 'four'];

function StateOf({ state }: { state: QuestionState }) {
  if (isAnswered(state)) return <VerdictBadge verdict={state.verdict} />;
  if (state === 'running') return <span className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-sky-800"><LoaderCircle className="size-3.5 animate-spin" aria-hidden />Answering</span>;
  if (state === 'unanswered') return <Chip tone="amber">No answer</Chip>;
  return <span className="shrink-0 text-xs text-slate-500">Waiting</span>;
}

function Progress({ state, view, onStop }: { state: EvalState; view: RunView; onStop: () => void }) {
  const total = view.order.length;
  const done = view.order.filter((id) => isAnswered(view.statuses[id] ?? 'waiting')).length;
  const text = new Map(state.questions.map((question) => [question.id, question.text]));
  // The button that started the run is disabled now, so the reader's place moves here: a screen reader says where the run stands, and Tab reaches Stop next.
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => { panel.current?.focus({ preventScroll: true }); }, []);
  return (
    <div ref={panel} tabIndex={-1} className="space-y-3 rounded-xl border border-sky-200 bg-sky-50/70 p-4 outline-none">
      <div role="status" aria-live="polite" className="space-y-1">
        <p className="flex items-center gap-2 text-sm font-semibold text-slate-900">
          <LoaderCircle className="size-4 animate-spin text-primary" aria-hidden />
          {total > 0 ? <span>{done} of {total} questions answered</span> : <span>Starting the evaluation</span>}
        </p>
        {view.waiting && <p className="text-sm text-slate-600">{view.waiting}</p>}
      </div>
      {total > 0 && <progress className="meter" aria-label="Evaluation progress" value={done} max={total} />}
      {total > 0 && (
        <ul aria-label="Progress of each question" tabIndex={0} className="grid max-h-64 gap-1.5 overflow-auto rounded-lg sm:grid-cols-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
          {view.order.map((id) => (
            <li key={id} className="flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-sm">
              <span className="font-mono text-xs text-slate-500">{id}</span>
              <span className="min-w-0 flex-1 truncate" title={text.get(id)}>{text.get(id) ?? ''}</span>
              <StateOf state={view.statuses[id] ?? 'waiting'} />
            </li>
          ))}
        </ul>
      )}
      <p className="text-xs text-slate-600">Keep this page open while the questions run. If you leave it, come back and choose Continue: the answers already saved are kept.</p>
      <button type="button" className={stop} disabled={view.stopping} onClick={onStop}>
        <Square className="size-3.5" aria-hidden />{view.stopping ? 'Stopping after the current questions...' : 'Stop after the current questions'}
      </button>
    </div>
  );
}

/** Step 3: what a run costs, the button that starts it, and, while it goes, which question is being answered and what each one earned. */
export function RunStep({ state, runView, notice, problem, blocked, onRun, onContinue, onStop, onReconnect }: Props) {
  const valid = validQuestions(state);
  const concurrency = Math.min(NUMBER_WORDS.length - 1, Math.max(1, state.limits.concurrency));
  const minutes = minutesFor(valid.length, concurrency);
  const latest = latestRunOf(state);
  // Every question was asked, but so many ended in an error that the run has no score: there is nothing to carry on, only the questions that ended in an error to ask again.
  const unscored = !!latest && latest.status === 'stopped' && latest.answered >= latest.questionCount && !runView;
  const unfinished = latest && (latest.status === 'running' || latest.status === 'stopped') && !runView && !unscored;
  const cannotContinue = unfinished ? whyNotContinue(state, latest) : undefined;
  const canContinue = !!unfinished && !cannotContinue;
  const hasRuns = state.runs.length > 0;
  const unreviewed = valid.filter((question) => question.kind === 'answerable' && !!question.referenceDax && !question.referenceReviewed).length;
  return (
    <StepCard step="run" number={3} title="Run the evaluation" done={latest?.status === 'complete'}
      subtitle="The assistant answers each ready question, and the app scores the answers against the expected results.">
      {problem?.step === 'run' && <Alert text={problem.text} onReconnect={problem.sessionEnded ? onReconnect : undefined} />}
      <p className="text-sm leading-relaxed text-slate-700">
        <Clock className="mr-1.5 inline size-4 align-[-3px] text-slate-500" aria-hidden />
        {`It takes about 1 minute per question, ${NUMBER_WORDS[concurrency]} at a time`}
        {valid.length > 0 ? `: about ${plural(minutes, 'minute')} for ${plural(valid.length, 'question')}.` : '.'}
        {' '}The assistant sees only what your model exposes to AI, and only runs read-only queries.
      </p>
      {unreviewed > 0 && <p className={callout.warn}>{plural(unreviewed, 'reference query is', 'reference queries are')} not marked reviewed. The score depends on those queries being correct; AI-generated DAX is not an independent oracle.</p>}
      {valid.some((question) => !!question.expectedAnswer) && <p className="text-xs text-slate-600">Fixed expected answers can become outdated after a data refresh even when the model definition has not changed.</p>}
      {unscored && (
        <div className={`${callout.info} flex-col`}>
          <p className="font-medium">
            {`The evaluation from ${formatWhen(latest.createdAt) || 'earlier'} has no score: ${plural(latest.counts?.error ?? 0, 'question ended', 'questions ended')} in an error.`}
          </p>
          <p>
            {whyNotContinue(state, latest)
              ? 'The model or the questions have changed since then. Start a new run to test them as they are now.'
              : 'Choose “Run them again” in the results (step 4) to ask those questions again: the answers that were saved are kept. Or start a new run.'}
          </p>
        </div>
      )}
      {unfinished && (
        <div className={`${callout.info} flex-col`}>
          <p className="font-medium">
            {`An evaluation from ${formatWhen(latest.createdAt) || 'earlier'} did not finish: ${latest.answered} of ${latest.questionCount} questions have an answer.`}
          </p>
          <p>
            {cannotContinue === 'questions-changed' ? 'The questions were changed after it started, so it cannot be continued. Start a new run to include the changes.'
              : cannotContinue ? 'The model has changed since then, so it cannot be continued. Start a new run to test the model as it is now.'
                : 'You can carry on where it stopped. The answers already saved are kept.'}
          </p>
        </div>
      )}
      {notice && !runView && <p role="status" className={callout.warn}>{notice}</p>}
      {runView ? <Progress state={state} view={runView} onStop={onStop} /> : (
        <div className="flex flex-wrap items-center gap-2.5">
          {canContinue && <button type="button" className={primary} disabled={!!blocked} onClick={onContinue}><Play className="size-4" aria-hidden />{CONTINUE_LABEL}</button>}
          <button type="button" className={canContinue ? button : primary} disabled={!!blocked} onClick={onRun}>
            {!canContinue && <Play className="size-4" aria-hidden />}
            {canContinue ? 'Start a new run instead' : hasRuns ? 'Run the evaluation again' : 'Run evaluation'}
          </button>
        </div>
      )}
      {blocked && !runView && <p className="text-xs text-slate-500">{blocked}</p>}
    </StepCard>
  );
}

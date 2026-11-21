import { Download, Gauge, Info, RotateCw, Trash2 } from 'lucide-react';
import { groupFixes, hasNoScore, latestRunOf, plural, previousRunOf, type EvalState } from '@/eval-data';
import { Alert, StepCard } from '@/evaluate/Frame';
import { Menu } from '@/evaluate/Menu';
import { ApprovalLink, Breakdown, ConfidenceCard, FixFirst, RunHistory } from '@/evaluate/ResultsParts';
import { ResultList } from '@/evaluate/ResultList';
import type { Problem, RunView } from '@/evaluate/use-evaluation';
import { button, callout } from '@/ui';

type Props = {
  state: EvalState;
  problem?: Problem;
  runView?: RunView;
  /** Something is running, so files and data cannot be touched. */
  busy: boolean;
  /** Questions that ended in an error can be asked again: signed in, agents ready, nothing running, and the model unchanged. */
  canRetry: boolean;
  onExport: (format: 'csv' | 'json' | 'md') => void;
  onRetryErrors: () => void;
  onDelete: (opener: HTMLElement) => void;
  onImprove: () => void;
  onGoReview: () => void;
  onJumpToRun: () => void;
  onReconnect: () => void;
};

/** Step 4: the confidence, where the model is weak, and every question's result with the reason it lost points and what would help. */
export function ResultsStep({ state, problem, runView, busy, canRetry, onExport, onRetryErrors, onDelete, onImprove, onGoReview, onJumpToRun, onReconnect }: Props) {
  const latest = latestRunOf(state);
  const results = state.results;
  const hasData = !!latest && (results.length > 0 || latest.confidence !== undefined);
  const errors = results.filter((result) => result.verdict === 'error').length;
  const unlisted = latest ? Math.max(0, latest.answered - results.length) : 0;
  const anything = state.questions.length > 0 || state.runs.length > 0;
  return (
    <StepCard step="results" number={4} title="Results" done={latest?.status === 'complete'}
      subtitle="How well the assistant answered, which questions it missed and why, and what would help.">
      {problem?.step === 'results' && <Alert text={problem.text} onReconnect={problem.sessionEnded ? onReconnect : undefined} />}
      {!hasData || !latest ? (
        <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed border-slate-300 bg-slate-50/60 px-6 py-8 text-center">
          <Gauge className="size-8 text-slate-400" aria-hidden />
          <p className="font-medium text-slate-800">No results yet</p>
          <p className="max-w-md text-sm text-slate-600">
            {runView ? 'The results appear here when the run finishes.' : 'Run the evaluation in step 3. When it finishes, the confidence score, the questions that failed and what to fix appear here.'}
          </p>
        </div>
      ) : (
        <>
          <ConfidenceCard run={latest} previous={previousRunOf(state, latest)} onJumpToRun={onJumpToRun} noScore={hasNoScore(state, latest)} canRetry={canRetry && errors > 0} />
          <div className={`${callout.info} flex-col`}>
            <p>This score measures a simulated assistant, not actual Copilot or Data Agent certification. Fixed answers may become outdated after data refreshes.</p>
            {state.latestOracle
              ? <p>{state.latestOracle.supplied} user-approved supplied answers; {state.latestOracle.reviewedDax} DAX references marked reviewed; {state.latestOracle.unreviewedDax} unreviewed DAX references in this run.</p>
              : <p>The question-reference provenance for this run is unavailable; do not assume its answers were independently verified.</p>}
          </div>
          {errors > 0 && canRetry && (
            <div className={`${callout.warn} flex-wrap items-center`}>
              <p className="min-w-0 flex-1">{`${plural(errors, 'question ended', 'questions ended')} in an error and ${errors === 1 ? 'is' : 'are'} not in the score. That usually means the assistant could not finish, not that the model is wrong.`}</p>
              <button type="button" className={button} disabled={busy} onClick={onRetryErrors}><RotateCw className="size-4" aria-hidden />{`Run ${errors === 1 ? 'it' : 'them'} again`}</button>
            </div>
          )}
          <FixFirst groups={groupFixes(results)} onImprove={onImprove} />
          <Breakdown run={latest} />
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 pt-4">
            <h3 className="text-sm font-semibold text-slate-900">Questions and answers</h3>
            <Menu label="Export results" icon={Download} disabled={busy} items={[
              { id: 'csv', label: 'CSV', hint: 'One row per question, for a spreadsheet.', onSelect: () => onExport('csv') },
              { id: 'json', label: 'JSON', hint: 'Everything the run recorded, for other tools.', onSelect: () => onExport('json') },
              { id: 'md', label: 'Markdown report', hint: 'A readable summary with the confidence, the breakdown and the failures.', onSelect: () => onExport('md') },
            ]} />
          </div>
          {unlisted > 0 && !runView && (
            <p className={callout.info}>
              <Info className="mt-0.5 size-4 shrink-0" aria-hidden />
              <span className="min-w-0 flex-1">
                {`${plural(unlisted, 'answer is', 'answers are')} not listed, because ${unlisted === 1 ? 'its question was' : 'their questions were'} changed or deleted after this run. The confidence still counts ${unlisted === 1 ? 'it' : 'them'}. Run the evaluation again to test the questions as they are now.`}
              </span>
            </p>
          )}
          <ResultList results={results} questions={state.questions} onImprove={onImprove} />
          <RunHistory runs={state.runs} latestId={latest.id} />
          <ApprovalLink gate={state.gate} onGo={onGoReview} />
        </>
      )}
      {anything && (
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 pt-4">
          <p className="min-w-0 flex-1 text-xs text-slate-500">The questions, answers and results are stored with this review, and only you can see them.</p>
          <button type="button" className={button} disabled={busy} onClick={(event) => onDelete(event.currentTarget)}><Trash2 className="size-4" aria-hidden />Delete my evaluation data</button>
        </div>
      )}
    </StepCard>
  );
}

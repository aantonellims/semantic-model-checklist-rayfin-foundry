import { ArrowDown, FileDown, ListChecks, RotateCw } from 'lucide-react';
import { plural, validQuestions, type EvalQuestion, type EvalState } from '@/eval-data';
import { CoverageCard } from '@/evaluate/CoverageCard';
import { Alert, StepCard } from '@/evaluate/Frame';
import { SOURCE_LABEL } from '@/evaluate/labels';
import { Menu } from '@/evaluate/Menu';
import { QuestionTable } from '@/evaluate/QuestionTable';
import type { Problem } from '@/evaluate/use-evaluation';
import { button, callout } from '@/ui';

type Props = {
  state: EvalState;
  /** Changing the questions needs the sign-in and nothing else running. */
  canEdit: boolean;
  busy: boolean;
  notice: string;
  problem?: Problem;
  onEdit: (question: EvalQuestion, opener: HTMLElement) => void;
  onDelete: (question: EvalQuestion, opener: HTMLElement) => void;
  onExport: (format: 'csv' | 'dataagent-csv') => void;
  /** Asks the server to check the questions it could not use again. */
  onRecheck: () => void;
  /** Takes the reader to the step that runs the questions. */
  onNext: () => void;
  onReconnect: () => void;
};

/** Step 2: the questions in a table, so that a person decides which are worth asking before anything is run. */
export function ReviewStep({ state, canEdit, busy, notice, problem, onEdit, onDelete, onExport, onRecheck, onNext, onReconnect }: Props) {
  const total = state.questions.length;
  const ready = validQuestions(state).length;
  const invalid = total - ready;
  const unreviewed = state.questions.filter((question) => question.status === 'ok' && question.kind === 'answerable' && !!question.referenceDax && !question.referenceReviewed).length;
  const source = SOURCE_LABEL[state.set.source];
  return (
    <StepCard step="review" number={2} title="Review the questions" done={state.runs.length > 0}
      subtitle="Check that each question is one a real user would ask and that its expected result makes sense. Edit or delete the ones that do not.">
      {problem?.step === 'review' && <Alert text={problem.text} onReconnect={problem.sessionEnded ? onReconnect : undefined} />}
      {notice && <p role="status" className={callout.info}>{notice}</p>}
      {total === 0 ? (
        <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed border-slate-300 bg-slate-50/60 px-6 py-8 text-center">
          <ListChecks className="size-8 text-slate-400" aria-hidden />
          <p className="font-medium text-slate-800">No questions yet</p>
          <p className="max-w-md text-sm text-slate-600">Write them in step 1, or add your own. They appear here so that you can check them before the evaluation runs.</p>
        </div>
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-sm text-slate-700">
              <strong className="font-semibold text-slate-900">{plural(total, 'question')}</strong>
              {` · ${ready} ready to run`}
              {invalid > 0 ? ` · ${invalid} need${invalid === 1 ? 's' : ''} attention` : ''}
              {source ? ` · ${source}` : ''}
            </p>
            <Menu label="Export questions" icon={FileDown} disabled={busy} items={[
              { id: 'csv', label: 'Questions as CSV', hint: 'The question, difficulty, category and reference query. You can edit the file and import it again.', onSelect: () => onExport('csv') },
              { id: 'dataagent-csv', label: 'Data Agent evaluation format', hint: 'The question and its expected answer, for a Fabric Data Agent evaluation.', onSelect: () => onExport('dataagent-csv') },
            ]} />
          </div>
          {invalid > 0 && (
            <div className={`${callout.warn} flex-wrap items-center`}>
              <p className="min-w-0 flex-1">
                {`${plural(invalid, 'question needs', 'questions need')} a fix before ${invalid === 1 ? 'it' : 'they'} can run. The table says why. Edit or delete ${invalid === 1 ? 'it' : 'them'}, or check again if the model has changed since. Questions like this are kept, but not run.`}
              </p>
              <button type="button" className={button} disabled={!canEdit} onClick={onRecheck}><RotateCw className="size-4" aria-hidden />Check again</button>
            </div>
          )}
          {unreviewed > 0 && <p className={callout.warn}>{plural(unreviewed, 'reference query has', 'reference queries have')} not been marked reviewed. AI-generated DAX is not independent validation; edit each question to review its query and expected result.</p>}
          {state.coverage && <CoverageCard coverage={state.coverage} />}
          <QuestionTable questions={state.questions} disabled={!canEdit} onEdit={onEdit} onDelete={onDelete} />
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-xs text-slate-500">Questions marked &quot;Unanswerable by design&quot; check that the assistant says so instead of guessing.</p>
            {ready > 0 && <button type="button" className={button} onClick={onNext}>Continue to step 3<ArrowDown className="size-4" aria-hidden /></button>}
          </div>
        </>
      )}
    </StepCard>
  );
}

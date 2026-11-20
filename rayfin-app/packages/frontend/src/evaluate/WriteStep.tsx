import { ArrowDown, LoaderCircle, Plus, Sparkles, Square, TriangleAlert, Upload } from 'lucide-react';
import { useEffect, useId, useRef, type ChangeEvent } from 'react';
import { ContextSuggestionCard } from '@/context-suggestion';
import { DIFFICULTIES, MAX_CONTEXT, SIZES, plural, type ContextSuggestion, type EvalSettings, type EvalState } from '@/eval-data';
import { Alert, StepCard } from '@/evaluate/Frame';
import { GENERATE_REST_LABEL, difficultyLabel } from '@/evaluate/labels';
import type { GenerationView, ImportReport, Problem, WriteReport } from '@/evaluate/use-evaluation';
import { button, callout, field, primary, stop } from '@/ui';

type Props = {
  state: EvalState;
  context: string;
  onContext: (value: string) => void;
  suggestion?: ContextSuggestion;
  contextNotice: string;
  onSuggest: () => void;
  onSaveContext: () => void;
  generation?: GenerationView;
  report?: WriteReport;
  importReport?: ImportReport;
  problem?: Problem;
  /** Writing needs the Microsoft sign-in, the Foundry agents and nothing else running. */
  canWrite: boolean;
  /** Adding and importing need the sign-in and nothing else running. */
  canEdit: boolean;
  onGenerate: () => void;
  settings: EvalSettings;
  onSettings: (settings: EvalSettings) => void;
  /** Asks before the whole set is replaced, which is the only way to write the batches again once they are all written. */
  onReplace: (opener: HTMLElement) => void;
  onStop: () => void;
  onAdd: (opener: HTMLElement) => void;
  onImport: (file: File) => void;
  /** Takes the reader to the next step, which is where the questions that were just added are. */
  onReview: () => void;
  onReconnect: () => void;
};

const MAX_SHOWN = 8;
const CSV_EXAMPLE = ['question,difficulty,category,reference_dax', '"What is the total sales?",simple,total,"EVALUATE ROW(""Total"", [Total Sales])"'].join('\n');

/** The reader's place moves to a message that has just appeared, so that a screen reader says it, and a keyboard continues from there. */
function useFocusWhenShown<T extends HTMLElement>(shown: unknown) {
  const element = useRef<T>(null);
  useEffect(() => {
    if (shown) element.current?.focus({ preventScroll: true });
  }, [shown]);
  return element;
}

const REVIEW_NEXT = <ArrowDown className="size-4" aria-hidden />;

function GenerationReport({ report, onReview }: { report: WriteReport; onReview: () => void }) {
  const stopped = report.completed < report.planned;
  const headline = stopped
    ? `Stopped after ${report.completed} of ${plural(report.planned, 'batch', 'batches')}. ${plural(report.added, 'question')} added so far. Use the Generate button to write the rest.`
    : report.added > 0
      ? `Done: the assistant added ${plural(report.added, 'question')}.`
      : 'The assistant did not add any questions this time. Try again, or add your own.';
  const tone = report.added > 0 && !stopped ? callout.success : stopped ? callout.info : callout.warn;
  const shown = report.dropped.slice(0, MAX_SHOWN);
  const focus = useFocusWhenShown<HTMLDivElement>(report);
  return (
    <div ref={focus} tabIndex={-1} className="space-y-2.5 outline-none">
      <div role="status" className={`${tone} flex-col`}>
        <p className="font-medium">{headline}</p>
        {report.notices.length > 0 && <ul className="list-disc space-y-0.5 pl-5">{report.notices.map((notice, index) => <li key={`${index}-${notice}`}>{notice}</li>)}</ul>}
      </div>
      {report.dropped.length > 0 && (
        <div className={`${callout.warn} flex-col`}>
          <p className="flex items-start gap-2 font-medium">
            <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
            {`${plural(report.dropped.length, 'question was', 'questions were')} dropped because their reference query failed or did not return an answer.`}
          </p>
          <details>
            <summary className="w-fit cursor-pointer rounded font-medium underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">Show which ones</summary>
            <ul className="mt-2 list-disc space-y-1 pl-5">
              {shown.map((entry, index) => <li key={`${index}-${entry.text}`}><span className="font-medium">{entry.text || 'A question'}</span>{entry.reason ? `: ${entry.reason}` : ''}</li>)}
            </ul>
            {report.dropped.length > shown.length && <p className="mt-1 pl-5">{`and ${report.dropped.length - shown.length} more.`}</p>}
          </details>
        </div>
      )}
      {report.added > 0 && <button type="button" className={button} onClick={onReview}>Review the questions{REVIEW_NEXT}</button>}
    </div>
  );
}

function ImportSummary({ report, onReview }: { report: ImportReport; onReview: () => void }) {
  const shown = report.problems.slice(0, MAX_SHOWN);
  const focus = useFocusWhenShown<HTMLDivElement>(report);
  return (
    <div ref={focus} tabIndex={-1} className="space-y-2.5 outline-none">
      <div role="status" className={report.added > 0 ? callout.success : callout.warn}>
        <p className="font-medium">{report.added > 0 ? `Added ${plural(report.added, 'question')} from ${report.fileName}.` : `No questions were added from ${report.fileName}.`}{report.notice ? ` ${report.notice}` : ''}</p>
      </div>
      {report.problems.length > 0 && (
        <div className={`${callout.warn} flex-col`}>
          <p className="font-medium">{report.added > 0 ? 'Some rows were skipped:' : 'What was wrong with the file:'}</p>
          <ul className="list-disc space-y-0.5 pl-5">
            {shown.map((problem, index) => <li key={`${index}-${problem.row}`}>{problem.row > 0 ? `Row ${problem.row}: ` : ''}{problem.message}</li>)}
          </ul>
          {report.problems.length > shown.length && <p>{`and ${report.problems.length - shown.length} more.`}</p>}
        </div>
      )}
      {!!report.notes?.length && <div className={`${callout.info} flex-col`}><p className="font-medium">Import notes:</p>
        <ul className="list-disc pl-5">{report.notes.slice(0, MAX_SHOWN).map((note, index) => <li key={`${index}-${note.row}`}>Row {note.row}: {note.message}</li>)}</ul>
      </div>}
      {report.added > 0 && <button type="button" className={button} onClick={onReview}>Review the questions{REVIEW_NEXT}</button>}
    </div>
  );
}

/** Step 1: the business context, and the three ways to get questions: written by the assistant, typed by hand, or imported. */
export function WriteStep({ state, context, onContext, suggestion, contextNotice, onSuggest, onSaveContext, generation, report, importReport, problem, canWrite, canEdit, onGenerate, settings, onSettings, onReplace, onStop, onAdd, onImport, onReview, onReconnect }: Props) {
  const contextId = useId();
  const hintId = useId();
  const counterId = useId();
  const sizeId = useId();
  const fileInput = useRef<HTMLInputElement>(null);
  const panel = useFocusWhenShown<HTMLDivElement>(generation !== undefined);
  const batches = state.limits.batches;
  const written = state.set.batchesDone.length;
  const target = settings.size;
  const full = state.questions.length >= state.limits.maxQuestions;
  const replacing = written >= batches && state.questions.length > 0;
  const label = replacing ? 'Write a new set of questions' : written > 0 && written < batches ? GENERATE_REST_LABEL : `Generate ${target} questions`;

  function onPick(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    // Choosing the same file a second time must work too.
    event.target.value = '';
    if (file) onImport(file);
  }

  return (
    <StepCard step="write" number={1} title="Write the test questions" done={state.questions.length > 0}
      subtitle="The assistant drafts questions from your model. You can also add your own, or import a golden set from a CSV file.">
      {problem?.step === 'write' && <Alert text={problem.text} onReconnect={problem.sessionEnded ? onReconnect : undefined} />}
      <div className="space-y-1.5">
        <label htmlFor={contextId} className="text-sm font-medium text-slate-900">Business context <span className="font-normal text-slate-500">(optional)</span></label>
        <p id={hintId} className="text-xs text-slate-500">Write your own context or ask the assistant to suggest one from the model. Review its assumptions before using them.</p>
        <textarea id={contextId} rows={3} maxLength={MAX_CONTEXT} className={field} value={context} disabled={!!generation} aria-describedby={`${hintId} ${counterId}`}
          placeholder="Example: Sales model for a retailer. Finance reviews monthly revenue and margin by product category and region; the fiscal year starts in July."
          onChange={(event) => onContext(event.target.value)} />
        <p id={counterId} className="text-right text-xs tabular-nums text-slate-500">{context.length} / {MAX_CONTEXT}</p>
        <div className="flex flex-wrap gap-2">
          <button type="button" className={button} disabled={!canWrite} onClick={onSuggest}><Sparkles className="size-4" aria-hidden />Suggest context from model</button>
          <button type="button" className={button} disabled={!canEdit} onClick={onSaveContext}>Save context for both pages</button>
        </div>
        <p className="text-xs text-slate-500">Saving shares this text with Improve. A suggestion never changes your text until you choose to add it.</p>
        {contextNotice && context === state.sharedContext && <p role="status" className="text-sm text-emerald-700">{contextNotice}</p>}
      </div>
      {suggestion && <ContextSuggestionCard suggestion={suggestion} context={context} limit={MAX_CONTEXT} canUse={canEdit} onUse={onContext} />}
      {!generation && (written === 0 || replacing) && (
        <fieldset className="space-y-2 rounded-xl border border-slate-200 p-3">
          <legend className="px-1 text-sm font-medium text-slate-900">Test settings</legend>
          <div className="flex flex-wrap items-center gap-2 text-sm text-slate-700">
            <label htmlFor={sizeId}>Number of questions</label>
            <select id={sizeId} className={field + ' w-auto'} value={settings.size} disabled={!canWrite} onChange={(event) => onSettings({ ...settings, size: Number(event.target.value) })}>
              {SIZES.map((size) => <option key={size} value={size}>{size}</option>)}
            </select>
          </div>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-slate-700" role="group" aria-label="Complexity levels">
            <span>Complexity:</span>
            {DIFFICULTIES.map((level) => {
              const on = settings.levels.includes(level);
              const onlyOne = on && settings.levels.length === 1;
              return (
                <label key={level} className="inline-flex items-center gap-1.5">
                  <input type="checkbox" checked={on} disabled={!canWrite || onlyOne}
                    onChange={() => onSettings({ ...settings, levels: DIFFICULTIES.filter((entry) => (entry === level ? !on : settings.levels.includes(entry))) })} />
                  {difficultyLabel(level)}
                </label>
              );
            })}
          </div>
          <p className="text-xs text-slate-500">Keep at least one level. The questions are spread across the levels you keep, with a few ambiguous and unanswerable ones to test how the assistant refuses.</p>
        </fieldset>
      )}
      <div className="flex flex-wrap items-center gap-2.5">
        <button type="button" className={replacing ? button : primary} disabled={!canWrite || (full && !replacing)} onClick={(event) => (replacing ? onReplace(event.currentTarget) : onGenerate())}>
          <Sparkles className="size-4" aria-hidden />{label}
        </button>
        <button type="button" className={button} disabled={!canEdit || full} onClick={(event) => onAdd(event.currentTarget)}><Plus className="size-4" aria-hidden />Add my own question</button>
        <button type="button" className={button} disabled={!canEdit || full} onClick={() => fileInput.current?.click()}><Upload className="size-4" aria-hidden />Import CSV</button>
        <input ref={fileInput} type="file" hidden accept=".csv,text/csv" aria-label="CSV file with questions" onChange={onPick} />
      </div>
      {full
        ? <p className="text-xs text-slate-500">{`The set already holds the most questions it can (${state.limits.maxQuestions}). Delete some to add more.`}</p>
        : !generation && (
          <p className="text-xs text-slate-500">
            {replacing
              ? `The assistant has written all ${batches} batches. Writing a new set replaces every question in step 2, including the ones you added or changed.`
              : `Writing takes a few minutes: the assistant writes ${plural(batches, 'batch', 'batches')} of questions, and the app checks each one against your model.`}
          </p>
        )}
      {generation && (
        <div ref={panel} tabIndex={-1} className="space-y-3 rounded-xl border border-sky-200 bg-sky-50/70 p-4 outline-none">
          <div role="status" aria-live="polite" className="space-y-1">
            <p className="flex items-center gap-2 text-sm font-semibold text-slate-900">
              <LoaderCircle className="size-4 animate-spin text-primary" aria-hidden />
              <span>Batch {generation.batch + 1} of {batches}</span>
            </p>
            <p className="text-sm text-slate-600">
              {generation.waiting || `The assistant is writing questions and the app is running each reference query. ${plural(generation.added, 'new question')} so far.`}
            </p>
          </div>
          <progress className="meter" aria-label="Question writing progress" value={generation.position} max={generation.total} />
          <button type="button" className={stop} disabled={generation.stopping} onClick={onStop}>
            <Square className="size-3.5" aria-hidden />{generation.stopping ? 'Stopping after this batch...' : 'Stop after this batch'}
          </button>
        </div>
      )}
      {report && !generation && <GenerationReport report={report} onReview={onReview} />}
      {importReport && <ImportSummary report={importReport} onReview={onReview} />}
      <details className="text-sm text-slate-700">
        <summary className="w-fit cursor-pointer rounded font-medium text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">What should the CSV file look like?</summary>
        <div className="mt-2 space-y-2 leading-relaxed">
          <p>
            One question per row, with a header row. The columns can be in any order: <strong>question</strong> (required), <strong>difficulty</strong> (simple, medium, complex or very-complex),
            <strong> category</strong>, <strong>reference_dax</strong>, or <strong>expected_answer</strong>. A supplied answer must be a JSON scalar (for text, include JSON quotes) or a JSON table with columns and rows.
          </p>
          <p>The app runs each reference query. Imported expected answers are kept but cannot be scored until you review and approve each one. If both columns are present, reference DAX is used and the answer column is informational.</p>
          <pre role="region" aria-label="Example CSV file" tabIndex={0} className="overflow-auto rounded-lg bg-slate-100 p-3 font-mono text-xs text-slate-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">{CSV_EXAMPLE}</pre>
        </div>
      </details>
    </StepCard>
  );
}

import { CircleAlert, Info, LoaderCircle, RotateCw, TriangleAlert } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { DEFAULT_SETTINGS, latestRunOf, percent, plural, validQuestions, type EvalQuestion, type EvalSettings } from '@/eval-data';
import { ConfirmDialog } from '@/evaluate/ConfirmDialog';
import { bringIntoView, stepAnchor } from '@/evaluate/dom';
import { forgetSavedContext, keepContext, keepSettings, keptContext, keptSettings } from '@/evaluate/draft';
import { FlowSteps, Intro, type FlowStep } from '@/evaluate/Frame';
import { BLOCKED_WHILE_LOOKING, LOOKING_REASON, LOOKING_TEXT, RUN_STATUS_LABEL } from '@/evaluate/labels';
import { QuestionDialog } from '@/evaluate/QuestionDialog';
import { ResultsStep } from '@/evaluate/ResultsStep';
import { ReviewStep } from '@/evaluate/ReviewStep';
import { RunStep } from '@/evaluate/RunStep';
import { isAnswered, useEvaluation, type StepKey } from '@/evaluate/use-evaluation';
import { WriteStep } from '@/evaluate/WriteStep';
import { NoDataNotice } from '@/NoDataNotice';
import type { PageProps } from '@/page-contracts';
import { holdsNoData } from '@/review-data';
import { button, callout, card, compact } from '@/ui';

type Dialog =
  | { kind: 'edit'; question?: EvalQuestion; opener: HTMLElement }
  | { kind: 'delete'; question: EvalQuestion; opener: HTMLElement }
  | { kind: 'replace'; opener: HTMLElement }
  | { kind: 'purge'; opener: HTMLElement };

const stepHeading = (key: StepKey) => document.getElementById(stepAnchor(key))?.querySelector<HTMLElement>('h2');

function Loading() {
  return (
    <div role="status" aria-label="Loading the evaluation" className="space-y-5">
      {[0, 1, 2].map((index) => (
        <div key={index} className={`${card} space-y-3 p-6`}>
          <div className="skeleton h-5 w-64 rounded-md" />
          <div className="skeleton h-4 w-full max-w-xl rounded-md" />
          <div className="skeleton h-24 w-full rounded-xl" />
        </div>
      ))}
      <span className="sr-only">Loading the evaluation...</span>
    </div>
  );
}

function Evaluation(props: PageProps) {
  const { signedIn, foundryReady, shellBusy, goTo, run, setBusy } = props;
  const ev = useEvaluation(props);
  // What was typed in step 1 survives leaving the page: the Evaluate tab is unmounted whenever another one is shown.
  const [draftContext, setDraftContext] = useState<string | undefined>(() => keptContext(run.id));
  const [dialog, setDialog] = useState<Dialog>();
  const [settings, setSettings] = useState<EvalSettings>(() => keptSettings(run.id) ?? DEFAULT_SETTINGS);
  const chooseSettings = (next: EvalSettings) => {
    setSettings(next);
    keepSettings(run.id, next);
  };
  const shownFinish = useRef(0);
  const { state } = ev;
  const typeContext = (text: string) => {
    setDraftContext(text);
    keepContext(run.id, text);
  };
  const saveContext = (text: string) => {
    void ev.saveBusinessContext(text).then((result) => {
      if (result.kind === 'done' && forgetSavedContext(run.id, text)) {
        setDraftContext((current) => current === text ? undefined : current);
      }
    });
  };

  // Writing and running are driven from this page one call at a time, so they stop when the page is left: the shell asks before that happens.
  const busyReason = ev.generation ? 'Test questions are being written.' : ev.runView ? 'Test questions are being answered.' : ev.looking ? LOOKING_REASON[ev.looking] : null;
  useEffect(() => { setBusy?.(busyReason); }, [busyReason, setBusy]);

  // A run that finished takes the reader to its results; the first render has nothing to show yet.
  useEffect(() => {
    if (ev.finishedTick === shownFinish.current) return;
    shownFinish.current = ev.finishedTick;
    bringIntoView(stepHeading('results'));
  }, [ev.finishedTick]);

  // The button that stops the waiting is gone once it has been used: the reader's place moves to what the page says about it.
  const stoppedWaiting = useRef(false);
  const caughtUpNote = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (!stoppedWaiting.current || !ev.caughtUp) return;
    stoppedWaiting.current = false;
    caughtUpNote.current?.focus({ preventScroll: true });
  }, [ev.caughtUp]);
  const stopWaiting = () => {
    stoppedWaiting.current = true;
    ev.stopLooking();
  };

  if (!state) {
    return ev.loadError ? (
      <div role="alert" className={callout.error}>
        <CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
        <span className="min-w-0 flex-1">{`Could not load the evaluation: ${ev.loadError}`}</span>
        <button type="button" className={button} onClick={ev.retryLoad}><RotateCw className="size-4" aria-hidden />Try again</button>
      </div>
    ) : <Loading />;
  }

  const working = !!ev.working;
  const busy = working || shellBusy || !!ev.looking;
  const valid = validQuestions(state);
  const invalid = state.questions.length - valid.length;
  const latest = latestRunOf(state);
  const canEdit = signedIn && !busy;
  const canWrite = canEdit && foundryReady;
  const blocked = !signedIn ? 'Sign in with Microsoft on the Review page first.'
    : !foundryReady ? 'The Foundry agents are not ready yet. The Review page shows what is missing.'
      : shellBusy ? 'Wait until the Review page finishes what it is doing.'
        : working ? 'Wait for the current step to finish.'
          : ev.looking ? BLOCKED_WHILE_LOOKING
            : valid.length === 0 ? 'Write or add at least one valid question first.'
              : !valid.some((question) => question.kind === 'answerable') ? 'Every ready question is one that the model cannot answer, so a run would only show that the assistant declines. Write the questions again, or add some of your own that the model can answer.' : '';
  const canRetry = canWrite && !!latest && latest.current && latest.status !== 'running';

  const hasQuestions = state.questions.length > 0;
  const unfinished = !!latest && (latest.status === 'running' || latest.status === 'stopped');
  const current = ev.runView || unfinished || latest?.status === 'error' ? 2 : latest?.status === 'complete' ? 3 : hasQuestions ? 1 : 0;
  const answeredNow = ev.runView ? ev.runView.order.filter((id) => isAnswered(ev.runView?.statuses[id] ?? 'waiting')).length : 0;
  const stateOf = (index: number): FlowStep['state'] => (index < current ? 'done' : index === current ? 'current' : 'todo');
  const steps: FlowStep[] = [
    { key: 'write', title: 'Write questions', caption: hasQuestions ? plural(state.questions.length, 'question') : 'Not started', state: stateOf(0) },
    { key: 'review', title: 'Review', caption: hasQuestions ? `${valid.length} ready${invalid > 0 ? ` · ${invalid} need attention` : ''}` : 'After step 1', state: stateOf(1) },
    {
      key: 'run', title: 'Run', state: stateOf(2),
      caption: ev.runView ? (ev.runView.order.length ? `${answeredNow} of ${ev.runView.order.length} answered` : 'Starting') : latest ? RUN_STATUS_LABEL[latest.status] : 'Not run yet',
    },
    {
      key: 'results', title: 'Results', state: stateOf(3),
      caption: latest?.status === 'complete' && latest.confidence !== undefined ? `${percent(latest.confidence)}${latest.label ? ` · ${latest.label[0].toUpperCase()}${latest.label.slice(1)}` : ''}` : 'After the run',
    },
  ];

  const edit = (question: EvalQuestion | undefined, opener: HTMLElement) => setDialog({ kind: 'edit', question, opener });
  const closeDialog = () => setDialog(undefined);
  const backToReview = () => stepHeading('review') ?? null;

  return (
    <div className="space-y-5">
      <Intro backend={state.backend} />
      {holdsNoData(props.dataState) && props.dataState && <NoDataNotice state={props.dataState} modelName={run.displayName} modelUrl={run.modelUrl} where="evaluate" />}
      <FlowSteps steps={steps} onJump={(key) => bringIntoView(stepHeading(key))} />
      <div role="status" aria-live="polite" className="empty:hidden">
        {working && !ev.generation && !ev.runView && (
          <p className="flex items-center gap-2 text-sm text-slate-600"><LoaderCircle className="size-4 shrink-0 animate-spin text-primary" aria-hidden />{ev.working}</p>
        )}
        {ev.looking && (
          <p className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-sm text-slate-600">
            <span className="inline-flex items-center gap-2"><LoaderCircle className="size-4 shrink-0 animate-spin text-primary" aria-hidden />{LOOKING_TEXT}</span>
            <button type="button" className={`${button} ${compact}`} onClick={stopWaiting}>Stop waiting</button>
          </p>
        )}
      </div>
      {ev.caughtUp && <p ref={caughtUpNote} tabIndex={-1} role="status" className={`${callout.info} focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring`}><Info className="mt-0.5 size-4 shrink-0" aria-hidden />{ev.caughtUp}</p>}
      {!signedIn && (
        <div className={`${callout.warn} flex-wrap items-center`}>
          <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
          <p className="min-w-0 flex-1">Sign in with Microsoft on the Review page to write, change or run questions. You can still read the results here.</p>
          <button type="button" className={button} onClick={() => goTo('review')}>Open the Review page</button>
        </div>
      )}
      {signedIn && !foundryReady && (
        <div className={`${callout.warn} flex-wrap items-center`}>
          <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
          <p className="min-w-0 flex-1">The Foundry agents are not ready, so questions cannot be written or answered yet. The Review page shows what is missing.</p>
          <button type="button" className={button} onClick={() => goTo('review')}>Open the Review page</button>
        </div>
      )}
      {shellBusy && !working && <p role="status" className={callout.info}><Info className="mt-0.5 size-4 shrink-0" aria-hidden />The app is busy with another operation, such as loading the model or running checks. The buttons here work again when it finishes.</p>}
      <WriteStep state={state} context={draftContext ?? state.sharedContext ?? state.set.context} onContext={typeContext} generation={ev.generation} report={ev.writeReport} importReport={ev.importReport}
        suggestion={ev.contextSuggestion} contextNotice={ev.contextNotice} onSuggest={() => void ev.suggestBusinessContext()}
        onSaveContext={() => saveContext(draftContext ?? state.sharedContext ?? state.set.context)}
        problem={ev.problem} canWrite={canWrite} canEdit={canEdit} onStop={ev.stopWriting}
        onGenerate={() => void ev.generate(draftContext ?? state.sharedContext ?? state.set.context, state.set.batchesDone.length >= state.limits.batches, settings)} settings={settings} onSettings={chooseSettings}
        onReplace={(opener) => setDialog({ kind: 'replace', opener })}
        onAdd={(opener) => edit(undefined, opener)} onImport={(file) => void ev.importFile(file)} onReview={() => bringIntoView(stepHeading('review'))} onReconnect={ev.reconnect} />
      <ReviewStep state={state} canEdit={canEdit} busy={busy} notice={ev.reviewNotice} problem={ev.problem} onEdit={edit} onDelete={(question, opener) => setDialog({ kind: 'delete', question, opener })}
        onExport={(format) => void ev.exportFile('review', '', format)} onRecheck={() => void ev.recheck()} onNext={() => bringIntoView(stepHeading('run'))} onReconnect={ev.reconnect} />
      <RunStep state={state} runView={ev.runView} notice={ev.runNotice} problem={ev.problem} blocked={blocked} onRun={() => void ev.drive('new')}
        onContinue={() => void ev.drive('continue')} onStop={ev.stopRunning} onReconnect={ev.reconnect} />
      <ResultsStep state={state} problem={ev.problem} runView={ev.runView} busy={busy} canRetry={canRetry}
        onExport={(format) => latest && void ev.exportFile('results', latest.id, format)} onRetryErrors={() => void ev.drive('retry')}
        onDelete={(opener) => setDialog({ kind: 'purge', opener })} onImprove={() => goTo('improve')} onGoReview={() => goTo('review')}
        onJumpToRun={() => bringIntoView(stepHeading('run'))} onReconnect={ev.reconnect} />
      {dialog?.kind === 'edit' && <QuestionDialog question={dialog.question} onSave={ev.saveQuestion} onClose={closeDialog} returnTo={dialog.opener} fallbackFocus={backToReview} />}
      {dialog?.kind === 'delete' && (
        <ConfirmDialog title={`Delete question ${dialog.question.id}?`} confirmLabel="Delete question" busyLabel="Deleting..." onConfirm={() => ev.deleteQuestion(dialog.question.id)} onClose={closeDialog}
          returnTo={dialog.opener} fallbackFocus={backToReview}>
          <p className="rounded-lg bg-slate-50 px-3 py-2 font-medium text-slate-900">{dialog.question.text}</p>
          <p>This takes the question out of the test set. The results of earlier runs are not changed.</p>
        </ConfirmDialog>
      )}
      {dialog?.kind === 'replace' && (
        <ConfirmDialog title="Replace all the questions?" confirmLabel="Replace and write new questions" busyLabel="Starting..." onClose={closeDialog} returnTo={dialog.opener}
          fallbackFocus={() => stepHeading('write') ?? null}
          onConfirm={async () => {
            void ev.generate(draftContext ?? state.sharedContext ?? state.set.context, true, settings);
            return { kind: 'done', value: undefined } as const;
          }}>
          <p>{`This deletes the ${plural(state.questions.length, 'question')} in the test set, including the ones you added or changed. The assistant then writes a new set from your model, which takes a few minutes.`}</p>
          <p>The results of earlier runs stay in the history, but their answers are no longer listed, because the questions they belong to are gone.</p>
        </ConfirmDialog>
      )}
      {dialog?.kind === 'purge' && (
        <ConfirmDialog title="Delete all your evaluation data?" confirmLabel="Delete my evaluation data" busyLabel="Deleting..." onConfirm={ev.deleteAll} onClose={closeDialog}
          returnTo={dialog.opener} fallbackFocus={() => stepHeading('write') ?? null}>
          <p>{`This deletes the questions, the results of every run and the run history for ${run.displayName}. It cannot be undone.`}</p>
          <p>The Review page and its findings are not affected.</p>
        </ConfirmDialog>
      )}
    </div>
  );
}

/** The Evaluate tab: write questions, review them, run the evaluation, read the results. */
export default function EvaluatePage(props: PageProps) {
  // Another model starts from nothing: the key drops everything the page held for the previous one.
  return <Evaluation key={props.run.id} {...props} />;
}

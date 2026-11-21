import { useEffect, useRef, useState } from 'react';
import { refusalText } from '@/capacity';
import {
  beyondRoutine, contextSuggestionFrom, exportOutputFrom, gateSignature, generateOutputFrom, latestRunOf, MAX_CONCURRENCY, MAX_CSV_CHARS, parseQuestionCsv, runQuestionOutputFrom, saveOutputFrom,
  serializeQuestions, startOutputFrom, stateEnvelopeFrom, toEditable, validQuestions, whyNotContinue,
  type ContextSuggestion, type CsvProblem, type Dropped, type EditableQuestion, type EvalQuestion, type EvalResult, type EvalSettings, type EvalState, type GenerateOutput, type Verdict, DEFAULT_SETTINGS,
} from '@/eval-data';
import { improveEnvelopeFrom } from '@/improve-data';
import { downloadFile } from '@/evaluate/dom';
import { endedCount, flightOf, forgetFlight, kindOf, leaveFlight, lookForResult, STOPPED, stillWaiting, trackStep, type Looked, type StepKind } from '@/evaluate/flights';
import { CONTINUE_LABEL, leftStepNotice, STOPPED_LOOKING } from '@/evaluate/labels';
import { waitForSaved } from '@/evaluate/recovery';
import type { PageProps } from '@/page-contracts';
import { message } from '@/review-data';
import { readWithRetry } from '@/save-handed-back';
import {
  isSessionLost, isStepLost, LostStepError, READ_TIMEOUT_MS, recoveryTiming, reloadApp, rememberInterruptedReview, renewSessionBeforeLongCall, SESSION_ENDED,
} from '@/session-recovery';
import { didNotAnswer, SLOW_DATABASE } from '@/slow-database';

/** A step that writes questions or answers one must finish inside the 250 s the platform allows a call. */
const STEP_TIMEOUT_MS = 245_000;
const QUICK_TIMEOUT_MS = 60_000;
const LONG_TIMEOUT_MS = 120_000;

export type StepKey = 'write' | 'review' | 'run' | 'results';
export type RunMode = 'new' | 'continue' | 'retry';
/** A failure the person has to read, and where on the page it is shown. */
export interface Problem { step: StepKey; text: string; sessionEnded: boolean }
export interface GenerationView { batch: number; position: number; total: number; added: number; stopping: boolean; waiting: string }
export interface WriteReport { added: number; planned: number; completed: number; notices: string[]; dropped: Dropped[] }
export interface ImportReport { fileName: string; added: number; problems: CsvProblem[]; notice: string; notes?: CsvProblem[] }
export type QuestionState = 'waiting' | 'running' | 'unanswered' | { verdict: Verdict };
export interface RunView { evalRunId: string; mode: RunMode; order: string[]; statuses: Record<string, QuestionState>; stopping: boolean; waiting: string }
/** What became of an action that a dialog started: the dialog shows a failure itself, so it stays where the person is looking. */
export type Outcome<T = void> = { kind: 'done'; value: T } | { kind: 'failed'; error: string } | { kind: 'ended' } | { kind: 'busy' };
/** The question as the server holds it after a save, when the server could not use it. */
export interface SavedQuestion { invalid?: EvalQuestion }

export const isAnswered = (state: QuestionState): state is { verdict: Verdict } => typeof state === 'object';

/** Where the failure of a step that was left running is shown: the step that asked for it. */
const STEP_OF: Record<StepKind, StepKey> = { write: 'write', run: 'run', save: 'review' };
const sessionEndedProblem = (step: StepKey): Problem => ({ step, sessionEnded: true, text: `${SESSION_ENDED} Everything saved so far is kept. Choose Reconnect, then open the Evaluate tab to carry on.` });
const loadState = async (client: PageProps['client'], runId: string, timeoutMs = READ_TIMEOUT_MS) => stateEnvelopeFrom(await client.functions.evalState.invoke({ runId }, { timeoutMs }));
/** The first read of the page: asked for again, with waits, when the server did not answer. It only reads, and the database is usually just busy. */
const firstState = (client: PageProps['client'], runId: string) => readWithRetry((timeoutMs) => loadState(client, runId, timeoutMs), undefined, { shouldRetry: didNotAnswer });
/** A load that failed because the server did not answer says why, and that nothing was lost. */
const loadProblem = (failure: unknown) => (didNotAnswer(failure) ? `${message(failure)} ${SLOW_DATABASE}` : message(failure));

/**
 * The shell shows the evaluation gate (the Evaluate tab, the Final approval) and reads it again only when asked. When the state the page shows has a
 * different gate than the one before it (a run finished, the data was deleted, the model changed since the latest evaluation), or the first state
 * already says that the model changed since, the shell is asked to read it.
 */
function announceGate(refresh: (() => void) | undefined, previous: EvalState | undefined, next: EvalState) {
  if (refresh && (previous ? gateSignature(previous) !== gateSignature(next) : next.gate.state === 'stale')) refresh();
}

/**
 * Everything the Evaluate page does with the server: it loads the state, writes questions batch by batch, saves edits, and runs the evaluation
 * one question per call with a few at a time. The page drives all of it, one unit per call, and recovers like the Review page does: a step
 * that never answered is looked for on the server before it is repeated, and a session that ended is reported with a way back.
 *
 * A step that is still running when the page is left carries on on the server. The page that comes back waits for it (the status line says so,
 * and nothing else is started meanwhile) and then shows what it did.
 */
export function useEvaluation({ client, run, withToken, refreshGate }: Pick<PageProps, 'client' | 'run' | 'withToken' | 'refreshGate'>) {
  const runId = run.id;
  const [state, setState] = useState<EvalState>();
  const [loadError, setLoadError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [working, setWorking] = useState('');
  const [problem, setProblem] = useState<Problem>();
  const [generation, setGeneration] = useState<GenerationView>();
  const [writeReport, setWriteReport] = useState<WriteReport>();
  const [importReport, setImportReport] = useState<ImportReport>();
  const [contextSuggestion, setContextSuggestion] = useState<ContextSuggestion>();
  const [contextNotice, setContextNotice] = useState('');
  const [reviewNotice, setReviewNotice] = useState('');
  const [runView, setRunView] = useState<RunView>();
  const [runNotice, setRunNotice] = useState('');
  const [finishedTick, setFinishedTick] = useState(0);
  /** What the page waits for, while it waits for a step that was left running when the page was left. */
  const [looking, setLooking] = useState<StepKind>();
  /** What that step did, once the page knows. */
  const [caughtUp, setCaughtUp] = useState('');
  const alive = useRef(true);
  const lock = useRef(false);
  const wantStopWriting = useRef(false);
  const wantStopRunning = useRef(false);
  /** What the page showed last, for the page that comes back to compare with. */
  const shown = useRef<EvalState>(undefined);
  const waiting = useRef<AbortController>(undefined);
  /** The shell's way to read the gate again: the latest one, so that a shell that hands over another function does not restart the load. */
  const refresh = useRef(refreshGate);
  useEffect(() => { refresh.current = refreshGate; });

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      // A step that is still running carries on on the server: the page that comes back waits for it.
      leaveFlight(runId, alive, shown.current);
    };
  }, [runId]);

  useEffect(() => {
    const stop = new AbortController();
    waiting.current = stop;
    let held = false;
    void (async () => {
      const left = flightOf(runId);
      const ended = left ? endedCount(left) : 0;
      let first: EvalState;
      try {
        first = await firstState(client, runId);
      } catch (failure) {
        if (!stop.signal.aborted) setLoadError(loadProblem(failure));
        return;
      }
      if (stop.signal.aborted) return;
      announceGate(refresh.current, left?.before, first);
      shown.current = first;
      // The page is shown waiting from the first moment it shows anything, with nothing else able to start.
      const kind = left && stillWaiting(left, first, ended) ? kindOf(left) : undefined;
      if (kind) {
        held = true;
        lock.current = true;
      }
      setLooking(kind);
      setState(first);
      if (!left) return;
      let latest = first;
      let looked: Looked = 'finished';
      const release = () => {
        if (held) {
          held = false;
          lock.current = false;
        }
        setLooking(undefined);
      };
      if (kind) {
        try {
          looked = await lookForResult({
            flight: left, first: { state: first, ended }, signal: stop.signal, load: () => loadState(client, runId),
            onState: (next) => {
              announceGate(refresh.current, shown.current, next);
              latest = next;
              shown.current = next;
              setState(next);
            },
          });
        } catch {
          // A session that ended while the page waited: the wait is over, and the person is told how to come back.
          if (stop.signal.aborted) return;
          rememberInterruptedReview(runId);
          setProblem(sessionEndedProblem(STEP_OF[kind]));
          release();
          return;
        }
      }
      if (looked === 'gone') return;
      release();
      if (looked === 'stopped') {
        setCaughtUp(STOPPED_LOOKING);
        return;
      }
      forgetFlight(left);
      setCaughtUp(leftStepNotice(kindOf(left), left.before, latest, looked));
    })();
    return () => {
      stop.abort();
      if (held) lock.current = false;
    };
  }, [client, runId, attempt]);

  const stopLooking = () => waiting.current?.abort(STOPPED);

  const read = () => loadState(client, runId);
  const apply = (next: EvalState) => {
    if (!alive.current) return;
    announceGate(refresh.current, shown.current, next);
    shown.current = next;
    setState(next);
  };
  /** After a failure the server may have saved part of what was asked, so the page shows what it really holds. */
  async function resync() {
    try {
      apply(await read());
    } catch {
      // The page keeps what it has; the failure itself is already being reported.
    }
  }
  const endSession = (step: StepKey) => {
    rememberInterruptedReview(runId);
    if (alive.current) setProblem(sessionEndedProblem(step));
  };

  /** One action at a time. A failure is returned for the caller to show where it belongs; a lost session is reported on the page. */
  async function outcome<T>(step: StepKey, label: string, work: () => Promise<T>): Promise<Outcome<T>> {
    if (lock.current || !alive.current) return { kind: 'busy' };
    lock.current = true;
    setProblem(undefined);
    setCaughtUp('');
    setWorking(label);
    try {
      return { kind: 'done', value: await work() };
    } catch (failure) {
      await resync();
      if (isSessionLost(failure)) {
        endSession(step);
        return { kind: 'ended' };
      }
      return { kind: 'failed', error: message(failure) };
    } finally {
      lock.current = false;
      if (alive.current) setWorking('');
    }
  }
  async function exclusive(step: StepKey, label: string, work: () => Promise<void>) {
    const result = await outcome(step, label, work);
    if (result.kind === 'failed' && alive.current) setProblem({ step, text: result.error, sessionEnded: false });
    return result;
  }
  /** A step that the page that comes back can wait for, should this page be left while it runs. */
  const track = <T>(kind: StepKind, work: () => Promise<T>) => trackStep(runId, alive, kind, work);

  // ---- Step 1: write the questions -----------------------------------------------------------------------------------------------------

  async function suggestBusinessContext() {
    await exclusive('write', 'Reading the model to suggest business context...', async () => {
      const response = await withToken({}, (userToken) => client.functions.evalSuggestContext.invoke({ runId, userToken }, { timeoutMs: STEP_TIMEOUT_MS }));
      if (alive.current) {
        setContextSuggestion(contextSuggestionFrom(response));
        setContextNotice('');
      }
    });
  }

  async function saveBusinessContext(context: string) {
    return await exclusive('write', 'Saving business context...', async () => {
      const current = improveEnvelopeFrom(await client.functions.improveState.invoke({ runId }, { timeoutMs: QUICK_TIMEOUT_MS })).state.context;
      await client.functions.improveSaveContext.invoke({ runId, contextJson: JSON.stringify({ ...current, business: context }) }, { timeoutMs: QUICK_TIMEOUT_MS });
      apply(await read());
      if (alive.current) setContextNotice('Business context saved for both Evaluate and Improve.');
    });
  }

  async function generateBatch(batch: number, context: string, before: EvalState, announce: (text: string) => void, settings: EvalSettings): Promise<GenerateOutput> {
    for (let tries = 1; ; tries++) {
      // The step is sent with the session as it is now, and the server cannot renew it.
      await renewSessionBeforeLongCall(client.auth);
      const startedAt = recoveryTiming.now();
      try {
        return generateOutputFrom(await withToken({}, (userToken) => client.functions.evalGenerate.invoke({ runId, batch, businessContext: context, userToken, settings: JSON.stringify(settings) }, { timeoutMs: STEP_TIMEOUT_MS })));
      } catch (failure) {
        if (!isStepLost(failure)) throw failure;
        const wasDone = before.set.batchesDone.includes(batch);
        const saved = await waitForSaved({
          startedAt, announce, label: `batch ${batch + 1}`, active: () => alive.current,
          look: async () => {
            const now = await read();
            return now.set.batchesDone.includes(batch) && (!wasDone || now.set.updatedAt !== before.set.updatedAt) ? now : undefined;
          },
        });
        if (saved) {
          return { state: saved, added: Math.max(0, saved.questions.length - before.questions.length), dropped: [], notice: `Batch ${batch + 1} finished on the server although its answer did not arrive.` };
        }
        if (tries >= 2 || !alive.current) {
          throw new LostStepError(`The server did not answer for batch ${batch + 1}, even when it was asked again. Everything saved so far is kept. Choose the Generate button again to carry on.`);
        }
        announce(`Asking for batch ${batch + 1} again...`);
      }
    }
  }

  /**
   * Writes the batches that are not written yet, one call each, until done or stopped. The server writes each batch only once, so a whole new set
   * (`fresh`) starts by emptying the set, which is what lets every batch be written again.
   */
  const generate = (context: string, fresh = false, settings: EvalSettings = DEFAULT_SETTINGS) => exclusive('write', 'Writing the questions...', async () => {
    if (!state) return;
    wantStopWriting.current = false;
    setWriteReport(undefined);
    setImportReport(undefined);
    setReviewNotice('');
    let latest = state;
    if (fresh) {
      latest = (await saveList([])).state;
      setReviewNotice('');
    }
    const plan = Array.from({ length: latest.limits.batches }, (_, batch) => batch).filter((batch) => !latest.set.batchesDone.includes(batch));
    if (!plan.length) return;
    let added = 0;
    let completed = 0;
    const notices: string[] = [];
    const dropped: Dropped[] = [];
    let failure: unknown;
    const announce = (waiting: string) => { if (alive.current) setGeneration((view) => view && { ...view, waiting }); };
    try {
      for (const [position, batch] of plan.entries()) {
        if (wantStopWriting.current || !alive.current) break;
        setGeneration({ batch, position, total: plan.length, added, stopping: false, waiting: '' });
        const output = await track('write', () => generateBatch(batch, context, latest, announce, settings));
        latest = output.state;
        apply(latest);
        added += output.added;
        dropped.push(...output.dropped);
        if (beyondRoutine(output.notice)) notices.push(beyondRoutine(output.notice));
        completed++;
      }
    } catch (error) {
      failure = error;
    } finally {
      if (alive.current) setGeneration(undefined);
    }
    if (alive.current) setWriteReport({ added, planned: plan.length, completed, notices, dropped });
    if (failure !== undefined) throw failure;
  });

  const requestStopWriting = () => {
    wantStopWriting.current = true;
    setGeneration((view) => view && { ...view, stopping: true });
  };

  // ---- Step 2: review and change the questions -----------------------------------------------------------------------------------------

  const saveList = (list: EditableQuestion[]) => track('save', async () => {
    await renewSessionBeforeLongCall(client.auth);
    const output = saveOutputFrom(await withToken({}, (userToken) => client.functions.evalSaveQuestions.invoke({ runId, questions: serializeQuestions(list), userToken }, { timeoutMs: STEP_TIMEOUT_MS })));
    apply(output.state);
    setReviewNotice(output.notice);
    return output;
  });

  /** Adds a question, or replaces the one with the same id. The server runs its reference query and says whether it could use it. */
  const saveQuestion = (edited: EditableQuestion): Promise<Outcome<SavedQuestion>> => outcome('review', 'Saving the question...', async () => {
    if (!state) throw new Error('The evaluation is not loaded yet.');
    const known = new Set(state.questions.map((question) => question.id));
    const list = edited.id ? state.questions.map((question) => (question.id === edited.id ? edited : toEditable(question))) : [...state.questions.map(toEditable), edited];
    const { state: next } = await saveList(list);
    const saved = edited.id ? next.questions.find((question) => question.id === edited.id) : next.questions.find((question) => !known.has(question.id) && question.text === edited.text);
    return saved?.status === 'invalid' ? { invalid: saved } : {};
  });

  const deleteQuestion = (id: string): Promise<Outcome> => outcome('review', 'Deleting the question...', async () => {
    if (!state) throw new Error('The evaluation is not loaded yet.');
    await saveList(state.questions.filter((question) => question.id !== id).map(toEditable));
  });

  /** Saves the list as it is, which makes the server run again the reference query of every question it could not use: the model may have changed since. */
  const recheck = () => exclusive('review', 'Checking the questions...', async () => {
    if (!state) return;
    await saveList(state.questions.map(toEditable));
  });

  /** Reads a golden set from a file in the page and sends the whole list through the same save, so the server checks every query. */
  const importFile = (file: File) => exclusive('write', 'Importing the questions...', async () => {
    if (!state) return;
    setWriteReport(undefined);
    setImportReport(undefined);
    setReviewNotice('');
    const refuse = (text: string) => setImportReport({ fileName: file.name, added: 0, problems: [{ row: 0, message: text }], notice: '' });
    if (file.size > 4 * MAX_CSV_CHARS) return refuse('The file is too large. Use a file under 1 MB.');
    let text: string;
    try {
      text = await file.text();
    } catch {
      return refuse('The file could not be read.');
    }
    const parsed = parseQuestionCsv(text, { room: Math.max(0, state.limits.maxQuestions - state.questions.length) });
    if (!parsed.questions.length) {
      setImportReport({ fileName: file.name, added: 0, problems: parsed.problems, notice: '' });
      return;
    }
    const output = await saveList([...state.questions.map(toEditable), ...parsed.questions]);
    setImportReport({ fileName: file.name, added: Math.max(0, output.state.questions.length - state.questions.length), problems: parsed.problems, notice: output.notice, notes: parsed.notes });
  });

  // ---- Step 3: run the evaluation ------------------------------------------------------------------------------------------------------

  /**
   * Asks for the answer to one question. A call that never answers may still have been saved: the server is asked what it holds before the
   * question is asked again, and once. Undefined means the server did not answer for it even then.
   */
  async function answerQuestion(evalRunId: string, id: string, previous: EvalResult | undefined, announce: (text: string) => void): Promise<EvalResult | undefined> {
    for (let tries = 1; tries <= 2; tries++) {
      await renewSessionBeforeLongCall(client.auth);
      const startedAt = recoveryTiming.now();
      try {
        return runQuestionOutputFrom(await withToken({}, (userToken) => client.functions.evalRunQuestion.invoke({ runId, evalRunId, questionId: id, userToken }, { timeoutMs: STEP_TIMEOUT_MS }))).result;
      } catch (failure) {
        if (!isStepLost(failure)) throw failure;
        const saved = await waitForSaved({
          startedAt, announce, label: id, active: () => alive.current,
          look: async () => (await read()).results.find((entry) => entry.evalRunId === evalRunId && entry.questionId === id && entry.at !== previous?.at),
        });
        if (saved) return saved;
        if (!alive.current) return undefined;
      }
    }
    return undefined;
  }

  const finishRun = (evalRunId: string) => track('run', async () => stateEnvelopeFrom(await client.functions.evalFinishRun.invoke({ runId, evalRunId }, { timeoutMs: LONG_TIMEOUT_MS })));

  /** Starts a run (`new`), carries on with the questions that have no answer yet (`continue`), or asks the ones that ended in an error again (`retry`). */
  const drive = (mode: RunMode) => exclusive('run', 'Running the evaluation...', async () => {
    if (!state) return;
    wantStopRunning.current = false;
    setRunNotice('');
    setReviewNotice('');
    setRunView({ evalRunId: '', mode, order: [], statuses: {}, stopping: false, waiting: mode === 'new' ? 'Reading the model as it is now...' : 'Getting ready...' });
    const mark = (id: string, value: QuestionState) => { if (alive.current) setRunView((view) => view && { ...view, statuses: { ...view.statuses, [id]: value } }); };
    const announce = (waiting: string) => { if (alive.current) setRunView((view) => view && { ...view, waiting }); };
    try {
      let current = state;
      let evalRunId: string;
      let order: string[];
      let todo: string[];
      let known: EvalResult[] = [];
      const statuses: Record<string, QuestionState> = {};
      if (mode === 'new') {
        const started = await track('run', async () => {
          await renewSessionBeforeLongCall(client.auth);
          return startOutputFrom(await withToken({}, (userToken) => client.functions.evalStartRun.invoke({ runId, userToken }, { timeoutMs: STEP_TIMEOUT_MS })));
        });
        current = started.state;
        apply(current);
        evalRunId = started.evalRunId;
        order = validQuestions(current).map((question) => question.id);
        todo = order;
      } else {
        const latest = latestRunOf(state);
        if (!latest) return;
        evalRunId = latest.id;
        known = state.results.filter((entry) => entry.evalRunId === evalRunId);
        const valid = validQuestions(state).map((question) => question.id);
        if (mode === 'continue') {
          order = valid;
          todo = valid.filter((id) => !known.some((entry) => entry.questionId === id));
          for (const entry of known) statuses[entry.questionId] = { verdict: entry.verdict };
        } else {
          order = known.filter((entry) => entry.verdict === 'error' && valid.includes(entry.questionId)).map((entry) => entry.questionId);
          todo = order;
        }
      }
      for (const id of todo) statuses[id] = 'waiting';
      if (alive.current) setRunView({ evalRunId, mode, order, statuses, stopping: wantStopRunning.current, waiting: '' });

      const concurrency = Math.min(MAX_CONCURRENCY, Math.max(1, current.limits.concurrency));
      const unanswered: string[] = [];
      /** Set when Fabric refused the queries of a question, because its capacity is over its limits or because Power BI blocks the account: the rest of the run would be refused too. */
      let refusedWith = '';
      let next = 0;
      let fatal: unknown;
      const worker = async () => {
        while (alive.current && !wantStopRunning.current && fatal === undefined && next < todo.length) {
          const id = todo[next++];
          mark(id, 'running');
          try {
            const answer = await track('run', () => answerQuestion(evalRunId, id, known.find((entry) => entry.questionId === id), announce));
            const refusal = answer ? refusalText(answer.tags) : undefined;
            if (refusal) {
              // The question was not asked, and the server did not save it as a result: it is still to answer when the refusal has lifted.
              refusedWith ||= refusal;
              mark(id, 'unanswered');
              wantStopRunning.current = true;
            } else if (answer) {
              mark(id, { verdict: answer.verdict });
            } else {
              unanswered.push(id);
              mark(id, 'unanswered');
              // A server that does not answer twice in a row is not answering at all: the rest waits for a Continue.
              if (unanswered.length >= 2) wantStopRunning.current = true;
            }
          } catch (failure) {
            fatal ??= failure;
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(concurrency, todo.length) }, worker));
      if (!alive.current) return;
      if (fatal !== undefined) {
        // Anything but a lost session is worth closing the run for: what was answered is kept, and the run can be continued.
        if (!isSessionLost(fatal)) {
          try {
            apply(await finishRun(evalRunId));
          } catch {
            // The failure that stopped the run is the one to report.
          }
        }
        throw fatal;
      }
      announce('Scoring the answers...');
      let finished: Awaited<ReturnType<typeof finishRun>> | undefined;
      try {
        finished = await finishRun(evalRunId);
      } catch (failure) {
        // A capacity that refuses requests may refuse the closing of the run too: what was answered is saved, and Continue closes the run.
        if (!refusedWith) throw failure;
      }
      if (finished) apply(finished);
      // A run that cannot be continued (the model or the questions changed since it started) is started again, not continued: the notice must not point to a button that is not there.
      const finishedRun = finished?.runs.find((entry) => entry.id === evalRunId);
      const canContinue = !finished || !finishedRun || !whyNotContinue(finished, finishedRun);
      // A retry has nothing to carry on (every question has an answer already): what is left is to ask the questions that ended in an error again, from the results.
      if (refusedWith) {
        setRunNotice(mode === 'retry'
          ? `${refusedWith} The run stopped here and what was answered is kept. When it has recovered, ask the questions that ended in an error again from the results (step 4).`
          : canContinue
            ? `${refusedWith} The run stopped here and what was answered is kept. Choose “${CONTINUE_LABEL}” when it has recovered.`
            : `${refusedWith} The run stopped here and what was answered is kept. Start a new run when it has recovered.`);
      } else if (unanswered.length) {
        setRunNotice(`The server did not answer for ${unanswered.join(', ')}, even when it was asked twice. ${mode === 'retry' ? 'Ask them again from the results (step 4) to try again.' : canContinue ? 'Choose Continue to try again.' : 'Start a new run to try again.'}`);
      }
      if (finishedRun?.status === 'complete') setFinishedTick((tick) => tick + 1);
    } finally {
      if (alive.current) setRunView(undefined);
    }
  });

  const requestStopRunning = () => {
    wantStopRunning.current = true;
    setRunView((view) => view && { ...view, stopping: true });
  };

  // ---- Step 4: results, files and data -------------------------------------------------------------------------------------------------

  const exportFile = (step: StepKey, evalRunId: string, format: string) => exclusive(step, 'Preparing the file...', async () => {
    const file = exportOutputFrom(await client.functions.evalExport.invoke({ runId, evalRunId, format }, { timeoutMs: LONG_TIMEOUT_MS }));
    downloadFile(file.content, file.mime, file.filename);
  });

  const deleteAll = (): Promise<Outcome> => outcome('results', 'Deleting your evaluation data...', async () => {
    const next = stateEnvelopeFrom(await client.functions.evalDelete.invoke({ runId }, { timeoutMs: QUICK_TIMEOUT_MS }));
    apply(next);
    setWriteReport(undefined);
    setImportReport(undefined);
    setReviewNotice('');
    setRunNotice('');
  });

  /** A reload establishes the session again; the review is restored where it was. */
  const reconnect = () => {
    rememberInterruptedReview(runId);
    reloadApp();
  };
  const retryLoad = () => {
    setLoadError('');
    setAttempt((value) => value + 1);
  };

  return {
    state, loadError, retryLoad, working, problem, generation, writeReport, importReport, contextSuggestion, contextNotice, reviewNotice, runView, runNotice, finishedTick, looking, caughtUp,
    suggestBusinessContext, saveBusinessContext,
    generate, stopWriting: requestStopWriting, saveQuestion, deleteQuestion, recheck, importFile, drive, stopRunning: requestStopRunning, stopLooking,
    exportFile, deleteAll, reconnect,
  };
}

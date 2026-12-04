import { useCallback, useEffect, useRef, useState } from 'react';
import { contextSuggestionFrom, type ContextSuggestion } from '@/eval-data';
import {
  advanceFrom, backupMadeFrom, backupZipFrom, chosenEntry, exportFrom, improveEnvelopeFrom, isMadeAgainError, plural, proposedFrom, readyProposals, reloadFrom,
  type ChangeLogEntry, type ExportBundle, type ImproveContext, type ImproveOperation, type ImproveState, type Matched, type OperationKind, type Proposal, type Verification,
} from '@/improve-data';
import { downloadBase64 } from '@/improve/download';
import {
  arrivedText, forgetProposal, hasArrived, leftProposal, lookForProposal, missedText, settledProposal, startedProposal, type InFlight,
} from '@/improve/in-flight';
import { improveTiming } from '@/improve/timing';
import { useShellReports } from '@/improve/use-shell-reports';
import type { PageProps } from '@/page-contracts';
import { message } from '@/review-data';
import { storedParallel } from '@/review-schedule';
import { readWithRetry, seconds } from '@/save-handed-back';
import { isSessionLost, isStepLost, READ_TIMEOUT_MS, rememberInterruptedReview, renewSessionBeforeLongCall, SAVE_TIMEOUT_MS } from '@/session-recovery';
import { didNotAnswer, SLOW_DATABASE } from '@/slow-database';

/** Where a failure or a confirmation is shown: next to the part of the page it belongs to. */
export type Area = 'load' | 'context' | 'suggest' | 'plan' | 'proposals' | 'apply' | 'backups' | 'reload' | 'reports';
export type Finished = {
  kind: OperationKind; ok: boolean; message: string; itemIds: string[]; verification?: Verification; backupId?: string; rolledBack: boolean;
  /** The model could not be checked or put back by itself, so a person has to look at it. */
  needsAttention: boolean;
};
export type Exported = Omit<ExportBundle, 'zip'>;
export type Reloaded = { matched: Matched; message: string; items: string[] };
/**
 * Where "Propose all quick wins" is: the proposal that was started last is the `index`th of `total`, `done` are ready, and `alongside` others are being prepared
 * at the same time (several are when the person asked for more than one step at a time on the Review page).
 */
export type Progress = { index: number; total: number; title: string; done: number; alongside: number };
type ByArea = Partial<Record<Area, string>>;

/** The most proposals that "Propose all quick wins" prepares at the same time, whatever number of steps the Review page was asked to run at once. */
export const MAX_PROPOSAL_LANES = 3;
const NO_ITEMS: readonly string[] = [];

/** What stops when the page is left, in the words the shell shows when the person tries to leave. */
const BUSY_REASON = {
  proposing: 'A proposal is being prepared.',
  applying: 'A change is being applied to the model.',
  restoring: 'A backup is being restored.',
} as const;
type Activity = keyof typeof BUSY_REASON;
const operating = (kind: OperationKind): Activity => (kind === 'apply' ? 'applying' : 'restoring');

const LOST_PROPOSAL = 'The server did not answer in time. The agent may still have finished: the list below was refreshed, so look there before you ask again.';
const LOST_OPERATION = 'The server stopped answering. The operation may still be running there: choose Continue to check on it. If it already finished, the result is in the change log.';
const NOT_REPORTED = 'The server did not report how the operation is going. Look at the change log before you try again.';
const LOST_START = 'The server did not answer in time, so it is not clear whether this started. Close this window and look at the Apply bar: if an operation is waiting there, choose Continue. Otherwise try again.';
const STILL_RUNNING = 'Something else is still running. Try again when it finishes.';
/**
 * What the server says when the model deployment turned a proposal away for lack of tokens (functions/src/foundry.ts; a test keeps the two in step). A proposal that was
 * turned away has no result to repeat and nothing was saved for it: it is asked for again, with one proposal fewer at the same time.
 */
const MODEL_RATE_LIMIT = /out of capacity for the moment \(rate limit exceeded\)/i;
/** Said after proposals that were prepared at the same time stopped at a failure: each one asks the model deployment for tokens, so fewer at the same time is the first thing to try. */
const FEWER_AT_ONCE = ' If the model deployment is the limit, choose fewer steps at the same time under Checks to run on the Review page: the proposals are prepared that many at a time.';
/** Said when the quick wins went on with fewer proposals at the same time than they started with. */
const slowedText = (from: number, to: number) => ` The model deployment ran out of capacity for a moment, so the proposals were prepared ${to === 1 ? 'one' : to} at a time instead of ${from}. To prepare more at the same time, raise the capacity of the model deployment (see Model quota in the README).`;
const REVIEW_NOT_READ = 'The model changed, but this page could not read the refreshed review. Reload the app to see it.';
/** What the page says while the agent reads the model to suggest business context; it also tells the page that this is the action that is running. */
const SUGGESTING = 'Reading the model to suggest business context...';
const SUGGESTED = 'A suggestion for the business context is ready below. Review it before you use it.';
/** What the page says while the reports are read; it also tells the page that this is the action that is running. */
const CHECKING_REPORTS = 'Reading the reports of this workspace...';
/** Like the other steps of the agent, it must finish inside the 250 s the platform allows a call. */
const SUGGEST_TIMEOUT_MS = 245_000;

const describe = (failure: unknown) => {
  const text = message(failure);
  return text.length > 800 ? `${text.slice(0, 799)}…` : text;
};

/** What the page says while the plan is slow to load: a page that only shows a spinner looks frozen. */
const SLOW_LOADING = 'This is taking longer than usual. The database behind the app is slow to answer, usually because the Fabric capacity is busy. The page keeps waiting.';
/** A plan that could not be loaded because the server did not answer says why, and that nothing was lost; a lost session and a refused request keep their own words. */
const loadFailure = (failure: unknown): unknown => (didNotAnswer(failure) ? new Error(`${describe(failure)} ${SLOW_DATABASE}`) : failure);
function without(record: ByArea, area: Area): ByArea {
  const copy = { ...record };
  delete copy[area];
  return copy;
}

/**
 * Everything the Improve page does with the server: it loads the state, runs the agent steps, and drives an apply or a restore one call at a time.
 * Every call that needs the user's identity goes through `withToken`, one action runs at a time, and nothing is set after the page is gone.
 */
export function useImprove(props: PageProps) {
  const { client } = props;
  const runId = props.run.id;
  const latest = useRef(props);
  useEffect(() => { latest.current = props; });
  const alive = useRef(true);
  const idle = useRef(true);
  const stopRequested = useRef(false);
  const operationItems = useRef<string[]>([]);

  const [state, setState] = useState<ImproveState>();
  /** The latest state the page was given, kept the moment it arrives: code that runs between renders (a click that comes right after one) needs it before the next render. */
  const known = useRef<ImproveState>(undefined);
  const show = useCallback((next: ImproveState) => {
    known.current = next;
    setState(next);
  }, []);
  const [loading, setLoading] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState('');
  const [activity, setActivity] = useState<Activity>();
  /** The proposal that was being prepared when the page was left, while the page looks for its result. */
  const [recovering, setRecovering] = useState<InFlight>();
  const [driving, setDriving] = useState(false);
  const [working, setWorking] = useState<readonly string[]>(NO_ITEMS);
  const [progress, setProgress] = useState<Progress>();
  const [stopping, setStopping] = useState(false);
  const [errors, setErrors] = useState<ByArea>({});
  const [notes, setNotes] = useState<ByArea>({});
  const [exported, setExported] = useState<Exported>();
  const [finished, setFinished] = useState<Finished>();
  const [reloaded, setReloaded] = useState<Reloaded>();
  const [contextSuggestion, setContextSuggestion] = useState<ContextSuggestion>();

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  const report = useCallback((area: Area, failure: unknown) => { if (alive.current) setErrors((previous) => ({ ...previous, [area]: describe(failure) })); }, []);
  /** A session that ended is remembered the way the Review page does it, so that once the session is back the review is restored where it was. */
  const rememberIfLost = useCallback((failure: unknown) => { if (isSessionLost(failure)) rememberInterruptedReview(runId); }, [runId]);
  const say = useCallback((area: Area, text: string) => { if (alive.current) setNotes((previous) => ({ ...previous, [area]: text })); }, []);
  const clear = useCallback((area: Area) => {
    setErrors((previous) => without(previous, area));
    setNotes((previous) => without(previous, area));
  }, []);
  const adopt = useCallback((next: ImproveState) => { if (alive.current) show(next); }, [show]);

  useEffect(() => {
    let active = true;
    let locked = false;
    const hold = () => { idle.current = false; locked = true; };
    const release = () => {
      if (!locked) return;
      locked = false;
      idle.current = true;
    };
    void (async () => {
      let first: ImproveState | undefined;
      // A page that only shows a spinner looks frozen: after a while it says that the server is slow (an answer of the retries below replaces this).
      const slow = setTimeout(() => { if (active) say('load', SLOW_LOADING); }, improveTiming.slowLoadMs);
      try {
        // The plan is read again, with waits, when the server does not answer: it only reads, and the database is usually just busy.
        const reply = await readWithRetry((timeoutMs) => client.functions.improveState.invoke({ runId }, { timeoutMs }), undefined, {
          shouldRetry: didNotAnswer,
          onWait: ({ attempt, tries, pauseMs }) => { if (active) say('load', `The server is slow to answer. Trying again in ${seconds(pauseMs)} (try ${attempt + 1} of ${tries})...`); },
        });
        first = improveEnvelopeFrom(reply).state;
        if (active) {
          setNotes((previous) => without(previous, 'load'));
          show(first);
        }
      } catch (failure) {
        if (active) {
          rememberIfLost(failure);
          setNotes((previous) => without(previous, 'load'));
          report('load', loadFailure(failure));
        }
      } finally {
        clearTimeout(slow);
        if (active) setLoading(false);
      }
      // A proposal that was being prepared when this review's page was left carried on, on the server, without anyone to ask for its result.
      const entry = first && active ? leftProposal(runId) : undefined;
      if (!first || !entry) return;
      if (hasArrived(entry, first.proposals)) {
        forgetProposal(runId);
        say('plan', arrivedText(entry));
        return;
      }
      hold();
      setRecovering(entry);
      setWorking([entry.itemId]);
      try {
        const outcome = await lookForProposal({
          entry, active: () => active,
          load: async () => improveEnvelopeFrom(await client.functions.improveState.invoke({ runId }, { timeoutMs: READ_TIMEOUT_MS })).state,
          onState: (next) => { if (active) show(next); },
        });
        if (outcome === 'gone') return;
        forgetProposal(runId);
        if (outcome === 'arrived') say('plan', arrivedText(entry));
        else report('plan', new Error(missedText(entry)));
      } catch (failure) {
        if (active) {
          rememberIfLost(failure);
          report('plan', failure);
        }
      } finally {
        release();
        if (active) {
          setRecovering(undefined);
          setWorking(NO_ITEMS);
        }
      }
    })();
    return () => {
      active = false;
      release();
    };
  }, [client, runId, attempt, report, rememberIfLost, say, show]);

  function retryLoad() {
    setErrors((previous) => without(previous, 'load'));
    setLoading(true);
    setAttempt((count) => count + 1);
  }

  /** Runs one action: only one at a time, with its own area for the failure and the confirmation. Resolves to whether it worked. */
  async function act(area: Area, label: string, work: () => Promise<void>, kind?: Activity): Promise<boolean> {
    if (!idle.current) return false;
    idle.current = false;
    setBusy(label);
    setActivity(kind);
    clear(area);
    try {
      await work();
      return true;
    } catch (failure) {
      rememberIfLost(failure);
      report(area, failure);
      return false;
    } finally {
      idle.current = true;
      if (alive.current) {
        setBusy('');
        setActivity(undefined);
        setWorking(NO_ITEMS);
      }
    }
  }

  /** After a step that never answered the server may still have saved its result: the list is read again before anything is repeated. */
  async function syncState() {
    try {
      adopt(improveEnvelopeFrom(await client.functions.improveState.invoke({ runId }, { timeoutMs: READ_TIMEOUT_MS })).state);
    } catch {
      // The list stays as it was; the message already tells the user to look again.
    }
  }

  /**
   * Asks the agent for one proposal. It is remembered as in flight from the moment it is asked for, and forgotten when the call ends while the page
   * is still open: a page that is left in between keeps it, because the server carries on without anyone to read the result. The list it answers with
   * is adopted unless `adopting` is off: when several proposals are asked for at once their answers can arrive in another order than they were made in,
   * and the list of an older one must not replace the list of a newer one.
   */
  async function proposeItem(itemId: string, title: string, queued: number, adopting = true): Promise<void> {
    const before = known.current?.proposals.find((proposal) => proposal.itemId === itemId);
    const entry: InFlight = { itemId, title, queued, startedAt: Date.now(), ...(before ? { before: { id: before.id, createdAt: before.createdAt, revision: before.revision } } : {}) };
    startedProposal(runId, entry);
    try {
      await renewSessionBeforeLongCall(latest.current.client.auth);
      try {
        const reply = proposedFrom(await latest.current.client.functions.improvePropose.invoke({ runId, itemId }, { timeoutMs: 245_000 }));
        if (adopting) adopt(reply.state);
      } catch (failure) {
        if (!isStepLost(failure)) throw failure;
        await syncState();
        throw new Error(LOST_PROPOSAL);
      }
    } finally {
      if (alive.current) settledProposal(runId, entry);
    }
  }

  function propose(itemId: string, title: string) {
    return act('plan', `The agent is working on "${title}". This can take a few minutes...`, async () => {
      setWorking([itemId]);
      await proposeItem(itemId, title, 0);
      say('plan', `A proposal for "${title}" is ready below.`);
    }, 'proposing');
  }

  /**
   * Works through the quick wins. With one step at a time on the Review page they are asked for one after another; with more, up to `MAX_PROPOSAL_LANES`
   * are prepared at the same time. Proposals that overlap do not share anything on the server (each one is stored under its own name), so what has to be
   * kept in order here is the list on the page: it is read again after each proposal, one read at a time. When the model deployment turns a proposal
   * away for lack of tokens, one proposal fewer is prepared at the same time from then on (down to one) and that proposal is asked for again, as the
   * Review page does with its steps. Any other failure stops the quick wins that have not started; the ones that are being prepared carry on and are kept.
   */
  function proposeAll(items: { itemId: string; title: string }[]) {
    return act('plan', 'The agent is working through the quick wins. Each one takes a few minutes...', async () => {
      stopRequested.current = false;
      setStopping(false);
      const lanes = Math.max(1, Math.min(MAX_PROPOSAL_LANES, storedParallel(), items.length));
      const together = lanes > 1;
      // How many may be prepared at the same time now: lanes with a higher number end when their proposal does.
      let allowed = lanes;
      const queue = [...items];
      const begun = new Set<string>();
      const running = new Map<string, string>();
      let made = 0;
      let latestTitle = '';
      let failed: { title: string; failure: unknown } | undefined;
      let reading: Promise<void> = Promise.resolve();
      const show = () => {
        if (!alive.current) return;
        setWorking([...running.keys()]);
        setProgress({ index: begun.size, total: items.length, title: [...running.values()].at(-1) ?? latestTitle, done: made, alongside: Math.max(0, running.size - 1) });
      };
      const lane = async (number: number) => {
        while (!stopRequested.current && alive.current && !failed && queue.length && number < allowed) {
          const item = queue.shift() as { itemId: string; title: string };
          begun.add(item.itemId);
          latestTitle = item.title;
          running.set(item.itemId, item.title);
          show();
          let turnedAway = false;
          try {
            await proposeItem(item.itemId, item.title, queue.length, !together);
            made += 1;
            if (together) reading = reading.then(syncState);
          } catch (failure) {
            if (allowed > 1 && MODEL_RATE_LIMIT.test(describe(failure))) {
              allowed -= 1;
              queue.unshift(item);
              turnedAway = true;
            } else {
              failed ??= { title: item.title, failure };
            }
          } finally {
            running.delete(item.itemId);
            show();
          }
          if (turnedAway) await improveTiming.pause(improveTiming.throttleMs);
        }
      };
      try {
        // A round ends when the lanes that are left find nothing to start. A proposal that was turned away by the last lane that was running goes back to the queue after the
        // others ended, so the next round (with the lanes that are allowed now) takes it.
        do {
          await Promise.all(Array.from({ length: allowed }, (_, number) => lane(number)));
        } while (queue.length && !stopRequested.current && alive.current && !failed);
        await reading;
      } finally {
        if (alive.current) {
          setProgress(undefined);
          setStopping(false);
        }
      }
      if (failed) {
        rememberIfLost(failed.failure);
        throw new Error(`${proposalsAre(made)} ready. Stopped at "${failed.title}": ${describe(failed.failure)}${together && !MODEL_RATE_LIMIT.test(describe(failed.failure)) ? FEWER_AT_ONCE : ''}`);
      }
      const slowed = allowed < lanes ? slowedText(lanes, allowed) : '';
      say('plan', `${stopRequested.current && made < items.length ? `${proposalsAre(made)} ready. Stopped as you asked: the rest were not started.` : `${proposalsAre(made)} ready below.`}${slowed}`);
    }, 'proposing');
  }

  function stopProposing() {
    stopRequested.current = true;
    setStopping(true);
  }

  function saveContext(context: ImproveContext) {
    return act('context', 'Saving your answers...', async () => {
      adopt(improveEnvelopeFrom(await client.functions.improveSaveContext.invoke({ runId, contextJson: JSON.stringify(context) }, { timeoutMs: SAVE_TIMEOUT_MS })).state);
      say('context', 'Your answers were saved. The agent uses them for the next proposals.');
    });
  }

  /**
   * Asks the agent to read the model and suggest what it is for, the way the Evaluate page does. Nothing is saved: the suggestion is only offered, and goes
   * into the text of the form when the person chooses it. It needs the sign-in, which is passed on and never kept, and the Foundry agents.
   */
  function suggestContext() {
    const { signedIn, foundryReady } = latest.current;
    if (!signedIn || !foundryReady) return Promise.resolve(false);
    return act('suggest', SUGGESTING, async () => {
      setContextSuggestion(undefined);
      await renewSessionBeforeLongCall(latest.current.client.auth);
      const reply = await latest.current.withToken({}, (userToken) => latest.current.client.functions.evalSuggestContext.invoke({ runId, userToken }, { timeoutMs: SUGGEST_TIMEOUT_MS }));
      const suggestion = contextSuggestionFrom(reply);
      if (!alive.current) return;
      setContextSuggestion(suggestion);
      say('suggest', SUGGESTED);
    });
  }

  /** The suggestion was used, or is not wanted any more: it goes away, and so does what was said about it. */
  const clearSuggestion = useCallback(() => {
    setContextSuggestion(undefined);
    clear('suggest');
  }, [clear]);

  function discard(proposalId: string) {
    return act('proposals', 'Discarding the proposal...', async () => {
      adopt(improveEnvelopeFrom(await client.functions.improveDiscard.invoke({ runId, proposalId }, { timeoutMs: SAVE_TIMEOUT_MS })).state);
      say('proposals', 'The proposal was discarded.');
    });
  }

  /** A proposal that was made again since the person looked at it is refused with a message that sends them to the new one: the list is read again, so that it is there to look at. */
  async function showNewProposals(failure: unknown) {
    if (isMadeAgainError(message(failure))) await syncState();
  }

  function exportChanges(proposals: readonly Pick<Proposal, 'id' | 'createdAt' | 'revision'>[]) {
    return act('apply', 'Building the export...', async () => {
      await renewSessionBeforeLongCall(latest.current.client.auth);
      setExported(undefined);
      setFinished(undefined);
      const proposalIds = proposals.map(chosenEntry);
      let reply: unknown;
      try {
        reply = await latest.current.withToken({}, (userToken) => latest.current.client.functions.improveExport.invoke({ runId, proposalIds, userToken }, { timeoutMs: 245_000 }));
      } catch (failure) {
        await showNewProposals(failure);
        throw failure;
      }
      const answer = exportFrom(reply);
      adopt(answer.state);
      downloadBase64(answer.bundle.zip, answer.bundle.filename, 'application/zip', 'model-changes.zip');
      if (alive.current) setExported({ filename: answer.bundle.filename, summary: answer.bundle.summary, baseFingerprint: answer.bundle.baseFingerprint, included: answer.bundle.included, skipped: answer.bundle.skipped, files: answer.bundle.files });
    });
  }

  function createBackup() {
    return act('backups', 'Saving a backup of the live model...', async () => {
      await renewSessionBeforeLongCall(latest.current.client.auth);
      adopt(backupMadeFrom(await latest.current.withToken({}, (userToken) => latest.current.client.functions.improveBackup.invoke({ runId, userToken }, { timeoutMs: 245_000 }))).state);
      say('backups', 'A backup of the live model was saved.');
    });
  }

  function downloadBackup(backupId: string, label: string) {
    return act('backups', 'Preparing the backup ZIP...', async () => {
      const file = backupZipFrom(await client.functions.improveBackupZip.invoke({ runId, backupId }, { timeoutMs: 120_000 }));
      downloadBase64(file.zip, file.filename, 'application/zip', 'model-backup.zip');
      say('backups', `The backup "${label}" was downloaded.`);
    });
  }

  function reloadModel() {
    return act('reload', 'Reading the live model again...', async () => {
      await renewSessionBeforeLongCall(latest.current.client.auth);
      const answer = reloadFrom(await latest.current.withToken({}, (userToken) => latest.current.client.functions.improveReload.invoke({ runId, userToken }, { timeoutMs: 245_000 })));
      adopt(answer.state);
      if (alive.current) {
        setReloaded({ matched: answer.matched, message: answer.message, items: answer.items });
        refreshReview(answer.review, 'reload');
      }
      // A live model that is not the one that was reviewed makes the evaluation out of date. This comes after the refreshed review, which can carry its own approval.
      if (answer.matched !== 'unchanged') latest.current.refreshGate?.();
    });
  }

  /** Hands a refreshed review to the page that shows it, unless this page is already gone: it must never replace the review of a model the user has since changed. */
  function refreshReview(review: unknown, area: Area) {
    if (review === undefined || !alive.current) return;
    try {
      latest.current.applyReviewState(review);
    } catch {
      report(area, new Error(REVIEW_NOT_READ));
    }
  }

  function conclude(operation: ImproveOperation, changes: ChangeLogEntry[]) {
    // The model may have changed, so the evaluation of the Final approval may be out of date: the shell reads it again, also when this page was left in the meantime.
    latest.current.refreshGate?.();
    if (!alive.current) return;
    const needsAttention = !operation.ok && operation.needsAttention === true;
    const rolledBack = !operation.ok && !needsAttention
      && (operation.rolledBack === true || (!!operation.backupId && changes.some((entry) => entry.outcome === 'rolled_back' && entry.backupId === operation.backupId)));
    setFinished({
      kind: operation.kind, ok: operation.ok, message: operation.message, itemIds: operationItems.current, rolledBack, needsAttention,
      ...(operation.verification ? { verification: operation.verification } : {}), ...(operation.backupId ? { backupId: operation.backupId } : {}),
    });
  }

  /** Calls the server for the next step of an operation until it is done, or until something stops it; the operation itself lives on the server. */
  async function drive(first: ImproveOperation, changes: ChangeLogEntry[]): Promise<void> {
    let operation = first;
    let latestChanges = changes;
    let unanswered = 0;
    if (alive.current) setDriving(true);
    try {
      while (alive.current && !operation.done) {
        try {
          await renewSessionBeforeLongCall(latest.current.client.auth);
          const answer = advanceFrom(await latest.current.withToken({}, (userToken) => latest.current.client.functions.improveAdvance.invoke({ runId, operationId: operation.id, userToken }, { timeoutMs: 245_000 })));
          unanswered = 0;
          adopt(answer.state);
          const next = answer.state.operation;
          if (!next || next.id !== operation.id) throw new Error(NOT_REPORTED);
          operation = next;
          latestChanges = answer.state.changes;
          if (alive.current) setNotes((previous) => without(previous, 'apply'));
          refreshReview(answer.review, 'apply');
        } catch (failure) {
          if (isStepLost(failure) && ++unanswered < improveTiming.maxLostCalls) {
            say('apply', 'The server did not answer. Checking again...');
            await improveTiming.pause(improveTiming.retryMs);
            continue;
          }
          const lost = isSessionLost(failure) ? ' Nothing was lost: once you are reconnected, open this page and choose Continue.' : '';
          rememberIfLost(failure);
          report('apply', isStepLost(failure) ? new Error(LOST_OPERATION) : new Error(`${describe(failure)}${lost}`));
          return;
        }
        if (!operation.done) await improveTiming.pause(improveTiming.pollMs);
      }
      if (operation.done) conclude(operation, latestChanges);
    } finally {
      if (alive.current) setDriving(false);
    }
  }

  /** Starts an apply or a restore (the call that creates the operation is the one the confirmation dialog waits for) and then drives it in the background. */
  async function beginOperation(kind: OperationKind, label: string, itemIds: string[], start: (userToken: string) => Promise<unknown>): Promise<void> {
    if (!idle.current) throw new Error(STILL_RUNNING);
    idle.current = false;
    setBusy(label);
    setActivity(operating(kind));
    clear('apply');
    setFinished(undefined);
    setExported(undefined);
    let operation: ImproveOperation | undefined;
    let changes: ChangeLogEntry[] = [];
    try {
      await renewSessionBeforeLongCall(latest.current.client.auth);
      const answer = improveEnvelopeFrom(await latest.current.withToken({}, start));
      adopt(answer.state);
      operation = answer.state.operation;
      changes = answer.state.changes;
    } catch (failure) {
      rememberIfLost(failure);
      // A start that nobody answered may have started anyway: the state is read again, so that an operation that is waiting shows up and is not started twice.
      if (isStepLost(failure)) await syncState();
      else await showNewProposals(failure);
      idle.current = true;
      if (alive.current) {
        setBusy('');
        setActivity(undefined);
      }
      throw isStepLost(failure) ? new Error(LOST_START) : failure;
    }
    if (!operation) {
      idle.current = true;
      if (alive.current) {
        setBusy('');
        setActivity(undefined);
      }
      throw new Error(NOT_REPORTED);
    }
    operationItems.current = itemIds;
    void run(drive(operation, changes));
  }

  /** Lets the operation that is being driven end in a calm way, whatever happens in it: the page is free again when it does. */
  function run(driven: Promise<void>): Promise<void> {
    return driven.catch((failure: unknown) => report('apply', failure)).finally(() => {
      idle.current = true;
      if (alive.current) {
        setBusy('');
        setActivity(undefined);
      }
    });
  }

  function beginApply(proposals: readonly Pick<Proposal, 'id' | 'createdAt' | 'revision'>[], itemIds: string[], confirm: string) {
    const proposalIds = proposals.map(chosenEntry);
    return beginOperation('apply', 'Applying the changes to the model...', itemIds, (userToken) => latest.current.client.functions.improveApply.invoke({ runId, proposalIds, confirm, userToken }, { timeoutMs: 120_000 }));
  }

  function beginRestore(backupId: string, confirm: string) {
    return beginOperation('restore', 'Restoring the backup...', [], (userToken) => latest.current.client.functions.improveRestore.invoke({ runId, backupId, confirm, userToken }, { timeoutMs: 120_000 }));
  }

  /** Carries on an operation that was started earlier and left unfinished, for instance by a page that was reloaded. */
  function continueOperation() {
    const operation = state?.operation;
    if (!state || !operation || operation.done || !idle.current) return;
    const { changes } = state;
    idle.current = false;
    setBusy(operation.kind === 'apply' ? 'Carrying on with the apply...' : 'Carrying on with the restore...');
    setActivity(operating(operation.kind));
    clear('apply');
    setFinished(undefined);
    void run(drive(operation, changes));
  }

  /**
   * Reads the reports of the model's workspace with the user's own sign-in, so that every change that needs review can say which reports use what it changes.
   * Nothing is written anywhere; the answer is the page's state again, with the reports in it.
   * Fabric exports the definition of a report only to a token with the item read/write permission, which the sign-in asks for only when it is needed (`dataAgent`):
   * without it every report would be "unreadable" on a deployment, although a broader token (the one of the test rig) reads them all.
   */
  function checkReports() {
    return act('reports', CHECKING_REPORTS, async () => {
      await renewSessionBeforeLongCall(latest.current.client.auth);
      const answer = improveEnvelopeFrom(await latest.current.withToken({ dataAgent: true }, (userToken) => latest.current.client.functions.improveReports.invoke({ runId, userToken }, { timeoutMs: 245_000 })));
      adopt(answer.state);
      const summary = answer.state.reports;
      say('reports', summary ? `${plural(summary.connected, 'report')} of this workspace ${summary.connected === 1 ? 'is' : 'are'} connected to this model.` : 'The reports were read.');
    });
  }

  function dismissResult() {
    setFinished(undefined);
    setExported(undefined);
    setErrors((previous) => without(previous, 'apply'));
    setNotes((previous) => without(previous, 'apply'));
  }

  useEffect(() => {
    if (!driving) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [driving]);

  // An operation that is not finished counts even when nothing carries it on right now (a page that was reloaded, a lost connection):
  // the model may be half way through a change, and the change is only carried on while this page is open. So does a proposal the page is
  // looking for: it is still being prepared, and leaving the page again would only lose track of it once more.
  const unfinished = state?.operation && !state.operation.done ? state.operation.kind : undefined;
  const doing = unfinished ? operating(unfinished) : recovering ? 'proposing' : activity;
  useShellReports(props, doing ? BUSY_REASON[doing] : null, state ? readyProposals(state.proposals) : null);

  return {
    state, loading, busy, recovering, driving, working, progress, stopping, errors, notes, exported, finished, reloaded, contextSuggestion,
    /** How many proposals "Propose all quick wins" prepares at the same time: the steps at the same time of the Review page, up to `MAX_PROPOSAL_LANES`. */
    lanes: Math.min(MAX_PROPOSAL_LANES, storedParallel()),
    suggesting: busy === SUGGESTING,
    retryLoad, propose, proposeAll, stopProposing, saveContext, suggestContext, clearSuggestion, discard, exportChanges, createBackup, downloadBackup, reloadModel, checkReports,
    checking: busy === CHECKING_REPORTS,
    beginApply, beginRestore, continueOperation, dismissResult,
  };
}

const proposalsAre = (count: number) => `${count} ${count === 1 ? 'proposal is' : 'proposals are'}`;

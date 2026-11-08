import { ArrowRight, Box, CircleAlert, CircleCheck, Download, FileText, History, Info, ListChecks, LoaderCircle, Play, RotateCw, Sparkles, Square, X } from 'lucide-react';
import { useCallback, useEffect, useEffectEvent, useId, useMemo, useRef, useState } from 'react';
import { createUserAuth, type AuthSettings, type UserAuth } from '@/auth';
import { ApprovalPanel, type ApprovalMethod } from '@/ApprovalPanel';
import { CheckSection } from '@/CheckSection';
import { Hero } from '@/Hero';
import { getRayfinClient } from '@/lib/rayfin-client';
import { ModelPickers, SignInBar, type ListLoaders } from '@/Pickers';
import { RemediationSummary } from '@/Remediation';
import { SectionNav } from '@/SectionNav';
import {
  approvalFrom, array, authSettingsFrom, checkTitle, dataAgentUrlOf, functionOutput, healthFrom, listingFrom, message, modelUrlOf, object, runFrom,
  sectionsFrom, signoffsFrom, planBatches, STATUSES, string, validateResults,
  type Approval, type Finding, type Fix, type FoundryHealth, type Item, type Run, type Section, type Selection, type SettingKey, type Signoff, type Signoffs,
} from '@/review-data';
import { forgetInterruptedReview, isSessionLost, isStepLost, LOST_STEP_PAUSE_MS, LostStepError, peekInterruptedReview, recoveryTiming, reloadApp, rememberInterruptedReview, renewSessionBeforeLongCall, SAVE_RETRY_PAUSE_MS, SESSION_ENDED, UnsavedVerdictsError } from '@/session-recovery';
import { StatusBadge } from '@/status';
import { toneOf } from '@/status-tones';
import { Stepper, type Step } from '@/Stepper';
import { button, callout, card, iconTile, primary, quiet, stop } from '@/ui';
import { useUserSession } from '@/use-user-session';

type Client = Awaited<ReturnType<typeof getRayfinClient>>;

// One shared object, so "nothing chosen" is the same value on every render.
const NOTHING_CHOSEN: Selection = {};

/** The check that reads the definitions of the workspace's reports to find report-level measures. */
const REPORT_SCAN_ITEM = 'i14';

/** " · started 1 Nov 2026, 09:12" for a saved review, or nothing when the server sent no usable date. */
function startedOn(createdAt?: string): string {
  const date = createdAt ? new Date(createdAt) : undefined;
  return date && !Number.isNaN(date.getTime()) ? ` · started ${date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}` : '';
}

function download(content: BlobPart, type: string, name: string) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

export default function HostedChecklist({ signInHint }: { signInHint?: string }) {
  const [client, setClient] = useState<Client>();
  const [sections, setSections] = useState<Section[]>([]);
  const [run, setRun] = useState<Run>();
  const [resumable, setResumable] = useState<Run>();
  const [results, setResults] = useState<Finding[]>([]);
  const [signoffs, setSignoffs] = useState<Signoffs>({});
  const [approval, setApproval] = useState<Approval>();
  const [health, setHealth] = useState<FoundryHealth>();
  const [authSettings, setAuthSettings] = useState<AuthSettings | null>();
  const [userAuth, setUserAuth] = useState<UserAuth>();
  const [changing, setChanging] = useState(false);
  const [loaded, setLoaded] = useState<{ modelUrl: string; dataAgentUrl: string }>();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState('Loading app...');
  const [error, setError] = useState('');
  const [detail, setDetail] = useState<{ item: Item; html: string }>();
  const [fix, setFix] = useState<Fix>();
  const [report, setReport] = useState<{ html: string; markdown: string }>();
  const [questionsReady, setQuestionsReady] = useState(false);
  const [reload, setReload] = useState(0);
  const [running, setRunning] = useState(false);
  const [notice, setNotice] = useState('');
  const [pendingSignoffs, setPendingSignoffs] = useState<ReadonlySet<string>>(new Set());
  // The review that was running when the session ended: once the session is back it is restored and its unfinished checks carry on.
  const interrupted = useRef<string | undefined | null>(null);
  if (interrupted.current === null) interrupted.current = peekInterruptedReview();
  // The review restored after a lost session, until its unfinished checks have been started.
  const carryOn = useRef<string | undefined>(undefined);
  const [reconnected, setReconnected] = useState(false);
  const operation = useRef(false);
  const stopRequested = useRef(false);
  const authCache = useRef(new Map<string, UserAuth>());
  const unsaved = useRef(new Map<string, Signoff>());
  const signoffQueue = useRef<Promise<void>>(Promise.resolve());
  const currentRun = useRef<string | undefined>(undefined);
  const session = useUserSession(userAuth, authSettings, signInHint);
  const modelHeadingId = useId();
  const { account, withToken } = session;
  // The chosen workspace and model belong to the account that chose them, so another account always starts from an empty choice.
  const [picked, setPicked] = useState<{ accountId?: string; selection: Selection }>({ selection: NOTHING_CHOSEN });
  const selection = picked.accountId === account?.id ? picked.selection : NOTHING_CHOSEN;
  const setSelection = useCallback((next: Selection) => setPicked({ accountId: account?.id, selection: next }), [account?.id]);
  useEffect(() => { currentRun.current = run?.id; }, [run?.id]);
  const foundryReady = health?.ready === true;
  const modelUrl = modelUrlOf(selection);
  const dataAgentUrl = dataAgentUrlOf(selection);
  // A review resumed from an earlier visit hides the pickers until the user asks to change it; a model loaded through the pickers keeps them visible.
  const showPickers = !run || changing;
  const staleInputs = !!run && showPickers && (!loaded || loaded.modelUrl !== modelUrl || loaded.dataAgentUrl !== dataAgentUrl);
  const canRun = !!run && foundryReady && !busy && !staleInputs && !!account;

  const applyReview = useCallback((value: unknown) => {
    const state = object(functionOutput(value));
    const next = runFrom(state.run);
    const nextSections = sectionsFrom(state.sections);
    const nextResults = validateResults(state.results, nextSections);
    const nextSignoffs = signoffsFrom(state.signoffs);
    const nextApproval = state.approval === undefined || state.approval === null ? undefined : approvalFrom(state.approval);
    setRun(next);
    setSections(nextSections);
    setResults(nextResults);
    setSignoffs(nextSignoffs);
    setApproval(nextApproval);
    setQuestionsReady(state.questionsReady === true);
  }, []);

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const api = await getRayfinClient();
        const [hosted, checked] = await Promise.allSettled([
          api.functions.getHostedState.invoke(undefined, { timeoutMs: 60_000 }),
          api.functions.foundryStatus.invoke(undefined, { timeoutMs: 75_000 }),
        ]);
        if (!active) return;
        setClient(api);
        setHealth(checked.status === 'fulfilled'
          ? healthFrom(functionOutput(checked.value))
          : { ready: false, model: '', agents: [], missing: [], message: message(checked.reason) });
        if (hosted.status === 'rejected') throw hosted.reason;
        const state = object(functionOutput(hosted.value));
        setSections(sectionsFrom(state.sections).filter((section) => section.scope !== 'dataagent'));
        const settings = authSettingsFrom(state.auth);
        setAuthSettings(settings);
        if (settings) {
          const key = JSON.stringify(settings);
          const known = authCache.current.get(key) ?? createUserAuth(settings);
          authCache.current.set(key, known);
          setUserAuth(known);
        } else {
          setUserAuth(undefined);
        }
        // The app opens on the pickers. The server only sends a review this account can continue, and it is offered for resuming
        // rather than loaded, so a model chosen in an earlier visit never shows up as if it had just been picked.
        const previous = state.run ? runFrom(state.run) : undefined;
        const offered = previous && !['preparing', 'error'].includes(previous.status) && !currentRun.current ? previous : undefined;
        setResumable(offered);
        // A review interrupted by a lost session only carries on for the account that can still continue it.
        if (interrupted.current && offered?.id !== interrupted.current) {
          interrupted.current = undefined;
          forgetInterruptedReview();
        }
      } catch (failure) {
        if (active) {
          setError(`Could not initialize the hosted app: ${message(failure)}`);
          setHealth((previous) => previous ?? { ready: false, model: '', agents: [], missing: [], message: 'App initialization failed. Use Reload app after correcting the configuration.' });
        }
      } finally {
        if (active) setBusy('');
      }
    })();
    return () => { active = false; };
  }, [reload]);

  // Listing data agents only needs the sign-in scopes; the extra Data Agent scopes are for reading a Data Agent definition.
  const loaders = useMemo<ListLoaders | undefined>(() => client && {
    workspaces: () => withToken({}, async (userToken) => listingFrom(functionOutput(
      await client.functions.listWorkspaces.invoke({ userToken }, { timeoutMs: 60_000 })))),
    models: (workspaceId) => withToken({}, async (userToken) => listingFrom(functionOutput(
      await client.functions.listSemanticModels.invoke({ workspaceId, userToken }, { timeoutMs: 60_000 })))),
    dataAgents: (workspaceId) => withToken({}, async (userToken) => listingFrom(functionOutput(
      await client.functions.listDataAgents.invoke({ workspaceId, userToken }, { timeoutMs: 60_000 })))),
  }, [client, withToken]);

  // After a lost session the interrupted review is restored as soon as it is offered, and its unfinished checks carry on.
  const restoreInterrupted = useEffectEvent(() => { void resumeReview(true); });
  useEffect(() => {
    if (!client || !resumable || resumable.id !== interrupted.current || busy || operation.current) return;
    interrupted.current = undefined;
    forgetInterruptedReview();
    restoreInterrupted();
  }, [client, resumable, busy]);

  async function resumeReview(afterLostSession = false) {
    if (!client || !resumable || busy || operation.current) return;
    operation.current = true;
    setError('');
    setNotice('');
    setDetail(undefined);
    setFix(undefined);
    setReport(undefined);
    setBusy('Restoring your last review...');
    try {
      applyReview(await client.functions.reviewState.invoke({ runId: resumable.id }, { timeoutMs: 60_000 }));
      // A resumed review was not loaded through the pickers in this visit, so changing it starts from an empty choice.
      setResumable(undefined);
      setLoaded(undefined);
      setChanging(false);
      setSelection({});
      setSelected(new Set());
      if (afterLostSession) {
        carryOn.current = resumable.id;
        setReconnected(true);
      }
    } catch (failure) {
      // The session is still not back: keep the marker, so the next reconnect restores this review too.
      if (afterLostSession && isSessionLost(failure)) rememberInterruptedReview(resumable.id);
      setError(message(failure));
    } finally {
      operation.current = false;
      setBusy('');
    }
  }

  async function loadModel() {
    if (!client || !account || busy || operation.current || !modelUrl) return;
    operation.current = true;
    setError('');
    setNotice('');
    setDetail(undefined);
    setFix(undefined);
    setReport(undefined);
    carryOn.current = undefined;
    setReconnected(false);
    setBusy('Reading the model definition with your Microsoft access...');
    try {
      applyReview(await withToken({ dataAgent: !!dataAgentUrl }, (userToken) => client.functions.prepareReview.invoke({
        modelUrl, dataAgentUrl, userToken,
      }, { timeoutMs: 240_000 })));
      setResumable(undefined);
      setLoaded({ modelUrl, dataAgentUrl });
      setChanging(true);
      setSelected(new Set());
    } catch (failure) {
      setError(message(failure));
    } finally {
      operation.current = false;
      setBusy('');
    }
  }

  async function runItems(ids: string[]) {
    if (!client || !run || !foundryReady || busy || staleInputs || operation.current || !ids.length || !account) return;
    operation.current = true;
    setRunning(true);
    stopRequested.current = false;
    carryOn.current = undefined;
    setError('');
    setNotice('');
    setDetail(undefined);
    setFix(undefined);
    setReport(undefined);
    const targets = new Set(ids);
    if (!questionsReady && ids.some((id) => /^i7[1-5]$/.test(id))) targets.add('i70');
    // Checks that have all failed before are retried one per backend step from the start: sharing a step is what starved them.
    const batchSize = ids.every((id) => results.some((result) => result.itemId === id && result.status === 'error')) ? 1 : 3;
    const dependent = (item: Item) => /^i7[1-5]$/.test(item.id);
    const stopped = () => {
      if (!stopRequested.current) return false;
      setNotice('Stopped after the current batch. Saved findings are available; resume the remaining checks when ready.');
      return true;
    };
    try {
      let latest = results;
      let prepared = questionsReady;
      // Checks the recovery of a lost step has already repeated on their own in this run.
      const repeated = new Set<string>();
      // A step whose database refused its writes hands the verdicts back, signed by the server. The page saves them with its own session, so the checks are not run again.
      const settle = async (answer: Record<string, unknown>, batch: Item[]) => {
        if (answer.unsaved !== undefined) {
          const { payload, seal } = object(answer.unsaved);
          for (let attempt = 1; ; attempt++) {
            try {
              return object(functionOutput(await client.functions.saveReviewFindings.invoke({
                runId: run.id, payload: string(payload), seal: string(seal),
              }, { timeoutMs: 60_000 })));
            } catch (failure) {
              if (attempt < 2 && !isSessionLost(failure)) {
                await new Promise((resolve) => setTimeout(resolve, SAVE_RETRY_PAUSE_MS));
                continue;
              }
              // A session that ended is reported as such, and remembered, so that reconnecting carries on with the checks whose results were not saved.
              const lost = isSessionLost(failure);
              if (lost) rememberInterruptedReview(run.id);
              const next = lost ? 'Choose Reconnect and resume to run the remaining checks again.' : 'Run the remaining checks again with Resume remaining checks.';
              throw new UnsavedVerdictsError(`${batch.map((item) => item.id).join(', ')} finished, but their results could not be saved. ${message(failure).replace(/[.\s]*$/, '.')} Everything checked before is saved. ${next}`);
            }
          }
        }
        // The results are saved but the step could not read the review back: the page asks for it.
        if (!Array.isArray(answer.results)) return object(functionOutput(await client.functions.reviewState.invoke({ runId: run.id }, { timeoutMs: 60_000 })));
        return answer;
      };
      // One call per batch, each with a fresh token so long reviews keep working after the first token expires.
      const callStep = async (batch: Item[]) => {
        // The step is sent with the Rayfin session as it is now and the server cannot renew it: a session that would end during the step is renewed first.
        await renewSessionBeforeLongCall(client.auth);
        // Exporting a definition needs the item read/write permission: that of the Data Agent, and those of the reports that the report-measure check (i14) scans.
        const exportsDefinitions = !!run.dataAgentUrl || batch.some((item) => item.id === REPORT_SCAN_ITEM);
        const answer = object(functionOutput(await withToken({ dataAgent: exportsDefinitions }, (userToken) => client.functions.runReviewItems.invoke({
          runId: run.id, itemIds: batch.map((item) => item.id), userToken,
        }, { timeoutMs: 245_000 }))));
        const response = await settle(answer, batch);
        latest = validateResults(response.results, sections);
        prepared = response.questionsReady === true;
        applyReview(response);
      };
      // A step that never answered says nothing about its checks: the server may have saved some of them, or may still be running them (a platform
      // failure ends the request, not the step). Ask it what it kept, wait for the step to finish if it can still be running, then repeat
      // only what is missing, one check per step, and once. A second silence ends the run with a message that says how to carry on.
      // `before` holds the stamp of each check's saved verdict when the step was sent: a verdict the step saved has another one, whatever it said
      // before (a check that is run again already has a verdict, and so may one that failed earlier).
      const recoverLostStep = async (batch: Item[], title: string, lost: unknown, startedAt: number, before: Map<string, string | undefined>) => {
        const names = batch.map((item) => item.id).join(', ');
        const rowOf = (item: Item) => latest.find((result) => result.itemId === item.id);
        // Without stamps (a server that sends none) a verdict counts as saved by the step once it is not an execution error.
        const saved = (item: Item) => {
          const row = rowOf(item);
          return !!row && (row.updatedAt === undefined ? row.status !== 'error' : row.updatedAt !== before.get(item.id));
        };
        const stillRunning = () => batch.filter((item) => !saved(item));
        const toRepeat = () => batch.filter((item) => !saved(item) || rowOf(item)?.status === 'error');
        const elapsed = () => recoveryTiming.now() - startedAt;
        const readSaved = async (timeoutMs = 60_000) => {
          const state = object(functionOutput(await client.functions.reviewState.invoke({ runId: run.id }, { timeoutMs })));
          latest = validateResults(state.results, sections);
          prepared = state.questionsReady === true;
          applyReview(state);
        };
        setBusy(`The server did not answer for ${names}. Checking what it saved...`);
        await new Promise((resolve) => setTimeout(resolve, LOST_STEP_PAUSE_MS));
        try {
          await readSaved();
        } catch {
          throw lost;
        }
        let lastReadFailed = false;
        while (stillRunning().length && elapsed() < recoveryTiming.stepCeilingMs) {
          setBusy(`The server did not answer for ${names}. Waiting for the step to finish on the server...`);
          await new Promise((resolve) => setTimeout(resolve, Math.min(recoveryTiming.pollMs, recoveryTiming.stepCeilingMs - elapsed())));
          if (stopped()) return;
          try {
            await readSaved(Math.min(60_000, Math.max(5_000, recoveryTiming.stepCeilingMs - elapsed())));
            lastReadFailed = false;
          } catch (failure) {
            // A session that ended says so now, not after the wait; any other failure is tried again at the next look.
            if (isSessionLost(failure)) throw failure;
            lastReadFailed = true;
          }
        }
        // Nothing is repeated on what was read before a read that failed: the step may have saved its verdicts since.
        if (lastReadFailed) {
          try {
            await readSaved();
          } catch {
            throw lost;
          }
        }
        for (const item of toRepeat()) {
          if (stopped()) return;
          if (dependent(item) && !prepared) continue;
          setBusy(`Foundry agent checking ${title}: ${item.id} again, on its own, after a step that did not answer...`);
          repeated.add(item.id);
          try {
            await callStep([item]);
          } catch (again) {
            if (!isStepLost(again)) throw again;
            throw new LostStepError(`${message(again)}. The server did not answer for ${item.id}, even when it ran on its own. Everything checked so far is saved. Run the remaining checks again with Resume remaining checks (or Run full checklist if nothing has been assessed yet).`);
          }
        }
      };
      const check = async (batch: Item[], title: string, activity: string, suffix = '') => {
        setBusy(`${activity} ${title}: ${batch.map((item) => item.id).join(', ')}${suffix}...`);
        const startedAt = recoveryTiming.now();
        const before = new Map(batch.map((item) => [item.id, latest.find((result) => result.itemId === item.id)?.updatedAt]));
        try {
          await callStep(batch);
        } catch (failure) {
          if (!isStepLost(failure)) throw failure;
          await recoverLostStep(batch, title, failure, startedAt, before);
        }
      };
      for (const section of sections) {
        const items = section.items.filter((item) => targets.has(item.id));
        const preparation = items.filter((item) => item.id === 'i70');
        const remaining = items.filter((item) => item.id !== 'i70');
        const batches = [...(preparation.length ? [preparation] : []), ...planBatches(remaining, batchSize)];
        for (const batch of batches) {
          if (stopped()) return;
          if (batch.some(dependent) && !prepared) continue;
          await check(batch, section.title, 'Foundry agent checking');
          // Checks that shared a backend step may have run out of time together: each one that failed gets a single retry with a whole step to itself.
          // A check that already had a step to itself gets the same single retry when it ends in an execution error, because a one-off delay of the
          // service can use up a whole step. Not when failed checks are being retried on request (they already are alone), not i70 (the checks that
          // need its questions are skipped, so it stays an explicit decision) and not a check the recovery of a lost step has just repeated.
          if (batch.length < 2 && (batchSize === 1 || batch[0].id === 'i70' || repeated.has(batch[0].id))) continue;
          for (const item of batch.filter((candidate) => latest.some((result) => result.itemId === candidate.id && result.status === 'error'))) {
            if (stopped()) return;
            if (dependent(item) && !prepared) continue;
            await check([item], section.title, 'Foundry agent re-checking', ' on its own');
          }
        }
      }
      if (stopped()) return;
      const complete = sections.every((section) => section.items.every((item) => latest.some((result) => result.itemId === item.id && result.status !== 'error')));
      if (complete) {
        setBusy('Writing the executive summary...');
        await client.functions.summarizeReview.invoke({ runId: run.id }, { timeoutMs: 180_000 });
      }
      applyReview(await client.functions.reviewState.invoke({ runId: run.id }, { timeoutMs: 60_000 }));
      if (latest.some((result) => result.status === 'error')) setError('Some checks could not finish. Use Retry failed checks; an execution error is not an assessment.');
    } catch (failure) {
      const reason = message(failure);
      if (isSessionLost(failure)) {
        // Everything already checked is saved. Remember the review, so that once the session is back it is restored and carries on.
        rememberInterruptedReview(run.id);
        setError(`${reason} Completed findings have been saved. Choose Reconnect and resume to carry on where it stopped.`);
      } else if (failure instanceof LostStepError || failure instanceof UnsavedVerdictsError) {
        setError(reason);
      } else {
        // A review tied to another sign-in cannot be resumed by reloading; the message already says to load the model again.
        const advice = /load the model again/i.test(reason) ? '' : ' Completed findings have been saved. Reload the app and choose Resume last review to continue.';
        setError(`${reason}${advice}`);
      }
    } finally {
      operation.current = false;
      setRunning(false);
      setBusy('');
    }
  }

  // A reload establishes the session again; the interrupted review is restored and continued once it is back.
  function reconnectAndResume() {
    if (run) rememberInterruptedReview(run.id);
    reloadApp();
  }

  async function generateSummary() {
    if (!client || !run || busy || operation.current || !foundryReady || staleInputs) return;
    operation.current = true;
    setBusy('Writing the executive summary...');
    setError('');
    setNotice('');
    setDetail(undefined);
    setFix(undefined);
    setReport(undefined);
    setSelected(new Set());
    try {
      await client.functions.summarizeReview.invoke({ runId: run.id }, { timeoutMs: 180_000 });
      applyReview(await client.functions.reviewState.invoke({ runId: run.id }, { timeoutMs: 60_000 }));
    } catch (failure) {
      setError(message(failure));
    } finally {
      operation.current = false;
      setBusy('');
    }
  }

  async function openDetails(item: Item) {
    if (!client || !run || busy) return;
    setError('');
    setBusy('Loading finding details...');
    try {
      setDetail({ item, html: await client.functions.itemDetails.invoke({ runId: run.id, itemId: item.id }) });
      setFix(undefined);
    } catch (failure) {
      setError(message(failure));
    } finally {
      setBusy('');
    }
  }

  async function previewFix() {
    if (!client || !run || !foundryReady || !detail || busy) return;
    setError('');
    setFix(undefined);
    setBusy('Foundry agent is preparing proposed TMDL edits on a copy. The semantic model will not be modified...');
    try {
      const value = object(functionOutput(await client.functions.previewReviewFix.invoke({
        runId: run.id, itemId: detail.item.id,
      }, { timeoutMs: 245_000 })));
      setFix({
        summary: string(value.summary), warnings: array(value.warnings).map(string),
        noFix: string(value.noFix), html: string(value.html), patch: string(value.patch), zip: string(value.zip),
      });
    } catch (failure) {
      setError(message(failure));
    } finally {
      setBusy('');
    }
  }

  async function openReport() {
    if (!client || !run || busy) return;
    setBusy('Loading report...');
    setError('');
    try {
      const value = object(functionOutput(await client.functions.reviewReport.invoke({ runId: run.id })));
      setReport({ html: string(value.html), markdown: string(value.markdown) });
    } catch (failure) {
      setError(message(failure));
    } finally {
      setBusy('');
    }
  }

  // Ticks are saved one after another so the server's answers arrive in the order they were made; each shows at once and is
  // rolled back if saving fails. An item that is waiting its turn keeps the value the user chose while earlier answers arrive.
  function toggleSignoff(itemId: string, done: boolean) {
    if (!client || !run || unsaved.current.has(itemId)) return;
    const runId = run.id;
    const before = signoffs[itemId];
    unsaved.current.set(itemId, { done, updatedAt: before?.updatedAt ?? '' });
    setPendingSignoffs(new Set(unsaved.current.keys()));
    setError('');
    setSignoffs((previous) => ({ ...previous, [itemId]: { done, updatedAt: before?.updatedAt ?? '' } }));
    const settle = () => {
      unsaved.current.delete(itemId);
      setPendingSignoffs(new Set(unsaved.current.keys()));
    };
    signoffQueue.current = signoffQueue.current.then(async () => {
      try {
        const response = object(functionOutput(await client.functions.setItemSignoff.invoke({ runId, itemId, done }, { timeoutMs: 60_000 })));
        const confirmed = signoffsFrom(response.signoffs);
        const gate = approvalFrom(response.approval);
        settle();
        if (currentRun.current !== runId) return;
        setSignoffs({ ...confirmed, ...Object.fromEntries(unsaved.current) });
        setApproval(gate);
      } catch (failure) {
        settle();
        if (currentRun.current !== runId) return;
        setSignoffs((previous) => {
          const next = { ...previous };
          if (before) next[itemId] = before; else delete next[itemId];
          return next;
        });
        setError(message(failure));
      }
    });
  }

  // Errors are left to the approval dialog, which shows them next to the action that failed.
  async function applyApproval(setting: SettingKey, method: ApprovalMethod) {
    if (!client || !run || busy || operation.current) throw new Error('Another operation is still running. Try again when it finishes.');
    operation.current = true;
    setBusy(method === 'api' ? 'Asking Power BI to apply the setting...' : 'Recording your confirmation...');
    try {
      const response = object(functionOutput(await withToken({ approval: method === 'api' }, (userToken) => client.functions.applyCopilotApproval.invoke({
        runId: run.id, setting, method, userToken,
      }, { timeoutMs: 120_000 }))));
      setApproval(approvalFrom(response.approval));
    } finally {
      operation.current = false;
      setBusy('');
    }
  }

  const total = sections.reduce((count, section) => count + section.items.length, 0);
  const assessed = results.filter((result) => result.status !== 'error');
  const missing = sections.flatMap((section) => section.items.map((item) => item.id)).filter((id) => !assessed.some((result) => result.itemId === id));
  const failed = results.filter((result) => result.status === 'error').map((result) => result.itemId);
  const unverifiedIds = new Set(approval?.unverified.map((entry) => entry.itemId) ?? []);
  const countOf = (status: string) => results.filter((result) => result.status === status).length;
  const percent = Math.round((assessed.length / (total || 1)) * 100);
  const everythingAssessed = !!run && total > 0 && !missing.length;
  const remediated = !!approval && approval.pendingItems.length === 0;
  const settingsRecorded = !!approval && Object.values(approval.settings).every((setting) => setting.state !== 'not_requested');
  // A review restored after a lost session carries on with the checks it had not finished, as soon as the checks can run again.
  const continueReview = useEffectEvent(() => {
    carryOn.current = undefined;
    if (missing.length) void runItems(missing);
  });
  useEffect(() => {
    if (!run || carryOn.current !== run.id || !canRun || running) return;
    continueReview();
  }, [run, canRun, running]);
  const steps: Step[] = [
    { title: 'Choose a model', caption: run ? 'Model loaded' : 'From your own access', state: run ? 'done' : 'current' },
    { title: 'Run the checks', caption: run ? `${assessed.length} of ${total} assessed` : 'Needs a model first', state: !run ? 'todo' : everythingAssessed ? 'done' : 'current' },
    { title: 'Fix and sign off', caption: approval && results.length ? `${approval.done} of ${approval.actionable} done` : 'After the checks', state: !everythingAssessed ? 'todo' : remediated ? 'done' : 'current' },
    { title: 'Approve for Copilot', caption: settingsRecorded ? 'Recorded' : 'The final step', state: !everythingAssessed || !remediated ? 'todo' : settingsRecorded ? 'done' : 'current' },
  ];
  const detailFinding = detail && results.find((result) => result.itemId === detail.item.id);
  return (
    <main className="min-h-screen bg-[#f3f5f9] text-slate-900">
      <Hero health={health} ready={foundryReady} total={total} />
      <div className="relative z-10 mx-auto -mt-[4.5rem] max-w-7xl space-y-5 px-4 pb-20 sm:px-8">
        <Stepper steps={steps} />
        <section aria-labelledby={modelHeadingId} className={`${card} rise`}>
          <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-4 border-b border-slate-100 px-6 py-5">
            <div className="flex items-start gap-3">
              <span className={iconTile}><Box className="size-[18px]" aria-hidden /></span>
              <div>
                <h2 id={modelHeadingId} className="text-lg font-semibold text-slate-900">Choose a semantic model</h2>
                <p className="mt-0.5 text-sm text-slate-500">Only the workspaces and models your own account can open are listed.</p>
              </div>
            </div>
            <SignInBar configured={authSettings === undefined ? undefined : !!authSettings} account={account} restoring={session.restoring || (authSettings === undefined && !!busy)} signingIn={session.signingIn} problem={session.problem} expired={session.expired}
              hint={signInHint} disabled={!!busy} onSignIn={() => void session.signIn()} />
          </div>
          <div className="space-y-5 px-6 py-5">
            {showPickers ? (
              <>
                {loaders && !!authSettings && <ModelPickers accountId={account?.id} pending={session.restoring || session.signingIn} selection={selection} disabled={!!busy} loaders={loaders} onChange={(next) => { setSelection(next); setError(''); }} />}
                <div className="flex flex-wrap items-center gap-3">
                  <button type="button" className={primary} disabled={!client || !account || !!busy || !modelUrl} onClick={() => void loadModel()}>Load model<ArrowRight className="size-4" aria-hidden /></button>
                  {staleInputs && <button type="button" className={button} disabled={!!busy} onClick={() => { setChanging(false); setSelection({}); }}>Keep current model</button>}
                  {run && <p className="inline-flex items-center gap-2 text-sm text-slate-600"><CircleCheck className="size-4 text-emerald-600" aria-hidden />Loaded: <strong className="font-semibold text-slate-900">{run.displayName}</strong></p>}
                </div>
                {staleInputs && <p className={callout.info}><Info className="mt-0.5 size-4 shrink-0" aria-hidden />{modelUrl ? 'Inputs changed. Load model again to start a review with these settings.' : 'Choose a workspace and a semantic model, then load it to start a new review.'}</p>}
                {!run && resumable && (
                  <div role="group" aria-label="Last review" className="flex flex-wrap items-center gap-3 rounded-xl border border-slate-200 bg-slate-50/80 px-4 py-3 text-sm">
                    <span className="grid size-8 place-items-center rounded-lg bg-white text-slate-500 ring-1 ring-inset ring-slate-200"><History className="size-4" aria-hidden /></span>
                    <p className="min-w-0 flex-1 text-slate-600">Last review: <strong className="font-semibold text-slate-900">{resumable.displayName}</strong>{startedOn(resumable.createdAt)}</p>
                    <button type="button" className={button} disabled={!!busy} onClick={() => void resumeReview()}>Resume last review</button>
                  </div>
                )}
              </>
            ) : (
              <div className="flex flex-wrap items-center gap-3 rounded-xl border border-emerald-200 bg-emerald-50/70 px-4 py-3">
                <CircleCheck className="size-5 shrink-0 text-emerald-600" aria-hidden />
                <p className="min-w-0 flex-1 text-sm text-slate-600">Loaded: <strong className="font-semibold text-slate-900">{run?.displayName}</strong></p>
                <button type="button" className={button} disabled={!!busy} onClick={() => setChanging(true)}>Change model</button>
              </div>
            )}
          </div>
        </section>
        {error && !detail && (
          <div role="alert" className={`${callout.error} whitespace-pre-wrap`}>
            <CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
            <span className="min-w-0 flex-1">{error}</span>
            {error.includes(SESSION_ENDED) && <button type="button" className={button} onClick={reconnectAndResume}><RotateCw className="size-4" aria-hidden />Reconnect and resume</button>}
          </div>
        )}
        {reconnected && !error && <p className={callout.info}><Info className="mt-0.5 size-4 shrink-0" aria-hidden />Your Fabric session was reconnected and this review was restored where it stopped.</p>}
        <section aria-label="Run the checks" className={`${card} rise space-y-4 p-5 sm:p-6`}>
          <div className="flex flex-wrap items-center gap-2.5">
            <button type="button" className={primary} disabled={!canRun} onClick={() => void runItems(sections.flatMap((section) => section.items.map((item) => item.id)))}><Play className="size-4" aria-hidden />Run full checklist</button>
            <button type="button" className={button} disabled={!canRun || !selected.size} onClick={() => void runItems([...selected])}><ListChecks className="size-4" aria-hidden />Run selected</button>
            {!!assessed.length && !!missing.length && <button type="button" className={button} disabled={!canRun} onClick={() => void runItems(missing)}>Resume remaining checks</button>}
            {!!failed.length && <button type="button" className={button} disabled={!canRun} onClick={() => void runItems(failed)}><RotateCw className="size-4" aria-hidden />Retry failed checks</button>}
            {!!total && !missing.length && run?.status !== 'complete' && <button type="button" className={button} disabled={!foundryReady || !!busy || staleInputs} onClick={() => void generateSummary()}><Sparkles className="size-4" aria-hidden />Generate summary</button>}
            {running && <button type="button" className={stop} onClick={() => { stopRequested.current = true; }}><Square className="size-3.5" aria-hidden />Stop after current batch</button>}
            <button type="button" className={button} disabled={!results.length || !!busy} onClick={() => void openReport()}><FileText className="size-4" aria-hidden />Open full report</button>
            <span className="grow" />
            <button type="button" className={quiet} disabled={!!busy} onClick={() => {
              setBusy('Loading app...');
              setError('');
              setNotice('');
              setReload((value) => value + 1);
            }}><RotateCw className="size-4" aria-hidden />Reload app</button>
          </div>
          <div role="status" aria-live="polite" className="flex items-center gap-2 text-sm text-slate-600">
            {!!busy && <LoaderCircle className="size-4 shrink-0 animate-spin text-primary" aria-hidden />}
            {busy || notice || (error ? 'The last operation did not complete.' : run?.status === 'complete' ? 'Done. Open a finding or the full report.' : run ? 'Ready.' : 'Choose a semantic model above to get started.')}
          </div>
          {!!run && !!authSettings && !account && <p className={callout.info}><Info className="mt-0.5 size-4 shrink-0" aria-hidden />Finish the Microsoft sign-in above to run checks with your own access.</p>}
          <div className="space-y-3 border-t border-slate-100 pt-4">
            <div className="flex items-baseline justify-between gap-3">
              <span className="text-sm font-semibold text-slate-900">{assessed.length} / {total} checks assessed</span>
              <span className="text-xs font-medium tabular-nums text-slate-500" aria-hidden>{percent}%</span>
            </div>
            <progress aria-label="Checklist progress" className="sr-only" value={assessed.length} max={total || 1} />
            <div className="flex h-2.5 overflow-hidden rounded-full bg-slate-200/80" aria-hidden>
              {STATUSES.filter((status) => countOf(status) > 0).map((status) => (
                <div key={status} className={`${toneOf(status).bar} transition-[width] duration-500`} style={{ width: `${(countOf(status) / (total || 1)) * 100}%` }} />
              ))}
            </div>
            <div className="flex flex-wrap gap-2">
              {STATUSES.filter((status) => status !== 'manual' || countOf(status) > 0).map((status) => (
                <span className="inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700" key={status}>
                  <span className={`size-2 rounded-full ${toneOf(status).dot}`} aria-hidden />
                  {toneOf(status).label}: {countOf(status)}
                </span>
              ))}
            </div>
          </div>
        </section>
        <SectionNav sections={sections} results={results} />
        {approval && !!results.length && <RemediationSummary approval={approval} />}
        {sections.map((section) => (
          <CheckSection key={section.id} section={section} results={results} selected={selected} signoffs={signoffs} unverified={unverifiedIds} pending={pendingSignoffs}
            busy={!!busy} staleInputs={staleInputs} canRun={canRun}
            onSelect={(itemId, on) => setSelected((previous) => {
              const next = new Set(previous);
              if (on) next.add(itemId); else next.delete(itemId);
              return next;
            })}
            onOpen={(item) => void openDetails(item)} onRun={(ids) => void runItems(ids)} onSignoff={toggleSignoff} />
        ))}
        {run && approval && !!results.length && (
          <ApprovalPanel approval={approval} modelName={run.displayName} userName={account?.name ?? ''} signedIn={!!account} disabled={!!busy || staleInputs}
            extraPermissions={authSettings?.approvalScopes.map((scope) => scope.split('/').pop() ?? scope) ?? []}
            itemText={(itemId) => sections.flatMap((section) => section.items).find((item) => item.id === itemId)?.text ?? itemId}
            onApply={applyApproval} />
        )}
      </div>
      {detail && (
        <>
          <div aria-hidden className="fixed inset-0 z-20 bg-slate-950/35 backdrop-blur-[2px]" onClick={() => { if (!busy) { setDetail(undefined); setFix(undefined); } }} />
          <aside role="dialog" aria-modal="true" aria-label="Finding details" className="rise fixed inset-y-0 right-0 z-30 flex w-full max-w-3xl flex-col bg-white shadow-2xl ring-1 ring-slate-900/10">
            <div className="flex items-start gap-4 border-b border-slate-100 bg-slate-50/70 px-6 py-4">
              <div className="min-w-0 flex-1 space-y-2">
                <div className="flex flex-wrap items-center gap-2">
                  {detailFinding && <StatusBadge status={detailFinding.status} />}
                  {detail.item.critical && <span className="inline-flex items-center rounded-md bg-rose-50 px-1.5 py-0.5 text-[11px] font-semibold uppercase tracking-wide text-rose-700 ring-1 ring-inset ring-rose-200">Critical check</span>}
                </div>
                <h2 className="text-lg font-semibold leading-snug text-slate-900">{checkTitle(detail.item.text)}</h2>
              </div>
              <button type="button" className={button} disabled={!!busy} onClick={() => { setDetail(undefined); setFix(undefined); }}><X className="size-4" aria-hidden />Close details</button>
            </div>
            <div className="min-h-0 flex-1 overflow-auto px-6 py-5">
              <div className="finding-details" dangerouslySetInnerHTML={{ __html: detail.html }} />
              {detailFinding?.fixable && <button type="button" className={`${primary} my-5`} disabled={!!busy || !foundryReady || staleInputs} onClick={() => void previewFix()}><Sparkles className="size-4" aria-hidden />Preview fix</button>}
              {error && <p role="alert" className={`${callout.error} my-4`}><CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />{error}</p>}
              {busy && <p role="status" className="my-4 flex items-center gap-2 text-sm text-slate-600"><LoaderCircle className="size-4 shrink-0 animate-spin text-primary" aria-hidden />{busy}</p>}
              {fix && <section aria-label="Proposed fix" className="space-y-3 rounded-2xl border border-slate-200 bg-slate-50/60 p-4">
                <h3 className="font-semibold text-slate-900">{fix.summary || fix.noFix}</h3>
                <ul className="list-disc space-y-1 pl-5 text-sm text-amber-900">{fix.warnings.map((warning) => <li key={warning}>{warning}</li>)}</ul>
                <p className={`${callout.info} text-sm`}><Info className="mt-0.5 size-4 shrink-0" aria-hidden />This is a proposal on a copy. Nothing is written to the semantic model.</p>
                <div className="overflow-auto" dangerouslySetInnerHTML={{ __html: fix.html }} />
                {!!fix.patch && <div className="flex flex-wrap gap-3 pt-1">
                  <button type="button" className={button} onClick={() => download(fix.patch, 'text/plain', 'model-fix.patch')}><Download className="size-4" aria-hidden />Download .patch</button>
                  <button type="button" className={button} onClick={() => download(Uint8Array.from(atob(fix.zip), (char) => char.charCodeAt(0)), 'application/zip', 'model-definition-copy.zip')}><Download className="size-4" aria-hidden />Download model copy ZIP</button>
                </div>}
              </section>}
            </div>
          </aside>
        </>
      )}
      {report && <section role="dialog" aria-modal="true" aria-label="Full readiness report" className="rise fixed inset-0 z-40 flex flex-col bg-slate-100 p-4 sm:p-6">
        <div className="mb-3 flex flex-wrap items-center gap-2.5">
          <button type="button" className={button} onClick={() => setReport(undefined)}><X className="size-4" aria-hidden />Close report</button>
          <button type="button" className={button} onClick={() => download(report.markdown, 'text/markdown', 'readiness-report.md')}><Download className="size-4" aria-hidden />Download Markdown</button>
          <button type="button" className={button} onClick={() => download(report.html, 'text/html', 'readiness-report.html')}><Download className="size-4" aria-hidden />Download HTML</button>
        </div>
        <iframe title="Full readiness report" className="min-h-0 flex-1 rounded-xl border border-slate-200 bg-white shadow-sm" srcDoc={report.html} sandbox="" />
      </section>}
    </main>
  );
}

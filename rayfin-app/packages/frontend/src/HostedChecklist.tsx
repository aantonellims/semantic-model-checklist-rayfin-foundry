import { ArrowRight, Box, CircleAlert, CircleCheck, Download, FileText, History, Info, ListChecks, LoaderCircle, PenLine, Play, RotateCw, Save, Sparkles, Square, X } from 'lucide-react';
import { useCallback, useEffect, useEffectEvent, useId, useMemo, useRef, useState } from 'react';
import { createUserAuth, type AuthSettings, type UserAuth } from '@/auth';
import { ApprovalPanel, type ApprovalMethod } from '@/ApprovalPanel';
import { CAPACITY_LIMIT_TEXT, CAPACITY_PROBE_TIMEOUT_MS, CapacityLimitError, capacityProbeFrom, isCapacityLimit, type CapacityProbe } from '@/capacity';
import { CategoryScores } from '@/CategoryScores';
import { CheckSection } from '@/CheckSection';
import { DraftCard } from '@/DraftCard';
import EvaluatePage from '@/EvaluatePage';
import { FixPreview } from '@/FixPreview';
import { Hero } from '@/Hero';
import ImprovePage from '@/ImprovePage';
import { LeavePageDialog } from '@/LeavePageDialog';
import { getRayfinClient } from '@/lib/rayfin-client';
import { NextSteps } from '@/NextSteps';
import { NoDataNotice } from '@/NoDataNotice';
import { PageNotices, PageTabPanel, PageTabs } from '@/PageTabs';
import type { Page, PageProps } from '@/page-contracts';
import { forgetPendingSave, pendingSavesFor, realVerdictIds, rememberPendingSave, type PendingSave } from '@/pending-saves';
import { isOutOfDateCheck } from '@/improve-data';
import { ModelPickers, SignInBar, type ListLoaders } from '@/Pickers';
import { ReadinessCard } from '@/ReadinessCard';
import { RemediationSummary } from '@/Remediation';
import { RouteBadge } from '@/RouteBadge';
import { RunOptions } from '@/RunOptions';
import { readWithRetry, saveHandedBack, seconds, type SaveOutcome } from '@/save-handed-back';
import { SectionNav } from '@/SectionNav';
import {
  ACTIONABLE, approvalFrom, authSettingsFrom, carryEvaluation, checkTitle, dataAgentUrlOf, dataStateFrom, earlierRunsFrom, EVERY_KIND, fixFrom, functionOutput, healthFrom, holdsNoData, keptAfterFailedRerun, lastRunFailed, listingFrom, message, modelUrlOf,
  NEEDS_QUESTIONS, notRunForNoData, object, runFrom, scopeFrom, sectionsFrom, signoffsFrom, STATUSES, string, tierOf, TIERS, validateResults,
  type Approval, type DataState, type Decision, type Finding, type Fix, type FoundryHealth, type Item, type ReviewScope, type Run, type Section, type Selection, type SettingKey, type Signoff, type Signoffs, type Tier,
} from '@/review-data';
import { mergeFindings, PARALLEL_KEY, parallelFrom, planSteps, REUSE_KEY, reuseFrom, runSteps, storedParallel, type StepTask } from '@/review-schedule';
import { forgetInterruptedReview, isSessionLost, isStepLost, LOST_STEP_PAUSE_MS, LostStepError, peekInterruptedReview, READ_TIMEOUT_MS, recoveryTiming, reloadApp, rememberInterruptedReview, renewSessionBeforeLongCall, SESSION_ENDED, UnsavedVerdictsError } from '@/session-recovery';
import { didNotAnswer, SLOW_DATABASE } from '@/slow-database';
import { StatusBadge } from '@/status';
import { ROUTE_TONES, toneOf } from '@/status-tones';
import { Stepper, type Step } from '@/Stepper';
import { TierBadge } from '@/TierBadge';
import { addUsage, noUsage, usageFrom, usageText, type TokenUsage } from '@/token-usage';
import { button, callout, card, iconTile, primary, quiet, stop } from '@/ui';
import { useUserSession } from '@/use-user-session';

type Client = Awaited<ReturnType<typeof getRayfinClient>>;

// One shared object, so "nothing chosen" is the same value on every render.
const NOTHING_CHOSEN: Selection = {};

/** The check that reads the definitions of the workspace's reports to find report-level measures. */
const REPORT_SCAN_ITEM = 'i14';

/** Room kept above the tabs when the page scrolls back to them. */
const TABS_MARGIN_ABOVE = 16;

/** What a page that says it is busy without saying with what is taken to be doing, and the most of a sentence that is kept. */
const GENERIC_WORK = 'Work on this page is still running.';
const MAX_REASON_LENGTH = 300;

/** What a page that asked to be left should do once the Review page is showing: open a finding's details, or run checks again. */
type Follow = { open: string } | { rerun: string[] };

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

/** What the browser kept of whether the quick checks go on in one conversation (a browser that keeps nothing gives off). */
function storedReuse(): boolean {
  try {
    return reuseFrom(localStorage.getItem(REUSE_KEY));
  } catch {
    return false;
  }
}

/** What the page says at the end of a run that went on with fewer steps at the same time than it was asked to, because the model deployment ran out of capacity. */
const slowedText = (from: number, to: number) => `The model deployment ran out of capacity for a moment, so the checks ran ${to === 1 ? 'one step' : `${to} steps`} at a time instead of ${from}. To run more at the same time, raise the capacity of the model deployment (see Model quota in the README).`;

/** How long the page waits for the one reading of the review that it makes when a run that went several steps at a time ends without its usual final reading. */
const RECONCILE_TIMEOUT_MS = 20_000;

export default function HostedChecklist({ signInHint }: { signInHint?: string }) {
  const [client, setClient] = useState<Client>();
  const [sections, setSections] = useState<Section[]>([]);
  const [run, setRun] = useState<Run>();
  const [resumable, setResumable] = useState<Run>();
  /** The newest review of each other model that has results, to resume one of them instead of the last (the server sends none for an older server). */
  const [earlier, setEarlier] = useState<Run[]>([]);
  const [results, setResults] = useState<Finding[]>([]);
  const [signoffs, setSignoffs] = useState<Signoffs>({});
  const [approval, setApproval] = useState<Approval>();
  const [health, setHealth] = useState<FoundryHealth>();
  const [authSettings, setAuthSettings] = useState<AuthSettings | null>();
  const [userAuth, setUserAuth] = useState<UserAuth>();
  const [changing, setChanging] = useState(false);
  const [loaded, setLoaded] = useState<{ modelUrl: string; dataAgentUrl: string }>();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  // Which kinds of check the review runs (the server keeps it with the review), and how many steps the page runs at the same time (the browser keeps it).
  const [scope, setScope] = useState<ReviewScope>(EVERY_KIND);
  const [parallel, setParallel] = useState(storedParallel);
  const [reuse, setReuse] = useState(storedReuse);
  const [busy, setBusy] = useState('Loading app...');
  const [error, setError] = useState('');
  const [detail, setDetail] = useState<{ item: Item; html: string }>();
  const [fix, setFix] = useState<Fix>();
  const [report, setReport] = useState<{ html: string; markdown: string }>();
  const [questionsReady, setQuestionsReady] = useState(false);
  // Whether the model held data when the server last asked, for the review it was said about (see NoDataNotice).
  const [dataState, setDataState] = useState<{ runId: string; value?: DataState }>();
  const [reload, setReload] = useState(0);
  const [running, setRunning] = useState(false);
  const [notice, setNotice] = useState('');
  // What the model deployment counted for the last run of the checks, which belongs to the review it was run on.
  const [spent, setSpent] = useState<{ runId: string; usage: TokenUsage }>();
  // What Fabric's capacity said when the last run began, when it was slow to answer: it belongs to the review it was said about.
  const [capacityNote, setCapacityNote] = useState<{ runId: string; text: string }>();
  const [pendingSignoffs, setPendingSignoffs] = useState<ReadonlySet<string>>(new Set());
  // Results that finished but that the database did not accept are kept in this tab (see pending-saves.ts); each change to them asks for a new render.
  const [, setPendingVersion] = useState(0);
  // The page being shown belongs to the review it was chosen on, so another review always opens on the Review page. Each time the page
  // changes it is a new `instance`: what a page that was left says afterwards (that it is busy, say) is ignored, and the reason a page gave for
  // being busy goes with it.
  // `focus` is a proposal that the Improve page brings into view when it opens: the one a fix preview on the Review page sent the person to.
  const [view, setView] = useState<{ runId: string; page: Page; instance: number; reason?: string; focus?: string }>();
  // The person asked to leave a page that is busy, and has not answered yet.
  const [leaving, setLeaving] = useState<{ next: Page; follow?: Follow; instance: number }>();
  // How many proposals the Improve page said are waiting, for the review it said it about.
  const [proposals, setProposals] = useState<{ runId: string; count: number | null }>();
  const tabsBase = useId();
  const selectedTab = useRef<HTMLButtonElement>(null);
  const shownPage = useRef<Page>('review');
  const drawer = useRef<HTMLElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const leaveOpener = useRef<HTMLElement | null>(null);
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
  const runId = run?.id;
  const shown = runId && view?.runId === runId ? view : undefined;
  const page: Page = shown?.page ?? 'review';
  const instance = shown?.instance ?? 0;
  // What the open page says it is busy with: leaving it asks first. The Review page has none: its checks go on when it is left.
  const reason = page === 'review' ? undefined : shown?.reason;
  const showPage = useCallback((next: Page, focus?: string) => {
    if (!runId) return;
    setView((previous) => ((previous?.runId === runId ? previous.page : 'review') === next ? previous : { runId, page: next, instance: (previous?.instance ?? 0) + 1, ...(focus ? { focus } : {}) }));
  }, [runId]);
  const reportBusy = useCallback((from: number, why: string | null) => {
    const text = typeof why === 'string' ? why.trim().slice(0, MAX_REASON_LENGTH) || GENERIC_WORK : undefined;
    setView((previous) => (previous && previous.instance === from && previous.reason !== text ? { ...previous, reason: text } : previous));
  }, []);
  // One function for each time a page is opened, so that a page that was left cannot speak for the one that replaced it.
  const setPageBusy = useMemo(() => (why: string | null) => reportBusy(instance, why), [instance, reportBusy]);
  const reportProposals = useCallback((count: number | null) => {
    if (runId) setProposals({ runId, count: typeof count === 'number' && Number.isInteger(count) && count >= 0 ? count : null });
  }, [runId]);
  const improveCount = runId && proposals?.runId === runId && proposals.count !== null ? proposals.count : undefined;
  const asking = !!leaving && leaving.instance === instance;
  // When the page that is open goes away, because another page is shown or another review is loaded, what it said about being busy and a
  // question about leaving it go with it.
  useEffect(() => {
    const mounted = instance;
    return () => {
      reportBusy(mounted, null);
      setLeaving((previous) => (previous?.instance === mounted ? undefined : previous));
    };
  }, [instance, runId, reportBusy]);
  // After the page changed, the keyboard focus goes to its tab (the control that was used may be on the page that was just hidden), and the
  // tabs are brought into view when the person had scrolled past them.
  useEffect(() => {
    if (shownPage.current === page) return;
    shownPage.current = page;
    const tab = selectedTab.current;
    if (!tab) return;
    tab.focus({ preventScroll: true });
    const top = tab.getBoundingClientRect().top;
    if (top < 0) window.scrollTo({ top: Math.max(0, top + window.scrollY - TABS_MARGIN_ABOVE), behavior: 'auto' });
  }, [page]);
  // The finding details are a dialog: the keyboard focus goes into them when they open, and back to what opened them when they close
  // (to the Review tab when that control is gone, as when another page asked for the details).
  const detailOpen = !!detail;
  useEffect(() => {
    if (!detailOpen) return;
    drawer.current?.focus();
    const reviewTab = selectedTab.current;
    return () => (opener.current?.isConnected ? opener.current : reviewTab)?.focus();
  }, [detailOpen]);
  // The question about leaving a busy page is a dialog too: when it closes the focus goes back to what asked it (to the tab of the open page
  // when that is gone). When the page was left, the effect above then moves it to the tab of the new page.
  useEffect(() => {
    if (!asking) return;
    const pageTab = selectedTab.current;
    return () => (leaveOpener.current?.isConnected ? leaveOpener.current : pageTab)?.focus();
  }, [asking]);
  // The evaluation gate comes with the approval, which each reply that carries it replaces. A page that changed what the evaluation says (a run
  // finished, its data was deleted, a change made it out of date) asks for the approval to be read again, and so does coming back to the Review
  // page. A read is a background job: nothing is shown while it runs, and when it fails the gate that is shown stays. The reads are numbered: one
  // that is answered after a newer read, or after a reply that replaced the approval, is dropped, and so is an answer for a review that is no
  // longer the open one.
  const gateReads = useRef({ started: 0, applied: 0 });
  const putApproval = useCallback((update: (previous: Approval | undefined) => Approval | undefined) => {
    gateReads.current.applied = gateReads.current.started;
    setApproval(update);
  }, []);
  const readGate = useCallback(async () => {
    if (!client || !runId) return;
    gateReads.current.started += 1;
    const read = gateReads.current.started;
    try {
      const reply = object(functionOutput(await client.functions.approvalState.invoke({ runId }, { timeoutMs: 60_000 })));
      const next = approvalFrom(reply.approval === undefined ? reply : reply.approval);
      if (currentRun.current !== runId || read <= gateReads.current.applied) return;
      gateReads.current.applied = read;
      setApproval((previous) => carryEvaluation(next, previous));
    } catch {
      // The gate that is shown stays. The next read, when the person comes back to the Review page, tries again.
    }
  }, [client, runId]);
  const refreshGate = useCallback(() => { void readGate(); }, [readGate]);
  const cameBackToReview = useEffectEvent(() => { if (account) refreshGate(); });
  const lastView = useRef<{ runId?: string; page: Page }>({ page: 'review' });
  useEffect(() => {
    const before = lastView.current;
    lastView.current = { runId, page };
    if (page === 'review' && before.page !== 'review' && before.runId === runId) cameBackToReview();
  }, [page, runId]);

  const applyReview = useCallback((value: unknown, known?: { results: Finding[]; questionsReady: boolean }) => {
    const state = object(functionOutput(value));
    const next = runFrom(state.run);
    const nextSections = sectionsFrom(state.sections);
    const nextResults = validateResults(state.results, nextSections);
    const nextSignoffs = signoffsFrom(state.signoffs);
    const nextApproval = state.approval === undefined || state.approval === null ? undefined : approvalFrom(state.approval);
    setRun(next);
    setSections(nextSections);
    // Steps that run at the same time are answered in the order they end: `known` holds what the page has made of the answers so far (the newest verdict of each check,
    // and the questions once they exist), never older than any of them.
    setResults(known?.results ?? nextResults);
    setSignoffs(nextSignoffs);
    setScope(scopeFrom(state.scope));
    // The evaluation the page knew about this review stays when the reply does not mention it; another review never inherits it.
    putApproval((previous) => (nextApproval && currentRun.current === next.id ? carryEvaluation(nextApproval, previous) : nextApproval));
    setQuestionsReady(known ? known.questionsReady : state.questionsReady === true);
    setDataState({ runId: next.id, value: dataStateFrom(state.dataState) });
  }, [putApproval]);

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const api = await getRayfinClient();
        const [hosted, checked] = await Promise.allSettled([
          api.functions.getHostedState.invoke(undefined, { timeoutMs: READ_TIMEOUT_MS }),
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
        setEarlier(currentRun.current ? [] : earlierRunsFrom(state.earlier).filter((other) => other.id !== offered?.id));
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

  async function resumeReview(afterLostSession = false, chosen?: Run) {
    const target = chosen ?? resumable;
    if (!client || !target || busy || operation.current) return;
    operation.current = true;
    setError('');
    setNotice('');
    setDetail(undefined);
    setFix(undefined);
    setReport(undefined);
    const restoring = chosen ? `Restoring the review of ${chosen.displayName}...` : 'Restoring your last review...';
    setBusy(restoring);
    try {
      // The review is read again, with waits, when the server does not answer: it only reads, and the database is usually just busy.
      applyReview(await readWithRetry((timeoutMs) => client.functions.reviewState.invoke({ runId: target.id }, { timeoutMs }), undefined, {
        shouldRetry: didNotAnswer,
        onWait: ({ attempt, tries }) => setBusy(`${restoring} The server is slow to answer: trying again (try ${attempt + 1} of ${tries}).`),
      }));
      // A resumed review was not loaded through the pickers in this visit, so changing it starts from an empty choice.
      setResumable(undefined);
      setEarlier([]);
      setLoaded(undefined);
      setChanging(false);
      setSelection({});
      setSelected(new Set());
      if (afterLostSession) {
        carryOn.current = target.id;
        setReconnected(true);
      }
    } catch (failure) {
      // The session is still not back: keep the marker, so the next reconnect restores this review too.
      if (afterLostSession && isSessionLost(failure)) rememberInterruptedReview(target.id);
      setError(didNotAnswer(failure) ? `${message(failure)} ${SLOW_DATABASE}` : message(failure));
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
      setEarlier([]);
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

  /** What the person reads when results that a step finished could not be saved: where they are now, and what to do next. */
  function unsavedText(names: string, kept: string[], outcome: Extract<SaveOutcome, { ok: false }>): string {
    const reason = message(outcome.failure).replace(/[.\s]*$/, '');
    if (outcome.why === 'refused') return `${names} finished, but the server did not accept their results. ${reason}. Everything checked before is saved. Run the remaining checks again with Resume remaining checks.`;
    if (outcome.why === 'session') {
      return kept.length
        ? `${names} finished, but their results could not be saved yet. ${SESSION_ENDED} The results are kept in this tab and are saved first once you reconnect, without running the checks again. Choose Reconnect and resume.`
        : `${names} finished, but their results could not be saved. ${SESSION_ENDED} Everything checked before is saved. Choose Reconnect and resume to run the remaining checks again.`;
    }
    if (!kept.length) return `${names} finished, but their results could not be saved. ${reason}. Everything checked before is saved. Run the remaining checks again with Resume remaining checks.`;
    if (outcome.why === 'stopped') return `Stopped while saving the results of ${names}. They are kept in this tab: choose Save pending results to save them without running the checks again.`;
    // A refused call of the function to its own database reads like an ended session: reconnecting is the way out when it does not go away.
    return message(outcome.failure) === SESSION_ENDED
      ? `${names} finished, but the database did not accept their results yet. ${SESSION_ENDED} They are kept in this tab, so the checks do not run again: choose Reconnect and resume, or Save pending results. Everything checked before is saved.`
      : `${names} finished, but the database did not accept their results yet (${reason}). They are kept in this tab, so the checks do not run again: choose Save pending results to save them. Everything checked before is saved.`;
  }

  /**
   * Saves the results that steps of this review finished and the database did not accept, which this tab kept. It stops at the first that cannot be
   * saved. `saved` are the checks whose results the database has now, `state` is the review as the server read it back (when it could), and
   * `failure` is what stopped the rest, which stays kept.
   */
  async function savePending(id: string, announce: (text: string) => void): Promise<{ saved: string[]; dropped: string[]; state?: Record<string, unknown>; failure?: { names: string; kept: string[]; outcome: Extract<SaveOutcome, { ok: false }> } }> {
    const saved: string[] = [];
    const dropped: string[] = [];
    const api = client;
    if (!api) return { saved, dropped };
    let state: Record<string, unknown> | undefined;
    const finish = () => setPendingVersion((version) => version + 1);
    for (const entry of pendingSavesFor(id)) {
      const names = entry.itemIds.join(', ');
      const outcome = await saveHandedBack((timeoutMs) => api.functions.saveReviewFindings.invoke({ runId: id, payload: entry.payload, seal: entry.seal }, { timeoutMs }), {
        names, announce, stopped: () => stopRequested.current,
      });
      if (outcome.ok) {
        forgetPendingSave(entry.seal);
        saved.push(...entry.itemIds);
        if (Array.isArray(outcome.answer.results)) state = outcome.answer;
      } else if (outcome.why === 'refused') {
        // The server will never take these results: the checks have to run again, and they are still missing from the review.
        forgetPendingSave(entry.seal);
        dropped.push(...entry.itemIds);
      } else {
        finish();
        return { saved, dropped, state, failure: { names, kept: entry.itemIds, outcome } };
      }
    }
    finish();
    return { saved, dropped, state };
  }

  async function savePendingResults() {
    if (!client || !run || busy || operation.current) return;
    operation.current = true;
    setRunning(true);
    stopRequested.current = false;
    setError('');
    setNotice('');
    try {
      const flushed = await savePending(run.id, setBusy);
      if (flushed.saved.length) {
        applyReview(flushed.state ?? object(functionOutput(await readWithRetry((timeoutMs) => client.functions.reviewState.invoke({ runId: run.id }, { timeoutMs })))));
      }
      if (flushed.failure) {
        if (flushed.failure.outcome.why === 'session') rememberInterruptedReview(run.id);
        setError(unsavedText(flushed.failure.names, flushed.failure.kept, flushed.failure.outcome));
      } else if (flushed.dropped.length) {
        setError(`The server did not accept the kept results of ${flushed.dropped.join(', ')}: they do not come from this review, so they were dropped. Run those checks again with Retry failed checks or Resume remaining checks.`);
      } else {
        setNotice(flushed.saved.length ? `Saved the results of ${flushed.saved.join(', ')}.` : 'Nothing was waiting to be saved.');
      }
    } catch (failure) {
      setError(message(failure));
    } finally {
      operation.current = false;
      setRunning(false);
      setBusy('');
    }
  }

  /**
   * Asks the server whether the capacity of the model takes a query that reads nothing. Fabric says so in its own words when it does not, which is the only
   * certain sign that the capacity is what is wrong. It never throws: a probe that cannot be made says nothing about the capacity.
   */
  async function probeCapacity(): Promise<CapacityProbe | undefined> {
    if (!client || !run) return undefined;
    try {
      return capacityProbeFrom(await withToken({}, (userToken) => client.functions.capacityCheck.invoke({ modelUrl: run.modelUrl, userToken }, { timeoutMs: CAPACITY_PROBE_TIMEOUT_MS })));
    } catch {
      return undefined;
    }
  }

  async function runItems(ids: string[], options: { retrying?: boolean } = {}) {
    if (!client || !run || !foundryReady || busy || staleInputs || operation.current || !ids.length || !account) return;
    operation.current = true;
    setRunning(true);
    stopRequested.current = false;
    carryOn.current = undefined;
    setError('');
    setNotice('');
    setCapacityNote(undefined);
    setSpent(undefined);
    setDetail(undefined);
    setFix(undefined);
    setReport(undefined);
    const targets = new Set(ids);
    if (!questionsReady && ids.some((id) => NEEDS_QUESTIONS.test(id))) targets.add('i70');
    // Checks that failed before are retried one per backend step from the start (sharing a step is what starved them) when the person asked to retry
    // failed checks or the run holds nothing else.
    const failedBefore = (itemId: string) => results.some((result) => result.itemId === itemId && lastRunFailed(result));
    const onlyFailed = ids.every(failedBefore);
    const dependent = (item: Item) => NEEDS_QUESTIONS.test(item.id);
    const stopped = () => {
      if (!stopRequested.current) return false;
      setNotice('Stopped after the current batch. Saved findings are available; resume the remaining checks when ready.');
      return true;
    };
    // With several steps at once the answer that comes in last is not always the newest read of the review: however the run ends, the server is asked once more for
    // what it holds, so that the verdicts, the approval, the sign-offs and the questions that the page shows are all of one moment (see the end of this function).
    const merging = parallel > 1;
    let answered = false;
    let reconciled = false;
    // What the steps of this run used of the model deployment, as they report it.
    const used = noUsage();
    try {
      let latest = results;
      let prepared = questionsReady;
      // Checks the recovery of a lost step has already repeated on their own in this run.
      const repeated = new Set<string>();
      // How many steps run at the same time. It is lowered for the rest of the run when the model deployment turns a run away for lack of tokens.
      let atOnce = parallel;
      // A step that fails ends the run, as it does with one step at a time: the steps that are still running start no other call, a retry and a recovery included.
      let failed = false;
      const halted = () => failed || stopped();
      // What the page makes of an answer of the server: the checks it holds, and whether the validation questions exist. With several steps at once the answers
      // come in the order the steps end, so each check keeps the newest verdict and the questions, once they exist, stay.
      const take = (state: Record<string, unknown>) => {
        const reply = validateResults(state.results, sections);
        latest = merging ? mergeFindings(latest, reply) : reply;
        prepared = merging ? prepared || state.questionsReady === true : state.questionsReady === true;
        answered = true;
        applyReview(state, merging ? { results: latest, questionsReady: prepared } : undefined);
      };
      // What each step that is running says it is doing: with one step the page says that, with several it says them all.
      const doing = new Map<string, string>();
      let stepCount = 0;
      let stepsDone = 0;
      const showWork = () => {
        if (!doing.size) return;
        const texts = [...doing.values()];
        // With several steps the section is left out of what each says, so that the line stays short: "i01, i02, i03 · i02 on its own · ...".
        const label = (text: string) => /^Foundry agent (?:re-)?checking .*: (.*?)(?:\.\.\.)?$/.exec(text)?.[1] ?? text.replace(/\.\.\.$/, '');
        setBusy(texts.length === 1 ? texts[0] : `Foundry agents checking ${texts.length} steps at the same time (${stepsDone} of ${stepCount} done): ${texts.map(label).join(' · ')}...`);
      };
      const say = (slot: string, text: string) => {
        doing.set(slot, text);
        showWork();
      };
      // A capacity that refuses requests fails every step that follows, after minutes of work: it is asked first, and the run does not start when it says no.
      // The probe does not use the database, so it answers when the database is what the capacity refuses.
      setBusy('Asking Fabric whether its capacity takes requests...');
      const capacity = await probeCapacity();
      if (capacity?.state === 'limited') throw new CapacityLimitError(`${CAPACITY_LIMIT_TEXT} Nothing was started. When it has recovered, run the checks again.`);
      if (capacity?.state === 'slow') {
        setCapacityNote({ runId: run.id, text: `The Fabric capacity is slow to answer (${seconds(capacity.ms)} for a query that reads nothing), probably because it is close to its limits (or because the model had to be loaded first). The checks go on, but they may take longer than usual, and some may not finish: if so, wait a while and use Retry failed checks.` });
      }
      // Results that an earlier step finished and the database did not accept are saved before anything runs: running those checks again would only repeat work that is done.
      if (pendingSavesFor(run.id).length) {
        const flushed = await savePending(run.id, setBusy);
        if (flushed.saved.length) {
          const state = flushed.state ?? object(functionOutput(await readWithRetry((timeoutMs) => client.functions.reviewState.invoke({ runId: run.id }, { timeoutMs }))));
          take(state);
          for (const itemId of flushed.saved) targets.delete(itemId);
        }
        if (flushed.failure) {
          if (flushed.failure.outcome.why === 'session') rememberInterruptedReview(run.id);
          throw new UnsavedVerdictsError(unsavedText(flushed.failure.names, flushed.failure.kept, flushed.failure.outcome));
        }
      }
      // A step whose database refused its writes hands the verdicts back, signed by the server. The page saves them with its own session, so the checks are not run again:
      // it keeps them in this tab from the moment they arrive, and asks again, with growing waits, while the database does not accept them.
      const settle = async (handed: Record<string, unknown>, batch: Item[], slot: string) => {
        let answer = handed;
        if (handed.unsaved !== undefined) {
          const { payload, seal } = object(handed.unsaved);
          const names = batch.map((item) => item.id).join(', ');
          const keptIds = realVerdictIds(string(payload), batch.map((item) => item.id));
          const entry: PendingSave = { runId: run.id, itemIds: keptIds, payload: string(payload), seal: string(seal), at: Date.now() };
          // Execution errors are not worth keeping (the checks have to run again anyway); a real verdict is the work of an agent.
          if (keptIds.length) {
            rememberPendingSave(entry);
            setPendingVersion((version) => version + 1);
          }
          const outcome = await saveHandedBack((timeoutMs) => client.functions.saveReviewFindings.invoke({ runId: run.id, payload: entry.payload, seal: entry.seal }, { timeoutMs }), {
            names, announce: (text) => say(slot, text), stopped: () => stopRequested.current,
          });
          if (!outcome.ok) {
            // A session that ended is reported as such, and remembered, so that reconnecting carries on with the checks whose results were not saved.
            if (outcome.why === 'session') rememberInterruptedReview(run.id);
            if (outcome.why === 'refused') {
              forgetPendingSave(entry.seal);
              setPendingVersion((version) => version + 1);
            }
            throw new UnsavedVerdictsError(unsavedText(names, keptIds, outcome));
          }
          forgetPendingSave(entry.seal);
          setPendingVersion((version) => version + 1);
          answer = outcome.answer;
        }
        // The results are saved but the server could not read the review back: the page asks for it.
        if (!Array.isArray(answer.results)) return object(functionOutput(await readWithRetry((timeoutMs) => client.functions.reviewState.invoke({ runId: run.id }, { timeoutMs }))));
        return answer;
      };
      // One call per batch, each with a fresh token so long reviews keep working after the first token expires. The quick checks of a first attempt go on in the conversation of
      // the earlier steps of their lane when the person asked for it (`lane` is the number of the place of the step among those that run at the same time, from 1; 0 asks for no
      // conversation to go on in): a retry or a step that is repeated after a silence has a conversation of its own.
      const callStep = async (batch: Item[], slot: string, lane = 0) => {
        // The step is sent with the Rayfin session as it is now and the server cannot renew it: a session that would end during the step is renewed first.
        await renewSessionBeforeLongCall(client.auth);
        // Exporting a definition needs the item read/write permission: that of the Data Agent, and those of the reports that the report-measure check (i14) scans.
        const exportsDefinitions = !!run.dataAgentUrl || batch.some((item) => item.id === REPORT_SCAN_ITEM);
        const answer = object(functionOutput(await withToken({ dataAgent: exportsDefinitions }, (userToken) => client.functions.runReviewItems.invoke({
          runId: run.id, itemIds: batch.map((item) => item.id), userToken, session: reuse ? lane : 0,
        }, { timeoutMs: 245_000 }))));
        // What the step used is counted before anything else is done with its answer: a step whose results are handed back still spent it.
        addUsage(used, usageFrom(answer.usage));
        // The model deployment turned a run of this step away for lack of tokens: the steps that start from now on are fewer at the same time.
        if (typeof answer.throttled === 'number' && answer.throttled > 0 && atOnce > 1) atOnce -= 1;
        // Fabric refused the queries of the step because its capacity is over its limits: no other call is started from now on, while the step still saves what it handed back.
        if (answer.capacityLimited === true) failed = true;
        const response = await settle(answer, batch, slot);
        take(response);
        // Fabric refused the queries of the step because its capacity is over its limits: what the step could not check is an error to run again, and every step that
        // follows would be refused the same way, so the run ends here.
        if (answer.capacityLimited === true) {
          throw new CapacityLimitError(`Fabric refused the queries of ${batch.map((item) => item.id).join(', ')}, so the run stopped there. ${CAPACITY_LIMIT_TEXT} Everything saved so far is kept: when it has recovered, choose Resume remaining checks.`);
        }
      };
      // A step that never answered says nothing about its checks: the server may have saved some of them, or may still be running them (a platform
      // failure ends the request, not the step). Ask it what it kept, wait for the step to finish if it can still be running, then repeat
      // only what is missing, one check per step, and once. A second silence ends the run with a message that says how to carry on.
      // `before` holds the stamp of each check's saved verdict when the step was sent: a verdict the step saved has another one, whatever it said
      // before (a check that is run again already has a verdict, and so may one that failed earlier).
      const recoverLostStep = async (batch: Item[], title: string, startedAt: number, before: Map<string, string | undefined>, slot: string) => {
        const names = batch.map((item) => item.id).join(', ');
        const rowOf = (item: Item) => latest.find((result) => result.itemId === item.id);
        // Without stamps (a server that sends none) a verdict counts as saved by the step once it is not an execution error.
        const saved = (item: Item) => {
          const row = rowOf(item);
          return !!row && (row.updatedAt === undefined ? row.status !== 'error' : row.updatedAt !== before.get(item.id));
        };
        const stillRunning = () => batch.filter((item) => !saved(item));
        const toRepeat = () => batch.filter((item) => {
          const row = rowOf(item);
          return !row || !saved(item) || lastRunFailed(row);
        });
        const elapsed = () => recoveryTiming.now() - startedAt;
        const readSaved = async (timeoutMs = 60_000) => {
          const state = object(functionOutput(await client.functions.reviewState.invoke({ runId: run.id }, { timeoutMs })));
          take(state);
        };
        say(slot, `The server did not answer for ${names}. Checking what it saved...`);
        await new Promise((resolve) => setTimeout(resolve, LOST_STEP_PAUSE_MS));
        // The page could not read what a step that never answered saved. Fabric can say why, for certain, when its capacity is the reason: the probe answers without the database.
        const silence = async (failure: unknown): Promise<Error> => {
          if (isSessionLost(failure)) return failure instanceof Error ? failure : new Error(SESSION_ENDED);
          say(slot, `The server did not answer for ${names}. Asking Fabric whether its capacity is over its limits...`);
          if (isCapacityLimit(failure) || (await probeCapacity())?.state === 'limited') {
            return new CapacityLimitError(`The server did not answer for ${names}, and Fabric says why. ${CAPACITY_LIMIT_TEXT} Everything checked before is saved, and the step may have saved some of its own checks too. When the capacity has recovered, reload the app and choose Resume last review: it shows what was saved.`);
          }
          return new LostStepError(`The server did not answer for ${names}, and the page could not read what it had saved. The database behind this app is probably slow because the Fabric capacity is busy. Everything checked before is saved: wait a minute or two, then reload the app and choose Resume last review to carry on.`);
        };
        try {
          await readSaved();
        } catch (failure) {
          throw await silence(failure);
        }
        let lastReadFailed: unknown;
        while (stillRunning().length && elapsed() < recoveryTiming.stepCeilingMs) {
          say(slot, `The server did not answer for ${names}. Waiting for the step to finish on the server...`);
          await new Promise((resolve) => setTimeout(resolve, Math.min(recoveryTiming.pollMs, recoveryTiming.stepCeilingMs - elapsed())));
          if (halted()) return;
          try {
            await readSaved(Math.min(60_000, Math.max(5_000, recoveryTiming.stepCeilingMs - elapsed())));
            lastReadFailed = undefined;
          } catch (failure) {
            // A session that ended says so now, not after the wait; any other failure is tried again at the next look.
            if (isSessionLost(failure)) throw failure;
            lastReadFailed = failure;
          }
        }
        // Nothing is repeated on what was read before a read that failed: the step may have saved its verdicts since.
        if (lastReadFailed !== undefined) {
          try {
            await readSaved();
          } catch (failure) {
            throw await silence(failure);
          }
        }
        for (const item of toRepeat()) {
          if (halted()) return;
          if (dependent(item) && !prepared) continue;
          say(slot, `Foundry agent checking ${title}: ${item.id} again, on its own, after a step that did not answer...`);
          repeated.add(item.id);
          try {
            await callStep([item], slot);
          } catch (again) {
            if (!isStepLost(again)) throw again;
            const why = (await probeCapacity())?.state === 'limited' ? ` ${CAPACITY_LIMIT_TEXT}` : '';
            throw new LostStepError(`${message(again).replace(/[.\s]*$/, '')}. The server did not answer for ${item.id}, even when it ran on its own.${why} Everything checked so far is saved. Run the remaining checks again with Resume remaining checks (or Run full checklist if nothing has been assessed yet).`);
          }
        }
      };
      const check = async (batch: Item[], title: string, activity: string, slot: string, suffix = '', lane = 0) => {
        say(slot, `${activity} ${title}: ${batch.map((item) => item.id).join(', ')}${suffix}...`);
        const startedAt = recoveryTiming.now();
        const before = new Map(batch.map((item) => [item.id, latest.find((result) => result.itemId === item.id)?.updatedAt]));
        try {
          await callStep(batch, slot, lane);
        } catch (failure) {
          if (!isStepLost(failure)) throw failure;
          await recoverLostStep(batch, title, startedAt, before, slot);
        }
      };
      // One backend step, and the single retry of each check of it that did not finish.
      const runStep = async ({ batch, section, alone }: StepTask, lane: number) => {
        const slot = batch.map((item) => item.id).join('+');
        try {
          if (halted()) return;
          await check(batch, section.title, 'Foundry agent checking', slot, '', !onlyFailed && !options.retrying ? lane : 0);
          // Checks that shared a backend step may have run out of time together: each one that did not finish gets a single retry with a whole step to itself.
          // A check that already had a step to itself gets the same single retry when it does not finish, because a one-off delay of the
          // service can use up a whole step. Not when failed checks are being retried (they already are alone), not i70 (the checks that
          // need its questions are skipped, so it stays an explicit decision), not a check the recovery of a lost step has just repeated,
          // and not a check that was not run because the model holds no data (it needs a refresh, which a retry cannot do).
          if (batch.length < 2 && (alone.has(batch[0].id) || batch[0].id === 'i70' || repeated.has(batch[0].id))) return;
          for (const item of batch.filter((candidate) => latest.some((result) => result.itemId === candidate.id && lastRunFailed(result) && !notRunForNoData(result)))) {
            if (halted()) return;
            if (dependent(item) && !prepared) continue;
            await check([item], section.title, 'Foundry agent re-checking', slot, ' on its own');
          }
        } catch (failure) {
          failed = true;
          throw failure;
        } finally {
          doing.delete(slot);
          stepsDone += 1;
          showWork();
        }
      };
      const steps = planSteps(sections, targets, { failedBefore, retrying: options.retrying === true, onlyFailed, parallel });
      stepCount = steps.length;
      await runSteps(steps, { concurrency: () => atOnce, run: runStep, stopped: () => stopRequested.current, prepared: () => prepared });
      if (stopped()) return;
      const complete = sections.every((section) => section.items.every((item) => latest.some((result) => result.itemId === item.id && result.status !== 'error')));
      if (complete) {
        setBusy('Writing the executive summary...');
        await client.functions.summarizeReview.invoke({ runId: run.id }, { timeoutMs: 180_000 });
      }
      const final = await readWithRetry((timeoutMs) => client.functions.reviewState.invoke({ runId: run.id }, { timeoutMs }));
      // With several steps at once what the server holds now is the one account that cannot be older than another.
      if (merging) latest = validateResults(object(functionOutput(final)).results, sections);
      applyReview(final);
      reconciled = true;
      const slowed = atOnce < parallel ? slowedText(parallel, atOnce) : '';
      const unfinished = latest.filter((result) => result.status === 'error');
      if (unfinished.length && unfinished.every(notRunForNoData)) {
        // Not a failure to retry: nothing went wrong, the model has nothing to judge yet, and the notice above the checks says how to fill it.
        const count = unfinished.length === 1 ? '1 check that judges values was' : `${unfinished.length} checks that judge values were`;
        setNotice(`${slowed ? `${slowed} ` : ''}${count} not run because the model holds no data yet. Refresh it in Fabric, then select Retry failed checks.`);
      } else {
        if (slowed) setNotice(slowed);
        if (unfinished.length) {
          // The checks that did not finish say why in their evidence: when it was the capacity, so does the page, because waiting is the remedy and trying at once is not.
          setError(latest.some((result) => lastRunFailed(result) && isCapacityLimit(result.evidence))
            ? `${CAPACITY_LIMIT_TEXT} Some checks could not finish because of it. Use Retry failed checks once it has recovered; an execution error is not an assessment.`
            : 'Some checks could not finish. Use Retry failed checks; an execution error is not an assessment.');
        }
      }
    } catch (failure) {
      const reason = message(failure);
      if (isSessionLost(failure)) {
        // Everything already checked is saved. Remember the review, so that once the session is back it is restored and carries on.
        rememberInterruptedReview(run.id);
        setError(`${reason} Completed findings have been saved. Choose Reconnect and resume to carry on where it stopped.`);
      } else if (failure instanceof LostStepError || failure instanceof UnsavedVerdictsError || failure instanceof CapacityLimitError) {
        setError(reason);
      } else if (isCapacityLimit(failure)) {
        // Fabric's own words for it, from somewhere the page did not expect them: the review is read again by reloading, as after any call that did not answer.
        setError(`${reason} Everything checked before is saved. When the capacity has recovered, reload the app and choose Resume last review.`);
      } else {
        // A review tied to another sign-in cannot be resumed by reloading; the message already says to load the model again.
        const advice = /load the model again/i.test(reason) ? '' : ' Completed findings have been saved. Reload the app and choose Resume last review to continue.';
        const stated = advice && !/[.!?]\s*$/.test(reason) ? `${reason.trimEnd()}.` : reason;
        setError(`${stated}${advice}`);
      }
    } finally {
      // A run that ended without its final reading (it was stopped, or a step failed) is read once more when steps ran at the same time. It is only a try: the page keeps
      // what it knows when the server does not answer, and the next load of the review reads it again.
      if (merging && answered && !reconciled) {
        try {
          applyReview(await client.functions.reviewState.invoke({ runId: run.id }, { timeoutMs: RECONCILE_TIMEOUT_MS }));
        } catch {
          // See above.
        }
      }
      if (used.input || used.output) setSpent({ runId: run.id, usage: used });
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

  /** Changes which kinds of check the review runs. The server keeps it with the review and answers with the review as it is now. */
  async function changeScope(tiers: Tier[]) {
    if (!client || !run || busy || running || operation.current) return;
    operation.current = true;
    setBusy('Changing the checks to run...');
    setError('');
    setNotice('');
    setDetail(undefined);
    setFix(undefined);
    setReport(undefined);
    try {
      applyReview(await client.functions.setReviewScope.invoke({ runId: run.id, scope: tiers.join(',') }, { timeoutMs: READ_TIMEOUT_MS }));
      setSelected(new Set());
    } catch (failure) {
      setError(message(failure));
    } finally {
      operation.current = false;
      setBusy('');
    }
  }

  /** How many steps to run at the same time is kept in the browser, so that it is the same the next time. */
  function chooseParallel(steps: number) {
    const chosen = parallelFrom(steps);
    setParallel(chosen);
    try {
      localStorage.setItem(PARALLEL_KEY, String(chosen));
    } catch {
      // A browser that keeps nothing keeps the choice for this visit only.
    }
  }

  /** Whether the quick checks go on in one conversation is kept in the browser too. */
  function chooseReuse(on: boolean) {
    setReuse(on);
    try {
      localStorage.setItem(REUSE_KEY, on ? 'on' : 'off');
    } catch {
      // A browser that keeps nothing keeps the choice for this visit only.
    }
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
      applyReview(await client.functions.reviewState.invoke({ runId: run.id }, { timeoutMs: READ_TIMEOUT_MS }));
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
    // The page behind becomes inert as the details open, and the focus has to be read before that.
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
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
    const finding = results.find((result) => result.itemId === detail.item.id);
    setError('');
    setFix(undefined);
    setBusy(finding?.fixable
      ? 'Foundry agent is preparing proposed TMDL edits on a copy. The semantic model will not be modified...'
      : 'Foundry agent is drafting the text for you to paste. Nothing in the semantic model or its settings is changed...');
    try {
      setFix(fixFrom(functionOutput(await client.functions.previewReviewFix.invoke({
        runId: run.id, itemId: detail.item.id,
      }, { timeoutMs: 245_000 }))));
    } catch (failure) {
      setError(message(failure));
    } finally {
      setBusy('');
    }
  }

  // The Review page previews a fix; it is applied or exported on the Improve page only, which opens on the same saved proposal. The details are
  // a dialog of the Review page, so nothing there can be busy and keep the person: the page is shown at once.
  function openInImprove(proposalId: string) {
    setDetail(undefined);
    setFix(undefined);
    showPage('improve', proposalId);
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

  // Decisions are saved one after another so the server's answers arrive in the order they were made; each shows at once and is
  // rolled back if saving fails. An item that is waiting its turn keeps the value the user chose while earlier answers arrive.
  function decide(itemId: string, decision: Decision | 'none') {
    if (!client || !run || unsaved.current.has(itemId)) return;
    const runId = run.id;
    const before = signoffs[itemId];
    const chosen: Signoff = { done: decision !== 'none', decision: decision === 'none' ? before?.decision ?? 'done' : decision, updatedAt: before?.updatedAt ?? '' };
    unsaved.current.set(itemId, chosen);
    setPendingSignoffs(new Set(unsaved.current.keys()));
    setError('');
    setSignoffs((previous) => ({ ...previous, [itemId]: chosen }));
    const settle = () => {
      unsaved.current.delete(itemId);
      setPendingSignoffs(new Set(unsaved.current.keys()));
    };
    signoffQueue.current = signoffQueue.current.then(async () => {
      try {
        const response = object(functionOutput(await client.functions.setItemDecision.invoke({ runId, itemId, decision }, { timeoutMs: 60_000 })));
        const confirmed = signoffsFrom(response.signoffs);
        const gate = approvalFrom(response.approval);
        settle();
        if (currentRun.current !== runId) return;
        setSignoffs({ ...confirmed, ...Object.fromEntries(unsaved.current) });
        putApproval((previous) => carryEvaluation(gate, previous));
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
      const next = approvalFrom(response.approval);
      putApproval((previous) => carryEvaluation(next, previous));
    } finally {
      operation.current = false;
      setBusy('');
    }
  }

  // The acceptance is recorded for the evaluation the person is looking at; the approval is then read again, because the server decides
  // whether it still matches. Errors are left to the approval panel, which shows them next to the button.
  async function acknowledgeEvaluation() {
    if (!client || !run || busy || operation.current) throw new Error('Another operation is still running. Try again when it finishes.');
    const evalRunId = approval?.evaluation?.runId ?? '';
    operation.current = true;
    setBusy('Recording your confirmation...');
    try {
      await withToken({}, (userToken) => client.functions.evalAcknowledge.invoke({ runId: run.id, evalRunId, userToken }, { timeoutMs: 60_000 }));
      let refreshed: Record<string, unknown>;
      try {
        refreshed = object(functionOutput(await client.functions.approvalState.invoke({ runId: run.id }, { timeoutMs: 60_000 })));
      } catch (failure) {
        if (isSessionLost(failure)) throw failure;
        throw new Error(`Your choice was saved, but the approval could not be read again. ${message(failure).replace(/[.\s]*$/, '.')} Try again, or reload the app.`);
      }
      const next = approvalFrom(refreshed.approval === undefined ? refreshed : refreshed.approval);
      putApproval((previous) => carryEvaluation(next, previous));
    } finally {
      operation.current = false;
      setBusy('');
    }
  }

  // A page that says it is busy is only left once the person agreed: what it was asked to do afterwards waits for that answer.
  function goToPage(next: Page, follow?: Follow) {
    if (next !== page && reason) {
      const active = document.activeElement;
      leaveOpener.current = active instanceof HTMLElement && active !== document.body ? active : null;
      setLeaving({ next, follow, instance });
      return;
    }
    showPage(next);
    followUp(follow);
  }
  function followUp(follow?: Follow) {
    if (!follow) return;
    if ('rerun' in follow) {
      void runItems(follow.rerun);
      return;
    }
    const item = sections.flatMap((section) => section.items).find((candidate) => candidate.id === follow.open);
    if (item && results.some((result) => result.itemId === item.id)) void openDetails(item);
  }
  function leavePage() {
    if (!leaving) return;
    setLeaving(undefined);
    showPage(leaving.next);
    followUp(leaving.follow);
  }
  // The pages other than Review reach back into it through these: they open a finding's details, or run checks again after a change.
  function openFinding(itemId: string) {
    if (sections.some((section) => section.items.some((candidate) => candidate.id === itemId))) goToPage('review', { open: itemId });
  }
  function rerunItems(itemIds: string[]) {
    goToPage('review', { rerun: itemIds });
  }
  // The readiness card opens the finding of a showstopper where it stands.
  function openItemById(itemId: string) {
    const item = sections.flatMap((section) => section.items).find((candidate) => candidate.id === itemId);
    if (item && results.some((result) => result.itemId === itemId)) void openDetails(item);
  }

  const total = sections.reduce((count, section) => count + section.items.length, 0);
  // How many checks there are of each kind, the ones the review leaves out included.
  const kindCounts = Object.fromEntries(TIERS.map((tier) => [tier, sections.reduce((count, section) => count + section.items.filter((item) => tierOf(item) === tier).length, 0) + (scope.skipped[tier] ?? 0)])) as Record<Tier, number>;
  const assessed = results.filter((result) => result.status !== 'error');
  const missing = sections.flatMap((section) => section.items.map((item) => item.id)).filter((id) => !assessed.some((result) => result.itemId === id));
  const failed = results.filter((result) => result.status === 'error').map((result) => result.itemId);
  // A check whose latest run did not finish still shows the result of an earlier run, which counts as assessed: the page says so, and offers to run it again.
  const kept = results.filter(keptAfterFailedRerun).map((result) => result.itemId);
  // What Retry failed checks runs: the checks without a result, the ones that kept an earlier result, and the checks that wait for the questions of a failed i70.
  const retryable = [...new Set([...failed, ...kept, ...(failed.includes('i70') ? missing.filter((id) => NEEDS_QUESTIONS.test(id)) : [])])];
  // Results that finished but that the database did not accept: kept in this tab until they are saved. They are read at each render (a few
  // kilobytes at most); changing them asks for a new render.
  const pending = runId ? pendingSavesFor(runId) : [];
  const pendingIds = [...new Set(pending.flatMap((entry) => entry.itemIds))];
  const unverifiedIds = new Set(approval?.unverified.map((entry) => entry.itemId) ?? []);
  // A check that a change from the Improve page made out of date is kept as an error until it runs again: the progress counts it apart, as a check to run
  // again, and not as a check that could not run.
  const outOfDate = results.filter(isOutOfDateCheck).length;
  const countOf = (status: string) => results.filter((result) => result.status === status).length - (status === 'error' ? outOfDate : 0);
  const percent = Math.round((assessed.length / (total || 1)) * 100);
  const everythingAssessed = !!run && total > 0 && !missing.length;
  const remediated = !!approval && (approval.readiness ? approval.readiness.blocking.length === 0 : approval.pendingItems.length === 0);
  const settingsRecorded = !!approval && Object.values(approval.settings).every((setting) => setting.state !== 'not_requested');
  // What the step says: with the readiness, only the showstoppers have to be dealt with; a server that does not report it still counts every item.
  const signoffCaption = !approval || !results.length ? 'After the checks'
    : approval.readiness ? (approval.readiness.blocking.length ? `${approval.readiness.blocking.length} showstopper${approval.readiness.blocking.length === 1 ? '' : 's'} to fix` : 'No showstopper stops you')
      : `${approval.done} of ${approval.actionable} done`;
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
    { title: 'Fix and sign off', caption: signoffCaption, state: !everythingAssessed ? 'todo' : remediated ? 'done' : 'current' },
    { title: 'Approve for Copilot', caption: settingsRecorded ? 'Recorded' : 'The final step', state: !everythingAssessed || !remediated ? 'todo' : settingsRecorded ? 'done' : 'current' },
  ];
  const detailFinding = detail && results.find((result) => result.itemId === detail.item.id);
  // What the Preview button does depends on who can make the change: a definition edit is previewed as a diff, a setting the user configures is drafted.
  const previewLabel = detailFinding?.fixable ? 'Preview fix' : detailFinding?.draftable ? 'Draft it' : undefined;
  const pageProps: PageProps | undefined = client && run ? {
    client, run, sections, results, signedIn: !!account, accountName: account?.name ?? '', foundryReady, shellBusy: !!busy || running,
    withToken, applyReviewState: applyReview, openFinding, rerunItems, goTo: (next) => goToPage(next), setBusy: setPageBusy, refreshGate,
    ...(dataState?.runId === run.id && dataState.value ? { dataState: dataState.value } : {}),
  } : undefined;
  const signInBar = (
    <SignInBar configured={authSettings === undefined ? undefined : !!authSettings} account={account} restoring={session.restoring || (authSettings === undefined && !!busy)} signingIn={session.signingIn} problem={session.problem} expired={session.expired}
      hint={signInHint} disabled={!!busy} onSignIn={() => void session.signIn()} />
  );
  // The sign-in bar sits on the Review page; the other pages show it too when the person has to act on it.
  const signInNeeded = authSettings !== undefined && !session.restoring && (!account || session.expired || !!session.problem);
  return (
    <main className="min-h-screen bg-[#f3f5f9] text-slate-900">
      <Hero health={health} ready={foundryReady} total={total} />
      <div inert={detail || asking ? true : undefined} className="relative z-10 mx-auto -mt-[4.5rem] max-w-7xl space-y-5 px-4 pb-20 sm:px-8">
        <Stepper steps={steps} />
        {pageProps && <PageTabs base={tabsBase} page={page} onSelect={(next) => goToPage(next)} assessed={assessed.length} total={total} evaluation={approval?.evaluation} improveCount={improveCount}
          working={reason ? { page, reason } : undefined} modelName={pageProps.run.displayName} selectedRef={selectedTab} />}
        <PageTabPanel base={tabsBase} page="review" active={page === 'review'} tabbed={!!pageProps} className="space-y-5">
        {/* Down to the closing PageTabPanel is the Review page, as it was; its lines keep their old indentation so that the change stays readable. */}
        <section aria-labelledby={modelHeadingId} className={`${card} rise`}>
          <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-4 border-b border-slate-100 px-6 py-5">
            <div className="flex items-start gap-3">
              <span className={iconTile}><Box className="size-[18px]" aria-hidden /></span>
              <div>
                <h2 id={modelHeadingId} className="text-lg font-semibold text-slate-900">Choose a semantic model</h2>
                <p className="mt-0.5 text-sm text-slate-500">Only the workspaces and models your own account can open are listed.</p>
              </div>
            </div>
            {signInBar}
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
                {!run && earlier.length > 0 && (
                  <div role="group" aria-label="Reviews of other models" className="rounded-xl border border-slate-200 bg-slate-50/80 px-4 py-3 text-sm">
                    <p className="font-medium text-slate-700">{resumable ? 'Reviews of other models' : 'Earlier reviews'}</p>
                    <ul className="mt-2 space-y-2">
                      {earlier.map((entry) => (
                        <li key={entry.id} className="flex flex-wrap items-center gap-3">
                          <p className="min-w-0 flex-1 text-slate-600">
                            <strong className="font-semibold text-slate-900">{entry.displayName}</strong>{startedOn(entry.createdAt)} · {entry.status === 'complete' ? 'every check has a result' : 'partly checked'}
                          </p>
                          <button type="button" className={button} disabled={!!busy} aria-label={`Resume the review of ${entry.displayName}${startedOn(entry.createdAt)}`} onClick={() => void resumeReview(false, entry)}>Resume</button>
                        </li>
                      ))}
                    </ul>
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
        {run && dataState?.runId === run.id && holdsNoData(dataState.value) && dataState.value && (
          <NoDataNotice state={dataState.value} modelName={run.displayName} modelUrl={run.modelUrl} where="review" />
        )}
        {error && !detail && (
          <div role="alert" className={`${callout.error} whitespace-pre-wrap`}>
            <CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
            <span className="min-w-0 flex-1">{error}</span>
            {error.includes(SESSION_ENDED) && <button type="button" className={button} onClick={reconnectAndResume}><RotateCw className="size-4" aria-hidden />Reconnect and resume</button>}
          </div>
        )}
        {reconnected && !error && <p className={callout.info}><Info className="mt-0.5 size-4 shrink-0" aria-hidden />Your Fabric session was reconnected and this review was restored where it stopped.</p>}
        {capacityNote && capacityNote.runId === run?.id && <p className={callout.warn}><CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden /><span>{capacityNote.text}</span></p>}
        <section aria-label="Run the checks" className={`${card} rise space-y-4 p-5 sm:p-6`}>
          <div className="flex flex-wrap items-center gap-2.5">
            <button type="button" className={primary} disabled={!canRun} onClick={() => void runItems(sections.flatMap((section) => section.items.map((item) => item.id)))}><Play className="size-4" aria-hidden />Run full checklist</button>
            <button type="button" className={button} disabled={!canRun || !selected.size} onClick={() => void runItems([...selected])}><ListChecks className="size-4" aria-hidden />Run selected</button>
            {!!assessed.length && !!missing.length && <button type="button" className={button} disabled={!canRun} onClick={() => void runItems(missing)}>Resume remaining checks</button>}
            {!!retryable.length && <button type="button" className={button} disabled={!canRun} onClick={() => void runItems(retryable, { retrying: true })}><RotateCw className="size-4" aria-hidden />Retry failed checks</button>}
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
          {!!run && <RunOptions scope={scope} counts={kindCounts} parallel={parallel} reuse={reuse} disabled={!canRun || running} onScope={(tiers) => void changeScope(tiers)} onParallel={chooseParallel} onReuse={chooseReuse} />}
          <div role="status" aria-live="polite" className="flex items-center gap-2 text-sm text-slate-600">
            {!!busy && <LoaderCircle className="size-4 shrink-0 animate-spin text-primary" aria-hidden />}
            {busy || notice || (error ? 'The last operation did not complete.' : run?.status === 'complete' ? 'Done. Open a finding or the full report.' : run ? 'Ready.' : 'Choose a semantic model above to get started.')}
          </div>
          {!!spent && spent.runId === run?.id && !busy && <p className="text-xs text-slate-500">{usageText(spent.usage)}</p>}
          {!!run && !!authSettings && !account && <p className={callout.info}><Info className="mt-0.5 size-4 shrink-0" aria-hidden />Finish the Microsoft sign-in above to run checks with your own access.</p>}
          {!!pendingIds.length && (
            <div role="group" aria-label="Results waiting to be saved" className={callout.warn}>
              <CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
              <span className="min-w-0 flex-1">
                The results of {pendingIds.join(', ')} are finished but not saved yet: the database did not accept them. They are kept in this browser tab, so the checks do not run again.
              </span>
              <button type="button" className={button} disabled={!!busy || running || !client} onClick={() => void savePendingResults()}><Save className="size-4" aria-hidden />Save pending results</button>
            </div>
          )}
          {!!kept.length && (
            <p className={callout.warn}>
              <CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
              <span>
                {kept.length === 1 ? '1 check' : `${kept.length} checks`} did not finish when run again, so {kept.length === 1 ? 'it keeps' : 'they keep'} the result of the earlier run on this model: {kept.join(', ')}.
                {' '}Use Retry failed checks to run {kept.length === 1 ? 'it' : 'them'} again.
              </span>
            </p>
          )}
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
              {!!outOfDate && (
                <span className="inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700">
                  <span className="size-2 rounded-full bg-slate-400" aria-hidden />
                  to run again: {outOfDate}
                </span>
              )}
            </div>
          </div>
        </section>
        {approval?.readiness && !!results.length && (
          <ReadinessCard readiness={approval.readiness} sections={sections} onOpenItem={openItemById} onOpenEvaluate={() => showPage('evaluate')} />
        )}
        {approval?.readiness?.impact && !!results.length && <CategoryScores sections={sections} results={results} impact={approval.readiness.impact} />}
        {everythingAssessed && <NextSteps onImprove={() => showPage('improve')} onEvaluate={() => showPage('evaluate')} />}
        <SectionNav sections={sections} results={results} />
        {approval && !!results.length && <RemediationSummary approval={approval} results={results} />}
        {sections.map((section) => (
          <CheckSection key={section.id} section={section} results={results} selected={selected} signoffs={signoffs} unverified={unverifiedIds} pending={pendingSignoffs}
            busy={!!busy} staleInputs={staleInputs} canRun={canRun} impact={approval?.readiness?.impact}
            onSelect={(itemId, on) => setSelected((previous) => {
              const next = new Set(previous);
              if (on) next.add(itemId); else next.delete(itemId);
              return next;
            })}
            onOpen={(item) => void openDetails(item)} onRun={(ids) => void runItems(ids)} onSignoff={decide} />
        ))}
        {run && approval && !!results.length && (
          <ApprovalPanel approval={approval} modelName={run.displayName} userName={account?.name ?? ''} signedIn={!!account} disabled={!!busy || staleInputs}
            extraPermissions={authSettings?.approvalScopes.map((scope) => scope.split('/').pop() ?? scope) ?? []}
            itemText={(itemId) => checkTitle(sections.flatMap((section) => section.items).find((item) => item.id === itemId)?.text ?? itemId)}
            onApply={applyApproval} onAcknowledgeEvaluation={acknowledgeEvaluation} onOpenEvaluate={() => showPage('evaluate')} onReconnect={reconnectAndResume} />
        )}
        </PageTabPanel>
        {pageProps && page !== 'review' && (
          <PageNotices busy={busy} error={error} signIn={signInNeeded ? signInBar : undefined} onShowReview={() => goToPage('review')} onReconnect={reconnectAndResume} />
        )}
        {pageProps && (
          <>
            <PageTabPanel base={tabsBase} page="improve" active={page === 'improve'}>
              {page === 'improve' && <ImprovePage key={pageProps.run.id} {...pageProps} reportCount={reportProposals} focusProposal={shown?.focus} />}
            </PageTabPanel>
            <PageTabPanel base={tabsBase} page="evaluate" active={page === 'evaluate'}>
              {page === 'evaluate' && <EvaluatePage key={pageProps.run.id} {...pageProps} />}
            </PageTabPanel>
          </>
        )}
      </div>
      {asking && <LeavePageDialog reason={reason} onStay={() => setLeaving(undefined)} onLeave={leavePage} />}
      {detail && (
        <>
          <div aria-hidden className="fixed inset-0 z-20 bg-slate-950/35 backdrop-blur-[2px]" onClick={() => { if (!busy) { setDetail(undefined); setFix(undefined); } }} />
          <aside ref={drawer} tabIndex={-1} role="dialog" aria-modal="true" aria-label="Finding details" className="rise fixed inset-y-0 right-0 z-30 flex w-full max-w-3xl flex-col bg-white shadow-2xl ring-1 ring-slate-900/10 outline-none"
            onKeyDown={(event) => { if (event.key === 'Escape' && !busy) { event.stopPropagation(); setDetail(undefined); setFix(undefined); } }}>
            <div className="flex items-start gap-4 border-b border-slate-100 bg-slate-50/70 px-6 py-4">
              <div className="min-w-0 flex-1 space-y-2">
                <div className="flex flex-wrap items-center gap-2">
                  {detailFinding && <StatusBadge status={detailFinding.status} />}
                  {detailFinding?.route && ACTIONABLE.includes(detailFinding.status) && <RouteBadge route={detailFinding.route} />}
                  <TierBadge tier={tierOf(detail.item)} recommended={!!detail.item.recommended} />
                </div>
                <h2 className="text-lg font-semibold leading-snug text-slate-900">{checkTitle(detail.item.text)}</h2>
                {tierOf(detail.item) === 'showstopper' && <p className="text-sm text-slate-600">{approval?.readiness?.showstoppers.find((entry) => entry.itemId === detail.item.id)?.why ?? 'The checklist marks this check as critical.'}</p>}
                {tierOf(detail.item) === 'important' && !!detail.item.recommended && <p className="text-sm text-slate-600">{detail.item.recommended}</p>}
                {detailFinding?.route && ACTIONABLE.includes(detailFinding.status) && <p className="text-sm text-slate-600">{ROUTE_TONES[detailFinding.route].hint}</p>}
              </div>
              <button type="button" className={button} disabled={!!busy} onClick={() => { setDetail(undefined); setFix(undefined); }}><X className="size-4" aria-hidden />Close details</button>
            </div>
            <div className="min-h-0 flex-1 overflow-auto overscroll-contain px-6 py-5">
              <div className="finding-details" dangerouslySetInnerHTML={{ __html: detail.html }} />
              {previewLabel && <button type="button" className={`${primary} my-5`} disabled={!!busy || !foundryReady || staleInputs} onClick={() => void previewFix()}>{detailFinding?.fixable ? <Sparkles className="size-4" aria-hidden /> : <PenLine className="size-4" aria-hidden />}{previewLabel}</button>}
              {error && <p role="alert" className={`${callout.error} my-4`}><CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />{error}</p>}
              {busy && <p role="status" className="my-4 flex items-center gap-2 text-sm text-slate-600"><LoaderCircle className="size-4 shrink-0 animate-spin text-primary" aria-hidden />{busy}</p>}
              {fix?.draft && <DraftCard draft={fix.draft} settingsUrl={approval?.settingsUrl ?? ''} dataAgentUrl={run?.dataAgentUrl ?? ''} />}
              {fix && !fix.draft && <FixPreview fix={fix} disabled={!!busy} onOpenInImprove={openInImprove} />}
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

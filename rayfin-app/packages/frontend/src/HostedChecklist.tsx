import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createUserAuth, type AuthSettings, type UserAuth } from '@/auth';
import { ApprovalPanel, type ApprovalMethod } from '@/ApprovalPanel';
import { getRayfinClient } from '@/lib/rayfin-client';
import { ModelPickers, SignInBar, type ListLoaders } from '@/Pickers';
import { RemediationSummary, SignoffCell } from '@/Remediation';
import {
  approvalFrom, array, authSettingsFrom, dataAgentUrlOf, functionOutput, healthFrom, listingFrom, message, modelUrlOf, object, runFrom,
  sectionsFrom, signoffsFrom, string, validateResults,
  type Approval, type Finding, type Fix, type FoundryHealth, type Item, type Run, type Section, type Selection, type SettingKey, type Signoff, type Signoffs,
} from '@/review-data';
import { button, primary } from '@/ui';
import { useUserSession } from '@/use-user-session';

type Client = Awaited<ReturnType<typeof getRayfinClient>>;

// One shared object, so "nothing chosen" is the same value on every render.
const NOTHING_CHOSEN: Selection = {};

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
  const operation = useRef(false);
  const stopRequested = useRef(false);
  const authCache = useRef(new Map<string, UserAuth>());
  const unsaved = useRef(new Map<string, Signoff>());
  const signoffQueue = useRef<Promise<void>>(Promise.resolve());
  const currentRun = useRef<string | undefined>(undefined);
  const session = useUserSession(userAuth, authSettings, signInHint);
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
        setResumable(previous && !['preparing', 'error'].includes(previous.status) && !currentRun.current ? previous : undefined);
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

  async function resumeReview() {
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
    } catch (failure) {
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
      // One call per batch, each with a fresh token so long reviews keep working after the first token expires.
      const check = async (batch: Item[], title: string, activity: string, suffix = '') => {
        setBusy(`${activity} ${title}: ${batch.map((item) => item.id).join(', ')}${suffix}...`);
        const response = object(functionOutput(await withToken({ dataAgent: !!run.dataAgentUrl }, (userToken) => client.functions.runReviewItems.invoke({
          runId: run.id, itemIds: batch.map((item) => item.id), userToken,
        }, { timeoutMs: 245_000 }))));
        latest = validateResults(response.results, sections);
        prepared = response.questionsReady === true;
        applyReview(response);
      };
      for (const section of sections) {
        const items = section.items.filter((item) => targets.has(item.id));
        const preparation = items.filter((item) => item.id === 'i70');
        const remaining = items.filter((item) => item.id !== 'i70');
        const batches = preparation.length ? [preparation] : [];
        for (let offset = 0; offset < remaining.length; offset += batchSize) batches.push(remaining.slice(offset, offset + batchSize));
        for (const batch of batches) {
          if (stopped()) return;
          if (batch.some(dependent) && !prepared) continue;
          await check(batch, section.title, 'Foundry agent checking');
          // Checks that shared a backend step may have run out of time together: each one that failed gets a single retry with a whole step to itself.
          if (batch.length < 2) continue;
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
      if (latest.some((result) => result.status === 'error')) setError('Some checks could not finish. Use Retry failed checks; execution errors are not manual assessments.');
    } catch (failure) {
      const reason = message(failure);
      // A review tied to another sign-in cannot be resumed by reloading; the message already says to load the model again.
      const advice = /load the model again/i.test(reason) ? '' : ' Completed findings have been saved. Reload the app and choose Resume last review to continue.';
      setError(`${reason}${advice}`);
    } finally {
      operation.current = false;
      setRunning(false);
      setBusy('');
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
  return (
    <main className="min-h-screen bg-slate-50 text-slate-900">
      <header className="bg-slate-900 px-6 py-4 text-white">
        <h1 className="text-xl font-semibold">Semantic Model Checklist Agent</h1>
      </header>
      <div className="mx-auto max-w-7xl space-y-5 p-6">
        <p className="text-sm text-slate-600">Hosted entirely in Fabric. The checks run on Microsoft Foundry agents with your own Microsoft sign-in, so you can only choose workspaces and semantic models you already have access to. Checks are read-only; the optional final approval changes nothing until you confirm it.</p>
        <section aria-label="Microsoft Foundry agents" className="rounded border bg-white p-4">
          {foundryReady
            ? <p>Microsoft Foundry agents ready{health?.model ? ` · model ${health.model}` : ''} · {health?.agents.length} agents.</p>
            : <p role={health ? 'alert' : 'status'} className="text-destructive">{health ? `Microsoft Foundry agents are not ready. ${health.message}` : 'Checking Microsoft Foundry agents...'}</p>}
          <p className="mt-2 text-xs text-slate-600">No GitHub account or Copilot subscription is needed. The agents, model, and skills are provisioned by the deployment.</p>
        </section>
        <section className="space-y-3 rounded border bg-white p-4" aria-label="Semantic model">
          <SignInBar configured={!!authSettings} account={account} restoring={session.restoring} signingIn={session.signingIn} problem={session.problem} expired={session.expired}
            hint={signInHint} disabled={!!busy} onSignIn={() => void session.signIn()} />
          {showPickers ? (
            <>
              {loaders && !!authSettings && <ModelPickers accountId={account?.id} pending={session.restoring || session.signingIn} selection={selection} disabled={!!busy} loaders={loaders} onChange={setSelection} />}
              <div className="flex flex-wrap items-center gap-3">
                <button type="button" className={primary} disabled={!client || !account || !!busy || !modelUrl} onClick={() => void loadModel()}>Load model</button>
                {staleInputs && <button type="button" className={button} disabled={!!busy} onClick={() => { setChanging(false); setSelection({}); }}>Keep current model</button>}
              </div>
              {run && <p>Loaded: <strong>{run.displayName}</strong></p>}
              {staleInputs && <p className="text-sm">{modelUrl ? 'Inputs changed. Load model again to start a review with these settings.' : 'Choose a workspace and a semantic model, then load it to start a new review.'}</p>}
              {!run && resumable && (
                <div role="group" aria-label="Last review" className="flex flex-wrap items-center gap-3 rounded border bg-slate-50 p-3 text-sm">
                  <p>Last review: <strong>{resumable.displayName}</strong>{startedOn(resumable.createdAt)}</p>
                  <button type="button" className={button} disabled={!!busy} onClick={() => void resumeReview()}>Resume last review</button>
                </div>
              )}
            </>
          ) : (
            <div className="flex flex-wrap items-center gap-3">
              <p>Loaded: <strong>{run?.displayName}</strong></p>
              <button type="button" className={button} disabled={!!busy} onClick={() => setChanging(true)}>Change model</button>
            </div>
          )}
        </section>
        {error && !detail && <div role="alert" className="rounded border border-destructive p-400 whitespace-pre-wrap">{error}</div>}
        <div role="status" aria-live="polite" className="text-sm">{busy || notice || (error ? 'The last operation did not complete.' : run?.status === 'complete' ? 'Done. Open a finding or the full report.' : 'Ready.')}</div>
        <div className="flex flex-wrap items-center gap-3">
          <button type="button" className={button} disabled={!!busy} onClick={() => {
            setBusy('Loading app...');
            setError('');
            setNotice('');
            setReload((value) => value + 1);
          }}>Reload app</button>
          <button type="button" className={primary} disabled={!canRun} onClick={() => void runItems(sections.flatMap((section) => section.items.map((item) => item.id)))}>Run full checklist</button>
          <button type="button" className={button} disabled={!canRun || !selected.size} onClick={() => void runItems([...selected])}>Run selected</button>
          {!!assessed.length && !!missing.length && <button type="button" className={button} disabled={!canRun} onClick={() => void runItems(missing)}>Resume remaining checks</button>}
          {!!failed.length && <button type="button" className={button} disabled={!canRun} onClick={() => void runItems(failed)}>Retry failed checks</button>}
          {!!total && !missing.length && run?.status !== 'complete' && <button type="button" className={button} disabled={!foundryReady || !!busy || staleInputs} onClick={() => void generateSummary()}>Generate summary</button>}
          {running && <button type="button" className={button} onClick={() => { stopRequested.current = true; }}>Stop after current batch</button>}
          <button type="button" className={button} disabled={!results.length || !!busy} onClick={() => void openReport()}>Open full report</button>
          <span>{assessed.length} / {total} checks assessed</span>
          {['pass', 'warn', 'fail', 'manual', 'not_applicable', 'error'].map((status) => <span className="rounded border bg-white px-2 py-1 text-xs" key={status}>{status}: {results.filter((result) => result.status === status).length}</span>)}
        </div>
        {!!run && !!authSettings && !account && <p className="text-sm">Finish the Microsoft sign-in above to run checks with your own access.</p>}
        <progress aria-label="Checklist progress" className="h-2 w-full" value={assessed.length} max={total || 1} />
        {approval && !!results.length && <RemediationSummary approval={approval} />}
        {sections.map((section) => (
          <section key={section.id} className="overflow-hidden rounded border bg-white">
            <div className="flex items-center justify-between bg-slate-100 p-3">
              <h2 className="font-semibold">{section.title}</h2>
              <button type="button" className={button} disabled={!canRun} onClick={() => void runItems(section.items.map((item) => item.id))}>Run section</button>
            </div>
            <table className="w-full text-sm">
              <thead><tr className="border-b text-left"><th className="p-3">Select</th><th className="p-3">Check</th><th className="p-3">Finding</th><th className="p-3">Done</th><th className="p-3">Action</th></tr></thead>
              <tbody>
                {section.items.map((item) => {
                  const finding = results.find((result) => result.itemId === item.id);
                  return (
                    <tr key={item.id} className="border-b align-top">
                      <td className="p-3"><input type="checkbox" aria-label={`Select ${item.id}`} checked={selected.has(item.id)} disabled={!!busy} onChange={(event) => setSelected((previous) => {
                        const next = new Set(previous);
                        if (event.target.checked) next.add(item.id); else next.delete(item.id);
                        return next;
                      })} /></td>
                      <td className="w-1/2 p-3"><button type="button" className="text-left hover:underline disabled:no-underline" disabled={!finding || !!busy} onClick={() => void openDetails(item)}>{item.critical && <strong>Critical: </strong>}{item.text}</button></td>
                      <td className="p-3">{finding ? <><strong>{finding.status}</strong><p>{finding.headline}</p></> : 'Not run'}</td>
                      <td className="p-3"><SignoffCell itemId={item.id} status={finding?.status} done={signoffs[item.id]?.done === true}
                        unverified={!!approval?.unverified.some((entry) => entry.itemId === item.id)} pending={pendingSignoffs.has(item.id)}
                        disabled={!!busy || staleInputs} onChange={(done) => toggleSignoff(item.id, done)} /></td>
                      <td className="p-3"><button type="button" className={button} disabled={!canRun} onClick={() => void runItems([item.id])}>{finding ? 'Re-run' : 'Run'}</button></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </section>
        ))}
        {run && approval && !!results.length && (
          <ApprovalPanel approval={approval} modelName={run.displayName} userName={account?.name ?? ''} signedIn={!!account} disabled={!!busy || staleInputs}
            extraPermissions={authSettings?.approvalScopes.map((scope) => scope.split('/').pop() ?? scope) ?? []}
            itemText={(itemId) => sections.flatMap((section) => section.items).find((item) => item.id === itemId)?.text ?? itemId}
            onApply={applyApproval} />
        )}
      </div>
      {detail && (
        <aside role="dialog" aria-modal="true" aria-label="Finding details" className="fixed inset-y-0 right-0 z-30 w-full max-w-3xl overflow-auto border-l bg-white p-6 shadow-2xl">
          <button type="button" className={button} disabled={!!busy} onClick={() => { setDetail(undefined); setFix(undefined); }}>Close details</button>
          <h2 className="my-4 text-lg font-semibold">{detail.item.text}</h2>
          <div className="finding-details" dangerouslySetInnerHTML={{ __html: detail.html }} />
          {results.find((result) => result.itemId === detail.item.id)?.fixable && <button type="button" className={`${primary} my-4`} disabled={!!busy || !foundryReady || staleInputs} onClick={() => void previewFix()}>Preview fix</button>}
          {error && <p role="alert" className="my-400 text-destructive">{error}</p>}
          {busy && <p role="status">{busy}</p>}
          {fix && <section aria-label="Proposed fix">
            <h3 className="font-semibold">{fix.summary || fix.noFix}</h3>
            <ul>{fix.warnings.map((warning) => <li key={warning}>{warning}</li>)}</ul>
            <p className="my-2 text-sm">This is a proposal on a copy. Nothing is written to the semantic model.</p>
            <div className="overflow-auto" dangerouslySetInnerHTML={{ __html: fix.html }} />
            {!!fix.patch && <div className="mt-4 flex gap-3">
              <button type="button" className={button} onClick={() => download(fix.patch, 'text/plain', 'model-fix.patch')}>Download .patch</button>
              <button type="button" className={button} onClick={() => download(Uint8Array.from(atob(fix.zip), (char) => char.charCodeAt(0)), 'application/zip', 'model-definition-copy.zip')}>Download model copy ZIP</button>
            </div>}
          </section>}
        </aside>
      )}
      {report && <section role="dialog" aria-modal="true" aria-label="Full readiness report" className="fixed inset-0 z-40 flex flex-col bg-white p-4">
        <div className="mb-3 flex gap-3">
          <button type="button" className={button} onClick={() => setReport(undefined)}>Close report</button>
          <button type="button" className={button} onClick={() => download(report.markdown, 'text/markdown', 'readiness-report.md')}>Download Markdown</button>
          <button type="button" className={button} onClick={() => download(report.html, 'text/html', 'readiness-report.html')}>Download HTML</button>
        </div>
        <iframe title="Full readiness report" className="min-h-0 flex-1 border" srcDoc={report.html} sandbox="" />
      </section>}
    </main>
  );
}

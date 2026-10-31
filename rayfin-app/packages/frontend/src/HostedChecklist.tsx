import { useCallback, useEffect, useRef, useState } from 'react';
import { getRayfinClient } from '@/lib/rayfin-client';

type Client = Awaited<ReturnType<typeof getRayfinClient>>;
type Item = { id: string; text: string; critical: boolean };
type Section = { id: string; title: string; scope: string; items: Item[] };
type Finding = { itemId: string; status: string; headline: string; evidence: string; recommendation: string; fixable: boolean };
type Run = { id: string; displayName: string; modelUrl: string; dataAgentUrl: string; agentModel: string; status: string };
type FoundryHealth = { ready: boolean; model: string; agents: string[]; missing: string[]; message: string };
type Fix = { summary: string; warnings: string[]; noFix: string; html: string; patch: string; zip: string };

function functionOutput(value: unknown): unknown {
  // Rayfin 1.36.2 decodes JSON-string outputs on the deployed transport.
  return typeof value === 'string' ? JSON.parse(value) : value;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function object(value: unknown): Record<string, unknown> {
  if (!isObject(value)) throw new Error('The server returned an invalid response.');
  return value;
}
function string(value: unknown): string {
  if (typeof value !== 'string') throw new Error('The server returned an invalid text field.');
  return value;
}
function array(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error('The server returned an invalid collection.');
  return value;
}
function sectionsFrom(value: unknown): Section[] {
  return array(value).map((entry) => {
    const section = object(entry);
    return {
      id: string(section.id), title: string(section.title), scope: string(section.scope),
      items: array(section.items).map((entry) => {
        const item = object(entry);
        return { id: string(item.id), text: string(item.text), critical: item.critical === true };
      }),
    };
  });
}
function findingsFrom(value: unknown): Finding[] {
  return array(value).map((entry) => {
    const item = object(entry);
    if (!['pass', 'warn', 'fail', 'manual', 'not_applicable', 'error'].includes(string(item.status))) {
      throw new Error('The server returned an invalid finding status.');
    }
    return {
      itemId: string(item.itemId), status: string(item.status), headline: string(item.headline),
      evidence: string(item.evidence), recommendation: string(item.recommendation), fixable: item.fixable === true,
    };
  });
}
function validateResults(value: unknown, currentSections: Section[]) {
  const next = findingsFrom(value);
  const ids = new Set(currentSections.flatMap((section) => section.items.map((item) => item.id)));
  if (new Set(next.map((finding) => finding.itemId)).size !== next.length || next.some((finding) => !ids.has(finding.itemId))) {
    throw new Error('The saved findings do not match this checklist. Reload the model before continuing.');
  }
  return next;
}

function runFrom(value: unknown): Run {
  const run = object(value);
  return {
    id: string(run.id), displayName: string(run.displayName), modelUrl: string(run.modelUrl),
    dataAgentUrl: string(run.dataAgentUrl), agentModel: typeof run.agentModel === 'string' ? run.agentModel : '', status: string(run.status),
  };
}
function healthFrom(value: unknown): FoundryHealth {
  const health = object(value);
  return {
    ready: health.ready === true, model: typeof health.model === 'string' ? health.model : '',
    agents: array(health.agents).map(string), missing: array(health.missing).map(string),
    message: typeof health.message === 'string' ? health.message : '',
  };
}
const message = (error: unknown) => error instanceof Error ? error.message : 'Unexpected operation failure.';
const buttonBase = 'rounded border border-primary px-300 py-200 text-300 disabled:cursor-not-allowed disabled:opacity-40 focus-visible:outline focus-visible:outline-ring';
const button = `${buttonBase} text-primary`;
const primary = `${buttonBase} bg-primary text-primary-foreground`;

function download(content: BlobPart, type: string, name: string) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

export default function HostedChecklist() {
  const [client, setClient] = useState<Client>();
  const [sections, setSections] = useState<Section[]>([]);
  const [run, setRun] = useState<Run>();
  const [results, setResults] = useState<Finding[]>([]);
  const [health, setHealth] = useState<FoundryHealth>();
  const [modelUrl, setModelUrl] = useState('');
  const [dataAgentUrl, setDataAgentUrl] = useState('');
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
  const operation = useRef(false);
  const stopRequested = useRef(false);
  const foundryReady = health?.ready === true;
  const staleInputs = !!run && (modelUrl.trim() !== run.modelUrl || dataAgentUrl.trim() !== run.dataAgentUrl);

  const applyReview = useCallback((value: unknown) => {
    const state = object(functionOutput(value));
    const next = runFrom(state.run);
    const nextSections = sectionsFrom(state.sections);
    const nextResults = validateResults(state.results, nextSections);
    setRun(next);
    setModelUrl(next.modelUrl);
    setDataAgentUrl(next.dataAgentUrl);
    setSections(nextSections);
    setResults(nextResults);
    setQuestionsReady(state.questionsReady === true);
  }, []);

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const api = await getRayfinClient();
        const [loaded, checked] = await Promise.allSettled([
          api.functions.getHostedState.invoke(undefined, { timeoutMs: 60_000 }),
          api.functions.foundryStatus.invoke(undefined, { timeoutMs: 75_000 }),
        ]);
        if (!active) return;
        setClient(api);
        setHealth(checked.status === 'fulfilled'
          ? healthFrom(functionOutput(checked.value))
          : { ready: false, model: '', agents: [], missing: [], message: message(checked.reason) });
        if (loaded.status === 'rejected') throw loaded.reason;
        const state = object(functionOutput(loaded.value));
        setSections(sectionsFrom(state.sections).filter((section) => section.scope !== 'dataagent'));
        if (state.run) {
          const previous = runFrom(state.run);
          if (!['preparing', 'error'].includes(previous.status)) {
            const restored = await api.functions.reviewState.invoke({ runId: previous.id }, { timeoutMs: 60_000 });
            if (active) applyReview(restored);
          }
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
  }, [reload, applyReview]);

  async function loadModel() {
    if (!client || busy || operation.current) return;
    operation.current = true;
    setError('');
    setNotice('');
    setDetail(undefined);
    setFix(undefined);
    setReport(undefined);
    setBusy('Reading the model definition with the Fabric app owner identity...');
    try {
      applyReview(await client.functions.prepareReview.invoke({
        modelUrl: modelUrl.trim(), dataAgentUrl: dataAgentUrl.trim(),
      }, { timeoutMs: 240_000 }));
      setSelected(new Set());
    } catch (failure) {
      setError(message(failure));
    } finally {
      operation.current = false;
      setBusy('');
    }
  }

  async function runItems(ids: string[]) {
    if (!client || !run || !foundryReady || busy || staleInputs || operation.current || !ids.length) return;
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
    try {
      let latest = results;
      let prepared = questionsReady;
      for (const section of sections) {
        const items = section.items.filter((item) => targets.has(item.id));
        const preparation = items.filter((item) => item.id === 'i70');
        const remaining = items.filter((item) => item.id !== 'i70');
        const batches = preparation.length ? [preparation] : [];
        for (let offset = 0; offset < remaining.length; offset += 3) batches.push(remaining.slice(offset, offset + 3));
        for (const batch of batches) {
          if (stopRequested.current) {
            setNotice('Stopped after the current batch. Saved findings are available; resume the remaining checks when ready.');
            return;
          }
          if (batch.some((item) => /^i7[1-5]$/.test(item.id)) && !prepared) continue;
          setBusy(`Foundry agent checking ${section.title}: ${batch.map((item) => item.id).join(', ')}...`);
          const response = object(functionOutput(await client.functions.runReviewItems.invoke({
            runId: run.id, itemIds: batch.map((item) => item.id),
          }, { timeoutMs: 245_000 })));
          latest = validateResults(response.results, sections);
          prepared = response.questionsReady === true;
          applyReview(response);
        }
      }
      if (stopRequested.current) {
        setNotice('Stopped after the current batch. Saved findings are available; resume the remaining checks when ready.');
        return;
      }
      const complete = sections.every((section) => section.items.every((item) => latest.some((result) => result.itemId === item.id && result.status !== 'error')));
      if (complete) {
        setBusy('Writing the executive summary...');
        await client.functions.summarizeReview.invoke({ runId: run.id }, { timeoutMs: 180_000 });
      }
      applyReview(await client.functions.reviewState.invoke({ runId: run.id }, { timeoutMs: 60_000 }));
      if (latest.some((result) => result.status === 'error')) setError('Some checks could not finish. Use Retry failed checks; execution errors are not manual assessments.');
    } catch (failure) {
      setError(`${message(failure)} Completed findings have been saved. Reload the app to restore them and resume.`);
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
        <p className="text-sm text-slate-600">Hosted entirely in Fabric. The checks run on Microsoft Foundry agents. Semantic model access uses the Fabric app owner&apos;s permissions. Checks are read-only.</p>
        <section aria-label="Microsoft Foundry agents" className="rounded border bg-white p-4">
          {foundryReady
            ? <p>Microsoft Foundry agents ready{health?.model ? ` · model ${health.model}` : ''} · {health?.agents.length} agents.</p>
            : <p role={health ? 'alert' : 'status'} className="text-destructive">{health ? `Microsoft Foundry agents are not ready. ${health.message}` : 'Checking Microsoft Foundry agents...'}</p>}
          <p className="mt-2 text-xs text-slate-600">No GitHub account or Copilot subscription is needed. The agents, model, and skills are provisioned by the deployment.</p>
        </section>
        <section className="space-y-3 rounded border bg-white p-4" aria-label="Semantic model">
          <label className="block">
            Semantic model URL
            <input aria-label="Semantic model URL" disabled={!!busy} className="mt-1 w-full rounded border p-2" value={modelUrl} onChange={(event) => setModelUrl(event.target.value)} placeholder="https://app.powerbi.com/groups/.../modeling/..." />
          </label>
          <label className="block text-sm">
            Existing Data Agent URL (optional)
            <input aria-label="Existing Data Agent URL" disabled={!!busy} className="mt-1 w-full rounded border p-2" value={dataAgentUrl} onChange={(event) => setDataAgentUrl(event.target.value)} />
          </label>
          <button type="button" className={primary} disabled={!client || !!busy || !modelUrl.trim()} onClick={() => void loadModel()}>Load model</button>
          {run && <p>Loaded: <strong>{run.displayName}</strong></p>}
          {staleInputs && <p className="text-sm">Inputs changed. Load model again to start a review with these settings.</p>}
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
          <button type="button" className={primary} disabled={!run || !foundryReady || !!busy || staleInputs} onClick={() => void runItems(sections.flatMap((section) => section.items.map((item) => item.id)))}>Run full checklist</button>
          <button type="button" className={button} disabled={!run || !foundryReady || !!busy || staleInputs || !selected.size} onClick={() => void runItems([...selected])}>Run selected</button>
          {!!assessed.length && !!missing.length && <button type="button" className={button} disabled={!run || !foundryReady || !!busy || staleInputs} onClick={() => void runItems(missing)}>Resume remaining checks</button>}
          {!!failed.length && <button type="button" className={button} disabled={!run || !foundryReady || !!busy || staleInputs} onClick={() => void runItems(failed)}>Retry failed checks</button>}
          {!!total && !missing.length && run?.status !== 'complete' && <button type="button" className={button} disabled={!foundryReady || !!busy || staleInputs} onClick={() => void generateSummary()}>Generate summary</button>}
          {running && <button type="button" className={button} onClick={() => { stopRequested.current = true; }}>Stop after current batch</button>}
          <button type="button" className={button} disabled={!results.length || !!busy} onClick={() => void openReport()}>Open full report</button>
          <span>{assessed.length} / {total} checks assessed</span>
          {['pass', 'warn', 'fail', 'manual', 'not_applicable', 'error'].map((status) => <span className="rounded border bg-white px-2 py-1 text-xs" key={status}>{status}: {results.filter((result) => result.status === status).length}</span>)}
        </div>
        <progress aria-label="Checklist progress" className="h-2 w-full" value={assessed.length} max={total || 1} />
        {sections.map((section) => (
          <section key={section.id} className="overflow-hidden rounded border bg-white">
            <div className="flex items-center justify-between bg-slate-100 p-3">
              <h2 className="font-semibold">{section.title}</h2>
              <button type="button" className={button} disabled={!run || !foundryReady || !!busy || staleInputs} onClick={() => void runItems(section.items.map((item) => item.id))}>Run section</button>
            </div>
            <table className="w-full text-sm">
              <thead><tr className="border-b text-left"><th className="p-3">Select</th><th className="p-3">Check</th><th className="p-3">Finding</th><th className="p-3">Action</th></tr></thead>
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
                      <td className="p-3"><button type="button" className={button} disabled={!run || !foundryReady || !!busy || staleInputs} onClick={() => void runItems([item.id])}>{finding ? 'Re-run' : 'Run'}</button></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </section>
        ))}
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

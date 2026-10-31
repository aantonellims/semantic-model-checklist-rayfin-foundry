import { useEffect, useState } from 'react';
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
    return {
      itemId: string(item.itemId), status: string(item.status), headline: string(item.headline),
      evidence: string(item.evidence), recommendation: string(item.recommendation), fixable: item.fixable === true,
    };
  });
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
const button = 'rounded border border-blue-700 px-3 py-2 text-sm text-blue-800 disabled:cursor-not-allowed disabled:opacity-40';
const primary = `${button} bg-blue-800 text-white`;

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
  const foundryReady = health?.ready === true;
  const staleInputs = !!run && (modelUrl.trim() !== run.modelUrl || dataAgentUrl.trim() !== run.dataAgentUrl);

  function applyReview(value: unknown) {
    const state = object(functionOutput(value));
    const next = runFrom(state.run);
    setRun(next);
    setModelUrl(next.modelUrl);
    setDataAgentUrl(next.dataAgentUrl);
    setSections(sectionsFrom(state.sections));
    setResults(findingsFrom(state.results));
  }

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const api = await getRayfinClient();
        const state = object(functionOutput(await api.functions.getHostedState.invoke()));
        const status = healthFrom(functionOutput(await api.functions.foundryStatus.invoke()));
        if (!active) return;
        setClient(api);
        setHealth(status);
        setSections(sectionsFrom(state.sections).filter((section) => section.scope !== 'dataagent'));
        if (state.run) {
          const previous = runFrom(state.run);
          if (!['preparing', 'error'].includes(previous.status)) {
            applyReview(await api.functions.reviewState.invoke({ runId: previous.id }));
          }
        }
      } catch (failure) {
        if (active) setError(`Could not initialize the hosted app: ${message(failure)}`);
      } finally {
        if (active) setBusy('');
      }
    })();
    return () => { active = false; };
  }, []);

  async function loadModel() {
    if (!client || busy) return;
    setError('');
    setBusy('Reading the model definition with the Fabric app owner identity...');
    try {
      applyReview(await client.functions.prepareReview.invoke({
        modelUrl: modelUrl.trim(), dataAgentUrl: dataAgentUrl.trim(),
      }, { timeoutMs: 240_000 }));
      setSelected(new Set());
    } catch (failure) {
      setError(message(failure));
    } finally {
      setBusy('');
    }
  }

  async function runItems(ids: string[]) {
    if (!client || !run || !foundryReady || busy) return;
    setError('');
    const targets = new Set(ids);
    try {
      let latest = results;
      for (const section of sections) {
        const items = section.items.filter((item) => targets.has(item.id));
        for (let offset = 0; offset < items.length; offset += 3) {
          const batch = items.slice(offset, offset + 3);
          setBusy(`Foundry agent checking ${section.title}: ${batch.map((item) => item.id).join(', ')}...`);
          const response = object(functionOutput(await client.functions.runReviewItems.invoke({
            runId: run.id, itemIds: batch.map((item) => item.id),
          }, { timeoutMs: 245_000 })));
          latest = findingsFrom(response.results);
          setResults(latest);
        }
      }
      const complete = sections.every((section) => section.items.every((item) => latest.some((result) => result.itemId === item.id)));
      if (complete) {
        setBusy('Writing the executive summary...');
        await client.functions.summarizeReview.invoke({ runId: run.id }, { timeoutMs: 180_000 });
      }
      applyReview(await client.functions.reviewState.invoke({ runId: run.id }));
    } catch (failure) {
      setError(`${message(failure)} Completed findings have been saved; reload to resume.`);
    } finally {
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
            : <p role="alert" className="text-red-700">{health ? `Microsoft Foundry agents are not ready. ${health.message}` : 'Checking Microsoft Foundry agents...'}</p>}
          <p className="mt-2 text-xs text-slate-600">No GitHub account or Copilot subscription is needed. The agents, model, and skills are provisioned by the deployment.</p>
        </section>
        <section className="space-y-3 rounded border bg-white p-4" aria-label="Semantic model">
          <label className="block">
            Semantic model URL
            <input aria-label="Semantic model URL" className="mt-1 w-full rounded border p-2" value={modelUrl} onChange={(event) => setModelUrl(event.target.value)} placeholder="https://app.powerbi.com/groups/.../modeling/..." />
          </label>
          <label className="block text-sm">
            Existing Data Agent URL (optional)
            <input aria-label="Existing Data Agent URL" className="mt-1 w-full rounded border p-2" value={dataAgentUrl} onChange={(event) => setDataAgentUrl(event.target.value)} />
          </label>
          <button type="button" className={primary} disabled={!client || !!busy || !modelUrl.trim()} onClick={() => void loadModel()}>Load model</button>
          {run && <p>Loaded: <strong>{run.displayName}</strong></p>}
          {staleInputs && <p className="text-sm">Inputs changed. Load model again to start a review with these settings.</p>}
        </section>
        {error && <div role="alert" className="rounded border border-red-500 bg-red-50 p-4 whitespace-pre-wrap">{error}</div>}
        <div role="status" aria-live="polite" className="text-sm">{busy || (run?.status === 'complete' ? 'Done. Open a finding or the full report.' : 'Ready.')}</div>
        <div className="flex flex-wrap items-center gap-3">
          <button type="button" className={primary} disabled={!run || !foundryReady || !!busy || staleInputs} onClick={() => void runItems(sections.flatMap((section) => section.items.map((item) => item.id)))}>Run full checklist</button>
                    <button type="button" className={button} disabled={!run || !foundryReady || !!busy || staleInputs || !selected.size} onClick={() => void runItems([...selected])}>Run selected</button>
          <button type="button" className={button} disabled={!results.length || !!busy} onClick={() => void openReport()}>Open full report</button>
          <span>{results.length} / {total} checks recorded</span>
          {['pass', 'warn', 'fail', 'manual', 'not_applicable'].map((status) => <span className="rounded border bg-white px-2 py-1 text-xs" key={status}>{status}: {results.filter((result) => result.status === status).length}</span>)}
        </div>
        <progress aria-label="Checklist progress" className="h-2 w-full" value={results.length} max={total || 1} />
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
          <button type="button" className={button} onClick={() => { setDetail(undefined); setFix(undefined); }}>Close details</button>
          <h2 className="my-4 text-lg font-semibold">{detail.item.text}</h2>
          <div className="finding-details" dangerouslySetInnerHTML={{ __html: detail.html }} />
          {results.find((result) => result.itemId === detail.item.id)?.fixable && <button type="button" className={`${primary} my-4`} disabled={!!busy} onClick={() => void previewFix()}>Preview fix</button>}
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

import { useEffect, useState } from 'react';
import { getRayfinClient } from '@/lib/rayfin-client';

type Client = Awaited<ReturnType<typeof getRayfinClient>>;
type Item = { id: string; text: string; critical: boolean };
type Section = { id: string; title: string; scope: string; items: Item[] };
type Finding = { itemId: string; status: string; headline: string; evidence: string; recommendation: string; fixable: boolean };
type Run = { id: string; displayName: string; modelUrl: string; dataAgentUrl: string; copilotModel: string; status: string };
type Session = { id: string; status: string; login: string; userCode: string; verificationUri: string; message: string };
type Model = { id: string; name: string };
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
    dataAgentUrl: string(run.dataAgentUrl), copilotModel: string(run.copilotModel), status: string(run.status),
  };
}
function sessionFrom(value: unknown): Session {
  const session = object(value);
  return {
    id: string(session.id), status: string(session.status), login: string(session.login),
    userCode: typeof session.userCode === 'string' ? session.userCode : '',
    verificationUri: typeof session.verificationUri === 'string' ? session.verificationUri : '',
    message: typeof session.message === 'string' ? session.message : '',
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
  const [session, setSession] = useState<Session>();
  const [models, setModels] = useState<Model[]>([]);
  const [modelUrl, setModelUrl] = useState('');
  const [dataAgentUrl, setDataAgentUrl] = useState('');
  const [model, setModel] = useState('');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState('Loading app...');
  const [error, setError] = useState('');
  const [detail, setDetail] = useState<{ item: Item; html: string }>();
  const [fix, setFix] = useState<Fix>();
  const [report, setReport] = useState<{ html: string; markdown: string }>();
  const signedIn = session?.status === 'authenticated';
  const staleInputs = !!run && (modelUrl.trim() !== run.modelUrl || dataAgentUrl.trim() !== run.dataAgentUrl || model !== run.copilotModel);

  function applyReview(value: unknown) {
    const state = object(functionOutput(value));
    const next = runFrom(state.run);
    setRun(next);
    setModelUrl(next.modelUrl);
    setDataAgentUrl(next.dataAgentUrl);
    setModel(next.copilotModel);
    setSections(sectionsFrom(state.sections));
    setResults(findingsFrom(state.results));
  }
  async function loadModels(api: Client, sessionId: string) {
    const values = functionOutput(await api.functions.copilotModels.invoke({ sessionId }, { timeoutMs: 90_000 }));
    setModels(array(values).map((entry) => {
      const value = object(entry);
      return { id: string(value.id), name: string(value.name) };
    }));
  }

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const api = await getRayfinClient();
        const state = object(functionOutput(await api.functions.getHostedState.invoke()));
        if (!active) return;
        setClient(api);
        setSections(sectionsFrom(state.sections).filter((section) => section.scope !== 'dataagent'));
        if (state.run) {
          const previous = runFrom(state.run);
          if (!['preparing', 'error'].includes(previous.status)) {
            applyReview(await api.functions.reviewState.invoke({ runId: previous.id }));
          }
        }
        if (state.session) {
          const previous = sessionFrom(state.session);
          setSession(previous);
          if (previous.status === 'authenticated') await loadModels(api, previous.id);
        }
      } catch (failure) {
        if (active) setError(`Could not initialize the hosted app: ${message(failure)}`);
      } finally {
        if (active) setBusy('');
      }
    })();
    return () => { active = false; };
  }, []);

  async function signIn() {
    if (!client || busy) return;
    setError('');
    setBusy('Signing in with GitHub...');
    let completionFailure = '';
    let stage = 'Create GitHub sign-in session';
    try {
      const sessionId = await client.functions.beginGithubSignIn.invoke();
      const completion = client.functions.completeGithubSignIn.invoke({ sessionId }, { timeoutMs: 245_000 })
        .catch((failure: unknown) => { completionFailure = `Complete GitHub authorization: ${message(failure)}`; });
      stage = 'Read GitHub authorization status';
      const deadline = Date.now() + 245_000;
      let authenticated = false;
      while (Date.now() < deadline) {
        const rows = await client.data.AgentSession.select([
          'id', 'status', 'login', 'userCode', 'verificationUri', 'message',
        ]).where({ id: { eq: sessionId } }).first(1).execute();
        if (!rows[0]) throw new Error('This sign-in session is not available to the signed-in user.');
        const current = sessionFrom(rows[0]);
        setSession(current);
        if (current.status === 'authenticated') { authenticated = true; break; }
        if (current.status === 'error') throw new Error(current.message || 'GitHub authorization failed.');
        if (completionFailure) throw new Error(completionFailure);
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
      await completion;
      if (!authenticated) throw new Error(completionFailure || 'GitHub authorization expired. Start sign-in again.');
      stage = 'Load Copilot models';
      await loadModels(client, sessionId);
    } catch (failure) {
      setError(`${stage}: ${message(failure)}`);
    } finally {
      setBusy('');
    }
  }

  async function loadModel() {
    if (!client || busy) return;
    setError('');
    setBusy('Reading the model definition with the Fabric app owner identity...');
    try {
      applyReview(await client.functions.prepareReview.invoke({
        modelUrl: modelUrl.trim(), dataAgentUrl: dataAgentUrl.trim(), copilotModel: model,
      }, { timeoutMs: 240_000 }));
      setSelected(new Set());
    } catch (failure) {
      setError(message(failure));
    } finally {
      setBusy('');
    }
  }

  async function signOut() {
    if (!client || !session || busy) return;
    setError('');
    setBusy('Removing the stored GitHub sign-in...');
    try {
      await client.functions.signOutGithub.invoke({ sessionId: session.id });
      setSession(undefined);
      setModels([]);
    } catch (failure) {
      setError(message(failure));
    } finally {
      setBusy('');
    }
  }

  async function runItems(ids: string[]) {
    if (!client || !run || !session || !signedIn || busy) return;
    setError('');
    const targets = new Set(ids);
    try {
      let latest = results;
      for (const section of sections) {
        const items = section.items.filter((item) => targets.has(item.id));
        for (let offset = 0; offset < items.length; offset += 3) {
          const batch = items.slice(offset, offset + 3);
          setBusy(`Checking ${section.title}: ${batch.map((item) => item.id).join(', ')}...`);
          const response = object(functionOutput(await client.functions.runReviewItems.invoke({
            runId: run.id, sessionId: session.id, itemIds: batch.map((item) => item.id),
          }, { timeoutMs: 240_000 })));
          latest = findingsFrom(response.results);
          setResults(latest);
        }
      }
      const complete = sections.every((section) => section.items.every((item) => latest.some((result) => result.itemId === item.id)));
      if (complete) {
        setBusy('Writing the executive summary...');
        await client.functions.summarizeReview.invoke({ runId: run.id, sessionId: session.id }, { timeoutMs: 180_000 });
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
    if (!client || !run || !session || !detail || busy) return;
    setError('');
    setBusy('Preparing proposed TMDL edits on a copy. The semantic model will not be modified...');
    try {
      const value = object(functionOutput(await client.functions.previewReviewFix.invoke({
        runId: run.id, sessionId: session.id, itemId: detail.item.id,
      }, { timeoutMs: 240_000 })));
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
        <p className="text-sm text-slate-600">Hosted entirely in Fabric. Semantic model access uses the Fabric app owner&apos;s permissions. Checks are read-only.</p>
        <section aria-label="GitHub Copilot sign-in" className="rounded border bg-white p-4">
          <div className="flex flex-wrap items-center gap-3">
            <p>{signedIn ? `GitHub Copilot: ${session.login || 'signed in'}` : 'Sign in with a GitHub account that has GitHub Copilot.'}</p>
            <button type="button" className={button} disabled={!client || !!busy} onClick={() => void signIn()}>
              {signedIn ? 'Sign in with a different GitHub account' : 'Sign in with GitHub'}
            </button>
            {signedIn && <button type="button" className={button} disabled={!!busy} onClick={() => void signOut()}>Sign out of GitHub</button>}
          </div>
          <p className="mt-2 text-xs text-slate-600">Your sign-in is stored encrypted for this app and expires after eight hours. No token or GitHub app configuration is required.</p>
          {session?.userCode && (
            <div className="mt-3 rounded bg-blue-50 p-3" role="status">
              Open <a className="underline" href="https://github.com/login/device" target="_blank" rel="noreferrer">GitHub&apos;s device sign-in page</a> and enter <strong className="font-mono text-lg">{session.userCode}</strong>.
              <p>{session.message}</p>
            </div>
          )}
        </section>
        <section className="space-y-3 rounded border bg-white p-4" aria-label="Semantic model">
          <label className="flex flex-wrap items-center gap-3">
            Model used by the agent
            <select aria-label="Copilot model" className="rounded border p-2" value={model} disabled={!!busy} onChange={(event) => setModel(event.target.value)}>
              <option value="">Default chosen by Copilot</option>
              {models.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
            </select>
            <span className="text-xs text-slate-600">Select before loading a model.</span>
          </label>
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
          <button type="button" className={primary} disabled={!run || !signedIn || !!busy || staleInputs} onClick={() => void runItems(sections.flatMap((section) => section.items.map((item) => item.id)))}>Run full checklist</button>
          <button type="button" className={button} disabled={!run || !signedIn || !!busy || staleInputs || !selected.size} onClick={() => void runItems([...selected])}>Run selected</button>
          <button type="button" className={button} disabled={!results.length || !!busy} onClick={() => void openReport()}>Open full report</button>
          <span>{results.length} / {total} checks recorded</span>
          {['pass', 'warn', 'fail', 'manual', 'not_applicable'].map((status) => <span className="rounded border bg-white px-2 py-1 text-xs" key={status}>{status}: {results.filter((result) => result.status === status).length}</span>)}
        </div>
        <progress aria-label="Checklist progress" className="h-2 w-full" value={results.length} max={total || 1} />
        {sections.map((section) => (
          <section key={section.id} className="overflow-hidden rounded border bg-white">
            <div className="flex items-center justify-between bg-slate-100 p-3">
              <h2 className="font-semibold">{section.title}</h2>
              <button type="button" className={button} disabled={!run || !signedIn || !!busy || staleInputs} onClick={() => void runItems(section.items.map((item) => item.id))}>Run section</button>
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
                      <td className="p-3"><button type="button" className={button} disabled={!run || !signedIn || !!busy || staleInputs} onClick={() => void runItems([item.id])}>{finding ? 'Re-run' : 'Run'}</button></td>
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

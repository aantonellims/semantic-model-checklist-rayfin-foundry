//-----------------------------------------------------------------------
// The Fabric sign-in gate in Root.tsx protects the hosted functions UI.
//-----------------------------------------------------------------------

import { getRayfinClient } from '@/lib/rayfin-client';
import { useState } from 'react';
import HostedChecklist from './HostedChecklist';

function App() {
  const [probe, setProbe] = useState('');
  const [running, setRunning] = useState(false);
  if (new URLSearchParams(window.location.search).has('runtimeProbe')) {
    const runProbe = async () => {
      setRunning(true);
      setProbe('Starting the Copilot runtime inside a Rayfin function...');
      try {
        const client = await getRayfinClient();
        const health = await client.functions.serverHealth.invoke(undefined, { timeoutMs: 30_000 });
        setProbe(`Fabric function host: ${health}\nStarting Copilot...`);
        const result = await client.functions.checkCopilotRuntime.invoke(undefined, { timeoutMs: 60_000 });
        setProbe(`Fabric function host: ${health}\nCopilot runtime: ${result}`);
      } catch (error) {
        setProbe((current) => `${current}\nRuntime probe failed: ${error instanceof Error ? error.message : 'Unexpected function error'}`);
      } finally {
        setRunning(false);
      }
    };
    return (
      <main className="p-6">
        <h1 className="text-xl font-semibold">Copilot runtime compatibility test</h1>
        <p>This test runs on the deployed Fabric server. It does not read or modify a semantic model.</p>
        <button type="button" disabled={running} onClick={() => void runProbe()}>
          {running ? 'Testing...' : 'Test server-side Copilot runtime'}
        </button>
        <pre className="whitespace-pre-wrap" role="status">{probe}</pre>
      </main>
    );
  }
  return <HostedChecklist />;
}

export default App;

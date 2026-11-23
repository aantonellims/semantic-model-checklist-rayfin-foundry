#!/usr/bin/env node
// Asks one published agent for a trivial answer and prints one line of JSON: {"ok":true} or {"ok":false,"message":"…"}. It is how deploy-agents.mjs finds out that a model does not take
// the reasoning effort that was asked for (scripts/lib/agent-probe.mjs). Usage: node scripts/probe-agent.mjs --endpoint <Foundry project endpoint> --agent <agent name>
import { azureToken, isMain } from './lib/cli.mjs';
import { probeAgent } from './lib/agent-probe.mjs';

export async function main(argv = process.argv.slice(2)) {
  const value = (name) => { const index = argv.indexOf(`--${name}`); return index >= 0 ? argv[index + 1] : undefined; };
  const endpoint = value('endpoint');
  const agent = value('agent');
  if (!endpoint || !agent) {
    console.log(JSON.stringify({ ok: false, message: 'Usage: node scripts/probe-agent.mjs --endpoint <Foundry project endpoint> --agent <agent name>' }));
    return;
  }
  let token;
  try {
    token = azureToken('https://ai.azure.com');
  } catch (error) {
    console.log(JSON.stringify({ ok: false, message: `No token for the agent endpoint: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}` }));
    return;
  }
  console.log(JSON.stringify(await probeAgent({ endpoint, agent, token })));
}

if (isMain(import.meta.url)) await main();

#!/usr/bin/env node
// Runs checklist items through the deployed Foundry agents from your machine, using your Azure CLI sign-in.
// Useful to debug agents without Rayfin:  node scripts/run-foundry.mjs "<model url>" i09,i13 [--environment smchecklist]
// Requires: `npm run functions:build` in rayfin-app (compiled engine) and Azure AI User on the Foundry project.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [url, itemList, ...rest] = process.argv.slice(2);
if (!url || !itemList) {
  console.error('Usage: node scripts/run-foundry.mjs "<semantic model url>" i09,i13 [--environment <name>] [--summary]');
  process.exit(1);
}
const environment = rest.includes('--environment') ? rest[rest.indexOf('--environment') + 1] : 'smchecklist';
const state = JSON.parse(fs.readFileSync(path.join(root, 'infra', '.deployment', environment, 'state.json'), 'utf8'));
const dist = path.join(root, 'rayfin-app', 'packages', 'functions');
const load = (name) => import(pathToFileURL(path.join(dist, 'dist', name)).href);
const engine = await load('engine.js');
const { SemanticModelClient, parseModelUrl } = await import(pathToFileURL(path.join(dist, 'src', 'core', 'fabric.js')).href);
const { loadChecklist } = await import(pathToFileURL(path.join(dist, 'src', 'core', 'checklist.js')).href);

const az = (resource) => execFileSync(process.platform === 'win32' ? 'cmd.exe' : 'az', [...(process.platform === 'win32' ? ['/c', 'az'] : []), 'account', 'get-access-token', '--resource', resource, '--query', 'accessToken', '-o', 'tsv'], { encoding: 'utf8' }).trim();
const client = { endpoint: state.azure.projectEndpoint, getToken: async () => az('https://ai.azure.com') };
const model = new SemanticModelClient({ ...parseModelUrl(url), getToken: async (resource) => az(resource) });
const info = await model.getInfo();
const sections = loadChecklist(path.join(dist, 'resources', 'checklist.md'), path.join(dist, 'resources', 'checklist-extra.md'));
const wanted = itemList.split(',');
const findings = new Map();
for (const section of sections) {
  const ids = section.items.filter((item) => wanted.includes(item.id)).map((item) => item.id);
  if (!ids.length) continue;
  const started = Date.now();
  const result = await engine.reviewSection(client, { section, itemIds: ids, model, info, skillsDir: path.join(dist, 'resources', 'skills'), timeoutMs: 600_000 });
  console.log(`${section.title} [${engine.agentForSection(section.id)}] ${((Date.now() - started) / 1000).toFixed(0)}s, tools: ${result.toolCalls.length}`);
  for (const [id, finding] of result.findings) {
    findings.set(id, finding);
    console.log(`  ${id} ${finding.status}${finding.fixable ? ' (fixable)' : ''}: ${finding.headline}`);
  }
  const missing = ids.filter((id) => !result.findings.has(id));
  if (missing.length) console.log(`  NO VERDICT: ${missing.join(', ')} (agent said: ${result.text.slice(0, 200)})`);
}
if (rest.includes('--summary')) {
  const text = await engine.summarizeFindings(client, { sections: sections.map((s) => ({ ...s, items: s.items.filter((i) => findings.has(i.id)) })).filter((s) => s.items.length), findings, info, timeoutMs: 300_000 });
  console.log(`\n${text}`);
}

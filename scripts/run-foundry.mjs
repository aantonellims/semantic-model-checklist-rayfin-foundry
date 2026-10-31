#!/usr/bin/env node
// Runs checklist items through the deployed Foundry agents from your machine, using your Azure CLI sign-in.
// Useful to debug agents without Rayfin:  node scripts/run-foundry.mjs "<model url>" i09,i13 [--environment smchecklist]
// Requires: `npm run functions:build` in rayfin-app (compiled engine) and Azure AI User on the Foundry project.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [url, itemList, ...rest] = process.argv.slice(2);
if (!url || !itemList) {
  console.error('Usage: node scripts/run-foundry.mjs "<semantic model url>" i09,i13|all [--environment <name>] [--summary] [--report-dir <path>]');
  process.exit(1);
}
const environment = rest.includes('--environment') ? rest[rest.indexOf('--environment') + 1] : 'smchecklist';
const state = JSON.parse(fs.readFileSync(path.join(root, 'infra', '.deployment', environment, 'state.json'), 'utf8'));
const dist = path.join(root, 'rayfin-app', 'packages', 'functions');
const load = (name) => import(pathToFileURL(path.join(dist, 'dist', name)).href);
const engine = await load('engine.js');
const { PowerBiQueries } = await load('powerbi.js');
const { SemanticModelClient, parseModelUrl } = await import(pathToFileURL(path.join(dist, 'src', 'core', 'fabric.js')).href);
const { loadChecklist } = await import(pathToFileURL(path.join(dist, 'src', 'core', 'checklist.js')).href);

const tokens = new Map();
const az = (resource) => {
  const cached = tokens.get(resource);
  if (cached && cached.until > Date.now()) return cached.value;
  const value = execFileSync(process.platform === 'win32' ? 'cmd.exe' : 'az', [...(process.platform === 'win32' ? ['/c', 'az'] : []), 'account', 'get-access-token', '--resource', resource, '--query', 'accessToken', '-o', 'tsv'], { encoding: 'utf8', timeout: 60_000 }).trim();
  tokens.set(resource, { value, until: Date.now() + 10 * 60_000 });
  return value;
};
const client = { endpoint: state.azure.projectEndpoint, getToken: async () => az('https://ai.azure.com') };
const model = new SemanticModelClient({ ...parseModelUrl(url), getToken: async (resource) => az(resource) });
const info = await model.getInfo();
const queries = new PowerBiQueries({
  workspaceId: model.workspaceId, modelId: model.modelId, modelName: info.displayName,
  getWorkspaceName: () => model.getWorkspaceName(), getToken: async () => az('https://api.fabric.microsoft.com'),
});
model.executeDax = (query, maxRows, signal) => queries.execute(query, maxRows, signal);
const sections = loadChecklist(path.join(dist, 'resources', 'checklist.md'), path.join(dist, 'resources', 'checklist-extra.md')).filter((section) => section.scope === 'model');
const valid = new Set(sections.flatMap((section) => section.items.map((item) => item.id)));
const wanted = itemList === 'all' ? [...valid] : itemList.split(',');
if (wanted.some((id) => !valid.has(id))) throw new Error('Unknown or Data-Agent-only item ID. This harness supports the model checklist; use the app for existing Data Agent reviews.');
const fingerprint = (files) => createHash('sha256').update(JSON.stringify([...files].sort(([a], [b]) => a.localeCompare(b)))).digest('hex');
const before = fingerprint(await model.loadDefinition());
const startedAt = new Date();
const findings = new Map();
let questions;
try {
  for (const section of sections) {
    const ids = section.items.filter((item) => wanted.includes(item.id)).map((item) => item.id);
    if (!ids.length) continue;
    const pending = ids.filter((id) => id !== 'i70');
    const batches = ids.includes('i70') ? [['i70']] : [];
    for (let offset = 0; offset < pending.length; offset += 3) batches.push(pending.slice(offset, offset + 3));
    for (const batch of batches) {
      if (batch.some((id) => /^i7[1-5]$/.test(id)) && !questions) throw new Error('Include i70 to prepare a shared question set before validating i71-i75.');
      const started = Date.now();
      const result = await engine.reviewSection(client, { section, itemIds: batch, model, info, skillsDir: path.join(dist, 'resources', 'skills'), timeoutMs: 190_000, questions });
      if (result.questions) questions = result.questions;
      console.log(`${section.title} [${engine.agentForSection(section.id)}] ${((Date.now() - started) / 1000).toFixed(0)}s, tools: ${result.toolCalls.length}`);
      for (const [id, finding] of result.findings) {
        findings.set(id, finding);
        console.log(`  ${id} ${finding.status}${finding.fixable ? ' (fixable)' : ''}: ${finding.headline}`);
      }
      const missing = batch.filter((id) => !result.findings.has(id));
      if (missing.length) {
        process.exitCode = 1;
        for (const id of missing) console.error(`  ${id} ERROR: ${result.failures.get(id)}`);
      }
    }
  }
} finally {
  await queries.close();
}
let summary = '';
const checkedSections = sections.map((section) => ({ ...section, items: section.items.filter((item) => wanted.includes(item.id)) })).filter((section) => section.items.length);
if (rest.includes('--summary') && !process.exitCode) {
  summary = await engine.summarizeFindings(client, { sections: checkedSections, findings, info, timeoutMs: 150_000 });
  console.log(`\n${summary}`);
}
const fresh = new SemanticModelClient({ ...parseModelUrl(url), getToken: async (resource) => az(resource) });
const after = fingerprint(await fresh.loadDefinition());
if (after !== before) throw new Error('The live source definition changed during validation. Inspect external changes before accepting these results.');
console.log(`Source definition unchanged: ${before}`);
const reportDir = rest.includes('--report-dir') ? rest[rest.indexOf('--report-dir') + 1] : undefined;
if (reportDir) {
  const { renderReportHtml } = await import('../src/reportHtml.js');
  const { renderReport } = await import('../src/reportMarkdown.js');
  const report = { sections: checkedSections, results: Object.fromEntries(findings), info, summary };
  fs.mkdirSync(reportDir, { recursive: true });
  fs.writeFileSync(path.join(reportDir, 'readiness-report.html'), renderReportHtml(report));
  fs.writeFileSync(path.join(reportDir, 'readiness-report.md'), renderReport(report));
  fs.writeFileSync(path.join(reportDir, 'validation.json'), JSON.stringify({
    model: info.displayName, startedAt, finishedAt: new Date(), expected: wanted.length, recorded: findings.size,
    sourceBefore: before, sourceAfter: after, results: [...findings.values()], questions,
  }, null, 2));
  console.log(`Reports written to ${path.resolve(reportDir)}`);
}

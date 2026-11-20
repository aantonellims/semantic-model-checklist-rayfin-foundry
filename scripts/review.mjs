#!/usr/bin/env node
// Runs checklist items through the deployed Foundry agents from your machine, using your Azure CLI sign-in.
// Useful to debug agents without Rayfin:  node scripts/review.mjs "<model url>" i09,i13 [--environment smchecklist]
// A warning or a failure that counted what is already in place prints it next to its headline, and `validation.json` (with --report-dir) keeps it in `results[].progress`.
// Requires: `npm run functions:build` in rayfin-app (compiled engine) and Azure AI User on the Foundry project.
// With --rest-dax the queries of the agents go through the Power BI REST API instead of the Power BI MCP (models in a Premium Per User workspace).
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [url, itemList, ...rest] = process.argv.slice(2);
const USAGE = 'Usage: node scripts/review.mjs "<semantic model url>" i09,i13|all [--data-agent "<Data Agent url>"] [--environment <name>] [--foundry-service-principal] [--rest-dax] [--summary] [--report-dir <path>] [--step-seconds <n>]';
if (process.argv.slice(2).includes('--help')) {
  console.log(USAGE);
  process.exit(0);
}
if (!url || !itemList) {
  console.error(USAGE);
  process.exit(1);
}
const environment = rest.includes('--environment') ? rest[rest.indexOf('--environment') + 1] : 'smchecklist';
const state = JSON.parse(fs.readFileSync(path.join(root, 'infra', '.deployment', environment, 'state.json'), 'utf8'));
const dist = path.join(root, 'rayfin-app', 'packages', 'functions');
const load = (name) => import(pathToFileURL(path.join(dist, 'dist', name)).href);
const engine = await load('engine.js');
const { PowerBiQueries, readOnlyDax, readServiceCopilot } = await load('powerbi.js');
const { SemanticModelClient, parseModelUrl, parseDataAgentUrl, fetchItemDefinition } = await import(pathToFileURL(path.join(dist, 'src', 'core', 'fabric.js')).href);

const tokens = new Map();
const az = (resource) => {
  const cached = tokens.get(resource);
  if (cached && cached.until > Date.now()) return cached.value;
  const value = execFileSync(process.platform === 'win32' ? 'cmd.exe' : 'az', [...(process.platform === 'win32' ? ['/c', 'az'] : []), 'account', 'get-access-token', '--resource', resource, '--query', 'accessToken', '-o', 'tsv'], { encoding: 'utf8', timeout: 60_000 }).trim();
  tokens.set(resource, { value, until: Date.now() + 10 * 60_000 });
  return value;
};
const { foundryClient, AGENT_NAMES } = await load('foundry.js');
const { describeProgress, progressPercent } = await load('progress.js');
const { HEAVY_ITEMS } = await load('foundryGuidance.js');
const { scanReportMeasures } = await load('reports.js');
const { readGitConnection } = await load('evidence.js');
const stepSeconds = rest.includes('--step-seconds') ? Number(rest[rest.indexOf('--step-seconds') + 1]) : 190;
const client = rest.includes('--foundry-service-principal') ? foundryClient({ Secrets: {
  FOUNDRY_PROJECT_ENDPOINT: state.azure.projectEndpoint,
  FOUNDRY_TENANT_ID: state.servicePrincipal.tenantId,
  FOUNDRY_CLIENT_ID: state.servicePrincipal.clientId,
  FOUNDRY_CLIENT_SECRET: state.servicePrincipal.clientSecret,
} }) : { endpoint: state.azure.projectEndpoint, runtime: 'copilot', getToken: async () => az('https://ai.azure.com') };
const model = new SemanticModelClient({ ...parseModelUrl(url), getToken: async (resource) => az(resource) });
const info = await model.getInfo();
// A model in a Premium Per User workspace cannot be reached through the Power BI MCP (it answers 401): --rest-dax sends the queries of the agents through the
// Power BI REST API (executeQueries) with your Azure CLI sign-in instead, for the same read-only DAX.
const restQueries = {
  async execute(query, maxRows = 100, signal = AbortSignal.timeout(180_000)) {
    const dax = readOnlyDax(query);
    const started = Date.now();
    const response = await fetch(`https://api.powerbi.com/v1.0/myorg/groups/${model.workspaceId}/datasets/${model.modelId}/executeQueries`, {
      method: 'POST', signal, headers: { Authorization: `Bearer ${az('https://analysis.windows.net/powerbi/api')}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ queries: [{ query: dax }], serializerSettings: { includeNulls: true } }),
    });
    const body = await response.json().catch(() => ({}));
    const failure = body.results?.[0]?.error ?? body.error;
    if (!response.ok || failure) {
      const detail = failure?.['pbi.error']?.details?.find((entry) => entry.code === 'DetailsMessage')?.detail?.value ?? failure?.message ?? `HTTP ${response.status}`;
      throw new Error(`Power BI: ${String(detail).slice(0, 600)}`);
    }
    const rows = body.results?.[0]?.tables?.[0]?.rows ?? [];
    const elapsed = Date.now() - started;
    return { rowCount: rows.length, rows: rows.slice(0, maxRows), isTruncated: rows.length > maxRows, executionTimeMs: elapsed, requestTimeMs: elapsed };
  },
  async close() {},
};
const makeQueries = () => (rest.includes('--rest-dax') ? restQueries : new PowerBiQueries({
  workspaceId: model.workspaceId, modelId: model.modelId, modelName: info.displayName,
  getWorkspaceName: () => model.getWorkspaceName(), getToken: async () => az('https://api.fabric.microsoft.com'),
}));
let queries = makeQueries();
model.executeDax = (query, maxRows, signal) => queries.execute(query, maxRows, signal);
// Mirrors the app: the definition does not return the verified answers that were created in Power BI, so Power BI's own export of them is asked once, when the model is read.
const exporter = new PowerBiQueries({
  workspaceId: model.workspaceId, modelId: model.modelId, modelName: info.displayName,
  getWorkspaceName: () => model.getWorkspaceName(), getToken: async () => az('https://api.fabric.microsoft.com'),
});
model.service = await readServiceCopilot(exporter);
await exporter.close();
console.log(`Verified answers (Power BI's export): ${model.service.state === 'read' ? `${model.service.verifiedAnswers.length} found` : `could not be read (${model.service.reason})`}`);
const dataAgentUrl = rest.includes('--data-agent') ? rest[rest.indexOf('--data-agent') + 1] : undefined;
// Mirrors the app: with a Data Agent the Data Agent sections are in scope, and its definition is read with the signed-in user's access.
const dataAgent = dataAgentUrl ? await (async () => {
  const target = parseDataAgentUrl(dataAgentUrl);
  return { url: target.url, workspaceId: target.workspaceId, files: await fetchItemDefinition({ ...target, getToken: async (resource) => az(resource) }) };
})() : undefined;
// The sections come from the same function as the app's, so the agents see the same wording of every row.
const { scoped } = await load('runs.js');
const sections = scoped(dataAgent?.url ?? '');
const valid = new Set(sections.flatMap((section) => section.items.map((item) => item.id)));
const wanted = itemList === 'all' ? [...valid] : itemList.split(',');
if (wanted.some((id) => !valid.has(id))) throw new Error('Unknown item ID, or a Data Agent item without --data-agent.');
// Mirrors the app: the reports connected to the model are scanned with the signed-in user's access and handed to the report-measure and the visual-title checks.
const reportScan = wanted.some((id) => engine.REPORT_ITEMS.has(id) || engine.VISUAL_ITEMS.has(id)) ? await scanReportMeasures({ workspaceId: model.workspaceId, modelId: model.modelId, token: az('https://api.fabric.microsoft.com') }) : undefined;
if (reportScan) console.log(`Report scan: ${reportScan.inspected} of ${reportScan.total} reports inspected, ${reportScan.connected} connected, ${reportScan.reports.flatMap((report) => report.measures).length} report-level measures, ${reportScan.reports.reduce((total, report) => total + (report.visuals?.data ?? 0), 0)} visuals that show data${reportScan.error ? `, error: ${reportScan.error}` : ''}`);
const git = wanted.includes('i54') ? await Promise.all([
  ...(dataAgent ? [readGitConnection(az('https://api.fabric.microsoft.com'), dataAgent.workspaceId, 'Data Agent')] : []),
  ...(dataAgent?.workspaceId.toLowerCase() === model.workspaceId.toLowerCase() ? [] : [readGitConnection(az('https://api.fabric.microsoft.com'), model.workspaceId, 'Semantic model')]),
]) : undefined;
const fingerprint = (files) => createHash('sha256').update(JSON.stringify([...files].sort(([a], [b]) => a.localeCompare(b)))).digest('hex');
const before = fingerprint(await model.loadDefinition());
const startedAt = new Date();
const findings = new Map();
const failures = new Map();
const conversations = {};
const toolCalls = [];
let questions;
try {
  for (const section of sections) {
    const ids = section.items.filter((item) => wanted.includes(item.id)).map((item) => item.id);
    if (!ids.length) continue;
    const pending = ids.filter((id) => id !== 'i70');
    // Mirrors the app: cheap checks share a step three at a time, then each check that runs live queries gets a step to itself.
    const light = pending.filter((id) => !HEAVY_ITEMS.has(id));
    const heavy = pending.filter((id) => HEAVY_ITEMS.has(id));
    const batches = ids.includes('i70') ? [['i70']] : [];
    for (let offset = 0; offset < light.length; offset += 3) batches.push(light.slice(offset, offset + 3));
    for (const id of heavy) batches.push([id]);
    const runBatch = async (batch) => {
      // Mirrors the app: every step opens its own Power BI query session, so one that Power BI has ended cannot fail the steps that follow it.
      await queries.close().catch(() => undefined);
      queries = makeQueries();
      const started = Date.now();
      const result = await engine.reviewSection(client, {
        section, itemIds: batch, model, info, skillsDir: path.join(dist, 'resources', 'skills'), timeoutMs: stepSeconds * 1000, questions, reportScan, git,
        dataAgent: dataAgent ? { url: dataAgent.url, files: dataAgent.files } : undefined,
        findings: [...findings].map(([itemId, finding]) => ({ itemId, status: finding.status, headline: finding.headline })),
      });
      if (result.questions) questions = result.questions;
      Object.assign(conversations, result.conversations);
      toolCalls.push(...result.toolCalls);
      console.log(`${section.title} [${engine.agentForSection(section.id)}] ${((Date.now() - started) / 1000).toFixed(0)}s, tools: ${result.toolCalls.length}`);
      for (const [id, finding] of result.findings) {
        findings.set(id, finding);
        failures.delete(id);
        console.log(`  ${id} ${finding.status}${finding.fixable ? ' (fixable)' : ''}: ${finding.headline}${finding.progress ? ` [${progressPercent(finding.progress)} % in place: ${describeProgress(finding.progress)}]` : ''}`);
      }
      const missing = batch.filter((id) => !result.findings.has(id));
      for (const id of missing) failures.set(id, result.failures.get(id) || 'No verdict was recorded.');
      return missing;
    };
    for (const batch of batches) {
      if (batch.some((id) => /^i7[1-5]$/.test(id)) && !questions) {
        process.exitCode = 1;
        for (const id of batch) {
          failures.set(id, 'Question preparation did not produce a saved set; run i70 successfully before this dependent check.');
          console.error(`  ${id} ERROR: ${failures.get(id)}`);
        }
        continue;
      }
      let missing = await runBatch(batch);
      // Mirrors the app: a heavy check can need the whole step budget on its own, so each unfinished item gets one solo retry.
      if (batch.length > 1) {
        const solo = [];
        for (const id of missing) solo.push(...await runBatch([id]));
        missing = solo;
      }
      if (missing.length) {
        process.exitCode = 1;
        for (const id of missing) console.error(`  ${id} ERROR: ${failures.get(id)}`);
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
  const core = (name) => import(pathToFileURL(path.join(dist, 'src', 'core', name)).href);
  const { renderReportHtml } = await core('reportHtml.js');
  const { renderReport } = await core('reportMarkdown.js');
  const report = { sections: checkedSections, results: Object.fromEntries(findings), info, summary };
  fs.mkdirSync(reportDir, { recursive: true });
  fs.writeFileSync(path.join(reportDir, 'readiness-report.html'), renderReportHtml(report));
  fs.writeFileSync(path.join(reportDir, 'readiness-report.md'), renderReport(report));
  fs.writeFileSync(path.join(reportDir, 'validation.json'), JSON.stringify({
    model: info.displayName, startedAt, finishedAt: new Date(), expected: wanted.length, recorded: findings.size,
    sourceBefore: before, sourceAfter: after, results: [...findings.values()], questions,
    runtime: 'microsoft_copilot_preview', agents: AGENT_NAMES, conversations, toolCalls,
    executionErrors: Object.fromEntries(failures),
  }, null, 2));
  console.log(`Reports written to ${path.resolve(reportDir)}`);
}

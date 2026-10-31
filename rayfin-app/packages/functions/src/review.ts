import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { resourceDir } from './resources.js';
import { gzipSync, gunzipSync, strFromU8, strToU8 } from 'fflate';
import { AudienceType, type RayfinContext } from '@microsoft/fabric-user-data-functions';
import type { UniversalAppSchema } from '@rayfin-app/shared';
import { loadChecklist } from './core/checklist.js';
import { SemanticModelClient, parseModelUrl, parseDataAgentUrl, fetchItemDefinition } from './core/fabric.js';
import { renderItemHtml, renderReportHtml } from './core/reportHtml.js';
import { DIFF_CSS, renderDiffHtml, toPatch, toZip } from './core/fixes.js';
import { ownerId, readArtifact, writeArtifact, type StoreContext } from './store.js';
import { AGENT_NAMES, existingAgents, foundryClient, requiredSecret } from './foundry.js';
import { proposeFix, questionCases, reviewSection, STATUSES, summarizeFindings, type Finding, type QuestionCase, type Section, type Status } from './engine.js';
import { PowerBiQueries } from './powerbi.js';
import { publicError } from './errors.js';

type FabricContext = RayfinContext<UniversalAppSchema, AudienceType.Fabric>;
const checklist = (): Section[] => {
  const dir = resourceDir();
  return loadChecklist(join(dir, 'checklist.md'), join(dir, 'checklist-extra.md')) as Section[];
};
const scoped = (url: string) => checklist().filter((section) => section.scope !== 'dataagent' || !!url);
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

// One function invocation must finish inside Fabric's 250 s ceiling, including the database writes.
const REVIEW_TIMEOUT_MS = 190_000;
const FIX_TIMEOUT_MS = 190_000;
const SUMMARY_TIMEOUT_MS = 150_000;

function decodeFiles(value: unknown): Map<string, string> {
  if (!Array.isArray(value) || value.length > 2000) throw new Error('Stored definition file list is invalid.');
  const files = new Map<string, string>();
  for (const pair of value) {
    if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' || typeof pair[1] !== 'string') {
      throw new Error('Stored definition file content is invalid.');
    }
    files.set(pair[0], pair[1]);
  }
  return files;
}

const configuredModel = (ctx: StoreContext) => requiredSecret(ctx, 'FOUNDRY_MODEL_DEPLOYMENT');

export async function hostedState(ctx: StoreContext): Promise<string> {
  const runs = await ctx.getDataClient().ReviewRun.select(['id', 'displayName', 'modelUrl', 'dataAgentUrl', 'agentModel', 'status', 'createdAt'])
    .orderBy({ createdAt: 'desc' }).first(1).execute();
  return JSON.stringify({ sections: checklist(), run: runs[0] ?? null, owner: ownerId(ctx) });
}

/** Reports whether Foundry is reachable and which checklist agents exist, without exposing any credential. */
export async function foundryStatus(ctx: StoreContext): Promise<string> {
  let model = '';
  try {
    model = configuredModel(ctx);
    const client = foundryClient(ctx);
    const found = await existingAgents(client);
    const missing = Object.values(AGENT_NAMES).filter((name) => !found.includes(name));
    return JSON.stringify({ ready: missing.length === 0, model, agents: found, missing, message: missing.length ? `Missing Foundry agents: ${missing.join(', ')}. Run the deployment script.` : '' });
  } catch (error) {
    console.error('Foundry health check failed.');
    return JSON.stringify({ ready: false, model, agents: [], missing: [], message: publicError(error) });
  }
}

function modelClient(url: string, ctx: FabricContext) {
  return new SemanticModelClient({
    ...parseModelUrl(url),
    signal: AbortSignal.timeout(190_000),
    // The app owner's Fabric identity reads the definition and runs read-only DAX; no other resource is available.
    getToken: async (resource: string) => {
      if (resource !== 'https://api.fabric.microsoft.com') throw new Error('Only Fabric access is available to the checklist agents.');
      return ctx.Tokens.Fabric;
    },
  });
}

export async function prepareReview(ctx: FabricContext, modelUrl: string, dataAgentUrl: string): Promise<string> {
  if (typeof modelUrl !== 'string' || typeof dataAgentUrl !== 'string' || !modelUrl.trim()) throw new Error('Provide a semantic model URL and an optional Data Agent URL as text.');
  modelUrl = modelUrl.trim();
  dataAgentUrl = dataAgentUrl.trim();
  if (modelUrl.length > 2048 || dataAgentUrl.length > 2048) throw new Error('Review input is too long.');
  const model = modelClient(modelUrl, ctx);
  const info = await model.getInfo();
  if (!isRecord(info) || typeof info.id !== 'string' || typeof info.displayName !== 'string') throw new Error('Fabric returned invalid model metadata.');
  const files = await model.loadDefinition();
  const id = randomUUID();
  await ctx.getDataClient().ReviewRun.create({
    id, owner_id: ownerId(ctx), modelUrl, dataAgentUrl, agentModel: configuredModel(ctx).slice(0, 128),
    displayName: info.displayName, status: 'preparing', createdAt: new Date(),
  });
  try {
    const snapshot = JSON.stringify({ info, files: [...files] });
    if (snapshot.length > 8_000_000) throw new Error('The model definition exceeds the hosted review limit of eight million characters.');
    await writeArtifact(ctx, id, 'model-definition', Buffer.from(gzipSync(strToU8(snapshot))).toString('base64'));
    if (dataAgentUrl) {
      const agent = parseDataAgentUrl(dataAgentUrl);
      const agentFiles = await fetchItemDefinition({ ...agent, getToken: model.getToken, signal: model.signal });
      await writeArtifact(ctx, id, 'data-agent-definition', Buffer.from(gzipSync(strToU8(JSON.stringify([...agentFiles])))).toString('base64'));
    }
    await ctx.getDataClient().ReviewRun.update({ id }, { status: 'ready' });
    return await reviewState(ctx, id);
  } catch (error) {
    await ctx.getDataClient().ReviewRun.update({ id }, { status: 'error' });
    throw error;
  }
}

async function loadRun(ctx: StoreContext, id: string) {
  // Rayfin 1.36.2 findById() selects only the primary key, so fields are always selected explicitly.
  const rows = await ctx.getDataClient().ReviewRun.select([
    'id', 'modelUrl', 'dataAgentUrl', 'agentModel', 'displayName', 'status', 'createdAt',
  ]).where({ id: { eq: id } }).first(1).execute();
  const run = rows[0];
  if (!run || ['preparing', 'error'].includes(run.status)) throw new Error('Load the semantic model successfully before running checks.');
  return run;
}

async function loadSnapshot(ctx: StoreContext, id: string) {
  const run = await loadRun(ctx, id);
  const snapshot: unknown = JSON.parse(strFromU8(gunzipSync(Buffer.from(await readArtifact(ctx, id, 'model-definition'), 'base64'))));
  if (!isRecord(snapshot) || !isRecord(snapshot.info) || typeof snapshot.info.displayName !== 'string' || typeof snapshot.info.id !== 'string') {
    throw new Error('Stored model definition is invalid.');
  }
  return { run, files: decodeFiles(snapshot.files), info: { id: snapshot.info.id, displayName: snapshot.info.displayName } };
}

async function loadModel(ctx: FabricContext, id: string) {
  const { run, info, files } = await loadSnapshot(ctx, id);
  const model = modelClient(run.modelUrl, ctx);
  model.info = info;
  model.files = files;
  const queries = new PowerBiQueries({
    workspaceId: model.workspaceId, modelId: model.modelId, modelName: info.displayName,
    getWorkspaceName: () => model.getWorkspaceName(), getToken: async () => ctx.Tokens.Fabric,
  });
  return {
    run, model: Object.assign(model, {
      executeDax: (query: string, maxRows?: number, signal?: AbortSignal) => queries.execute(query, maxRows, signal),
    }),
    queries, info,
  };
}

async function findings(ctx: StoreContext, runId: string) {
  return await ctx.getDataClient().ReviewFinding.select([
    'id', 'runId', 'itemId', 'status', 'headline', 'evidence', 'recommendation', 'fixable', 'updatedAt',
  ]).where({ runId: { eq: runId } }).first(100).execute();
}

export async function reviewState(ctx: StoreContext, id: string): Promise<string> {
  const run = await loadRun(ctx, id);
  const results = await findings(ctx, id);
  const artifacts = results.some((finding) => finding.itemId === 'i70' && finding.status !== 'error')
    ? await ctx.getDataClient().AgentArtifact.select(['id']).where({ referenceId: { eq: id }, name: { eq: 'validation-questions' } }).first(1).execute()
    : [];
  return JSON.stringify({ run, sections: scoped(run.dataAgentUrl), results, questionsReady: artifacts.length > 0 });
}

export async function runReviewItems(ctx: FabricContext, id: string, itemIds: string[]): Promise<string> {
  if (!Array.isArray(itemIds) || itemIds.length < 1 || itemIds.length > 3 || new Set(itemIds).size !== itemIds.length) {
    throw new Error('Run between one and three distinct checklist items per invocation.');
  }
  const { run, model, info, queries } = await loadModel(ctx, id);
  const sections = scoped(run.dataAgentUrl);
  const valid = new Set(sections.flatMap((section) => section.items.map((item) => item.id)));
  if (itemIds.some((item) => !valid.has(item))) throw new Error('Unknown or out-of-scope checklist item.');
  const targets = sections.filter((section) => section.items.some((item) => itemIds.includes(item.id)));
  if (targets.length !== 1) throw new Error('Each bounded invocation must target items from one checklist section.');
  if (itemIds.includes('i70') && itemIds.length !== 1) throw new Error('Prepare the validation questions (i70) before running the dependent checks.');
  let questions: QuestionCase[] | undefined;
  if (itemIds.some((item) => /^i7[1-5]$/.test(item))) {
    if (!(await findings(ctx, id)).some((finding) => finding.itemId === 'i70' && finding.status !== 'error')) {
      throw new Error('Run question preparation (i70) before the validation checks.');
    }
    questions = questionCases(JSON.parse(await readArtifact(ctx, id, 'validation-questions')));
  }
  let dataAgent: { url: string; files: Map<string, string> } | undefined;
  if (run.dataAgentUrl) {
    dataAgent = { url: run.dataAgentUrl, files: decodeFiles(JSON.parse(strFromU8(gunzipSync(Buffer.from(await readArtifact(ctx, id, 'data-agent-definition'), 'base64'))))) };
  }
  const data = ctx.getDataClient();
  await data.ReviewRun.update({ id }, { status: 'partial' });
  const result = await (async () => {
    try {
      return await reviewSection(foundryClient(ctx), {
        section: targets[0], itemIds, model, info, skillsDir: join(resourceDir(), 'skills'),
        timeoutMs: REVIEW_TIMEOUT_MS, dataAgent, questions,
      });
    } finally {
      await queries.close();
    }
  })();
  if (result.questions) {
    await writeArtifact(ctx, id, 'validation-questions', JSON.stringify(result.questions));
    for (const previous of (await findings(ctx, id)).filter((finding) => /^i7[1-5]$/.test(finding.itemId))) {
      await data.ReviewFinding.update({ id: previous.id }, {
        status: 'error', headline: 'The question set changed. Run this validation again.', fixable: false,
        evidence: '- **Reason:** This result used an older set of questions.',
        recommendation: '- Re-run this check to validate the saved question set.', updatedAt: new Date(),
      });
    }
  }
  for (const itemId of itemIds) {
    const finding = result.findings.get(itemId) ?? {
      itemId, status: 'error', fixable: false,
      headline: 'The agent could not complete this check.',
      evidence: `- **Reason:** ${(result.failures.get(itemId) ?? 'no verdict was returned within the time available').slice(0, 300)}`,
      recommendation: '- **Run this check again** with the Re-run button; if it keeps failing, review it manually.',
    };
    const digest = createHash('sha256').update(`${id}:${itemId}`).digest('hex').slice(0, 32);
    const findingId = `${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20)}`;
    const fields = {
      status: finding.status, headline: finding.headline.slice(0, 256), evidence: finding.evidence.slice(0, 4000),
      recommendation: finding.recommendation.slice(0, 3000), fixable: finding.fixable, updatedAt: new Date(),
    };
    const existing = await data.ReviewFinding.select(['id']).where({ id: { eq: findingId } }).first(1).execute();
    if (existing.length) await data.ReviewFinding.update({ id: findingId }, fields);
    else await data.ReviewFinding.create({ id: findingId, owner_id: ownerId(ctx), runId: id, itemId, ...fields });
  }
  const state = JSON.parse(await reviewState(ctx, id)) as Record<string, unknown>;
  return JSON.stringify({ ...state, errors: Object.fromEntries(result.failures), tools: result.toolCalls.slice(0, 40) });
}

export async function itemDetails(ctx: StoreContext, id: string, itemId: string): Promise<string> {
  const run = await loadRun(ctx, id);
  const item = scoped(run.dataAgentUrl).flatMap((section) => section.items).find((candidate) => candidate.id === itemId);
  const finding = (await findings(ctx, id)).find((candidate) => candidate.itemId === itemId);
  if (!item || !finding) throw new Error('Run this checklist item before opening its details.');
  return renderItemHtml(item, finding);
}

export async function summarizeReview(ctx: StoreContext, id: string): Promise<string> {
  const run = await loadRun(ctx, id);
  const info = { displayName: run.displayName };
  const sections = scoped(run.dataAgentUrl);
  const rows = await findings(ctx, id);
  if (sections.some((section) => section.items.some((item) => !rows.some((row) => row.itemId === item.id)))) {
    throw new Error('Run all checklist items before generating the executive summary.');
  }
  if (rows.some((row) => !STATUSES.includes(row.status as Status))) throw new Error('Retry the failed checks before generating an executive summary.');
  const completed = rows.map((row): [string, Finding] => [row.itemId, {
    itemId: row.itemId, status: row.status as Status, headline: row.headline, evidence: row.evidence,
    recommendation: row.recommendation, fixable: row.fixable,
  }]);
  const summary = await summarizeFindings(foundryClient(ctx), {
    sections, info, timeoutMs: SUMMARY_TIMEOUT_MS,
    findings: new Map(completed),
  });
  if (!summary.trim()) throw new Error('The agent returned an empty summary. Retry summary generation.');
  await writeArtifact(ctx, id, 'summary', summary);
  await ctx.getDataClient().ReviewRun.update({ id }, { status: 'complete' });
  return summary;
}

export async function reviewReport(ctx: StoreContext, id: string): Promise<string> {
  const run = await loadRun(ctx, id);
  const rows = await findings(ctx, id);
  const total = scoped(run.dataAgentUrl).reduce((sum, section) => sum + section.items.length, 0);
  const summary = run.status === 'complete'
    ? await readArtifact(ctx, id, 'summary')
    : `### Partial review\n${rows.length} of ${total} checks have results. The executive summary is not yet available.`;
  const report = {
    sections: scoped(run.dataAgentUrl), results: Object.fromEntries(rows.map((row) => [row.itemId, row])),
    info: { displayName: run.displayName }, summary,
  };
  const { renderReport } = await import('./core/reportMarkdown.js');
  return JSON.stringify({ html: renderReportHtml(report), markdown: renderReport(report) });
}

export async function previewReviewFix(ctx: StoreContext, id: string, itemId: string): Promise<string> {
  const { run, files, info } = await loadSnapshot(ctx, id);
  const item = scoped(run.dataAgentUrl).flatMap((section) => section.items).find((candidate) => candidate.id === itemId);
  const finding = (await findings(ctx, id)).find((candidate) => candidate.itemId === itemId);
  if (!item || !finding?.fixable) throw new Error('This finding does not support a model-definition fix preview.');
  const fix = await proposeFix(foundryClient(ctx), {
    model: { loadDefinition: async () => files }, item, finding, info,
    skillsDir: join(resourceDir(), 'skills'), timeoutMs: FIX_TIMEOUT_MS,
  });
  return JSON.stringify({
    summary: fix.summary, warnings: fix.warnings, noFix: fix.noFix,
    html: `<style>${DIFF_CSS}</style>${renderDiffHtml(fix.changes)}`,
    patch: toPatch(fix.changes), zip: Buffer.from(toZip(fix.files)).toString('base64'),
  });
}

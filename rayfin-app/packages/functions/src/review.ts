import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { resourceDir } from './resources.js';
import { gzipSync, gunzipSync, strFromU8, strToU8 } from 'fflate';
import { SemanticModelClient, parseModelUrl, parseDataAgentUrl, fetchItemDefinition } from './core/fabric.js';
import { renderItemHtml, renderReportHtml } from './core/reportHtml.js';
import { DIFF_CSS, renderDiffHtml, toPatch, toZip } from './core/fixes.js';
import { deterministicId, ownerId, readArtifact, writeArtifact, type StoreContext } from './store.js';
import { AGENT_NAMES, existingAgents, foundryClient, requiredSecret } from './foundry.js';
import { proposeFix, questionCases, reviewSection, REPORT_ITEMS, STATUSES, summarizeFindings, VISUAL_ITEMS, type Finding, type QuestionCase, type Status } from './engine.js';
import { scanReportMeasures, type ReportScan } from './reports.js';
import { readGitConnection, type GitState } from './evidence.js';
import { PowerBiQueries } from './powerbi.js';
import { startStepTrace, STEP_TRACE_ARTIFACT, type StepTrace } from './stepTrace.js';
import { within } from './deadline.js';
import { describeTokenWindow } from './sessionToken.js';
import { failedVerdict, keptEvidence, openVerdicts, sealVerdicts, type Verdict } from './verdicts.js';
import { boundWorkspaceName } from './workspaceName.js';
import { publicError } from './errors.js';
import { checklist, findings, loadRun, scoped } from './runs.js';
import { hasRunIdentity, invalidateStaleSignoff, remediationReport, remediationState, requireRunIdentity, saveRunIdentity } from './remediation.js';
import { verifyModelAccess } from './approval.js';
import { authSettings, requiredUserAuth, userAuthConfig, userTokenProvider, validateUserToken } from './userAuth.js';
import { withRoute } from './routes.js';

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

// One function invocation must finish inside Fabric's 250 s ceiling, including the database writes.
const REVIEW_TIMEOUT_MS = 190_000;
/** Everything before the agent starts (access check, loading the snapshot, evidence) counts against the same invocation: the agent gets what is left of this. */
const INVOCATION_BUDGET_MS = 195_000;
const MIN_AGENT_MS = 30_000;

/** The time the agent may use, given when the invocation started. */
export const agentBudget = (invocationStartedAt: number, now = Date.now()) =>
  Math.max(MIN_AGENT_MS, Math.min(REVIEW_TIMEOUT_MS, INVOCATION_BUDGET_MS - (now - invocationStartedAt)));
/** The checks that run queries and use the saved question set when there is one: the Data Agent testing checks, and the phrasing stability check (i76). */
const TESTING_ITEMS = /^i(40|45|46|47|49|50|51|52|76)$/;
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
  const latest = runs[0];
  // The app offers the last review for resuming only when it can be continued: it finished loading and records who started it.
  const resumable = !!latest && latest.status !== 'preparing' && latest.status !== 'error' && await hasRunIdentity(ctx, latest.id);
  return JSON.stringify({ sections: checklist(), run: resumable ? latest : null, owner: ownerId(ctx), auth: authSettings(userAuthConfig(ctx)) });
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

export function modelClient(url: string, userToken: string) {
  return new SemanticModelClient({
    ...parseModelUrl(url),
    signal: AbortSignal.timeout(190_000),
    // The signed-in user's own Fabric identity reads the definition and runs read-only DAX, so access follows that user's permissions.
    getToken: userTokenProvider(userToken),
  });
}

export async function prepareReview(ctx: StoreContext, modelUrl: string, dataAgentUrl: string, userToken: string): Promise<string> {
  if (typeof modelUrl !== 'string' || typeof dataAgentUrl !== 'string' || !modelUrl.trim()) throw new Error('Select a semantic model and, optionally, a Data Agent.');
  const identity = validateUserToken(userToken, requiredUserAuth(ctx));
  modelUrl = modelUrl.trim();
  dataAgentUrl = dataAgentUrl.trim();
  if (modelUrl.length > 2048 || dataAgentUrl.length > 2048) throw new Error('Review input is too long.');
  const model = modelClient(modelUrl, userToken);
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
    await saveRunIdentity(ctx, id, identity, createHash('sha256').update(snapshot).digest('hex'));
    await ctx.getDataClient().ReviewRun.update({ id }, { status: 'ready' });
    return await reviewState(ctx, id);
  } catch (error) {
    await ctx.getDataClient().ReviewRun.update({ id }, { status: 'error' });
    throw error;
  }
}

export async function loadSnapshot(ctx: StoreContext, id: string) {
  const run = await loadRun(ctx, id);
  const snapshot: unknown = JSON.parse(strFromU8(gunzipSync(Buffer.from(await readArtifact(ctx, id, 'model-definition'), 'base64'))));
  if (!isRecord(snapshot) || !isRecord(snapshot.info) || typeof snapshot.info.displayName !== 'string' || typeof snapshot.info.id !== 'string') {
    throw new Error('Stored model definition is invalid.');
  }
  return { run, files: decodeFiles(snapshot.files), info: { id: snapshot.info.id, displayName: snapshot.info.displayName } };
}

export async function loadModel(ctx: StoreContext, id: string, userToken: string) {
  const { run, info, files } = await loadSnapshot(ctx, id);
  const model = modelClient(run.modelUrl, userToken);
  model.info = info;
  model.files = files;
  boundWorkspaceName(model);
  const queries = new PowerBiQueries({
    workspaceId: model.workspaceId, modelId: model.modelId, modelName: info.displayName,
    getWorkspaceName: () => model.getWorkspaceName(), getToken: async () => userToken,
  });
  return {
    run, model: Object.assign(model, {
      executeDax: (query: string, maxRows?: number, signal?: AbortSignal) => queries.execute(query, maxRows, signal),
    }),
    queries, info,
  };
}

export async function reviewState(ctx: StoreContext, id: string): Promise<string> {
  const run = await loadRun(ctx, id);
  const results = await findings(ctx, id);
  const artifacts = results.some((finding) => finding.itemId === 'i70' && finding.status !== 'error')
    ? await ctx.getDataClient().AgentArtifact.select(['id']).where({ referenceId: { eq: id }, name: { eq: 'validation-questions' } }).first(1).execute()
    : [];
  return JSON.stringify({ run, sections: scoped(run.dataAgentUrl), results: results.map(withRoute), questionsReady: artifacts.length > 0, ...(await remediationState(ctx, id)) });
}

/** What one invocation shares with the function that wraps it: when it began, its trace once the caller is known to own the run, the verdicts once the agent has given them, and whether the step went wrong. */
interface StepState { startedAt: number; trace?: StepTrace; pending?: PendingVerdicts; problem?: boolean }
/** The agent's work as it exists between the end of its run and the moment it is saved. */
interface PendingVerdicts { verdicts: Verdict[]; errors: Record<string, string>; tools: string[] }

/** The platform ends an invocation at 250 s and the page stops waiting at 245 s: a step answers before either, so one that is stuck can still say where. */
const STEP_DEADLINE_MS = 230_000;
/** How the page recognises a step that ran out of time, wherever it was; it matches this wording. */
export const STEP_TIMED_OUT = 'The step did not finish in time';

export async function runReviewItems(ctx: StoreContext, id: string, itemIds: string[], userToken: string, options: { deadlineMs?: number } = {}): Promise<string> {
  const step: StepState = { startedAt: Date.now() };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<string>((resolve, reject) => {
    timer = setTimeout(() => {
      // Past the agent's run the verdicts exist, so they go back to the page rather than being lost with the step.
      step.problem = true;
      if (step.pending) {
        try {
          resolve(unsavedAnswer(ctx, id, step, step.pending, new Error('the step ran out of time before its results were saved')));
          return;
        } catch {
          // Without the seal the step can only report that it ran out of time.
        }
      }
      reject(new Error(`${STEP_TIMED_OUT} (${step.trace?.recent(4) || 'it had not started yet'}). Whatever it saved is kept.`));
    }, options.deadlineMs ?? STEP_DEADLINE_MS);
  });
  try {
    const answer = await Promise.race([runStep(ctx, id, itemIds, userToken, step), deadline]);
    await step.trace?.finish('answered', { problem: step.problem });
    return answer;
  } catch (error) {
    await step.trace?.finish(`failed: ${publicError(error).slice(0, 100)}`, { problem: true });
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function unsavedAnswer(ctx: StoreContext, id: string, step: StepState, pending: PendingVerdicts, error: unknown): string {
  const saveError = publicError(error).slice(0, 300);
  return JSON.stringify({
    unsaved: sealVerdicts(ctx, id, pending.verdicts, { ...step.trace?.describe(), saveError }), saveError, errors: pending.errors, tools: pending.tools,
  });
}

async function runStep(ctx: StoreContext, id: string, itemIds: string[], userToken: string, step: StepState): Promise<string> {
  if (!Array.isArray(itemIds) || itemIds.length < 1 || itemIds.length > 3 || new Set(itemIds).size !== itemIds.length) {
    throw new Error('Run between one and three distinct checklist items per invocation.');
  }
  await requireRunIdentity(ctx, id, validateUserToken(userToken, requiredUserAuth(ctx)));
  // Only a caller that owns the run gets a trace, and the trace is the one place that shows where a step that disappeared stopped.
  step.trace = startStepTrace(ctx, id, itemIds, { opening: [describeTokenWindow(ctx.accessToken)] });
  const note = (event: string, unusual?: boolean) => step.trace?.note(event, unusual);
  // Fail fast, with a clear message, if the token is not genuine or the user has lost access to the model.
  const target = parseModelUrl((await loadRun(ctx, id)).modelUrl);
  await verifyModelAccess(userToken, target.workspaceId, target.modelId);
  note('access confirmed');
  const { run, model, info, queries } = await loadModel(ctx, id, userToken);
  note('model loaded');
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
  } else if (itemIds.some((item) => TESTING_ITEMS.test(item))) {
    // The Data Agent testing checks use the saved question set when the review has one, and write their own questions otherwise.
    questions = await readArtifact(ctx, id, 'validation-questions').then((saved) => questionCases(JSON.parse(saved))).catch(() => undefined);
  }
  let dataAgent: { url: string; files: Map<string, string> } | undefined;
  if (run.dataAgentUrl) {
    dataAgent = { url: run.dataAgentUrl, files: decodeFiles(JSON.parse(strFromU8(gunzipSync(Buffer.from(await readArtifact(ctx, id, 'data-agent-definition'), 'base64'))))) };
  }
  const data = ctx.getDataClient();
  await data.ReviewRun.update({ id }, { status: 'partial' });
  // Evidence the agent cannot gather itself is collected with the signed-in user's own access before the agent starts, and counts against the invocation.
  const reportScan = itemIds.some((item) => REPORT_ITEMS.has(item) || VISUAL_ITEMS.has(item)) ? await scanReportMeasures({ workspaceId: model.workspaceId, modelId: model.modelId, token: userToken })
    .catch((): ReportScan => ({ workspaceId: model.workspaceId, total: 0, inspected: 0, connected: 0, unreadable: 0, truncated: false, timedOut: false, reports: [], error: 'the scan failed unexpectedly' })) : undefined;
  let git: GitState[] | undefined;
  if (itemIds.includes('i54')) {
    const agentWorkspace = run.dataAgentUrl ? parseDataAgentUrl(run.dataAgentUrl).workspaceId : undefined;
    const workspaces = [...(agentWorkspace ? [{ id: agentWorkspace, label: 'Data Agent' }] : []), ...(agentWorkspace?.toLowerCase() === model.workspaceId.toLowerCase() ? [] : [{ id: model.workspaceId, label: 'Semantic model' }])];
    git = await Promise.all(workspaces.map((workspace) => readGitConnection(userToken, workspace.id, workspace.label)));
  }
  const savedFindings = itemIds.some((item) => /^i(47|53)$/.test(item)) ? (await findings(ctx, id)).map((row) => ({ itemId: row.itemId, status: row.status, headline: row.headline })) : undefined;
  const budget = agentBudget(step.startedAt);
  note(`evidence ready; the agent starts with ${Math.round(budget / 1000)}s`);
  const result = await (async () => {
    try {
      return await reviewSection(foundryClient(ctx), {
        section: targets[0], itemIds, model, info, skillsDir: join(resourceDir(), 'skills'),
        timeoutMs: budget, dataAgent, questions, reportScan, git, findings: savedFindings, onProgress: note,
      });
    } finally {
      await queries.close();
    }
  })();
  note(`agent finished: ${result.findings.size} of ${itemIds.length} verdicts${result.failures.size ? `, ${result.failures.size} without one` : ''}`);
  const changed: { itemId: string; status: string }[] = [];
  if (result.questions) {
    await writeArtifact(ctx, id, 'validation-questions', JSON.stringify(result.questions));
    for (const previous of (await findings(ctx, id)).filter((finding) => /^i7[1-5]$/.test(finding.itemId))) {
      await data.ReviewFinding.update({ id: previous.id }, {
        status: 'error', headline: 'The question set changed. Run this validation again.', fixable: false,
        evidence: '- **Reason:** This result used an older set of questions.',
        recommendation: '- Re-run this check to validate the saved question set.', updatedAt: new Date(),
      });
      changed.push({ itemId: previous.itemId, status: 'error' });
    }
  }
  const verdicts = itemIds.map((itemId) => result.findings.get(itemId) ?? failedVerdict(itemId, result.failures.get(itemId)));
  // The trace of a step with an execution error is kept: the next step replaces the record that shows what went wrong.
  step.problem = verdicts.some((verdict) => verdict.status === 'error');
  // From here the agent's work exists only in memory. If the database refuses it (a session that ended during a long step, a service
  // that did not answer), the verdicts travel back in the answer and the page saves them, so the checks are not run again. The question
  // set of i70 is saved on its own, so a step that prepares it keeps the plain failure.
  const pending = result.questions ? undefined : { verdicts, errors: Object.fromEntries(result.failures), tools: result.toolCalls.slice(0, 40) };
  step.pending = pending;
  let kept: string[] = [];
  try {
    const saved = await saveVerdicts(ctx, id, verdicts);
    changed.push(...saved.changed);
    kept = saved.kept;
  } catch (error) {
    if (!pending) throw error;
    step.problem = true;
    note(`the verdicts were not saved: ${publicError(error)}`, true);
    try {
      return unsavedAnswer(ctx, id, step, pending, error);
    } catch {
      throw error;
    }
  }
  await withdrawStaleSignoffs(ctx, id, changed);
  for (const [itemId, conversationId] of Object.entries(result.conversations)) {
    await writeArtifact(ctx, id, `conversation-${itemId}`, JSON.stringify({ itemId, conversationId }))
      .catch(() => console.error('Could not save a conversation reference.'));
  }
  note(kept.length ? `verdicts saved; the earlier verdict of ${kept.join(', ')} was kept because this run did not finish` : 'verdicts saved');
  // The verdicts are saved: failing to read the review back must not turn the step into a failure, the page asks for the state itself.
  const state = await reviewState(ctx, id).then((value) => JSON.parse(value) as Record<string, unknown>, (error: unknown) => {
    note(`the review could not be read back: ${publicError(error)}`);
    return undefined;
  });
  return JSON.stringify({ ...(state ?? { stateUnavailable: true }), errors: Object.fromEntries(result.failures), kept, tools: result.toolCalls.slice(0, 40) });
}

/** What writing the verdicts of a step did to the review. */
export interface SavedVerdicts {
  /** The checks that got a new verdict: a tick made against an older verdict no longer counts for them. */
  changed: { itemId: string; status: string }[];
  /** The checks that keep the verdict of an earlier run because the run meant to replace it did not finish. */
  kept: string[];
}

/**
 * Writes each verdict as the one row of its check (the id is derived from run and check, so writing again only replaces it).
 * An execution error is not an assessment, so it never replaces a real verdict of the same review: that verdict stays, under a note that
 * its latest run did not finish. A check that never had a verdict is the only one that is left as an execution error.
 */
export async function saveVerdicts(ctx: StoreContext, id: string, verdicts: Verdict[]): Promise<SavedVerdicts> {
  const data = ctx.getDataClient();
  const saved: SavedVerdicts = { changed: [], kept: [] };
  for (const finding of verdicts) {
    const findingId = deterministicId(`${id}:${finding.itemId}`);
    const fields = {
      status: finding.status, headline: finding.headline.slice(0, 256), evidence: finding.evidence.slice(0, 4000),
      recommendation: finding.recommendation.slice(0, 3000), fixable: finding.fixable, updatedAt: new Date(),
    };
    const existing = await data.ReviewFinding.select(['id']).where({ id: { eq: findingId } }).first(1).execute();
    if (existing.length && finding.status === 'error') {
      const [earlier] = await data.ReviewFinding.select(['id', 'status', 'evidence']).where({ id: { eq: findingId } }).first(1).execute();
      if (earlier && STATUSES.includes(earlier.status as Status)) {
        // The stamp moves too: a page that lost the answer of this step tells that it was saved by it.
        await data.ReviewFinding.update({ id: findingId }, { evidence: keptEvidence(String(earlier.evidence ?? ''), finding), updatedAt: new Date() });
        saved.kept.push(finding.itemId);
        continue;
      }
    }
    if (existing.length) await data.ReviewFinding.update({ id: findingId }, fields);
    else {
      try {
        await data.ReviewFinding.create({ id: findingId, owner_id: ownerId(ctx), runId: id, itemId: finding.itemId, ...fields });
      } catch (error) {
        // The same verdict may have been written a moment ago by the step that handed it back: then replacing it is all that is left to do.
        await data.ReviewFinding.update({ id: findingId }, fields).catch(() => { throw error; });
      }
    }
    saved.changed.push({ itemId: finding.itemId, status: finding.status });
  }
  return saved;
}

/** A tick made against an older verdict is withdrawn (reads already ignore it). This is secondary to the verdicts and must never cost one. */
async function withdrawStaleSignoffs(ctx: StoreContext, id: string, changed: { itemId: string; status: string }[]): Promise<void> {
  for (const { itemId, status } of changed) {
    await invalidateStaleSignoff(ctx, id, itemId, status).catch(() => console.error('Could not withdraw an outdated sign-off.'));
  }
}

/** Saves the verdicts a step handed back because it could not save them itself, then returns the review as `reviewState` does. */
export async function saveReviewFindings(ctx: StoreContext, id: string, payload: string, seal: string): Promise<string> {
  const { verdicts, diagnostics } = openVerdicts(ctx, id, payload, seal);
  const run = await loadRun(ctx, id);
  const inScope = new Set(scoped(run.dataAgentUrl).flatMap((section) => section.items.map((item) => item.id)));
  if (verdicts.some((verdict) => !inScope.has(verdict.itemId))) throw new Error('Unknown or out-of-scope checklist item.');
  await withdrawStaleSignoffs(ctx, id, (await saveVerdicts(ctx, id, verdicts)).changed);
  // The step could not write its own trace to the database it lost; what it knew about itself is left here, where it can be read.
  if (Object.keys(diagnostics).length) {
    await within(5_000, writeArtifact(ctx, id, STEP_TRACE_ARTIFACT, JSON.stringify({ ...diagnostics, state: 'saved by the page', savedAt: new Date().toISOString() })), undefined);
  }
  return reviewState(ctx, id);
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
  const remediation = remediationReport(report.sections, report.results, await remediationState(ctx, id));
  const html = renderReportHtml(report);
  return JSON.stringify({
    html: html.includes('</body>') ? html.replace('</body>', `${remediation.html}</body>`) : `${html}${remediation.html}`,
    markdown: `${renderReport(report)}\n${remediation.markdown}`,
  });
}

export async function previewReviewFix(ctx: StoreContext, id: string, itemId: string): Promise<string> {
  const { run, files, info } = await loadSnapshot(ctx, id);
  const item = scoped(run.dataAgentUrl).flatMap((section) => section.items).find((candidate) => candidate.id === itemId);
  const stored = (await findings(ctx, id)).find((candidate) => candidate.itemId === itemId);
  const finding = stored && withRoute(stored);
  if (!item || !finding?.route || !(finding.fixable || finding.draftable)) throw new Error('This finding does not support a model-definition fix preview.');
  const fix = await proposeFix(foundryClient(ctx), {
    model: { loadDefinition: async () => files }, item, finding, info, route: finding.route,
    skillsDir: join(resourceDir(), 'skills'), timeoutMs: FIX_TIMEOUT_MS,
  });
  const edits = fix.draft ? undefined : fix.changes;
  return JSON.stringify({
    summary: fix.summary, warnings: fix.warnings, noFix: fix.noFix, route: finding.route,
    ...(fix.draft ? { draft: fix.draft } : {}),
    html: edits ? `<style>${DIFF_CSS}</style>${renderDiffHtml(edits)}` : '',
    patch: edits ? toPatch(edits) : '', zip: edits ? Buffer.from(toZip(fix.files)).toString('base64') : '',
  });
}

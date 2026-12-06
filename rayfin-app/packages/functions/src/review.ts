import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { resourceDir } from './resources.js';
import { gzipSync, gunzipSync, strFromU8, strToU8 } from 'fflate';
import { SemanticModelClient, parseModelUrl, parseDataAgentUrl, fetchItemDefinition } from './core/fabric.js';
import { renderItemHtml, renderReportHtml } from './core/reportHtml.js';
import { deterministicId, ownerId, readArtifact, readArtifactOptional, readArtifactStamped, writeArtifact, type StoreContext } from './store.js';
import { AGENT_NAMES, existingAgents, foundryClient, requiredSecret } from './foundry.js';
import { agentForSection, questionCases, reviewSection, REPORT_ITEMS, shorten, STATUSES, summarizeFindings, VISUAL_ITEMS, type Finding, type QuestionCase, type Status } from './engine.js';
import { scanReportMeasures, type ReportScan } from './reports.js';
import { readGitConnection, type GitState } from './evidence.js';
import { PowerBiQueries, readServiceCopilotAfterBlock } from './powerbi.js';
import { VERIFIED_ANSWER_ITEMS } from './prepForAi.js';
import { blockedUntil, decodeServiceCopilot, type ServiceCopilot } from './serviceCopilot.js';
import { startStepTrace, STEP_TRACE_ARTIFACT, type StepTrace } from './stepTrace.js';
import { within } from './deadline.js';
import { observeData, pool, withRetry, type DataObserver } from './resilience.js';
import { describeTokenWindow } from './sessionToken.js';
import { failedVerdict, keptEvidence, openVerdicts, sealVerdicts, type Verdict } from './verdicts.js';
import { parseProgress, progressLine, progressView, serializeProgress } from './progress.js';
import { boundWorkspaceName } from './workspaceName.js';
import { publicError } from './errors.js';
import { checklist, findings, loadRun, scoped, scopeText, scopeTiers, skippedCounts } from './runs.js';
import { TIERS, TIER_LABELS, type Tier } from './readiness.js';
import { hasRunIdentity, invalidateStaleSignoff, remediationReport, remediationState, requireRunIdentity, saveRunIdentity } from './remediation.js';
import { verifyModelAccess } from './approval.js';
import { authSettings, requiredUserAuth, userAuthConfig, userTokenProvider, validateUserToken } from './userAuth.js';
import { withRoute } from './routes.js';
import { describeUsage, type TokenUsage } from './usage.js';
import { claimSession, laneOf, releaseSession } from './session.js';
import { DATA_ITEMS, DATA_STATE_ARTIFACT, holdsNoData, noDataVerdict, parseDataState, probeDataState, type DataState } from './dataState.js';
import { noUsage } from './usage.js';
import { BUILD_INFO } from './resources.generated.js';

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
const SUMMARY_TIMEOUT_MS = 150_000;
/**
 * Power BI refuses the export of the verified answers for a minute or two when it is asked too often, and says until when. A block that ends within this long is waited for
 * while the model loads (a person is waiting), and within the second one when a step that needs the verified answers runs; a longer block is left to the steps, which ask again.
 */
const LOAD_BLOCK_WAIT_MS = 20_000;
const STEP_BLOCK_WAIT_MS = 45_000;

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
  const runs = await withRetry('find the last review', () => ctx.getDataClient().ReviewRun.select(['id', 'displayName', 'modelUrl', 'dataAgentUrl', 'agentModel', 'status', 'createdAt', 'scope'])
    .orderBy({ createdAt: 'desc' }).first(SCANNED_REVIEWS).execute());
  const latest = runs[0];
  // The app offers the last review for resuming only when it can be continued: it finished loading and records who started it.
  const resumable = !!latest && latest.status !== 'preparing' && latest.status !== 'error' && await hasRunIdentity(ctx, latest.id);
  const offered = resumable ? latest : undefined;
  return JSON.stringify({ sections: checklist(), run: offered ?? null, earlier: await earlierReviews(ctx, runs, offered), owner: ownerId(ctx), auth: authSettings(userAuthConfig(ctx)) });
}

/** How many reviews of other models the app offers next to the last one, and how many of the newest reviews it looks through to find them. */
const EARLIER_REVIEWS = 5;
const SCANNED_REVIEWS = 40;

/** The model a review is of, the same whichever address of it was pasted. */
function modelKey(run: { modelUrl: string; dataAgentUrl: string }): string {
  let model = run.modelUrl.trim().toLowerCase();
  try {
    const { workspaceId, modelId } = parseModelUrl(run.modelUrl);
    model = `${workspaceId}/${modelId}`.toLowerCase();
  } catch { /* an address that cannot be read stays what it is */ }
  return `${model}|${String(run.dataAgentUrl ?? '').trim().toLowerCase()}`;
}

/**
 * The reviews of other models that this account can continue, one for each model (its newest review that has results), so that comparing two models or showing
 * one after the other does not lose the review of the model that was not the last. A lookup that fails offers nothing: it must never stop the app from opening.
 */
async function earlierReviews<T extends { id: string; status: string; modelUrl: string; dataAgentUrl: string }>(ctx: StoreContext, runs: readonly T[], offered?: T): Promise<T[]> {
  try {
    const seen = new Set(offered ? [modelKey(offered)] : []);
    const candidates: T[] = [];
    for (const run of runs) {
      if (run.id === offered?.id || (run.status !== 'partial' && run.status !== 'complete')) continue;
      const key = modelKey(run);
      if (seen.has(key)) continue;
      seen.add(key);
      candidates.push(run);
      if (candidates.length >= EARLIER_REVIEWS + 3) break;
    }
    const found = await pool(candidates, 4, async (run) => ((await hasRunIdentity(ctx, run.id)) ? run : undefined));
    return found.filter((run): run is T => !!run).slice(0, EARLIER_REVIEWS);
  } catch {
    console.error('Could not list the reviews of other models.');
    return [];
  }
}

/** Reports whether Foundry is reachable and which checklist agents exist, without exposing any credential, and the commit these functions were built from. */
export async function foundryStatus(ctx: StoreContext): Promise<string> {
  let model = '';
  const build = { commit: BUILD_INFO.commit, time: BUILD_INFO.time };
  try {
    model = configuredModel(ctx);
    const client = foundryClient(ctx);
    const found = await existingAgents(client);
    const missing = Object.values(AGENT_NAMES).filter((name) => !found.includes(name));
    return JSON.stringify({ ready: missing.length === 0, model, agents: found, missing, message: missing.length ? `Missing Foundry agents: ${missing.join(', ')}. Run the deployment script.` : '', build });
  } catch (error) {
    console.error('Foundry health check failed.');
    return JSON.stringify({ ready: false, model, agents: [], missing: [], message: publicError(error), build });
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
  // The definition API does not return the verified answers that were created in Power BI, so Power BI's own export of them is asked at the same
  // time as the definition is downloaded. It never fails the step: when Power BI cannot answer, the review records that the answers could not be read,
  // and the checks that need them ask again when they run.
  boundWorkspaceName(model);
  const modelName = info.displayName;
  const exporter = () => new PowerBiQueries({
    workspaceId: model.workspaceId, modelId: model.modelId, modelName,
    getWorkspaceName: () => model.getWorkspaceName(), getToken: async () => userToken,
  });
  const [files, service] = await Promise.all([model.loadDefinition(), readServiceCopilotAfterBlock(exporter, { waitUpToMs: LOAD_BLOCK_WAIT_MS, ms: 60_000 })]);
  // Whether the model holds data: a model that was published and never refreshed has empty tables, and the checks that judge the values of its measures
  // would judge those instead of the model. One short query, through the REST API; it never fails the load.
  const dataState = await probeDataState(files, (dax, signal) => exporter().executeViaRest(dax, 5, signal));
  const id = randomUUID();
  await ctx.getDataClient().ReviewRun.create({
    id, owner_id: ownerId(ctx), modelUrl, dataAgentUrl, agentModel: configuredModel(ctx).slice(0, 128),
    displayName: info.displayName, status: 'preparing', createdAt: new Date(),
  });
  try {
    const snapshot = JSON.stringify({ info, files: [...files] });
    if (snapshot.length > 8_000_000) throw new Error('The model definition exceeds the hosted review limit of eight million characters.');
    await writeArtifact(ctx, id, 'model-definition', Buffer.from(gzipSync(strToU8(snapshot))).toString('base64'));
    await writeArtifact(ctx, id, COPILOT_SERVICE_ARTIFACT, JSON.stringify(service));
    await writeArtifact(ctx, id, DATA_STATE_ARTIFACT, JSON.stringify(dataState));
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

type Snapshot = { files: Map<string, string>; info: { id: string; displayName: string }; service?: ServiceCopilot };

/** What Power BI's own export said about the verified answers when the model was loaded: a small artifact of its own, next to the stored definition. */
export const COPILOT_SERVICE_ARTIFACT = 'copilot-service';

/** The stored copy of the model the review works on. A caller that has already read the run passes it, so that it is not read twice. `withService` also reads what Power BI said about the verified answers. */
export async function loadSnapshot(ctx: StoreContext, id: string, known?: Awaited<ReturnType<typeof loadRun>>, withService = false) {
  // The run and the stored copy do not depend on each other, so they are asked for together: a database that answers slowly costs one wait, not two.
  const stored = readArtifactStamped(ctx, id, 'model-definition');
  stored.catch(() => undefined);
  const exported = withService ? readArtifactOptional(ctx, id, COPILOT_SERVICE_ARTIFACT).catch(() => undefined) : Promise.resolve(undefined);
  const run = known ?? await loadRun(ctx, id);
  const { content, stamp } = await stored;
  const snapshot: unknown = JSON.parse(strFromU8(gunzipSync(Buffer.from(content, 'base64'))));
  if (!isRecord(snapshot) || !isRecord(snapshot.info) || typeof snapshot.info.displayName !== 'string' || typeof snapshot.info.id !== 'string') {
    throw new Error('Stored model definition is invalid.');
  }
  let service: ServiceCopilot | undefined;
  try {
    const text = await exported;
    service = text === undefined ? undefined : decodeServiceCopilot(JSON.parse(text));
  } catch {
    service = undefined;
  }
  // `stamp` tells which stored copy these files are (see readArtifactStamped).
  return { run, files: decodeFiles(snapshot.files), info: { id: snapshot.info.id, displayName: snapshot.info.displayName }, stamp, service };
}

/** The model of a review as the checks and the agents read it: the stored copy, queried live with the signed-in user's own access. */
function openModel(run: Awaited<ReturnType<typeof loadRun>>, { info, files, service }: Snapshot, userToken: string) {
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
      service,
    }),
    queries, info,
  };
}

export async function loadModel(ctx: StoreContext, id: string, userToken: string) {
  const { run, ...snapshot } = await loadSnapshot(ctx, id);
  return openModel(run, snapshot, userToken);
}

/** A finding as the page reads it: with what it counted as in place and what that earns, not the text that holds it in the database. */
function forPage<T extends { status: string; progress?: unknown }>(row: T) {
  const { progress, ...rest } = row;
  const view = progressView(row.status, progress);
  return view ? { ...rest, progress: view } : rest;
}

export async function reviewState(ctx: StoreContext, id: string): Promise<string> {
  // The review, its findings and what the approval panel needs do not depend on each other, so they are asked for together; only the look for the
  // question set waits for the findings. A throttled capacity delays every round of requests by 20 s, so the rounds are what a page waits for.
  const runRead = loadRun(ctx, id);
  const resultsRead = findings(ctx, id);
  const remediation = remediationState(ctx, id, { run: runRead, results: resultsRead });
  // Whether the model held data when it was last asked: the page says so when it did not. A review loaded before the app asked has none, and shows nothing.
  const dataRead = readArtifactOptional(ctx, id, DATA_STATE_ARTIFACT).then(parseDataState, () => undefined);
  for (const pending of [runRead, resultsRead, remediation]) pending.catch(() => undefined);
  const run = await runRead;
  const results = await resultsRead;
  const sections = scoped(run.dataAgentUrl, run.scope);
  // The findings of checks that the review leaves out stay in the database (running them again later brings them back) but are not part of what the page shows.
  const inScope = new Set(sections.flatMap((section) => section.items.map((item) => item.id)));
  const artifacts = results.some((finding) => finding.itemId === 'i70' && finding.status !== 'error')
    ? await withRetry('look for the question set', () => ctx.getDataClient().AgentArtifact.select(['id']).where({ referenceId: { eq: id }, name: { eq: 'validation-questions' } }).first(1).execute())
    : [];
  const dataState = await dataRead;
  return JSON.stringify({
    run, sections, scope: scopeView(run), results: results.filter((row) => inScope.has(row.itemId)).map((row) => forPage(withRoute(row))), questionsReady: artifacts.length > 0,
    ...(dataState ? { dataState } : {}), ...(await remediation),
  });
}

/** What the page needs to say which checks a review runs: the kinds of check that it runs, and how many checks of each kind it leaves out. */
function scopeView(run: { dataAgentUrl: string; scope?: string | null }) {
  return { tiers: TIERS.filter((tier) => scopeTiers(run.scope).has(tier)), skipped: skippedCounts(run.dataAgentUrl, run.scope) };
}

/**
 * Changes which kinds of check the review runs (the showstoppers always run). Checks of a kind that is left out keep their results in the database, but they are
 * no longer part of the review: they are not shown, not scored and not asked for. The summary and the approval follow what is in scope, so a summary that was
 * written for another scope is written again.
 */
export async function setReviewScope(ctx: StoreContext, id: string, scope: string): Promise<string> {
  if (typeof scope !== 'string' || scope.length > 64) throw new Error('Choose which kinds of check to run.');
  const named = scope.split(',').map((part) => part.trim()).filter(Boolean);
  const unknown = named.find((part) => !(TIERS as readonly string[]).includes(part));
  if (unknown) throw new Error(`Unknown kind of check: ${unknown.slice(0, 40)}.`);
  const run = await loadRun(ctx, id);
  const next = scopeText(new Set(['showstopper', ...named] as Tier[]));
  if ((run.scope ?? '') !== next) {
    await withRetry('change the checks to run', () => ctx.getDataClient().ReviewRun.update({ id }, { scope: next, ...(run.status === 'complete' ? { status: 'partial' } : {}) }), { kind: 'write' });
  }
  return await reviewState(ctx, id);
}

/** What one invocation shares with the function that wraps it: when it began and when it must answer, its trace once the caller is known to own the run, the verdicts once the agent has given them, and whether the step went wrong. */
interface StepState {
  startedAt: number; deadlineMs: number; trace?: StepTrace; pending?: PendingVerdicts; problem?: boolean;
  /** Another step of the same review was already running in this process when this one began. */
  concurrent?: boolean;
  /** How many times the model deployment turned a run of this step away for lack of tokens. */
  throttled?: number;
  /** The lane of the page (from 1) whose conversation the quick checks of this step go on in, or 0 when the page did not ask for one (see session.ts). */
  session?: number;
}
/** The agent's work as it exists between the end of its run and the moment it is saved. */
interface PendingVerdicts { verdicts: Verdict[]; errors: Record<string, string>; tools: string[]; capacityLimited?: boolean; throttled?: number; usage?: TokenUsage }
/** The steps of each review that are running in this process: a step that begins while another one runs writes its trace under a name of its own (see stepTrace.ts). */
const runningSteps = new Map<string, number>();
/** The steps of each review that are renewing the reading of the verified answers in this process: they take turns (see `renewService`). */
const renewals = new Map<string, Promise<void>>();
/** What the loop of the agent says when the model deployment had no tokens left for a run, when every repeat of it was used up, and when Foundry itself answered a request with HTTP 429. */
const RATE_LIMITED = /the model deployment is rate limited|rate limit exceeded|\bHTTP 429\b/i;

/** The platform ends an invocation at 250 s and the page stops waiting at 245 s: a step answers before either, so one that is stuck can still say where. */
const STEP_DEADLINE_MS = 230_000;
/** A database call that failed is not tried again when less than this is left before the step must answer. */
const NO_RETRY_LAST_MS = 25_000;
/** What follows the saving of the verdicts (withdrawing ticks, remembering conversations, reading the review back) leaves this much of the time before the step must answer. */
const TAIL_MARGIN_MS = 10_000;
/** How the page recognises a step that ran out of time, wherever it was; it matches this wording. */
export const STEP_TIMED_OUT = 'The step did not finish in time';

/**
 * What the database calls of one operation had to do: the first few that were repeated or slow are told to its trace, all of them are counted.
 * A service that answers slowly never raises an error of its own, so this is the only place where it shows.
 */
function dataCalls(note: (event: string, unusual?: boolean) => void, expired?: () => boolean) {
  const stats = { repeated: 0, slow: 0, slowestMs: 0 };
  const said = () => stats.repeated + stats.slow;
  const observer: DataObserver = {
    slow(label, ms) {
      stats.slow++;
      stats.slowestMs = Math.max(stats.slowestMs, ms);
      if (said() <= 8) note(`slow database call: ${label} took ${Math.round(ms / 1000)}s`, true);
    },
    retry(label, _attempt, error, ms) {
      stats.repeated++;
      stats.slowestMs = Math.max(stats.slowestMs, ms);
      if (said() <= 8) note(`database call "${label}" failed after ${Math.round(ms / 1000)}s (${publicError(error).slice(0, 70)}); trying again`, true);
    },
    expired,
  };
  return { observer, stats, summary: () => (said() ? `database calls: ${stats.repeated} repeated, ${stats.slow} slow, the slowest ${Math.round(stats.slowestMs / 1000)}s` : undefined) };
}

export async function runReviewItems(ctx: StoreContext, id: string, itemIds: string[], userToken: string, options: { deadlineMs?: number; session?: number } = {}): Promise<string> {
  const step: StepState = { startedAt: Date.now(), deadlineMs: options.deadlineMs ?? STEP_DEADLINE_MS, session: laneOf(options.session) };
  const calls = dataCalls((event, unusual) => step.trace?.note(event, unusual), () => Date.now() - step.startedAt > step.deadlineMs - NO_RETRY_LAST_MS);
  return observeData(calls.observer, async () => {
    step.concurrent = (runningSteps.get(id) ?? 0) > 0;
    runningSteps.set(id, (runningSteps.get(id) ?? 0) + 1);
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
      }, step.deadlineMs);
    });
    try {
      const answer = await Promise.race([runStep(ctx, id, itemIds, userToken, step), deadline]);
      const summary = calls.summary();
      if (summary) step.trace?.note(summary, true);
      await step.trace?.finish('answered', { problem: step.problem });
      return answer;
    } catch (error) {
      const summary = calls.summary();
      if (summary) step.trace?.note(summary, true);
      await step.trace?.finish(`failed: ${publicError(error).slice(0, 100)}`, { problem: true });
      throw error;
    } finally {
      clearTimeout(timer);
      const left = (runningSteps.get(id) ?? 1) - 1;
      if (left > 0) runningSteps.set(id, left); else runningSteps.delete(id);
    }
  });
}

function unsavedAnswer(ctx: StoreContext, id: string, step: StepState, pending: PendingVerdicts, error: unknown): string {
  const saveError = publicError(error).slice(0, 300);
  return JSON.stringify({
    unsaved: sealVerdicts(ctx, id, pending.verdicts, { ...step.trace?.describe(), saveError }), saveError, errors: pending.errors, tools: pending.tools,
    ...(pending.capacityLimited ? { capacityLimited: true } : {}),
    ...(pending.throttled ? { throttled: pending.throttled } : {}),
    ...(pending.usage ? { usage: pending.usage } : {}),
  });
}

async function runStep(ctx: StoreContext, id: string, itemIds: string[], userToken: string, step: StepState): Promise<string> {
  if (!Array.isArray(itemIds) || itemIds.length < 1 || itemIds.length > 3 || new Set(itemIds).size !== itemIds.length) {
    throw new Error('Run between one and three distinct checklist items per invocation.');
  }
  await requireRunIdentity(ctx, id, validateUserToken(userToken, requiredUserAuth(ctx)));
  // Only a caller that owns the run gets a trace, and the trace is the one place that shows where a step that disappeared stopped.
  step.trace = startStepTrace(ctx, id, itemIds, { opening: [describeTokenWindow(ctx.accessToken)], concurrent: step.concurrent });
  const note = (event: string, unusual?: boolean) => step.trace?.note(event, unusual);
  // The loop of the agent tells when the model deployment turned a run away for lack of tokens: the page runs fewer steps at once when it did.
  const progress = (event: string, unusual?: boolean) => {
    if (RATE_LIMITED.test(event)) step.throttled = (step.throttled ?? 0) + 1;
    note(event, unusual);
  };
  // Fail fast, with a clear message, if the token is not genuine or the user has lost access to the model. The access check goes to Power BI and
  // the stored model comes from the database: neither waits for the other, and nothing of the model is used before the check has passed.
  const known = await loadRun(ctx, id);
  const target = parseModelUrl(known.modelUrl);
  const [, snapshot] = await Promise.all([verifyModelAccess(userToken, target.workspaceId, target.modelId), loadSnapshot(ctx, id, known, true)]);
  note('access confirmed');
  const { run, model, info, queries } = openModel(known, snapshot, userToken);
  note('model loaded');
  const sections = scoped(run.dataAgentUrl, run.scope);
  const valid = new Set(sections.flatMap((section) => section.items.map((item) => item.id)));
  if (itemIds.some((item) => !valid.has(item))) throw new Error('Unknown or out-of-scope checklist item.');
  const targets = sections.filter((section) => section.items.some((item) => itemIds.includes(item.id)));
  if (targets.length !== 1) throw new Error('Each bounded invocation must target items from one checklist section.');
  if (itemIds.includes('i70') && itemIds.length !== 1) throw new Error('Prepare the validation questions (i70) before running the dependent checks.');
  // A check that judges the values the model returns, on a model that held no data when it was last asked, asks again first (a refresh made meanwhile is seen),
  // and is not run while the model is still empty: it would judge the empty tables and call correct measures wrong. It ends as an execution error that says why.
  let noData: DataState | undefined;
  if (itemIds.some((item) => DATA_ITEMS.has(item))) {
    const stored = parseDataState(await readArtifactOptional(ctx, id, DATA_STATE_ARTIFACT).catch(() => undefined));
    if (holdsNoData(stored)) {
      const now = await probeDataState(model.files ?? snapshot.files, (dax, signal) => queries.executeViaRest(dax, 5, signal));
      if (now.state !== 'unknown') await writeArtifact(ctx, id, DATA_STATE_ARTIFACT, JSON.stringify(now)).catch(() => console.error('Could not save the data state of the model.'));
      if (holdsNoData(now)) noData = now;
      note(noData ? `the model still holds no data (${now.state}): the checks that need data are not run` : `the model holds data now (${now.state}): the checks run`, !!noData);
    }
  }
  const runnable = noData ? itemIds.filter((item) => !DATA_ITEMS.has(item)) : itemIds;
  // What the agent still needs from the database is read at once: a service that answers slowly costs the time of its slowest call, not of all of them.
  let savedRows: ReturnType<typeof findings> | undefined;
  const saved = () => (savedRows ??= findings(ctx, id));
  const notStored = (error: unknown) => error instanceof Error && /artifact is not available\.$/.test(error.message);
  const questionSet = async (): Promise<QuestionCase[] | undefined> => {
    if (itemIds.some((item) => /^i7[1-5]$/.test(item))) {
      const [rows, stored] = await Promise.allSettled([saved(), readArtifact(ctx, id, 'validation-questions')]);
      if (rows.status === 'rejected') throw rows.reason;
      if (!rows.value.some((finding) => finding.itemId === 'i70' && finding.status !== 'error')) {
        throw new Error('Run question preparation (i70) before the validation checks.');
      }
      if (stored.status === 'rejected') throw stored.reason;
      return questionCases(JSON.parse(stored.value));
    }
    if (!itemIds.some((item) => TESTING_ITEMS.test(item))) return undefined;
    // The Data Agent testing checks use the saved question set when the review has one, and write their own questions otherwise. A set that
    // could not be read because the database did not answer is not the same as no set: that failure is reported, not hidden.
    const text = await readArtifact(ctx, id, 'validation-questions').catch((error: unknown) => {
      if (notStored(error)) return undefined;
      throw error;
    });
    try {
      return text === undefined ? undefined : questionCases(JSON.parse(text));
    } catch {
      return undefined;
    }
  };
  const dataAgentFiles = async (): Promise<{ url: string; files: Map<string, string> } | undefined> => run.dataAgentUrl
    ? { url: run.dataAgentUrl, files: decodeFiles(JSON.parse(strFromU8(gunzipSync(Buffer.from(await readArtifact(ctx, id, 'data-agent-definition'), 'base64'))))) }
    : undefined;
  const recorded = async () => (itemIds.some((item) => /^i(47|53)$/.test(item)) ? (await saved()).filter((row) => valid.has(row.itemId)).map((row) => ({ itemId: row.itemId, status: row.status, headline: row.headline, recommendation: row.recommendation ?? undefined })) : undefined);
  const [questions, dataAgent, savedFindings] = await Promise.all([questionSet(), dataAgentFiles(), recorded()]);
  const data = ctx.getDataClient();
  // Evidence the agent cannot gather itself is collected with the signed-in user's own access before the agent starts, and counts against the invocation.
  const scanReports = async (): Promise<ReportScan | undefined> => (itemIds.some((item) => REPORT_ITEMS.has(item) || VISUAL_ITEMS.has(item)) ? await scanReportMeasures({ workspaceId: model.workspaceId, modelId: model.modelId, token: userToken })
    .catch((): ReportScan => ({ workspaceId: model.workspaceId, total: 0, inspected: 0, connected: 0, unreadable: 0, truncated: false, timedOut: false, reports: [], error: 'the scan failed unexpectedly' })) : undefined);
  const readGit = async (): Promise<GitState[] | undefined> => {
    if (!itemIds.includes('i54')) return undefined;
    const agentWorkspace = run.dataAgentUrl ? parseDataAgentUrl(run.dataAgentUrl).workspaceId : undefined;
    const workspaces = [...(agentWorkspace ? [{ id: agentWorkspace, label: 'Data Agent' }] : []), ...(agentWorkspace?.toLowerCase() === model.workspaceId.toLowerCase() ? [] : [{ id: model.workspaceId, label: 'Semantic model' }])];
    return await Promise.all(workspaces.map((workspace) => readGitConnection(userToken, workspace.id, workspace.label)));
  };
  // A first reading of the verified answers that Power BI refused (it blocks a caller that asks too often, for a minute or two) is asked again by a step that needs them, so that one
  // refused request does not leave every one of those checks saying "could not be read". A reading that works is kept for the steps that follow. Steps of one review that run at
  // the same time take turns: the stored copy is replaced as a whole, so two of them writing it at once would leave it incomplete, and a step that comes second finds the reading
  // of the first and takes it instead of asking Power BI again.
  const renewNow = async (): Promise<void> => {
    const stored = await readArtifactOptional(ctx, id, COPILOT_SERVICE_ARTIFACT).then((text) => (text === undefined ? undefined : decodeServiceCopilot(JSON.parse(text)))).catch(() => undefined);
    if (stored?.state === 'read') {
      model.service = stored;
      note(`the verified answers, which could not be read when the model was loaded, were read by another step (${stored.verifiedAnswers.length})`);
      return;
    }
    const again = await readServiceCopilotAfterBlock(() => new PowerBiQueries({
      workspaceId: model.workspaceId, modelId: model.modelId, modelName: info.displayName,
      getWorkspaceName: () => model.getWorkspaceName(), getToken: async () => userToken,
    }), { waitUpToMs: STEP_BLOCK_WAIT_MS, ms: 40_000, earlier: model.service?.reason });
    if (again.state !== 'read') {
      const until = blockedUntil(again.reason);
      note(`the verified answers could still not be read: ${until === undefined ? (again.reason ?? 'Power BI did not answer') : `Power BI blocks the export until ${new Date(until).toISOString().slice(11, 19)} UTC`}`.slice(0, 220), true);
      return;
    }
    model.service = again;
    note(`the verified answers, which could not be read when the model was loaded, were read now (${again.verifiedAnswers.length})`);
    await writeArtifact(ctx, id, COPILOT_SERVICE_ARTIFACT, JSON.stringify(again)).catch(() => console.error('Could not save the verified answers that were read again.'));
  };
  const renewService = async (): Promise<void> => {
    if (model.service?.state !== 'unavailable' || !itemIds.some((item) => VERIFIED_ANSWER_ITEMS.has(item))) return;
    const turn = (renewals.get(id) ?? Promise.resolve()).then(renewNow, renewNow);
    renewals.set(id, turn);
    try {
      await turn;
    } finally {
      if (renewals.get(id) === turn) renewals.delete(id);
    }
  };
  // The quick checks of a step go on in the conversation that the quick checks of the earlier steps of this agent in the same lane left, when the page asks for it. A step of heavy
  // checks and one that starts the question set are a conversation of their own, as they always were. Steps that run at the same time are in lanes of their own, so they never share one.
  const agentKey = agentForSection(targets[0].id);
  const quick = !itemIds.includes('i70') && targets[0].items.filter((item) => itemIds.includes(item.id)).every((item) => item.heavy !== true);
  const lane = step.session ?? 0;
  const claiming = lane > 0 && quick && runnable.length > 0;
  const [, reportScan, git, , claimed] = await Promise.all([
    withRetry('mark the review as running', () => data.ReviewRun.update({ id }, { status: 'partial' }), { kind: 'write' }),
    scanReports(), readGit(), renewService(), claiming ? claimSession(ctx, id, agentKey, undefined, snapshot.stamp, lane) : undefined,
  ]);
  const budget = agentBudget(step.startedAt);
  note(`evidence ready; the agent starts with ${Math.round(budget / 1000)}s`);
  if (claiming) {
    const where = lane > 1 ? ` (lane ${lane})` : '';
    note(claimed?.earlier
      ? `conversation${where}: going on in the one of the earlier steps (step ${claimed.earlier.steps + 1}, about ${Math.round(claimed.earlier.tokens / 1000)}K tokens in it)`
      : claimed ? `conversation${where}: a new one, kept for the next step (the earlier one was not used: ${claimed.why})` : `conversation${where}: its own, the earlier conversation could not be read or marked`);
  }
  let result: Awaited<ReturnType<typeof reviewSection>>;
  if (!runnable.length) {
    // Every check of this step needs data that the model does not hold: the agent is not asked.
    await queries.close();
    result = { findings: new Map(), failures: new Map(), toolCalls: [], text: '', conversations: {}, capacityLimited: false, usage: noUsage(), reusable: false };
  } else try {
    result = await (async () => {
      try {
        return await reviewSection(foundryClient(ctx), {
          section: targets[0], itemIds: runnable, model, info, skillsDir: join(resourceDir(), 'skills'),
          timeoutMs: budget, dataAgent, questions, reportScan, git, findings: savedFindings, onProgress: progress,
          ...(claimed ? { session: { conversationId: claimed.earlier?.conversationId } } : {}),
        });
      } finally {
        await queries.close();
      }
    })();
  } catch (error) {
    // A step that failed leaves a conversation that may be half way through a response: it is not gone on in.
    if (claimed) await within(5_000, releaseSession(ctx, id, agentKey, undefined, undefined, lane).catch(() => undefined), undefined);
    throw error;
  }
  note(`agent finished: ${result.findings.size} of ${itemIds.length} verdicts${result.failures.size ? `, ${result.failures.size} without one` : ''}`);
  // What the model deployment counted for this step: the one place that shows what a step cost, and the page adds it up for the review.
  const usage = result.usage.responses ? result.usage : undefined;
  if (usage) note(`agent usage: ${describeUsage(usage)}`);
  if (result.capacityLimited) note('Fabric refused the requests of this step because the capacity is over its limits: the checks without a verdict are execution errors', true);
  const changed: { itemId: string; status: string }[] = [];
  if (result.questions) {
    await writeArtifact(ctx, id, 'validation-questions', JSON.stringify(result.questions));
    const outdated = (await findings(ctx, id)).filter((finding) => /^i7[1-5]$/.test(finding.itemId));
    await pool(outdated, SAVE_LANES, (previous) => withRetry(`mark ${previous.itemId} as out of date`, () => data.ReviewFinding.update({ id: previous.id }, {
      status: 'error', headline: 'The question set changed. Run this validation again.', fixable: false, progress: '',
      evidence: '- **Reason:** This result used an older set of questions.',
      recommendation: '- Re-run this check to validate the saved question set.', updatedAt: new Date(),
    }), { kind: 'write' }));
    changed.push(...outdated.map((previous) => ({ itemId: previous.itemId, status: 'error' })));
  }
  const verdicts = itemIds.map((itemId) => result.findings.get(itemId)
    ?? (noData && DATA_ITEMS.has(itemId) ? noDataVerdict(itemId, noData) : failedVerdict(itemId, result.failures.get(itemId))));
  // A run that gave up for lack of tokens says so in the reason of its checks, whether or not the loop of the agent counted it.
  const throttled = step.throttled ?? ([...result.failures.values()].some((reason) => RATE_LIMITED.test(reason)) ? 1 : 0);
  // The trace of a step with an execution error is kept: the next step replaces the record that shows what went wrong.
  step.problem = verdicts.some((verdict) => verdict.status === 'error');
  // From here the agent's work exists only in memory. If the database refuses it (a session that ended during a long step, a service
  // that did not answer), the verdicts travel back in the answer and the page saves them, so the checks are not run again. The question
  // set of i70 is saved on its own, so a step that prepares it keeps the plain failure.
  const pending = result.questions ? undefined : { verdicts, errors: Object.fromEntries(result.failures), tools: result.toolCalls.slice(0, 40), capacityLimited: result.capacityLimited, throttled, usage };
  step.pending = pending;
  // What the next quick step may go on in: the conversation this one ended in, when it finished every check it was given, left nothing owed to it and nothing half done.
  const keepSession = async () => {
    if (!claimed) return;
    const conversationId = Object.values(result.conversations)[0];
    const clean = conversationId !== undefined && result.reusable && result.failures.size === 0 && !result.capacityLimited;
    // A step that could not go on in the earlier conversation (and so started another) counts from its own start.
    const same = claimed.earlier !== undefined && claimed.earlier.conversationId === conversationId;
    const held = usage ? usage.input - usage.cached + usage.output : 0;
    await releaseSession(ctx, id, agentKey, clean ? { conversationId, steps: (same ? claimed.earlier?.steps ?? 0 : 0) + 1, tokens: (same ? claimed.earlier?.tokens ?? 0 : 0) + held, stamp: snapshot.stamp } : undefined, undefined, lane)
      .catch(() => console.error('Could not save the conversation of this step for the next one.'));
  };
  let kept: string[] = [];
  try {
    const saved = await saveVerdicts(ctx, id, verdicts);
    changed.push(...saved.changed);
    kept = saved.kept;
  } catch (error) {
    if (!pending) throw error;
    step.problem = true;
    note(`the verdicts were not saved: ${publicError(error)}`, true);
    // The agent's work is whole and only the database refused it: the conversation is still given back, when the database lets it be.
    await within(5_000, keepSession(), undefined);
    try {
      return unsavedAnswer(ctx, id, step, pending, error);
    } catch {
      throw error;
    }
  }
  // The verdicts are saved: a step that runs out of time from here on has nothing to hand back (the page finds them in the database), and
  // what is left to do is secondary, so it gets only the time that remains before the step has to answer.
  step.pending = undefined;
  note(kept.length ? `verdicts saved; the earlier verdict of ${kept.join(', ')} was kept because this run did not finish` : 'verdicts saved');
  const spare = () => Math.max(2_000, step.startedAt + step.deadlineMs - TAIL_MARGIN_MS - Date.now());
  await within(spare(), Promise.all([
    withdrawStaleSignoffs(ctx, id, changed),
    keepSession(),
    ...Object.entries(result.conversations).map(([itemId, conversationId]) => writeArtifact(ctx, id, `conversation-${itemId}`, JSON.stringify({ itemId, conversationId }))
      .catch(() => console.error('Could not save a conversation reference.'))),
  ]), undefined);
  // The verdicts are saved: failing to read the review back must not turn the step into a failure, the page asks for the state itself.
  const readBack: { state?: Record<string, unknown>; failed?: boolean } = {};
  await within(spare(), reviewState(ctx, id).then((value) => { readBack.state = JSON.parse(value) as Record<string, unknown>; }, (error: unknown) => {
    readBack.failed = true;
    note(`the review could not be read back: ${publicError(error)}`);
  }), undefined);
  if (!readBack.state && !readBack.failed) note('the review was not read back in time; the page asks for it');
  return JSON.stringify({
    ...(readBack.state ?? { stateUnavailable: true }), errors: Object.fromEntries(result.failures), kept, tools: result.toolCalls.slice(0, 40),
    // Said so that the page stops the run: every other step would be refused as well, and each would only keep the capacity busy longer.
    ...(result.capacityLimited ? { capacityLimited: true } : {}),
    // Said so that the page runs fewer steps at once: the model deployment cannot serve as many conversations as the page started.
    ...(throttled ? { throttled } : {}),
    // Said so that the page can add up what the run used of the model deployment.
    ...(usage ? { usage } : {}),
  });
}

/** What writing the verdicts of a step did to the review. */
export interface SavedVerdicts {
  /** The checks that got a new verdict: a tick made against an older verdict no longer counts for them. */
  changed: { itemId: string; status: string }[];
  /** The checks that keep the verdict of an earlier run because the run meant to replace it did not finish. */
  kept: string[];
  /** The checks whose stored verdict is newer than the verdicts that were handed back, so these were not written. */
  newer: string[];
}

/** How many verdicts of a step are written at a time (a step has at most three). */
const SAVE_LANES = 3;
/** How long the page that saves handed-back verdicts waits for the review to be read back, which it can also ask for by itself. */
const READ_BACK_MS = 20_000;
/** What the page that saves handed-back verdicts leaves of the secondary work (withdrawing ticks, writing the trace of the step). */
const SECONDARY_MS = 15_000;

/**
 * Writes each verdict as the one row of its check (the id is derived from run and check, so writing again only replaces it); the verdicts are
 * written side by side, each one repeated on its own when the database did not answer.
 * An execution error is not an assessment, so it never replaces a real verdict of the same review: that verdict stays, under a note that
 * its latest run did not finish. A check that never had a verdict is the only one that is left as an execution error.
 * Verdicts that were handed back by a step carry the time they were produced (`notAfter`): a row that was written after that time is newer
 * than they are (another run of the check finished meanwhile) and is left as it is.
 */
export async function saveVerdicts(ctx: StoreContext, id: string, verdicts: Verdict[], options: { notAfter?: Date } = {}): Promise<SavedVerdicts> {
  const data = ctx.getDataClient();
  const outcomes = await pool(verdicts, SAVE_LANES, async (finding) => {
    const findingId = deterministicId(`${id}:${finding.itemId}`);
    const fields = {
      status: finding.status, headline: shorten(finding.headline, 256), evidence: shorten(finding.evidence, 4000),
      recommendation: shorten(finding.recommendation, 3000), progress: serializeProgress(finding.progress), fixable: finding.fixable, updatedAt: new Date(),
    };
    return await withRetry(`save the verdict of ${finding.itemId}`, async (): Promise<'changed' | 'kept' | 'newer'> => {
      const [earlier] = await data.ReviewFinding.select(['id', 'status', 'evidence', 'updatedAt']).where({ id: { eq: findingId } }).first(1).execute();
      if (earlier && options.notAfter && new Date(earlier.updatedAt).getTime() > options.notAfter.getTime()) return 'newer';
      if (earlier && finding.status === 'error' && STATUSES.includes(earlier.status as Status)) {
        // The stamp moves too: a page that lost the answer of this step tells that it was saved by it.
        await data.ReviewFinding.update({ id: findingId }, { evidence: keptEvidence(String(earlier.evidence ?? ''), finding), updatedAt: new Date() });
        return 'kept';
      }
      if (earlier) await data.ReviewFinding.update({ id: findingId }, fields);
      else {
        try {
          await data.ReviewFinding.create({ id: findingId, owner_id: ownerId(ctx), runId: id, itemId: finding.itemId, ...fields });
        } catch (error) {
          // The same verdict may have been written a moment ago by the step that handed it back, or by an attempt that did not answer but went
          // through: then replacing it is all that is left to do.
          await data.ReviewFinding.update({ id: findingId }, fields).catch(() => { throw error; });
        }
      }
      return 'changed';
    }, { kind: 'write' });
  });
  const saved: SavedVerdicts = { changed: [], kept: [], newer: [] };
  verdicts.forEach((finding, index) => {
    if (outcomes[index] === 'kept') saved.kept.push(finding.itemId);
    else if (outcomes[index] === 'newer') saved.newer.push(finding.itemId);
    else saved.changed.push({ itemId: finding.itemId, status: finding.status });
  });
  return saved;
}

/** A tick made against an older verdict is withdrawn (reads already ignore it). This is secondary to the verdicts and must never cost one. */
async function withdrawStaleSignoffs(ctx: StoreContext, id: string, changed: { itemId: string; status: string }[]): Promise<void> {
  await Promise.all(changed.map(({ itemId, status }) => invalidateStaleSignoff(ctx, id, itemId, status)
    .catch(() => console.error('Could not withdraw an outdated sign-off.'))));
}

/**
 * Saves the verdicts a step handed back because it could not save them itself, then returns the review as `reviewState` does. The page calls
 * this while the database may still be struggling, so it does only what the verdicts need (the rest is bounded in time) and reads the review back
 * only as long as that does not put the answer at risk: without it the page asks for the state itself.
 */
export async function saveReviewFindings(ctx: StoreContext, id: string, payload: string, seal: string, options: { readBackMs?: number } = {}): Promise<string> {
  const { verdicts, diagnostics, producedAt } = openVerdicts(ctx, id, payload, seal);
  const calls = dataCalls(() => undefined);
  return await observeData(calls.observer, async () => {
    const run = await loadRun(ctx, id);
    // Every check of the review is accepted, whichever kinds it runs now: verdicts that a step handed back before the choice was narrowed are still the agent's work, and are
    // kept (hidden, like those of any other check that is left out) instead of being refused together with the ones that stay.
    const known = new Set(scoped(run.dataAgentUrl).flatMap((section) => section.items.map((item) => item.id)));
    if (verdicts.some((verdict) => !known.has(verdict.itemId))) throw new Error('Unknown or out-of-scope checklist item.');
    const saved = await saveVerdicts(ctx, id, verdicts, { notAfter: producedAt });
    // The step could not write its own trace to the database it lost; what it knew about itself is left here, where it can be read.
    const trace = Object.keys(diagnostics).length
      ? writeArtifact(ctx, id, STEP_TRACE_ARTIFACT, JSON.stringify({
        ...diagnostics, state: 'saved by the page', savedAt: new Date().toISOString(), ...(calls.summary() ? { databaseCalls: calls.summary() } : {}),
      }), { tries: 1, quiet: true }).catch(() => undefined)
      : undefined;
    await within(SECONDARY_MS, Promise.all([withdrawStaleSignoffs(ctx, id, saved.changed), trace]), undefined);
    const readBack: { state?: Record<string, unknown> } = {};
    await within(options.readBackMs ?? READ_BACK_MS, reviewState(ctx, id).then((value) => { readBack.state = JSON.parse(value) as Record<string, unknown>; }), undefined);
    return JSON.stringify({ ...(readBack.state ?? { stateUnavailable: true }), saved: verdicts.map((verdict) => verdict.itemId).filter((itemId) => !saved.newer.includes(itemId)), newer: saved.newer });
  });
}

export async function itemDetails(ctx: StoreContext, id: string, itemId: string): Promise<string> {
  const run = await loadRun(ctx, id);
  const item = scoped(run.dataAgentUrl, run.scope).flatMap((section) => section.items).find((candidate) => candidate.id === itemId);
  const finding = (await findings(ctx, id)).find((candidate) => candidate.itemId === itemId);
  if (!item || !finding) throw new Error('Run this checklist item before opening its details.');
  return renderItemHtml(item, { ...finding, progressText: progressLine(finding.status, finding.progress) });
}

/** What the executive summary is told about the checks that the review left out by choice, so that it says so instead of presenting them as missing. */
function skippedNote(run: { dataAgentUrl: string; scope?: string | null }): string | undefined {
  const skipped = skippedCounts(run.dataAgentUrl, run.scope);
  const kinds = TIERS.filter((tier) => skipped[tier]).map((tier) => `${skipped[tier]} ${TIER_LABELS[tier].toLowerCase()}`);
  return kinds.length
    ? `Scope: the reviewer chose to skip some checks (${kinds.join(' and ')} checks), so they are not in the table above. Say so in one short plain sentence at the end of the Verdict, and never present them as missing, failing or forgotten.`
    : undefined;
}

export async function summarizeReview(ctx: StoreContext, id: string): Promise<string> {
  const run = await loadRun(ctx, id);
  const info = { displayName: run.displayName };
  const sections = scoped(run.dataAgentUrl, run.scope);
  const inScope = new Set(sections.flatMap((section) => section.items.map((item) => item.id)));
  const rows = (await findings(ctx, id)).filter((row) => inScope.has(row.itemId));
  if (sections.some((section) => section.items.some((item) => !rows.some((row) => row.itemId === item.id)))) {
    throw new Error('Run all checklist items before generating the executive summary.');
  }
  if (rows.some((row) => !STATUSES.includes(row.status as Status))) throw new Error('Retry the failed checks before generating an executive summary.');
  const completed = rows.map((row): [string, Finding] => [row.itemId, {
    itemId: row.itemId, status: row.status as Status, headline: row.headline, evidence: row.evidence,
    recommendation: row.recommendation, fixable: row.fixable, ...(parseProgress(row.progress) ? { progress: parseProgress(row.progress) } : {}),
  }]);
  const summary = await summarizeFindings(foundryClient(ctx), {
    sections, info, timeoutMs: SUMMARY_TIMEOUT_MS,
    findings: new Map(completed), skipped: skippedNote(run),
  });
  if (!summary.trim()) throw new Error('The agent returned an empty summary. Retry summary generation.');
  // The summary tells what was checked: when the choice of checks changed meanwhile (in another tab) it is the summary of another review, and it is not kept.
  const after = await loadRun(ctx, id);
  if (scopeText(scopeTiers(after.scope)) !== scopeText(scopeTiers(run.scope))) throw new Error('The checks to run changed while the summary was written. Write the summary again.');
  await writeArtifact(ctx, id, 'summary', summary);
  await ctx.getDataClient().ReviewRun.update({ id }, { status: 'complete' });
  return summary;
}

export async function reviewReport(ctx: StoreContext, id: string): Promise<string> {
  const run = await loadRun(ctx, id);
  const sections = scoped(run.dataAgentUrl, run.scope);
  const inScope = new Set(sections.flatMap((section) => section.items.map((item) => item.id)));
  const rows = (await findings(ctx, id)).filter((row) => inScope.has(row.itemId));
  const total = sections.reduce((sum, section) => sum + section.items.length, 0);
  const summary = run.status === 'complete'
    ? await readArtifact(ctx, id, 'summary')
    : `### Partial review\n${rows.length} of ${total} checks have results. The executive summary is not yet available.`;
  const report = {
    sections, results: Object.fromEntries(rows.map((row) => [row.itemId, { ...row, progressText: progressLine(row.status, row.progress) }])),
    info: { displayName: run.displayName }, summary,
  };
  const { renderReport } = await import('./core/reportMarkdown.js');
  const remediation = remediationReport(report.sections, report.results, await remediationState(ctx, id), run.status === 'complete');
  const html = renderReportHtml(report);
  return JSON.stringify({
    html: html.includes('</body>') ? html.replace('</body>', `${remediation.html}</body>`) : `${html}${remediation.html}`,
    markdown: `${renderReport(report)}\n${remediation.markdown}`,
  });
}

export async function previewReviewFix(ctx: StoreContext, id: string, itemId: string): Promise<string> {
  const { previewSharedProposal } = await import('./improve.js');
  return await previewSharedProposal(ctx, id, itemId);
}

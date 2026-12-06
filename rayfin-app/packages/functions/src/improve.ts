import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { gunzipSync, gzipSync, strFromU8, strToU8 } from 'fflate';
import { parseModelUrl } from './core/fabric.js';
import { CAPACITY_LIMIT_TEXT } from './core/capacity.js';
import { DIFF_CSS, renderDiffHtml } from './core/fixes.js';
import { fingerprintFiles, fingerprintParts } from './core/fingerprint.js';
import { classifyChange, classifyOps, diffStats, duplicatedProperties, maxRisk, replayOps } from './core/changeSet.js';
import { FIX_RULES_VERSION, contractOf, groundingOf, judgeChanges, plainTitle, refusalOf } from './core/fixContracts.js';
import * as definition from './core/definition-apply.js';
import { backupToZip } from './core/backup-zip.js';
import { buildBundle } from './core/bundle.js';
import { buildAiContext } from './aiContext.js';
import { AI_SCOPE_ITEMS } from './aiScope.js';
import { verifyModelAccess } from './approval.js';
import { ciResources } from './ciKit.js';
import { PREP_FOR_AI_ITEMS } from './prepForAi.js';
import { proposeFix, type ProposedOp } from './engine.js';
import { publicError } from './errors.js';
import { foundryClient } from './foundry.js';
import { bundleReportsOf, impactFor, readStoredUsage, saveStoredUsage, scanReportUsage, summaryOf, toStoredUsage } from './improveReports.js';
import { checkMeasuresAfterApply, invalidMeasures, type Run } from './measureStates.js';
import { PowerBiQueries } from './powerbi.js';
import { affectedChecks } from './recheck.js';
import { invalidateStaleSignoff, requireRunIdentity, saveRunIdentity } from './remediation.js';
import { resourceDir } from './resources.js';
import { agentBudget, loadSnapshot, reviewState } from './review.js';
import { ROUTE_LABELS, isProposable, withRoute, type Route } from './routes.js';
import { findings, loadRun, scoped } from './runs.js';
import { deterministicId, writeArtifact, type StoreContext } from './store.js';
import { requiredUserAuth, validateUserToken, type UserIdentity } from './userAuth.js';
import {
  addChange, contextText, deleteOperationTarget, deleteProposals, findBackup, itemsOf, listBackups, listChangeRecords, listChanges, listProposals,
  loadOperation, loadOperationTarget, loadPackedBackup, MAX_EDITS, parseContext, proposalId, readContext, saveBackup, saveContext, saveOperation, saveOperationTarget,
  saveProposal, type BackupInfo, type ChangeOp, type ChangeRecord, type ImproveContext, type OperationRecord, type StoredProposal,
} from './improveStore.js';

type Part = definition.Part;

/** Test seams: the `fetch` the apply engine talks to Fabric with, and its clock and sleep. */
export const hooks: { fetch?: typeof fetch; sleep?: (ms: number) => Promise<void>; now?: () => number } = {};

/** One advance of an operation must leave time for saving its outcome inside the platform's 250 s. */
const ADVANCE_BUDGET_MS = 170_000;
/** How long a call that is advancing an operation keeps others away: its budget and what it needs to save its outcome. A call that died frees the operation after this. */
const LEASE_MS = ADVANCE_BUDGET_MS + 30_000;
const MAX_APPLY_PROPOSALS = 40;
const DIFF_HTML_LIMIT = 300_000;
/** A bundle bigger than this cannot be handed back by a function call. */
const MAX_BUNDLE_BYTES = 8_000_000;
const STALE_FINDING = 'The model changed. Run this check again.';

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');
const clock = () => (hooks.now ? hooks.now() : Date.now());

/** Direct changes are a deployment decision: only the exact word "enabled" switches them on, and a missing secret means off. */
export function modelWrites(ctx: Pick<StoreContext, 'Secrets'>): { enabled: boolean; reason: string } {
  let value = '';
  try {
    value = String(ctx.Secrets.MODEL_WRITES ?? '').trim().toLowerCase();
  } catch {
    // A secret that was never deployed throws when it is read.
  }
  if (value === 'enabled') return { enabled: true, reason: '' };
  return { enabled: false, reason: 'Direct changes are switched off for this deployment. Export the proposals as a pull request bundle and apply them through your CI/CD process instead.' };
}

const applyContext = (token: string) => ({
  token, ...(hooks.fetch ? { fetch: hooks.fetch } : {}), ...(hooks.sleep ? { sleep: hooks.sleep } : {}), ...(hooks.now ? { now: hooks.now } : {}),
});

/**
 * The fingerprint of a definition with every TMDL file in the canonical form Fabric stores it in. What an export would have made and what Fabric holds
 * after a pipeline applied it can differ in whitespace, order and flag spelling, and are the same model: they have the same canonical fingerprint.
 */
function canonicalFingerprint(parts: Part[]): string {
  return fingerprintParts(parts.map((part) => /\.tmdl$/i.test(part.path)
    ? definition.partFromText(part.path, definition.canonicalizeTmdl(Buffer.from(part.payload, 'base64').toString('utf8'))) as Part
    : part));
}

/**
 * The parts a save in Prep data for AI or of the synonyms writes: the Copilot/ parts (Power BI Desktop) or the linguistic schema of a culture (the Power BI service,
 * which keeps the AI instructions, the AI data schema and the synonyms there).
 */
const PREP_FOR_AI_PART = /^(copilot\/|definition\/cultures\/[^/]+\.tmdl$)/i;
/**
 * What Power BI writes in the other parts with such a save: the tooling annotation of model.tmdl (see usesCopilotTooling in prepForAi.ts), the reference to the
 * culture it added, and the lineage tags that the editor in the service gives the objects that had none. None of them changes what the model is or answers.
 */
const SAVE_MARKERS = [
  /^[ \t]*annotation[ \t]+PBI_ProTooling[ \t]*=[^\r\n]*\r?\n?/gim,
  /^[ \t]*ref[ \t]+cultureInfo[ \t][^\r\n]*\r?\n?/gim,
  /^[ \t]*lineageTag[ \t]*:[^\r\n]*\r?\n?/gim,
];

/**
 * A part as it is compared to tell a change made in Prep data for AI from any other: TMDL in Fabric's canonical form, the model settings as JSON, anything else as it is.
 * `withoutMarkers` also leaves out what Power BI writes with a save in Prep data for AI (SAVE_MARKERS), and the Q&A switch that the Copilot tooling experience turns off.
 */
function comparable(path: string, text: string, withoutMarkers: boolean): string {
  const plain = text.replace(/^\uFEFF/, '');
  if (/\.tmdl$/i.test(path)) {
    const kept = withoutMarkers ? SAVE_MARKERS.reduce((current, marker) => current.replace(marker, ''), plain) : plain;
    return definition.canonicalizeTmdl(kept).replace(/\n{2,}/g, '\n').trim();
  }
  if (/(^|\/)definition\.pbism$/i.test(path)) {
    try {
      const json = JSON.parse(plain) as Record<string, unknown>;
      if (withoutMarkers && isRecord(json.settings)) delete json.settings.qnaEnabled;
      return JSON.stringify(json);
    } catch {
      return plain.trim();
    }
  }
  return plain.trim();
}

/**
 * Which parts of the live model differ from the reviewed one: the Copilot/ parts that Prep data for AI wrote, the parts where only the markers that Power BI writes
 * with them changed, and the parts that changed in any other way. A part that Fabric only stored in its own form did not change.
 */
function liveChanges(files: Map<string, string>, live: Part[]): { prep: string[]; markers: string[]; other: string[] } {
  const keyed = (entries: Iterable<[string, string]>) => new Map([...entries].map(([path, text]) => [path.replace(/\\/g, '/').toLowerCase(), { path, text }]));
  const before = keyed(files);
  const after = keyed(live.map((part) => [part.path, Buffer.from(part.payload, 'base64').toString('utf8')] as [string, string]));
  const prep: string[] = [];
  const markers: string[] = [];
  const other: string[] = [];
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    const old = before.get(key);
    const now = after.get(key);
    const path = (now ?? old)?.path ?? key;
    if (old?.text === now?.text) continue;
    if (PREP_FOR_AI_PART.test(key)) prep.push(path);
    else if (!old || !now) other.push(path);
    else if (comparable(key, old.text, false) === comparable(key, now.text, false)) continue;
    else if (comparable(key, old.text, true) === comparable(key, now.text, true)) markers.push(path);
    else other.push(path);
  }
  return { prep: prep.sort(), markers: markers.sort(), other: other.sort() };
}

/** What the AI assistants can use: the tables, columns and measures that the AI data schema and the model leave available. Empty when it cannot be read. */
function aiScopeOf(files: Map<string, string>, info: { displayName: string }): string {
  try {
    const context = buildAiContext(files, info);
    return JSON.stringify(context.tables.map((table) => [table.name, table.columns.map((column) => column.name).sort(), table.measures.map((measure) => measure.name).sort()])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0]))));
  } catch {
    return '';
  }
}

/**
 * The checks a change in Prep data for AI makes out of date in this review: every check that reads that configuration (among them the scope of the model and the checks
 * whose verdict an AI instruction or a synonym can settle) and, when the change also changed what the AI can use, the checks that judge the model within that scope.
 * Only checks that have a result count: the others have not run yet.
 */
function checksAfterPrepChange(files: Map<string, string>, live: Part[], info: { displayName: string }, assessed: Iterable<string>): string[] {
  const scopeChanged = aiScopeOf(files, info) !== aiScopeOf(new Map(definition.partsToFiles(live as definition.Part[]) as Map<string, string>), info);
  const reads = (itemId: string) => PREP_FOR_AI_ITEMS.has(itemId) || (scopeChanged && AI_SCOPE_ITEMS.has(itemId));
  return [...new Set(assessed)].filter(reads).sort();
}

/** What an update of this definition could harm (an incremental refresh policy): read once per version of the model, because every answer of this page carries it. */
const risksByVersion = new Map<string, { blocked: string[]; warnings: string[] }>();
function modelRisksOf(version: string, files: Map<string, string>): { blocked: string[]; warnings: string[] } {
  let risks = risksByVersion.get(version);
  if (!risks) {
    risks = definition.modelRisks([...files].map(([path, text]) => definition.partFromText(path, text))) as { blocked: string[]; warnings: string[] };
    if (risksByVersion.size >= 8) risksByVersion.delete(risksByVersion.keys().next().value as string);
    risksByVersion.set(version, risks);
  }
  return risks;
}

async function caller(ctx: StoreContext, runId: string, userToken: string): Promise<UserIdentity> {
  const identity = validateUserToken(userToken, requiredUserAuth(ctx));
  await requireRunIdentity(ctx, runId, identity);
  return identity;
}

/** The account that owns the review, its snapshot, and (unless told not to) proof that the token still has access to the model. */
async function reviewed(ctx: StoreContext, runId: string, userToken: string, options: { verify?: boolean } = {}) {
  const identity = await caller(ctx, runId, userToken);
  const snapshot = await loadSnapshot(ctx, runId);
  const { workspaceId, modelId } = parseModelUrl(snapshot.run.modelUrl);
  if (options.verify !== false) await verifyModelAccess(userToken, workspaceId, modelId);
  return { identity, workspaceId, modelId, ...snapshot };
}

const titleOf = (text: string) => plainTitle(text);

// ---- State ----

interface PlanItem {
  itemId: string; title: string; status: 'warn' | 'fail' | 'manual'; headline: string; route: Route; critical: boolean; /** Strongly recommended, never required: see readiness.ts. */ recommended?: boolean; proposable: boolean; proposalId?: string;
}

type ProposalFinding = { itemId: string; status: string; headline: string; evidence: string; recommendation: string; fixable: boolean; route?: Route };

/** The checks that find what a measure or a column returns wrong, or a table the dimensions cannot filter: their open findings go with every other proposal, so that no fix writes the defect down, keeps the wrong value or builds on it. */
const DEFECT_ITEMS: ReadonlySet<string> = new Set(['i01', 'i05', 'i57', 'i67', 'i69']);

/** The open findings of the defect checks, other than the one being fixed, as short lines of data for the fix agent. */
export function defectsFor(rows: readonly { itemId: string; status: string; headline?: string | null; recommendation?: string | null }[], itemId: string): string {
  return rows
    .filter((row) => row.itemId !== itemId && DEFECT_ITEMS.has(row.itemId) && (row.status === 'warn' || row.status === 'fail'))
    .map((row) => `- ${row.itemId} (${row.status}): ${(row.headline ?? '').slice(0, 300)}. Its correction: ${(row.recommendation ?? '').replace(/\s+/g, ' ').trim().slice(0, 450)}`)
    .join('\n');
}

function findingFingerprint(finding: ProposalFinding): string {
  return createHash('sha256').update(JSON.stringify([
    finding.itemId, finding.status, finding.headline, finding.evidence, finding.recommendation, finding.fixable, finding.route, FIX_RULES_VERSION,
  ])).digest('hex');
}

const contextFingerprint = (context: ImproveContext): string => createHash('sha256').update(JSON.stringify([context.consumption, context.stability, context.business])).digest('hex');

function proposalIsCurrent(proposal: StoredProposal, current: string, finding: ProposalFinding | undefined, context: ImproveContext): boolean {
  return !!finding && !!proposal.revision && proposal.baseFingerprint === current && !!proposal.findingFingerprint
    && proposal.findingFingerprint === findingFingerprint(finding) && proposal.contextFingerprint === contextFingerprint(context) && !!finding.route;
}

function publicProposal(proposal: StoredProposal, current: string, finding: ProposalFinding | undefined, context: ImproveContext) {
  const { baseFingerprint: _base, findingFingerprint: _finding, contextFingerprint: _context, edits: _edits, ...rest } = proposal;
  return { ...rest, stale: !proposalIsCurrent(proposal, current, finding, context) };
}

/** What the page sees of the operation: it is done only once its outcome has been saved, so a page that reloads in between resumes it. */
function operationView(record: OperationRecord) {
  const view = definition.publicOperation(record.operation) as Record<string, unknown>;
  const ended = view.state === 'done' || view.state === 'failed';
  return { ...view, done: ended && record.finalized, ok: view.state === 'done' && record.finalized };
}

async function buildState(ctx: StoreContext, runId: string, options: { finishedOperation?: boolean } = {}) {
  // None of these reads depends on another, so they are all asked for at once: a database that answers slowly (a throttled capacity delays every
  // request by 20 s) then costs two waits however much there is to read, the second for the proposals that the index names, instead of one wait each.
  const reads = Promise.all([findings(ctx, runId), listProposals(ctx, runId), listBackups(ctx, runId), listChanges(ctx, runId), loadOperation(ctx, runId), readContext(ctx, runId), readStoredUsage(ctx, runId)]);
  reads.catch(() => undefined);
  const { run, files } = await loadSnapshot(ctx, runId);
  const current = fingerprintFiles(files);
  const [rows, proposals, backups, changes, record, context, usage] = await reads;
  const proposalOf = new Map(proposals.map((proposal) => [proposal.itemId, proposal]));
  const byItem = new Map(rows.map((row) => [row.itemId, withRoute(row)]));
  // A model that an update could harm is never changed from here: the page says why instead of offering it.
  const blocked = modelWrites(ctx).enabled ? modelRisksOf(current, files).blocked : [];
  const writes = blocked.length ? { enabled: false, reason: `${blocked[0]} Export the change for your pipeline instead.` } : modelWrites(ctx);
  const plan: PlanItem[] = [];
  const sections = scoped(run.dataAgentUrl, run.scope);
  // A check that the review leaves out keeps its finding and its proposal, but neither is offered here (see `scoped`).
  const inScope = new Set(sections.flatMap((section) => section.items.map((item) => item.id)));
  for (const section of sections) {
    for (const item of section.items) {
      const finding = byItem.get(item.id);
      if (!finding?.route || !['warn', 'fail', 'manual'].includes(finding.status)) continue;
      const proposal = proposalOf.get(item.id);
      plan.push({
        itemId: item.id, title: titleOf(item.text), status: finding.status as PlanItem['status'], headline: finding.headline.slice(0, 256), route: finding.route,
        critical: item.critical, ...(item.recommended ? { recommended: true } : {}), proposable: isProposable(finding.route, finding.fixable), ...(proposal ? { proposalId: proposal.id } : {}),
      });
    }
  }
  return {
    writes, context, plan, backups, changes,
    // What each proposal that needs review reaches in the reports of this workspace is only known once the reports were read (see improveReports).
    proposals: proposals.filter((proposal) => inScope.has(proposal.itemId)).map((proposal) => {
      const shown = publicProposal(proposal, current, byItem.get(proposal.itemId), context);
      const impact = usage && !shown.stale ? impactFor(proposal, files, current, usage) : undefined;
      return impact ? { ...shown, impact } : shown;
    }),
    ...(usage ? { reports: summaryOf(usage) } : {}),
    ...(record && (!record.finalized || options.finishedOperation) ? { operation: operationView(record) } : {}),
  };
}

export async function improveState(ctx: StoreContext, runId: string): Promise<string> {
  return JSON.stringify({ state: await buildState(ctx, runId) });
}

export async function improveSaveContext(ctx: StoreContext, runId: string, contextJson: string): Promise<string> {
  await loadRun(ctx, runId);
  let value: unknown;
  try {
    value = JSON.parse(contextJson);
  } catch {
    throw new Error('The context is not valid.');
  }
  await saveContext(ctx, runId, parseContext(value));
  return JSON.stringify({ state: await buildState(ctx, runId) });
}

// ---- Proposals ----

/** The agent's own wording talks about checks and previews; on this page it is a proposal, and nothing is kept when it does not finish. */
function proposalError(error: unknown): string {
  const message = publicError(error);
  if (/did not finish within the time available|did not answer the request|response stalled|timed out/i.test(message)) {
    return 'The agent did not finish this proposal in time, and nothing was kept. Try again: a proposal that touches many objects can take a second attempt.';
  }
  if (/did not finish its proposal/i.test(message)) return 'The agent ended without finishing this proposal, and nothing was kept. Try again.';
  return message;
}

export async function improvePropose(ctx: StoreContext, runId: string, itemId: string): Promise<string> {
  const startedAt = Date.now();
  // The three reads do not depend on each other: asked one after another, a database that answers slowly would use up the time of the agent before it starts.
  const [{ run, files, info }, rows, context] = await Promise.all([loadSnapshot(ctx, runId), findings(ctx, runId), readContext(ctx, runId)]);
  const item = scoped(run.dataAgentUrl, run.scope).flatMap((section) => section.items).find((candidate) => candidate.id === itemId);
  const stored = rows.find((candidate) => candidate.itemId === itemId);
  const finding = stored && withRoute(stored);
  if (!item || !finding?.route) throw new Error('Run this check and wait for a warning or a failure before asking for a proposal.');
  if (!isProposable(finding.route, finding.fixable)) throw new Error(`The app cannot propose a change for this finding (${ROUTE_LABELS[finding.route]}).`);
  const baseFingerprint = fingerprintFiles(files);
  const sourceFingerprint = findingFingerprint(finding);
  let result: Awaited<ReturnType<typeof proposeFix>>;
  try {
    result = await proposeFix(foundryClient(ctx), {
      model: { loadDefinition: async () => files }, item, finding, info, route: finding.route, variant: 'improve', context: contextText(context),
      defects: defectsFor(rows, itemId),
      skillsDir: join(resourceDir(), 'skills'), timeoutMs: agentBudget(startedAt),
    });
  } catch (error) {
    throw new Error(proposalError(error));
  }
  const [latestSnapshot, latestRows, latestContext] = await Promise.all([loadSnapshot(ctx, runId), findings(ctx, runId), readContext(ctx, runId)]);
  const latestFinding = latestRows.find((candidate) => candidate.itemId === itemId);
  if (fingerprintFiles(latestSnapshot.files) !== baseFingerprint || !latestFinding
    || findingFingerprint(withRoute(latestFinding)) !== sourceFingerprint || contextFingerprint(latestContext) !== contextFingerprint(context)) {
    throw new Error('The model, finding, or business context changed while the proposal was being prepared. Nothing was saved; review it and propose again.');
  }
  const id = proposalId(runId, itemId);
  const common = {
    id, itemId, title: titleOf(item.text), route: finding.route, createdAt: new Date(clock()).toISOString(),
    baseFingerprint, findingFingerprint: sourceFingerprint, contextFingerprint: contextFingerprint(context), revision: randomUUID(),
  };
  let proposal: StoredProposal;
  if (result.draft) {
    proposal = { ...common, summary: result.draft.title, risk: 'none', warnings: result.draft.warnings, ops: [], files: [], diffHtml: '', draft: result.draft, edits: [] };
  } else if (result.noFix) {
    const cannot = contractOf(itemId)?.cannot;
    proposal = { ...common, summary: '', risk: 'none', warnings: result.warnings, ops: [], files: [], diffHtml: '', noChange: [result.noFix, cannot].filter(Boolean).join(' ').slice(0, 700), edits: [] };
  } else {
    proposal = { ...common, ...editProposal(files, result, { id: itemId, title: titleOf(item.text) }) };
  }
  await saveProposal(ctx, runId, proposal);
  return JSON.stringify({ state: await buildState(ctx, runId), proposalId: id });
}

/** A Review preview and the Improve plan use the same stored proposal and exact edit journal. */
export async function previewSharedProposal(ctx: StoreContext, runId: string, itemId: string): Promise<string> {
  const [snapshot, firstRows, firstContext, firstProposals] = await Promise.all([loadSnapshot(ctx, runId), findings(ctx, runId), readContext(ctx, runId), listProposals(ctx, runId)]);
  let { run, files } = snapshot;
  const item = scoped(run.dataAgentUrl, run.scope).flatMap((section) => section.items).find((candidate) => candidate.id === itemId);
  let row = firstRows.find((candidate) => candidate.itemId === itemId);
  let finding = row && withRoute(row);
  let context = firstContext;
  if (!item || !finding?.route || !isProposable(finding.route, finding.fixable)) {
    throw new Error('This finding does not support a model-definition fix preview.');
  }
  let proposal = firstProposals.find((candidate) => candidate.itemId === itemId);
  const reused = !!proposal && proposalIsCurrent(proposal, fingerprintFiles(files), finding, context);
  if (!reused) {
    await improvePropose(ctx, runId, itemId);
    const [again, rows, latestContext, proposals] = await Promise.all([loadSnapshot(ctx, runId), findings(ctx, runId), readContext(ctx, runId), listProposals(ctx, runId)]);
    ({ run, files } = again);
    row = rows.find((candidate) => candidate.itemId === itemId);
    finding = row && withRoute(row);
    context = latestContext;
    proposal = proposals.find((candidate) => candidate.itemId === itemId);
  }
  if (!proposal || !proposalIsCurrent(proposal, fingerprintFiles(files), finding, context)) {
    throw new Error('The model, finding, or business context changed before the proposal could be shown. Review it and try again.');
  }
  const replayed = proposal.edits.length ? replayOps(files, proposal.edits).files : files;
  const changes = [...files].flatMap(([path, before]) => {
    const after = replayed.get(path);
    return after !== undefined && after !== before ? [{ path, before, after }] : [];
  });
  return JSON.stringify({
    proposalId: proposal.id, revision: proposal.revision, reused, risk: proposal.risk,
    summary: proposal.summary, warnings: proposal.warnings, noFix: proposal.noChange ?? '', route: proposal.route,
    ...(proposal.grounding ? { grounding: proposal.grounding } : {}),
    ...(proposal.draft ? { draft: proposal.draft } : {}),
    html: changes.length ? proposal.diffHtml : '',
    // The Review page shows the change and leaves applying and exporting it to the Improve page, with its checks. Pages built before that read
    // these two fields and offered them as downloads, so they are still sent, empty.
    patch: '', zip: '',
  });
}

type Fix = Awaited<ReturnType<typeof proposeFix>>;

type EditProposal = Pick<StoredProposal, 'summary' | 'risk' | 'warnings' | 'ops' | 'files' | 'diffHtml' | 'noChange' | 'edits' | 'grounding'>;

/**
 * The agent's edits as a proposal, when they are a fix of the finding's check. A change that does not resolve the check (a comment on a table is
 * no star schema) is never offered as a fix, whatever the agent says: the proposal says in words that nothing acceptable was found.
 */
function editProposal(files: Map<string, string>, result: Fix, item: { id: string; title: string }): EditProposal {
  const nothing = (reason: string): EditProposal => ({ summary: '', risk: 'none' as const, warnings: result.warnings, ops: [], files: [], diffHtml: '', noChange: reason.slice(0, 700), edits: [] });
  if (result.ops.length > MAX_EDITS) return nothing(`The agent made ${result.ops.length} separate edits, more than the ${MAX_EDITS} that one proposal can hold exactly. Ask again for a smaller part of the change.`);
  let replayed: Map<string, string>;
  try {
    replayed = replayOps(files, result.ops).files;
  } catch (error) {
    return nothing(`The proposed edits could not be replayed on the model: ${publicError(error)}`);
  }
  for (const [path, text] of result.files as Map<string, string>) {
    if (replayed.get(path) !== text) return nothing('The proposed edits could not be reproduced exactly, so they are not offered.');
  }
  const classified = classifyOps(files, result.ops);
  if (!classified.problems.length && classified.risk === 'none') return nothing('The proposed edits change nothing in the model.');
  const risk = classified.problems.length ? 'blocked' : classified.risk;
  let grounding: StoredProposal['grounding'];
  if (risk !== 'blocked') {
    const judged = judgeChanges(item.id, classifyChange(files, replayed));
    if (!judged.ok && !judged.blocked) return nothing(refusalOf(item.id, item.title, judged));
    grounding = groundingOf(item.id, judged);
  }
  const ops: ChangeOp[] = classified.ops.map((op) => ({ path: op.path.slice(0, 400), kind: op.kind, risk: op.risk === 'none' ? 'safe' : op.risk, object: op.object, note: op.note }));
  const html = `<style>${DIFF_CSS}</style>${renderDiffHtml(result.changes)}`;
  return {
    summary: result.summary, risk, warnings: [...result.warnings, ...classified.problems].slice(0, 6), ops,
    files: diffStats(files, replayed), diffHtml: html.length > DIFF_HTML_LIMIT ? '<p>The diff is too large to show here. Export the proposal to read the files.</p>' : html,
    edits: result.ops, ...(grounding ? { grounding } : {}),
  };
}

export async function improveDiscard(ctx: StoreContext, runId: string, proposalIdValue: string): Promise<string> {
  await loadRun(ctx, runId);
  if (typeof proposalIdValue !== 'string' || !proposalIdValue) throw new Error('Choose a proposal to discard.');
  await deleteProposals(ctx, runId, [proposalIdValue]);
  return JSON.stringify({ state: await buildState(ctx, runId) });
}

/**
 * The proposals a person chose, each checked against the model and the exact revision the page showed.
 */
async function chosenProposals(ctx: StoreContext, runId: string, ids: unknown, current: string) {
  if (!Array.isArray(ids) || !ids.every((id) => typeof id === 'string')) throw new Error('Choose the proposals to use.');
  const run = await loadRun(ctx, runId);
  const inScope = new Set(scoped(run.dataAgentUrl, run.scope).flatMap((section) => section.items.map((item) => item.id)));
  const known = await listProposals(ctx, runId);
  const currentFindings = new Map((await findings(ctx, runId)).map((row) => [row.itemId, withRoute(row)]));
  const context = await readContext(ctx, runId);
  const chosen: StoredProposal[] = [];
  const skipped: { proposalId: string; reason: string }[] = [];
  const seen = new Set<string>();
  for (const entry of ids as string[]) {
    const at = entry.indexOf('@');
    const id = at < 0 ? entry : entry.slice(0, at);
    const shown = at < 0 ? undefined : entry.slice(at + 1);
    if (seen.has(id)) continue;
    seen.add(id);
    const proposal = known.find((candidate) => candidate.id === id);
    if (!proposal) skipped.push({ proposalId: id, reason: 'The proposal no longer exists.' });
    else if (!inScope.has(proposal.itemId)) skipped.push({ proposalId: id, reason: 'Its check is left out of this review.' });
    else if (!shown) skipped.push({ proposalId: id, reason: 'Choose the exact proposal revision shown on the Improve page.' });
    else if (shown !== proposal.revision) skipped.push({ proposalId: id, reason: 'It was made again after you looked at it. Look at the new proposal and choose it again.' });
    else if (!proposalIsCurrent(proposal, current, currentFindings.get(proposal.itemId), context)) skipped.push({ proposalId: id, reason: 'The model, finding, or business context changed since this proposal. Propose it again.' });
    else if (proposal.draft) skipped.push({ proposalId: id, reason: 'It is a draft for you to paste in Power BI, not a change to the model.' });
    else if (proposal.noChange || !proposal.edits.length) skipped.push({ proposalId: id, reason: 'It proposes no change.' });
    else if (proposal.risk === 'blocked') skipped.push({ proposalId: id, reason: 'It contains a change the app never makes automatically.' });
    else if (proposal.route !== 'agent-editable') skipped.push({ proposalId: id, reason: 'It is not a change to the model definition.' });
    else chosen.push(proposal);
  }
  return { chosen, skipped };
}

/** The expressions of the one-line measures that edits add (lines of the new text that the old text did not have), compared without spaces, quotes or case. */
function addedMeasureExpressions(edits: readonly ProposedOp[]): string[] {
  return edits.flatMap((edit) => edit.newStr.split(/\r?\n/).filter((line) => !edit.oldStr.includes(line))
    .map((line) => /^\s*measure\s+(?:'[^']+'|[^\s=]+)\s*=\s*(\S.*)$/.exec(line)?.[1])
    .filter((expression): expression is string => !!expression)
    .map((expression) => expression.replace(/['"\s]/g, '').toLowerCase()));
}

/**
 * What a proposal would do a second time on top of the ones before it: describe an object that one of them describes (two descriptions written from two findings would be
 * joined into one that says two things), or add a measure whose expression one of them adds under another name. Such a proposal waits for the next round, where it is
 * proposed again on the model as it then is.
 */
export function secondTime(files: Map<string, string>, replayed: Map<string, string>, next: Map<string, string>, earlier: readonly ProposedOp[], edits: readonly ProposedOp[]): string | undefined {
  const paths = [...new Set(edits.map((edit) => edit.path))];
  const pick = (map: Map<string, string>) => new Map(paths.map((path) => [path, map.get(path) ?? '']));
  const described = new Set(classifyChange(pick(files), pick(replayed)).filter((change) => change.kind === 'description').map((change) => change.object));
  const again = described.size ? classifyChange(pick(replayed), pick(next)).find((change) => change.kind === 'description' && described.has(change.object)) : undefined;
  if (again) return `it would describe ${again.object} a second time`;
  const added = new Set(addedMeasureExpressions(earlier));
  return addedMeasureExpressions(edits).some((expression) => added.has(expression)) ? 'it adds a measure that another selected proposal already adds' : undefined;
}

/**
 * The edits of the chosen proposals replayed in order, as far as they fit together. Each proposal is made on its own, from the same version of the model, so one whose edits
 * touch lines that an earlier one changed cannot be replayed after it (the text it replaces is no longer there). It is left out, with its reason, and the others go through:
 * refusing the whole choice would make "apply the safe changes" fail on any model with many findings. The proposals that were left out are out of date once the others have
 * gone in, so the page asks for them again. What goes in is judged as one change.
 */
function fit(files: Map<string, string>, chosen: StoredProposal[]): { replayed: Map<string, string>; used: StoredProposal[]; left: { proposalId: string; reason: string }[] } {
  let replayed = files;
  const used: StoredProposal[] = [];
  const left: { proposalId: string; reason: string }[] = [];
  for (const proposal of chosen) {
    try {
      const next = replayOps(replayed, proposal.edits).files;
      // Two proposals that set the same property through the same text both replay, and the property would be stated twice: the definition would not load.
      const doubled = [...new Set(proposal.edits.map((edit) => edit.path))]
        .flatMap((path) => duplicatedProperties(next.get(path) ?? '').filter((entry) => !duplicatedProperties(files.get(path) ?? '').includes(entry)));
      if (doubled.length) throw new Error(`it would state ${doubled[0]} twice`);
      const twice = secondTime(files, replayed, next, used.flatMap((entry) => entry.edits), proposal.edits);
      if (twice) throw new Error(twice);
      replayed = next;
      used.push(proposal);
    } catch (error) {
      const before = used.length ? `"${used.map((entry) => entry.title).join('", "')}"` : '';
      left.push({
        proposalId: proposal.id,
        reason: before
          ? `It changes lines that ${before} also change, so it cannot go in together with ${used.length === 1 ? 'it' : 'them'}. It is left for the next round: propose it again once ${used.length === 1 ? 'that change has' : 'those changes have'} gone through.`
          : `It could not be applied to the model as reviewed (${publicError(error).replace(/^Edit \d+ of \d+ \([^)]*\) could not be applied: /, '')})`,
      });
    }
  }
  if (!used.length) throw new Error(`None of the selected proposals can be used: ${left[0]?.reason ?? 'they change nothing'}`);
  if (maxRisk(classifyChange(files, replayed).map((change) => change.risk)) === 'blocked') throw new Error('The selected proposals include a change the app never makes automatically.');
  return { replayed, used, left };
}

/** The live definition, which must still be the one that was reviewed: changes made since would make every proposal wrong. */
async function liveDefinition(userToken: string, workspaceId: string, modelId: string, reviewedFingerprint: string): Promise<Part[]> {
  const live = await definition.getDefinition(applyContext(userToken), workspaceId, modelId) as Part[];
  if (fingerprintParts(live) !== reviewedFingerprint) {
    throw new Error('The model in Fabric changed since this review. Load the model again to start a new review, then propose the changes again.');
  }
  return live;
}

// ---- Backups ----

const partBytes = (parts: Part[]) => parts.reduce((total, part) => total + Buffer.byteLength(part.payload, 'base64'), 0);
const stamp = (date: Date) => date.toISOString().slice(0, 16).replace('T', ' ');

async function storeBackup(
  ctx: StoreContext, runId: string, parts: Part[], target: { workspaceId: string; modelId: string; displayName: string }, reason: BackupInfo['reason'], label: string,
): Promise<BackupInfo> {
  const createdAt = new Date(clock());
  const pkg = definition.makeBackup(parts, { ...target, reason, createdAt: createdAt.toISOString() });
  return await saveBackup(ctx, runId, {
    packed: definition.packBackup(pkg), fingerprint: pkg.fingerprint, reason, label: `${label} (${stamp(createdAt)} UTC)`, partCount: parts.length, bytes: partBytes(parts), createdAt,
  });
}

export async function improveBackup(ctx: StoreContext, runId: string, userToken: string): Promise<string> {
  const { identity, workspaceId, modelId, info } = await reviewed(ctx, runId, userToken);
  const live = await definition.getDefinition(applyContext(userToken), workspaceId, modelId) as Part[];
  const backup = await storeBackup(ctx, runId, live, { workspaceId, modelId, displayName: info.displayName }, 'manual', 'Backup taken by you');
  await addChange(ctx, runId, { kind: 'backup', outcome: 'info', actor: identity.name, summary: 'Backed up the model as it is in Fabric', backupId: backup.id, fingerprintBefore: backup.fingerprint });
  return JSON.stringify({ state: await buildState(ctx, runId), backupId: backup.id });
}

export async function improveBackupZip(ctx: StoreContext, runId: string, backupId: string): Promise<string> {
  const run = await loadRun(ctx, runId);
  const backup = await findBackup(ctx, runId, backupId);
  const pkg = definition.unpackBackup(await loadPackedBackup(ctx, runId, backupId));
  const name = definition.sanitizeFolderName(run.displayName);
  return JSON.stringify({ filename: `${name}-backup-${backup.createdAt.slice(0, 16).replace(/[-:]/g, '').replace('T', '-')}.zip`, zip: base64(backupToZip(pkg)) });
}

// ---- Export for CI/CD ----

export async function improveExport(ctx: StoreContext, runId: string, proposalIds: string[], userToken: string): Promise<string> {
  const { identity, workspaceId, modelId, info, files } = await reviewed(ctx, runId, userToken);
  const current = fingerprintFiles(files);
  const { chosen: asked, skipped: refused } = await chosenProposals(ctx, runId, proposalIds, current);
  if (!asked.length) throw new Error(`None of the selected proposals can be exported.${refused.length ? ` ${refused[0].reason}` : ''}`);
  const { replayed, used: chosen, left } = fit(files, asked);
  const skipped = [...refused, ...left];
  const live = await liveDefinition(userToken, workspaceId, modelId, current);
  const proposed = definition.filesToParts(replayed, live) as Part[];
  // What the pull request says about the reports needs the reports to have been read; an export never waits for them, and never fails for them.
  const usage = await readStoredUsage(ctx, runId).catch(() => undefined);
  const bundle = buildBundle({
    model: { workspaceId, modelId, displayName: info.displayName }, baseline: live as definition.Part[], proposed: proposed as definition.Part[], resources: ciResources(), now: new Date(clock()),
    changes: chosen.map((proposal) => ({
      proposalId: proposal.id, itemId: proposal.itemId, title: proposal.title, route: proposal.route, risk: proposal.risk === 'review' ? 'review' as const : 'safe' as const, summary: proposal.summary,
      ops: proposal.ops.filter((op) => op.risk !== 'blocked').map((op) => ({ path: op.path, kind: op.kind, risk: op.risk === 'review' ? 'review' as const : 'safe' as const, object: op.object })),
      ...(usage && proposal.risk === 'review' ? { reports: bundleReportsOf(impactFor(proposal, files, current, usage), usage) } : {}),
    })),
    skipped,
  });
  if (bundle.bytes.length > MAX_BUNDLE_BYTES) throw new Error('The export is too large to download from the app. Export fewer proposals at a time.');
  const backup = await storeBackup(ctx, runId, live, { workspaceId, modelId, displayName: info.displayName }, 'export', 'Before exporting for CI/CD');
  await addChange(ctx, runId, {
    kind: 'export', outcome: 'info', actor: identity.name, summary: `Exported ${chosen.length} proposal${chosen.length === 1 ? '' : 's'} for CI/CD`,
    detail: `items:${chosen.map((proposal) => proposal.itemId).join(',')}`, backupId: backup.id, fingerprintBefore: current, fingerprintAfter: canonicalFingerprint(proposed),
  });
  return JSON.stringify({
    state: await buildState(ctx, runId),
    export: { filename: bundle.filename, zip: base64(bundle.bytes), summary: bundle.summary, baseFingerprint: current, included: chosen.map((proposal) => proposal.id), skipped, files: bundle.files.length },
  });
}

// ---- Apply and restore ----

const isEnded = (operation: Record<string, unknown>) => operation.state === 'done' || operation.state === 'failed';

async function assertNoOperationInProgress(ctx: StoreContext, runId: string) {
  const existing = await loadOperation(ctx, runId);
  if (existing && !existing.finalized) throw new Error('Another change is still in progress for this review. Let it finish first.');
}

function confirmName(confirm: unknown, displayName: string) {
  if (typeof confirm !== 'string' || confirm.trim() !== displayName.trim()) throw new Error('Type the exact name of the model to confirm the change.');
}

const withoutTarget = (operation: Record<string, unknown>) => { const { targetParts: _target, ...rest } = operation; return rest; };
const packParts = (parts: Part[]) => Buffer.from(gzipSync(strToU8(JSON.stringify(parts)))).toString('base64');
const filesOf = (parts: Part[]) => new Map<string, string>(definition.partsToFiles(parts as definition.Part[]) as Map<string, string>);
/** Read-only queries on the model through Power BI's REST API, as the signed-in person: what checks an apply. */
function restQueries(userToken: string, workspaceId: string, modelId: string, modelName: string): Run {
  const queries = new PowerBiQueries({ workspaceId, modelId, modelName, getWorkspaceName: async () => '', getToken: async () => userToken });
  return (dax, signal) => queries.executeViaRest(dax, 5_000, signal);
}
function unpackParts(packed: string): Part[] {
  const value: unknown = JSON.parse(strFromU8(gunzipSync(Buffer.from(packed, 'base64'))));
  if (!Array.isArray(value) || !value.every((part) => isRecord(part) && typeof part.path === 'string' && typeof part.payload === 'string')) throw new Error('The stored change is not valid. Start it again.');
  return value as Part[];
}

export async function improveApply(ctx: StoreContext, runId: string, proposalIds: string[], confirm: string, userToken: string): Promise<string> {
  const writes = modelWrites(ctx);
  if (!writes.enabled) throw new Error(writes.reason);
  const { identity, workspaceId, modelId, info, files } = await reviewed(ctx, runId, userToken);
  confirmName(confirm, info.displayName);
  await assertNoOperationInProgress(ctx, runId);
  const current = fingerprintFiles(files);
  const harm = modelRisksOf(current, files).blocked[0];
  if (harm) throw new Error(`${harm} Export the change for your pipeline instead.`);
  const { chosen: asked, skipped } = await chosenProposals(ctx, runId, proposalIds, current);
  if (skipped.length) throw new Error(`${skipped[0].reason} Reload the page and choose again.`);
  if (!asked.length) throw new Error('Choose at least one proposal to apply.');
  if (asked.length > MAX_APPLY_PROPOSALS) throw new Error(`Apply at most ${MAX_APPLY_PROPOSALS} proposals at a time.`);
  const { replayed, used: chosen, left } = fit(files, asked);
  const leftOut = left.length ? `; ${left.length} that change${left.length === 1 ? 's' : ''} the same lines ${left.length === 1 ? 'was' : 'were'} left for the next round` : '';
  const live = await liveDefinition(userToken, workspaceId, modelId, current);
  const target = definition.filesToParts(replayed, live) as Part[];
  // The measures that are not valid before the change, so that the check after it blames the change only for what it broke. Unknown when they cannot be read.
  const invalidBefore = await invalidMeasures(restQueries(userToken, workspaceId, modelId, info.displayName)).then((list) => list.map((entry) => entry.ref), () => undefined);
  const operation = definition.newOperation({
    kind: 'apply', workspaceId, modelId, expectedFingerprint: current, targetParts: target as definition.Part[], changedPaths: diffStats(files, replayed).map((stat) => stat.path),
  }) as Record<string, unknown>;
  // The other checks the change can move (a time-intelligence measure once the date table is marked, a check whose finding names a rewritten measure): they
  // are marked to be run again with the applied ones, so that no score keeps counting what they said about the model before.
  const items = chosen.map((proposal) => proposal.itemId);
  const recheck = affectedChecks(chosen, (await findings(ctx, runId)).map((row) => ({ itemId: row.itemId, status: row.status, headline: row.headline ?? '', evidence: row.evidence ?? '', recommendation: row.recommendation ?? '' })))
    .filter((itemId) => !items.includes(itemId));
  await saveOperationTarget(ctx, runId, String(operation.id), packParts(target));
  await saveOperation(ctx, runId, {
    operation: withoutTarget(operation), kind: 'apply', actor: identity.name, items, proposalIds: chosen.map((proposal) => proposal.id),
    ...(recheck.length ? { recheck } : {}),
    summary: `Applied ${chosen.length} proposal${chosen.length === 1 ? '' : 's'}${leftOut}`, expectedFingerprint: fingerprintParts(target), finalized: false, baseFingerprint: current,
    ...(invalidBefore ? { invalidMeasuresBefore: invalidBefore } : {}),
  });
  return JSON.stringify({ state: await buildState(ctx, runId) });
}

export async function improveRestore(ctx: StoreContext, runId: string, backupId: string, confirm: string, userToken: string): Promise<string> {
  const writes = modelWrites(ctx);
  if (!writes.enabled) throw new Error(writes.reason);
  const { identity, workspaceId, modelId, info, files } = await reviewed(ctx, runId, userToken);
  confirmName(confirm, info.displayName);
  await assertNoOperationInProgress(ctx, runId);
  const harm = modelRisksOf(fingerprintFiles(files), files).blocked[0];
  if (harm) throw new Error(`${harm} Export the change for your pipeline instead.`);
  const backup = await findBackup(ctx, runId, backupId);
  const pkg = definition.unpackBackup(await loadPackedBackup(ctx, runId, backupId));
  if (pkg.model.workspaceId.toLowerCase() !== workspaceId.toLowerCase() || pkg.model.modelId.toLowerCase() !== modelId.toLowerCase()) throw new Error('This backup belongs to a different model.');
  const target = definition.backupToParts(pkg) as Part[];
  const operation = definition.newOperation({ kind: 'restore', workspaceId, modelId, targetParts: target as definition.Part[] }) as Record<string, unknown>;
  await saveOperationTarget(ctx, runId, String(operation.id), packParts(target));
  await saveOperation(ctx, runId, {
    operation: withoutTarget(operation), kind: 'restore', actor: identity.name, items: [], proposalIds: [], summary: `Restored the backup "${backup.label}"`,
    expectedFingerprint: fingerprintParts(target), finalized: false, baseFingerprint: fingerprintFiles(files), restoresBackupId: backupId,
  });
  return JSON.stringify({ state: await buildState(ctx, runId) });
}

/**
 * Makes the review describe the model as it is now: the snapshot every later step reads, and the account-bound fingerprint, are replaced,
 * and the checks that were about what changed are marked to be run again (their verdicts and sign-offs no longer count).
 */
async function rebaseline(ctx: StoreContext, runId: string, identity: UserIdentity, info: { id: string; displayName: string }, parts: Part[], addressed: string[]) {
  const files = new Map<string, string>(definition.partsToFiles(parts as definition.Part[]) as Map<string, string>);
  const snapshot = JSON.stringify({ info, files: [...files] });
  if (snapshot.length > 8_000_000) throw new Error('The model definition exceeds the hosted review limit of eight million characters.');
  await writeArtifact(ctx, runId, 'model-definition', Buffer.from(gzipSync(strToU8(snapshot))).toString('base64'));
  await saveRunIdentity(ctx, runId, identity, createHash('sha256').update(snapshot).digest('hex'));
  const data = ctx.getDataClient();
  for (const itemId of addressed) {
    const id = deterministicId(`${runId}:${itemId}`);
    const [row] = await data.ReviewFinding.select(['id']).where({ id: { eq: id } }).first(1).execute();
    if (!row) continue;
    await data.ReviewFinding.update({ id }, {
      status: 'error', headline: STALE_FINDING, evidence: 'The model was changed from the Improve page after this check ran, so its result no longer describes the model.',
      recommendation: '', progress: '', fixable: false, updatedAt: new Date(),
    });
    await invalidateStaleSignoff(ctx, runId, itemId, 'error').catch(() => undefined);
  }
  if (addressed.length) await data.ReviewRun.update({ id: runId }, { status: 'ready' });
}

/**
 * The items whose findings an operation made out of date. An apply: what was applied, and the other checks it can move. A restore: what it undoes since the
 * backup that it puts back, and every check that ran since that backup was taken, since each judged a model that the restore undoes (2026-12-06: the
 * key-measures check, run again once the date table was marked, kept its warning after a restore had unmarked it, and the score went to 88 % "High").
 */
async function itemsToRecheck(ctx: StoreContext, runId: string, record: OperationRecord, records: ChangeRecord[]): Promise<string[]> {
  if (record.kind === 'apply') return [...new Set([...record.items, ...(record.recheck ?? [])])];
  const restored = record.restoresBackupId ? (await listBackups(ctx, runId)).find((entry) => entry.id === record.restoresBackupId) : undefined;
  const since = restored ? restored.createdAt : '';
  const undone = records.filter((entry) => entry.kind === 'apply' && entry.outcome === 'succeeded' && entry.at >= since).flatMap((entry) => itemsOf(entry.detail));
  const after = Date.parse(since);
  const ranSince = Number.isFinite(after)
    ? (await findings(ctx, runId)).filter((row) => new Date(row.updatedAt as Date | string).getTime() > after).map((row) => row.itemId)
    : [];
  return [...new Set([...undone, ...ranSince])];
}

/**
 * Saves the outcome of an operation that has ended. `current` is the model as Fabric holds it now, which is what the review describes from here on
 * (Fabric may store the text it was sent in its own canonical form). Repeating it is safe: until it has finished once, the operation is not "done" for the page.
 */
async function finalize(ctx: StoreContext, runId: string, record: OperationRecord, identity: UserIdentity, info: { id: string; displayName: string }, current: Part[]): Promise<void> {
  const operation = record.operation;
  const succeeded = operation.state === 'done';
  const backupId = typeof operation.backupId === 'string' ? operation.backupId : '';
  if (succeeded) {
    const addressed = await itemsToRecheck(ctx, runId, record, await listChangeRecords(ctx, runId));
    await rebaseline(ctx, runId, identity, info, current, addressed);
    if (record.kind === 'apply') await deleteProposals(ctx, runId, record.proposalIds);
    await addChange(ctx, runId, {
      kind: record.kind, outcome: 'succeeded', actor: record.actor, summary: record.summary, detail: addressed.length ? `items:${addressed.join(',')}` : '',
      backupId, fingerprintBefore: record.baseFingerprint, fingerprintAfter: canonicalFingerprint(current),
    });
  } else {
    await addChange(ctx, runId, {
      kind: record.kind, outcome: operation.rolledBack === true ? 'rolled_back' : 'failed', actor: record.actor, summary: `${record.summary}: not applied`,
      detail: String(operation.message ?? '').slice(0, 900), backupId, fingerprintBefore: record.baseFingerprint,
    });
  }
  await saveOperation(ctx, runId, { ...record, finalized: true });
  await deleteOperationTarget(ctx, runId, String(operation.id)).catch(() => undefined);
}

export async function improveAdvance(ctx: StoreContext, runId: string, operationId: string, userToken: string): Promise<string> {
  const startedAt = clock();
  const writes = modelWrites(ctx);
  if (!writes.enabled) throw new Error(writes.reason);
  const identity = await caller(ctx, runId, userToken);
  const run = await loadRun(ctx, runId);
  const { workspaceId, modelId } = parseModelUrl(run.modelUrl);
  const info = { id: modelId, displayName: run.displayName };
  const record = await loadOperation(ctx, runId);
  if (!record || String(record.operation.id) !== operationId) throw new Error('That change was not found for this review.');
  if (record.finalized) return JSON.stringify({ state: await buildState(ctx, runId, { finishedOperation: true }) });
  // Another call is advancing this operation (the page asked again after the platform cut a request short, or a second tab did): it waits instead of running the same step twice.
  const busy = async () => JSON.stringify({ state: await buildState(ctx, runId) });
  if (record.lease && record.lease.until > startedAt) return await busy();
  const lease = { id: randomUUID(), until: startedAt + LEASE_MS };
  await saveOperation(ctx, runId, { ...record, lease });
  if ((await loadOperation(ctx, runId))?.lease?.id !== lease.id) return await busy();
  const release = async () => {
    const latest = await loadOperation(ctx, runId);
    if (latest?.lease?.id === lease.id) await saveOperation(ctx, runId, { ...latest, lease: undefined });
  };
  try {
    const { lease: _expired, ...base } = record;
    const target = unpackParts(await loadOperationTarget(ctx, runId, operationId));
    const label = record.kind === 'apply' ? `Before applying ${record.proposalIds.length} proposal${record.proposalIds.length === 1 ? '' : 's'}` : 'Before restoring a backup';
    const deps = {
      saveBackup: async (parts: Part[], reason: string) => {
        const saved = await storeBackup(ctx, runId, parts, { workspaceId, modelId, displayName: info.displayName }, reason === 'before-restore' ? 'before-restore' : 'before-apply', label);
        return { id: saved.id, fingerprint: saved.fingerprint };
      },
      loadBackup: async (id: string) => definition.backupToParts(definition.unpackBackup(await loadPackedBackup(ctx, runId, id))),
      // A change that is cut short by the platform's time limit continues from the last state the page could see.
      onProgress: async (progress: Record<string, unknown>) => { await saveOperation(ctx, runId, { ...base, lease, operation: withoutTarget(progress) }); },
      // Fabric accepts DAX that cannot be bound: a measure that the change left invalid rolls it back (the Skill's "Valid": no measure is in an error state).
      validate: async ({ parts, before }: { parts: Part[]; before: Part[] }) => checkMeasuresAfterApply({
        run: restQueries(userToken, workspaceId, modelId, info.displayName), before: filesOf(before), after: filesOf(parts), invalidBefore: record.invalidMeasuresBefore,
      }),
    };
    let operation = record.operation;
    if (!isEnded(operation)) {
      const advanced = await definition.advanceOperation(applyContext(userToken), { ...operation, targetParts: target as definition.Part[] }, deps, { deadline: startedAt + ADVANCE_BUDGET_MS }) as Record<string, unknown>;
      operation = withoutTarget(advanced);
      await saveOperation(ctx, runId, { ...base, operation });
    }
    let review: unknown;
    if (isEnded(operation)) {
      // After an apply the review must describe the model as Fabric holds it, which can differ from the text that was sent; a restore was verified to be exactly the backup.
      let current = target;
      if (operation.state === 'done' && record.kind === 'apply') {
        try {
          current = await definition.getDefinition(applyContext(userToken), workspaceId, modelId) as Part[];
        } catch {
          // The text that was sent stands in for it: Reload settles the difference.
        }
      }
      await finalize(ctx, runId, { ...base, operation }, identity, info, current);
      if (operation.state === 'done') review = JSON.parse(await reviewState(ctx, runId));
    }
    return JSON.stringify({ state: await buildState(ctx, runId, { finishedOperation: true }), ...(review ? { review } : {}) });
  } catch (error) {
    await release().catch(() => undefined);
    throw error;
  }
}

// ---- Reports ----

/**
 * Reads the reports of the model's workspace with the user's own token and keeps which fields of the model each connected report uses, so that every
 * proposal that needs review can say which reports it can break or change. Nothing is written anywhere but the result, which holds no token. A scan that
 * cannot say anything (the reports could not be listed, or Fabric refuses to export them) is an error and leaves the earlier result as it was.
 */
export async function improveReports(ctx: StoreContext, runId: string, userToken: string): Promise<string> {
  const { workspaceId, modelId } = await reviewed(ctx, runId, userToken);
  const scan = await scanReportUsage({ workspaceId, modelId, token: userToken });
  if (scan.capacityLimited) throw new Error(CAPACITY_LIMIT_TEXT);
  if (scan.error) throw new Error(`The reports of this workspace could not be listed: ${scan.error}`);
  // A scan that could read nothing says nothing about what the reports use, and must not replace an earlier one that did: "none found" would be a lie.
  if (scan.inspected > 0 && scan.unreadable.length >= scan.inspected) {
    const which = scan.inspected === 1 ? 'The report of this workspace could not be read, so nothing is known about what it uses.' : `None of the ${scan.inspected} reports of this workspace could be read, so nothing is known about what they use.`;
    throw new Error(`${which} ${scan.unreadable[0].reason} Reading a report needs Read and Write permission on it. An earlier reading, if there is one, was kept.`);
  }
  await saveStoredUsage(ctx, runId, toStoredUsage(scan, { workspaceId, modelId, at: new Date(clock()).toISOString() }));
  return JSON.stringify({ state: await buildState(ctx, runId) });
}

// ---- Reload ----

export async function improveReload(ctx: StoreContext, runId: string, userToken: string): Promise<string> {
  const { identity, workspaceId, modelId, info, files } = await reviewed(ctx, runId, userToken);
  const current = fingerprintFiles(files);
  const live = await definition.getDefinition(applyContext(userToken), workspaceId, modelId) as Part[];
  const liveFingerprint = fingerprintParts(live);
  const answer = async (matched: 'unchanged' | 'different', message: string) =>
    JSON.stringify({ state: await buildState(ctx, runId), review: JSON.parse(await reviewState(ctx, runId)), matched, message, items: [] });
  if (liveFingerprint === current) return await answer('unchanged', 'The model in Fabric is the same as the one that was reviewed. There is nothing to reload.');
  const records = await listChangeRecords(ctx, runId);
  // What an export would have made and what Fabric holds after a pipeline applied it are the same model even when Fabric stored the text in its own form.
  const liveCanonical = canonicalFingerprint(live);
  const expected = records.find((entry) => (entry.kind === 'export' || entry.kind === 'apply') && entry.fingerprintBefore === current
    && (entry.fingerprintAfter === liveCanonical || entry.fingerprintAfter === liveFingerprint));
  if (!expected) {
    // A setting saved in Prep data for AI (the AI instructions, the AI data schema, the example prompts) changes only the Copilot/ parts and the markers that Power BI
    // writes with them. The review adopts that change, so that the draft a person pasted can be checked without starting a new review; any other change cannot be.
    const changed = liveChanges(files, live);
    if (changed.other.length) {
      const named = `${changed.other.slice(0, 3).join(', ')}${changed.other.length > 3 ? ` and ${changed.other.length - 3} more` : ''}`;
      return await answer('different', `The model in Fabric was changed by something other than the proposals you exported, a setting of Prep data for AI or the synonyms (${named}), so the checks no longer describe it. Load the model again to start a new review.`);
    }
    const prepChanged = changed.prep.length + changed.markers.length > 0;
    const addressed = prepChanged ? checksAfterPrepChange(files, live, info, (await findings(ctx, runId)).map((row) => row.itemId)) : [];
    await rebaseline(ctx, runId, identity, info, live, addressed);
    await addChange(ctx, runId, {
      kind: 'reload', outcome: 'succeeded', actor: identity.name,
      summary: prepChanged ? 'Reloaded the model after a change in Prep data for AI or the synonyms' : 'Reloaded the model as Fabric stores it',
      detail: addressed.length ? `items:${addressed.join(',')}` : '', fingerprintBefore: current, fingerprintAfter: liveCanonical,
    });
    const rerun = addressed.length ? ` ${addressed.length} check${addressed.length === 1 ? '' : 's'} that read ${addressed.length === 1 ? 'it' : 'them'} need to be run again.` : '';
    const named = changed.prep.length ? changed.prep : changed.markers;
    const others = changed.prep.length && changed.markers.length
      ? ` Power BI also wrote its own markers in ${changed.markers.length === 1 ? '1 other file' : `${changed.markers.length} other files`} (lineage tags, the tooling annotation), which change nothing the model answers.`
      : '';
    return JSON.stringify({
      state: await buildState(ctx, runId), review: JSON.parse(await reviewState(ctx, runId)), matched: prepChanged ? 'prep' : 'unchanged', items: addressed,
      message: prepChanged
        ? `The settings of Prep data for AI or the synonyms changed in Power BI (${named.slice(0, 4).join(', ')}${named.length > 4 ? ` and ${named.length - 4} more` : ''}).${others} The review now reads them.${rerun}`
        : 'The model in Fabric is the one that was reviewed, stored in Fabric\'s own form. The review now reads it as stored.',
    });
  }
  const addressed = itemsOf(expected.detail);
  await rebaseline(ctx, runId, identity, info, live, addressed);
  await deleteProposals(ctx, runId, addressed.map((itemId) => proposalId(runId, itemId)));
  await addChange(ctx, runId, {
    kind: 'reload', outcome: 'succeeded', actor: identity.name, summary: `Reloaded the model after ${expected.kind === 'export' ? 'the exported change was applied' : 'a change'}`,
    detail: addressed.length ? `items:${addressed.join(',')}` : '', fingerprintBefore: current, fingerprintAfter: liveCanonical,
  });
  return JSON.stringify({
    state: await buildState(ctx, runId), review: JSON.parse(await reviewState(ctx, runId)), matched: 'expected', items: addressed,
    message: addressed.length ? `The model was reloaded. ${addressed.length} check${addressed.length === 1 ? '' : 's'} need to be run again.` : 'The model was reloaded.',
  });
}

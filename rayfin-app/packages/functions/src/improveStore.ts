import { randomUUID } from 'node:crypto';
import { pool, withRetry } from './resilience.js';
import { deterministicId, ownerId, readArtifact, writeArtifact, type StoreContext } from './store.js';
import type { DraftText, ProposedOp } from './engine.js';
import { WARNING_LIMIT } from './engine.js';
import type { Route } from './routes.js';

export type Risk = 'safe' | 'review' | 'blocked';

export interface ImproveContext { consumption: 'reports' | 'conversational' | 'both'; stability: 'stable' | 'changing' | 'unknown'; business: string }
export interface ChangeOp { path: string; kind: string; risk: Risk; object: string; note: string }
export interface FileStat { path: string; added: number; removed: number }
export interface BackupInfo {
  id: string; label: string; reason: 'manual' | 'export' | 'before-apply' | 'before-restore'; fingerprint: string;
  partCount: number; bytes: number; createdAt: string; pristine: boolean;
}
export interface ChangeLogEntry {
  id: string; at: string; actor: string; kind: 'apply' | 'restore' | 'export' | 'reload' | 'backup';
  outcome: 'succeeded' | 'failed' | 'rolled_back' | 'info'; summary: string; detail: string; backupId?: string;
}

/** What is kept of a proposal: the public shape plus what applying it needs. */
export interface StoredProposal {
  id: string; itemId: string; title: string; summary: string; route: Route; risk: Risk | 'none';
  warnings: string[]; ops: ChangeOp[]; files: FileStat[]; diffHtml: string;
  draft?: DraftText; noChange?: string; createdAt: string;
  /** How the edits answer the check (see core/fixContracts.js); only an edit proposal has it. */
  grounding?: { fixes: string; limit: string };
  /** Fingerprint of the snapshot the proposal was made on: it can only be applied to a model that still has it. */
  baseFingerprint: string;
  /** Fingerprint of the finding the agent was asked to address. */
  findingFingerprint?: string;
  /** Fingerprint of the user's business and model context used to prepare the proposal. */
  contextFingerprint?: string;
  /** Identifies this particular proposal, even when two versions have the same timestamp. */
  revision?: string;
  /** The exact replacements, replayed on the live definition by whoever applies the proposal. */
  edits: ProposedOp[];
}

export const MAX_PROPOSALS = 100;
export const MAX_BACKUPS = 10;
export const CONTEXT_LIMIT = 2000;
const CONSUMPTION = ['reports', 'conversational', 'both'] as const;
const STABILITY = ['stable', 'changing', 'unknown'] as const;
const REASONS = ['manual', 'export', 'before-apply', 'before-restore'] as const;
const CHANGE_KINDS = ['apply', 'restore', 'export', 'reload', 'backup'] as const;
const OUTCOMES = ['succeeded', 'failed', 'rolled_back', 'info'] as const;

export const DEFAULT_CONTEXT: ImproveContext = { consumption: 'both', stability: 'unknown', business: '' };

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown, limit: number): string => typeof value === 'string' ? value.slice(0, limit) : '';
const oneOf = <T extends string>(value: unknown, allowed: readonly T[]): T | undefined => allowed.find((candidate) => candidate === value);

async function readOptional(ctx: StoreContext, referenceId: string, name: string): Promise<string | undefined> {
  try {
    return await readArtifact(ctx, referenceId, name);
  } catch (error) {
    if (error instanceof Error && /artifact is not available/.test(error.message)) return undefined;
    throw error;
  }
}

export async function deleteArtifact(ctx: StoreContext, referenceId: string, name: string): Promise<void> {
  const data = ctx.getDataClient();
  const rows = await data.AgentArtifact.select(['id']).where({ referenceId: { eq: referenceId }, name: { eq: name } }).first(3000).execute();
  for (const row of rows) await data.AgentArtifact.delete({ id: row.id });
}

// ---- Context ----

export function parseContext(value: unknown): ImproveContext {
  if (!isRecord(value)) throw new Error('The context must be an object with consumption, stability and business.');
  const consumption = oneOf(value.consumption, CONSUMPTION);
  const stability = oneOf(value.stability, STABILITY);
  if (!consumption) throw new Error('Choose how the model will be used: reports, conversational (Copilot or a Data Agent) or both.');
  if (!stability) throw new Error('Choose how stable the model is: stable, changing or unknown.');
  const business = typeof value.business === 'string' ? value.business.trim() : '';
  if (business.length > CONTEXT_LIMIT) throw new Error(`The business context is at most ${CONTEXT_LIMIT.toLocaleString('en-US')} characters.`);
  return { consumption, stability, business };
}

export async function readContext(ctx: StoreContext, runId: string): Promise<ImproveContext> {
  const raw = await readOptional(ctx, runId, 'improve-context');
  if (raw === undefined) return { ...DEFAULT_CONTEXT };
  try {
    return parseContext(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_CONTEXT };
  }
}

export async function saveContext(ctx: StoreContext, runId: string, context: ImproveContext): Promise<void> {
  await writeArtifact(ctx, runId, 'improve-context', JSON.stringify(context));
}

const CONSUMPTION_TEXT = { reports: 'reports and ad-hoc exploration', conversational: 'conversational BI (Copilot or a Data Agent)', both: 'both reports and conversational BI' };
const STABILITY_TEXT = { stable: 'stable (renames and DAX changes are risky)', changing: 'still changing (reports can be adjusted)', unknown: 'unknown (treat renames and DAX changes as risky)' };

/** The context as the agent reads it. It is data the user typed, so it is bounded and labelled as data by the caller. */
export function contextText(context: ImproveContext): string {
  return `Consumption: ${CONSUMPTION_TEXT[context.consumption]}. Model: ${STABILITY_TEXT[context.stability]}. Business vocabulary and rules: ${context.business || 'none given'}`;
}

// ---- Proposals ----

export const proposalId = (runId: string, itemId: string): string => deterministicId(`improve:${runId}:${itemId}`);
const PROPOSAL_PREFIX = 'improve-proposal-';
const proposalArtifact = (id: string) => `${PROPOSAL_PREFIX}${id}`;

function parseOps(value: unknown): ChangeOp[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry): ChangeOp[] => {
    if (!isRecord(entry)) return [];
    const risk = oneOf(entry.risk, ['safe', 'review', 'blocked'] as const);
    return risk ? [{ path: text(entry.path, 400), kind: text(entry.kind, 40), risk, object: text(entry.object, 160), note: text(entry.note, 300) }] : [];
  }).slice(0, 500);
}

/** A proposal keeps its edits exactly, so one with more edits than this is refused when it is made, never cut short when it is read back. */
export const MAX_EDITS = 500;

function parseEdits(value: unknown): ProposedOp[] {
  if (!Array.isArray(value) || value.length > MAX_EDITS) return [];
  return value.flatMap((entry): ProposedOp[] => {
    if (!isRecord(entry) || typeof entry.path !== 'string' || typeof entry.oldStr !== 'string' || typeof entry.newStr !== 'string') return [];
    return [{ path: entry.path, oldStr: entry.oldStr, newStr: entry.newStr, replaceAll: entry.replaceAll === true }];
  });
}

function parseDraft(value: unknown): DraftText | undefined {
  if (!isRecord(value) || typeof value.text !== 'string' || !Array.isArray(value.steps)) return undefined;
  return {
    target: text(value.target, 60), title: text(value.title, 100), text: value.text.slice(0, 10_000),
    steps: value.steps.filter((step): step is string => typeof step === 'string').slice(0, 6).map((step) => step.slice(0, 240)),
    warnings: Array.isArray(value.warnings) ? value.warnings.filter((warning): warning is string => typeof warning === 'string').slice(0, 4).map((warning) => warning.slice(0, WARNING_LIMIT)) : [],
  };
}

function parseGrounding(value: unknown): StoredProposal['grounding'] {
  if (!isRecord(value) || typeof value.fixes !== 'string' || !value.fixes.trim()) return undefined;
  return { fixes: value.fixes.slice(0, 600), limit: typeof value.limit === 'string' ? value.limit.slice(0, 600) : '' };
}

export function parseStoredProposal(raw: unknown): StoredProposal | undefined {
  if (!isRecord(raw) || typeof raw.id !== 'string' || typeof raw.itemId !== 'string' || typeof raw.baseFingerprint !== 'string') return undefined;
  const route = oneOf(raw.route, ['agent-editable', 'user-config', 'desktop-config', 'data-agent', 'service-only', 'process'] as const);
  const risk = oneOf(raw.risk, ['none', 'safe', 'review', 'blocked'] as const);
  if (!route || !risk) return undefined;
  const draft = parseDraft(raw.draft);
  const grounding = parseGrounding(raw.grounding);
  return {
    id: raw.id, itemId: raw.itemId, title: text(raw.title, 200), summary: text(raw.summary, 300), route, risk,
    warnings: Array.isArray(raw.warnings) ? raw.warnings.filter((warning): warning is string => typeof warning === 'string').slice(0, 6).map((warning) => warning.slice(0, WARNING_LIMIT)) : [],
    ops: parseOps(raw.ops),
    files: Array.isArray(raw.files) ? raw.files.flatMap((file): FileStat[] => isRecord(file) && typeof file.path === 'string'
      ? [{ path: file.path.slice(0, 400), added: Number(file.added) || 0, removed: Number(file.removed) || 0 }] : []).slice(0, 200) : [],
    diffHtml: text(raw.diffHtml, 400_000),
    ...(draft ? { draft } : {}), ...(typeof raw.noChange === 'string' && raw.noChange ? { noChange: raw.noChange.slice(0, 700) } : {}),
    ...(grounding ? { grounding } : {}),
    createdAt: text(raw.createdAt, 40) || new Date(0).toISOString(), baseFingerprint: raw.baseFingerprint,
    ...(typeof raw.findingFingerprint === 'string' ? { findingFingerprint: raw.findingFingerprint } : {}),
    ...(typeof raw.contextFingerprint === 'string' ? { contextFingerprint: raw.contextFingerprint } : {}),
    ...(typeof raw.revision === 'string' ? { revision: raw.revision } : {}), edits: parseEdits(raw.edits),
  };
}

/**
 * The proposals of a review are the artifacts whose name starts with the prefix: each one is stored under a name of its own, and nothing else lists
 * them. A list kept in one more artifact would be read and rewritten by every proposal that is saved, and proposals that are prepared at the same time
 * (the Improve page asks for several together) would overwrite each other's entries, or leave two copies of a stored row that the list is rebuilt from.
 */
async function proposalIds(ctx: StoreContext, runId: string): Promise<string[]> {
  const rows = await withRetry('list the proposals', () => ctx.getDataClient().AgentArtifact.select(['name'])
    .where({ referenceId: { eq: runId }, name: { startsWith: PROPOSAL_PREFIX }, part: { eq: 0 } }).first(MAX_PROPOSALS * 2).execute());
  return [...new Set(rows.map((row) => row.name.slice(PROPOSAL_PREFIX.length)))];
}

/** A proposal that another call is still writing has some of its rows only: it is not there yet, and the next read has it. */
async function readProposalText(ctx: StoreContext, runId: string, id: string): Promise<string | undefined> {
  try {
    return await readOptional(ctx, runId, proposalArtifact(id));
  } catch (error) {
    if (error instanceof Error && /artifact is incomplete/.test(error.message)) return undefined;
    throw error;
  }
}

/** How many proposals are read at once: enough that a database that answers slowly costs one wait for all of them, not one each, and few enough not to crowd it. */
const READ_LANES = 8;

export async function listProposals(ctx: StoreContext, runId: string): Promise<StoredProposal[]> {
  const ids = await proposalIds(ctx, runId);
  const stored = await pool(ids, READ_LANES, (id) => readProposalText(ctx, runId, id));
  const found: StoredProposal[] = [];
  ids.forEach((id, position) => {
    const raw = stored[position];
    if (raw === undefined) return;
    try {
      const proposal = parseStoredProposal(JSON.parse(raw));
      if (proposal && proposal.id === id) found.push(proposal);
    } catch {
      // A proposal that cannot be read is left out; proposing again replaces it.
    }
  });
  return found.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.itemId.localeCompare(b.itemId));
}

export async function saveProposal(ctx: StoreContext, runId: string, proposal: StoredProposal): Promise<void> {
  const others = (await proposalIds(ctx, runId)).filter((id) => id !== proposal.id);
  if (others.length >= MAX_PROPOSALS) throw new Error('There are too many proposals for this review. Discard some first.');
  await writeArtifact(ctx, runId, proposalArtifact(proposal.id), JSON.stringify(proposal));
}

export async function deleteProposals(ctx: StoreContext, runId: string, ids: string[]): Promise<void> {
  for (const id of ids) await deleteArtifact(ctx, runId, proposalArtifact(id));
}

// ---- Backups ----

export const backupArtifact = (id: string) => `backup-${id}`;

const backupInfo = (row: { id: string; label: string; reason: string; fingerprint: string; partCount: number; bytes: number; createdAt: Date | string; pristine: boolean }): BackupInfo => ({
  id: row.id, label: row.label, reason: oneOf(row.reason, REASONS) ?? 'manual', fingerprint: row.fingerprint,
  partCount: row.partCount, bytes: row.bytes, createdAt: new Date(row.createdAt).toISOString(), pristine: row.pristine,
});

const BACKUP_FIELDS = ['id', 'label', 'reason', 'fingerprint', 'partCount', 'bytes', 'createdAt', 'pristine'] as const;

export async function listBackups(ctx: StoreContext, runId: string): Promise<BackupInfo[]> {
  const rows = await withRetry('read the backups', () => ctx.getDataClient().ModelBackup.select([...BACKUP_FIELDS]).where({ runId: { eq: runId } }).first(200).execute());
  return rows.map(backupInfo).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/**
 * Keeps one backup record per call. The first backup of a review is never pruned: it is the way back to the model as it was
 * before the app first changed it. Older backups beyond the limit are removed with their stored content.
 */
export async function saveBackup(ctx: StoreContext, runId: string, backup: {
  packed: string; fingerprint: string; reason: BackupInfo['reason']; label: string; partCount: number; bytes: number; createdAt?: Date;
}): Promise<BackupInfo> {
  const existing = await listBackups(ctx, runId);
  const id = randomUUID();
  await writeArtifact(ctx, runId, backupArtifact(id), backup.packed);
  const createdAt = backup.createdAt ?? new Date();
  await ctx.getDataClient().ModelBackup.create({
    id, owner_id: ownerId(ctx), runId, fingerprint: backup.fingerprint.slice(0, 64), reason: backup.reason, label: backup.label.slice(0, 200),
    partCount: backup.partCount, bytes: backup.bytes, pristine: existing.length === 0, createdAt,
  });
  const keep = new Set(existing.filter((entry) => entry.pristine).map((entry) => entry.id));
  const others = existing.filter((entry) => !entry.pristine);
  for (const entry of others.slice(0, Math.max(0, MAX_BACKUPS - 2))) keep.add(entry.id);
  for (const entry of others) {
    if (keep.has(entry.id)) continue;
    await ctx.getDataClient().ModelBackup.delete({ id: entry.id }).catch(() => undefined);
    await deleteArtifact(ctx, runId, backupArtifact(entry.id)).catch(() => undefined);
  }
  return { id, label: backup.label.slice(0, 200), reason: backup.reason, fingerprint: backup.fingerprint, partCount: backup.partCount, bytes: backup.bytes, createdAt: createdAt.toISOString(), pristine: existing.length === 0 };
}

export async function findBackup(ctx: StoreContext, runId: string, backupId: string): Promise<BackupInfo> {
  const found = (await listBackups(ctx, runId)).find((entry) => entry.id === backupId);
  if (!found) throw new Error('That backup was not found for this review. It may have been removed to keep the most recent ones.');
  return found;
}

export async function loadPackedBackup(ctx: StoreContext, runId: string, backupId: string): Promise<string> {
  await findBackup(ctx, runId, backupId);
  return await readArtifact(ctx, runId, backupArtifact(backupId));
}

// ---- Change log ----

const CHANGE_FIELDS = ['id', 'kind', 'outcome', 'actor', 'backupId', 'summary', 'detail', 'fingerprintBefore', 'fingerprintAfter', 'createdAt'] as const;

export interface ChangeRecord extends ChangeLogEntry { fingerprintBefore: string; fingerprintAfter: string }

export async function addChange(ctx: StoreContext, runId: string, entry: {
  kind: ChangeLogEntry['kind']; outcome: ChangeLogEntry['outcome']; actor: string; summary: string; detail?: string;
  backupId?: string; fingerprintBefore?: string; fingerprintAfter?: string;
}): Promise<void> {
  await ctx.getDataClient().ModelChange.create({
    id: randomUUID(), owner_id: ownerId(ctx), runId, kind: entry.kind, outcome: entry.outcome, actor: entry.actor.slice(0, 200),
    backupId: (entry.backupId ?? '').slice(0, 36), fingerprintBefore: (entry.fingerprintBefore ?? '').slice(0, 64), fingerprintAfter: (entry.fingerprintAfter ?? '').slice(0, 64),
    summary: entry.summary.slice(0, 500), detail: (entry.detail ?? '').slice(0, 1000), createdAt: new Date(),
  });
}

export async function listChangeRecords(ctx: StoreContext, runId: string): Promise<ChangeRecord[]> {
  const rows = await withRetry('read the change log', () => ctx.getDataClient().ModelChange.select([...CHANGE_FIELDS]).where({ runId: { eq: runId } }).first(200).execute());
  return rows.map((row) => ({
    id: row.id, at: new Date(row.createdAt).toISOString(), actor: row.actor, kind: oneOf(row.kind, CHANGE_KINDS) ?? 'backup',
    outcome: oneOf(row.outcome, OUTCOMES) ?? 'info', summary: row.summary, detail: row.detail,
    ...(row.backupId ? { backupId: row.backupId } : {}), fingerprintBefore: row.fingerprintBefore, fingerprintAfter: row.fingerprintAfter,
  })).sort((a, b) => b.at.localeCompare(a.at));
}

export async function listChanges(ctx: StoreContext, runId: string, limit = 50): Promise<ChangeLogEntry[]> {
  return (await listChangeRecords(ctx, runId)).slice(0, limit).map(({ fingerprintBefore: _before, fingerprintAfter: _after, ...entry }) => entry);
}

/** The item ids a change row names in its detail, written as `items:i08,i09`. */
export const itemsOf = (detail: string): string[] => /(?:^|;)items:([a-z0-9,]+)/.exec(detail)?.[1]?.split(',').filter(Boolean) ?? [];

// ---- Operation ----

export interface OperationRecord {
  /** The resumable state machine, without the target parts (they are stored once, under their own name). */
  operation: Record<string, unknown>;
  kind: 'apply' | 'restore';
  actor: string;
  /** What the operation is for, for the change log once it ends. */
  items: string[]; proposalIds: string[]; summary: string;
  /** For an apply, the other checks whose verdict the change can move (see recheck.ts): marked to be run again with `items` once it has gone through. */
  recheck?: string[];
  /** The fingerprint the model is expected to have afterwards. */
  expectedFingerprint: string;
  finalized: boolean;
  /** Fingerprint of the review snapshot when the operation started. */
  baseFingerprint: string;
  /** For a restore, the backup that is put back (the operation makes a backup of its own first). */
  restoresBackupId?: string;
  /** For an apply, the measures (`'Table'[Measure]`) that were not valid in Fabric before it, when they could be read: the check after the change blames it only for others. */
  invalidMeasuresBefore?: string[];
  /** Who is advancing the operation right now: a second call, from this page or another tab, waits instead of running the same step again. */
  lease?: { id: string; until: number };
}

const targetArtifact = (id: string) => `improve-target-${id}`;

export async function saveOperation(ctx: StoreContext, runId: string, record: OperationRecord): Promise<void> {
  await writeArtifact(ctx, runId, 'improve-operation', JSON.stringify(record));
}

export async function loadOperation(ctx: StoreContext, runId: string): Promise<OperationRecord | undefined> {
  const raw = await readOptional(ctx, runId, 'improve-operation');
  if (raw === undefined) return undefined;
  try {
    const value: unknown = JSON.parse(raw);
    if (!isRecord(value) || !isRecord(value.operation) || typeof value.operation.id !== 'string') return undefined;
    const kind = oneOf(value.kind, ['apply', 'restore'] as const);
    if (!kind) return undefined;
    const strings = (list: unknown) => Array.isArray(list) ? list.filter((entry): entry is string => typeof entry === 'string').slice(0, 200) : [];
    const lease = isRecord(value.lease) && typeof value.lease.id === 'string' && Number.isFinite(value.lease.until) ? { id: text(value.lease.id, 64), until: Number(value.lease.until) } : undefined;
    return {
      operation: value.operation, kind, actor: text(value.actor, 200), items: strings(value.items), proposalIds: strings(value.proposalIds),
      summary: text(value.summary, 500), expectedFingerprint: text(value.expectedFingerprint, 64), finalized: value.finalized === true,
      baseFingerprint: text(value.baseFingerprint, 64),
      ...(Array.isArray(value.recheck) ? { recheck: strings(value.recheck).filter((entry) => /^i\d{2}$/.test(entry)) } : {}),
      ...(typeof value.restoresBackupId === 'string' && value.restoresBackupId ? { restoresBackupId: text(value.restoresBackupId, 36) } : {}),
      // An empty list is kept: it says that every measure was valid before the change, which is not the same as not knowing.
      ...(Array.isArray(value.invalidMeasuresBefore)
        ? { invalidMeasuresBefore: value.invalidMeasuresBefore.filter((entry): entry is string => typeof entry === 'string').slice(0, 5_000).map((entry) => entry.slice(0, 600)) }
        : {}),
      ...(lease ? { lease } : {}),
    };
  } catch {
    return undefined;
  }
}

export const saveOperationTarget = async (ctx: StoreContext, runId: string, operationId: string, packed: string) =>
  await writeArtifact(ctx, runId, targetArtifact(operationId), packed);
export const loadOperationTarget = async (ctx: StoreContext, runId: string, operationId: string) =>
  await readArtifact(ctx, runId, targetArtifact(operationId));
export const deleteOperationTarget = async (ctx: StoreContext, runId: string, operationId: string) =>
  await deleteArtifact(ctx, runId, targetArtifact(operationId));

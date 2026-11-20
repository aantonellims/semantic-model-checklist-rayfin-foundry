import { isCapacityLimit } from './core/capacity.js';
import { classifyChange, replayOps } from './core/changeSet.js';
import { getItemDefinition, listReports } from './fabricItems.js';
import { impactOf, modelGraphOf, readReportUsage, MAX_FIELDS_PER_REPORT, type ChangeEntry, type FieldKind, type FieldUse, type ModelGraph, type ProposalImpact, type ReportUsage } from './reportUsage.js';
import { readArtifact, writeArtifact, type StoreContext } from './store.js';
import type { StoredProposal } from './improveStore.js';

/**
 * Which reports of the model's workspace use what a proposal changes. One scan reads the definition of every report that is connected to the model (with
 * the user's own token: a report that the user cannot read is named, not skipped in silence), keeps which fields each report uses, and stores that for
 * the review. What a proposal reaches is then worked out from it without a token, so that every card can say it at once and so can the confirmation.
 */

export interface StoredUsage {
  version: 1;
  checkedAt: string;
  workspaceId: string;
  modelId: string;
  /** Reports listed in the workspace, and how many of them were read. */
  total: number;
  inspected: number;
  /** There are more reports than were read, or the time limit ended the scan: some reports are not in this list. */
  truncated: boolean;
  timedOut: boolean;
  /** The reports that could not be read (the first of them are named here), and how many there were in all. */
  unreadable: { name: string; reason: string }[];
  unreadableCount: number;
  /** The reports connected to the model. */
  reports: ReportUsage[];
}

export interface ReportsSummary {
  checkedAt: string;
  workspaceReports: number;
  inspected: number;
  connected: number;
  truncated: boolean;
  timedOut: boolean;
  unreadable: { name: string; reason: string }[];
  unreadableCount: number;
  /** Connected reports that were read in part only (they use more than could be kept, or are larger than can be read). */
  partial: number;
  list: { id: string; name: string; format: ReportUsage['format']; pages: number; visuals: number; fields: number }[];
}

const ARTIFACT = 'improve-report-usage';
const MAX_REPORTS = 40;
const MAX_UNREADABLE = 12;
/** What the artifact may hold in all, so that it can always be stored (an artifact has 8 million characters at most) and read back in one go. */
const MAX_FIELDS_IN_ALL = 15_000;

export interface ScanOptions {
  workspaceId: string;
  modelId: string;
  token: string;
  /** At most this many reports are read; the rest are counted. */
  maxReports?: number;
  concurrency?: number;
  /** No new report is started after this long. */
  deadlineMs?: number;
  perReportMs?: number;
  /** Replaceable for tests. */
  list?: typeof listReports;
  read?: typeof getItemDefinition;
}

export interface UsageScan {
  total: number;
  inspected: number;
  truncated: boolean;
  timedOut: boolean;
  /** Fabric refused to export a report because its capacity is over its limits: the scan stopped there and says nothing about the reports. */
  capacityLimited?: boolean;
  /** Why the reports could not be listed at all. */
  error?: string;
  unreadable: { name: string; reason: string }[];
  reports: ReportUsage[];
}

/** Reads the reports of a workspace and keeps what the ones that are connected to the model use. It never throws for a report: it is named as unreadable. */
export async function scanReportUsage(options: ScanOptions): Promise<UsageScan> {
  const { workspaceId, modelId, token, maxReports = MAX_REPORTS, concurrency = 4, deadlineMs = 110_000, perReportMs = 40_000, list = listReports, read = getItemDefinition } = options;
  const scan: UsageScan = { total: 0, inspected: 0, truncated: false, timedOut: false, unreadable: [], reports: [] };
  let listed;
  try {
    listed = await list(token, workspaceId, AbortSignal.timeout(30_000));
  } catch (error) {
    return { ...scan, error: error instanceof Error ? error.message.slice(0, 200) : 'The reports could not be listed.' };
  }
  scan.total = listed.items.length;
  scan.truncated = listed.truncated || listed.items.length > maxReports;
  const queue = listed.items.slice(0, maxReports);
  const started = Date.now();
  const worker = async () => {
    for (let report = queue.shift(); report; report = queue.shift()) {
      // A capacity that refused one export refuses the next: the other reports are not asked.
      if (scan.capacityLimited) return;
      if (Date.now() - started > deadlineMs) { scan.timedOut = true; scan.truncated = true; return; }
      try {
        const files = await read(token, workspaceId, report.id, AbortSignal.timeout(perReportMs));
        const { modelId: connected, ...usage } = readReportUsage(report.id, report.name, files);
        scan.inspected += 1;
        if (connected === modelId.toLowerCase()) scan.reports.push(usage);
      } catch (error) {
        if (isCapacityLimit(error)) {
          scan.capacityLimited = true;
          return;
        }
        scan.inspected += 1;
        scan.unreadable.push({ name: report.name.slice(0, 120), reason: (error instanceof Error ? error.message : 'could not be read').replace(/\s+/g, ' ').slice(0, 140) });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, worker));
  scan.reports.sort((a, b) => a.name.localeCompare(b.name));
  scan.unreadable.sort((a, b) => a.name.localeCompare(b.name));
  return scan;
}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown, max: number) => (typeof value === 'string' ? value.slice(0, max) : '');
const whole = (value: unknown) => (Number.isFinite(value) && Number(value) >= 0 ? Math.floor(Number(value)) : 0);
const KINDS: readonly FieldKind[] = ['column', 'measure', 'hierarchy', 'table'];

function parseField(value: unknown): FieldUse[] {
  if (!isRecord(value)) return [];
  const kind = KINDS.find((candidate) => candidate === value.kind);
  if (!kind) return [];
  return [{
    kind, table: text(value.table, 200), name: text(value.name, 200), visuals: whole(value.visuals),
    pages: Array.isArray(value.pages) ? value.pages.filter((page): page is string => typeof page === 'string').slice(0, 12).map((page) => page.slice(0, 100)) : [],
    shared: value.shared === true,
    measures: Array.isArray(value.measures) ? value.measures.filter((name): name is string => typeof name === 'string').slice(0, 6).map((name) => name.slice(0, 200)) : [],
  }];
}

function parseReport(value: unknown): ReportUsage[] {
  if (!isRecord(value) || typeof value.id !== 'string' || typeof value.name !== 'string') return [];
  const format = value.format === 'PBIR' || value.format === 'PBIR-Legacy' ? value.format : 'unknown';
  return [{
    id: value.id.slice(0, 64), name: value.name.slice(0, 200), format, pages: whole(value.pages), visuals: whole(value.visuals),
    fields: Array.isArray(value.fields) ? value.fields.flatMap(parseField).slice(0, MAX_FIELDS_PER_REPORT) : [], truncated: value.truncated === true,
  }];
}

/** What was stored, read defensively: anything that does not look like a result of this code is "not checked yet". */
export function parseStoredUsage(raw: unknown): StoredUsage | undefined {
  if (!isRecord(raw) || raw.version !== 1 || typeof raw.checkedAt !== 'string' || !Array.isArray(raw.reports)) return undefined;
  const unreadable = Array.isArray(raw.unreadable) ? raw.unreadable.flatMap((entry) => (isRecord(entry) && typeof entry.name === 'string'
    ? [{ name: entry.name.slice(0, 120), reason: text(entry.reason, 140) }] : [])).slice(0, MAX_UNREADABLE) : [];
  return {
    version: 1, checkedAt: text(raw.checkedAt, 40), workspaceId: text(raw.workspaceId, 64), modelId: text(raw.modelId, 64),
    total: whole(raw.total), inspected: whole(raw.inspected), truncated: raw.truncated === true, timedOut: raw.timedOut === true,
    unreadable, unreadableCount: Math.max(whole(raw.unreadableCount), unreadable.length),
    reports: raw.reports.flatMap(parseReport).slice(0, MAX_REPORTS),
  };
}

/** A result that cannot be read back (a store that answers badly, a result that was cut short) is "not checked yet": it must never stop the page from loading. */
export async function readStoredUsage(ctx: StoreContext, runId: string): Promise<StoredUsage | undefined> {
  let raw: string;
  try {
    raw = await readArtifact(ctx, runId, ARTIFACT);
  } catch {
    return undefined;
  }
  try {
    return parseStoredUsage(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

/** The result of a scan as it is kept: the connected reports, trimmed so that it always fits. */
export function toStoredUsage(scan: UsageScan, scanned: { workspaceId: string; modelId: string; at: string }): StoredUsage {
  let budget = MAX_FIELDS_IN_ALL;
  const reports = scan.reports.slice(0, MAX_REPORTS).map((report): ReportUsage => {
    const fields = report.fields.slice(0, Math.max(0, budget));
    budget -= fields.length;
    return fields.length < report.fields.length ? { ...report, fields, truncated: true } : report;
  });
  return {
    version: 1, checkedAt: scanned.at, workspaceId: scanned.workspaceId, modelId: scanned.modelId, total: scan.total, inspected: scan.inspected,
    truncated: scan.truncated || scan.reports.length > MAX_REPORTS, timedOut: scan.timedOut, unreadable: scan.unreadable.slice(0, MAX_UNREADABLE),
    unreadableCount: scan.unreadable.length, reports,
  };
}

export async function saveStoredUsage(ctx: StoreContext, runId: string, usage: StoredUsage): Promise<void> {
  await writeArtifact(ctx, runId, ARTIFACT, JSON.stringify(usage));
}

/** Reports of the workspace that nobody can say anything about: not read at all (too many, or the time ran out), unreadable, or read in part. */
const gapsOf = (usage: StoredUsage) => ({
  notRead: Math.max(0, usage.total - usage.inspected),
  unreadable: Math.max(usage.unreadableCount, usage.unreadable.length),
  partial: usage.reports.filter((report) => report.truncated).length,
});

export function summaryOf(usage: StoredUsage): ReportsSummary {
  return {
    checkedAt: usage.checkedAt, workspaceReports: usage.total, inspected: usage.inspected, connected: usage.reports.length, truncated: usage.truncated, timedOut: usage.timedOut,
    unreadable: usage.unreadable, unreadableCount: gapsOf(usage).unreadable, partial: gapsOf(usage).partial,
    list: usage.reports.map((report) => ({ id: report.id, name: report.name, format: report.format, pages: report.pages, visuals: report.visuals, fields: report.fields.length })),
  };
}

/** What the text of a pull request says about a change that needs review once the reports were read: which reports use what it changes, or that the app could not tell. */
export function bundleReportsOf(impact: ProposalImpact | undefined, usage: StoredUsage) {
  const gaps = gapsOf(usage);
  return {
    checkedAt: usage.checkedAt,
    connected: usage.reports.length,
    targets: impact?.targets.length ?? 0,
    unmapped: impact ? impact.unmapped : 1,
    // Reports that nobody could say anything about: "none found" never covers them.
    unread: gaps.notRead + gaps.unreadable + gaps.partial + (usage.truncated && !gaps.notRead ? 1 : 0),
    more: impact?.moreReports ?? 0,
    reports: (impact?.reports ?? []).map((report) => ({
      name: report.name,
      uses: report.uses.map((use) => ({ field: use.field, effect: use.effect, change: use.change, ...(use.via ? { via: use.via } : {}), visuals: use.visuals })),
      more: report.more,
    })),
  };
}

// ---- What a proposal reaches ----

/** The graph of a model is worked out once per version of it, and what a proposal reaches once per version of the proposal, of the model and of the scan. */
const graphs = new Map<string, ModelGraph>();
const impacts = new Map<string, ProposalImpact | null>();
const remember = <T>(cache: Map<string, T>, key: string, value: T, limit: number) => {
  if (cache.size >= limit) cache.delete(cache.keys().next().value as string);
  cache.set(key, value);
};

/**
 * The reports that use what a proposal changes, or nothing when the proposal is not one that can reach a report (only a change that needs review can),
 * is out of date, or cannot be replayed on the model. The proposal's own classification decides what it changes: the same labels the page shows.
 */
export function impactFor(proposal: StoredProposal, files: Map<string, string>, version: string, usage: StoredUsage): ProposalImpact | undefined {
  if (proposal.risk !== 'review' || !proposal.edits.length) return undefined;
  const key = `${proposal.id}|${proposal.revision ?? ''}|${version}|${usage.checkedAt}`;
  const known = impacts.get(key);
  if (known !== undefined) return known ?? undefined;
  let impact: ProposalImpact | undefined;
  try {
    let graph = graphs.get(version);
    if (!graph) {
      graph = modelGraphOf(files);
      remember(graphs, version, graph, 8);
    }
    const after = replayOps(files, proposal.edits).files;
    impact = impactOf(classifyChange(files, after) as ChangeEntry[], graph, usage.reports);
  } catch {
    impact = undefined;
  }
  remember(impacts, key, impact ?? null, 64);
  return impact;
}

import { array, functionOutput, groundingFrom, object, string, type Finding, type Grounding, type Section } from '@/review-data';

/** Types and parsers for the Improve page: what the improve functions return (see the contracts of the improve* functions) and the pure rules the page applies to it. */

export const ROUTES = ['agent-editable', 'user-config', 'desktop-config', 'data-agent', 'service-only', 'process'] as const;
export type Route = (typeof ROUTES)[number];
export type Risk = 'safe' | 'review' | 'blocked';
export type ProposalRisk = Risk | 'none';
export type Consumption = 'reports' | 'conversational' | 'both';
export type Stability = 'stable' | 'changing' | 'unknown';
export type OperationKind = 'apply' | 'restore';
export type OperationState = 'new' | 'backup' | 'updating' | 'verifying' | 'recovering' | 'done' | 'failed';
export type BackupReason = 'manual' | 'export' | 'before-apply' | 'before-restore';
export type ChangeKind = 'apply' | 'restore' | 'export' | 'reload' | 'backup';
export type ChangeOutcome = 'succeeded' | 'failed' | 'rolled_back' | 'info';

export type Draft = { target: string; title: string; text: string; steps: string[]; warnings: string[] };
export type ChangeOp = { path: string; kind: string; risk: Risk; object: string; note: string };
export type FileChange = { path: string; added: number; removed: number };
/** What happens to a report that uses a part of the model that a proposal changes: it stops working, shows other numbers, sorts differently, or something else. */
export type Effect = 'breaks' | 'numbers' | 'order' | 'other';
/** A report's use of one changed part of the model. */
export type ReportUse = {
  /** The field of the report that is hit (`[Total Sales]`, `Plants[Name]`) and the changed part of the model it is hit through. */
  field: string; label: string; change: string; effect: Effect; via?: string;
  visuals: number; pages: string[]; shared: boolean; measures: string[];
};
export type ReportHit = { id: string; name: string; uses: ReportUse[]; more: number };
/** What a proposal that needs review changes in a way a report can notice, and which of the connected reports use it. */
export type ReportImpact = {
  targets: { label: string; change: string; effect: Effect; via?: string }[]; unmapped: number; reports: ReportHit[];
  /** Reports that use it and are not listed, and the worst that happens to any of them. */
  moreReports: number; worst?: Effect;
};
/** What the last look at the reports of the workspace found. */
export type ReportsSummary = {
  checkedAt: string; workspaceReports: number; inspected: number; connected: number; truncated: boolean; timedOut: boolean;
  unreadable: { name: string; reason: string }[];
  /** How many reports could not be read (the list names the first of them), and how many connected ones were read in part only. */
  unreadableCount: number; partial: number;
  list: { id: string; name: string; format: string; pages: number; visuals: number; fields: number }[];
};
export type Proposal = {
  id: string; itemId: string; title: string; summary: string; route: Route; risk: ProposalRisk; warnings: string[];
  ops: ChangeOp[]; files: FileChange[]; diffHtml: string; /** The diff was too big to send to the page. */ diffTooLarge: boolean;
  /** How the proposal answers the check, which the server sends for a proposal that edits the model. */
  grounding?: Grounding;
  /** Which reports use what the proposal changes: only once the reports were looked at, and only for a change that needs review. */
  impact?: ReportImpact;
  draft?: Draft; noChange?: string; createdAt: string; revision?: string; stale: boolean;
};
export type PlanItem = {
  itemId: string; title: string; status: 'warn' | 'fail' | 'manual'; headline: string; route: Route; critical: boolean; /** Strongly recommended, never required. */ recommended: boolean; proposable: boolean; proposalId?: string;
};
export type BackupInfo = { id: string; label: string; reason: BackupReason; fingerprint: string; partCount: number; bytes: number; createdAt: string; pristine: boolean };
export type ChangeLogEntry = { id: string; at: string; actor: string; kind: ChangeKind; outcome: ChangeOutcome; summary: string; detail: string; backupId?: string };
export type Verification = { ok: boolean; problems: string[]; changedPaths: string[]; unchangedChecked: number };
export type ImproveOperation = {
  id: string; kind: OperationKind; state: OperationState; message: string; done: boolean; ok: boolean; backupId?: string; verification?: Verification;
  /** Only sent when true: the model was put back from the backup. */
  rolledBack?: boolean;
  /** Only sent when true: the model could not be checked or put back by itself, and a person has to look at it. */
  needsAttention?: boolean;
};
export type ImproveContext = { consumption: Consumption; stability: Stability; business: string };
export type ImproveState = {
  writes: { enabled: boolean; reason: string }; context: ImproveContext; plan: PlanItem[]; proposals: Proposal[]; backups: BackupInfo[]; changes: ChangeLogEntry[];
  operation?: ImproveOperation; git?: { connected: boolean; label: string };
  /** What the reports of the workspace were found to use, once they were looked at. */
  reports?: ReportsSummary;
};
export type ExportBundle = {
  filename: string; zip: string; summary: string; baseFingerprint: string; included: string[]; skipped: { proposalId: string; reason: string }[]; files: number;
};
/** What reading the live model again found: the change that was exported or applied, a change saved in Prep data for AI, something else, or nothing new. */
export type Matched = 'expected' | 'prep' | 'different' | 'unchanged';

export const MAX_BUSINESS_CHARS = 2000;

const LIMITS = { plan: 300, proposals: 300, ops: 500, files: 300, backups: 100, changes: 500, listed: 60, paths: 2_000, diff: 1_500_000, draft: 100_000 };

const invalid = (what: string) => new Error(`The server returned an invalid ${what}.`);
const clipped = (value: string, max: number) => (value.length > max ? `${value.slice(0, max - 1)}…` : value);

function text(value: unknown, max = 600): string {
  return clipped(string(value), max);
}
function optionalText(value: unknown, max = 600): string {
  return value === undefined || value === null ? '' : text(value, max);
}
function ident(value: unknown): string {
  const id = string(value);
  if (!id.trim() || id.length > 200) throw invalid('identifier');
  return id;
}
function optionalIdent(value: unknown): string | undefined {
  return value === undefined || value === null || value === '' ? undefined : ident(value);
}
function flag(value: unknown): boolean {
  if (typeof value !== 'boolean') throw invalid('flag');
  return value;
}
/** A flag the server leaves out unless it is true. */
function optionalFlag(value: unknown): boolean {
  return value === undefined || value === null ? false : flag(value);
}
function whole(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw invalid('count');
  return value;
}
function pick<T extends string>(value: unknown, allowed: readonly T[], what: string): T {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) throw invalid(what);
  return value as T;
}
/** Entries of a collection; one that is too big for the page is refused, or cut when it is only a list to read. */
function entries<T>(value: unknown, max: number, parse: (entry: unknown) => T, overflow: 'refuse' | 'cut' = 'refuse'): T[] {
  const items = array(value);
  if (items.length > max && overflow === 'refuse') throw new Error('The server returned more entries than this page can show.');
  return items.slice(0, max).map(parse);
}
const lines = (value: unknown, max: number, each = 800) => entries(value, max, (entry) => text(entry, each), 'cut');

function draftFrom(value: unknown): Draft {
  const draft = object(value);
  const body = string(draft.text);
  if (body.length > LIMITS.draft) throw invalid('draft');
  return {
    target: text(draft.target, 200), title: text(draft.title, 300), text: body,
    steps: lines(draft.steps, 30), warnings: lines(draft.warnings, 30),
  };
}

function opFrom(value: unknown): ChangeOp {
  const op = object(value);
  return {
    path: text(op.path, 300), kind: text(op.kind, 60), risk: pick(op.risk, ['safe', 'review', 'blocked'], 'risk level'),
    object: text(op.object, 200), note: text(op.note, 600),
  };
}

function fileFrom(value: unknown): FileChange {
  const file = object(value);
  return { path: text(file.path, 300), added: whole(file.added), removed: whole(file.removed) };
}

const EFFECTS = ['breaks', 'numbers', 'order', 'other'] as const;

function useFrom(value: unknown): ReportUse {
  const use = object(value);
  const via = optionalText(use.via, 200);
  return {
    field: text(use.field, 200), label: text(use.label, 200), change: text(use.change, 200), effect: pick(use.effect, EFFECTS, 'effect'), ...(via ? { via } : {}),
    visuals: whole(use.visuals), pages: lines(use.pages, 12, 100), shared: flag(use.shared), measures: lines(use.measures, 6, 200),
  };
}

function hitFrom(value: unknown): ReportHit {
  const hit = object(value);
  return { id: ident(hit.id), name: text(hit.name, 200), uses: entries(hit.uses, 12, useFrom, 'cut'), more: whole(hit.more) };
}

function impactFrom(value: unknown): ReportImpact {
  const impact = object(value);
  const worst = impact.worst === undefined || impact.worst === null ? undefined : pick(impact.worst, EFFECTS, 'effect');
  return {
    targets: entries(impact.targets, 60, (entry) => {
      const target = object(entry);
      const via = optionalText(target.via, 200);
      return { label: text(target.label, 200), change: text(target.change, 200), effect: pick(target.effect, EFFECTS, 'effect'), ...(via ? { via } : {}) };
    }, 'cut'),
    unmapped: whole(impact.unmapped), reports: entries(impact.reports, 50, hitFrom, 'cut'),
    moreReports: impact.moreReports === undefined || impact.moreReports === null ? 0 : whole(impact.moreReports), ...(worst ? { worst } : {}),
  };
}

function reportsFrom(value: unknown): ReportsSummary {
  const summary = object(value);
  const unreadable = entries(summary.unreadable, 12, (entry) => { const row = object(entry); return { name: text(row.name, 200), reason: optionalText(row.reason, 200) }; }, 'cut');
  const count = (field: unknown, fallback: number) => (field === undefined || field === null ? fallback : whole(field));
  return {
    checkedAt: text(summary.checkedAt, 64), workspaceReports: whole(summary.workspaceReports), inspected: whole(summary.inspected), connected: whole(summary.connected),
    truncated: flag(summary.truncated), timedOut: flag(summary.timedOut),
    unreadable, unreadableCount: Math.max(count(summary.unreadableCount, 0), unreadable.length), partial: count(summary.partial, 0),
    list: entries(summary.list, 50, (entry) => {
      const row = object(entry);
      return { id: ident(row.id), name: text(row.name, 200), format: optionalText(row.format, 30), pages: whole(row.pages), visuals: whole(row.visuals), fields: whole(row.fields) };
    }, 'cut'),
  };
}

/** What the reports say is extra: a page must still work when it cannot be read, so a value that does not look right is left out instead of failing the page. */
function optionally<T>(value: unknown, parse: (value: unknown) => T): T | undefined {
  if (value === undefined || value === null) return undefined;
  try { return parse(value); } catch { return undefined; }
}

export function proposalFrom(value: unknown): Proposal {
  const entry = object(value);
  const diff = entry.diffHtml === undefined || entry.diffHtml === null ? '' : string(entry.diffHtml);
  const noChange = optionalText(entry.noChange, 2000);
  const tooLarge = diff.length > LIMITS.diff;
  const revision = entry.revision ? ident(entry.revision) : undefined;
  const stale = flag(entry.stale);
  const grounding = groundingFrom(entry.grounding);
  const impact = optionally(entry.impact, impactFrom);
  return {
    id: ident(entry.id), itemId: ident(entry.itemId), title: text(entry.title, 400), summary: text(entry.summary, 4000),
    route: pick(entry.route, ROUTES, 'route'), risk: pick(entry.risk, ['safe', 'review', 'blocked', 'none'], 'risk level'),
    warnings: lines(entry.warnings, LIMITS.listed), ops: entries(entry.ops, LIMITS.ops, opFrom), files: entries(entry.files, LIMITS.files, fileFrom),
    diffHtml: tooLarge ? '' : diff, diffTooLarge: tooLarge,
    ...(grounding ? { grounding } : {}), ...(impact ? { impact } : {}),
    ...(entry.draft === undefined || entry.draft === null ? {} : { draft: draftFrom(entry.draft) }),
    ...(noChange ? { noChange } : {}), createdAt: text(entry.createdAt, 64),
    ...(revision ? { revision } : {}), stale: stale || !revision,
  };
}

export function planItemFrom(value: unknown): PlanItem {
  const item = object(value);
  const proposalId = optionalIdent(item.proposalId);
  return {
    itemId: ident(item.itemId), title: text(item.title, 400), status: pick(item.status, ['warn', 'fail', 'manual'], 'finding status'),
    headline: text(item.headline, 800), route: pick(item.route, ROUTES, 'route'), critical: flag(item.critical), recommended: optionalFlag(item.recommended), proposable: flag(item.proposable),
    ...(proposalId ? { proposalId } : {}),
  };
}

export function backupFrom(value: unknown): BackupInfo {
  const backup = object(value);
  return {
    id: ident(backup.id), label: text(backup.label, 200), reason: pick(backup.reason, ['manual', 'export', 'before-apply', 'before-restore'], 'backup reason'),
    fingerprint: text(backup.fingerprint, 128), partCount: whole(backup.partCount), bytes: whole(backup.bytes), createdAt: text(backup.createdAt, 64), pristine: flag(backup.pristine),
  };
}

export function changeFrom(value: unknown): ChangeLogEntry {
  const change = object(value);
  const backupId = optionalIdent(change.backupId);
  return {
    id: ident(change.id), at: text(change.at, 64), actor: text(change.actor, 200),
    kind: pick(change.kind, ['apply', 'restore', 'export', 'reload', 'backup'], 'change type'),
    outcome: pick(change.outcome, ['succeeded', 'failed', 'rolled_back', 'info'], 'outcome'),
    summary: text(change.summary, 600), detail: optionalText(change.detail, 2000), ...(backupId ? { backupId } : {}),
  };
}

function verificationFrom(value: unknown): Verification {
  const check = object(value);
  return {
    ok: flag(check.ok), problems: lines(check.problems, LIMITS.listed), changedPaths: entries(check.changedPaths, LIMITS.paths, (entry) => text(entry, 300), 'cut'),
    unchangedChecked: whole(check.unchangedChecked),
  };
}

export function operationFrom(value: unknown): ImproveOperation {
  const operation = object(value);
  const backupId = optionalIdent(operation.backupId);
  return {
    id: ident(operation.id), kind: pick(operation.kind, ['apply', 'restore'], 'operation'),
    state: pick(operation.state, ['new', 'backup', 'updating', 'verifying', 'recovering', 'done', 'failed'], 'operation state'),
    message: optionalText(operation.message, 2000), done: flag(operation.done), ok: flag(operation.ok), ...(backupId ? { backupId } : {}),
    ...(operation.verification === undefined || operation.verification === null ? {} : { verification: verificationFrom(operation.verification) }),
    ...(optionalFlag(operation.rolledBack) ? { rolledBack: true } : {}), ...(optionalFlag(operation.needsAttention) ? { needsAttention: true } : {}),
  };
}

function contextFrom(value: unknown): ImproveContext {
  const context = object(value);
  return {
    consumption: pick(context.consumption, ['reports', 'conversational', 'both'], 'consumption'),
    stability: pick(context.stability, ['stable', 'changing', 'unknown'], 'stability'),
    business: optionalText(context.business, MAX_BUSINESS_CHARS),
  };
}

export function improveStateFrom(value: unknown): ImproveState {
  const state = object(value);
  const writes = object(state.writes);
  const git = state.git === undefined || state.git === null ? undefined : object(state.git);
  const reports = optionally(state.reports, reportsFrom);
  return {
    writes: { enabled: flag(writes.enabled), reason: optionalText(writes.reason, 600) },
    context: contextFrom(state.context),
    plan: entries(state.plan, LIMITS.plan, planItemFrom),
    proposals: entries(state.proposals, LIMITS.proposals, proposalFrom),
    backups: entries(state.backups, LIMITS.backups, backupFrom, 'cut'),
    changes: entries(state.changes, LIMITS.changes, changeFrom, 'cut'),
    ...(state.operation === undefined || state.operation === null ? {} : { operation: operationFrom(state.operation) }),
    ...(git ? { git: { connected: flag(git.connected), label: optionalText(git.label, 200) } } : {}),
    ...(reports ? { reports } : {}),
  };
}

/** The body every improve function returns, with its `state`; `body` keeps the rest for the function's own fields. */
export function improveEnvelopeFrom(value: unknown): { state: ImproveState; body: Record<string, unknown> } {
  const body = object(decode(value));
  return { state: improveStateFrom(body.state), body };
}

/** Rayfin may hand a JSON string or the decoded object; text that is not JSON gets the project's plain error, never a parser message. */
function decode(value: unknown): unknown {
  try {
    return functionOutput(value);
  } catch {
    throw invalid('response');
  }
}

export function proposedFrom(value: unknown): { state: ImproveState; proposalId: string } {
  const { state, body } = improveEnvelopeFrom(value);
  return { state, proposalId: ident(body.proposalId) };
}

export function exportFrom(value: unknown): { state: ImproveState; bundle: ExportBundle } {
  const { state, body } = improveEnvelopeFrom(value);
  const bundle = object(body.export);
  const zip = string(bundle.zip);
  if (!zip) throw invalid('download');
  return {
    state,
    bundle: {
      filename: text(bundle.filename, 200), zip, summary: optionalText(bundle.summary, 2000), baseFingerprint: optionalText(bundle.baseFingerprint, 128),
      included: lines(bundle.included, LIMITS.proposals, 200).map(proposalIdOf), files: whole(bundle.files),
      skipped: entries(bundle.skipped, LIMITS.proposals, (entry) => {
        const skipped = object(entry);
        return { proposalId: proposalIdOf(text(skipped.proposalId, 200)), reason: text(skipped.reason, 600) };
      }, 'cut'),
    },
  };
}

export function backupMadeFrom(value: unknown): { state: ImproveState; backupId: string } {
  const { state, body } = improveEnvelopeFrom(value);
  return { state, backupId: ident(body.backupId) };
}

export function backupZipFrom(value: unknown): { filename: string; zip: string } {
  const body = object(decode(value));
  const zip = string(body.zip);
  if (!zip) throw invalid('download');
  return { filename: text(body.filename, 200), zip };
}

/** `review` is the output of reviewState, handed on untouched to the page that owns the review, which validates it. */
export function advanceFrom(value: unknown): { state: ImproveState; review: unknown } {
  const { state, body } = improveEnvelopeFrom(value);
  return { state, review: body.review };
}

/** `items` are the checks that the reload made out of date: the page offers to run them again. */
export function reloadFrom(value: unknown): { state: ImproveState; review: unknown; matched: Matched; message: string; items: string[] } {
  const { state, body } = improveEnvelopeFrom(value);
  return {
    state, review: body.review, matched: pick(body.matched, ['expected', 'prep', 'different', 'unchanged'], 'result'), message: optionalText(body.message, 2000),
    items: body.items === undefined || body.items === null ? [] : entries(body.items, 100, ident),
  };
}

export const ROUTE_TEXT: Record<Route, { chip: string; note: string; whyNot: string }> = {
  'agent-editable': {
    chip: 'App can fix',
    note: 'Changes to the model definition, such as descriptions, visibility and formats. The agent proposes them and you review each one.',
    whyNot: 'The agent has no change to propose for this check.',
  },
  'user-config': {
    chip: 'You configure in Prep data for AI',
    note: 'These settings live in Power BI. The agent writes a draft that you paste in yourself.',
    whyNot: 'The agent has no draft for this check.',
  },
  'desktop-config': {
    chip: 'You configure in Power BI Desktop',
    note: 'Synonyms are typed in Power BI Desktop, in the Synonyms box of the Properties pane: Prep data for AI has no synonyms editor. The agent writes a draft that you type in yourself.',
    whyNot: 'The agent has no draft for this check.',
  },
  'data-agent': {
    chip: 'Data Agent setting',
    note: 'Settings of your Data Agent. The agent writes a draft that you paste in yourself.',
    whyNot: 'The agent has no draft for this check.',
  },
  'service-only': {
    chip: 'Power BI service only',
    note: 'These cannot be changed from here. Open the finding to see the steps.',
    whyNot: 'This can only be changed in the Power BI service or in reports.',
  },
  process: {
    chip: 'Process',
    note: 'These need a decision or an owner, not a change to the model.',
    whyNot: 'This needs a decision or a follow-up by people, not a change to the model.',
  },
};

/** Routes whose items the agent works on: it edits a copy of the model, or drafts text to paste. */
export const QUICK_ROUTES: readonly Route[] = ['agent-editable', 'user-config', 'desktop-config', 'data-agent'];

export type SectionGroup<T> = { section: Section; items: T[] };

/** Where what belongs to a check that is in no section of the checklist goes. */
const OTHER_CHECKS: Section = { id: 'other-checks', title: 'Other checks', scope: 'model', items: [] };

/**
 * Entries that each belong to one check, grouped by the checklist section of their check, as the Review page groups the checks: the sections in the order of
 * the checklist, and inside a section the entries in the order of its checks. A section with no entry is left out; what belongs to no section comes last.
 */
function groupBySection<T extends { itemId: string }>(entries: readonly T[], sections: readonly Section[]): SectionGroup<T>[] {
  const placed = new Set<T>();
  const groups: SectionGroup<T>[] = [];
  for (const section of sections) {
    const items: T[] = [];
    for (const check of section.items) {
      for (const entry of entries) {
        if (entry.itemId !== check.id || placed.has(entry)) continue;
        placed.add(entry);
        items.push(entry);
      }
    }
    if (items.length) groups.push({ section, items });
  }
  const rest = entries.filter((entry) => !placed.has(entry));
  return rest.length ? [...groups, { section: OTHER_CHECKS, items: rest }] : groups;
}

/** The findings that need action, by the checklist section they belong to. */
export const groupPlanBySection = (plan: readonly PlanItem[], sections: readonly Section[]): SectionGroup<PlanItem>[] => groupBySection(plan, sections);

/** The proposals in the order of the checklist, grouped by the section of their finding. */
export const groupProposalsBySection = (proposals: readonly Proposal[], sections: readonly Section[]): SectionGroup<Proposal>[] => groupBySection(proposals, sections);

export function proposalFor(item: PlanItem, proposals: readonly Proposal[]): Proposal | undefined {
  return proposals.find((proposal) => proposal.id === item.proposalId) ?? proposals.find((proposal) => proposal.itemId === item.itemId);
}

/** Whether the agent looked at a finding whose route is "App can fix" and found nothing that fixes it: the row then says so rather than promise a fix. A result from before the model changed does not count. */
export function hasNoFix(item: PlanItem, proposal?: Proposal): boolean {
  return item.route === 'agent-editable' && !!proposal?.noChange && !proposal.stale;
}

/** An item the agent can still work on in bulk: it can be proposed, and has no proposal yet or only one built on an older version of the model. */
export function isQuickWin(item: PlanItem, proposals: readonly Proposal[]): boolean {
  return item.proposable && QUICK_ROUTES.includes(item.route) && (proposalFor(item, proposals)?.stale ?? true);
}

/**
 * What the user chose for each proposal; a proposal nobody touched follows its default, so a refreshed list never undoes a choice.
 * A choice belongs to the proposal as it was made, by its id and revision: the server keeps the id of an item's proposal when the
 * proposal is made again, and what the user agreed to for the old edits says nothing about the new ones.
 */
export type Choices = Readonly<Record<string, boolean>>;

export const choiceKey = (proposal: Pick<Proposal, 'id' | 'revision'>): string => `${proposal.id}:${proposal.revision ?? ''}`;

export function isSelectable(proposal: Proposal): boolean {
  return !!proposal.revision && !proposal.stale && !proposal.draft && !proposal.noChange && proposal.ops.length > 0 && (proposal.risk === 'safe' || proposal.risk === 'review');
}
export function isSelected(proposal: Proposal, choices: Choices): boolean {
  return isSelectable(proposal) && (choices[choiceKey(proposal)] ?? proposal.risk === 'safe');
}
/** The choices that still belong to a proposal of the list; the very same object when there is nothing to drop. */
export function keptChoices(choices: Choices, proposals: readonly Proposal[]): Choices {
  const live = new Set(proposals.map(choiceKey));
  const kept = Object.entries(choices).filter(([key]) => live.has(key));
  return kept.length === Object.keys(choices).length ? choices : Object.fromEntries(kept);
}
export function selectedProposals(proposals: readonly Proposal[], choices: Choices): Proposal[] {
  return proposals.filter((proposal) => isSelected(proposal, choices));
}

/**
 * How the page names a proposal when it asks the server to export or apply it: its id and exact revision, as the page received it. The server
 * keeps the id of an item's proposal when the proposal is made again, so the id alone could stand for edits the person never looked at; a proposal that
 * was made again since is refused.
 */
export const chosenEntry = (proposal: Pick<Proposal, 'id' | 'revision'>): string => `${proposal.id}@${proposal.revision ?? ''}`;

/** The proposal id of such an entry. The server answers about a proposal by its id alone; this reads either form. */
export function proposalIdOf(entry: string): string {
  const at = entry.indexOf('@');
  return at < 0 ? entry : entry.slice(0, at);
}

/** The refusal of the server for a proposal that was made again after the person looked at it. */
export function isMadeAgainError(text: string): boolean {
  return /made again after you looked at it/i.test(text);
}

/** How many proposals wait for the user: the ones made on the model as it is now, so not the ones that have to be proposed again. */
export function readyProposals(proposals: readonly Proposal[]): number {
  return proposals.filter((proposal) => !proposal.stale).length;
}

/**
 * A check whose result a change from this page made out of date: until the check runs again, the server keeps it as an error with this headline
 * (the improve functions write it after an apply). Any other error is a check that could not run, which is not the same thing.
 */
export function isOutOfDateCheck(finding: Pick<Finding, 'status' | 'headline'>): boolean {
  return finding.status === 'error' && /^the model changed\.\s*run this check again\.?$/i.test(finding.headline.trim());
}
/** How many checks have to be run again on the Review page because a change from this page made their result out of date. */
export function checksToRunAgain(findings: readonly Pick<Finding, 'status' | 'headline'>[]): number {
  return findings.filter(isOutOfDateCheck).length;
}

/** The checks that judge what the measures return (the DAX best practices and the validation questions): a change of a measure can change their verdict. */
const VALUE_CHECK = /^i(?:5[7-9]|6\d|7[0-7])$/;
/** The kinds of change that change what a measure returns. */
const VALUE_CHANGE = new Set(['dax', 'newMeasure', 'relationship']);
/**
 * The kinds of change that can make a table the marked date table (its date column as the key, its data category): time-intelligence measures then return
 * other values without any change of their DAX, so the open findings about measure values are run again whatever they name.
 */
const DATE_TABLE_CHANGE = new Set(['key', 'dataCategory']);
/**
 * The checks that judge how a question finds its field or measure (descriptions, terminology, the AI instructions, measures that questions reuse, questions
 * answered badly or differently, business terms): a new name or description of an object that their finding names can resolve it.
 */
const ROUTING_CHECK = /^i(?:09|30|37|72|75|76|77)$/;
/** The kinds of change that change how a question finds an object. */
const WORDING_CHANGE = new Set(['description', 'rename']);
/** The check that writes the validation questions, and the checks that validate them: writing them again puts every one of those out of date. */
const PREPARES_QUESTION_SET = 'i70';
const VALIDATES_QUESTIONS = /^i7[1-5]$/;
/** A name as a finding writes it, without the quotes that a table name with a space takes: Store[Region], 'Sales Orders'[Amount] or [Total Sales]. */
const plainName = (text: string) => text.replace(/'/g, '').trim().toLowerCase();

/**
 * The checks to run again after these proposals are applied: the checks they were made for and, when they change what measures return, every finding of
 * the checks that judge measure values that names a measure they change, passing ones included (a fixed prior-year measure also changes the totals under
 * slicers and the answers to the test questions that use it, and a pass measured on the old expression no longer says anything about the new one), so that
 * the Review page neither keeps reporting what the change fixed nor keeps a pass that the change may have broken. A new name or description does the same
 * for the open findings of the checks that judge how questions find a field or a measure, when they name the column or measure it changes (the descriptions
 * that one check adds can resolve an ambiguity that another check reported). Marking a date table (its key, its data category) changes what the
 * time-intelligence measures return without touching their DAX, so it runs again every open finding of the checks of measure values. When the check that
 * writes the validation questions (i70) runs again, it writes a new set, which puts every check that validates the set (i71 to i75) out of date: they all
 * run again with it, or the review would end with them in error.
 */
export function affectedChecks(proposals: readonly Pick<Proposal, 'itemId' | 'ops'>[], findings: readonly Pick<Finding, 'itemId' | 'status' | 'headline' | 'evidence' | 'recommendation'>[]): string[] {
  const ids = new Set(proposals.map((proposal) => proposal.itemId));
  const opsOf = (kinds: ReadonlySet<string>) => proposals.flatMap((proposal) => proposal.ops.filter((op) => kinds.has(op.kind)));
  const names = new Set(opsOf(VALUE_CHANGE).flatMap((op) => [...op.object.matchAll(/\[([^\]]+)\]/g)].map((match) => match[1].trim().toLowerCase())).filter((name) => name.length > 2));
  const worded = new Set(opsOf(WORDING_CHANGE).flatMap((op) => [...op.object.matchAll(/([\p{L}\p{N}_' ]*)\[([^\]]+)\]/gu)].map((match) => plainName(`${match[1]}[${match[2]}]`))).filter((name) => name.length > 4));
  const dateTable = opsOf(DATE_TABLE_CHANGE).length > 0;
  if (!names.size && !worded.size && !dateTable) return [...ids];
  for (const finding of findings) {
    if (ids.has(finding.itemId)) continue;
    const open = finding.status === 'fail' || finding.status === 'warn';
    const text = `${finding.headline}\n${finding.evidence}\n${finding.recommendation}`.toLowerCase();
    if (VALUE_CHECK.test(finding.itemId) && ((open && dateTable) || ((open || finding.status === 'pass') && [...names].some((name) => text.includes(name))))) ids.add(finding.itemId);
    else if (open && ROUTING_CHECK.test(finding.itemId) && [...worded].some((name) => plainName(text).includes(name))) ids.add(finding.itemId);
  }
  if (ids.has(PREPARES_QUESTION_SET)) for (const finding of findings) if (VALIDATES_QUESTIONS.test(finding.itemId)) ids.add(finding.itemId);
  return [...ids];
}

/** The plain error of the server when proposals that change the same lines are chosen together: apply and export both say it. */
export function isOverlapError(text: string): boolean {
  return /cannot be combined/i.test(text);
}
export const OVERLAP_HELP = {
  why: 'Each proposal is made on its own, from the same version of the model, so two that change the same lines cannot go in together.',
  what: 'Apply or export one of them first, without the others. When that change has gone through, the model is a new version and the other proposals are out of date: propose them again, then apply or export the next one.',
} as const;

export const RISK_TEXT: Record<ProposalRisk, { label: string; note: string }> = {
  safe: { label: 'Safe', note: 'Descriptions, visibility, formats and new measures. Reports keep working, though a format can change how a number looks.' },
  review: { label: 'Needs review', note: 'Changes DAX, names or relationships. Numbers or reports that use these names can change.' },
  blocked: { label: 'Blocked', note: 'Roles, data sources and protected files. The app never changes these.' },
  none: { label: 'Nothing to apply', note: 'A draft to paste, or nothing to change.' },
};

/** What a person does with a proposal of each kind, one line each: the guide of the page and the cards say the same thing. */
export const RISK_ACTION: Record<ProposalRisk, string> = {
  safe: 'Selected for you. Skim the exact changes, then apply them together.',
  review: 'Not selected. Read the exact changes, check which reports use these names, and try it on a copy of the model first if you can. Then tick the box.',
  blocked: 'Never applied. It is shown so you can see what the agent wanted: make this change yourself, in Power BI or through your own review process.',
  none: 'Nothing is written to the model. Follow the steps of the draft, or open the finding to see what only you can do.',
};

/** The line under a change once its box no longer says what it said by default (a safe change cleared, a change that needs review ticked). */
export const SELECTION_CHANGED = {
  selected: 'Selected: it goes into the next apply or export.',
  cleared: 'Not selected: it stays out of the next apply or export until you tick the box.',
} as const;

/** The line under a change that can be applied: the advice for its kind while its box is as it was, and what the box now says once the person changed it. */
export function selectionLine(risk: 'safe' | 'review', selected: boolean): string {
  if (selected === (risk === 'safe')) return RISK_ACTION[risk];
  return selected ? SELECTION_CHANGED.selected : SELECTION_CHANGED.cleared;
}

/** "A, B and 2 more": the first names of a list, in words. */
export function namesOf(names: readonly string[], shown = 3): string {
  const first = names.slice(0, shown);
  const rest = names.length - first.length;
  if (rest > 0) return `${first.join(', ')} and ${rest} more`;
  return first.length > 1 ? `${first.slice(0, -1).join(', ')} and ${first[first.length - 1]}` : (first[0] ?? '');
}

/** The reports of the workspace that nothing can be said about: they could not be read, were not read at all (too many, or the time ran out), or were read in part only. */
export type Gaps = { unreadable: number; notRead: number; partial: number; total: number; /** More were left out than could be counted. */ more: boolean };
export function scanGaps(summary: ReportsSummary | undefined): Gaps {
  if (!summary) return { unreadable: 0, notRead: 0, partial: 0, total: 0, more: false };
  const unreadable = Math.max(summary.unreadableCount, summary.unreadable.length);
  const counted = Math.max(0, summary.workspaceReports - summary.inspected);
  const more = (summary.truncated || summary.timedOut) && !counted;
  const notRead = more ? 1 : counted;
  return { unreadable, notRead, partial: summary.partial, total: unreadable + notRead + summary.partial, more };
}

/** What could not be read, in words: "2 reports could not be read and 1 report was not read". */
export function gapsText(gaps: Gaps): string {
  const parts: string[] = [];
  if (gaps.unreadable) parts.push(`${plural(gaps.unreadable, 'report')} could not be read`);
  if (gaps.partial) parts.push(`${plural(gaps.partial, 'report')} ${gaps.partial === 1 ? 'was' : 'were'} read in part only`);
  if (gaps.notRead) parts.push(gaps.more ? 'some reports were not read' : `${plural(gaps.notRead, 'report')} ${gaps.notRead === 1 ? 'was' : 'were'} not read`);
  return parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}` : (parts[0] ?? '');
}

/** The sentence that tells a person what to do about the reports that nothing is known about. */
export function gapsAdvice(gaps: Gaps): string {
  const text = gapsText(gaps);
  const one = gaps.total === 1 && !gaps.more;
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}, so ${one ? 'it may' : 'they may'} use what this changes. Check ${one ? 'it' : 'them'} by hand, or in the lineage view of the workspace.`;
}

/** The reports that a proposal reaches are only known after they were read, and only for a change that needs review. */
export function impactKnown(proposal: Pick<Proposal, 'risk' | 'impact'>): proposal is Pick<Proposal, 'risk'> & { impact: ReportImpact } {
  return proposal.risk === 'review' && !!proposal.impact;
}

/**
 * The words next to the box that includes a change. For a change that needs review they say which reports are at stake once the reports were looked at,
 * and keep to the general warning when nothing is known, when some of what changes cannot be tied to a report, or when some reports could not be read.
 */
export function includeText(proposal: Pick<Proposal, 'risk' | 'impact'>, summary?: ReportsSummary): string {
  if (proposal.risk !== 'review') return 'Include this change';
  const general = 'Include this change. I understand this can change numbers or break reports that use these names.';
  if (!impactKnown(proposal)) return general;
  const { reports, targets, unmapped, moreReports } = proposal.impact;
  if (reports.length) {
    const total = reports.length + moreReports;
    return `Include this change. I understand it can break or change ${plural(total, 'report')} that ${total === 1 ? 'uses' : 'use'} these names (${namesOf(reports.map((report) => report.name))}).`;
  }
  if (targets.length && !unmapped && !scanGaps(summary).total) return 'Include this change. No report in this workspace uses these names, and I understand that reports elsewhere may.';
  return general;
}

/** What the confirmation before an apply says about the other proposals of the page: any change makes the model a new version, and every proposal made on
 * the version before, a draft to paste included, goes out of date (the server compares each one with the fingerprint of the whole model). Nothing when none is left. */
export function afterApply(all: readonly Proposal[], applied: readonly Proposal[]): string[] {
  const chosen = new Set(applied.map((proposal) => proposal.id));
  const others = all.filter((proposal) => !proposal.stale && !chosen.has(proposal.id));
  if (!others.length) return [];
  const checks = [...new Set(others.map((proposal) => proposal.itemId))];
  const named = checks.length > 8 ? `${checks.slice(0, 8).join(', ')} and ${checks.length - 8} more` : checks.join(', ');
  return [others.length === 1
    ? `Afterwards the model is a new version, so the other proposal on this page (${named}) goes out of date: propose it again before you use it.`
    : `Afterwards the model is a new version, so the other ${others.length} proposals on this page (${named}) go out of date: propose them again before you use them.`];
}

/** What the confirmation before an apply says about the reports that the selected changes reach (nothing, when none of them needs review). */
export function reportsCaution(proposals: readonly Proposal[], summary: ReportsSummary | undefined): string {
  const review = proposals.filter((proposal) => proposal.risk === 'review');
  if (!review.length) return '';
  if (!summary) return 'You have not checked which reports use these names.';
  if (review.some((proposal) => !impactKnown(proposal) || proposal.impact.unmapped > 0)) return 'The app could not tell which reports use all of these changes.';
  const names = [...new Map(review.flatMap((proposal) => (impactKnown(proposal) ? proposal.impact.reports : [])).map((report) => [report.id, report.name])).values()];
  const more = review.reduce((sum, proposal) => sum + (impactKnown(proposal) ? proposal.impact.moreReports : 0), 0);
  const gaps = scanGaps(summary);
  const unknown = gaps.total ? ` ${gapsAdvice(gaps)}` : '';
  if (names.length) return `${plural(names.length + more, 'report')} in this workspace ${names.length + more === 1 ? 'uses' : 'use'} what these changes touch: ${namesOf(names, 5)}.${unknown}`;
  if (!summary.connected && !gaps.total) return 'No report in this workspace is connected to this model. Reports elsewhere may use these names.';
  return gaps.total
    ? `None of the ${plural(summary.connected, 'report')} connected to this model that could be read uses a field that these changes can break or change.${unknown} Reports elsewhere may too.`
    : `None of the ${plural(summary.connected, 'report')} connected to this model in this workspace uses a field that these changes can break or change. Reports elsewhere may.`;
}

const KIND_LABELS: Record<string, string> = {
  description: 'Description', isHidden: 'Visibility', hidden: 'Visibility', formatString: 'Number format', displayFolder: 'Display folder', summarizeBy: 'Summarize by',
  dataCategory: 'Data category', isDefaultLabel: 'Default label', isDefaultImage: 'Default image', newMeasure: 'New measure', dax: 'DAX change', rename: 'Rename',
  relationship: 'Relationship', dataType: 'Data type', sortByColumn: 'Sort by column', isKey: 'Key column', annotation: 'Annotation', other: 'Other change',
  partition: 'Data source', source: 'Data source', expression: 'Source query', role: 'Security role', tableChange: 'Table added or removed',
  protectedPath: 'Protected file', sourceColumn: 'Source column', lineageTag: 'Lineage tag', filterDirection: 'Filter direction', syncMarker: 'Kept at schema sync',
};
/** A change kind in words; one this page does not know is spelled out from its name. */
export function kindLabel(kind: string): string {
  const known = KIND_LABELS[kind];
  if (known) return known;
  const spelled = kind.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').trim().toLowerCase();
  return spelled ? `${spelled.charAt(0).toUpperCase()}${spelled.slice(1)}` : 'Change';
}

export const BACKUP_REASON_TEXT: Record<BackupReason, string> = {
  manual: 'Saved by you', export: 'Before an export', 'before-apply': 'Before an apply', 'before-restore': 'Before a restore',
};
export const CHANGE_KIND_TEXT: Record<ChangeKind, string> = { apply: 'Apply', restore: 'Restore', export: 'Export', reload: 'Reload', backup: 'Backup' };
export const CHANGE_OUTCOME_TEXT: Record<ChangeOutcome, string> = { succeeded: 'Succeeded', failed: 'Failed', rolled_back: 'Rolled back', info: 'Note' };

export type StepMark = 'done' | 'current' | 'todo' | 'problem';
const POSITION: Record<OperationState, number> = { new: 0, backup: 0, updating: 1, verifying: 2, recovering: 2, done: 4, failed: 4 };

/** The steps of a running apply or restore, and where it stands. */
export function progressSteps(operation: Pick<ImproveOperation, 'kind' | 'state'>): { label: string; mark: StepMark }[] {
  const names = ['Backup', operation.kind === 'apply' ? 'Update' : 'Restore', 'Verify', 'Done'];
  const at = POSITION[operation.state];
  const steps = names.map((label, index): { label: string; mark: StepMark } => ({ label, mark: index < at ? 'done' : index === at ? 'current' : 'todo' }));
  if (operation.state !== 'recovering') return steps;
  return [steps[0], steps[1], { label: 'Verify', mark: 'problem' }, { label: 'Restore the backup', mark: 'current' }, { label: 'Done', mark: 'todo' }];
}

export function proposalAnchor(id: string): string {
  return `improve-proposal-${id.replace(/[^A-Za-z0-9_-]/g, '_')}`;
}

/** A local date and time, or the text as it came when it is not a date. */
export function formatWhen(value: string): string {
  const time = new Date(value);
  return Number.isNaN(time.getTime()) ? value : time.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** The server writes the checks a change touched as `items:i08,i09`; the page says it in words. */
export function plainDetail(detail: string): string {
  return detail.split(';').map((part) => {
    const match = /^\s*items:([a-z0-9,]*)\s*$/.exec(part);
    if (!match) return part.trim();
    const ids = match[1].split(',').filter(Boolean);
    return ids.length ? `Checks affected: ${ids.join(', ')}.` : '';
  }).filter(Boolean).join(' ');
}

export const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

const GUID = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';
const MODEL_PAGE = new RegExp(`^https://(?:app\\.fabric\\.microsoft\\.com|app\\.powerbi\\.com)/groups/(${GUID})/(?:semanticmodels|datasets|modeling)/(${GUID})(?:[/?#]|$)`, 'i');

/** The portal page of the model, where "Prep data for AI" opens from; empty when the model's address is not one this app recognises. */
export function settingsUrlOf(modelUrl: string): string {
  const match = MODEL_PAGE.exec(modelUrl);
  return match ? `https://app.fabric.microsoft.com/groups/${match[1].toLowerCase()}/datasets/${match[2].toLowerCase()}/details?experience=power-bi` : '';
}

/** A file name that is safe to hand to the browser, whatever the server sent. */
export function safeFilename(name: string, fallback: string): string {
  const cleaned = name.replace(/[^A-Za-z0-9._ -]+/g, '_').replace(/^[. ]+/, '').trim();
  const extension = /\.[A-Za-z0-9]{1,8}$/.exec(cleaned)?.[0] ?? '';
  const shortened = cleaned.length > 120 ? `${cleaned.slice(0, 120 - extension.length)}${extension}` : cleaned;
  return shortened || fallback;
}

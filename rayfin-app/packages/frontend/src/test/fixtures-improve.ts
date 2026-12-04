import { vi } from 'vitest';
import type { ContextSuggestion } from '@/eval-data';
import type {
  BackupInfo, ChangeLogEntry, ImproveContext, ImproveOperation, ImproveState, OperationState, PlanItem, Proposal, ReportHit, ReportImpact, ReportUse, ReportsSummary,
} from '@/improve-data';
import type { Client, PageProps } from '@/page-contracts';
import type { Run, Section } from '@/review-data';

/** Valid payloads of the improve functions, and a stateful fake of them, for the Improve page specs. */

export const MODEL_ID = '22222222-2222-4222-8222-222222222222';
export const WORKSPACE_ID = '11111111-1111-4111-8111-111111111111';
export const RUN: Run = {
  id: 'run-1', displayName: 'Sales model', agentModel: 'test-deployment', status: 'complete', dataAgentUrl: '',
  modelUrl: `https://app.fabric.microsoft.com/groups/${WORKSPACE_ID}/semanticmodels/${MODEL_ID}`,
};

export type ProposalPayload = Omit<Proposal, 'diffTooLarge'>;
export type StatePayload = Omit<ImproveState, 'proposals'> & { proposals: ProposalPayload[] };

/** The markup the server sends for the exact changes of a proposal: its own style block, and a table per file. */
export const DIFF_HTML = '<style>.file{border:1px solid #d0d7de}</style><details class="file" open><summary><b>definition/tables/Sales.tmdl</b> <span class="stat"><span class="plus">+2</span> <span class="minus">-0</span></span></summary>'
  + '<table class="diff"><tr class="hunk"><td colspan="4">@@ -3,0 +4,2 @@</td></tr>'
  + '<tr class="add"><td class="ln"></td><td class="ln">4</td><td class="sg">+</td><td class="tx">/// Total net sales, without VAT.</td></tr>'
  + '<tr class="ctx"><td class="ln">3</td><td class="ln">5</td><td class="sg"></td><td class="tx">measure &#39;Total Sales&#39; = SUM(Sales[Amount])</td></tr></table></details>';

export const planItem = (overrides: Partial<PlanItem> = {}): PlanItem => ({
  itemId: 'i16', title: 'Measures have descriptions', status: 'warn', headline: '4 measures have no description', route: 'agent-editable', critical: false, recommended: false, proposable: true, ...overrides,
});

export const proposal = (overrides: Partial<ProposalPayload> = {}): ProposalPayload => ({
  id: 'p-i16', itemId: 'i16', title: 'Describe 4 measures', summary: 'Adds a short description to the measures that have none.', route: 'agent-editable', risk: 'safe',
  warnings: [],
  ops: [
    { path: 'definition/tables/Sales.tmdl', kind: 'description', risk: 'safe', object: '[Total Sales]', note: 'Adds a description' },
    { path: 'definition/tables/Sales.tmdl', kind: 'description', risk: 'safe', object: '[Margin %]', note: 'Adds a description' },
  ],
  files: [{ path: 'definition/tables/Sales.tmdl', added: 2, removed: 0 }], diffHtml: DIFF_HTML, createdAt: '2026-11-11T09:30:00.000Z', revision: 'rev-original', stale: false, ...overrides,
});

export const reviewProposal = (overrides: Partial<ProposalPayload> = {}): ProposalPayload => proposal({
  id: 'p-i17', itemId: 'i17', title: 'Rename 2 columns', summary: 'Gives two columns a business name.', risk: 'review',
  warnings: ['Reports that use the old names will show an error until they are updated.'],
  ops: [{ path: 'definition/tables/Sales.tmdl', kind: 'rename', risk: 'review', object: 'Sales[amt] -> Sales[Amount]', note: 'Renames a column: reports that use it can break' }],
  files: [{ path: 'definition/tables/Sales.tmdl', added: 1, removed: 1 }], ...overrides,
});

export const draftProposal = (overrides: Partial<ProposalPayload> = {}): ProposalPayload => proposal({
  id: 'p-i30', itemId: 'i30', title: 'Draft the AI instructions', summary: 'A first set of AI instructions for the model.', route: 'user-config', risk: 'none', ops: [], files: [], diffHtml: '',
  draft: {
    target: 'Prep data for AI > Add AI instructions', title: 'AI instructions', text: 'Revenue means net sales without VAT.\nFiscal year starts in July.',
    steps: ['Open Prep data for AI', 'Choose Add AI instructions', 'Paste the text and select Apply'], warnings: ['Check every sentence before you paste it.'],
  }, ...overrides,
});

/** One use of a renamed column in a report: three visuals of its page Overview, and a filter. */
export const reportUse = (overrides: Partial<ReportUse> = {}): ReportUse => ({
  field: 'Sales[amt]', label: 'Sales[amt]', change: 'renamed to Sales[Amount]', effect: 'breaks', visuals: 3, pages: ['Overview'], shared: true, measures: [], ...overrides,
});

export const reportHit = (overrides: Partial<ReportHit> = {}): ReportHit => ({ id: 'r1', name: 'Sales overview', uses: [reportUse()], more: 0, ...overrides });

/** What the server finds a change reaches: the renamed column, and the report that shows it (the worst effect is the first that any listed use has, as the server sorts them). */
export const impact = (overrides: Partial<ReportImpact> = {}): ReportImpact => {
  const made: ReportImpact = { targets: [{ label: 'Sales[amt]', change: 'renamed to Sales[Amount]', effect: 'breaks' }], unmapped: 0, reports: [reportHit()], moreReports: 0, ...overrides };
  const worst = (['breaks', 'numbers', 'order', 'other'] as const).find((effect) => made.reports.some((hit) => hit.uses.some((use) => use.effect === effect)));
  return worst && !('worst' in overrides) ? { ...made, worst } : made;
};

/** What the last reading of the workspace found: two reports use the model. */
export const reportsSummary = (overrides: Partial<ReportsSummary> = {}): ReportsSummary => ({
  checkedAt: '2026-11-11T09:45:00.000Z', workspaceReports: 3, inspected: 3, connected: 2, truncated: false, timedOut: false, unreadable: [], unreadableCount: 0, partial: 0,
  list: [
    { id: 'r1', name: 'Sales overview', format: 'PBIR', pages: 2, visuals: 6, fields: 9 },
    { id: 'r2', name: 'Store ranking', format: 'PBIR', pages: 1, visuals: 3, fields: 4 },
  ],
  ...overrides,
});

export const backup = (overrides: Partial<BackupInfo> = {}): BackupInfo => ({
  id: 'b0', label: 'Original model', reason: 'manual', fingerprint: 'abcdef0123456789abcdef0123456789', partCount: 14, bytes: 20480, createdAt: '2026-11-10T08:00:00.000Z', pristine: true, ...overrides,
});

export const change = (overrides: Partial<ChangeLogEntry> = {}): ChangeLogEntry => ({
  id: 'c1', at: '2026-11-10T08:00:00.000Z', actor: 'Test User', kind: 'backup', outcome: 'succeeded', summary: 'Saved the first backup', detail: '14 files', ...overrides,
});

export const operation = (overrides: Partial<ImproveOperation> = {}): ImproveOperation => ({
  id: 'op-1', kind: 'apply', state: 'new', message: 'Starting...', done: false, ok: false, ...overrides,
});

export const CONTEXT: ImproveContext = { consumption: 'both', stability: 'unknown', business: '' };

const check = (id: string, text: string, critical = false) => ({ id, text, critical });
/**
 * The checklist as the Review page shows it: the sections in its order, with the checks the specs use. The ids are the specs' own, not the real ones; the
 * sections `Question-to-DAX Validation` and `AI Data Schema` hold checks that no plan or proposal of the specs is about.
 */
export const SECTIONS: Section[] = [
  {
    id: 's1', title: 'Semantic Model Optimization', scope: 'model', items: [
      check('i16', 'Measures have descriptions', true), check('i17', 'Columns have clear names'), check('i18', 'Tables load from their intended data source'),
      check('i19', 'Date table has a description'), check('i22', 'The fiscal calendar is complete'), check('i23', 'The budget table has a description'),
    ],
  },
  { id: 's2', title: 'DAX Best Practices', scope: 'model', items: [check('i21', 'Measures do not repeat the same logic')] },
  { id: 's3', title: 'Question-to-DAX Validation (run by the agent)', scope: 'model', items: [check('i70', 'The validation questions are written'), check('i71', 'The agent answers them with the right measures')] },
  { id: 's4', title: 'AI Readiness', scope: 'model', items: [check('i50', 'Sensitivity labels are set'), check('i60', 'An owner is documented')] },
  { id: 's5', title: 'AI Data Schema (Prep for AI > Simplify data schema)', scope: 'model', items: [check('i24', 'Only relevant tables and columns are selected')] },
  { id: 's6', title: 'Verified Answers (Prep for AI > Verified answers)', scope: 'model', items: [check('i31', 'Verified answers exist for the most common questions')] },
  { id: 's7', title: 'AI Instructions (Prep for AI > Add AI instructions)', scope: 'model', items: [check('i30', 'AI instructions are set')] },
  { id: 's8', title: 'Data Agent Configuration', scope: 'dataagent', items: [check('i40', 'The Data Agent has instructions')] },
  { id: 's9', title: 'Testing and Validation', scope: 'dataagent', items: [check('i45', 'Responses are tested before instructions are added')] },
];

export const PLAN: PlanItem[] = [
  planItem({ critical: true }),
  planItem({ itemId: 'i17', title: 'Columns have clear names', status: 'fail', headline: 'Two columns use abbreviations' }),
  planItem({ itemId: 'i30', title: 'AI instructions are set', headline: 'The model has no AI instructions', route: 'user-config' }),
  planItem({ itemId: 'i40', title: 'The Data Agent has instructions', status: 'manual', headline: 'The Data Agent has no instructions', route: 'data-agent' }),
  planItem({ itemId: 'i50', title: 'Sensitivity labels are set', status: 'manual', headline: 'No label found', route: 'service-only', proposable: false }),
  planItem({ itemId: 'i60', title: 'An owner is documented', status: 'manual', headline: 'Nobody is named as owner', route: 'process', proposable: false }),
];

/** What the agent reads out of the model when it is asked to suggest the business context (the answer of evalSuggestContext). */
export const SUGGESTION: ContextSuggestion = {
  context: 'The model describes retail sales by store and by product, for the finance team.',
  evidence: [{ path: 'definition/tables/Sales.tmdl', quote: 'table Sales' }, { path: 'definition/tables/Store.tmdl', quote: 'table Store' }],
  unknowns: ['Who uses the model?', 'Is revenue shown with or without VAT?'],
};

export const statePayload = (overrides: Partial<StatePayload> = {}): StatePayload => ({
  writes: { enabled: true, reason: '' }, context: { ...CONTEXT }, plan: PLAN.map((item) => ({ ...item })), proposals: [], backups: [backup()], changes: [change()], ...overrides,
});

const zip = (text = 'PK-test-zip') => btoa(text);

type Step = Partial<ImproveOperation> & { state: OperationState };

/** What an apply or restore goes through, one entry per call of improveAdvance. */
export const SCRIPTS = {
  success: [
    { state: 'backup', message: 'Saving a backup of the live model...' },
    { state: 'updating', message: 'Writing the changes to the model...' },
    { state: 'verifying', message: 'Reading the model back...' },
    { state: 'done', done: true, ok: true, message: 'The changes were applied and checked.', verification: { ok: true, problems: [], changedPaths: ['definition/tables/Sales.tmdl'], unchangedChecked: 13 } },
  ],
  rolledBack: [
    { state: 'backup', message: 'Saving a backup of the live model...' },
    { state: 'updating', message: 'Writing the changes to the model...' },
    { state: 'recovering', message: 'The check found a difference. Putting the backup back...' },
    { state: 'failed', done: true, ok: false, rolledBack: true, message: 'The check found a difference, so the model was rolled back to the backup.', verification: { ok: false, problems: ['definition/tables/Sales.tmdl differs from what was expected'], changedPaths: [], unchangedChecked: 13 } },
  ],
  /** The same ending as `rolledBack`, from a server that does not send the flag: only the change log (see `Backend.outcome`) says it. */
  rolledBackWithoutFlag: [
    { state: 'backup', message: 'Saving a backup of the live model...' },
    { state: 'failed', done: true, ok: false, message: 'The check found a difference, so the model was rolled back to the backup.' },
  ],
  /** The model could not be read, so nothing was written and nothing needed putting back. */
  untouched: [
    { state: 'backup', message: 'Saving a backup of the live model...' },
    { state: 'failed', done: true, ok: false, message: 'The model could not be read. Nothing was changed.' },
  ],
  needsAttention: [
    { state: 'backup', message: 'Saving a backup of the live model...' },
    { state: 'updating', message: 'Writing the changes to the model...' },
    { state: 'recovering', message: 'The check found a difference. Putting the backup back...' },
    { state: 'failed', done: true, ok: false, needsAttention: true, message: 'The model could not be checked or restored automatically: the read-back failed. The backup "Before applying 1 proposal" holds the original definition: download it from the backup list and restore it, or restore it with the command line tool.' },
  ],
} satisfies Record<string, Step[]>;

/** The review the server hands back after a change; the page passes it on without reading it. */
export const REVIEW_AFTER = { run: RUN, sections: [], results: [], signoffs: {}, questionsReady: false };

/** What the server says about a proposal that was made again after the person looked at it. */
export const MADE_AGAIN = 'It was made again after you looked at it. Look at the new proposal and choose it again.';

type Call = { name: string; input: Record<string, unknown> };
type Hook = (name: string, input: Record<string, unknown>) => void | Promise<void>;
export type Answer = { state: StatePayload } & Record<string, unknown>;

export type Backend = ReturnType<typeof createBackend>;

/** A stateful stand-in for the improve functions: it keeps the state, creates proposals, and walks an operation through the steps of a script. */
export function createBackend(initial: Partial<StatePayload> = {}) {
  let sequence = 0;
  let stamped = 0;
  const found: { summary: ReportsSummary; impactOf: (entry: ProposalPayload) => ReportImpact } = { summary: reportsSummary(), impactOf: () => impact() };
  const backend = {
    state: statePayload(initial),
    calls: [] as Call[],
    /** What improveAdvance returns, one entry per call; the last one is repeated. */
    script: [...SCRIPTS.success] as Step[],
    /** How a failed operation is logged; when unset, the flags of its last step decide. */
    outcome: undefined as ChangeLogEntry['outcome'] | undefined,
    /** Builds the proposal that improvePropose makes for an item. */
    propose: (item: PlanItem): ProposalPayload => item.route === 'agent-editable'
      ? (item.itemId === 'i17' ? reviewProposal() : proposal({ id: `p-${item.itemId}`, itemId: item.itemId, title: `Describe measures for ${item.itemId}` }))
      : draftProposal({ id: `p-${item.itemId}`, itemId: item.itemId, route: item.route }),
    /** Called with each function name and input before it answers; throw to make it fail, or wait to hold the call. */
    before: undefined as Hook | undefined,
    /** Changes what a function answers, by its name: to send a JSON string, drop a field or break the shape. */
    after: {} as Record<string, ((answer: Answer, input: Record<string, unknown>) => unknown) | undefined>,
    review: undefined as unknown,
    reloadAnswer: { matched: 'expected', message: 'The live model has the 2 changes you exported.' } as { matched: string; message: string; items?: string[] },
    /** What evalSuggestContext answers. */
    suggestion: SUGGESTION,
    /** What the reading of the reports finds: the summary of the workspace, and which reports each change that needs review reaches. */
    found,
    functions: {} as Record<string, { invoke: ReturnType<typeof vi.fn> }>,
    named(name: string) { return backend.calls.filter((call) => call.name === name); },
  };

  const log = (kind: ChangeLogEntry['kind'], summary: string, extra: Partial<ChangeLogEntry> = {}) => {
    backend.state.changes = [change({ id: `c${++sequence + 1}`, at: new Date(Date.UTC(2026, 10, 11, 10, sequence)).toISOString(), kind, summary, detail: '', ...extra }), ...backend.state.changes];
  };
  // Like the server: once the reports were read, a change that needs review says which of them it reaches, and a proposal made later says so too.
  const answer = (extra: Record<string, unknown> = {}) => {
    const state = structuredClone(backend.state);
    if (state.reports) state.proposals = state.proposals.map((entry) => (entry.risk === 'review' && !entry.stale ? { ...entry, impact: backend.found.impactOf(entry) } : entry));
    return { state, ...extra };
  };

  /**
   * Like the server: each chosen proposal is identified by its id and the revision shown on the page.
   */
  const choose = (entries: unknown) => {
    if (!Array.isArray(entries) || !entries.every((entry) => typeof entry === 'string')) throw new Error('Choose the proposals to use.');
    const chosen: ProposalPayload[] = [];
    const skipped: { proposalId: string; reason: string }[] = [];
    const seen = new Set<string>();
    for (const entry of entries as string[]) {
      const at = entry.indexOf('@');
      const id = at < 0 ? entry : entry.slice(0, at);
      const shown = at < 0 ? undefined : entry.slice(at + 1);
      if (seen.has(id)) continue;
      seen.add(id);
      const found = backend.state.proposals.find((candidate) => candidate.id === id);
      if (!found) skipped.push({ proposalId: id, reason: 'The proposal no longer exists.' });
      else if (!shown || shown !== found.revision) skipped.push({ proposalId: id, reason: MADE_AGAIN });
      else if (found.stale) skipped.push({ proposalId: id, reason: 'The model, finding, or business context changed since this proposal. Propose it again.' });
      else chosen.push(found);
    }
    return { chosen, skipped };
  };

  const define = (name: string, handler: (input: Record<string, unknown>) => unknown) => {
    backend.functions[name] = {
      invoke: vi.fn(async (input: Record<string, unknown> = {}) => {
        backend.calls.push({ name, input });
        await backend.before?.(name, input);
        const answered = await handler(input);
        const change = backend.after[name];
        return change ? change(answered as Answer, input) : answered;
      }),
    };
  };

  define('improveState', () => answer());
  define('improveSaveContext', (input) => {
    // The runtime reads a parameter named `context` as its own Fabric context, so the text travels as `contextJson`; the old name fails there like this.
    if ('context' in input || typeof input.contextJson !== 'string') throw new Error("No connection binding found for fabric parameter 'context'");
    backend.state.context = JSON.parse(input.contextJson) as ImproveContext;
    return answer();
  });
  define('improvePropose', (input) => {
    const item = backend.state.plan.find((candidate) => candidate.itemId === input.itemId);
    if (!item) throw new Error('That item is not in the plan.');
    // Like the server: a replacement keeps the item's id but receives a new revision.
    const made = { ...backend.propose(item), createdAt: new Date(Date.UTC(2026, 10, 11, 11, 0, ++stamped)).toISOString(), revision: `rev-${stamped}` };
    backend.state.proposals = [...backend.state.proposals.filter((candidate) => candidate.itemId !== item.itemId), made];
    item.proposalId = made.id;
    return answer({ proposalId: made.id });
  });
  define('improveDiscard', (input) => {
    backend.state.proposals = backend.state.proposals.filter((candidate) => candidate.id !== input.proposalId);
    for (const item of backend.state.plan) if (item.proposalId === input.proposalId) delete item.proposalId;
    return answer();
  });
  define('improveExport', (input) => {
    const { chosen, skipped } = choose(input.proposalIds);
    if (!chosen.length) throw new Error(`None of the selected proposals can be exported.${skipped.length ? ` ${skipped[0].reason}` : ''}`);
    const ids = chosen.map((entry) => entry.id);
    log('export', `Exported ${ids.length} change${ids.length === 1 ? '' : 's'}`);
    return answer({ export: { filename: 'sales-model-changes.zip', zip: zip(), summary: 'Descriptions for the measures of Sales.', baseFingerprint: 'abcdef0123456789abcdef0123456789', included: ids, skipped, files: 1 } });
  });
  define('improveBackup', () => {
    const made = backup({ id: `b${++sequence}`, label: `Backup ${sequence}`, reason: 'manual', pristine: false, createdAt: new Date(Date.UTC(2026, 10, 11, 10, sequence)).toISOString() });
    backend.state.backups = [made, ...backend.state.backups];
    log('backup', `Saved ${made.label}`, { backupId: made.id });
    return answer({ backupId: made.id });
  });
  define('improveBackupZip', (input) => {
    if (!backend.state.backups.some((candidate) => candidate.id === input.backupId)) throw new Error('That backup does not exist.');
    return { filename: 'sales-model-backup.zip', zip: zip('PK-backup') };
  });
  const start = (kind: 'apply' | 'restore') => (input: Record<string, unknown>) => {
    if (input.confirm !== RUN.displayName) throw new Error('The name you typed does not match the model.');
    if (kind === 'apply') {
      const { chosen, skipped } = choose(input.proposalIds);
      if (skipped.length) throw new Error(`${skipped[0].reason} Reload the page and choose again.`);
      if (!chosen.length) throw new Error('Choose at least one proposal to apply.');
    }
    backend.state.operation = operation({ kind });
    return answer();
  };
  define('improveApply', start('apply'));
  define('improveRestore', start('restore'));
  define('improveAdvance', (input) => {
    const current = backend.state.operation;
    if (!current || current.id !== input.operationId) throw new Error('That operation does not exist.');
    const next = backend.script.length > 1 ? backend.script.shift() : backend.script[0];
    if (!next) throw new Error('The script of the fake is empty.');
    const message = current.kind === 'restore' && next.message ? next.message.replace('The changes were applied', 'The backup was restored') : next.message;
    backend.state.operation = { ...current, ...next, ...(message ? { message } : {}), backupId: current.backupId ?? 'b-before' };
    const finished = backend.state.operation.done;
    if (finished) {
      log(current.kind, backend.state.operation.message, { outcome: backend.state.operation.ok ? 'succeeded' : backend.outcome ?? (next.rolledBack ? 'rolled_back' : 'failed'), backupId: 'b-before' });
    }
    return answer(finished && backend.state.operation.ok ? { review: backend.review ?? REVIEW_AFTER } : {});
  });
  define('improveReload', () => {
    log('reload', 'Reloaded the live model');
    return answer({ review: backend.review ?? REVIEW_AFTER, ...backend.reloadAnswer });
  });
  // Like the server: it reads the reports with the person's own identity, so it cannot answer without the token.
  define('improveReports', (input) => {
    if (typeof input.userToken !== 'string' || !input.userToken) throw new Error('Sign in with Microsoft first.');
    backend.state.reports = structuredClone(backend.found.summary);
    return answer();
  });
  // Like the server: it reads the model with the person's own identity, so it cannot answer without the token.
  define('evalSuggestContext', (input) => {
    if (typeof input.userToken !== 'string' || !input.userToken) throw new Error('Sign in with Microsoft first.');
    return { suggestion: structuredClone(backend.suggestion) };
  });
  return backend;
}

/** The props of the page, wired to a fake backend; `overrides` replaces any of them. */
export function pageProps(backend: Backend, overrides: Partial<PageProps> = {}) {
  let tokens = 0;
  const props = {
    client: { functions: backend.functions, auth: undefined } as unknown as Client,
    run: RUN, sections: SECTIONS, results: [], signedIn: true, accountName: 'Test User', foundryReady: true, shellBusy: false,
    withToken: vi.fn(async <T>(_needs: unknown, work: (userToken: string) => Promise<T>) => work(`test-token-${++tokens}`)),
    applyReviewState: vi.fn(), openFinding: vi.fn(), rerunItems: vi.fn(), goTo: vi.fn(),
    ...overrides,
  } as PageProps & { withToken: ReturnType<typeof vi.fn>; applyReviewState: ReturnType<typeof vi.fn>; openFinding: ReturnType<typeof vi.fn>; rerunItems: ReturnType<typeof vi.fn>; goTo: ReturnType<typeof vi.fn> };
  return props;
}

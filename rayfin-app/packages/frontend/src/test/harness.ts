import { configure, fireEvent, screen } from '@testing-library/react';
import { createElement, useEffect } from 'react';
import { vi } from 'vitest';
import type { AuthSettings, UserAccount } from '@/auth';
import type { PageProps } from '@/page-contracts';
import { PARALLEL_KEY, REUSE_KEY } from '@/review-schedule';
import { TIERS, tierOf, type Approval, type Choice, type DataState, type EvaluationGate, type Finding, type Readiness, type ReviewScope, type Route, type Run, type Section, type SettingKey, type Signoffs, type Tier, type TierSummary } from '@/review-data';

// Role queries over the checklist table are slow in jsdom; the default 1 s wait is too tight when several suites share a busy machine.
configure({ asyncUtilTimeout: 5_000 });

/** Shared doubles for the app specs: the Rayfin functions, the Microsoft sign-in wrapper and a stateful fake backend. */
export const api = {
  getHostedState: { invoke: vi.fn() },
  foundryStatus: { invoke: vi.fn() },
  capacityCheck: { invoke: vi.fn() },
  listWorkspaces: { invoke: vi.fn() },
  listSemanticModels: { invoke: vi.fn() },
  listDataAgents: { invoke: vi.fn() },
  prepareReview: { invoke: vi.fn() },
  reviewState: { invoke: vi.fn() },
  setReviewScope: { invoke: vi.fn() },
  runReviewItems: { invoke: vi.fn() },
  saveReviewFindings: { invoke: vi.fn() },
  summarizeReview: { invoke: vi.fn() },
  itemDetails: { invoke: vi.fn() },
  reviewReport: { invoke: vi.fn() },
  previewReviewFix: { invoke: vi.fn() },
  setItemSignoff: { invoke: vi.fn() },
  setItemDecision: { invoke: vi.fn() },
  approvalState: { invoke: vi.fn() },
  applyCopilotApproval: { invoke: vi.fn() },
  evalAcknowledge: { invoke: vi.fn() },
};
export const getClient = vi.fn();
export const createUserAuth = vi.fn();

export const guid = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
export const portal = (workspaceId: string, kind: 'semanticmodels' | 'dataagents', itemId: string) =>
  `https://app.fabric.microsoft.com/groups/${workspaceId}/${kind}/${itemId}`;

export const SCOPE = 'https://analysis.windows.net/powerbi/api/';
export const authSettings: AuthSettings = {
  clientId: guid(900), tenantId: guid(901), authority: `https://login.microsoftonline.com/${guid(901)}`,
  scopes: [`${SCOPE}Workspace.Read.All`, `${SCOPE}Item.Read.All`, `${SCOPE}SemanticModel.ReadWrite.All`],
  dataAgentScopes: [`${SCOPE}Item.ReadWrite.All`],
  approvalScopes: [`${SCOPE}Dataset.ReadWrite.All`],
};
export const account: UserAccount = { id: 'home-account', name: 'Test User', username: 'test.user@example.com' };

export const workspaces: Choice[] = [
  { id: guid(1), name: 'Finance' }, { id: guid(2), name: 'Marketing' }, { id: guid(3), name: 'Operations' },
];
export const models: Record<string, Choice[]> = {
  [guid(1)]: [{ id: guid(11), name: 'Sales model' }, { id: guid(12), name: 'Budget model' }],
  [guid(2)]: [{ id: guid(13), name: 'Campaign model' }],
  [guid(3)]: [],
};
export const agents: Record<string, Choice[]> = {
  [guid(1)]: [{ id: guid(21), name: 'Sales agent' }],
  [guid(2)]: [],
  [guid(3)]: [{ id: guid(23), name: 'Operations agent' }],
};

// A run restored from an earlier session still carries the portal URL style used before the pickers existed.
export const legacyModelUrl = `https://app.powerbi.com/groups/${guid(1)}/modeling/${guid(2)}`;
export const sections: Section[] = [{
  id: 's1', title: 'Semantic Model Optimization', scope: 'model',
  items: [{ id: 'i01', text: 'Use a star schema', critical: true }],
}];
export const run: Run = { id: 'run-id', displayName: 'Sample model', modelUrl: legacyModelUrl, dataAgentUrl: '', agentModel: 'test-deployment', status: 'ready' };
export const health = { ready: true, model: 'test-deployment', agents: ['model', 'dax', 'prepai', 'summary', 'fix', 'improve', 'questions', 'evaluate'], missing: [], message: '' };
export const finding = (itemId: string, status = 'warn'): Finding => ({
  itemId, status, headline: `Finding for ${itemId}`, evidence: '- Evidence',
  recommendation: '- Review this object.', fixable: true,
});
/** A finding that asks for action, as the server sends it: with its route, and `draftable` for a setting the user configures. */
export const routed = (itemId: string, route: Route, status = 'warn'): Finding => ({
  ...finding(itemId, status), fixable: route === 'agent-editable', route, ...(route === 'user-config' || route === 'desktop-config' || route === 'data-agent' ? { draftable: true } : {}),
});
/** The evaluation gate the server reports: `state` decides the score and whether an acknowledgment is asked for, unless overridden. */
export const evaluation = (state: EvaluationGate['state'], extra: Partial<EvaluationGate> = {}): EvaluationGate => ({
  state, threshold: 0.8, ackRequired: state !== 'ok', acknowledged: false,
  ...(state === 'none' ? {} : { score: state === 'low' ? 0.62 : 0.86, runId: 'eval-run-1', finishedAt: '2026-11-10T09:30:00.000Z' }),
  ...extra,
});

const tierSummary = (tier: Tier, over: Partial<TierSummary> = {}): TierSummary => ({ tier, total: 4, applicable: 4, passed: 4, warned: 0, failed: 0, notAssessed: 0, points: 10, max: 10, ...over });
/** The readiness the server reports: a model that can be enabled with one caveat, unless overridden. */
export const readiness = (over: Partial<Readiness> = {}): Readiness => ({
  verdict: 'conditional', score: 74, band: 'medium',
  tiers: {
    showstopper: tierSummary('showstopper', { total: 2, applicable: 2, passed: 2, points: 45, max: 45 }),
    important: tierSummary('important', { total: 10, applicable: 10, passed: 6, warned: 2, failed: 2, points: 10.5, max: 15 }),
    nice: tierSummary('nice', { total: 8, applicable: 6, passed: 3, warned: 1, failed: 2, points: 2.5, max: 5 }),
  },
  evaluation: { state: 'none', counted: false, points: 0, max: 35 },
  showstoppers: [{ itemId: 'i01', status: 'pass', state: 'passed', why: 'Copilot joins facts to dimensions through the relationships.', gain: 0 }],
  blocking: [], confirmed: [], missing: 0, errored: 0, caveats: ['The model has not been tested with questions yet. Evaluate it to earn up to 35 more points.'],
  ...over,
});

export type Saved = {
  sections: Section[]; run: Run; results: Finding[]; questionsReady: boolean; signoffs: Signoffs; settings: Approval['settings'];
  /** The evaluation gate the approval reports; none when the server does not report one. */
  evaluation?: EvaluationGate;
  /** The readiness the approval reports; none when the server does not report it (the page then falls back to the plain gate, which asks for every item to be marked done). */
  readiness?: Readiness;
  /** The scope the server reports; none for a server that does not (the page then runs every kind of check). */
  scope?: ReviewScope;
  /** Every check of the checklist, those that the scope leaves out too: what `setReviewScope` chooses from. */
  allSections?: Section[];
  /** Whether the model held data when the server last asked; none for a server (or a review) that never asked. */
  dataState?: DataState;
};
const freshSettings = (): Approval['settings'] => ({ approvedForCopilot: { state: 'not_requested' }, copilotMcpAccess: { state: 'not_requested' } });
export const store: { saved: Saved; tokens: number; user?: UserAccount; /** The reviews of other models the fake server offers next to the last one; none unless a spec sets them. */ earlier: Run[] } = {
  saved: { sections, run, results: [], questionsReady: false, signoffs: {}, settings: freshSettings() }, tokens: 0, user: account, earlier: [],
};

/** The same gate the backend computes, so sign-off and approval behaviour in the specs follows the real rules. */
export function gate(saved: Saved): Approval {
  const ids = saved.sections.flatMap((section) => section.items.map((item) => item.id));
  const status = new Map(saved.results.map((result) => [result.itemId, result.status]));
  const done = new Set(Object.entries(saved.signoffs).filter(([, signoff]) => signoff.done).map(([itemId]) => itemId));
  const actionable = ids.filter((id) => ['warn', 'fail', 'manual'].includes(status.get(id) ?? ''));
  const pending = actionable.filter((id) => !done.has(id));
  const unverified = actionable.filter((id) => done.has(id) && ['warn', 'fail'].includes(status.get(id) ?? ''))
    .map((itemId) => ({ itemId, status: status.get(itemId) ?? '', decision: saved.signoffs[itemId].decision }));
  const kept = actionable.filter((id) => done.has(id) && saved.signoffs[id].decision === 'kept').length;
  const notRun = ids.filter((id) => !status.has(id));
  const errors = ids.filter((id) => status.get(id) === 'error');
  const reasons: string[] = [];
  if (notRun.length) reasons.push(`${notRun.length} check${notRun.length === 1 ? ' has' : 's have'} not been run yet.`);
  if (errors.length) reasons.push(`${errors.length} check${errors.length === 1 ? ' could' : 's could'} not finish and must be re-run.`);
  // With a readiness the server only asks for the showstoppers that fail; without one, for every item that needs action.
  if (saved.readiness?.blocking.length) reasons.push(`${saved.readiness.blocking.length} showstopper${saved.readiness.blocking.length === 1 ? ' still fails' : 's still fail'} (${saved.readiness.blocking.join(', ')}). Fix it, or mark it done once you have checked it yourself.`);
  else if (pending.length && !saved.readiness) reasons.push(`${pending.length} item${pending.length === 1 ? ' still needs' : 's still need'} to be marked done.`);
  return {
    ready: !reasons.length, reasons, actionable: actionable.length, done: actionable.length - pending.length, kept, pendingItems: pending, unverified,
    settingsUrl: `https://app.fabric.microsoft.com/groups/${guid(1)}/datasets/${guid(2)}/details?experience=power-bi`,
    copilotSettingsUrl: `https://app.fabric.microsoft.com/groups/${guid(1)}/settings/datasets/${guid(2)}?experience=power-bi`, settings: saved.settings,
    ...(saved.evaluation ? { evaluation: saved.evaluation } : {}),
    ...(saved.readiness ? { readiness: saved.readiness } : {}),
  };
}
export const reviewJson = (saved: Saved) => ({
  sections: saved.sections, run: saved.run, results: saved.results, questionsReady: saved.questionsReady, signoffs: saved.signoffs, approval: gate(saved),
  ...(saved.scope ? { scope: saved.scope } : {}),
  ...(saved.dataState ? { dataState: saved.dataState } : {}),
});
/** Sets what the fake backend returns, replacing `saved` so each test starts from its own copy. */
export function seed(update: Partial<Saved> = {}) {
  store.saved = { sections, run: { ...run }, results: [], questionsReady: false, signoffs: {}, settings: freshSettings(), ...update };
}

export const userAuth = {
  restore: vi.fn(), signIn: vi.fn(), account: vi.fn(), getToken: vi.fn(),
};

/** The props the shell last handed to each page it hosts, so that a spec can call the shell back the way a page does. */
export const pages: { improve?: PageProps; evaluate?: PageProps } = {};

function pageDouble(name: 'Improve' | 'Evaluate', slot: 'improve' | 'evaluate') {
  return function PageDouble(props: PageProps) {
    useEffect(() => { pages[slot] = props; });
    return createElement('section', { 'aria-label': `${name} page` },
      createElement('p', null, `${name} page of ${props.run.displayName}`),
      createElement('p', null, `${props.results.length} findings, shell busy: ${props.shellBusy}, signed in: ${props.signedIn} as ${props.accountName}`),
      createElement('button', { type: 'button', onClick: () => props.goTo('review') }, `${name}: back to Review`));
  };
}
/** Stand-ins for `@/ImprovePage` and `@/EvaluatePage`: `vi.mock('@/ImprovePage', async () => ({ default: (await import('@/test/harness')).ImprovePageDouble }))`. */
export const ImprovePageDouble = pageDouble('Improve', 'improve');
export const EvaluatePageDouble = pageDouble('Evaluate', 'evaluate');

/** Tokens requested for anything except listing workspaces, which the pickers do as soon as a user is signed in. */
export const tokensBeyondLists = () => userAuth.getToken.mock.calls.length - api.listWorkspaces.invoke.mock.calls.length;

/** The app opens on the pickers; this opens the review the backend offers for resuming, as a user does with one click. */
export async function resumeLastReview() {
  fireEvent.click(await screen.findByRole('button', { name: 'Resume last review' }));
}

/** Chooses an entry of a workspace or model list by its id, the way a click on its row does. */
export function pick(list: HTMLElement, id: string) {
  const option = list.querySelector<HTMLElement>(`[data-value="${id}"]`);
  if (!option) throw new Error(`The list has no entry ${id}.`);
  fireEvent.click(option);
}

/** The lists are listboxes rather than form controls, so they report "disabled" through aria-disabled. */
export const listDisabled = (list: HTMLElement) => list.getAttribute('aria-disabled') === 'true';

/** Picks a workspace and a semantic model in the pickers, waiting for each list to load. */
export async function chooseModel(workspaceId = guid(1), modelId = guid(11)) {
  pick(await screen.findByRole('listbox', { name: 'Workspace' }), workspaceId);
  pick(await screen.findByRole('listbox', { name: 'Semantic model' }), modelId);
}

export async function loadChosenModel(workspaceId = guid(1), modelId = guid(11)) {
  await chooseModel(workspaceId, modelId);
  fireEvent.click(screen.getByRole('button', { name: 'Load model' }));
  await screen.findByText('Loaded model');
}

/** Resets every double to its default behaviour: a signed-in user, a configured deployment and a saved, unrun review. */
export function resetHarness() {
  vi.resetAllMocks();
  store.tokens = 0;
  store.user = account;
  store.earlier = [];
  pages.improve = undefined;
  pages.evaluate = undefined;
  // The specs that were written for a review that runs one step after another keep running that way; the ones about steps at the same time choose it themselves.
  localStorage.setItem(PARALLEL_KEY, '1');
  localStorage.removeItem(REUSE_KEY);
  seed();
  getClient.mockResolvedValue({ functions: api });
  createUserAuth.mockReturnValue(userAuth);
  userAuth.restore.mockImplementation(async () => store.user);
  // Signing in sends the page to Microsoft, so the call never returns normally: it only rejects when the page could not leave.
  userAuth.signIn.mockImplementation(() => new Promise<never>(() => undefined));
  userAuth.account.mockImplementation(() => store.user);
  userAuth.getToken.mockImplementation(async () => `test-token-${++store.tokens}`);

  api.getHostedState.invoke.mockImplementation(async () => ({ sections: store.saved.sections, run: store.saved.run, earlier: store.earlier, owner: 'owner', auth: authSettings }));
  api.foundryStatus.invoke.mockResolvedValue(health);
  // The capacity answers at once unless a test says otherwise.
  api.capacityCheck.invoke.mockResolvedValue({ state: 'ok', ms: 400 });
  api.listWorkspaces.invoke.mockImplementation(async () => ({ items: workspaces, truncated: false }));
  api.listSemanticModels.invoke.mockImplementation(async ({ workspaceId }: { workspaceId: string }) => ({ items: models[workspaceId] ?? [], truncated: false }));
  api.listDataAgents.invoke.mockImplementation(async ({ workspaceId }: { workspaceId: string }) => ({ items: agents[workspaceId] ?? [], truncated: false }));
  api.prepareReview.invoke.mockImplementation(async ({ modelUrl, dataAgentUrl }: { modelUrl: string; dataAgentUrl: string }) => {
    seed({ run: { ...run, modelUrl, dataAgentUrl, displayName: 'Loaded model' } });
    return reviewJson(store.saved);
  });
  api.reviewState.invoke.mockImplementation(async () => reviewJson(store.saved));
  // The kinds of check that are named are run, and the showstoppers always are; what is left out is counted, as the server does.
  api.setReviewScope.invoke.mockImplementation(async ({ scope }: { scope: string }) => {
    const named = scope.split(',').filter(Boolean);
    const tiers = TIERS.filter((tier) => tier === 'showstopper' || named.includes(tier));
    const all = store.saved.allSections ?? store.saved.sections;
    const sections = all.map((section) => ({ ...section, items: section.items.filter((item) => tiers.includes(tierOf(item))) })).filter((section) => section.items.length > 0);
    const kept = new Set(sections.flatMap((section) => section.items.map((item) => item.id)));
    const skipped: Partial<Record<Tier, number>> = {};
    for (const item of all.flatMap((section) => section.items)) if (!kept.has(item.id)) skipped[tierOf(item)] = (skipped[tierOf(item)] ?? 0) + 1;
    store.saved = { ...store.saved, allSections: all, sections, scope: { tiers, skipped }, results: store.saved.results.filter((result) => kept.has(result.itemId)) };
    return reviewJson(store.saved);
  });
  api.runReviewItems.invoke.mockImplementation(async ({ itemIds }: { itemIds: string[] }) => {
    const updated = new Map(store.saved.results.map((result) => [result.itemId, result]));
    for (const id of itemIds) updated.set(id, finding(id));
    store.saved = {
      ...store.saved, run: { ...store.saved.run, status: 'partial' }, results: [...updated.values()],
      questionsReady: store.saved.questionsReady || itemIds.includes('i70'),
    };
    return reviewJson(store.saved);
  });
  api.summarizeReview.invoke.mockImplementation(async () => {
    store.saved = { ...store.saved, run: { ...store.saved.run, status: 'complete' } };
    return '### Verdict\nOne improvement needed.';
  });
  api.itemDetails.invoke.mockResolvedValue('<p>Finding evidence</p>');
  api.reviewReport.invoke.mockResolvedValue({ html: '<h1>Report</h1>', markdown: '# Report\nEvidence' });
  api.setItemSignoff.invoke.mockImplementation(async ({ itemId, done }: { itemId: string; done: boolean }) => {
    store.saved = { ...store.saved, signoffs: { ...store.saved.signoffs, [itemId]: { done, decision: 'done', updatedAt: '2026-10-31T12:00:00.000Z' } } };
    return { signoffs: store.saved.signoffs, approval: gate(store.saved) };
  });
  api.setItemDecision.invoke.mockImplementation(async ({ itemId, decision }: { itemId: string; decision: 'done' | 'kept' | 'none' }) => {
    const kept = decision === 'kept' ? 'kept' : 'done';
    store.saved = { ...store.saved, signoffs: { ...store.saved.signoffs, [itemId]: { done: decision !== 'none', decision: kept, updatedAt: '2026-10-31T12:00:00.000Z' } } };
    return { signoffs: store.saved.signoffs, approval: gate(store.saved) };
  });
  api.applyCopilotApproval.invoke.mockImplementation(async ({ setting, method }: { setting: SettingKey; method: string }) => {
    const viaApi = method === 'api';
    store.saved = {
      ...store.saved,
      settings: {
        ...store.saved.settings,
        [setting]: { state: viaApi ? 'requested' : 'attested', method: viaApi ? 'api' : 'manual', at: '2026-10-31T12:30:00.000Z' },
      },
    };
    return { approval: gate(store.saved) };
  });
  // `approvalState` returns the approval itself, as the server does; accepting an evaluation records it for the gate that is saved.
  api.approvalState.invoke.mockImplementation(async () => gate(store.saved));
  api.evalAcknowledge.invoke.mockImplementation(async () => {
    const current = store.saved.evaluation;
    if (!current) throw new Error('There is no evaluation to accept.');
    store.saved = { ...store.saved, evaluation: { ...current, acknowledged: true } };
    return { gate: store.saved.evaluation };
  });
}

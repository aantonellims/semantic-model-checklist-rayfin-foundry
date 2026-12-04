import { join } from 'node:path';
import { loadChecklist } from './core/checklist.js';
import { HEAVY_ITEMS } from './foundryGuidance.js';
import type { Item, Section } from './engine.js';
import { recommendedWhy, tierOf, TIERS, type Tier } from './readiness.js';
import { resourceDir } from './resources.js';
import { withRetry } from './resilience.js';
import type { StoreContext } from './store.js';

/**
 * A few rows of the published checklist tell a person to open a notebook, use a desktop tool or download a log. In this edition an agent
 * executes every row, so these say what the agent does. One more says how this edition grades it: a star schema is only strongly recommended
 * (see readiness.ts), so its row says what makes it fail. A row is reworded only while its published text still matches, so a checklist
 * update that moves the ids can never put the wrong wording on another row.
 */
export const AGENT_WORDING: readonly { id: string; published: RegExp; text: string }[] = [
  {
    id: 'i01', published: /^\W*Use star schema with clear fact and dimension tables \(avoid flat, denormalized, or pivoted data structures\)\s*$/i,
    text: 'Use star schema with clear fact and dimension tables (avoid flat, denormalized, or pivoted data structures). Not a strict requirement: a model that answers correctly is a warning at most, and this check fails only when relationships give wrong or missing answers',
  },
  { id: 'i02', published: /Best Practice Analyzer in a Fabric notebook/i, text: 'Assess the model against Best Practice Analyzer rules (run by the agent on live queries, no notebook needed)' },
  { id: 'i03', published: /Memory Analyzer in a Fabric notebook/i, text: 'Analyze model size and memory as the Semantic Model Memory Analyzer does (run by the agent on live storage metadata)' },
  { id: 'i07', published: /^\W*Use Performance Analyzer to test query performance/i, text: 'Test query performance of the measures in the AI data schema (the agent times them, as Performance Analyzer would)' },
  { id: 'i51', published: /Data Agent Python SDK for automated evaluation/i, text: 'Evaluate the Data Agent against ground truth (the agent runs the few-shot examples itself; the Python SDK is not used)' },
  { id: 'i52', published: /download and review the diagnostics logs/i, text: 'Debug failing or wrong Data Agent answers (the agent reproduces them; the diagnostics logs are not available to this app)' },
];

/** The warning sign that the checklist source puts in front of the text of a critical row (the other one marks "do not"). */
const WARNING_SIGN = /^(?:\s|\u26A0\uFE0F?|\u{1F6AB})+/u;

export const withAgentWording = (item: Item): Item => {
  const wording = AGENT_WORDING.find((candidate) => candidate.id === item.id && candidate.published.test(item.text));
  if (!wording) return item;
  // The checklist marks critical rows with a warning sign in front of the text; it stays where it was.
  const marker = WARNING_SIGN.exec(item.text)?.[0] ?? '';
  return { ...item, text: `${marker}${wording.text}` };
};

export const checklist = (): Section[] => {
  const dir = resourceDir();
  const sections = loadChecklist(join(dir, 'checklist.md'), join(dir, 'checklist-extra.md')) as Section[];
  // The app sizes its backend steps from this flag, so the knowledge of which checks are expensive stays next to their guidance.
  return sections.map((section) => ({
    ...section,
    items: section.items.map((item) => {
      const worded = withAgentWording(HEAVY_ITEMS.has(item.id) ? { ...item, heavy: true } : item);
      const tier = tierOf(worded);
      const critical = tier === 'showstopper';
      const recommended = recommendedWhy(worded);
      // From here on `critical` says "showstopper" (the plan, the prompts and the reports read it), so a row that the checklist marks critical and this
      // edition only recommends loses its warning sign, and the checklist's own marks decide nothing else than the rows this edition left alone.
      const text = worded.critical && !critical ? worded.text.replace(WARNING_SIGN, '') : worded.text;
      return { ...worded, text, critical, tier, ...(recommended ? { recommended } : {}) };
    }),
  }));
};
/** Data Agent checks are only in scope when the review was started with a Data Agent. */
const withoutDataAgent = (url: string) => checklist().filter((section) => section.scope !== 'dataagent' || !!url);

/**
 * The kinds of check a review can leave out. A showstopper decides whether the model can be enabled for Copilot, so it is never left out: the other two kinds
 * (see readiness.ts) are the ones a person may skip to get the review sooner.
 */
export const SKIPPABLE_TIERS: readonly Tier[] = ['important', 'nice'];

/**
 * The kinds of check a review runs, from what its run stores (the list of kinds, as `scopeText` writes it). A review that stores nothing runs every kind, and
 * the showstoppers are always run, whatever is stored.
 */
export function scopeTiers(stored: unknown): Set<Tier> {
  const named = typeof stored === 'string' && stored.trim() ? new Set(stored.split(',').map((part) => part.trim())) : undefined;
  return new Set(TIERS.filter((tier) => tier === 'showstopper' || !named || named.has(tier)));
}

/** What a run stores for a scope: nothing when every kind is run, otherwise the kinds that are, in the order of `TIERS`. */
export const scopeText = (tiers: ReadonlySet<Tier>): string => (TIERS.every((tier) => tiers.has(tier)) ? '' : TIERS.filter((tier) => tiers.has(tier)).join(','));

/** The checks that are in scope for a review: those of the Data Agent only when it was started with one, and those of the kinds that the review runs. */
export function scoped(url: string, scope?: unknown): Section[] {
  const sections = withoutDataAgent(url);
  const tiers = scopeTiers(scope);
  if (tiers.size === TIERS.length) return sections;
  return sections.map((section) => ({ ...section, items: section.items.filter((item) => tiers.has(tierOf(item))) })).filter((section) => section.items.length > 0);
}

/** How many checks of each kind the review leaves out (what is in scope without the scope, less what is in scope with it). */
export function skippedCounts(url: string, scope?: unknown): Partial<Record<Tier, number>> {
  const tiers = scopeTiers(scope);
  if (tiers.size === TIERS.length) return {};
  const counts: Partial<Record<Tier, number>> = {};
  for (const item of withoutDataAgent(url).flatMap((section) => section.items)) {
    const tier = tierOf(item);
    if (!tiers.has(tier)) counts[tier] = (counts[tier] ?? 0) + 1;
  }
  return counts;
}

export async function loadRun(ctx: StoreContext, id: string) {
  // Rayfin 1.36.2 findById() selects only the primary key, so fields are always selected explicitly.
  const rows = await withRetry('load the review', () => ctx.getDataClient().ReviewRun.select([
    'id', 'modelUrl', 'dataAgentUrl', 'agentModel', 'displayName', 'status', 'createdAt', 'scope',
  ]).where({ id: { eq: id } }).first(1).execute());
  const run = rows[0];
  if (!run || ['preparing', 'error'].includes(run.status)) throw new Error('Load the semantic model successfully before running checks.');
  return run;
}

export async function findings(ctx: StoreContext, runId: string) {
  return await withRetry('read the findings', () => ctx.getDataClient().ReviewFinding.select([
    'id', 'runId', 'itemId', 'status', 'headline', 'evidence', 'recommendation', 'progress', 'fixable', 'updatedAt',
  ]).where({ runId: { eq: runId } }).first(100).execute());
}

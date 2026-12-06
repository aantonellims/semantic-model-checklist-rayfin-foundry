import type { AuthSettings } from '@/auth';
import { CAPACITY_LIMIT_TEXT, isCapacityLimit } from '@/capacity';
import { isSessionLost, SESSION_ENDED } from '@/session-recovery';

/** Where the change a finding asks for has to be made, which decides who can make it. */
export const ROUTES = ['agent-editable', 'user-config', 'desktop-config', 'data-agent', 'service-only', 'process'] as const;
export type Route = (typeof ROUTES)[number];
export const isRoute = (value: unknown): value is Route => typeof value === 'string' && (ROUTES as readonly string[]).includes(value);

export type Item = { id: string; text: string; critical: boolean; /** How much the check weighs on enabling the model for Copilot (the server says; older replies leave it to the critical mark). */ tier?: Tier; /** Why this important check is strongly recommended, when it is: it never stops the final approval. */ recommended?: string; /** Runs live queries, so it needs a backend step of its own. */ heavy?: boolean };
export type Section = { id: string; title: string; scope: string; items: Item[] };
export type Finding = {
  itemId: string; status: string; headline: string; evidence: string; recommendation: string; fixable: boolean;
  /** When the server last saved this verdict: a changed stamp is how the page tells that a step wrote it, whatever the verdict was before. */
  updatedAt?: string;
  /** Who can make the change this finding asks for. Only findings that ask for action have one. */
  route?: Route;
  /** A paste-ready draft can be prepared for it: a setting the user configures, not an edit of the model definition. */
  draftable?: boolean;
  /** What a warning or a failure counted as already in place (the server works out the percent and what it earns, see functions/src/progress.ts). Absent when nothing was counted. */
  progress?: Progress;
};
/** "tables 12 of 13": one thing that was counted. */
export type ProgressPart = { what: string; done: number; of: number };
/** How far along a check is: the parts, the whole percent in place, and the percent of the check's points that it earns. */
export type Progress = { parts: ProgressPart[]; percent: number; earns: number };
/** "tables 12 of 13, columns 81 of 83": what was counted, in the words the server recorded. */
export const describeProgress = (progress: Progress) => progress.parts.map((part) => `${part.what} ${part.done} of ${part.of}`).join(', ');
/**
 * Why a check earns another share than what is in place, in words (the server says the same in the details of a finding): a warning keeps at least half
 * of its points and earns 95 % at most, a failure earns 45 % at most. Empty when it earns what is in place.
 */
export function earnsReason(progress: Pick<Progress, 'percent' | 'earns'>): string {
  if (progress.earns > progress.percent) return ': a warning keeps at least half of them';
  if (progress.earns < progress.percent) return progress.earns === 95 ? ': a warning earns 95 % of them at most' : ': a failure earns 45 % of them at most';
  return '';
}
export type Run = { id: string; displayName: string; modelUrl: string; dataAgentUrl: string; agentModel: string; status: string; createdAt?: string };
/** `build` is the commit the functions were built from; the page compares it with its own build. */
export type FoundryHealth = { ready: boolean; model: string; agents: string[]; missing: string[]; message: string; build?: { commit: string; time: string } };

/**
 * Which version of the app is running, in the words of the header: the commit the page was built from, and the commit of the functions when they report
 * another one (a deployment that went through in part).
 */
export function versionLine(page: { commit: string }, functions?: { commit: string }): string {
  const other = functions?.commit && functions.commit !== page.commit ? ` · functions ${functions.commit}` : '';
  return `Version ${page.commit}${other}`;
}
/** Paste-ready text for a setting the user configures (AI instructions, a Data Agent's instructions...), and where it goes. */
export type Draft = { target: string; title: string; text: string; steps: string[]; warnings: string[] };
/** A fix preview: a diff on a copy of the model, or (when `draft` is set) text to paste, which has no diff, patch or ZIP. */
export type Fix = { summary: string; warnings: string[]; noFix: string; html: string; draft?: Draft; proposalId?: string; reused?: boolean; risk?: string; grounding?: Grounding };

/** Whether the model held data when the app last asked (see dataState.ts on the server): `unprocessed` and `empty` mean that it held none. `facts` names the fact tables of a model whose other tables hold rows. */
export type DataState = { state: 'ok' | 'unprocessed' | 'empty' | 'unknown'; table?: string; facts?: string; checkedAt: string };

/** The data state of a review, or undefined when the server sent none or one that cannot be read: the page then says nothing about it. */
export function dataStateFrom(value: unknown): DataState | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const entry = value as Record<string, unknown>;
  const state = entry.state;
  if ((state !== 'ok' && state !== 'unprocessed' && state !== 'empty' && state !== 'unknown') || typeof entry.checkedAt !== 'string') return undefined;
  const facts = state === 'empty' && typeof entry.detail === 'string' ? /^The fact tables hold no rows: (.+)$/.exec(entry.detail.trim())?.[1] : undefined;
  return {
    state, checkedAt: entry.checkedAt,
    ...(typeof entry.table === 'string' && entry.table.trim() ? { table: entry.table.trim().slice(0, 120) } : {}),
    ...(facts ? { facts: facts.slice(0, 200) } : {}),
  };
}

/** Whether a data state says that the model holds no data, so that the checks that judge its values, and an evaluation, cannot run. */
export const holdsNoData = (state: DataState | undefined): boolean => state?.state === 'unprocessed' || state?.state === 'empty';
/** The headline the server gives a check that judges values and was not run because the model held no data (`noDataVerdict` in dataState.ts). */
export const NO_DATA_HEADLINE = 'Not run: the model holds no data yet.';
/** Whether a result is a check that was not run because the model held no data: it needs a refresh, not a retry of a failure. */
export const notRunForNoData = (result: { status: string; headline: string }): boolean => result.status === 'error' && result.headline.startsWith(NO_DATA_HEADLINE);
/** How a proposal answers the check it was made for: why it counts as a fix, and what it does not do (empty when there is nothing to say). */
export type Grounding = { fixes: string; limit: string };

/**
 * What the person decided about a finding that asks for action: "done" (fixed, or checked) or "kept" (reviewed, and the model stays as it is).
 * Either way the check counts as handled in the score (see functions/src/readiness.ts).
 */
export type Decision = 'done' | 'kept';
/** `decision` says what `done` means; a tick saved before decisions existed meant "done". */
export type Signoff = { done: boolean; updatedAt: string; decision: Decision };
export type Signoffs = Record<string, Signoff>;
export type SettingKey = 'approvedForCopilot' | 'copilotMcpAccess';
export type SettingState = { state: 'not_requested' | 'requested' | 'attested' | 'failed'; method?: 'api' | 'manual'; at?: string; message?: string };
export const EVALUATION_STATES = ['none', 'stale', 'low', 'ok'] as const;
/** none: never evaluated; stale: the model changed since the latest evaluation; low: below the threshold; ok. */
export type EvaluationState = (typeof EVALUATION_STATES)[number];
export type EvaluationGate = {
  state: EvaluationState; score?: number; threshold: number; runId?: string; finishedAt?: string;
  /** True unless the state is ok. */
  ackRequired: boolean;
  /** The user accepted this exact situation (this evaluation and this state). */
  acknowledged: boolean;
};
/** How much a check weighs on enabling the model for Copilot: only a showstopper that fails stops the final approval. */
export const TIERS = ['showstopper', 'important', 'nice'] as const;
export type Tier = (typeof TIERS)[number];
export const TIER_LABELS: Record<Tier, string> = { showstopper: 'Showstopper', important: 'Important', nice: 'Nice to have' };
export const tierOf = (item: { critical: boolean; tier?: Tier }): Tier => item.tier ?? (item.critical ? 'showstopper' : 'important');

export const READINESS_VERDICTS = ['incomplete', 'blocked', 'conditional', 'ready'] as const;
export type ReadinessVerdict = (typeof READINESS_VERDICTS)[number];
export const READINESS_BANDS = ['high', 'medium', 'low'] as const;
export type ReadinessBand = (typeof READINESS_BANDS)[number];
export const SHOWSTOPPER_STATES = ['passed', 'not_applicable', 'warning', 'failing', 'confirmed', 'not_assessed'] as const;
export type ShowstopperState = (typeof SHOWSTOPPER_STATES)[number];
/** The verdict in a few words, as the card and the final approval say it (the report says the same). */
export const READINESS_TITLES: Record<ReadinessVerdict, string> = {
  ready: 'Ready to enable', conditional: 'Can be enabled, with caveats', blocked: 'Not ready yet', incomplete: 'Finish the review',
};
/** What a blocked model whose evaluation is good, with few showstoppers left, is called: it still has to put them right, and it is not far from there. */
export const CLOSE_TITLE = 'Almost ready';
export const readinessTitle = (readiness: Pick<Readiness, 'verdict' | 'close'>): string => (readiness.close ? CLOSE_TITLE : READINESS_TITLES[readiness.verdict]);
/** `gain` is what the check would add to the score, in points, if it passed. `decision` is there when the person decided about a showstopper that still warns or fails. */
export type ShowstopperEntry = { itemId: string; status: string; state: ShowstopperState; why: string; gain: number; decision?: Decision };
/**
 * What a check weighs in the score, on its scale and with one decimal: its whole share, what its result costs, what is still to earn after a decision.
 * `share` and `earns` are the same share and what it earns now, unrounded, so that the checks of a category add up to what the checks earn (absent from a
 * readiness saved before them).
 */
export type CheckImpact = { weight: number; cost: number; gain: number; share?: number; earns?: number };
/**
 * The checks of a section from the one that costs the score most to the one that costs it least (what their results cost, before any decision, so that a
 * decision never moves a row), then by what they weigh, and in the order of the checklist when they weigh the same. Without the readiness, the checklist order.
 */
export function byImpact(items: readonly Item[], impact?: Readonly<Record<string, CheckImpact>>): Item[] {
  if (!impact) return [...items];
  const of = (item: Item) => impact[item.id] ?? { weight: 0, cost: 0, gain: 0 };
  return items.map((item, index) => ({ item, index })).sort((a, b) => of(b.item).cost - of(a.item).cost || of(b.item).weight - of(a.item).weight || a.index - b.index)
    .map(({ item }) => item);
}

/** A score as it is shown: "38" when it is whole, "38.3" otherwise. */
export const scoreText = (value: number): string => (Number.isInteger(value) ? String(value) : value.toFixed(1));
export type TierSummary = {
  tier: Tier; total: number; applicable: number; passed: number; warned: number; failed: number; notAssessed: number; points: number; max: number;
  /** Only when some warnings or failures counted what is already in place: how many did, and how far along they are on average, in whole percent. */
  counted?: number; inPlace?: number;
  /** Only when the review left checks of this kind out by choice: how many. A kind that was left out entirely has no checks and is worth no points. */
  skipped?: number;
};
/** Which kinds of check a review runs, and how many checks of each kind it leaves out (the showstoppers always run). */
export type ReviewScope = { tiers: Tier[]; skipped: Partial<Record<Tier, number>> };
export const EVERY_KIND: ReviewScope = { tiers: [...TIERS], skipped: {} };
/**
 * The score was held at `at` instead of the points that were earned, which keeps it out of the high band and no lower: a showstopper stops the approval,
 * only the person's word clears one, or the last evaluation is below its threshold.
 */
export type ScoreCap = { at: number; reason: 'blocked' | 'confirmed' | 'evaluation' };
const CAP_REASONS = ['blocked', 'confirmed', 'evaluation'] as const;
/**
 * Whether the model can be enabled for Copilot and how much confidence the checks and the evaluation give: the server works it out (functions/src/readiness.ts),
 * so that the page and the final approval cannot disagree. The score has 100 points: the checks earn up to 50 (30 showstoppers, 15 important, 5 nice to have), the evaluation the other 50.
 */
export type Readiness = {
  verdict: ReadinessVerdict; score: number; band: ReadinessBand;
  /** The score with one decimal (38.3 of 50), which the page shows; absent from an older server, and the page then shows `score`. */
  exact?: number;
  /** Only when true: no evaluation counts yet, so the score is what the checks earned out of `checksMax`, and the band judges it against that. */
  checksOnly?: true; checksMax?: number;
  cap?: ScoreCap;
  /** The points earned with one decimal, on the scale of the score: what the checks and the evaluation earned underneath a cap. Absent from an older server. */
  earned?: number;
  /** Only once the review has been complete: when it first was, and the checks whose result gained or lost points since, the largest first. */
  since?: string;
  gains?: { itemId: string; points: number }[];
  /** Only while a showstopper stops the approval: the score once those showstoppers pass and nothing else changes. */
  potential?: number;
  /** Only when true: the model is blocked, yet its evaluation shows that it answers well and few showstoppers stand in the way. */
  close?: true;
  tiers: Record<Tier, TierSummary>;
  evaluation: { state: EvaluationState; score?: number; counted: boolean; points: number; max: number };
  showstoppers: ShowstopperEntry[];
  /** Showstoppers that fail and were not marked done: they stop the approval. */
  blocking: string[];
  /** Showstoppers that still fail and count as cleared only because the person marked them done or kept them as they are. */
  confirmed: string[];
  /** Only when the person decided about findings that still ask for action: how many were marked done or kept as they are, and the points that adds to the score. */
  decisions?: { done: number; kept: number; points: number };
  /**
   * What each check that applies weighs in the score (functions/src/readiness.ts, `CheckImpact`): `weight` its whole share, `cost` what its result costs on the
   * evidence alone, `gain` what is still to earn once the person's decision counts. Absent from an older server.
   */
  impact?: Record<string, CheckImpact>;
  missing: number; errored: number;
  caveats: string[];
};
export type Approval = {
  /** `done` counts the actionable items the person handled (marked done or kept as they are); `kept` the ones kept as they are. */
  ready: boolean; reasons: string[]; actionable: number; done: number; kept: number; pendingItems: string[];
  unverified: { itemId: string; status: string; decision: Decision }[];
  /** The model's page in the portal, where "Prep data for AI" opens from. */
  settingsUrl: string;
  /** The model's settings page in the portal, where "Approved for Copilot" and "Copilot and Microsoft's MCP tools" are. */
  copilotSettingsUrl: string;
  settings: Record<SettingKey, SettingState>;
  /** Absent when the server does not report an evaluation: nothing then asks for an acknowledgment. */
  evaluation?: EvaluationGate;
  /** Absent when the server does not report it (an older deployment): the page then falls back to the plain gate. */
  readiness?: Readiness;
};
export type Choice = { id: string; name: string };
export type Listing = { items: Choice[]; truncated: boolean };

export const STATUSES = ['pass', 'warn', 'fail', 'manual', 'not_applicable', 'error'];
/** Findings that ask the person to act, so they can be marked done. */
export const ACTIONABLE = ['warn', 'fail', 'manual'];
/** A critical check is shown with a badge, so the warning sign the checklist source puts in front of its text is dropped. */
export const checkTitle = (text: string) => text.replace(/^(?:\s|\u26A0\uFE0F?)+/u, '');

/**
 * A verdict that stays although the latest run of its check did not finish starts its evidence with this note (the server writes it: RERUN_FAILED_MARK in
 * the functions' verdicts.ts). The page tells such a verdict by the note, so it never depends on having seen the step that failed.
 */
export const RERUN_FAILED_MARK = '- **Re-run did not finish';
/** The check keeps the result of an earlier run on this model, because the run that was meant to replace it did not finish. */
export const keptAfterFailedRerun = (finding: Finding) => finding.status !== 'error' && finding.evidence.startsWith(RERUN_FAILED_MARK);
/** The latest run of the check did not finish: it has no result at all, or only the one of an earlier run. */
export const lastRunFailed = (finding: Finding) => finding.status === 'error' || keptAfterFailedRerun(finding);
/** The checks that cannot run before the validation questions (i70) exist. */
export const NEEDS_QUESTIONS = /^i7[1-5]$/;

export function functionOutput(value: unknown): unknown {
  // Rayfin 1.36.2 decodes JSON-string outputs on the deployed transport.
  return typeof value === 'string' ? JSON.parse(value) : value;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
export function object(value: unknown): Record<string, unknown> {
  if (!isObject(value)) throw new Error('The server returned an invalid response.');
  return value;
}
export function string(value: unknown): string {
  if (typeof value !== 'string') throw new Error('The server returned an invalid text field.');
  return value;
}
export function array(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error('The server returned an invalid collection.');
  return value;
}
function count(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) throw new Error('The server returned an invalid count.');
  return value;
}
// The Rayfin client puts the class name of an error a function chose to show in front of its text; the user does not need it. Fabric's own words for a capacity
// that is over its limits are replaced by the app's, which say what to do about it (a text that already has them is left as it is).
export function message(error: unknown): string {
  if (isSessionLost(error)) return SESSION_ENDED;
  const text = error instanceof Error ? error.message.replace(/^UserThrown:\s*/, '') : 'Unexpected operation failure.';
  return isCapacityLimit(text) && !text.includes(CAPACITY_LIMIT_TEXT) ? CAPACITY_LIMIT_TEXT : text;
}

export function sectionsFrom(value: unknown): Section[] {
  return array(value).map((entry) => {
    const section = object(entry);
    return {
      id: string(section.id), title: string(section.title), scope: string(section.scope),
      items: array(section.items).map((entry) => {
        const item = object(entry);
        return {
          id: string(item.id), text: string(item.text), critical: item.critical === true, ...(isTier(item.tier) ? { tier: item.tier } : {}),
          ...(typeof item.recommended === 'string' && item.recommended ? { recommended: item.recommended.slice(0, 500) } : {}), ...(item.heavy === true ? { heavy: true } : {}),
        };
      }),
    };
  });
}
function isTier(value: unknown): value is Tier {
  return typeof value === 'string' && (TIERS as readonly string[]).includes(value);
}
/** Cheap checks share a backend step in groups of `size`; each check that runs live queries gets a step to itself, after them. */
export function planBatches(items: Item[], size: number): Item[][] {
  const batches: Item[][] = [];
  const light = items.filter((item) => !item.heavy);
  for (let offset = 0; offset < light.length; offset += size) batches.push(light.slice(offset, offset + size));
  for (const item of items.filter((candidate) => candidate.heavy)) batches.push([item]);
  return batches;
}

/**
 * The backend steps a run takes within one section, in order: the validation questions (i70) first and alone; then, when the run is a retry that the
 * person asked for or holds nothing but checks that failed before, those checks one per step (sharing a step is what starved them); then every
 * other check in shared steps. `alone` names the checks that got a step to themselves for that reason: they are not retried again on their own.
 */
export function planSection(items: Item[], options: { failedBefore: (itemId: string) => boolean; retrying: boolean; onlyFailed: boolean; size?: number }): { batches: Item[][]; alone: Set<string> } {
  const preparation = items.filter((item) => item.id === 'i70');
  const rest = items.filter((item) => item.id !== 'i70');
  const alone = new Set(options.retrying || options.onlyFailed ? rest.filter((item) => options.failedBefore(item.id)).map((item) => item.id) : []);
  return {
    batches: [
      ...(preparation.length ? [preparation] : []),
      ...planBatches(rest.filter((item) => alone.has(item.id)), 1),
      ...planBatches(rest.filter((item) => !alone.has(item.id)), options.size ?? 3),
    ],
    alone,
  };
}
/** What a finding counted as already in place. It only decorates the verdict, so anything that does not read as expected is left out instead of stopping the page. */
function progressFrom(value: unknown): Progress | undefined {
  if (!isObject(value) || !Array.isArray(value.parts) || value.parts.length < 1 || value.parts.length > 4) return undefined;
  const parts: ProgressPart[] = [];
  for (const entry of value.parts) {
    if (!isObject(entry) || typeof entry.what !== 'string' || !entry.what || !Number.isInteger(entry.done) || !Number.isInteger(entry.of)) return undefined;
    const done = entry.done as number;
    const of = entry.of as number;
    if (done < 0 || of < 1 || done > of) return undefined;
    parts.push({ what: entry.what, done, of });
  }
  const percent = value.percent;
  const earns = value.earns;
  if (typeof percent !== 'number' || typeof earns !== 'number' || !(percent >= 0 && percent <= 100) || !(earns >= 0 && earns <= 100)) return undefined;
  return { parts, percent: Math.round(percent), earns: Math.round(earns) };
}
export function findingsFrom(value: unknown): Finding[] {
  return array(value).map((entry) => {
    const item = object(entry);
    if (!STATUSES.includes(string(item.status))) {
      throw new Error('The server returned an invalid finding status.');
    }
    if (item.route !== undefined && item.route !== null && !isRoute(item.route)) {
      throw new Error('The server returned an invalid finding route.');
    }
    const progress = progressFrom(item.progress);
    return {
      itemId: string(item.itemId), status: string(item.status), headline: string(item.headline),
      evidence: string(item.evidence), recommendation: string(item.recommendation), fixable: item.fixable === true,
      ...(typeof item.updatedAt === 'string' && item.updatedAt ? { updatedAt: item.updatedAt } : {}),
      ...(isRoute(item.route) ? { route: item.route } : {}),
      ...(item.draftable === true ? { draftable: true } : {}),
      ...(progress ? { progress } : {}),
    };
  });
}
export function validateResults(value: unknown, currentSections: Section[]) {
  const next = findingsFrom(value);
  const ids = new Set(currentSections.flatMap((section) => section.items.map((item) => item.id)));
  if (new Set(next.map((finding) => finding.itemId)).size !== next.length || next.some((finding) => !ids.has(finding.itemId))) {
    throw new Error('The saved findings do not match this checklist. Reload the model before continuing.');
  }
  return next;
}

export function runFrom(value: unknown): Run {
  const run = object(value);
  return {
    id: string(run.id), displayName: string(run.displayName), modelUrl: string(run.modelUrl),
    dataAgentUrl: string(run.dataAgentUrl), agentModel: typeof run.agentModel === 'string' ? run.agentModel : '', status: string(run.status),
    ...(typeof run.createdAt === 'string' && run.createdAt ? { createdAt: run.createdAt } : {}),
  };
}

/** The scope the server reports for a review; a server that reports none (an older deployment) runs every kind, and anything that cannot be read is the same. */
export function scopeFrom(value: unknown): ReviewScope {
  if (!isObject(value) || !Array.isArray(value.tiers)) return EVERY_KIND;
  const named = value.tiers as unknown[];
  const skipped: Partial<Record<Tier, number>> = {};
  if (isObject(value.skipped)) {
    for (const tier of TIERS) {
      const left = value.skipped[tier];
      if (typeof left === 'number' && Number.isInteger(left) && left > 0) skipped[tier] = left;
    }
  }
  return { tiers: TIERS.filter((tier) => tier === 'showstopper' || named.includes(tier)), skipped };
}

/** The reviews of other models that the server offers for resuming. An entry that cannot be read is left out (never the whole list), and a server that does not send the list offers none. */
export const MAX_EARLIER_REVIEWS = 6;
export function earlierRunsFrom(value: unknown): Run[] {
  if (!Array.isArray(value)) return [];
  const runs: Run[] = [];
  for (const entry of value) {
    try {
      const run = runFrom(entry);
      if (run.id && run.displayName && !runs.some((other) => other.id === run.id)) runs.push(run);
    } catch { /* an entry that is not a review is not offered */ }
  }
  return runs.slice(0, MAX_EARLIER_REVIEWS);
}
export function healthFrom(value: unknown): FoundryHealth {
  const health = object(value);
  return {
    ready: health.ready === true, model: typeof health.model === 'string' ? health.model : '',
    agents: array(health.agents).map(string), missing: array(health.missing).map(string),
    message: typeof health.message === 'string' ? health.message : '',
  };
}

/** The text of a draft is what the user pastes, so it is never cut short: one that is too long to be real is refused instead. */
const MAX_DRAFT_TEXT = 20_000;
const shortText = (value: unknown, limit: number) => string(value).slice(0, limit);

export function draftFrom(value: unknown): Draft {
  const draft = object(value);
  const text = string(draft.text);
  if (!text.trim()) throw new Error('The server returned an empty draft.');
  if (text.length > MAX_DRAFT_TEXT) throw new Error('The server returned a draft that is too long to show.');
  return {
    target: shortText(draft.target, 80), title: shortText(draft.title, 200), text,
    steps: array(draft.steps).slice(0, 10).map((step) => shortText(step, 500)),
    warnings: draft.warnings === undefined || draft.warnings === null ? [] : array(draft.warnings).slice(0, 10).map((warning) => shortText(warning, 500)),
  };
}

const GROUNDING_MAX = 600;
const clippedGrounding = (text: string) => (text.length > GROUNDING_MAX ? `${text.slice(0, GROUNDING_MAX - 1)}…` : text);

/**
 * The optional `grounding` of a proposal that edits the model. It only helps to read the proposal, so the page never fails for it: a value that is not what
 * the server promises (an object whose `fixes` and `limit` are text, `limit` being empty when there is nothing to say) is left out, and the proposal is shown without it.
 */
export function groundingFrom(value: unknown): Grounding | undefined {
  if (!isObject(value)) return undefined;
  const { fixes } = value;
  const limit = value.limit === undefined || value.limit === null ? '' : value.limit;
  if (typeof fixes !== 'string' || typeof limit !== 'string') return undefined;
  const grounding = { fixes: clippedGrounding(fixes), limit: clippedGrounding(limit) };
  return grounding.fixes.trim() || grounding.limit.trim() ? grounding : undefined;
}

/**
 * The output of `previewReviewFix`. A draft has no diff, whatever else the server sent with it. The patch and the ZIP that a server sends for pages
 * built before the Review page left exporting to the Improve page are not read: a change is exported there, with its checks.
 */
export function fixFrom(value: unknown): Fix {
  const fix = object(value);
  const draft = fix.draft === undefined || fix.draft === null ? undefined : draftFrom(fix.draft);
  const grounding = groundingFrom(fix.grounding);
  return {
    summary: string(fix.summary), warnings: array(fix.warnings).map(string), noFix: string(fix.noFix),
    html: draft ? '' : string(fix.html),
    ...(draft ? { draft } : {}),
    ...(typeof fix.proposalId === 'string' && fix.proposalId ? { proposalId: fix.proposalId, reused: fix.reused === true } : {}),
    ...(typeof fix.risk === 'string' ? { risk: fix.risk } : {}),
    ...(grounding ? { grounding } : {}),
  };
}

const decisionFrom = (value: unknown): Decision => (value === 'kept' ? 'kept' : 'done');

export function signoffsFrom(value: unknown): Signoffs {
  if (value === undefined || value === null) return {};
  return Object.fromEntries(Object.entries(object(value)).map(([itemId, entry]) => {
    const signoff = object(entry);
    return [itemId, { done: signoff.done === true, updatedAt: typeof signoff.updatedAt === 'string' ? signoff.updatedAt : '', decision: decisionFrom(signoff.decision) }];
  }));
}

function settingFrom(value: unknown): SettingState {
  const setting = object(value);
  const state = string(setting.state);
  if (state !== 'not_requested' && state !== 'requested' && state !== 'attested' && state !== 'failed') {
    throw new Error('The server returned an invalid approval state.');
  }
  return {
    state,
    ...(setting.method === 'api' || setting.method === 'manual' ? { method: setting.method } : {}),
    ...(typeof setting.at === 'string' && setting.at ? { at: setting.at } : {}),
    ...(typeof setting.message === 'string' && setting.message ? { message: setting.message } : {}),
  };
}

/** Only https links are rendered, so a server value can never become a script URL. */
export function httpsLink(value: unknown): string {
  if (typeof value !== 'string') return '';
  try {
    return new URL(value).protocol === 'https:' ? value : '';
  } catch {
    return '';
  }
}

function fraction(value: unknown, what: 'score' | 'threshold'): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) throw new Error(`The server returned an invalid evaluation ${what}.`);
  return value;
}
function flag(value: unknown): boolean {
  if (typeof value !== 'boolean') throw new Error('The server returned an invalid evaluation flag.');
  return value;
}

/** A gate that cannot be read is refused rather than ignored: ignoring it would quietly drop the acknowledgment it asks for. */
export function evaluationFrom(value: unknown): EvaluationGate {
  const gate = object(value);
  const state = EVALUATION_STATES.find((known) => known === gate.state);
  if (!state) throw new Error('The server returned an invalid evaluation state.');
  if (gate.runId !== undefined && gate.runId !== null && typeof gate.runId !== 'string') throw new Error('The server returned an invalid evaluation run.');
  return {
    state,
    ...(gate.score === undefined || gate.score === null ? {} : { score: fraction(gate.score, 'score') }),
    threshold: fraction(gate.threshold, 'threshold'),
    ...(typeof gate.runId === 'string' && gate.runId ? { runId: gate.runId } : {}),
    ...(typeof gate.finishedAt === 'string' && gate.finishedAt ? { finishedAt: gate.finishedAt } : {}),
    ackRequired: flag(gate.ackRequired),
    acknowledged: flag(gate.acknowledged),
  };
}

export type EvaluationLabel = 'high' | 'medium' | 'low';
/** The same bands the evaluation itself reports: 80 % and above is high, 60 % and above is medium. */
export const evaluationLabel = (score: number): EvaluationLabel => (score >= 0.8 ? 'high' : score >= 0.6 ? 'medium' : 'low');

/** "86 %". A score under the threshold never rounds up to it: "80 %, below the 80 % threshold" would read as a mistake, so it gets a decimal then: "79.6 %". The server says it the same way. */
export function percentText(score: number, threshold?: number): string {
  const whole = Math.round(score * 100);
  if (threshold === undefined || score >= threshold || whole < Math.round(threshold * 100)) return `${whole} %`;
  return `${(Math.min(Math.floor(score * 1000 + 1e-9), Math.round(threshold * 1000) - 1) / 10).toFixed(1)} %`;
}

/** The status line of the evaluation gate. */
export function evaluationStatus(gate: EvaluationGate): string {
  const { score, threshold } = gate;
  switch (gate.state) {
    case 'none': return 'Not evaluated';
    case 'stale': return 'The model changed since the last evaluation';
    case 'low': return score === undefined ? `Below the ${percentText(threshold)} threshold` : `${percentText(score, threshold)}, below the ${percentText(threshold)} threshold`;
    case 'ok': return score === undefined ? 'Passed on the current model' : `${percentText(score)} (${evaluationLabel(score)}) on the current model`;
  }
}

export type EvaluationChip = { text: string; tone: 'good' | 'fair' | 'poor' | 'old' | 'none'; description: string };
/** What the Evaluate tab shows: the latest confidence, how good it is, and whether it still describes the model. Nothing when the server reports none. */
export function evaluationChip(gate: EvaluationGate | undefined): EvaluationChip | undefined {
  if (!gate) return undefined;
  if (gate.state === 'none' || gate.score === undefined) return { text: 'Not run', tone: 'none', description: 'No evaluation has been run on this model yet.' };
  const text = percentText(gate.score, gate.threshold);
  if (gate.state === 'stale') return { text: `${text} · out of date`, tone: 'old', description: `The latest evaluation scored ${text}, but the model changed since.` };
  const label = evaluationLabel(gate.score);
  const below = gate.state === 'low' ? `, below the ${percentText(gate.threshold)} threshold` : '';
  return { text, tone: label === 'high' ? 'good' : label === 'medium' ? 'fair' : 'poor', description: `Latest evaluation: ${text}, ${label} confidence${below}.` };
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], what: string): T {
  const found = allowed.find((known) => known === value);
  if (!found) throw new Error(`The server returned an invalid ${what}.`);
  return found;
}
function amount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new Error('The server returned an invalid readiness number.');
  return value;
}
function tierSummaryFrom(value: unknown, tier: Tier): TierSummary {
  const summary = object(value);
  // How many checks counted what is in place only decorates the tier, so a value that is not usable is left out.
  const counted = Number.isInteger(summary.counted) && (summary.counted as number) > 0 ? (summary.counted as number) : 0;
  const inPlace = typeof summary.inPlace === 'number' && summary.inPlace >= 0 && summary.inPlace <= 100 ? Math.round(summary.inPlace) : undefined;
  const skipped = Number.isInteger(summary.skipped) && (summary.skipped as number) > 0 ? (summary.skipped as number) : 0;
  return {
    tier, total: count(summary.total), applicable: count(summary.applicable), passed: count(summary.passed), warned: count(summary.warned),
    failed: count(summary.failed), notAssessed: count(summary.notAssessed), points: amount(summary.points), max: amount(summary.max),
    ...(counted && inPlace !== undefined ? { counted, inPlace } : {}),
    ...(skipped ? { skipped } : {}),
  };
}

/**
 * The readiness is a summary on top of a gate that already decides on its own (`ready` and `reasons`), so one that cannot be read is left out
 * rather than allowed to stop the page: the page then shows the plain gate.
 */
export function readinessFrom(value: unknown): Readiness | undefined {
  if (value === undefined || value === null) return undefined;
  try {
    const readiness = object(value);
    const tiers = object(readiness.tiers);
    const evaluation = object(readiness.evaluation);
    const cap = readiness.cap === undefined || readiness.cap === null ? undefined : object(readiness.cap);
    const potential = readiness.potential === undefined || readiness.potential === null ? undefined : amount(readiness.potential);
    return {
      verdict: oneOf(readiness.verdict, READINESS_VERDICTS, 'readiness verdict'),
      score: amount(readiness.score), band: oneOf(readiness.band, READINESS_BANDS, 'readiness band'),
      ...(cap ? { cap: { at: amount(cap.at), reason: oneOf(cap.reason, CAP_REASONS, 'readiness cap') } } : {}),
      ...(potential !== undefined ? { potential } : {}),
      ...(readiness.checksOnly === true ? { checksOnly: true as const, checksMax: amount(readiness.checksMax ?? 50) } : {}),
      ...(readiness.close === true ? { close: true as const } : {}),
      tiers: { showstopper: tierSummaryFrom(tiers.showstopper, 'showstopper'), important: tierSummaryFrom(tiers.important, 'important'), nice: tierSummaryFrom(tiers.nice, 'nice') },
      evaluation: {
        state: oneOf(evaluation.state, EVALUATION_STATES, 'evaluation state'), ...(evaluation.score === undefined || evaluation.score === null ? {} : { score: fraction(evaluation.score, 'score') }),
        counted: evaluation.counted === true, points: amount(evaluation.points), max: amount(evaluation.max),
      },
      showstoppers: array(readiness.showstoppers).map((entry) => {
        const showstopper = object(entry);
        // A server that does not say what a showstopper is worth (an older deployment) leaves the page without that line, not without the card.
        const gain = showstopper.gain === undefined || showstopper.gain === null ? 0 : amount(showstopper.gain);
        const decision = showstopper.decision === 'kept' || showstopper.decision === 'done' ? { decision: showstopper.decision as Decision } : {};
        return { itemId: string(showstopper.itemId), status: string(showstopper.status), state: oneOf(showstopper.state, SHOWSTOPPER_STATES, 'showstopper state'), why: string(showstopper.why), gain, ...decision };
      }),
      blocking: array(readiness.blocking).map(string), confirmed: array(readiness.confirmed).map(string),
      ...decisionsFrom(readiness.decisions),
      ...exactFrom(readiness.exact),
      ...earnedFrom(readiness.earned, readiness.since, readiness.gains),
      ...impactFrom(readiness.impact),
      missing: count(readiness.missing), errored: count(readiness.errored), caveats: array(readiness.caveats).map(string),
    };
  } catch {
    return undefined;
  }
}

/** The score with one decimal only decorates the card: a value that cannot be used is left out, and the card shows the whole score. */
function exactFrom(value: unknown): { exact?: number } {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? { exact: value } : {};
}

/** What was earned underneath a cap, and what each check gained since the review was first complete, only decorate the card: what cannot be used is left out. */
function earnedFrom(earned: unknown, since: unknown, gains: unknown): Pick<Readiness, 'earned' | 'since' | 'gains'> {
  const usable = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
  const list = Array.isArray(gains)
    ? gains.filter((entry) => isObject(entry) && typeof entry.itemId === 'string' && /^i\d{1,3}$/.test(entry.itemId) && usable(entry.points) && entry.points !== 0)
      .map((entry) => ({ itemId: (entry as { itemId: string }).itemId, points: (entry as { points: number }).points })).slice(0, 100)
    : undefined;
  return {
    ...(usable(earned) && earned >= 0 ? { earned } : {}),
    ...(typeof since === 'string' && list ? { since, gains: list } : {}),
  };
}

/** What each check weighs only decorates the rows and their order, so an entry that cannot be used is left out, and so is a map that is not one. */
function impactFrom(value: unknown): { impact?: Record<string, CheckImpact> } {
  if (!isObject(value)) return {};
  const usable = (entry: unknown) => typeof entry === 'number' && Number.isFinite(entry) && entry >= 0;
  const entries = Object.entries(value).filter(([, entry]) => isObject(entry) && usable(entry.weight) && usable(entry.cost) && usable(entry.gain))
    .map(([itemId, entry]) => {
      const { weight, cost, gain, share, earns } = entry as CheckImpact;
      const exact = usable(share) && usable(earns) && (earns as number) <= (share as number) + 1e-9 ? { share, earns } : {};
      return [itemId, { weight, cost, gain, ...exact }] as const;
    });
  return entries.length ? { impact: Object.fromEntries(entries) } : {};
}

/** What the decisions add to the score only decorates the card, so a value that cannot be used is left out. */
function decisionsFrom(value: unknown): { decisions?: { done: number; kept: number; points: number } } {
  if (!isObject(value)) return {};
  const { done, kept, points } = value;
  const counted = (entry: unknown) => (Number.isInteger(entry) && (entry as number) >= 0 ? (entry as number) : 0);
  if (!counted(done) && !counted(kept)) return {};
  return { decisions: { done: counted(done), kept: counted(kept), points: typeof points === 'number' && Number.isFinite(points) && points >= 0 ? points : 0 } };
}

export function approvalFrom(value: unknown): Approval {
  const approval = object(value);
  const settings = object(approval.settings);
  const readiness = readinessFrom(approval.readiness);
  return {
    ready: approval.ready === true,
    reasons: array(approval.reasons).map(string),
    actionable: count(approval.actionable),
    done: count(approval.done),
    // An older deployment does not say how many were kept: none, then.
    kept: Number.isInteger(approval.kept) && (approval.kept as number) >= 0 ? (approval.kept as number) : 0,
    pendingItems: array(approval.pendingItems).map(string),
    unverified: array(approval.unverified).map((entry) => {
      const item = object(entry);
      return { itemId: string(item.itemId), status: string(item.status), decision: decisionFrom(item.decision) };
    }),
    settingsUrl: httpsLink(approval.settingsUrl),
    copilotSettingsUrl: httpsLink(approval.copilotSettingsUrl),
    settings: { approvedForCopilot: settingFrom(settings.approvedForCopilot), copilotMcpAccess: settingFrom(settings.copilotMcpAccess) },
    ...(approval.evaluation === undefined || approval.evaluation === null ? {} : { evaluation: evaluationFrom(approval.evaluation) }),
    ...(readiness ? { readiness } : {}),
  };
}

/** A reply that does not mention the evaluation (a sign-off, say) must not make the gate disappear: the one the page already knows stays, with the readiness that was worked out from it. */
export function carryEvaluation(next: Approval, previous: Approval | undefined): Approval {
  if (next.evaluation || !previous?.evaluation) return next;
  return { ...next, evaluation: previous.evaluation, ...(!next.readiness && previous.readiness ? { readiness: previous.readiness } : {}) };
}

export function listingFrom(value: unknown): Listing {
  const listing = object(value);
  return {
    items: array(listing.items).map((entry) => {
      const item = object(entry);
      return { id: string(item.id), name: string(item.name) };
    }),
    truncated: listing.truncated === true,
  };
}

/** `null` means the deployment has no Microsoft sign-in registration. */
export function authSettingsFrom(value: unknown): AuthSettings | null {
  if (value === undefined || value === null) return null;
  const auth = object(value);
  const settings = {
    clientId: string(auth.clientId), tenantId: string(auth.tenantId), authority: string(auth.authority),
    scopes: array(auth.scopes).map(string), dataAgentScopes: array(auth.dataAgentScopes).map(string),
    approvalScopes: array(auth.approvalScopes).map(string),
  };
  if (!settings.clientId.trim() || !settings.scopes.length || !httpsLink(settings.authority)) {
    throw new Error('The server returned an incomplete Microsoft sign-in configuration.');
  }
  return settings;
}

export type Selection = { workspace?: Choice; model?: Choice; agentWorkspace?: Choice; agent?: Choice };

const portal = 'https://app.fabric.microsoft.com/groups';
/** Canonical portal URL of the chosen semantic model, or '' until a workspace and model are chosen. */
export function modelUrlOf(selection: Selection): string {
  const { workspace, model } = selection;
  return workspace && model ? `${portal}/${encodeURIComponent(workspace.id)}/semanticmodels/${encodeURIComponent(model.id)}` : '';
}
/** Canonical portal URL of the chosen Data Agent, or '' for none. */
export function dataAgentUrlOf(selection: Selection): string {
  const workspace = selection.agentWorkspace ?? selection.workspace;
  return workspace && selection.agent ? `${portal}/${encodeURIComponent(workspace.id)}/dataagents/${encodeURIComponent(selection.agent.id)}` : '';
}

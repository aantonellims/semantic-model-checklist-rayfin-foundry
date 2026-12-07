import type { EvaluationGate } from './eval.js';
import { creditOf, parseProgress, progressPercent } from './progress.js';

/**
 * How much a check weighs on whether the model can be enabled for Copilot. A showstopper stops the final approval while it fails; the others only
 * move the score, so a person never has to reach 100 % to enable a model. The showstoppers are the checks the checklist marks critical, with two
 * changes of this edition: what Copilot reads first (the names and the descriptions) is required (REQUIRED), and a star schema is strongly
 * recommended and no more (STRONGLY_RECOMMENDED).
 */
export type Tier = 'showstopper' | 'important' | 'nice';
export const TIERS: readonly Tier[] = ['showstopper', 'important', 'nice'];
export const TIER_LABELS: Record<Tier, string> = { showstopper: 'Showstopper', important: 'Important', nice: 'Nice to have' };

/** The score is 100 points, in two halves: the checks (showstoppers, important, nice to have) earn up to 50, and the evaluation of the model on questions earns the other 50. */
export const POINTS = { foundation: 30, tested: 50, quality: 15, polish: 5 } as const;
/** What the checks can earn without an evaluation. */
export const CHECKS_MAX = POINTS.foundation + POINTS.quality + POINTS.polish;
export const HIGH_AT = 80;
export const MEDIUM_AT = 60;
/**
 * While a showstopper stops the approval the score stays out of the high band, so a number and a verdict never disagree. It is not pushed lower than
 * that: a model that answers 90 % of the test questions correctly is not "Low" because one fix is still open, and saying so would hide what is good.
 */
export const BLOCKED_CAP = HIGH_AT - 1;
/** A showstopper that still fails and counts as handled only by the person's decision (marked done, or kept as it is) is their word, not evidence: it keeps the score out of the high band until a run confirms it. */
export const CONFIRMED_CAP = HIGH_AT - 1;
/** A last evaluation below the threshold keeps the score out of the high band as well, so that "High" and "the evaluation is below the threshold" are never said together. */
export const EVALUATION_CAP = HIGH_AT - 1;
/** A blocked model is "almost ready" when the evaluation shows that it answers well and no more showstoppers than this stand in the way. */
export const CLOSE_BLOCKERS = 2;

/**
 * The checks that are less mandatory: they raise the quality of the answers, but a model works without them. Each is matched by the words of its
 * row, so a checklist update that moves the ids can never put this tier on another row (it stays "important", the cautious default).
 */
export const NICE_TO_HAVE: Readonly<Record<string, { published: RegExp; why: string }>> = {
  i03: { published: /Memory Analyzer/i, why: 'Size and memory matter for refresh time and cost, not for what an AI assistant answers.' },
  i04: { published: /Direct Lake/i, why: 'A speed tuning that only applies to Direct Lake models.' },
  i10: { published: /synonyms/i, why: 'Helps match alternative words, but descriptions and AI instructions already cover most of it.' },
  i11: { published: /row label/i, why: 'A hint about what one row of a table is: helpful, rarely decisive.' },
  i23: { published: /Identify most common questions/i, why: 'Preparation for verified answers, which are an optional shortcut.' },
  i24: { published: /Create verified answers/i, why: 'Verified answers are an optional shortcut for the questions asked most; the model works without them.' },
  i26: { published: /formal and conversational/i, why: 'Makes a verified answer match more often.' },
  i27: { published: /up to 3 filters/i, why: 'Makes a verified answer more flexible; it works without.' },
  i34: { published: /default groupings/i, why: 'A preference that saves people from rephrasing.' },
  i35: { published: /example DAX queries/i, why: 'Useful for complex patterns only.' },
  i59: { published: /variables \(VAR\/RETURN\)/i, why: 'Readability and speed of complex measures.' },
  i61: { published: /IFERROR/i, why: 'Hygiene: the result is the same when the measure is right.' },
  i63: { published: /Qualify column references/i, why: 'Style.' },
  i64: { published: /SELECTEDVALUE/i, why: 'Style.' },
  i66: { published: /Prefer measures, Power Query or source columns/i, why: 'Hygiene and model size.' },
  i67: { published: /Return BLANK instead of 0/i, why: 'Style; wrong numbers are caught by the checks that run the measures.' },
  i68: { published: /right query patterns/i, why: 'Hygiene.' },
  i79: { published: /descriptive visual titles/i, why: 'Only affects how a Data Agent reads existing reports.' },
  i40: { published: /Test and validate responses before adding AI instructions/i, why: 'A way of working; the Evaluate tab tests the model itself.' },
  i45: { published: /Test responses before adding AI instructions/i, why: 'A way of working; the Evaluate tab tests the model itself.' },
  i47: { published: /identify which configuration needs adjustment/i, why: 'A way of working.' },
  i48: { published: /take longer than expected/i, why: 'A tuning step for when answers are slow.' },
  i51: { published: /Python SDK/i, why: 'The Evaluate tab tests the model with its own questions.' },
  i52: { published: /diagnostics logs/i, why: 'A debugging aid.' },
  i53: { published: /Iterate on configuration/i, why: 'A way of working.' },
  i54: { published: /Git and Deployment Pipelines/i, why: 'Lifecycle management of the Data Agent.' },
  i55: { published: /Data Agent description/i, why: 'Helps people find the agent; it does not change its answers.' },
  i56: { published: /publishing instructions/i, why: 'Only matters when the agent is used in Microsoft 365 Copilot.' },
};

/**
 * The checks this edition requires although the checklist does not mark them critical: what things are called and what they mean is the first thing
 * Copilot reads, and the quickest thing to put right (the Improve tab writes the descriptions for you). Each is matched by the words of its row, like
 * the nice-to-have checks, so a checklist update that moves the ids can never make another row a showstopper.
 */
export const REQUIRED: Readonly<Record<string, RegExp>> = {
  i08: /clear, business-friendly names/i,
  i09: /Add descriptions to tables, columns, and measures/i,
};

/**
 * The checks the checklist marks critical and this edition only recommends, strongly. A star schema gives the most reliable numbers, but many models
 * answer well without one, and restructuring a model is the one change nobody makes in an afternoon: it must not be the first thing a person meets.
 * The evaluation shows whether a model answers well as it is. Matched by the words of the row, like the others.
 */
export const STRONGLY_RECOMMENDED: Readonly<Record<string, { published: RegExp; why: string }>> = {
  i01: {
    published: /star schema/i,
    why: 'Copilot joins facts to dimensions through the relationships, so a clear star schema gives the most reliable numbers. Many models answer well without one: the evaluation shows whether yours does. It never stops you. A model that is not a strict star schema but answers correctly is a warning at most; this check fails only when relationships give wrong or missing answers, such as filters that do not reach a fact table. When restructuring is not worth it, keep the model as it is: the check then counts as handled.',
  },
};

/** Why a showstopper stops the approval, in the words shown next to it. */
export const SHOWSTOPPER_WHY: Readonly<Record<string, string>> = {
  i08: 'Copilot reads names literally. It cannot tell what TR_AMT or CustName stand for, so it picks the wrong field, or none.',
  i09: 'Descriptions are what Copilot reads to tell similar fields apart and to know what a measure means. Without them it guesses from the name.',
  i17: 'It decides which tables, columns and measures Copilot can use. Technical, duplicate or irrelevant fields in it make wrong picks likely.',
  i22: 'The Data Agent and Prep for AI must expose the same tables, or the agent answers from objects the model owner left out.',
  i25: 'A verified answer returns a fixed answer when a question matches. Weak trigger questions bring back the wrong answer, or none.',
  i39: 'The Data Agent must select the tables prepared in Prep for AI; a mismatch makes it query objects nobody prepared.',
  i44: 'Model-specific rules at Data Agent level conflict with the model\'s own AI instructions and apply to every source.',
  i57: 'If key measures return errors, unexpected blanks or inverted logic, every answer built on them is wrong.',
  i70: 'If realistic business questions cannot even be written from the model, Copilot will not be able to answer them either.',
  i71: 'The queries behind realistic questions have to run and return plausible values; errors and empty results are what people would see.',
};
const GENERIC_SHOWSTOPPER_WHY = 'The checklist marks this check as critical: Copilot cannot be trusted while it fails.';

export interface TierItem { id: string; text?: string; critical?: boolean; tier?: Tier }

const hasWords = (item: TierItem, published: RegExp | undefined) => !!published && typeof item.text === 'string' && published.test(item.text);

/** Why a check is strongly recommended, when it is one: it is still an important check, with a label of its own and a reason. */
export const recommendedWhy = (item: TierItem): string | undefined => (hasWords(item, STRONGLY_RECOMMENDED[item.id]?.published) ? STRONGLY_RECOMMENDED[item.id].why : undefined);

/** A required check, or a critical one that is not only recommended, is a showstopper; a nice-to-have is matched by its words; every other check is important. */
export function tierOf(item: TierItem): Tier {
  if (item.tier) return item.tier;
  if (hasWords(item, REQUIRED[item.id])) return 'showstopper';
  if (item.critical && !recommendedWhy(item)) return 'showstopper';
  const nice = NICE_TO_HAVE[item.id];
  return nice && hasWords(item, nice.published) ? 'nice' : 'important';
}

export type ShowstopperState = 'passed' | 'not_applicable' | 'warning' | 'failing' | 'confirmed' | 'not_assessed';
/**
 * What the person decided about a finding that asks for action: "done" (they fixed it, or checked it themselves) or "kept" (they reviewed it and keep the model
 * as it is). Either way the check counts as handled: see `assessReadiness`.
 */
export type Decision = 'done' | 'kept';
export const DECISIONS: readonly Decision[] = ['done', 'kept'];
/** A tick saved before decisions existed has none, and meant "done". */
export const decisionOf = (value: unknown): Decision => (value === 'kept' ? 'kept' : 'done');
/** `gain` is what the check would add to the score, in points, if it passed: what putting it right is worth. `decision` is there when the person decided about a showstopper that still warns or fails. */
export interface ShowstopperEntry { itemId: string; status: string; state: ShowstopperState; why: string; gain: number; decision?: Decision }
export interface TierSummary {
  tier: Tier;
  /** Checks of this tier in the review. */
  total: number;
  /** The ones that apply to the model (a check that is not applicable is left out of the score). */
  applicable: number;
  passed: number;
  warned: number;
  failed: number;
  /** No result yet, or the check could not finish. */
  notAssessed: number;
  /** What this tier earned, in points, with one decimal. */
  points: number;
  /** What it is worth. */
  max: number;
  /** Only when some warnings or failures counted what is already in place (see progress.ts): how many did, and how far along they are on average, in whole percent. */
  counted?: number;
  inPlace?: number;
  /** Only when the review left checks of this kind out by choice (see runs.ts): how many. A kind left out entirely has no checks (`total` 0), earns nothing and is worth nothing (`max` 0). */
  skipped?: number;
}
export type ReadinessVerdict = 'incomplete' | 'blocked' | 'conditional' | 'ready';
export type ReadinessBand = 'high' | 'medium' | 'low';
/**
 * The score was held at `at` instead of the points that were earned: a showstopper stops the approval (`blocked`), only the person's word clears one
 * (`confirmed`), or the last evaluation is below its threshold (`evaluation`). Every one of them keeps the score out of the high band and nothing more.
 * `at` is on the scale of the score: out of 100, or out of `checksMax` while no evaluation counts (79 becomes 39).
 */
export interface ScoreCap { at: number; reason: 'blocked' | 'confirmed' | 'evaluation' }
/**
 * What a check that applies weighs in the score, on the scale of the score, with one decimal: `weight` is its whole share; `cost` is what its result costs on
 * the evidence alone (what a pass would add, before any decision of the person); `gain` is what it would still add if it passed, once the person's decision
 * is counted. The page orders the checks of a section by `cost`, so that a decision never moves a row, and says what a decision added (`cost - gain`).
 */
export interface CheckImpact {
  weight: number; cost: number; gain: number;
  /** What its result alone earned of its share, 0 to 1, three decimals. */
  credit: number;
  /**
   * Its share and what it earns now (the person's decisions counted), on the scale of the score, unrounded (six decimals): the shares of the checks add up to
   * what the checks can earn and what they earn to the points of the checks, where `weight` and `weight - gain`, rounded check by check, would not.
   */
  share: number; earns: number;
}
export interface Readiness {
  verdict: ReadinessVerdict;
  /** 0 to 100, whole points (0 to `checksMax` while `checksOnly`). */
  score: number;
  /**
   * The same score with one decimal, so that a small change shows (38.3 of 50 rather than 38). It never goes above a cap that applies, even one that does not
   * hold the whole score yet, so that a decision never makes the number shown go down, and it is never rounded up to the maximum. The band and the caps use `score`.
   */
  exact: number;
  band: ReadinessBand;
  /** Only when true: no evaluation counts yet, so the score is what the checks earned, out of `checksMax`, and the band and the caps judge it against that. The evaluation adds the rest. */
  checksOnly?: true;
  /** What the checks can earn: 50 when every kind of check was run, less when a whole kind was left out by choice (see `skipped` of the tiers). */
  checksMax?: number;
  /** The score was held at a cap instead of the points earned; it keeps the score out of the high band and nothing more. */
  cap?: ScoreCap;
  /**
   * The points earned, with one decimal, on the scale of the score: the score itself when nothing holds it, and what the checks and the evaluation earned
   * underneath a cap, so that the page can say that the fixes count even while the number shown does not move.
   */
  earned: number;
  /** Only once the review has been complete: when it first was (`since`), and the checks whose result gained or lost points since, on the scale of the score, the largest first. */
  since?: string;
  gains?: { itemId: string; points: number }[];
  /** Only while a showstopper stops the approval: the score once those showstoppers pass and nothing else changes (the caps that would still hold are kept), so that the number says what the fixes are worth. */
  potential?: number;
  /** Only when true: the model is blocked, yet its evaluation shows that it answers well and few showstoppers stand in the way. Said "almost ready", never "ready". */
  close?: true;
  tiers: Record<Tier, TierSummary>;
  evaluation: { state: EvaluationGate['state']; score?: number; counted: boolean; points: number; max: number };
  showstoppers: ShowstopperEntry[];
  /** Showstoppers that fail and were not marked done: they stop the approval. */
  blocking: string[];
  /** Showstoppers that still fail and are cleared only because the person marked them done or kept them as they are. */
  confirmed: string[];
  /**
   * Only when the person decided about findings that still ask for action: how many were marked done, how many were kept as they are, and the points those
   * decisions add to the score (on the scale of the score, one decimal), so that the page can say how much of the score is the person's word.
   */
  decisions?: { done: number; kept: number; points: number };
  /** What each check that applies weighs in the score: see `CheckImpact`. A check that does not apply is not in it. */
  impact: Record<string, CheckImpact>;
  /** Checks with no result yet, and checks that could not finish. */
  missing: number;
  errored: number;
  caveats: string[];
}

export interface ReadinessInput {
  sections: { items: TierItem[] }[];
  /** `progress` is what a warning or a failure counted as already in place: the parts, or the text that holds them in the database (see progress.ts). */
  findings: { itemId: string; status: string; progress?: unknown }[];
  /** The sign-offs that still stand: a tick made against an older verdict has to be left out. `decision` says what the tick means (absent: "done"). */
  signoffs: { itemId: string; done: boolean; decision?: string | null }[];
  evaluation?: Pick<EvaluationGate, 'state' | 'score' | 'threshold'>;
  /**
   * How many checks of each kind the review left out by choice (`sections` holds the others). A kind that was left out entirely is not scored: the rest of the
   * score is read out of what was checked, and the review can no longer be called ready, because something was not looked at.
   */
  skipped?: Partial<Record<Tier, number>>;
  /**
   * What each check's result earned of its share (0 to 1, before any decision of the person) when the review was first complete, and when that was: the
   * readiness then says what each check gained or lost since (`gains`), so that a fix shows what it earned even while a cap holds the score.
   */
  baseline?: ScoreBaseline;
}

/** What the checks' results earned when the review was first complete: see `ReadinessInput.baseline`. */
export interface ScoreBaseline { at: string; credits: Record<string, number> }

const bandOf = (score: number): ReadinessBand => (score >= HIGH_AT ? 'high' : score >= MEDIUM_AT ? 'medium' : 'low');
const tenth = (value: number) => Math.round(value * 10) / 10;
const millionth = (value: number) => Math.round(value * 1e6) / 1e6;
/** A score as it is shown: "38" when it is whole, "38.3" otherwise. */
export const scoreText = (value: number): string => (Number.isInteger(value) ? String(value) : value.toFixed(1));
const percent = (fraction: number) => `${Math.round(fraction * 100)} %`;
/** "86 %". A score under a bar never rounds up to it ("80 %, below the 80 % threshold" would read as a mistake), so it gets a decimal then: "79.6 %". The page does the same (percentText). */
export function percentText(fraction: number, bar?: number): string {
  const whole = Math.round(fraction * 100);
  if (bar === undefined || fraction >= bar || whole < Math.round(bar * 100)) return `${whole} %`;
  return `${(Math.min(Math.floor(fraction * 1000 + 1e-9), Math.round(bar * 1000) - 1) / 10).toFixed(1)} %`;
}
const ids = (list: string[]) => list.join(', ');
const some = (count: number, one: string, many: string) => (count === 1 ? one : many);

const emptyTier = (tier: Tier, max: number): TierSummary => ({ tier, total: 0, applicable: 0, passed: 0, warned: 0, failed: 0, notAssessed: 0, points: 0, max });

/**
 * Whether the model can be enabled for Copilot, and how confident the checks and the evaluation together make us (a guide, not a certificate).
 * A verdict is blocked while a showstopper fails (unless the person marked it done or kept it as it is), incomplete while a check has no result, conditional when
 * something is still worth a look, and ready when nothing is. The checks earn 30 points for the showstoppers, 15 for the important checks and 5 for
 * the nice-to-have ones, and the evaluation of the model on questions the other 50. A pass earns the whole share of its check. A warning or a failure
 * that counted what is already in place earns that much (a warning between half and 95 %, a failure up to 45 %: see progress.ts); one that counted
 * nothing earns half for a warning and nothing for a failure. A warning or a failure that the person marked done, or reviewed and kept as it is, counts as
 * handled and earns its whole share, except a showstopper that still fails: it earns at least half (the person's word, until a run confirms it) and keeps
 * the score out of the high band. The number is held below the high band while a showstopper stops
 * the approval, is only cleared by a tick, or the last evaluation is below its threshold, and is never lowered further: what the evidence earned is shown.
 * A blocked model whose evaluation is good and that has few showstoppers left is `close`, and `potential` says what putting them right would be worth.
 */
export function assessReadiness(input: ReadinessInput): Readiness {
  const items = input.sections.flatMap((section) => section.items);
  const statusOf = new Map(input.findings.map((finding) => [finding.itemId, finding.status]));
  const progressOf = new Map(input.findings.map((finding) => [finding.itemId, parseProgress(finding.progress)]));
  const decided = new Map(input.signoffs.filter((signoff) => signoff.done).map((signoff) => [signoff.itemId, decisionOf(signoff.decision)]));
  const credit = { showstopper: 0, important: 0, nice: 0 };
  /** What the person's decisions added to each tier, in shares of a check: the difference between what a check earns and what its evidence alone earned. */
  const byDecision = { showstopper: 0, important: 0, nice: 0 };
  const decisionCount: Record<Decision, number> = { done: 0, kept: 0 };
  const inPlace = { showstopper: { checks: 0, percent: 0 }, important: { checks: 0, percent: 0 }, nice: { checks: 0, percent: 0 } };
  /** What each check earned of its share, 0 to 1, and what its result alone earned (before any decision of the person). */
  const earnedBy = new Map<string, number>();
  const evidenceBy = new Map<string, { tier: Tier; credit: number }>();
  /** The checks that apply but have no result now (not run yet, or to run again after the model changed). */
  const unassessed = new Set<string>();
  const tiers: Record<Tier, TierSummary> = {
    showstopper: emptyTier('showstopper', POINTS.foundation), important: emptyTier('important', POINTS.quality), nice: emptyTier('nice', POINTS.polish),
  };
  const showstoppers: ShowstopperEntry[] = [];
  let missing = 0;
  let errored = 0;
  for (const item of items) {
    const tier = tierOf(item);
    const status = statusOf.get(item.id);
    const progress = progressOf.get(item.id);
    const summary = tiers[tier];
    summary.total += 1;
    let state: ShowstopperState;
    let earned = 0;
    let decision: Decision | undefined;
    if (status === 'not_applicable') state = 'not_applicable';
    else {
      summary.applicable += 1;
      const open = status === 'warn' || status === 'fail' || status === 'manual';
      decision = open ? decided.get(item.id) : undefined;
      let evidence = 0;
      if (status === 'pass') { summary.passed += 1; earned = creditOf('pass'); evidence = earned; state = 'passed'; }
      else if (status === 'fail') {
        summary.failed += 1;
        state = decision ? 'confirmed' : 'failing';
        evidence = creditOf('fail', progress);
        // A showstopper that still fails is about wrong answers: the person's word earns it half at least, and the score stays out of the high band (CONFIRMED_CAP).
        earned = !decision ? evidence : tier === 'showstopper' ? Math.max(evidence, 0.5) : 1;
      }
      else if (status === 'warn' || status === 'manual') { summary.warned += 1; evidence = creditOf(status, progress); earned = decision ? 1 : evidence; state = 'warning'; }
      else {
        summary.notAssessed += 1;
        if (status === undefined) missing += 1; else errored += 1;
        state = 'not_assessed';
        unassessed.add(item.id);
      }
      if (decision) { decisionCount[decision] += 1; byDecision[tier] += earned - evidence; }
      if (progress && (status === 'warn' || status === 'fail')) { inPlace[tier].checks += 1; inPlace[tier].percent += progressPercent(progress); }
      evidenceBy.set(item.id, { tier, credit: evidence });
    }
    credit[tier] += earned;
    earnedBy.set(item.id, earned);
    if (tier === 'showstopper') showstoppers.push({ itemId: item.id, status: status ?? 'not run', state, why: SHOWSTOPPER_WHY[item.id] ?? GENERIC_SHOWSTOPPER_WHY, gain: 0, ...(decision ? { decision } : {}) });
  }
  const skipped = input.skipped ?? {};
  for (const tier of TIERS) {
    const summary = tiers[tier];
    const left = Math.max(0, Math.floor(skipped[tier] ?? 0));
    if (left) summary.skipped = left;
    // A kind of check that was left out entirely earns nothing and is worth nothing: the score is read out of the kinds that were checked.
    if (left && !summary.total) { summary.max = 0; summary.points = 0; continue; }
    summary.points = tenth(summary.max * (summary.applicable ? credit[tier] / summary.applicable : 1));
    if (inPlace[tier].checks) { summary.counted = inPlace[tier].checks; summary.inPlace = Math.round(inPlace[tier].percent / inPlace[tier].checks); }
  }
  /** What the checks can earn: CHECKS_MAX, less a kind of check that was left out entirely. */
  const checksMax = TIERS.reduce((sum, tier) => sum + tiers[tier].max, 0);

  const gate = input.evaluation ?? { state: 'none' as const, threshold: HIGH_AT / 100 };
  const counted = (gate.state === 'ok' || gate.state === 'low') && typeof gate.score === 'number';
  const evaluation = {
    state: gate.state, ...(typeof gate.score === 'number' ? { score: gate.score } : {}), counted, points: tenth(counted ? POINTS.tested * (gate.score as number) : 0), max: POINTS.tested,
  };
  // Without an evaluation that counts, only the checks earn points (at most `checksMax`, 50 when every kind was checked) and the score is read out of that. The band judges it against what the checks can earn, so that a model is not
  // called "Low" for not having been tested yet, and the caps keep their share of it (79 of 100 is 39 of 50), so that a model whose showstopper fails is not called "High" either.
  const checksOnly = !counted;
  // With the evaluation the score is out of 100: the checks and the evaluation. A kind of check that was left out is not worth points that nobody could earn, so what was earned is read out of what could be.
  const factor = checksOnly ? 1 : (CHECKS_MAX + POINTS.tested) / (checksMax + POINTS.tested);
  // Every showstopper that applies is worth the same share of the points: a pass earns all of it, so a failure that is put right gains what it did not earn yet.
  const share = tiers.showstopper.applicable ? POINTS.foundation / tiers.showstopper.applicable : 0;
  const stillToEarn = (itemId: string) => share * (1 - (earnedBy.get(itemId) ?? 0)) * factor;
  for (const entry of showstoppers) entry.gain = entry.state === 'not_applicable' ? 0 : tenth(stillToEarn(entry.itemId));
  // What every check that applies weighs, on the scale of the score: the page orders the checks by what their result costs and says what a decision added.
  const shareOf = (tier: Tier) => (tiers[tier].applicable && tiers[tier].max ? tiers[tier].max / tiers[tier].applicable : 0) * factor;
  const impact: Record<string, CheckImpact> = Object.fromEntries([...evidenceBy].map(([itemId, { tier, credit: evidence }]) => [itemId, {
    weight: tenth(shareOf(tier)), cost: tenth(shareOf(tier) * (1 - evidence)), gain: tenth(shareOf(tier) * (1 - (earnedBy.get(itemId) ?? 0))), credit: Math.round(evidence * 1000) / 1000,
    share: millionth(shareOf(tier)), earns: millionth(shareOf(tier) * (earnedBy.get(itemId) ?? 0)),
  }]));
  // What each check gained or lost since the review was first complete, on today's scale: the result alone, so that a decision of the person is not counted as a fix.
  // A check with no result now (to run again after the model changed) neither gained nor lost anything: the score says it is provisional until it runs.
  const baseline = input.baseline;
  const gains = baseline ? [...evidenceBy].flatMap(([itemId, { tier, credit: now }]) => {
    const before = baseline.credits[itemId];
    if (unassessed.has(itemId) || typeof before !== 'number' || !Number.isFinite(before)) return [];
    const points = tenth(shareOf(tier) * (now - before));
    return Math.abs(points) >= 0.1 ? [{ itemId, points }] : [];
  }).sort((a, b) => Math.abs(b.points) - Math.abs(a.points) || a.itemId.localeCompare(b.itemId)) : undefined;

  const blocking = showstoppers.filter((entry) => entry.state === 'failing').map((entry) => entry.itemId);
  const confirmed = showstoppers.filter((entry) => entry.state === 'confirmed').map((entry) => entry.itemId);
  const confirmedDone = showstoppers.filter((entry) => entry.state === 'confirmed' && entry.decision !== 'kept').map((entry) => entry.itemId);
  const confirmedKept = showstoppers.filter((entry) => entry.state === 'confirmed' && entry.decision === 'kept').map((entry) => entry.itemId);
  // A warning that the person decided about was looked at: it is no longer "worth a look".
  const warnings = showstoppers.filter((entry) => entry.state === 'warning' && !entry.decision).map((entry) => entry.itemId);
  // What the decisions added to the points of each tier, on the scale of the score: the page says it, so that a person sees how much of the score is their word.
  const decisionPoints = TIERS.reduce((sum, tier) => sum + (tiers[tier].applicable && tiers[tier].max ? (tiers[tier].max * byDecision[tier]) / tiers[tier].applicable : 0), 0) * factor;
  const decisions = decisionCount.done + decisionCount.kept ? { done: decisionCount.done, kept: decisionCount.kept, points: tenth(decisionPoints) } : undefined;
  const raw = (tiers.showstopper.points + tiers.important.points + tiers.nice.points + evaluation.points) * factor;
  // A score below the maximum is never rounded up to it: out of 100, or out of `checksMax` while no evaluation counts (49.8 of 50 is 49, not 50).
  const top = checksOnly ? checksMax : 100;
  const whole = (value: number) => Math.min(Math.round(value), value < top ? top - 1 : top);
  // The score that is shown has one decimal (38.3 of 50), so that a small change shows: the caps, the band and the caveats judge that number, so that they always agree with it.
  const value = Math.min(tenth(raw), raw < top ? tenth(top - 0.1) : top);
  const scaled = (points: number) => (checksOnly ? Math.floor((points * checksMax) / 100) : points);
  const held = (reason: ScoreCap['reason'], at: number): ScoreCap | undefined => (value > scaled(at) ? { at: scaled(at), reason } : undefined);
  const cap = (blocking.length ? held('blocked', BLOCKED_CAP) : undefined)
    ?? (confirmed.length ? held('confirmed', CONFIRMED_CAP) : undefined)
    ?? (gate.state === 'low' ? held('evaluation', EVALUATION_CAP) : undefined);
  const exact = cap ? cap.at : value;
  // The same score in whole points, for the pages that were built before the decimal.
  const score = cap ? cap.at : whole(exact);
  const band = bandOf(checksOnly ? Math.min(100, (exact / checksMax) * 100) : exact);
  // What the score would be once the showstoppers that stop the approval pass, with the caps that would still hold then (the ones that are not about those showstoppers).
  const stillHeld = confirmed.length ? CONFIRMED_CAP : gate.state === 'low' ? EVALUATION_CAP : undefined;
  const potential = blocking.length ? Math.min(whole(raw + blocking.reduce((sum, itemId) => sum + stillToEarn(itemId), 0)), stillHeld === undefined ? 100 : scaled(stillHeld)) : undefined;

  const caveats: string[] = [];
  const skippedKinds = TIERS.filter((tier) => tiers[tier].skipped);
  const skippedChecks = skippedKinds.reduce((sum, tier) => sum + (tiers[tier].skipped ?? 0), 0);
  if (skippedChecks) caveats.push(`${skippedChecks} ${some(skippedChecks, 'check was', 'checks were')} skipped by choice (${skippedKinds.map((tier) => TIER_LABELS[tier].toLowerCase()).join(' and ')}), so the score covers only the checks that ran. Include ${some(skippedChecks, 'it', 'them')} again to complete the review.`);
  if (warnings.length) caveats.push(`${warnings.length} ${some(warnings.length, 'showstopper has a warning', 'showstoppers have a warning')} (${ids(warnings)}). That does not stop you, but it is worth a look.`);
  if (confirmedDone.length) caveats.push(`${confirmedDone.length} ${some(confirmedDone.length, 'showstopper still reports a problem and is', 'showstoppers still report a problem and are')} cleared only because you marked ${some(confirmedDone.length, 'it', 'them')} done (${ids(confirmedDone)}). Run ${some(confirmedDone.length, 'it', 'them')} again to check.`);
  if (confirmedKept.length) caveats.push(`${confirmedKept.length} ${some(confirmedKept.length, 'showstopper still fails and was kept as it is', 'showstoppers still fail and were kept as they are')} by your decision (${ids(confirmedKept)}): ${some(confirmedKept.length, 'it counts', 'they count')} as handled, but the score stays below High while ${some(confirmedKept.length, 'it fails', 'they fail')}.`);
  if (gate.state === 'none') caveats.push(`The model has not been tested with questions yet. Evaluate it to earn up to ${POINTS.tested} more points.`);
  else if (gate.state === 'stale') caveats.push(`The model changed since its last evaluation${typeof gate.score === 'number' ? ` (${percent(gate.score)})` : ''}, so that result does not count until you evaluate it again.`);
  else if (gate.state === 'low') caveats.push(`The last evaluation scored ${percentText(gate.score ?? 0, gate.threshold)}, below the ${percent(gate.threshold)} threshold. The questions it got wrong show what to improve.`);
  if (!caveats.length && !checksOnly && exact < HIGH_AT) caveats.push(`The score is ${scoreText(exact)} % (${band}): the open important checks keep it from High.`);

  let verdict: ReadinessVerdict = 'conditional';
  if (blocking.length) verdict = 'blocked';
  else if (!items.length || missing || errored) verdict = 'incomplete';
  else if (!caveats.length) verdict = 'ready';
  const close = verdict === 'blocked' && gate.state === 'ok' && blocking.length <= CLOSE_BLOCKERS && !missing && !errored;

  return {
    verdict, score, exact, earned: value, band, ...(checksOnly ? { checksOnly: true as const, checksMax } : {}), ...(cap ? { cap } : {}), ...(potential !== undefined ? { potential } : {}), ...(close ? { close: true as const } : {}),
    ...(baseline && gains ? { since: baseline.at, gains } : {}),
    tiers, evaluation, showstoppers, blocking, confirmed, ...(decisions ? { decisions } : {}), impact, missing, errored, caveats,
  };
}

/** The verdict in a few words, as the page and the report say it. */
export const VERDICT_TITLES: Record<ReadinessVerdict, string> = {
  ready: 'Ready to enable',
  conditional: 'Can be enabled, with caveats',
  blocked: 'Not ready yet',
  incomplete: 'Finish the review',
};
/** What a blocked model that is `close` is called: its showstoppers still have to be put right, and it is not far from there. */
export const CLOSE_TITLE = 'Almost ready';
export const verdictTitle = (readiness: Pick<Readiness, 'verdict' | 'close'>): string => (readiness.close ? CLOSE_TITLE : VERDICT_TITLES[readiness.verdict]);

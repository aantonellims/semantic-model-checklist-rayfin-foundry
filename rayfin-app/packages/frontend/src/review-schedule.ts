import { NEEDS_QUESTIONS, planSection, type Finding, type Item, type Section } from '@/review-data';

/** Checks that run queries and use the saved question set when the review has one (the server's TESTING_ITEMS): they wait for it while it is being prepared, so they never start without it by chance. */
export const USES_QUESTIONS = /^i(40|45|46|47|49|50|51|52|76)$/;
/** Checks that read the findings of the review so far (the server's FINDINGS_ITEMS): they go last, so that what they read does not depend on which steps happened to be done. */
export const READS_FINDINGS = /^i(47|53)$/;
/** Checks that time the queries they run (how long a query takes is what they judge): they run when no other step does, so that the queries of other steps do not slow what they measure. */
export const TIMES_QUERIES = /^i(07|74)$/;
/** The check that prepares the validation questions. */
export const PREPARES_QUESTIONS = 'i70';

/**
 * How many backend steps the page runs at the same time unless the person chooses otherwise, and the most it allows. The default is three: on a live deployment a review of 61 checks of a demo model took
 * about 10 minutes with three steps at the same time (the agents at the model's own reasoning effort; about 6 minutes at the effort low) against 22 to 25 minutes with one step, with the same verdicts
 * within the spread between two runs and no execution error, on both demo models (see validation.md). More steps ask Power BI and the model deployment more often, and a deployment that
 * runs out of tokens makes the page run one step fewer by itself: a person who sees an account blocked, or a small deployment, chooses fewer. "Propose all quick wins" on the Improve page
 * prepares as many proposals at the same time (see `MAX_PROPOSAL_LANES`).
 */
export const DEFAULT_PARALLEL = 3;
export const MAX_PARALLEL = 4;
export const PARALLEL_KEY = 'smc.review.parallel';
/**
 * Whether the quick checks of one agent go on in one conversation, step after step (see the server's session.ts). Steps that run at the same time are in lanes, and each lane goes on
 * in conversations of its own. See validation.md for what was measured.
 */
export const REUSE_KEY = 'smc.review.reuse-conversations';

/** Whether to reuse conversations, from what the browser kept (anything but "on" is off). */
export const reuseFrom = (stored: unknown): boolean => stored === true || stored === 'on';

/** The number of steps to run at once, from what the browser kept (anything that is not a whole number from 1 to the most is the default). */
export function parallelFrom(stored: unknown): number {
  const value = typeof stored === 'string' && /^\d+$/.test(stored.trim()) ? Number(stored.trim()) : typeof stored === 'number' ? stored : NaN;
  return Number.isInteger(value) && value >= 1 && value <= MAX_PARALLEL ? value : DEFAULT_PARALLEL;
}

/** What the browser kept of how many steps to run at the same time (a browser that keeps nothing, or something that is not a number, gives the default). */
export function storedParallel(): number {
  try {
    return parallelFrom(localStorage.getItem(PARALLEL_KEY));
  } catch {
    return parallelFrom(undefined);
  }
}

/** One backend step of a review, with what the schedule needs to know about it. */
export interface StepTask {
  /** The checks of the step (one to three, all of one section). */
  batch: Item[];
  section: Section;
  /** The checks of the section that got a step of their own because they failed before (they are not retried again on their own). */
  alone: Set<string>;
  /** It prepares the validation questions (i70): the steps that need them wait for it. */
  gate: boolean;
  /** It holds a check that cannot run before the questions exist (i71 to i75). */
  needsQuestions: boolean;
  /** It holds a check that uses the questions when they exist (the Data Agent tests, i76). */
  usesQuestions: boolean;
  /** It reads the findings of the review so far, so it goes after every other step, and one at a time. Only when steps run at the same time: one at a time they follow the checklist. */
  last: boolean;
  /** It holds a check that times queries, so it runs when no other step does. Only when steps run at the same time, like `last`. */
  timed: boolean;
  /** It holds a check that runs live queries: the long steps. */
  heavy: boolean;
}

/**
 * The steps a run takes, in the order a person reads the checklist (section by section: the questions first, then the checks that failed before one per step,
 * then the others in shared steps; see `planSection`). With several steps at a time the long ones are started first, so that the run does not end with one
 * long step that nothing else overlaps; the steps that must wait for others never start before them, whatever the order, and the steps that must run alone
 * (the ones that time queries, then the ones that read the findings so far) come at the end. One step at a time they are exactly the order of the checklist.
 */
export function planSteps(
  sections: Section[], targets: ReadonlySet<string>, options: { failedBefore: (itemId: string) => boolean; retrying: boolean; onlyFailed: boolean; parallel: number },
): StepTask[] {
  const together = options.parallel > 1;
  const tasks: StepTask[] = [];
  for (const section of sections) {
    const items = section.items.filter((item) => targets.has(item.id));
    const { batches, alone } = planSection(items, options);
    for (const batch of batches) {
      tasks.push({
        batch, section, alone,
        gate: batch.some((item) => item.id === PREPARES_QUESTIONS),
        needsQuestions: batch.some((item) => NEEDS_QUESTIONS.test(item.id)),
        usesQuestions: batch.some((item) => USES_QUESTIONS.test(item.id)),
        last: together && batch.some((item) => READS_FINDINGS.test(item.id)),
        timed: together && batch.some((item) => TIMES_QUERIES.test(item.id)),
        heavy: batch.some((item) => item.heavy === true),
      });
    }
  }
  if (!together) return tasks;
  const rank = (task: StepTask) => (task.gate ? 0 : task.last ? 4 : task.timed ? 3 : task.heavy ? 1 : 2);
  // A stable sort: within a kind of step the order of the checklist stays.
  return tasks.map((task, index) => ({ task, index })).sort((a, b) => rank(a.task) - rank(b.task) || a.index - b.index).map(({ task }) => task);
}

/**
 * Runs the steps with at most `concurrency()` of them at the same time (read again whenever a step ends, so that it can be lowered while the run goes on).
 * A step that holds a check which needs the validation questions starts only after the step that prepares them has ended, and is left out when they do not
 * exist then; a step that times queries starts only when nothing else is left to do or running; a step that reads the findings so far starts only when, in addition,
 * the steps that time queries are done, and then one at a time. A step that fails stops the others from being started; the ones that are running end first,
 * and the first failure is thrown.
 */
export async function runSteps(tasks: StepTask[], options: {
  concurrency: () => number;
  /** `lane` is the number, from 1, of the place the step takes among those that run at the same time: the lowest that no running step holds (see the server's session.ts). */
  run: (task: StepTask, lane: number) => Promise<void>;
  stopped: () => boolean;
  /** Whether the validation questions exist now. */
  prepared: () => boolean;
}): Promise<void> {
  const pending = [...tasks];
  const running = new Map<StepTask, Promise<void>>();
  const lanes = new Map<StepTask, number>();
  let failure: { error: unknown } | undefined;
  const waitingForQuestions = () => pending.some((task) => task.gate) || [...running.keys()].some((task) => task.gate);
  const eligible = (task: StepTask) => {
    if ((task.needsQuestions || task.usesQuestions) && waitingForQuestions()) return false;
    if (task.last) return running.size === 0 && pending.every((other) => other === task || other.last);
    if (task.timed) return running.size === 0 && pending.every((other) => other === task || other.timed || other.last);
    return true;
  };
  const limit = () => {
    const value = Math.floor(options.concurrency());
    return Number.isFinite(value) && value >= 1 ? value : 1;
  };
  const freeLane = () => {
    const held = new Set(lanes.values());
    let lane = 1;
    while (held.has(lane)) lane += 1;
    return lane;
  };
  for (;;) {
    while (!failure && !options.stopped() && running.size < limit()) {
      const index = pending.findIndex(eligible);
      if (index < 0) break;
      const [task] = pending.splice(index, 1);
      // The checks that need the questions are left out when the step that prepares them did not give any; the run says so at its end, with the checks that failed.
      if (task.needsQuestions && !options.prepared()) continue;
      const lane = freeLane();
      lanes.set(task, lane);
      const started = options.run(task, lane).catch((error: unknown) => { failure ??= { error }; }).finally(() => { running.delete(task); lanes.delete(task); });
      running.set(task, started);
    }
    if (!running.size) break;
    await Promise.race(running.values());
  }
  if (failure) throw failure.error;
}

const stampOf = (finding: Finding): number => {
  const time = finding.updatedAt ? Date.parse(finding.updatedAt) : NaN;
  return Number.isNaN(time) ? -1 : time;
};

/**
 * What the page knows about the findings after one more reply of the server. Steps that run at the same time are answered in the order they end, not in the
 * order in which the server read the review, so a reply can hold an older state than one that came before it: each check keeps the verdict that was saved last,
 * and a check that a reply does not mention keeps the one it had.
 */
export function mergeFindings(known: Finding[], reply: Finding[]): Finding[] {
  const merged = new Map(known.map((finding) => [finding.itemId, finding]));
  for (const finding of reply) {
    const earlier = merged.get(finding.itemId);
    if (!earlier || stampOf(finding) >= stampOf(earlier)) merged.set(finding.itemId, finding);
  }
  return [...merged.values()];
}

import { describe, expect, it } from 'vitest';
import type { Finding, Item, Section } from '@/review-data';
import { DEFAULT_PARALLEL, MAX_PARALLEL, mergeFindings, parallelFrom, planSteps, runSteps, type StepTask } from '@/review-schedule';

const item = (id: string, over: Partial<Item> = {}): Item => ({ id, text: `Check ${id}`, critical: false, ...over });
const section = (id: string, ids: string[], heavy: string[] = []): Section => ({ id, title: `Section ${id}`, scope: 'model', items: ids.map((entry) => item(entry, heavy.includes(entry) ? { heavy: true } : {})) });
const plain = { failedBefore: () => false, retrying: false, onlyFailed: false };
const everything = (sections: Section[]) => new Set(sections.flatMap((entry) => entry.items.map((checked) => checked.id)));
const idsOf = (tasks: StepTask[]) => tasks.map((task) => task.batch.map((checked) => checked.id));

describe('the steps of a run', () => {
  const sections = [section('s1', ['i01', 'i02', 'i03', 'i04'], ['i02']), section('s2', ['i70', 'i71', 'i72'], ['i71'])];

  it('are those of the checklist, in its order, when they run one at a time', () => {
    expect(idsOf(planSteps(sections, everything(sections), { ...plain, parallel: 1 }))).toEqual([['i01', 'i03', 'i04'], ['i02'], ['i70'], ['i72'], ['i71']]);
  });

  it('start with the questions, then the long steps, then the others, when several run at the same time, and keep the order of the checklist within each kind', () => {
    expect(idsOf(planSteps(sections, everything(sections), { ...plain, parallel: 2 }))).toEqual([['i70'], ['i02'], ['i71'], ['i01', 'i03', 'i04'], ['i72']]);
  });

  it('say which of them prepare the questions, need them, use them, read the findings, time queries or run live queries', () => {
    const wide = [section('s1', ['i02', 'i70', 'i71', 'i72', 'i76', 'i47', 'i53', 'i07', 'i74'], ['i02', 'i71', 'i47', 'i07', 'i74'])];
    const steps = planSteps(wide, everything(wide), { ...plain, parallel: 2 });
    const byFirst = (id: string) => steps.find((step) => step.batch[0].id === id) as StepTask;
    expect([byFirst('i70').gate, byFirst('i70').needsQuestions]).toEqual([true, false]);
    expect([byFirst('i71').needsQuestions, byFirst('i71').heavy, byFirst('i71').gate]).toEqual([true, true, false]);
    expect(steps.find((step) => step.batch.some((checked) => checked.id === 'i72'))?.needsQuestions).toBe(true);
    expect(steps.find((step) => step.batch.some((checked) => checked.id === 'i76'))?.usesQuestions).toBe(true);
    expect(steps.find((step) => step.batch.some((checked) => checked.id === 'i53'))?.last).toBe(true);
    expect([byFirst('i07').timed, byFirst('i74').timed, byFirst('i74').needsQuestions, byFirst('i07').last]).toEqual([true, true, true, false]);
    expect(byFirst('i02')).toMatchObject({ gate: false, needsQuestions: false, usesQuestions: false, last: false, timed: false, heavy: true });
  });

  it('put the steps that time queries, and then those that read the findings so far, after every other step, whatever the order of the checklist', () => {
    const before = [section('s1', ['i47']), section('s2', ['i07']), section('s3', ['i01']), section('s4', ['i02'])];
    expect(idsOf(planSteps(before, everything(before), { ...plain, parallel: 3 }))).toEqual([['i01'], ['i02'], ['i07'], ['i47']]);
    expect(idsOf(planSteps(before, everything(before), { ...plain, parallel: 1 })), 'one at a time keeps the order of the checklist').toEqual([['i47'], ['i07'], ['i01'], ['i02']]);
  });

  it('mark no step as one that must run alone when they run one at a time: the order of the checklist is all there is', () => {
    const wide = [section('s1', ['i47', 'i07', 'i74', 'i53'], ['i47', 'i07', 'i74'])];
    const steps = planSteps(wide, everything(wide), { ...plain, parallel: 1 });
    expect(steps.map((step) => [step.last, step.timed])).toEqual(steps.map(() => [false, false]));
  });

  it('leave out the checks that are not asked for, and a section that has none left', () => {
    expect(idsOf(planSteps(sections, new Set(['i03', 'i72']), { ...plain, parallel: 1 }))).toEqual([['i03'], ['i72']]);
  });

  it('give a check that failed before a step of its own when failed checks are retried', () => {
    const retry = [section('s1', ['i01', 'i02', 'i03', 'i04'])];
    const steps = planSteps(retry, new Set(['i01', 'i03', 'i04']), { failedBefore: (id) => id === 'i03', retrying: true, onlyFailed: false, parallel: 1 });
    expect(idsOf(steps)).toEqual([['i03'], ['i01', 'i04']]);
    expect(steps[0].alone.has('i03')).toBe(true);
  });
});

describe('how many steps run at the same time', () => {
  it('is what the browser kept, from one to four, and two when it kept nothing usable', () => {
    expect([DEFAULT_PARALLEL, MAX_PARALLEL]).toEqual([3, 4]);
    expect(['1', '2', '3', '4', ' 3 ', 4, 1].map(parallelFrom)).toEqual([1, 2, 3, 4, 3, 4, 1]);
    for (const stored of [null, undefined, '', '0', '5', '-1', '2.5', 'many', 2.5, 0, 9, Number.NaN, {}]) expect(parallelFrom(stored), String(stored)).toBe(DEFAULT_PARALLEL);
  });
});

/** Steps that end when the test says so, and that remember when they began and ended. */
function drive(names: string[], flags: Partial<Record<string, Partial<StepTask>>> = {}) {
  const tasks: StepTask[] = names.map((name) => ({
    batch: [item(name)], section: section('s1', [name]), alone: new Set<string>(), gate: false, needsQuestions: false, usesQuestions: false, last: false, timed: false, heavy: false, ...flags[name],
  }));
  const log: string[] = [];
  const ends = new Map<string, () => void>();
  const failures = new Map<string, unknown>();
  const lanes: Record<string, number> = {};
  let running = 0;
  let most = 0;
  const run = async (task: StepTask, lane: number) => {
    const name = task.batch[0].id;
    log.push(`start ${name}`);
    lanes[name] = lane;
    running += 1;
    most = Math.max(most, running);
    await new Promise<void>((resolve) => ends.set(name, resolve));
    running -= 1;
    log.push(`end ${name}`);
    if (failures.has(name)) throw failures.get(name);
  };
  const settle = async () => { for (let turn = 0; turn < 20; turn++) await Promise.resolve(); };
  return {
    tasks, log, run, settle, failures, lanes, most: () => most,
    end: async (name: string) => { ends.get(name)?.(); ends.delete(name); await settle(); },
    started: () => log.filter((line) => line.startsWith('start')).map((line) => line.slice(6)),
  };
}

describe('running the steps', () => {
  it('gives each running step the lowest lane that no running step holds, so that one at a time is always lane 1', async () => {
    const steps = drive(['a', 'b', 'c', 'd', 'e']);
    const done = runSteps(steps.tasks, { concurrency: () => 3, run: steps.run, stopped: () => false, prepared: () => true });
    await steps.settle();
    expect(steps.lanes).toEqual({ a: 1, b: 2, c: 3 });
    await steps.end('b');
    expect(steps.lanes.d, 'the lane that was left is taken, not the ones that are still held').toBe(2);
    await steps.end('a');
    expect(steps.lanes.e).toBe(1);
    for (const name of ['c', 'd', 'e']) await steps.end(name);
    await done;
    const alone = drive(['x', 'y', 'z']);
    const sequential = runSteps(alone.tasks, { concurrency: () => 1, run: alone.run, stopped: () => false, prepared: () => true });
    for (const name of ['x', 'y', 'z']) { await alone.settle(); await alone.end(name); }
    await sequential;
    expect(alone.lanes).toEqual({ x: 1, y: 1, z: 1 });
  });

  it('never runs more than the number that is asked for, and starts the next one as soon as one ends', async () => {
    const steps = drive(['a', 'b', 'c', 'd', 'e']);
    const done = runSteps(steps.tasks, { concurrency: () => 2, run: steps.run, stopped: () => false, prepared: () => true });
    await steps.settle();
    expect(steps.started()).toEqual(['a', 'b']);
    await steps.end('b');
    expect(steps.started()).toEqual(['a', 'b', 'c']);
    await steps.end('a');
    await steps.end('c');
    await steps.end('d');
    await steps.end('e');
    await done;
    expect(steps.most()).toBe(2);
    expect(steps.started()).toEqual(['a', 'b', 'c', 'd', 'e']);
  });

  it('runs them one after another when one is asked for, in the order given', async () => {
    const steps = drive(['a', 'b', 'c']);
    const done = runSteps(steps.tasks, { concurrency: () => 1, run: steps.run, stopped: () => false, prepared: () => true });
    for (const name of ['a', 'b', 'c']) {
      await steps.settle();
      expect(steps.started().at(-1)).toBe(name);
      expect(steps.log.filter((line) => line.startsWith('start')).length - steps.log.filter((line) => line.startsWith('end')).length).toBe(1);
      await steps.end(name);
    }
    await done;
    expect(steps.most()).toBe(1);
  });

  it('reads the number again each time a step ends, so that it can be lowered while the run goes on', async () => {
    const steps = drive(['a', 'b', 'c', 'd', 'e', 'f']);
    let allowed = 3;
    const done = runSteps(steps.tasks, { concurrency: () => allowed, run: steps.run, stopped: () => false, prepared: () => true });
    await steps.settle();
    expect(steps.started()).toEqual(['a', 'b', 'c']);
    allowed = 1;
    await steps.end('a');
    await steps.end('b');
    expect(steps.started(), 'two are still running above the new limit of one, so nothing new begins').toEqual(['a', 'b', 'c']);
    await steps.end('c');
    expect(steps.started()).toEqual(['a', 'b', 'c', 'd']);
    for (const name of ['d', 'e', 'f']) await steps.end(name);
    await done;
    expect(steps.started()).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
  });

  it('starts a step that needs the questions only after the step that prepares them has ended, whatever its place in the list', async () => {
    const steps = drive(['need', 'other', 'gate', 'also'], { need: { needsQuestions: true }, gate: { gate: true } });
    const done = runSteps(steps.tasks, { concurrency: () => 4, run: steps.run, stopped: () => false, prepared: () => true });
    await steps.settle();
    expect(steps.started(), 'the dependent waits; the others go').toEqual(['other', 'gate', 'also']);
    await steps.end('other');
    await steps.end('also');
    expect(steps.started()).not.toContain('need');
    await steps.end('gate');
    expect(steps.started()).toContain('need');
    await steps.end('need');
    await done;
  });

  it('leaves out the steps that need the questions when none exist after it, and still runs those that only use them', async () => {
    const steps = drive(['gate', 'need', 'use', 'plain'], { gate: { gate: true }, need: { needsQuestions: true }, use: { usesQuestions: true } });
    const done = runSteps(steps.tasks, { concurrency: () => 4, run: steps.run, stopped: () => false, prepared: () => false });
    await steps.settle();
    expect(steps.started()).toEqual(['gate', 'plain']);
    await steps.end('gate');
    await steps.end('plain');
    expect(steps.started()).toEqual(['gate', 'plain', 'use']);
    await steps.end('use');
    await done;
    expect(steps.started(), 'the one that needs the questions never ran').not.toContain('need');
  });

  it('runs the steps that read the findings so far only when nothing else is left, and one after the other', async () => {
    const steps = drive(['last1', 'a', 'last2', 'b'], { last1: { last: true }, last2: { last: true } });
    const done = runSteps(steps.tasks, { concurrency: () => 4, run: steps.run, stopped: () => false, prepared: () => true });
    await steps.settle();
    expect(steps.started()).toEqual(['a', 'b']);
    await steps.end('a');
    expect(steps.started(), 'one step is still running').toEqual(['a', 'b']);
    await steps.end('b');
    expect(steps.started(), 'the first of them goes alone').toEqual(['a', 'b', 'last1']);
    await steps.end('last1');
    expect(steps.started(), 'the second reads what the first saved').toEqual(['a', 'b', 'last1', 'last2']);
    await steps.end('last2');
    await done;
    expect(steps.most()).toBe(2);
  });

  it('runs the steps that time queries alone, after the others and before those that read the findings so far', async () => {
    const steps = drive(['last', 'timed1', 'a', 'timed2', 'b'], { last: { last: true }, timed1: { timed: true }, timed2: { timed: true } });
    const done = runSteps(steps.tasks, { concurrency: () => 4, run: steps.run, stopped: () => false, prepared: () => true });
    await steps.settle();
    expect(steps.started()).toEqual(['a', 'b']);
    await steps.end('a');
    await steps.end('b');
    expect(steps.started(), 'nothing else runs with a step that times queries').toEqual(['a', 'b', 'timed1']);
    await steps.end('timed1');
    expect(steps.started()).toEqual(['a', 'b', 'timed1', 'timed2']);
    await steps.end('timed2');
    expect(steps.started()).toEqual(['a', 'b', 'timed1', 'timed2', 'last']);
    await steps.end('last');
    await done;
    expect(steps.most()).toBe(2);
  });

  it('waits for the questions before a step that times queries and needs them, and still runs it alone', async () => {
    const steps = drive(['timed', 'gate', 'a'], { timed: { timed: true, needsQuestions: true }, gate: { gate: true } });
    const done = runSteps(steps.tasks, { concurrency: () => 4, run: steps.run, stopped: () => false, prepared: () => true });
    await steps.settle();
    expect(steps.started()).toEqual(['gate', 'a']);
    await steps.end('gate');
    expect(steps.started(), 'a is still running').toEqual(['gate', 'a']);
    await steps.end('a');
    expect(steps.started()).toEqual(['gate', 'a', 'timed']);
    await steps.end('timed');
    await done;
  });

  it('starts nothing new once the person stopped it, lets the steps that run end, and then ends', async () => {
    const steps = drive(['a', 'b', 'c']);
    let stopped = false;
    const done = runSteps(steps.tasks, { concurrency: () => 2, run: steps.run, stopped: () => stopped, prepared: () => true });
    await steps.settle();
    stopped = true;
    await steps.end('a');
    await steps.end('b');
    await done;
    expect(steps.started()).toEqual(['a', 'b']);
  });

  it('stops starting steps when one fails, lets the others end, and throws the first failure', async () => {
    const steps = drive(['a', 'b', 'c', 'd']);
    steps.failures.set('a', new Error('first'));
    steps.failures.set('b', new Error('second'));
    let outcome: unknown;
    const done = runSteps(steps.tasks, { concurrency: () => 2, run: steps.run, stopped: () => false, prepared: () => true }).catch((error: unknown) => { outcome = error; });
    await steps.settle();
    await steps.end('a');
    expect(steps.started(), 'a failure keeps the next step from being started').toEqual(['a', 'b']);
    expect(outcome, 'it is only thrown once the step that is still running has ended').toBeUndefined();
    await steps.end('b');
    await done;
    expect(outcome).toEqual(new Error('first'));
    expect(steps.started()).toEqual(['a', 'b']);
  });

  it('ends at once when there is nothing to run', async () => {
    await expect(runSteps([], { concurrency: () => 3, run: async () => undefined, stopped: () => false, prepared: () => true })).resolves.toBeUndefined();
  });

  it('treats a number that is not usable as one step at a time', async () => {
    const steps = drive(['a', 'b']);
    const done = runSteps(steps.tasks, { concurrency: () => Number.NaN, run: steps.run, stopped: () => false, prepared: () => true });
    await steps.settle();
    expect(steps.started()).toEqual(['a']);
    await steps.end('a');
    await steps.end('b');
    await done;
  });
});

describe('what the page knows about the findings', () => {
  const found = (itemId: string, status: string, updatedAt?: string): Finding => ({ itemId, status, headline: status, evidence: '', recommendation: '', fixable: false, ...(updatedAt ? { updatedAt } : {}) });

  it('keeps the verdict that was saved last, whatever the order in which the answers come in', () => {
    const newer = [found('i01', 'pass', '2026-11-23T10:00:10.000Z'), found('i02', 'fail', '2026-11-23T10:00:20.000Z')];
    const older = [found('i01', 'fail', '2026-11-23T10:00:05.000Z')];
    expect(mergeFindings(newer, older).map((entry) => [entry.itemId, entry.status])).toEqual([['i01', 'pass'], ['i02', 'fail']]);
    expect(mergeFindings(older, newer).map((entry) => [entry.itemId, entry.status])).toEqual([['i01', 'pass'], ['i02', 'fail']]);
  });

  it('keeps a check that an answer does not mention, and adds one that is new', () => {
    const known = [found('i01', 'pass', '2026-11-23T10:00:10.000Z')];
    const merged = mergeFindings(known, [found('i02', 'warn', '2026-11-23T10:00:11.000Z')]);
    expect(merged.map((entry) => entry.itemId).sort()).toEqual(['i01', 'i02']);
  });

  it('takes the answer when the stamps are equal, and one with a stamp over one without', () => {
    expect(mergeFindings([found('i01', 'warn', '2026-11-23T10:00:10.000Z')], [found('i01', 'pass', '2026-11-23T10:00:10.000Z')])[0].status).toBe('pass');
    expect(mergeFindings([found('i01', 'warn')], [found('i01', 'pass', '2026-11-23T10:00:10.000Z')])[0].status).toBe('pass');
    expect(mergeFindings([found('i01', 'warn', '2026-11-23T10:00:10.000Z')], [found('i01', 'pass')])[0].status, 'a verdict without a stamp is never newer than one with a stamp').toBe('warn');
    expect(mergeFindings([found('i01', 'warn', 'not a date')], [found('i01', 'pass', 'also not')])[0].status).toBe('pass');
  });
});

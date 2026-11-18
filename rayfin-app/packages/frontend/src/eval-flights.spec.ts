import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EvalState } from '@/eval-data';
import {
  endedCount, flightOf, forgetAllFlights, forgetFlight, kindOf, leaveFlight, lookForResult, lookingTiming, progressed, STOPPED, stillWaiting, trackStep, type Owner, type StepKind,
} from '@/evaluate/flights';
import { leftStepNotice } from '@/evaluate/labels';
import { LostStepError } from '@/session-recovery';
import { evalState, finishedState, latch, qid, question, questions, result, runSummary } from '@/test/fixtures-eval';

const RUN = 'run-7';
const ALL_BATCHES = [0, 1, 2, 3, 4];
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const sleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });
const unauthorized = () => Object.assign(new Error('HTTP Error 401'), { status: 401 });

/** A set with `count` questions that were written in the given batches. */
const written = (count: number, batches: number[]) => evalState({ questions: questions(count), set: { approved: true, source: 'generated', context: '', targetCount: 25, batchesDone: batches } });
/** A run that did not finish, with `answered` of its five questions answered. */
const unfinished = (answered: number, over: Partial<ReturnType<typeof runSummary>> = {}) => evalState({
  questions: questions(5), set: { approved: true, source: 'generated', context: '', targetCount: 25, batchesDone: ALL_BATCHES },
  runs: [runSummary('ev-1', { status: 'running', finishedAt: undefined, questionCount: 5, answered, ...over })], latestRunId: 'ev-1',
  results: Array.from({ length: answered }, (_, index) => result(qid(index + 1), 'ev-1')),
});

let page: Owner;
beforeEach(() => {
  forgetAllFlights();
  lookingTiming.forMs = 4 * 60_000;
  lookingTiming.everyMs = 5;
  lookingTiming.now = () => Date.now();
  page = { current: true };
});
afterEach(() => {
  forgetAllFlights();
});

/** Starts steps on `page`, leaves the page while they run, and gives the means to end them one by one. */
function leave(kinds: StepKind[] = ['write'], before: EvalState | undefined = written(5, [0])) {
  const gates = kinds.map(() => latch<unknown>());
  const steps = kinds.map((kind, index) => trackStep(RUN, page, kind, () => gates[index].opened).catch(() => undefined));
  page.current = false;
  leaveFlight(RUN, page, before);
  return {
    flight: flightOf(RUN)!,
    end: async (index = 0, ...value: [unknown?]) => { gates[index].open(value.length ? value[0] : 'answer'); await steps[index]; },
    fail: async (failure: unknown, index = 0) => { gates[index].fail(failure); await steps[index]; },
  };
}

describe('remembering the steps that are running when a page is left', () => {
  it('hands on the result of a step, and its failure, as they are', async () => {
    await expect(trackStep(RUN, page, 'save', async () => 7)).resolves.toBe(7);
    const failure = new Error('The server said no.');
    await expect(trackStep(RUN, page, 'save', async () => { throw failure; })).rejects.toBe(failure);
    await expect(trackStep(RUN, page, 'save', () => { throw failure; })).rejects.toBe(failure);
  });

  it('keeps nothing for a page that was still open when its steps ended', async () => {
    await trackStep(RUN, page, 'write', async () => 1);
    leaveFlight(RUN, page, written(5, [0]));
    expect(flightOf(RUN)).toBeUndefined();
  });

  it('hands over the steps that are still running when the page is left, with what the page knew', async () => {
    const known = written(5, [0]);
    const { flight, end } = leave(['write'], known);
    expect(flight.before).toBe(known);
    expect(kindOf(flight)).toBe('write');
    expect(endedCount(flight)).toBe(0);
    await end();
    expect(endedCount(flight)).toBe(1);
    expect(flightOf(RUN)).toBe(flight);
  });

  it('hands over only the steps of the page that was left, and of that evaluation', async () => {
    const other: Owner = { current: true };
    const gates = [latch<void>(), latch<void>(), latch<void>()];
    const steps = [
      trackStep(RUN, page, 'write', () => gates[0].opened),
      trackStep(RUN, other, 'save', () => gates[1].opened),
      trackStep('run-8', page, 'save', () => gates[2].opened),
    ];
    leaveFlight(RUN, page, undefined);
    expect(flightOf(RUN)?.calls.map((call) => call.kind)).toEqual(['write']);
    expect(flightOf('run-8')).toBeUndefined();
    gates.forEach((gate) => gate.open());
    await Promise.all(steps);
  });

  it('says what the steps were doing by the one that was sent last', async () => {
    const { flight } = leave(['save', 'run', 'write']);
    expect(kindOf(flight)).toBe('write');
  });

  it('tells whoever waits each time one of the steps ends', async () => {
    const { flight, end } = leave(['write', 'write']);
    const told = vi.fn();
    flight.listeners.add(told);
    await end(0);
    expect(told).toHaveBeenCalledTimes(1);
    await end(1);
    expect(told).toHaveBeenCalledTimes(2);
  });

  const endings: [string, unknown, boolean][] = [
    ['ends with an answer', 'answer', false],
    ['comes back empty after its page was left, which was what cut it short', undefined, true],
    ['fails in a way that says nothing about the server', new Error('UserThrown: The assistant could not write the questions.'), false],
    ['gets no answer because the request timed out', new Error('Request timed out after 245000ms'), true],
    ['gets no answer because the connection dropped', new TypeError('Failed to fetch'), true],
    ['gave up waiting for the server on its own', new LostStepError('The server did not answer.'), true],
  ];
  it.each(endings)('knows whether the server may be carrying on with a step that %s', async (_name, ending, unsure) => {
    const { flight, end, fail } = leave(['run']);
    if (ending instanceof Error) await fail(ending);
    else await end(0, ending);
    expect(flight.calls[0].unsure).toBe(unsure);
  });

  it('forgets the steps once the page that came back has what they did', () => {
    const { flight } = leave();
    expect(flightOf(RUN)).toBe(flight);
    forgetFlight(flight);
    expect(flightOf(RUN)).toBeUndefined();
  });

  it('forgets the steps once the time for them is over', () => {
    leave();
    lookingTiming.now = () => Date.now() + lookingTiming.forMs;
    expect(flightOf(RUN)).toBeUndefined();
  });

  it('does not let one page forget the steps of another that was left later', async () => {
    const { flight: first } = leave();
    const later: Owner = { current: true };
    const gate = latch<void>();
    void trackStep(RUN, later, 'save', () => gate.opened);
    leaveFlight(RUN, later, undefined);
    const second = flightOf(RUN)!;
    expect(second).not.toBe(first);
    forgetFlight(first);
    expect(flightOf(RUN)).toBe(second);
    gate.open();
  });

  it('carries the steps of an earlier page that are still running over to the flight of the next one', async () => {
    const { flight: first, end } = leave(['write']);
    const later: Owner = { current: true };
    const gate = latch<void>();
    const step = trackStep(RUN, later, 'save', () => gate.opened);
    leaveFlight(RUN, later, undefined);
    const second = flightOf(RUN)!;
    expect(second.calls.map((call) => call.kind)).toEqual(['write', 'save']);
    const told = vi.fn();
    second.listeners.add(told);
    await end();
    expect(told).toHaveBeenCalledTimes(1);
    expect(first.calls[0].flight).toBe(second);
    gate.open();
    await step;
  });
});

describe('telling what a step changed', () => {
  const base = written(5, [0]);
  const changed = (change: (state: EvalState) => void) => {
    const next = copy(base);
    change(next);
    return next;
  };

  it('sees a change in what the server holds, and takes it that there is one when it has nothing to compare with', () => {
    expect(progressed(undefined, base)).toBe(true);
    expect(progressed(base, copy(base))).toBe(false);
    expect(progressed(base, changed((state) => { state.set.updatedAt = '2026-11-10T10:00:00.000Z'; }))).toBe(true);
    expect(progressed(base, changed((state) => { state.set.batchesDone.push(1); }))).toBe(true);
    expect(progressed(base, changed((state) => { state.questions.push(question(6)); }))).toBe(true);
    expect(progressed(base, changed((state) => { state.results.push(result('q01', 'ev-1')); }))).toBe(true);
    expect(progressed(base, changed((state) => { state.runs.push(runSummary('ev-1', { status: 'running' })); }))).toBe(true);
    expect(progressed(unfinished(1), unfinished(2))).toBe(true);
    expect(progressed(unfinished(2), unfinished(2, { status: 'stopped' }))).toBe(true);
  });

  it('keeps waiting while a step runs, and after one that ended after the state was asked for', async () => {
    const { flight, end } = leave(['write'], base);
    expect(stillWaiting(flight, base, 0)).toBe(true);
    await end();
    expect(stillWaiting(flight, base, 0)).toBe(true);
    expect(stillWaiting(flight, base, 1)).toBe(false);
  });

  it('keeps waiting for a step that never answered until the state shows something new', async () => {
    const { flight, fail } = leave(['write'], base);
    await fail(new TypeError('Failed to fetch'));
    expect(stillWaiting(flight, base, 1)).toBe(true);
    expect(stillWaiting(flight, changed((state) => { state.questions.push(question(6)); }), 1)).toBe(false);
  });
});

describe('waiting for the steps that were left running', () => {
  const before = written(5, [0]);
  const after = written(10, [0, 1]);
  let signal: AbortController;
  beforeEach(() => { signal = new AbortController(); });
  afterEach(() => { signal.abort(); });

  it('is done at once when no step runs and the state was asked for after the last one ended', async () => {
    const { flight, end } = leave(['save'], before);
    await end();
    const load = vi.fn(async () => after);
    const onState = vi.fn();
    await expect(lookForResult({ flight, first: { state: after, ended: 1 }, load, onState, signal: signal.signal })).resolves.toBe('finished');
    expect(load).not.toHaveBeenCalled();
    expect(onState).not.toHaveBeenCalled();
  });

  it('waits for the step to end, then loads the state once more and is done', async () => {
    const { flight, end } = leave(['write'], before);
    const load = vi.fn(async () => after);
    const onState = vi.fn();
    const looking = lookForResult({ flight, first: { state: before, ended: 0 }, load, onState, signal: signal.signal });
    await sleep(30);
    expect(load).not.toHaveBeenCalled();
    await end();
    await expect(looking).resolves.toBe('finished');
    expect(load).toHaveBeenCalledTimes(1);
    expect(onState).toHaveBeenCalledWith(after);
  });

  it('loads the state again each time one of several steps ends, and is done when the last has ended', async () => {
    const { flight, end } = leave(['run', 'run'], before);
    const second = written(7, [0]);
    const load = vi.fn<() => Promise<EvalState>>().mockResolvedValueOnce(second).mockResolvedValueOnce(after);
    const onState = vi.fn();
    let done = false;
    const looking = lookForResult({ flight, first: { state: before, ended: 0 }, load, onState, signal: signal.signal }).then((outcome) => { done = true; return outcome; });
    await end(0);
    await vi.waitFor(() => expect(onState).toHaveBeenCalledWith(second));
    await sleep(20);
    expect(done).toBe(false);
    await end(1);
    await expect(looking).resolves.toBe('finished');
    expect(load).toHaveBeenCalledTimes(2);
    expect(onState).toHaveBeenLastCalledWith(after);
  });

  it('asks for the state again and again after a step that never answered, until it shows something new', async () => {
    const { flight, fail } = leave(['write'], before);
    await fail(new TypeError('Failed to fetch'));
    const load = vi.fn<() => Promise<EvalState>>().mockResolvedValueOnce(before).mockResolvedValueOnce(copy(before)).mockResolvedValueOnce(copy(before)).mockResolvedValue(after);
    await expect(lookForResult({ flight, first: { state: before, ended: 1 }, load, onState: vi.fn(), signal: signal.signal })).resolves.toBe('finished');
    expect(load).toHaveBeenCalledTimes(4);
  });

  it('gives up when the time for the step is over', async () => {
    lookingTiming.forMs = 60;
    const { flight } = leave(['write'], before);
    const load = vi.fn(async () => before);
    await expect(lookForResult({ flight, first: { state: before, ended: 0 }, load, onState: vi.fn(), signal: signal.signal })).resolves.toBe('expired');
  });

  it('gives up on a step that never answered when the time for it is over, too', async () => {
    lookingTiming.forMs = 60;
    const { flight, fail } = leave(['write'], before);
    await fail(new Error('Request timed out after 245000ms'));
    const load = vi.fn(async () => before);
    await expect(lookForResult({ flight, first: { state: before, ended: 1 }, load, onState: vi.fn(), signal: signal.signal })).resolves.toBe('expired');
    expect(load).toHaveBeenCalled();
  });

  it('stops at once when the person stops waiting, and says so', async () => {
    const { flight } = leave(['write'], before);
    const load = vi.fn(async () => after);
    const looking = lookForResult({ flight, first: { state: before, ended: 0 }, load, onState: vi.fn(), signal: signal.signal });
    await sleep(10);
    signal.abort(STOPPED);
    await expect(looking).resolves.toBe('stopped');
    expect(load).not.toHaveBeenCalled();
  });

  it('stops at once when the page is gone, and says so', async () => {
    const { flight } = leave(['write'], before);
    const looking = lookForResult({ flight, first: { state: before, ended: 0 }, load: async () => after, onState: vi.fn(), signal: signal.signal });
    await sleep(10);
    signal.abort();
    await expect(looking).resolves.toBe('gone');
  });

  it('does not wait at all when it was stopped before it began', async () => {
    const { flight } = leave(['write'], before);
    signal.abort(STOPPED);
    await expect(lookForResult({ flight, first: { state: before, ended: 0 }, load: async () => after, onState: vi.fn(), signal: signal.signal })).resolves.toBe('stopped');
  });

  it('shows nothing that arrives after the wait was stopped', async () => {
    const { flight, end } = leave(['write'], before);
    const arrival = latch<EvalState>();
    const onState = vi.fn();
    const looking = lookForResult({ flight, first: { state: before, ended: 0 }, load: () => arrival.opened, onState, signal: signal.signal });
    await end();
    await sleep(10);
    signal.abort(STOPPED);
    arrival.open(after);
    await expect(looking).resolves.toBe('stopped');
    expect(onState).not.toHaveBeenCalled();
  });

  it('asks again after a look that did not get through', async () => {
    const { flight, end } = leave(['save'], before);
    const load = vi.fn<() => Promise<EvalState>>().mockRejectedValueOnce(new Error('The network is down.')).mockResolvedValue(after);
    const looking = lookForResult({ flight, first: { state: before, ended: 0 }, load, onState: vi.fn(), signal: signal.signal });
    await end();
    await expect(looking).resolves.toBe('finished');
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('hands on a session that has ended, which is the one failure that no look can get over', async () => {
    const { flight, end } = leave(['save'], before);
    const looking = lookForResult({ flight, first: { state: before, ended: 0 }, load: async () => { throw unauthorized(); }, onState: vi.fn(), signal: signal.signal });
    await end();
    await expect(looking).rejects.toThrow('HTTP Error 401');
  });
});

describe('what the page says about a step it came back to', () => {
  const same = written(5, [0]);

  it('says that nothing was saved when the server holds what the page knew', () => {
    for (const kind of ['write', 'run', 'save'] as const) {
      expect(leftStepNotice(kind, same, copy(same), 'finished')).toBe('Nothing new was saved by the step you left. You can try it again.');
    }
  });

  it('says that the page stopped waiting when the time was over, whatever the server holds', () => {
    expect(leftStepNotice('write', same, written(10, [0, 1]), 'expired')).toMatch(/is taking longer than expected, so the page stopped waiting/);
  });

  it('says a change was saved', () => {
    expect(leftStepNotice('save', evalState(), evalState({ questions: questions(1) }), 'finished')).toBe('The change you left has been saved.');
  });

  it('says how many questions the batch left, and points to the button that writes the rest', () => {
    expect(leftStepNotice('write', written(5, [0]), written(10, [0, 1]), 'finished'))
      .toBe('The batch you left has finished: the set holds 10 questions. Choose “Generate the remaining questions” to write the rest.');
  });

  it('points to the review when every batch is written', () => {
    expect(leftStepNotice('write', written(20, [0, 1, 2, 3]), written(25, ALL_BATCHES), 'finished')).toBe('All 5 batches are written: the set holds 25 questions. Review them in step 2.');
  });

  it('does not point to the button when no batch is written', () => {
    expect(leftStepNotice('write', evalState(), evalState({ questions: questions(1) }), 'finished')).toBe('The step you left has finished: the set holds 1 question.');
  });

  it('says how far the run is, and points to the button that carries it on', () => {
    expect(leftStepNotice('run', unfinished(0), unfinished(2), 'finished'))
      .toBe('The step you left has finished: 2 of 5 questions have an answer. Choose “Continue the evaluation” to answer the rest.');
    expect(leftStepNotice('run', unfinished(0), unfinished(2, { status: 'stopped' }), 'finished')).toMatch(/Choose “Continue the evaluation”/);
  });

  it('does not point to the button when the run cannot be carried on', () => {
    expect(leftStepNotice('run', unfinished(0), unfinished(2, { current: false }), 'finished')).toBe('The step you left has finished: 2 of 5 questions have an answer.');
    expect(leftStepNotice('run', unfinished(0), unfinished(2, { status: 'error' }), 'finished')).toBe('The step you left has finished: 2 of 5 questions have an answer.');
  });

  it('points to the results when the run finished', () => {
    expect(leftStepNotice('run', unfinished(4), finishedState(['pass', 'pass', 'fail', 'pass', 'pass']), 'finished')).toBe('The evaluation finished while you were away. The results are in step 4.');
  });

  it('says that the step finished when there is no run to speak of', () => {
    expect(leftStepNotice('run', evalState(), evalState({ questions: questions(2) }), 'finished')).toBe('The step you left has finished.');
  });
});

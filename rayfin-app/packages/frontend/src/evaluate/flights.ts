import type { EvalState } from '@/eval-data';
import { isSessionLost, isStepLost, LostStepError } from '@/session-recovery';

/**
 * A step of the evaluation runs on the server for up to four minutes, and it carries on when the page that asked for it is left. The page that comes
 * back loads the state once, so it would never learn what the step did. This remembers the steps that were still running when a page was left, so
 * that the page that comes back can wait for them and then show what they did.
 */

/** What the step was doing: writing questions, answering them, or saving a change to them. */
export type StepKind = 'write' | 'run' | 'save';

/** An object, so that the specs can shorten the waits and move the clock. */
export const lookingTiming = {
  /** How long a page waits for a step it did not start, counted from when the step was sent: about as long as the longest call the page waits for. */
  forMs: 4 * 60_000,
  /** Between two looks at the state while a step that never answered may still be running on the server. */
  everyMs: 4_000,
  now: () => Date.now(),
};

/** The page that asked for a step: `current` is false once that page has been left. */
export type Owner = { current: boolean };

export interface Call {
  owner: Owner;
  runId: string;
  kind: StepKind;
  startedAt: number;
  ended: boolean;
  /** The step ended without an answer, or was cut short because its page was left: the server may be carrying it out still. */
  unsure: boolean;
  flight?: Flight;
}

/** The steps that were running when a page was left. */
export interface Flight {
  runId: string;
  /** What the page knew when it was left, to tell what the steps changed. */
  before: EvalState | undefined;
  calls: Call[];
  /** Told each time one of the steps ends. */
  listeners: Set<() => void>;
}

const running = new Set<Call>();
const flights = new Map<string, Flight>();

const newest = (flight: Flight) => Math.max(...flight.calls.map((call) => call.startedAt));
const deadline = (flight: Flight) => newest(flight) + lookingTiming.forMs;

/**
 * Runs one step of the page (a call to the server, with the waiting it does for it) and remembers it while it runs, so that a page that is left in
 * the meantime hands it over to the page that comes back. The step itself is not changed: its result, or its failure, reaches the caller as it is.
 */
export function trackStep<T>(runId: string, owner: Owner, kind: StepKind, work: () => Promise<T>): Promise<T> {
  const call: Call = { owner, runId, kind, startedAt: lookingTiming.now(), ended: false, unsure: false };
  running.add(call);
  const end = (unsure: boolean) => {
    call.ended = true;
    call.unsure = unsure;
    running.delete(call);
    call.flight?.listeners.forEach((listener) => listener());
  };
  return (async () => work())().then(
    (value) => {
      // A step that comes back empty after its page was left was cut short by that: the server may still be at it.
      end(!owner.current && value === undefined);
      return value;
    },
    (failure: unknown) => {
      end(isStepLost(failure) || failure instanceof LostStepError);
      throw failure;
    },
  );
}

/** The page was left: the steps it started that are still running belong to the page that comes back. */
export function leaveFlight(runId: string, owner: Owner, before: EvalState | undefined): void {
  const mine = [...running].filter((call) => call.owner === owner && call.runId === runId);
  if (!mine.length) return;
  for (const [key, other] of flights) if (lookingTiming.now() >= deadline(other)) flights.delete(key);
  const earlier = flights.get(runId)?.calls.filter((call) => !call.ended) ?? [];
  const flight: Flight = { runId, before, calls: [...earlier, ...mine], listeners: new Set() };
  for (const call of flight.calls) call.flight = flight;
  flights.set(runId, flight);
}

/** What was still running when this evaluation's page was left, if that is recent enough to be waited for. */
export function flightOf(runId: string): Flight | undefined {
  const flight = flights.get(runId);
  if (flight && lookingTiming.now() >= deadline(flight)) flights.delete(runId);
  return flights.get(runId);
}

/** The page that came back has what the steps did, or has given up on it. */
export function forgetFlight(flight: Flight): void {
  if (flights.get(flight.runId) === flight) flights.delete(flight.runId);
}

/** For the specs: nothing carries over from one test to the next. */
export function forgetAllFlights(): void {
  flights.clear();
  running.clear();
}

export const endedCount = (flight: Flight) => flight.calls.filter((call) => call.ended).length;
/** What the steps were doing: that of the one that was sent last. */
export const kindOf = (flight: Flight): StepKind => flight.calls[flight.calls.length - 1].kind;

const signature = (state: EvalState) => JSON.stringify([
  state.set.updatedAt ?? '', state.set.batchesDone, state.questions.length, state.results.length, state.runs.map((run) => [run.id, run.status, run.answered]),
]);

/** Whether the server holds something that the state the page knew when it was left did not have. Without that state it is taken that it does. */
export const progressed = (before: EvalState | undefined, after: EvalState) => !before || signature(before) !== signature(after);

/**
 * Whether the page still has to wait: a step is still running, a step ended after the state was asked for (so the state may not show what it did), or
 * a step ended without an answer and the state shows nothing new yet (the server may be carrying it out).
 */
export function stillWaiting(flight: Flight, state: EvalState, ended: number): boolean {
  const now = endedCount(flight);
  return now !== ended || now < flight.calls.length || (flight.calls.some((call) => call.unsure) && !progressed(flight.before, state));
}

/** Ends a wait because the person chose to stop it; any other reason means the page is gone. */
export const STOPPED = 'stopped';

export type Looked = 'finished' | 'expired' | 'stopped' | 'gone';

type Look = {
  flight: Flight;
  /** The state the page loaded when it came back, and how many of the steps had ended before it asked for it. */
  first: { state: EvalState; ended: number };
  /** The existing call that loads the state. */
  load: () => Promise<EvalState>;
  /** Every state that is loaded while the page waits. */
  onState: (state: EvalState) => void;
  signal: AbortSignal;
};

/** Resolves after `ms`, or sooner when the wait is stopped or, if a flight is given, when one of its steps ends. */
function pause(ms: number, signal: AbortSignal, flight?: Flight): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      flight?.listeners.delete(done);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, Math.max(0, ms));
    flight?.listeners.add(done);
    signal.addEventListener('abort', done);
  });
}

/**
 * Waits for the steps that were left running and loads the state again each time one of them ends, until none is running and the state shows what
 * they did, the time for them is over, or the wait is stopped. A step that ended without an answer may still be running on the server, so the state
 * is also asked for every `everyMs` until it shows something new. A look that does not get through is asked again; a session that has ended is the
 * one failure that stops the wait, and is handed on.
 */
export async function lookForResult({ flight, first, load, onState, signal }: Look): Promise<Looked> {
  let { state, ended } = first;
  const over = (): Looked => (signal.reason === STOPPED ? 'stopped' : 'gone');
  for (;;) {
    if (signal.aborted) return over();
    if (!stillWaiting(flight, state, ended)) return 'finished';
    const left = deadline(flight) - lookingTiming.now();
    if (left <= 0) return 'expired';
    if (endedCount(flight) === ended) await pause(flight.calls.some((call) => call.unsure) ? Math.min(lookingTiming.everyMs, left) : left, signal, flight);
    if (signal.aborted) return over();
    const seen = endedCount(flight);
    try {
      state = await load();
    } catch (failure) {
      if (isSessionLost(failure)) throw failure;
      await pause(Math.min(lookingTiming.everyMs, left), signal);
      continue;
    }
    if (signal.aborted) return over();
    ended = seen;
    onState(state);
  }
}

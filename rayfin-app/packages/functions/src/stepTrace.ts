import { within } from './deadline.js';
import { writeArtifact, type StoreContext } from './store.js';

/**
 * What the latest step of a review was doing, kept in the database while it runs. A step that disappears (a call the platform
 * dropped, a host that restarted) never writes an error of its own, so this heartbeat is the only record of where it stopped
 * and when it was last alive. It holds item ids, stage names and timings, never model content.
 */
export const STEP_TRACE_ARTIFACT = 'step-trace';
const HEARTBEAT_MS = 10_000;
/** A write that has not answered by now is given up on, so one stuck request cannot keep every later heartbeat from being written. */
const WRITE_MS = 8_000;
/** The last write is part of the response, so a slow database must not hold the answer back for it. */
const FINAL_WRITE_MS = 4_000;
const KEPT_EVENTS = 40;

export interface StepTrace {
  /** Records what the step is doing now; the next heartbeat writes it out. */
  note(event: string): void;
  /** What the trace holds now, as it is written to the database. */
  describe(): Record<string, unknown>;
  /** The latest events as one line, for a message that has to say where the step was when it could not finish. */
  recent(count?: number): string;
  /** Trace writes that failed or timed out, kept in memory because a database that refuses them cannot show them. */
  failures(): { count: number; last?: string };
  /** Writes the final state and stops the heartbeat. It never throws: tracing must not decide how a step ends. */
  finish(outcome: string): Promise<void>;
}

export function startStepTrace(ctx: StoreContext, runId: string, itemIds: string[], options: { heartbeatMs?: number; opening?: string[]; writeMs?: number } = {}): StepTrace {
  const started = Date.now();
  const events: string[] = [];
  let state: 'running' | 'finished' = 'running';
  let failed = 0;
  let lastFailure: string | undefined;
  const note = (event: string) => {
    events.push(`+${Math.round((Date.now() - started) / 1000)}s ${event.replace(/\s+/g, ' ').slice(0, 140)}`);
  };
  const describe = () => ({
    items: itemIds, state, startedAt: new Date(started).toISOString(), lastBeatAt: new Date().toISOString(), events: events.slice(-KEPT_EVENTS),
    ...(failed ? { writesFailed: failed, lastWriteFailure: lastFailure } : {}),
  });
  const snapshot = () => JSON.stringify(describe());
  const fail = (reason: string) => {
    failed++;
    lastFailure = reason.replace(/\s+/g, ' ').slice(0, 140);
  };
  const writeOnce = async () => {
    // The bound abandons the request without cancelling it; a late finish only rewrites the same record.
    const waited = options.writeMs ?? WRITE_MS;
    const answered = await within(waited, writeArtifact(ctx, runId, STEP_TRACE_ARTIFACT, snapshot()).then(
      () => true,
      (error: unknown) => { fail(error instanceof Error ? error.message : 'write failed'); return true; },
    ), false);
    if (!answered) fail(`no answer within ${waited < 1_000 ? `${waited} ms` : `${Math.round(waited / 1_000)}s`}`);
  };
  // One write at a time: a slow database must not queue writes behind the step. Every request marks the trace dirty; the single writer
  // keeps writing until nothing is dirty, and stops (clearing `inFlight`) in the same turn that it decides so, so no request can fall in between.
  let inFlight: Promise<void> | undefined;
  let dirty = false;
  const write = (): Promise<void> => {
    dirty = true;
    inFlight ??= (async () => {
      try {
        while (dirty) {
          dirty = false;
          await writeOnce();
        }
      } finally {
        inFlight = undefined;
      }
    })();
    return inFlight;
  };
  note('started');
  for (const event of options.opening ?? []) note(event);
  void write();
  const timer = setInterval(() => { void write(); }, options.heartbeatMs ?? HEARTBEAT_MS);
  timer.unref();
  return {
    note,
    describe,
    recent: (count = 6) => events.slice(-count).join('; '),
    failures: () => ({ count: failed, last: lastFailure }),
    async finish(outcome) {
      clearInterval(timer);
      note(outcome);
      state = 'finished';
      await within(FINAL_WRITE_MS, write(), undefined);
    },
  };
}

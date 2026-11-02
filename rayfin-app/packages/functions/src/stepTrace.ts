import { within } from './deadline.js';
import { writeArtifact, type StoreContext } from './store.js';

/**
 * What the latest step of a review was doing, kept in the database while it runs. A step that disappears (a call the platform
 * dropped, a host that restarted) never writes an error of its own, so this heartbeat is the only record of where it stopped
 * and when it was last alive. It holds item ids, stage names and timings, never model content.
 */
export const STEP_TRACE_ARTIFACT = 'step-trace';
const HEARTBEAT_MS = 10_000;
/** The last write is part of the response, so a slow database must not hold the answer back for it. */
const FINAL_WRITE_MS = 4_000;
const KEPT_EVENTS = 40;

export interface StepTrace {
  /** Records what the step is doing now; the next heartbeat writes it out. */
  note(event: string): void;
  /** Writes the final state and stops the heartbeat. It never throws: tracing must not decide how a step ends. */
  finish(outcome: string): Promise<void>;
}

export function startStepTrace(ctx: StoreContext, runId: string, itemIds: string[], options: { heartbeatMs?: number } = {}): StepTrace {
  const started = Date.now();
  const events: string[] = [];
  let state: 'running' | 'finished' = 'running';
  const note = (event: string) => {
    events.push(`+${Math.round((Date.now() - started) / 1000)}s ${event.replace(/\s+/g, ' ').slice(0, 140)}`);
  };
  const snapshot = () => JSON.stringify({
    items: itemIds, state, startedAt: new Date(started).toISOString(), lastBeatAt: new Date().toISOString(), events: events.slice(-KEPT_EVENTS),
  });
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
          await writeArtifact(ctx, runId, STEP_TRACE_ARTIFACT, snapshot()).catch(() => undefined);
        }
      } finally {
        inFlight = undefined;
      }
    })();
    return inFlight;
  };
  note('started');
  void write();
  const timer = setInterval(() => { void write(); }, options.heartbeatMs ?? HEARTBEAT_MS);
  timer.unref();
  return {
    note,
    async finish(outcome) {
      clearInterval(timer);
      note(outcome);
      state = 'finished';
      await within(FINAL_WRITE_MS, write(), undefined);
    },
  };
}

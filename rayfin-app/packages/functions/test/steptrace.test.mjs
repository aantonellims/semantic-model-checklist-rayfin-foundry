import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testStore } from './helpers/store.mjs';
import { readArtifact } from '../dist/store.js';
import { startStepTrace, STEP_TRACE_ARTIFACT } from '../dist/stepTrace.js';
import { boundWorkspaceName } from '../dist/workspaceName.js';
import { within } from '../dist/deadline.js';
import { agentBudget } from '../dist/review.js';
import { describeTokenWindow, tokenWindow } from '../dist/sessionToken.js';

const RUN = 'fa000002-0000-4000-8000-00000000e001';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const read = async (ctx) => JSON.parse(await readArtifact(ctx, RUN, STEP_TRACE_ARTIFACT));

/** Polls until the predicate holds, so the tests follow the heartbeat instead of guessing how long a write takes. */
async function until(predicate, message, timeoutMs = 3_000) {
  const stop = Date.now() + timeoutMs;
  for (;;) {
    const value = await predicate().catch(() => undefined);
    if (value) return value;
    if (Date.now() > stop) throw new Error(`Gave up waiting: ${message}`);
    await sleep(10);
  }
}

test('the trace is written at once, follows the heartbeat and is closed with the outcome', async () => {
  const { ctx } = testStore();
  const trace = startStepTrace(ctx, RUN, ['i67', 'i68'], { heartbeatMs: 20 });
  let seen = await until(() => read(ctx), 'the first write');
  assert.deepEqual(seen.items, ['i67', 'i68']);
  assert.equal(seen.state, 'running');
  assert.match(seen.events[0], /^\+0s started$/);

  trace.note('round 1: asking the agent');
  seen = await until(async () => { const value = await read(ctx); return value.events.some((event) => /round 1: asking the agent/.test(event)) && value; }, 'the event to be written');
  const firstBeat = Date.parse(seen.lastBeatAt);
  await until(async () => Date.parse((await read(ctx)).lastBeatAt) > firstBeat, 'the heartbeat to move lastBeatAt on');

  await trace.finish('answered');
  seen = await read(ctx);
  assert.equal(seen.state, 'finished');
  assert.match(seen.events.at(-1), /answered$/);
  const closedAt = seen.lastBeatAt;
  await sleep(120);
  assert.equal((await read(ctx)).lastBeatAt, closedAt, 'no heartbeat is written after the step is closed');
});

test('only the latest events are kept, each flattened to one short line', async () => {
  const { ctx } = testStore();
  const trace = startStepTrace(ctx, RUN, ['i01'], { heartbeatMs: 1_000_000 });
  for (let index = 0; index < 60; index++) trace.note(`event ${index}`);
  trace.note(`a\n   long ${'x'.repeat(400)}`);
  await trace.finish('answered');
  const seen = await read(ctx);
  assert.equal(seen.events.length, 40);
  assert.match(seen.events.at(-1), /answered$/);
  assert.ok(seen.events.every((event) => !event.includes('\n') && event.length <= 150), 'one short line per event');
  assert.ok(!seen.events.some((event) => /event 0$/.test(event)), 'the oldest events are dropped');
});

test('tracing never fails or delays a step when the database is down', async () => {
  const { ctx } = testStore();
  const broken = { ...ctx, getDataClient: () => ({ AgentArtifact: { select: () => { throw new Error('database down'); }, create: async () => { throw new Error('database down'); }, delete: async () => undefined } }) };
  const trace = startStepTrace(broken, RUN, ['i01'], { heartbeatMs: 10 });
  trace.note('still running');
  await sleep(50);
  const started = Date.now();
  await trace.finish('answered');
  assert.ok(Date.now() - started < 1_000);
});

test('a slow database is never asked for more than one write at a time, and the answer does not wait for it', async () => {
  const { ctx } = testStore();
  const data = ctx.getDataClient();
  let running = 0;
  let overlapped = false;
  let creates = 0;
  const slow = {
    ...ctx,
    getDataClient: () => ({
      AgentArtifact: {
        ...data.AgentArtifact,
        create: async (row) => {
          creates++;
          running++;
          overlapped ||= running > 1;
          await sleep(60);
          running--;
          return data.AgentArtifact.create(row);
        },
      },
    }),
  };
  const trace = startStepTrace(slow, RUN, ['i01'], { heartbeatMs: 5 });
  await sleep(300);
  const before = creates;
  assert.equal(overlapped, false, 'writes never overlap');
  assert.ok(before <= 8, `writes are folded together instead of queueing (${before})`);
  const started = Date.now();
  await trace.finish('answered');
  assert.ok(Date.now() - started < 2_000);
});

test('the closing write is never lost, whatever the timing of the write that is already running', async () => {
  // Sweeps how long a write takes and how soon the step ends, in microtask ticks, so every alignment of the two is covered.
  for (let delay = 0; delay <= 8; delay++) {
    for (let wait = 0; wait <= 24; wait++) {
      const { ctx } = testStore();
      const data = ctx.getDataClient();
      const slowed = {
        ...ctx,
        getDataClient: () => ({ AgentArtifact: { ...data.AgentArtifact, create: async (row) => {
          for (let tick = 0; tick < delay; tick++) await Promise.resolve();
          return data.AgentArtifact.create(row);
        } } }),
      };
      const trace = startStepTrace(slowed, RUN, ['i01'], { heartbeatMs: 1_000_000 });
      for (let tick = 0; tick < wait; tick++) await Promise.resolve();
      await trace.finish('answered');
      const seen = await read(ctx);
      assert.equal(seen.state, 'finished', `a write that takes ${delay} ticks, a step that ends after ${wait}`);
      assert.match(seen.events.at(-1), /answered$/);
    }
  }
});

test('within gives the fallback to a slow or failed answer and leaves no timer behind', async () => {
  assert.equal(await within(1_000, Promise.resolve('value'), 'fallback'), 'value');
  assert.equal(await within(20, new Promise(() => undefined), 'fallback'), 'fallback');
  assert.equal(await within(1_000, Promise.reject(new Error('no')), 'fallback'), 'fallback');
});

test('the workspace name is looked up within a bound, and only a real name is remembered', async () => {
  const calls = [];
  const answers = [() => new Promise(() => undefined), () => Promise.reject(new Error('Fabric is busy')), async () => 'Lab workspace', async () => 'never asked again'];
  const model = { workspaceId: 'workspace-id', getWorkspaceName() { calls.push(this); return answers[calls.length - 1](); } };
  boundWorkspaceName(model, 20);
  assert.equal(await model.getWorkspaceName(), 'workspace-id', 'a lookup that hangs ends at the bound with the id as fallback');
  assert.equal(await model.getWorkspaceName(), 'workspace-id', 'a failed lookup falls back as well');
  assert.equal(await model.getWorkspaceName(), 'Lab workspace', 'a failure is not remembered, so the next lookup can succeed');
  assert.equal(await model.getWorkspaceName(), 'Lab workspace');
  assert.equal(calls.length, 3, 'once known, the name is not asked for again');
  assert.ok(calls.every((caller) => caller === model), 'the original lookup keeps its receiver');
});

test('the opening notes are part of the very first write', async () => {
  const { ctx } = testStore();
  const trace = startStepTrace(ctx, RUN, ['i01'], { heartbeatMs: 1_000_000, opening: ['session token: 600s left of 3600s'] });
  const seen = await until(() => read(ctx), 'the first write');
  assert.match(seen.events[0], /^\+0s started$/);
  assert.match(seen.events[1], /^\+0s session token: 600s left of 3600s$/);
  await trace.finish('answered');
});

test('writes the database refuses are counted in memory and written out once it answers again', async () => {
  const { ctx } = testStore();
  const data = ctx.getDataClient();
  let down = true;
  const flaky = { ...ctx, getDataClient: () => ({ AgentArtifact: { ...data.AgentArtifact, select: (fields) => {
    if (down) throw new Error('HTTP Error 401');
    return data.AgentArtifact.select(fields);
  } } }) };
  const trace = startStepTrace(flaky, RUN, ['i01'], { heartbeatMs: 10 });
  trace.note('the agent is working');
  await until(async () => trace.failures().count >= 3, 'the refused writes to be counted');
  assert.equal(trace.failures().last, 'HTTP Error 401');
  assert.match(trace.recent(), /started; \+\d+s the agent is working$/);
  down = false;
  const seen = await until(async () => { const value = await read(ctx); return value.writesFailed >= 3 && value; }, 'the failures to be written once the database answers');
  assert.equal(seen.lastWriteFailure, 'HTTP Error 401');
  await trace.finish('answered');
  assert.equal((await read(ctx)).state, 'finished');
});

test('a write that never answers is given up on, so the heartbeat that follows is still written', async () => {
  const { ctx } = testStore();
  const data = ctx.getDataClient();
  let first = true;
  const quiet = { ...ctx, getDataClient: () => ({ AgentArtifact: { ...data.AgentArtifact, select: (fields) => {
    if (!first) return data.AgentArtifact.select(fields);
    first = false;
    return { where() { return this; }, first() { return this; }, execute: () => new Promise(() => undefined) };
  } } }) };
  const trace = startStepTrace(quiet, RUN, ['i01'], { heartbeatMs: 20, writeMs: 150 });
  const seen = await until(async () => { const value = await read(ctx); return value.writesFailed === 1 && value; }, 'the heartbeat after the abandoned write', 5_000);
  assert.match(seen.lastWriteFailure, /^no answer within 150 ms$/);
  await trace.finish('answered');
});

test('the token window is read from the claims the token declares, and never from or about anything else', () => {
  const token = (claims) => `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.the-signature`;
  assert.deepEqual(tokenWindow(token({ iat: 1000, exp: 4600 })), { issuedAt: 1000, expiresAt: 4600 });
  assert.deepEqual(tokenWindow(token({ exp: '4600', iat: null })), { issuedAt: undefined, expiresAt: undefined });
  for (const unreadable of ['', 'plain', 'a.b.c', 'a..c', `a.${Buffer.from('[1]').toString('base64url')}.c`]) {
    assert.deepEqual(tokenWindow(unreadable), {}, unreadable);
  }
  assert.equal(describeTokenWindow(token({ iat: 1000, exp: 4600 }), 4_000_000), 'session token: 600s left of 3600s');
  assert.equal(describeTokenWindow(token({ exp: 4600 }), 4_000_000), 'session token: 600s left');
  assert.equal(describeTokenWindow(token({ iat: 1000, exp: 4600 }), 4_700_000), 'session token: -100s left of 3600s', 'a token that has already ended says so');
  assert.equal(describeTokenWindow('garbage'), 'session token: no expiry declared');
  assert.ok(!describeTokenWindow(token({ iat: 1000, exp: 4600 })).includes('the-signature'));
});

test('a heartbeat that comes late says that the function itself did not run, and the trace is kept', async () => {
  const { ctx } = testStore();
  const trace = startStepTrace(ctx, RUN, ['i02'], { heartbeatMs: 20, lateMs: 60 });
  await sleep(40);
  const until = Date.now() + 250;
  while (Date.now() < until) { /* hold the thread, as a paused or blocked function would */ }
  await sleep(60);
  assert.match(trace.recent(8), /the function did not run for about \d+s \(a late heartbeat\)/);
  await trace.finish('answered');
  const kept = JSON.parse(await readArtifact(ctx, RUN, 'step-trace-i02'));
  assert.equal(kept.state, 'finished');
  assert.match(kept.events.join('\n'), /a late heartbeat/);
});

test('the trace of a step is kept under a name of its own only when the step went wrong or noted something unusual', async () => {
  const kept = async (ctx, name) => readArtifact(ctx, RUN, name).then((value) => JSON.parse(value), () => undefined);
  const clean = testStore().ctx;
  const quiet = startStepTrace(clean, RUN, ['i01', 'i04'], { heartbeatMs: 1_000_000 });
  quiet.note('round 1: asking the agent');
  await quiet.finish('answered');
  assert.equal(await kept(clean, 'step-trace-i01-i04'), undefined, 'an ordinary step leaves nothing behind but the shared record');

  const wrong = testStore().ctx;
  const failed = startStepTrace(wrong, RUN, ['i01', 'i04'], { heartbeatMs: 1_000_000 });
  await failed.finish('answered', { problem: true });
  assert.deepEqual((await kept(wrong, 'step-trace-i01-i04')).items, ['i01', 'i04']);

  const unusual = testStore().ctx;
  const slow = startStepTrace(unusual, RUN, ['i07'], { heartbeatMs: 1_000_000 });
  slow.note('round 4: Foundry took 118s to accept the request', true);
  await slow.finish('answered');
  assert.match((await kept(unusual, 'step-trace-i07')).events.join('\n'), /Foundry took 118s/);

  // The next step replaces the shared record, not the kept one.
  const next = startStepTrace(unusual, RUN, ['i08'], { heartbeatMs: 1_000_000 });
  await next.finish('answered');
  assert.deepEqual(JSON.parse(await readArtifact(unusual, RUN, STEP_TRACE_ARTIFACT)).items, ['i08']);
  assert.deepEqual((await kept(unusual, 'step-trace-i07')).items, ['i07']);
});

test('the name under which a trace is kept is made of letters and digits only, however odd the ids it was given', async () => {
  const { ctx } = testStore();
  const trace = startStepTrace(ctx, RUN, ['i02', `x${'y'.repeat(300)}`, '../../etc/passwd'], { heartbeatMs: 1_000_000 });
  await trace.finish('failed', { problem: true });
  const stored = JSON.parse(await readArtifact(ctx, RUN, 'step-trace-i02-xyyyyyyy-etcpassw'));
  assert.equal(stored.state, 'finished');
});

test('a step that runs next to another step of its review writes its heartbeat under its own name and leaves the shared record alone', async () => {
  const { ctx } = testStore();
  const alone = startStepTrace(ctx, RUN, ['i01'], { heartbeatMs: 20 });
  await until(() => read(ctx), 'the shared record');
  const beside = startStepTrace(ctx, RUN, ['i02', 'i04'], { heartbeatMs: 20, concurrent: true });
  const own = await until(() => readArtifact(ctx, RUN, 'step-trace-i02-i04').then((value) => JSON.parse(value)), 'the record of the second step');
  assert.deepEqual(own.items, ['i02', 'i04']);
  assert.equal(own.state, 'running');
  assert.deepEqual((await read(ctx)).items, ['i01'], 'the first step is not overwritten');
  await beside.finish('answered');
  assert.equal(JSON.parse(await readArtifact(ctx, RUN, 'step-trace-i02-i04')).state, 'finished');
  assert.deepEqual((await read(ctx)).items, ['i01'], 'the shared record is still the first step’s');
  await alone.finish('answered');
  assert.equal((await read(ctx)).state, 'finished');
});

test('the agent gets what is left of the invocation, never more than a step and never less than half a minute', () => {
  assert.equal(agentBudget(1_000, 1_000), 190_000);
  assert.equal(agentBudget(0, 5_000), 190_000);
  assert.equal(agentBudget(0, 15_000), 180_000, 'time spent before the agent starts is taken off');
  assert.equal(agentBudget(0, 60_000), 135_000);
  assert.equal(agentBudget(0, 170_000), 30_000);
  assert.equal(agentBudget(0, 400_000), 30_000);
});

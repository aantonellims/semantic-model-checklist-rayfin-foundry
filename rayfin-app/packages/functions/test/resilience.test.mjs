import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isTransientDataError, observeData, pool, retryPolicy, withRetry } from '../dist/resilience.js';
import { readArtifact, writeArtifact } from '../dist/store.js';
import { testStore } from './helpers/store.mjs';

const transient = (message, extra = {}) => Object.assign(new Error(message), extra);

test('a database call that did not answer or was refused for a moment is worth repeating; a request the service understood and rejected is not', () => {
  for (const message of [
    'Request timed out after 30000ms', 'HTTP Error 401', 'HTTP Error 503', 'UserThrown: HTTP Error 502', 'fetch failed', 'read ECONNRESET', 'socket hang up',
    'Failed to extract result from deleteAgentArtifact mutation', 'The database did not answer within 15 s.', 'Transaction was deadlocked', 'Timeout expired.',
  ]) assert.equal(isTransientDataError(new Error(message)), true, message);
  assert.equal(isTransientDataError(transient('The service said no', { status: 503 })), true, 'by status');
  assert.equal(isTransientDataError(transient('The service said no', { status: 429 })), true);
  for (const message of ['Duplicate id', 'The requested run-identity artifact is not available.', 'Stored artifact exceeds the application size limit.', 'HTTP Error 404', 'HTTP Error 400']) {
    assert.equal(isTransientDataError(new Error(message)), false, message);
  }
  assert.equal(isTransientDataError(transient('nope', { status: 404 })), false);
  assert.equal(isTransientDataError('HTTP Error 503'), false, 'only errors');
});

test('withRetry repeats a call that failed for a moment, gives up after the tries it has, and never repeats a rejected request', async () => {
  let calls = 0;
  assert.equal(await withRetry('flaky', async () => {
    if (++calls < 3) throw new Error('HTTP Error 503');
    return 'ok';
  }), 'ok');
  assert.equal(calls, 3);

  calls = 0;
  await assert.rejects(withRetry('down', async () => { calls++; throw new Error('HTTP Error 503'); }), /HTTP Error 503/);
  assert.equal(calls, retryPolicy.tries);

  calls = 0;
  await assert.rejects(withRetry('rejected', async () => { calls++; throw new Error('Duplicate id'); }), /Duplicate id/);
  assert.equal(calls, 1);

  calls = 0;
  await assert.rejects(withRetry('once', async () => { calls++; throw new Error('HTTP Error 503'); }, { tries: 1 }), /HTTP Error 503/);
  assert.equal(calls, 1);
});

test('withRetry abandons an attempt that is slower than its limit and tries again, and says what it had to do to the step that is running', async () => {
  const told = [];
  const observer = { slow: (label, ms) => told.push(`slow ${label} ${ms >= 0}`), retry: (label, attempt) => told.push(`retry ${label} ${attempt}`) };
  let calls = 0;
  const value = await observeData(observer, () => withRetry('quiet service', () => {
    calls++;
    return calls === 1 ? new Promise(() => undefined) : Promise.resolve('answered');
  }, { attemptMs: 30 }));
  assert.equal(value, 'answered');
  assert.equal(calls, 2);
  assert.deepEqual(told, ['retry quiet service 1']);

  const slowMs = retryPolicy.slowMs;
  retryPolicy.slowMs = 0;
  try {
    told.length = 0;
    await observeData(observer, () => withRetry('slow service', async () => 'late'));
    assert.deepEqual(told, ['slow slow service true']);
  } finally {
    retryPolicy.slowMs = slowMs;
  }

  told.length = 0;
  await observeData(observer, () => withRetry('quiet', async () => 'fast', { quiet: true }));
  assert.deepEqual(told, [], 'a quiet call reports nothing');

  // A write is waited for, never abandoned: an abandoned write may still go through, and two attempts of a write must not overlap.
  const readAttemptMs = retryPolicy.readAttemptMs;
  retryPolicy.readAttemptMs = 20;
  try {
    let writes = 0;
    const slow = () => { writes++; return new Promise((resolve) => setTimeout(() => resolve('written'), 80)); };
    assert.equal(await withRetry('write', slow, { kind: 'write' }), 'written');
    assert.equal(writes, 1);
    writes = 0;
    assert.equal(await withRetry('read', async () => (++writes === 1 ? new Promise(() => undefined) : 'read again')), 'read again');
    assert.equal(writes, 2, 'a read that is slower than its limit is asked again');
  } finally {
    retryPolicy.readAttemptMs = readAttemptMs;
  }
});

test('withRetry does not start another attempt when the step has no time left for one', async () => {
  let calls = 0;
  await assert.rejects(observeData({ slow() {}, retry() {}, expired: () => true }, () => withRetry('late', async () => { calls++; throw new Error('HTTP Error 503'); })), /HTTP Error 503/);
  assert.equal(calls, 1);
});

test('pool runs at most the given number of jobs at once, keeps the order of the results and stops starting jobs after a failure', async () => {
  let running = 0;
  let peak = 0;
  const results = await pool([1, 2, 3, 4, 5, 6, 7], 3, async (value) => {
    running++;
    peak = Math.max(peak, running);
    await new Promise((resolve) => setTimeout(resolve, 5));
    running--;
    return value * 10;
  });
  assert.deepEqual(results, [10, 20, 30, 40, 50, 60, 70]);
  assert.equal(peak, 3);

  const started = [];
  await assert.rejects(pool([1, 2, 3, 4, 5, 6], 1, async (value) => {
    started.push(value);
    if (value === 2) throw new Error('stop');
    return value;
  }), /stop/);
  assert.deepEqual(started, [1, 2], 'nothing starts after the failure');
});

test('an artifact is read and written again when the database refuses one call for a moment, and a repeated write leaves one complete copy', async () => {
  const { ctx, rows } = testStore();
  const data = ctx.getDataClient();
  let refusals = 2;
  ctx.getDataClient = () => ({
    ...data,
    AgentArtifact: {
      ...data.AgentArtifact,
      create: async (row) => {
        if (refusals > 0 && row.part === 1) { refusals--; throw new Error('HTTP Error 503'); }
        return data.AgentArtifact.create(row);
      },
    },
  });
  const content = 'B'.repeat(9_000);
  await writeArtifact(ctx, 'reference', 'flaky', content);
  assert.equal(refusals, 0, 'the write was repeated until it went through');
  assert.equal(rows.AgentArtifact.filter((row) => row.name === 'flaky').length, 3, 'one complete copy, not a mixture');
  assert.equal(await readArtifact(ctx, 'reference', 'flaky'), content);

  let reads = 0;
  ctx.getDataClient = () => ({
    ...data,
    AgentArtifact: {
      ...data.AgentArtifact,
      select: (fields) => {
        const query = data.AgentArtifact.select(fields);
        const executePaginated = query.executePaginated.bind(query);
        query.executePaginated = async () => {
          if (++reads === 1) throw new Error('Request timed out after 30000ms');
          return executePaginated();
        };
        return query;
      },
    },
  });
  assert.equal(await readArtifact(ctx, 'reference', 'flaky'), content);
  assert.equal(reads, 2);
});

test('the parts of an artifact are written side by side, a few at a time, and a write that must not repeat itself does not', async () => {
  const { ctx } = testStore();
  const data = ctx.getDataClient();
  let running = 0;
  let peak = 0;
  ctx.getDataClient = () => ({
    ...data,
    AgentArtifact: {
      ...data.AgentArtifact,
      create: async (row) => {
        running++;
        peak = Math.max(peak, running);
        await new Promise((resolve) => setTimeout(resolve, 5));
        running--;
        return data.AgentArtifact.create(row);
      },
    },
  });
  await writeArtifact(ctx, 'reference', 'big', 'C'.repeat(40_000));
  assert.ok(peak > 1 && peak <= 6, `${peak} writes at once`);
  assert.equal(await readArtifact(ctx, 'reference', 'big'), 'C'.repeat(40_000));

  let calls = 0;
  ctx.getDataClient = () => ({ ...data, AgentArtifact: { ...data.AgentArtifact, select: () => { calls++; throw new Error('HTTP Error 503'); } } });
  await assert.rejects(writeArtifact(ctx, 'reference', 'trace', 'x', { tries: 1, quiet: true }), /HTTP Error 503/);
  assert.equal(calls, 1);
});

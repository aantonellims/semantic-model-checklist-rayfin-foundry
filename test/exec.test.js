import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { azureToken, exec, fabric } from '../scripts/lib/cli.mjs';

test('a token request is repeated when az fails for a moment, and the last error is kept', () => {
  const waits = [];
  let calls = 0;
  const token = azureToken('https://example.invalid', { wait: (ms) => waits.push(ms), read: () => { if (++calls < 3) throw new Error('az: token cache is locked'); return 'the-token'; } });
  assert.equal(token, 'the-token');
  assert.deepEqual(waits, [2000, 4000]);
  assert.throws(() => azureToken('https://example.invalid', { wait: () => {}, read: () => { throw new Error('not signed in'); } }), /not signed in/);
});

// fabric() with a scripted fetch: each entry is a response to give or an error to throw.
async function withFetch(script, work) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push(`${init.method} ${url.replace('https://api.fabric.microsoft.com/v1', '')}`);
    const next = script.shift();
    if (next instanceof Error) throw next;
    return new Response(next.body ?? '', { status: next.status, headers: next.headers });
  };
  try { return await work(calls); } finally { globalThis.fetch = original; }
}
const noWait = () => Promise.resolve();
const dropped = () => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) });

test('reads are repeated when the network drops or Fabric asks to wait, and parsed when they succeed', async () => {
  await withFetch([dropped(), { status: 503, headers: { 'retry-after': '1' } }, { status: 200, body: '{"value":[1,2]}' }], async (calls) => {
    const waits = [];
    const result = await fabric('GET', '/capacities', undefined, { token: 't', wait: async (ms) => { waits.push(ms); } });
    assert.deepEqual(result, { status: 200, json: { value: [1, 2] } });
    assert.equal(calls.length, 3);
    assert.deepEqual(waits, [2000, 1000]);
  });
  await withFetch([{ status: 200, body: 'not json' }], async () => {
    assert.deepEqual(await fabric('GET', '/x', undefined, { token: 't', wait: noWait }), { status: 200, json: 'not json' });
  });
});

test('a failure that does not clear is reported with its cause, and a request that creates something is never repeated', async () => {
  await withFetch([dropped(), dropped(), dropped()], async (calls) => {
    await assert.rejects(fabric('GET', '/workspaces', undefined, { token: 't', wait: noWait }), /Fabric GET \/workspaces got no answer \(ECONNRESET\)/);
    assert.equal(calls.length, 3);
  });
  await withFetch([dropped(), { status: 201, body: '{}' }], async (calls) => {
    await assert.rejects(fabric('POST', '/workspaces', { displayName: 'x' }, { token: 't', wait: noWait }), /Fabric POST \/workspaces got no answer/);
    assert.equal(calls.length, 1, 'the workspace may have been created, so nothing is sent twice');
  });
  await withFetch([{ status: 429 }], async (calls) => {
    assert.equal((await fabric('POST', '/workspaces', {}, { token: 't', wait: noWait })).status, 429, 'an answer is returned as it is, for the caller to judge');
    assert.equal(calls.length, 1);
  });
  await withFetch([{ status: 503 }, { status: 503 }, { status: 503 }], async (calls) => {
    assert.equal((await fabric('DELETE', '/workspaces/x', undefined, { token: 't', wait: noWait })).status, 503, 'the last answer is returned after the last attempt');
    assert.equal(calls.length, 3);
  });
});

test('a command whose path contains spaces runs, with arguments that contain spaces', () => {
  // "C:\Program Files\nodejs\node.exe" is how most Windows machines start every deployment script.
  const dir = mkdtempSync(join(tmpdir(), 'smc exec '));
  const windows = process.platform === 'win32';
  const script = join(dir, windows ? 'print args.cmd' : 'print-args.sh');
  try {
    writeFileSync(script, windows ? '@echo off\r\necho %~1\r\necho %~2\r\n' : '#!/bin/sh\necho "$1"\necho "$2"\n', { mode: 0o700 });
    const result = exec(script, ['first argument', 'second']);
    assert.deepEqual(result.stdout.trim().split(/\r?\n/), ['first argument', 'second']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a failing command reports its exit code and the last lines of its error, without the warnings', () => {
  const failing = [process.execPath, ['-e', "console.error('WARNING: ignore me'); console.error('the real reason'); process.exit(3)"]];
  assert.throws(() => exec(...failing), /failed \(exit 3\)\.\nthe real reason$/);
  const tolerated = exec(failing[0], failing[1], { allowFailure: true });
  assert.equal(tolerated.status, 3);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { azureToken, exec, fabric, isMain } from '../scripts/lib/cli.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

// Makes a link to the repository (a directory junction on Windows, which needs no privilege, a symbolic link elsewhere), works with it, and takes the link away
// without ever following it: removing the folder that holds it is only done once the link itself is gone.
function throughLink(work) {
  const holder = mkdtempSync(join(tmpdir(), 'smc-link-'));
  const link = join(holder, 'repo');
  symlinkSync(repoRoot, link, 'junction');
  try {
    return work(link);
  } finally {
    let gone = false;
    try {
      try { unlinkSync(link); } catch { rmdirSync(link); }
      gone = true;
    } catch { /* the link stays, and so does its folder: nothing is removed through it */ }
    if (gone) rmSync(holder, { recursive: true, force: true });
    assert.ok(existsSync(join(repoRoot, 'package.json')), 'the repository itself was not touched');
  }
}

test('a script started through a link to its folder (the temporary folder of macOS is one) runs, instead of silently doing nothing and exiting 0', () => {
  throughLink((link) => {
    const self = fileURLToPath(import.meta.url);
    assert.equal(isMain(import.meta.url, self), true);
    assert.equal(isMain(import.meta.url, join(link, 'test', 'exec.test.js')), true, 'the same file through the link');
    assert.equal(isMain(import.meta.url, join(repoRoot, 'package.json')), false, 'another file is not the entry point');
    assert.equal(isMain(import.meta.url, ''), false, 'no entry point at all (for example in a REPL)');
    assert.equal(isMain(import.meta.url, null), false);
    assert.equal(isMain(import.meta.url, join(repoRoot, 'test', 'no-such-file.js')), false, 'a file that does not exist');

    // Every script that ends with "if it is the entry point, run" must run through the link: --help prints its usage.
    for (const script of ['preflight', 'deploy', 'smoke', 'teardown', 'deploy-agents', 'acceptance']) {
      const result = spawnSync(process.execPath, [join(link, 'scripts', `${script}.mjs`), '--help'], { cwd: tmpdir(), encoding: 'utf8', timeout: 60_000 });
      assert.equal(result.status, 0, `${script}.mjs: ${result.stderr}`);
      assert.match(result.stdout, /Usage/i, `${script}.mjs printed nothing when it was started through a link`);
    }
  });
});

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

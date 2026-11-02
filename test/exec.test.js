import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { exec } from '../scripts/lib/cli.mjs';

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

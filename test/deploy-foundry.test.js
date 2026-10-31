import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { join, delimiter } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs, buildAgentDefinitions } from '../scripts/deploy-foundry.mjs';

test('deployment arguments reject typos and incomplete inputs', () => {
  assert.throws(() => parseArgs(['--skip-agent']), /Unknown option/);
  assert.throws(() => parseArgs(['--subscription']), /Missing value/);
  assert.equal(parseArgs(['--model-capacity', '500']).modelCapacity, '500');
});

test('every reviewer has skills, bounded read-only tools, and the DAX reviewer can prepare shared validation cases', () => {
  const agents = buildAgentDefinitions('test-deployment');
  assert.equal(agents.length, 5);
  const dax = agents.find((agent) => agent.name === 'smc-dax-reviewer');
  assert.ok(dax.definition.tools.some((tool) => tool.name === 'record_validation_questions'));
  for (const agent of agents.filter((agent) => /reviewer/.test(agent.name))) {
    assert.match(agent.definition.instructions, /Skill: semantic-model-review/);
    assert.ok(agent.definition.tools.every((tool) => !/replace|delete|update|refresh/i.test(tool.name)));
  }
});

test('Azure what-if never creates an app registration, a credential, or any cloud resource', () => {
  const dir = mkdtempSync(join(tmpdir(), 'smc-deploy-preview-'));
  const calls = join(dir, 'calls.jsonl');
  const fake = join(dir, 'fake-az.cjs');
  writeFileSync(fake, `
    const fs = require('node:fs');
    const args = process.argv.slice(2);
    fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + '\\n');
    if (args[0] === 'account' && args[1] === 'show') {
      console.log(args.includes('--query') ? '00000000-0000-0000-0000-000000000001' : JSON.stringify({user:{type:'user'}}));
    } else if (args[0] === 'ad' && args[1] === 'signed-in-user') console.log('00000000-0000-0000-0000-000000000002');
    else if (args.includes('what-if')) console.log('No changes (preview fixture).');
    else if (!(args[0] === 'account' && args[1] === 'set')) { console.error('Unexpected write'); process.exit(1); }
  `);
  const windows = process.platform === 'win32';
  writeFileSync(join(dir, windows ? 'az.cmd' : 'az'), windows
    ? `@echo off\r\n"${process.execPath}" "${fake}" %*\r\n`
    : `#!/bin/sh\n"${process.execPath}" "${fake}" "$@"\n`, { mode: 0o700 });
  try {
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/deploy-foundry.mjs', import.meta.url)),
      '--subscription', '00000000-0000-0000-0000-000000000001', '--environment', 'previewtest', '--what-if'], {
      cwd: new URL('..', import.meta.url),
      env: { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}` },
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    const commands = readFileSync(calls, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.ok(commands.some((args) => args.includes('what-if')));
    assert.ok(commands.every((args) => !args.some((arg) => ['create', 'reset', 'append', 'delete'].includes(arg))));
    assert.equal(existsSync(new URL('../infra/.deployment/previewtest/state.json', import.meta.url)), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

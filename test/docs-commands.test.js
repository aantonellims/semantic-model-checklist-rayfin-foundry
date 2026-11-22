import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tokenize } from '../scripts/acceptance.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (file) => readFileSync(join(root, file), 'utf8');
const DOCS = ['README.md', ...readdirSync(join(root, 'docs')).filter((name) => name.endsWith('.md')).map((name) => `docs/${name}`)];
const GUID = '00000000-0000-4000-8000-000000000001';
const MODEL_URL = `https://app.fabric.microsoft.com/groups/${GUID}/semanticmodels/${GUID}`;

// Every command of a script of this repository that the README and the guides show, in a code block or in a line of code.
function commandsIn(markdown) {
  const found = [];
  let fence = false;
  for (const [index, line] of markdown.split(/\r?\n/).entries()) {
    if (/^```/.test(line)) { fence = !fence; continue; }
    if (fence) {
      const text = line.replace(/\s+#.*$/, '').trim();
      if (/^node scripts[\\/][a-z0-9-]+\.mjs\b/.test(text)) found.push({ line: index + 1, text });
      continue;
    }
    for (const match of line.matchAll(/`(node scripts[\\/][a-z0-9-]+\.mjs[^`]*)`/g)) found.push({ line: index + 1, text: match[1].trim() });
  }
  return found;
}

// A value that a placeholder in a command stands for, by what it is called.
const valueOf = (name) => {
  if (/url/i.test(name)) return MODEL_URL;
  if (/folder|path|directory/i.test(name) && !/azd/i.test(name)) return '.';
  if (/azd|executable/i.test(name)) return 'azd';
  if (/subscription|guid|tenant|client id|^id$/i.test(name)) return GUID;
  if (/^key|agent/i.test(name)) return 'model';
  return 'testenv';
};

// The words of a documented command with its placeholders filled in and its optional parts ([options], [--x <y>]) left out; undefined when it is only a sketch.
function words(text) {
  if (/[…]|\.\.\./.test(text)) return undefined;
  return tokenize(text.replace(/\[[^\]]*\]/g, ' ')).map((token) => {
    const placeholder = /^<([^>]+)>$/.exec(token);
    return placeholder ? valueOf(placeholder[1]) : token;
  });
}

const SCRIPTS = new Set(['preflight', 'provision', 'deploy-rayfin', 'deploy', 'deploy-agents', 'teardown', 'smoke', 'acceptance', 'review', 'coverage', 'check-upstream', 'e2e', 'e2e-sample', 'build-deploy-notebook', 'build-architecture-diagram', 'demo-models']);

test('every command of a script that the README and the guides show is accepted by that script', () => {
  const seen = new Map();
  for (const doc of DOCS) {
    for (const { line, text } of commandsIn(read(doc))) {
      const parts = words(text);
      if (!parts) continue;
      const script = /^scripts[\\/]([a-z0-9-]+)\.mjs$/.exec(parts[1])?.[1];
      assert.ok(SCRIPTS.has(script), `${doc}:${line}: "${text}" names a script this test does not know`);
      const key = parts.join('\u0000');
      if (!seen.has(key)) seen.set(key, { doc, line, text, script, argv: parts.slice(2) });
    }
  }
  assert.ok(seen.size >= 20, `found only ${seen.size} commands`);
  const problems = [];
  for (const { doc, line, text, script, argv } of seen.values()) {
    // Each script parses its options before it does anything, and --help then prints its usage and stops, so this reaches no cloud.
    const result = spawnSync(process.execPath, [join(root, 'scripts', `${script}.mjs`), ...argv, '--help'], { cwd: root, encoding: 'utf8', timeout: 60_000 });
    if (result.status !== 0) problems.push(`${doc}:${line}: ${text}\n    -> ${(result.stderr || result.stdout).split('\n').find((entry) => entry.trim())}`);
  }
  assert.deepEqual(problems, []);
});

test('every "npm run" in the README and the guides is a script of the repository or of the Rayfin app', () => {
  const names = new Set([...Object.keys(JSON.parse(read('package.json')).scripts), ...Object.keys(JSON.parse(read('rayfin-app/package.json')).scripts)]);
  const unknown = [];
  for (const doc of DOCS) {
    for (const [index, line] of read(doc).split(/\r?\n/).entries()) {
      for (const match of line.matchAll(/npm run ([a-z][a-z0-9:-]*)/g)) if (!names.has(match[1])) unknown.push(`${doc}:${index + 1}: npm run ${match[1]}`);
    }
  }
  assert.deepEqual(unknown, []);
});

test('the check of what a command needs: a placeholder is filled by what it is called, optional parts are left out, sketches are skipped', () => {
  assert.deepEqual(words('node scripts/provision.mjs --subscription <id> [options]'), ['node', 'scripts/provision.mjs', '--subscription', GUID]);
  assert.deepEqual(words('node scripts/deploy-rayfin.mjs [--environment <name>] [options]'), ['node', 'scripts/deploy-rayfin.mjs']);
  assert.deepEqual(words('node scripts/review.mjs "<semantic model URL>" i01,i09 --environment <environment>'), ['node', 'scripts/review.mjs', MODEL_URL, 'i01,i09', '--environment', 'testenv']);
  assert.deepEqual(words('node scripts/provision.mjs --azd-path <path to azd 1.37 or newer>'), ['node', 'scripts/provision.mjs', '--azd-path', 'azd']);
  assert.equal(words('node scripts/review.mjs … i01,i09'), undefined);
  assert.deepEqual(commandsIn('```powershell\nnode scripts/a.mjs --x 1   # c\nnpm test\n```\nText `node scripts\\b.mjs --y` and `npm test`.').map((command) => command.text), ['node scripts/a.mjs --x 1', 'node scripts\\b.mjs --y']);
});

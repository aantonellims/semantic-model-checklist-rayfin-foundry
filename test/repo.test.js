import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { parseArgs } from '../scripts/deploy.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (file) => readFileSync(join(root, file), 'utf8');
const functions = 'rayfin-app/packages/functions';

const DOCS = ['README.md', 'rayfin-app/README.md', ...readdirSync(join(root, 'docs')).filter((name) => name.endsWith('.md')).map((name) => `docs/${name}`)];

// GitHub's heading ids: lower case, formatting and punctuation removed, spaces to hyphens, repeats numbered.
function headingIds(markdown) {
  const ids = new Set();
  const seen = new Map();
  let fence = false;
  for (const line of markdown.split(/\r?\n/)) {
    if (/^```/.test(line)) fence = !fence;
    const match = !fence && /^#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    if (!match) continue;
    const base = match[1].replace(/[`*]/g, '').toLowerCase().replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, '').replace(/ /g, '-');
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    ids.add(count ? `${base}-${count}` : base);
  }
  return ids;
}

function linksOf(markdown) {
  const links = [];
  let fence = false;
  for (const [index, line] of markdown.split(/\r?\n/).entries()) {
    if (/^```/.test(line)) { fence = !fence; continue; }
    if (fence) continue;
    for (const match of line.matchAll(/\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) links.push({ target: match[1], line: index + 1 });
  }
  return links;
}

test('the link checker itself understands headings, repeated headings and links outside code blocks', () => {
  assert.deepEqual([...headingIds('# A b\n## `c_d` (x, y)\n# A b\n```\n# not a heading\n```\n')], ['a-b', 'c_d-x-y', 'a-b-1']);
  const links = linksOf('See [one](a.md#b "title") and ![two](img/p.png).\n```\n[three](nope.md)\n```\n[four](https://example.com)');
  assert.deepEqual(links.map((link) => link.target), ['a.md#b', 'img/p.png', 'https://example.com']);
});

test('every relative link and anchor in the README and the guides points at something that exists', () => {
  const problems = [];
  for (const doc of DOCS) {
    const text = read(doc);
    for (const { target, line } of linksOf(text)) {
      if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
      const [path, fragment] = target.split('#');
      const file = path ? resolve(root, dirname(doc), decodeURIComponent(path)) : join(root, doc);
      if (!existsSync(file)) { problems.push(`${doc}:${line} -> ${target} (no such file)`); continue; }
      if (fragment && file.endsWith('.md') && !headingIds(readFileSync(file, 'utf8')).has(fragment)) problems.push(`${doc}:${line} -> ${target} (no such heading)`);
    }
  }
  assert.deepEqual(problems, []);
});

test('the guides name only scripts that exist, and none of the names this repository used before it was split', () => {
  const missing = [];
  for (const doc of DOCS) {
    for (const match of read(doc).matchAll(/scripts[\\/]+([A-Za-z0-9._-]+\.mjs)/g)) {
      // A script is named from the root of the repository, or from the folder of the document (rayfin-app/README.md names rayfin-app/scripts/...).
      if (!existsSync(join(root, 'scripts', match[1])) && !existsSync(join(root, dirname(doc), 'scripts', match[1]))) missing.push(`${doc}: scripts/${match[1]}`);
    }
  }
  assert.deepEqual(missing, []);
  const stale = /deploy-foundry|deploy-native-foundry|run-foundry|feat\/rayfin-foundry/i;
  for (const doc of DOCS) assert.doesNotMatch(read(doc), stale, doc);
  for (const file of ['scripts/deploy.mjs', 'scripts/deploy-agents.mjs', 'scripts/teardown.mjs', 'scripts/preflight.mjs', 'scripts/review.mjs', 'package.json']) {
    assert.doesNotMatch(read(file), stale, file);
  }
});

test('every option in the deployment guide table is accepted by the deployment script, and every accepted option is in the table', () => {
  const guide = read('docs/deployment.md');
  const table = guide.slice(guide.indexOf('### Options'), guide.indexOf('### What each phase does'));
  const documented = new Set([...table.matchAll(/`(--[a-z-]+)(?: [^`]*)?`/g)].map((match) => match[1]));
  assert.ok(documented.size >= 15, `found ${documented.size} documented options`);
  for (const option of documented) {
    const accepted = (() => { try { parseArgs([option]); return true; } catch (error) { return !/Unknown option/.test(error.message); } })();
    assert.ok(accepted, `${option} is documented but not accepted by scripts/deploy.mjs`);
  }
  const source = read('scripts/deploy.mjs');
  const accepted = ['flags', 'values'].flatMap((name) => [...new RegExp(`const ${name} = new Set\\(\\[([^\\]]*)\\]\\)`).exec(source)[1].matchAll(/'([a-z-]+)'/g)].map((match) => `--${match[1]}`));
  // --help is not an option to deploy with, and --use-azure-cli-token is only still accepted for scripts written before it became the default.
  for (const option of accepted.filter((name) => !['--help', '--use-azure-cli-token'].includes(name))) assert.ok(documented.has(option), `${option} is accepted but missing from docs/deployment.md`);
});

test('the Rayfin secrets in the guide are the ones the app declares and the deployment sets', () => {
  const declared = [...read('rayfin-app/rayfin/rayfin.yml').matchAll(/^\s*- name: ([A-Z_]+)$/gm)].map((match) => match[1]);
  assert.deepEqual(declared, ['FOUNDRY_PROJECT_ENDPOINT', 'FOUNDRY_MODEL_DEPLOYMENT', 'FOUNDRY_TENANT_ID', 'FOUNDRY_CLIENT_ID', 'FOUNDRY_CLIENT_SECRET', 'USER_AUTH_CLIENT_ID', 'MODEL_WRITES']);
  const guide = read('docs/deployment.md');
  const script = read('scripts/deploy.mjs');
  for (const name of declared) {
    assert.ok(guide.includes(name), `${name} is missing from docs/deployment.md`);
    assert.ok(script.includes(name), `${name} is not set by scripts/deploy.mjs`);
  }
});

test('the functions are typed with the secrets the app declares, no more and no fewer', () => {
  const declared = [...read('rayfin-app/rayfin/rayfin.yml').matchAll(/^\s*- name: ([A-Z_]+)$/gm)].map((match) => match[1]);
  const registry = /interface RayfinSecretRegistry \{([^}]*)\}/.exec(read(`${functions}/src/secrets.generated.ts`))?.[1] ?? '';
  const typed = [...registry.matchAll(/^\s*([A-Z][A-Z0-9_]*): string;\s*$/gm)].map((match) => match[1]);
  assert.deepEqual(typed, [...declared].sort(), 'the secrets of secrets.generated.ts are the ones of rayfin.yml, in alphabetical order');
  assert.ok(typed.includes('MODEL_WRITES'));
});

test('the page recognises a result kept after a re-run that did not finish by the note the server writes in front of its evidence', () => {
  const mark = (file) => /export const RERUN_FAILED_MARK = '([^']+)';/.exec(read(file))?.[1];
  const server = mark(`${functions}/src/verdicts.ts`);
  assert.ok(server, 'the server defines the note');
  assert.equal(mark('rayfin-app/packages/frontend/src/review-data.ts'), server, 'the page looks for the very text the server writes');
});

test('the page words a capacity that is over its limits as the server does, and recognises it by the same pattern and tag', () => {
  const server = `${functions}/src/core/capacity.js`;
  const page = 'rayfin-app/packages/frontend/src/capacity.ts';
  const text = (file) => /export const CAPACITY_LIMIT_TEXT = '([^']+)';/.exec(read(file))?.[1];
  const pattern = (file) => /export const CAPACITY_LIMIT = (\/.+\/i);/.exec(read(file))?.[1];
  const tag = (file) => /export const CAPACITY_TAG = '([^']+)';/.exec(read(file))?.[1];
  assert.ok(text(server) && pattern(server) && tag(server), 'the server defines the text, the pattern and the tag');
  assert.equal(text(page), text(server), 'the page says what the server says');
  assert.equal(pattern(page), pattern(server), 'the page knows Fabric\'s words by the pattern that the server uses');
  assert.equal(tag(page), tag(server), 'the page recognises the result of a question that the capacity refused by the tag the server gives it');
});

test('the page words a block of the account by Power BI as the server does, and recognises it by the same pattern and tag', () => {
  const server = `${functions}/src/core/capacity.js`;
  const page = 'rayfin-app/packages/frontend/src/capacity.ts';
  const text = (file) => /export const QUERY_BLOCK_TEXT = '([^']+)';/.exec(read(file))?.[1];
  const pattern = (file) => /export const QUERY_BLOCK = (\/.+\/i);/.exec(read(file))?.[1];
  const tag = (file) => /export const QUERY_BLOCK_TAG = '([^']+)';/.exec(read(file))?.[1];
  assert.ok(text(server) && pattern(server) && tag(server), 'the server defines the text, the pattern and the tag');
  assert.equal(text(page), text(server), 'the page says what the server says');
  assert.equal(pattern(page), pattern(server), 'the page knows the words of the block by the pattern that the server uses');
  assert.equal(tag(page), tag(server), 'the page recognises the result of a question that the block refused by the tag the server gives it');
  assert.notEqual(tag(server), /export const CAPACITY_TAG = '([^']+)';/.exec(read(server))?.[1], 'the two refusals are told apart');
});

test('the Improve page recognises by its own pattern the words in which the server says that the model deployment turned a proposal away', () => {
  const server = read(`${functions}/src/foundry.ts`);
  const message = /throw new Error\('(The model deployment is out of capacity for the moment[^']*)'\)/.exec(server)?.[1];
  assert.ok(message, 'the server says that the model deployment is out of capacity');
  const pattern = /const MODEL_RATE_LIMIT = \/(.+)\/i;/.exec(read('rayfin-app/packages/frontend/src/improve/use-improve.ts'))?.[1];
  assert.ok(pattern, 'the page names the words it looks for');
  assert.ok(new RegExp(pattern, 'i').test(message), 'the page knows the words of the server');
});

// The counts that the guides state in words, so that a guide cannot keep saying "five agents" when the manifest lists more, or "six secrets" when the app declares seven.
const NUMBER_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen'];
function statedCounts(markdown, noun) {
  const found = [];
  for (const match of markdown.matchAll(new RegExp(`\\b(${NUMBER_WORDS.join('|')})\\s+(?:(?:Foundry|native|new|Copilot-harness|\`smc-native-\\*\`)\\s+)*${noun}\\b`, 'gi'))) found.push(NUMBER_WORDS.indexOf(match[1].toLowerCase()));
  return found;
}

// The guides that state these counts in the present tense. docs/validation.md is left out on purpose: it records what past runs found, with the numbers of their day.
// To check another guide, add its path to this list.
const COUNTED_DOCS = [
  'README.md',
  'docs/deployment.md',
  'docs/troubleshooting.md',
  'docs/usage.md',
  'docs/architecture.md',
];

test('the counting in the guide statements: a number in words before "agents" or "secrets" is found, and nothing else is', () => {
  assert.deepEqual(statedCounts('five agents `smc-native-*`, the eight `smc-native-*` agents, nine versioned Skills and Eight Foundry agents', 'agents'), [5, 8, 8]);
  assert.deepEqual(statedCounts('Nine versioned Skills, an authenticated Power BI MCP connection and five Copilot-harness agents, through `azd`', 'agents'), [5]);
  assert.deepEqual(statedCounts('The seven secrets. Secrets `A`, `B`. Three secrets', 'secrets'), [7, 3]);
  assert.deepEqual(statedCounts('agents and secrets without a number, 5 agents', 'agents'), []);
});

test('the guides state the number of agents the manifest lists and the number of secrets the app declares', () => {
  const agents = JSON.parse(read('infra/foundry-native/agents.json')).agents.length;
  const secrets = [...read('rayfin-app/rayfin/rayfin.yml').matchAll(/^\s*- name: ([A-Z_]+)$/gm)].length;
  const problems = [];
  for (const doc of COUNTED_DOCS) {
    const text = read(doc);
    for (const count of statedCounts(text, 'agents')) if (count !== agents) problems.push(`${doc} says ${NUMBER_WORDS[count]} agents; the manifest lists ${NUMBER_WORDS[agents]}`);
    for (const count of statedCounts(text, 'secrets')) if (count !== secrets) problems.push(`${doc} says ${NUMBER_WORDS[count]} secrets; rayfin.yml declares ${NUMBER_WORDS[secrets]}`);
  }
  assert.deepEqual(problems, []);
  // The guides that do state the count, so that the check above looks at something; the others may state none.
  for (const [doc, least] of [['README.md', 2], ['docs/deployment.md', 4], ['docs/usage.md', 1], ['docs/architecture.md', 1]]) {
    assert.ok(COUNTED_DOCS.includes(doc), `${doc} is checked`);
    assert.ok(statedCounts(read(doc), 'agents').length >= least, `${doc} states the number of agents`);
  }
  assert.ok(statedCounts(read('docs/deployment.md'), 'secrets').length >= 1);
});

test('the README and the deployment guide give the two steps in order, and every npm script runs a script that exists', () => {
  const pkg = JSON.parse(read('package.json'));
  for (const [name, command] of Object.entries(pkg.scripts)) {
    const file = /^node (scripts\/[\w.-]+\.mjs)/.exec(command)?.[1];
    if (file) assert.ok(existsSync(join(root, file)), `npm run ${name} runs ${file}`);
  }
  assert.equal(pkg.scripts.provision, 'node scripts/provision.mjs');
  assert.equal(pkg.scripts['deploy:rayfin'], 'node scripts/deploy-rayfin.mjs');
  assert.equal(pkg.scripts.deploy, 'node scripts/deploy.mjs');
  for (const doc of ['README.md', 'docs/deployment.md']) {
    const text = read(doc);
    const first = text.indexOf('scripts/provision.mjs');
    const second = text.indexOf('scripts/deploy-rayfin.mjs');
    assert.ok(first >= 0 && second > first, `${doc} names step 1 (provision.mjs) before step 2 (deploy-rayfin.mjs)`);
    assert.match(text, /rayfin up/, `${doc} says that the Rayfin CLI creates and deploys the app`);
    assert.match(text, /scripts\/deploy\.mjs/, `${doc} names the one-command alternative`);
  }
  // Each of the three scripts can be started from the README's command line, so each must carry the shebang and the import of the shared implementation.
  for (const [file, phase] of [['provision', 'provision'], ['deploy-rayfin', 'rayfin']]) {
    assert.match(read(`scripts/${file}.mjs`), new RegExp(`^#!/usr/bin/env node[^]*runDeployment\\(process\\.argv\\.slice\\(2\\), '${phase}'\\)`));
  }
});

test('the bundled checklist has the checks the README and the guides state: those for any model and those that need a Data Agent', async () => {
  const { loadChecklist } = await import(pathToFileURL(join(root, functions, 'src/core/checklist.js')).href);
  const sections = loadChecklist(join(root, functions, 'resources/checklist.md'), join(root, functions, 'resources/checklist-extra.md'));
  const count = (scope) => sections.filter((section) => section.scope === scope).reduce((total, section) => total + section.items.length, 0);
  const [anyModel, dataAgent] = [count('model'), count('dataagent')];
  assert.match(read('README.md'), new RegExp(`\\b${anyModel + dataAgent} checks\\b`));
  assert.match(read('README.md'), new RegExp(`${anyModel} checks apply to any model; ${dataAgent} more`));
  for (const doc of ['README.md', 'docs/architecture.md']) assert.doesNotMatch(read(doc), /\b(?:75|57) (?:checks|items)\b/, `${doc} still states an old count`);
});

test('the shared engine code and the bundled resources are tracked files of the app, not copies made at build time', () => {
  for (const file of ['prompts', 'fixes', 'fabric', 'checklist', 'reportHtml', 'reportMarkdown']) assert.ok(existsSync(join(root, functions, 'src/core', `${file}.js`)), `core/${file}.js`);
  for (const file of ['checklist.md', 'checklist-extra.md', 'skills/semantic-model-review/SKILL.md']) assert.ok(existsSync(join(root, functions, 'resources', file)), `resources/${file}`);
  const git = spawnSync('git', ['--version'], { encoding: 'utf8' });
  if (git.status !== 0 || !existsSync(join(root, '.git'))) return;
  const ignored = (path) => spawnSync('git', ['check-ignore', '-q', path], { cwd: root }).status === 0;
  for (const path of ['infra/.deployment/envx/state.json', 'infra/.deployment/azd/config.json', 'rayfin-app/rayfin/.deployments.json', 'rayfin-app/packages/frontend/.env.local', `${functions}/src/resources.generated.ts`, 'infra/foundry-native/smc-native-model-reviewer/.azure/envx-native/.env']) {
    assert.ok(ignored(path), `${path} must be ignored: it is per-deployment state`);
  }
  for (const path of [`${functions}/src/core/prompts.js`, `${functions}/resources/checklist.md`, `${functions}/resources/skills/semantic-model-review/SKILL.md`, 'infra/main.bicep']) {
    assert.ok(!ignored(path), `${path} must be tracked`);
  }
});

test('the repository carries a license and normalises line endings, which keeps Skill hashes the same on every platform', () => {
  assert.match(read('LICENSE'), /^MIT License/);
  assert.match(read('.gitattributes'), /^\* text=auto eol=lf$/m);
  assert.equal(JSON.parse(read('package.json')).license, 'MIT');
});

test('what a customer follows or runs names none of the maintainers\' own environments: the guides, scripts, infrastructure and app code are neutral', () => {
  const git = spawnSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (git.status !== 0 || !existsSync(join(root, '.git'))) return;
  // Everything that is published is neutral, the engineering log (docs/validation.md) included: what a person runs or follows names no environment of the maintainers.
  const shipped = git.stdout.split('\0').filter((file) => file
    && /^(README\.md|docs\/|scripts\/|infra\/|deploy\/|\.github\/|rayfin-app\/README\.md|rayfin-app\/packages\/[^/]+\/src\/)/.test(file)
    && !/(^|\/)(test|tests)\//.test(file) && !/\.(spec|test)\.[a-z]+$/.test(file)
    && !/^infra\/foundry-native\/[^/]+\/skills\//.test(file)
    && /\.(md|mjs|js|ts|tsx|json|ya?ml|bicep|py|ps1|sh|ipynb|txt)$/.test(file));
  assert.ok(shipped.length > 100, `the guard looks at the shipped files (${shipped.length} found)`);
  // The address of this repository itself (github.com/<owner>/<repo>) is not an environment.
  const own = /smcfeatai|msfabric00\d|MngEnv|aantonelli(?!ms\/)|caldova|known-holly|LabDataAgent/;
  const named = shipped.filter((file) => own.test(read(file)));
  assert.deepEqual(named, [], `these files name an environment of the maintainers, which nobody else has: ${named.join(', ')}`);
});

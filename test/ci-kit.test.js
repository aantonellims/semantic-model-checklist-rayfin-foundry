import test, { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const functions = join(root, 'rayfin-app', 'packages', 'functions');
const ci = join(root, 'infra', 'ci');
// Checked-out files can carry CRLF on a Windows machine that has not committed them yet: the text is read as LF, the way the bundle ships it.
const read = (file) => readFileSync(join(ci, file), 'utf8').replace(/\r\n/g, '\n');

const { buildBundle, LOCAL_ONLY } = await import(pathToFileURL(join(functions, 'src', 'core', 'bundle.js')).href);
const fabricStandIn = await import(pathToFileURL(join(functions, 'test', 'helpers', 'fakeFabric.mjs')).href);
const { unzipSync } = createRequire(join(functions, 'package.json'))('fflate');
let yamlLib;
try { yamlLib = createRequire(join(root, 'rayfin-app', 'package.json'))('yaml'); } catch { yamlLib = undefined; }

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// The programs the scripts need, found once

const run = (file, args, options = {}) => spawnSync(file, args, { encoding: 'utf8', timeout: 120_000, ...options });
// The scripts take seconds each (many git calls, and Git Bash on Windows is slow to start programs), so they run side by side.
const runAsync = (file, args, { cwd, env, timeout = 240_000 } = {}) => new Promise((resolve) => {
  const child = spawn(file, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const timer = setTimeout(() => child.kill(), timeout);
  child.on('error', (error) => { clearTimeout(timer); resolve({ status: null, stdout, stderr, error }); });
  child.on('close', (status) => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
});
const works = (file, args) => { const result = run(file, args); return !result.error && result.status === 0; };
const hasGit = works('git', ['--version']);

function findBash() {
  const candidates = process.platform === 'win32'
    ? [join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Git', 'bin', 'bash.exe'), join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Git', 'bin', 'bash.exe')].filter(existsSync)
    : ['bash'];
  return candidates.find((candidate) => run(candidate, ['-c', 'printf ok']).stdout === 'ok');
}
const bash = findBash();
const powershells = ['pwsh', 'powershell'].filter((name) => works(name, ['-NoProfile', '-Command', 'exit 0']));

/** The short (8.3) name of a folder that exists, as Windows spells many temporary folders; the path itself when there is none. */
function shortPathOf(path) {
  if (process.platform !== 'win32' || !powershells.length) return path;
  const result = run(powershells[0], ['-NoProfile', '-Command', '(New-Object -ComObject Scripting.FileSystemObject).GetFolder($env:SMC_PATH).ShortPath'], { env: { ...process.env, SMC_PATH: path } });
  return (result.status === 0 && result.stdout.trim()) || path;
}
const scratch = mkdtempSync(join(tmpdir(), 'smc-ci-kit-'));
process.on('exit', () => rmSync(scratch, { recursive: true, force: true }));
const emptyGitConfig = join(scratch, 'empty-gitconfig');
writeFileSync(emptyGitConfig, '');
let counter = 0;
const fresh = (name) => join(scratch, `${name}-${++counter}`);

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// A bundle on disk, a clone with a local bare remote, and a fake gh

const b64 = (text) => Buffer.from(text, 'utf8').toString('base64');
const part = (path, text) => ({ path, payload: b64(text), payloadType: 'InlineBase64' });
const BASELINE = (name) => [
  part('.platform', `{"metadata":{"type":"SemanticModel","displayName":${JSON.stringify(name)}}}\n`),
  part('definition.pbism', '{"version":"4.2"}\n'),
  part('definition/model.tmdl', 'model Model\n\tculture: en-US\n'),
  part('definition/tables/Sales.tmdl', 'table Sales\n\n\tcolumn Amount\n\t\tdataType: decimal\n'),
  part('definition/tables/Old Table.tmdl', 'table Old\n'),
];
const PROPOSED = (name) => [
  ...BASELINE(name).filter((entry) => !entry.path.includes('Old Table')).map((entry) => (entry.path.endsWith('Sales.tmdl') ? part(entry.path, 'table Sales\n\n\t/// The amount.\n\tcolumn Amount\n\t\tdataType: decimal\n') : entry)),
  part('definition/tables/New Table.tmdl', 'table New\n'),
];

function stubResources() {
  return {
    cli: "import { run } from '../rayfin-app/packages/functions/src/core/definition-apply.js';\nconsole.log(run);\n",
    core: { definitionApply: "import { f } from './fingerprint.js';\nexport const run = f;\n", fingerprint: 'export const f = 1;\n' },
    githubWorkflow: read('github-actions.yml'),
    azurePipeline: read('azure-pipelines.yml'),
    readme: read('README.md'),
    applyPs1: read('apply-bundle.ps1.tpl'),
    applySh: read('apply-bundle.sh.tpl'),
    prBody: read('pr-body.md.tpl'),
    bundleReadme: read('bundle-readme.md.tpl'),
  };
}

/** The same, with the real tool and the real code it needs: what the app puts into a bundle. */
function realResources() {
  const core = join(functions, 'src', 'core');
  return {
    ...stubResources(),
    cli: readFileSync(join(root, 'scripts', 'model-ci.mjs'), 'utf8'),
    core: { definitionApply: readFileSync(join(core, 'definition-apply.js'), 'utf8'), fingerprint: readFileSync(join(core, 'fingerprint.js'), 'utf8') },
  };
}

function unpack(bytes, dir) {
  for (const [name, data] of Object.entries(unzipSync(bytes))) {
    const full = join(dir, name);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, data);
  }
  chmodSync(join(dir, 'apply-bundle.sh'), 0o755);
}

function makeBundle(dir, name = 'Sales', resources = stubResources(), proposed = PROPOSED(name)) {
  const bundle = buildBundle({
    model: { workspaceId: '11111111-2222-4333-8444-555555555555', modelId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', displayName: name },
    baseline: BASELINE(name),
    proposed,
    changes: [{ proposalId: 'p-1', itemId: 'i30', title: 'Describe Amount', route: 'agent-editable', risk: 'safe', summary: 'Adds a description', ops: [{ path: 'definition/tables/Sales.tmdl', kind: 'description', risk: 'safe', object: 'Sales[Amount]' }] }],
    resources,
    now: '2026-11-11T10:32:07Z',
  });
  unpack(bundle.bytes, dir);
  return bundle;
}

function gitEnv(extra = {}) {
  const env = {
    ...process.env, GIT_CONFIG_GLOBAL: emptyGitConfig, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com', ...extra,
  };
  // Windows has one PATH whatever the case of its name, and a copy of the environment may carry two spellings of it.
  const spellings = Object.keys(env).filter((key) => /^path$/i.test(key));
  const chosen = extra.PATH ?? env[spellings[0]];
  for (const key of spellings) delete env[key];
  env.PATH = chosen;
  return env;
}
const git = (cwd, args, options = {}) => run('git', args, { cwd, env: gitEnv(), ...options });
const gitOk = (cwd, args) => {
  const result = git(cwd, args);
  assert.equal(result.status, 0, `git ${args.join(' ')}\n${result.stdout}\n${result.stderr}`);
  return result.stdout.trim();
};

/** A bundle, a clone of a local bare remote with one commit on main, and a fake gh. */
function makeWorld({ name = 'Sales', github = false, model = false, remote = true, files = {} } = {}) {
  const dir = fresh('world');
  const bundleDir = join(dir, 'bundle');
  const cloneDir = join(dir, 'clone');
  const bareDir = join(dir, 'remote.git');
  mkdirSync(bundleDir, { recursive: true });
  const bundle = makeBundle(bundleDir, name);
  if (remote) {
    gitOk(dir, ['init', '--bare', '--initial-branch=main', bareDir]);
    gitOk(dir, ['clone', bareDir, cloneDir]);
  } else {
    mkdirSync(cloneDir, { recursive: true });
    gitOk(cloneDir, ['init', '--initial-branch=main']);
  }
  gitOk(cloneDir, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
  writeFileSync(join(cloneDir, 'README.md'), 'hello\n');
  if (github) { mkdirSync(join(cloneDir, '.github'), { recursive: true }); writeFileSync(join(cloneDir, '.github', 'CODEOWNERS'), '* @owner\n'); }
  if (model) {
    for (const entry of BASELINE(name)) {
      mkdirSync(dirname(join(cloneDir, `${name}.SemanticModel`, entry.path)), { recursive: true });
      writeFileSync(join(cloneDir, `${name}.SemanticModel`, entry.path), Buffer.from(entry.payload, 'base64'));
    }
    writeFileSync(join(cloneDir, `${name}.SemanticModel`, '.gitignore'), '.pbi/localSettings.json\n');
  }
  for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(cloneDir, path)), { recursive: true }); writeFileSync(join(cloneDir, path), text); }
  gitOk(cloneDir, ['add', '-A']);
  gitOk(cloneDir, ['commit', '-m', 'init']);
  if (remote) gitOk(cloneDir, ['push', '-u', 'origin', 'main']);
  if (model) { mkdirSync(join(cloneDir, `${name}.SemanticModel`, '.pbi'), { recursive: true }); writeFileSync(join(cloneDir, `${name}.SemanticModel`, '.pbi', 'localSettings.json'), '{"local":true}\n'); }
  return { dir, bundleDir, cloneDir, bareDir, bundle, name };
}

function fakeGh(dir, { authOk = true, createOk = true } = {}) {
  const bin = join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  const log = join(dir, 'gh.log');
  writeFileSync(join(bin, 'fake-gh.mjs'), `import fs from 'node:fs';
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, cwd: process.cwd() }) + '\\n');
if (args[0] === 'auth') process.exit(${authOk ? 0 : 1});
if (args[0] === 'pr') { if (${createOk}) { console.log('https://github.com/example/repo/pull/7'); process.exit(0); } console.error('GraphQL: nope'); process.exit(1); }
process.exit(0);
`);
  if (process.platform === 'win32') writeFileSync(join(bin, 'gh.cmd'), `@"${process.execPath}" "%~dp0fake-gh.mjs" %*\r\n`);
  // Git Bash finds a program by its name or by .exe, never by .cmd: it gets a script of its own.
  const node = process.execPath.replace(/\\/g, '/');
  writeFileSync(join(bin, 'gh'), `#!/bin/sh\nexec "${node}" "$(dirname "$0")/fake-gh.mjs" "$@"\n`);
  chmodSync(join(bin, 'gh'), 0o755);
  const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);
  return { bin, calls };
}

const withBin = (bin) => ({ PATH: `${bin}${process.platform === 'win32' ? ';' : ':'}${process.env.PATH ?? process.env.Path}` });

const scriptsOf = {
  // Windows PowerShell started from a process that PowerShell 7 started inherits its module path and can no longer find its own modules: it is given none.
  ps: (host) => ({ host, run: (world, args, env = {}) => runAsync(host, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(world.bundleDir, 'apply-bundle.ps1'), ...args], { cwd: world.bundleDir, env: Object.fromEntries(Object.entries(gitEnv(env)).filter(([key]) => !(host === 'powershell' && /^psmodulepath$/i.test(key)))) }), flags: { repo: '-Repo', branch: '-Branch', base: '-Base', folder: '-ModelFolder', dry: '-DryRun', noPr: '-NoPr' } }),
  sh: () => ({ host: 'bash', run: (world, args, env = {}) => runAsync(bash, [join(world.bundleDir, 'apply-bundle.sh'), ...args], { cwd: world.bundleDir, env: gitEnv(env) }), flags: { repo: '--repo', branch: '--branch', base: '--base', folder: '--model-folder', dry: '--dry-run', noPr: '--no-pr' } }),
};
const hosts = [...powershells.map((name) => [`PowerShell (${name})`, scriptsOf.ps(name)]), ...(bash ? [['bash', scriptsOf.sh()]] : [])];
// The first PowerShell and bash also run the whole table of refusals: the scripts are two implementations of one behaviour. Git Bash on Windows is slow
// (it adds minutes), and Linux and macOS run the same script natively, so there the table is run only when SMC_CI_KIT_FULL=1.
const bashTable = process.platform !== 'win32' || process.env.SMC_CI_KIT_FULL === '1';
const extendedHosts = [...hosts.slice(0, powershells.length ? 1 : 0), ...(bashTable ? hosts.filter(([label]) => label === 'bash') : [])];
const repoArg = (script, world) => (script.host === 'bash' ? world.cloneDir.replace(/\\/g, '/') : world.cloneDir);

const branches = (cwd) => gitOk(cwd, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']).split('\n').filter(Boolean).sort();
const remoteBranches = (world) => run('git', ['--git-dir', world.bareDir, 'for-each-ref', '--format=%(refname:short)', 'refs/heads'], { env: gitEnv() }).stdout.trim().split('\n').filter(Boolean).sort();
const subjects = (cwd, range) => gitOk(cwd, ['log', '--format=%s', range]).split('\n').filter(Boolean);
const filesIn = (dir) => {
  const found = [];
  const walk = (current, prefix) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.name === '.git' && prefix === '') continue;
      if (entry.isDirectory()) walk(join(current, entry.name), `${prefix}${entry.name}/`);
      else found.push(`${prefix}${entry.name}`);
    }
  };
  walk(dir, '');
  return found.sort();
};

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// The scripts that put a bundle into a repository

test('the scripts are plain: the PowerShell script is ASCII (Windows PowerShell 5.1 reads it without a byte order mark), the shell script has LF and no BOM', () => {
  const ps1 = Buffer.from(read('apply-bundle.ps1.tpl'));
  assert.ok(ps1.every((byte) => byte < 0x80), 'only ASCII characters');
  const sh = Buffer.from(read('apply-bundle.sh.tpl'));
  assert.equal(sh.subarray(0, 19).toString(), '#!/usr/bin/env bash');
  assert.match(sh.toString(), /^set -euo pipefail$/m);
  for (const text of [ps1.toString(), sh.toString()]) {
    assert.doesNotMatch(text, /--force|--force-with-lease|push\s+-f\b|rm -rf|Remove-Item|git reset|git clean|checkout -f|--delete/, 'nothing that could destroy work');
  }
  assert.match(ps1.toString(), /GIT_LITERAL_PATHSPECS/);
  assert.match(sh.toString(), /GIT_LITERAL_PATHSPECS/);
  assert.doesNotMatch(ps1.toString(), /Get-FileHash|Select-String/, 'nothing that needs a module to be found');
  // Whatever the files in a working tree look like, the scripts of a bundle are LF.
  const world = makeWorld({ github: false });
  for (const name of ['apply-bundle.sh', 'apply-bundle.ps1']) assert.ok(!readFileSync(join(world.bundleDir, name)).includes(13), `${name} in a bundle has no CR`);
  assert.ok(!readFileSync(join(world.bundleDir, '.smc', 'model-ci.mjs')).includes(13));
});

test('the list of files that belong to a person\'s machine is the same in the bundle, the two scripts and the tool', () => {
  const ps1 = read('apply-bundle.ps1.tpl');
  const sh = read('apply-bundle.sh.tpl');
  const cli = readFileSync(join(root, 'scripts', 'model-ci.mjs'), 'utf8');
  const quoted = (text) => [...text.matchAll(/'([^']+)'/g)].map((match) => match[1]);
  const wanted = [...LOCAL_ONLY.names, ...LOCAL_ONLY.paths].sort();
  const names = quoted(/\$LocalOnlyNames = @\(([^)]*)\)/.exec(ps1)[1]);
  const paths = quoted(/\$LocalOnlyPaths = @\(([^)]*)\)/.exec(ps1)[1]);
  assert.deepEqual([...names, ...paths].sort(), wanted);
  assert.deepEqual([...(/\.pbi\/localsettings\.json\|\.pbi\/cache\.abf/.exec(sh) ? LOCAL_ONLY.paths : []), ...(/\.gitignore\|\.gitattributes\|\.ds_store\|thumbs\.db\|desktop\.ini/.exec(sh) ? LOCAL_ONLY.names : [])].sort(), wanted);
  assert.deepEqual([...quoted(/const LOCAL_ONLY_NAMES = \[([^\]]*)\]/.exec(cli)[1]), ...quoted(/const LOCAL_ONLY_PATHS = \[([^\]]*)\]/.exec(cli)[1])].sort(), wanted);
});

describe('apply-bundle: every host puts the bundle into a clone the same way', { skip: !hasGit || !hosts.length ? 'git or a shell is missing' : false, concurrency: 4 }, () => {
  for (const [label, script] of hosts) {
    it(`${label}: a dry run shows every step and changes nothing`, async () => {
      const world = makeWorld({ github: true });
      const before = { head: gitOk(world.cloneDir, ['rev-parse', 'HEAD']), branches: branches(world.cloneDir), files: filesIn(world.cloneDir), remote: remoteBranches(world) };
      const result = await script.run(world, [script.flags.repo, repoArg(script, world), script.flags.dry, script.flags.noPr]);
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      const out = result.stdout;
      assert.match(out, /Dry run: nothing will be changed\./);
      assert.match(out, /would: create the branch smc\/sales-\d{12} from origin\/main/);
      assert.match(out, /would: make Sales\.SemanticModel equal to the baseline folder of the bundle \(5 added, 0 changed, 0 removed/);
      assert.match(out, /would: make Sales\.SemanticModel equal to the proposed folder of the bundle \(5 added, 0 changed, 0 removed.*and add \.smc\/change-sets\/Sales\.SemanticModel\.json/);
      assert.match(out, /would: add \.smc\/model-ci\.mjs/);
      assert.match(out, /would: add \.github\/workflows\/apply-semantic-model\.yml/);
      assert.match(out, /would: push smc\/sales-\d{12} to origin \(never with force\)/);
      assert.match(out, /would: no pull request/);
      assert.match(out, /Dry run finished: nothing was changed\./);
      assert.deepEqual({ head: gitOk(world.cloneDir, ['rev-parse', 'HEAD']), branches: branches(world.cloneDir), files: filesIn(world.cloneDir), remote: remoteBranches(world) }, before);
      assert.equal(gitOk(world.cloneDir, ['status', '--porcelain']), '');
    });

    it(`${label}: it works when the clone is given by its short (8.3) name, the way %TEMP% and old shortcuts spell it`, { skip: process.platform === 'win32' ? false : 'only Windows has short names' }, async (t) => {
      const world = makeWorld({ github: true });
      const short = shortPathOf(world.cloneDir);
      if (!short.includes('~')) return t.skip('this volume has no short names');
      const result = await script.run(world, [script.flags.repo, script.host === 'bash' ? short.replace(/\\/g, '/') : short, script.flags.noPr]);
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      assert.equal(subjects(world.cloneDir, 'main..HEAD').length, 3);
      assert.ok(existsSync(join(world.cloneDir, 'Sales.SemanticModel', 'definition', 'tables', 'New Table.tmdl')));
      assert.ok(existsSync(join(world.cloneDir, '.smc', 'model-ci.mjs')));
      assert.ok(existsSync(join(world.cloneDir, '.github', 'workflows', 'apply-semantic-model.yml')));
      assert.equal(gitOk(world.cloneDir, ['status', '--porcelain']), '');
      return undefined;
    });

    it(`${label}: it creates the branch with the baseline, the changes and the kit, pushes it, and leaves everything else as it was`, async () => {
      const world = makeWorld({ github: true, model: false });
      const readme = readFileSync(join(world.cloneDir, 'README.md'), 'utf8');
      const result = await script.run(world, [script.flags.repo, repoArg(script, world), script.flags.noPr]);
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      const branch = gitOk(world.cloneDir, ['symbolic-ref', '--short', 'HEAD']);
      assert.match(branch, /^smc\/sales-\d{12}$/);
      assert.deepEqual(subjects(world.cloneDir, 'main..HEAD'), ['Add the pipeline kit for semantic models', 'Improve semantic model Sales: 1 change (1 safe, 0 to review)', 'Baseline: Sales as of 2026-11-11']);
      assert.deepEqual(remoteBranches(world), ['main', branch].sort());
      assert.equal(gitOk(world.cloneDir, ['rev-parse', 'HEAD']), run('git', ['--git-dir', world.bareDir, 'rev-parse', branch], { env: gitEnv() }).stdout.trim());
      // The baseline commit holds the model as it was, the next one the change.
      assert.deepEqual(gitOk(world.cloneDir, ['ls-tree', '-r', '--name-only', 'HEAD~2', '--', 'Sales.SemanticModel']).split('\n').sort(), BASELINE('Sales').map((entry) => `Sales.SemanticModel/${entry.path}`).sort());
      assert.deepEqual(filesIn(join(world.cloneDir, 'Sales.SemanticModel')), PROPOSED('Sales').map((entry) => entry.path).sort());
      for (const entry of PROPOSED('Sales')) assert.equal(readFileSync(join(world.cloneDir, 'Sales.SemanticModel', entry.path), 'utf8'), Buffer.from(entry.payload, 'base64').toString('utf8'));
      assert.equal(readFileSync(join(world.cloneDir, '.smc', 'change-sets', 'Sales.SemanticModel.json'), 'utf8'), readFileSync(join(world.bundleDir, 'change-set.json'), 'utf8'));
      for (const file of ['model-ci.mjs', 'definition-apply.mjs', 'fingerprint.mjs', 'README.md', 'github/apply-semantic-model.yml', 'azure-pipelines/apply-semantic-model.yml']) assert.ok(existsSync(join(world.cloneDir, '.smc', file)), file);
      assert.equal(readFileSync(join(world.cloneDir, '.github', 'workflows', 'apply-semantic-model.yml'), 'utf8'), read('github-actions.yml'));
      assert.equal(readFileSync(join(world.cloneDir, 'README.md'), 'utf8'), readme);
      assert.equal(readFileSync(join(world.cloneDir, '.github', 'CODEOWNERS'), 'utf8'), '* @owner\n');
      assert.equal(gitOk(world.cloneDir, ['status', '--porcelain']), '');
      assert.match(result.stdout, /Done\. Review the pull request before it is merged/);
      assert.match(result.stdout, /git switch main/);
    });

    it(`${label}: when the repository already holds the model (with accents in its name), it keeps the files of a person's machine, removes only files of the model, and writes the name correctly everywhere`, async () => {
      const world = makeWorld({ name: 'Ventas año', github: false, model: true, files: { 'other/keep.txt': 'x\n' } });
      const folder = join(world.cloneDir, 'Ventas año.SemanticModel');
      writeFileSync(join(folder, 'definition', 'tables', 'Stale.tmdl'), 'table Stale\n');
      gitOk(world.cloneDir, ['add', '-A']);
      gitOk(world.cloneDir, ['commit', '-m', 'stale file']);
      gitOk(world.cloneDir, ['push', 'origin', 'main']);
      // The baseline of the bundle has no Stale.tmdl: the baseline commit removes it. The ignored local file stays.
      const result = await script.run(world, [script.flags.repo, repoArg(script, world), script.flags.noPr]);
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      assert.match(gitOk(world.cloneDir, ['symbolic-ref', '--short', 'HEAD']), /^smc\/ventas-a-o-\d{12}$/);
      const log = git(world.cloneDir, ['-c', 'core.quotepath=false', 'log', '--format=%s', 'main..HEAD']).stdout.split('\n').filter(Boolean);
      assert.deepEqual(log, ['Add the pipeline kit for semantic models', 'Improve semantic model Ventas año: 1 change (1 safe, 0 to review)', 'Baseline: Ventas año as of 2026-11-11']);
      assert.ok(!existsSync(join(folder, 'definition', 'tables', 'Stale.tmdl')));
      assert.ok(!existsSync(join(folder, 'definition', 'tables', 'Old Table.tmdl')));
      assert.ok(existsSync(join(folder, 'definition', 'tables', 'New Table.tmdl')));
      assert.equal(readFileSync(join(folder, '.gitignore'), 'utf8'), '.pbi/localSettings.json\n');
      assert.equal(readFileSync(join(folder, '.pbi', 'localSettings.json'), 'utf8'), '{"local":true}\n');
      assert.equal(readFileSync(join(world.cloneDir, 'other', 'keep.txt'), 'utf8'), 'x\n');
      assert.ok(!existsSync(join(world.cloneDir, '.github', 'workflows')), 'no GitHub workflow in a repository that is not on GitHub');
      assert.match(result.stdout, /no workflow added: this does not look like a GitHub repository/);
    });

    it(`${label}: it opens the pull request with gh from inside the clone: base, head, title from the commit message, and the text of the bundle`, async () => {
      const world = makeWorld({ github: true });
      const gh = fakeGh(world.dir);
      const result = await script.run(world, [script.flags.repo, repoArg(script, world)], withBin(gh.bin));
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      const calls = gh.calls();
      assert.deepEqual(calls[0].args, ['auth', 'status']);
      const create = calls.find((call) => call.args[0] === 'pr');
      const branch = gitOk(world.cloneDir, ['symbolic-ref', '--short', 'HEAD']);
      assert.deepEqual(create.args.slice(0, 7), ['pr', 'create', '--base', 'main', '--head', branch, '--title']);
      assert.equal(create.args[7], 'Improve semantic model Sales: 1 change (1 safe, 0 to review)');
      assert.equal(create.args[8], '--body-file');
      assert.equal(readFileSync(create.args[9], 'utf8'), readFileSync(join(world.bundleDir, 'PR-BODY.md'), 'utf8'));
      assert.equal(lstatSync(create.cwd).isDirectory(), true);
      assert.equal(readFileSync(join(create.cwd, 'README.md'), 'utf8'), 'hello\n', 'gh runs in the clone');
      assert.match(result.stdout, /opened: https:\/\/github\.com\/example\/repo\/pull\/7/);
    });

    it(`${label}: a pull request that cannot be opened is reported after the push, with what to do`, async () => {
      const world = makeWorld({ github: true });
      const gh = fakeGh(world.dir, { createOk: false });
      const result = await script.run(world, [script.flags.repo, repoArg(script, world)], withBin(gh.bin));
      assert.equal(result.status, 1);
      assert.match(result.stdout + result.stderr, /The branch was pushed, but the pull request could not be opened: [^]*nope/);
      assert.match(result.stdout + result.stderr, /Open it yourself from smc\/sales-\d{12} into main, with PR-BODY\.md as the description/);
      assert.ok(remoteBranches(world).some((name) => name.startsWith('smc/')));
    });
  }

  for (const [label, script] of extendedHosts) {
    it(`${label}: when the repository holds exactly the baseline, there is no baseline commit, and a kit that is already there is kept`, async () => {
      const world = makeWorld({ github: true, model: false });
      const folder = join(world.cloneDir, 'Sales.SemanticModel');
      for (const entry of BASELINE('Sales')) { mkdirSync(dirname(join(folder, entry.path)), { recursive: true }); writeFileSync(join(folder, entry.path), Buffer.from(entry.payload, 'base64')); }
      for (const file of ['model-ci.mjs', 'definition-apply.mjs', 'fingerprint.mjs', 'README.md', 'github/apply-semantic-model.yml', 'azure-pipelines/apply-semantic-model.yml']) {
        mkdirSync(dirname(join(world.cloneDir, '.smc', file)), { recursive: true });
        writeFileSync(join(world.cloneDir, '.smc', file), readFileSync(join(world.bundleDir, '.smc', file)));
      }
      writeFileSync(join(world.cloneDir, '.smc', 'model-ci.mjs'), '// my own version\n');
      mkdirSync(join(world.cloneDir, '.github', 'workflows'), { recursive: true });
      writeFileSync(join(world.cloneDir, '.github', 'workflows', 'apply-semantic-model.yml'), read('github-actions.yml'));
      gitOk(world.cloneDir, ['add', '-A']);
      gitOk(world.cloneDir, ['commit', '-m', 'model and kit']);
      gitOk(world.cloneDir, ['push', 'origin', 'main']);
      const result = await script.run(world, [script.flags.repo, repoArg(script, world), script.flags.noPr]);
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      assert.deepEqual(subjects(world.cloneDir, 'main..HEAD'), ['Improve semantic model Sales: 1 change (1 safe, 0 to review)']);
      assert.match(result.stdout, /the repository already holds this baseline: no commit needed/);
      assert.match(result.stdout, /keep \.smc\/model-ci\.mjs \(differs from the one in this bundle; left as it is\)/);
      assert.match(result.stdout, /nothing to add: the repository already has the kit/);
      assert.equal(readFileSync(join(world.cloneDir, '.smc', 'model-ci.mjs'), 'utf8'), '// my own version\n');
    });

    const refuses = (name, setup, args, expected) => it(`${label}: it refuses ${name}, and changes nothing`, async () => {
      const world = makeWorld({ github: true });
      const extra = setup?.(world) ?? {};
      const before = { head: gitOk(world.cloneDir, ['rev-parse', 'HEAD']), branches: branches(world.cloneDir), files: filesIn(world.cloneDir), remote: remoteBranches(world) };
      const result = await script.run(world, typeof args === 'function' ? args(script, world) : args, extra.env ?? {});
      assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
      assert.match(result.stdout + result.stderr, expected);
      assert.deepEqual({ head: gitOk(world.cloneDir, ['rev-parse', 'HEAD']), branches: branches(world.cloneDir), remote: remoteBranches(world) }, { head: before.head, branches: before.branches, remote: before.remote });
      if (!extra.dirty) assert.deepEqual(filesIn(world.cloneDir), before.files);
    });
    const common = (script, world) => [script.flags.repo, repoArg(script, world), script.flags.noPr];
    refuses('a working tree with uncommitted changes', (world) => { writeFileSync(join(world.cloneDir, 'mine.txt'), 'x\n'); return { dirty: true }; }, common, /uncommitted changes[^]*mine\.txt/);
    refuses('a branch name that exists in the clone', (world) => gitOk(world.cloneDir, ['branch', 'taken']), (s, w) => [...common(s, w), s.flags.branch, 'taken'], /The branch taken already exists in this clone/);
    refuses('a branch name that exists on origin', (world) => { gitOk(world.cloneDir, ['push', 'origin', 'main:refs/heads/taken-remote']); }, (s, w) => [...common(s, w), s.flags.branch, 'taken-remote'], /The branch taken-remote already exists on origin/);
    refuses('a branch name git does not accept', null, (s, w) => [...common(s, w), s.flags.branch, 'bad..name'], /not a valid Git branch name/);
    refuses('a base branch that is not on origin', null, (s, w) => [...common(s, w), s.flags.base, 'nope'], /The base branch nope was not found on origin/);
    refuses('a folder that is not a clone', null, (s, w) => [s.flags.repo, (() => { const plain = join(w.dir, 'plain'); mkdirSync(plain, { recursive: true }); return plain; })(), s.flags.noPr], /not a Git repository/);
    refuses('a folder inside the clone instead of its top', (world) => { mkdirSync(join(world.cloneDir, 'sub')); }, (s, w) => [s.flags.repo, join(repoArg(s, w), 'sub'), s.flags.noPr], /must be the top folder of the clone/);
    refuses('a missing -Repo', null, () => [], /Say where your clone is/);
    for (const [why, folder] of [['.. in the path', '../x.SemanticModel'], ['an absolute path', process.platform === 'win32' ? 'C:\\x.SemanticModel' : '/tmp/x.SemanticModel'], ['the .github folder', '.github'], ['a name that does not end with .SemanticModel', 'Sales']]) {
      refuses(`a model folder with ${why}`, null, (s, w) => [...common(s, w), s.flags.folder, folder], /ModelFolder|model-folder/i);
    }
    refuses('gh that is not signed in', (world) => ({ env: withBin(fakeGh(world.dir, { authOk: false }).bin) }), (s, w) => [s.flags.repo, repoArg(s, w)], /gh is not signed in/);
    it(`${label}: it needs an origin for a pull request, and creates only the commits without one when asked not to`, async () => {
      const world = makeWorld({ remote: false });
      const gh = fakeGh(world.dir);
      const refused = await script.run(world, [script.flags.repo, repoArg(script, world)], withBin(gh.bin));
      assert.equal(refused.status, 1);
      assert.match(refused.stdout + refused.stderr, /no remote called origin/);
      const local = await script.run(world, [script.flags.repo, repoArg(script, world), script.flags.noPr]);
      assert.equal(local.status, 0, `${local.stdout}\n${local.stderr}`);
      assert.match(local.stdout, /no remote called origin: the commits stay in this clone/);
      assert.deepEqual(subjects(world.cloneDir, 'main..HEAD').length, 3);
    });

    it(`${label}: it uses the branch and the base it is given, and a model folder below the top of the repository`, async () => {
      const world = makeWorld({ github: true });
      gitOk(world.cloneDir, ['checkout', '-b', 'develop']);
      writeFileSync(join(world.cloneDir, 'develop.txt'), 'x\n');
      gitOk(world.cloneDir, ['add', '-A']);
      gitOk(world.cloneDir, ['commit', '-m', 'develop']);
      gitOk(world.cloneDir, ['push', 'origin', 'develop']);
      const result = await script.run(world, [script.flags.repo, repoArg(script, world), script.flags.noPr, script.flags.branch, 'smc/mine', script.flags.base, 'develop', script.flags.folder, 'models\\Sales.SemanticModel']);
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      assert.equal(gitOk(world.cloneDir, ['symbolic-ref', '--short', 'HEAD']), 'smc/mine');
      assert.deepEqual(subjects(world.cloneDir, 'origin/develop..HEAD').length, 3);
      assert.ok(existsSync(join(world.cloneDir, 'models', 'Sales.SemanticModel', 'definition', 'tables', 'New Table.tmdl')));
      assert.ok(!existsSync(join(world.cloneDir, 'Sales.SemanticModel')));
      assert.ok(existsSync(join(world.cloneDir, '.smc', 'change-sets', 'Sales.SemanticModel.json')));
      assert.equal(readFileSync(join(world.cloneDir, 'develop.txt'), 'utf8'), 'x\n');
    });

    it(`${label}: a link inside the model folder stops it before anything is written`, { skip: process.platform === 'win32' && script.host === 'bash' ? 'junctions are not links to Git Bash' : false }, async () => {
      const world = makeWorld({ github: true, model: true });
      const outside = join(world.dir, 'outside');
      mkdirSync(outside);
      writeFileSync(join(outside, 'precious.txt'), 'keep\n');
      try { symlinkSync(outside, join(world.cloneDir, 'Sales.SemanticModel', 'linked'), 'junction'); } catch { return; }
      gitOk(world.cloneDir, ['add', '-A']);
      gitOk(world.cloneDir, ['commit', '-m', 'a link']);
      gitOk(world.cloneDir, ['push', 'origin', 'main']);
      const result = await script.run(world, [script.flags.repo, repoArg(script, world), script.flags.noPr]);
      assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
      assert.match(result.stdout + result.stderr, /is a link/);
      assert.equal(readFileSync(join(outside, 'precious.txt'), 'utf8'), 'keep\n');
    });
  }

  it('the scripts tell what they are about with --help (bash) and refuse unknown options', { skip: bash ? false : 'bash is missing' }, () => {
    const world = makeWorld();
    const help = run(bash, [join(world.bundleDir, 'apply-bundle.sh'), '--help'], { env: gitEnv() });
    assert.equal(help.status, 0);
    assert.match(help.stdout, /Usage: \.\/apply-bundle\.sh --repo <folder>/);
    const unknown = run(bash, [join(world.bundleDir, 'apply-bundle.sh'), '--force'], { env: gitEnv() });
    assert.equal(unknown.status, 1);
    assert.match(unknown.stderr, /Unknown option: --force/);
    const spelled = run(bash, [join(world.bundleDir, 'apply-bundle.sh'), '-Repo', world.cloneDir.replace(/\\/g, '/'), '-DryRun', '-NoPr'], { env: gitEnv() });
    assert.equal(spelled.status, 0, spelled.stderr);
    assert.match(spelled.stdout, /Dry run finished/);
  });

  it('a folder that is not an unzipped bundle is refused', { skip: powershells.length || bash ? false : 'no shell' }, async () => {
    const world = makeWorld();
    rmSync(join(world.bundleDir, 'PR-BODY.md'));
    for (const [label, script] of hosts) {
      const result = await script.run(world, [script.flags.repo, repoArg(script, world), script.flags.dry, script.flags.noPr]);
      assert.equal(result.status, 1, label);
      assert.match(result.stdout + result.stderr, /does not look like an unzipped bundle: PR-BODY\.md is missing/, label);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// The workflow for GitHub Actions

const workflowText = read('github-actions.yml');
const workflow = yamlLib ? yamlLib.parse(workflowText, { strict: true }) : undefined;
const structured = { skip: yamlLib ? false : 'the yaml package is not installed (npm ci --prefix rayfin-app)' };
const stepsOf = (doc) => doc.jobs.deploy.steps;
const stepNamed = (doc, pattern) => stepsOf(doc).find((step) => pattern.test(step.name ?? ''));
const runBlocks = (doc) => stepsOf(doc).filter((step) => typeof step.run === 'string');

test('the GitHub workflow is valid YAML with one job, and starts only from a push to the default branch on model folders or from a person', structured, () => {
  assert.deepEqual(Object.keys(workflow.jobs), ['deploy']);
  assert.deepEqual(Object.keys(workflow.on).sort(), ['push', 'workflow_dispatch']);
  assert.deepEqual(workflow.on.push.paths, ['**/*.SemanticModel/**']);
  assert.ok(workflow.on.push.branches.length >= 1);
  const inputs = workflow.on.workflow_dispatch.inputs;
  assert.deepEqual(Object.keys(inputs).sort(), ['mode', 'model_folder', 'ref']);
  assert.equal(inputs.mode.type, 'choice');
  assert.deepEqual(inputs.mode.options, ['verify', 'apply', 'restore']);
  assert.equal(inputs.mode.default, 'verify', 'a run started by hand only compares unless it is told to write');
  assert.match(workflow.jobs.deploy.if, /github\.event_name != 'push' \|\| github\.ref_name == github\.event\.repository\.default_branch/);
  assert.equal(workflow.jobs.deploy['timeout-minutes'], 60);
  assert.equal(workflow.concurrency['cancel-in-progress'], false);
  assert.match(workflow.concurrency.group, /vars\.FABRIC_WORKSPACE_ID/);
});

test('the GitHub workflow can neither be started by a pull request nor use more permission than it needs', structured, () => {
  assert.doesNotMatch(workflowText, /pull_request/);
  assert.deepEqual(workflow.permissions, { contents: 'read', 'id-token': 'write' });
  assert.equal(workflow.jobs.deploy.permissions, undefined);
  assert.doesNotMatch(workflowText, /\bsecrets\./, 'nothing in the workflow needs a secret');
  assert.doesNotMatch(workflowText, /client-secret|creds:|password|AZURE_CREDENTIALS/i);
});

test('the GitHub workflow signs in with OpenID Connect from variables, and pins every action by major version', structured, () => {
  const login = stepsOf(workflow).find((step) => /^azure\/login@/.test(step.uses ?? ''));
  assert.equal(login.uses, 'azure/login@v2');
  assert.deepEqual(login.with, { 'client-id': '${{ vars.AZURE_CLIENT_ID }}', 'tenant-id': '${{ vars.AZURE_TENANT_ID }}', 'allow-no-subscriptions': true });
  for (const step of stepsOf(workflow).filter((entry) => entry.uses)) assert.match(step.uses, /^[\w-]+\/[\w-]+@v\d+$/, step.uses);
  assert.deepEqual([...new Set(stepsOf(workflow).filter((step) => step.uses).map((step) => step.uses))].sort(), ['actions/checkout@v4', 'actions/setup-node@v4', 'actions/upload-artifact@v4', 'azure/login@v2']);
  assert.equal(stepsOf(workflow).find((step) => step.uses === 'actions/setup-node@v4').with['node-version'], 24);
  const checkouts = stepsOf(workflow).filter((step) => step.uses === 'actions/checkout@v4');
  assert.equal(checkouts.length, 2);
  for (const checkout of checkouts) assert.equal(checkout.with['persist-credentials'], false);
});

test('the GitHub workflow runs in an environment, so that reviewers can be required, and the target comes only from repository variables', structured, () => {
  assert.equal(workflow.jobs.deploy.environment, "${{ vars.SMC_ENVIRONMENT || 'fabric' }}");
  const env = workflow.jobs.deploy.env;
  assert.equal(env.WORKSPACE_ID, '${{ vars.FABRIC_WORKSPACE_ID }}');
  assert.equal(env.MODEL_ID, '${{ vars.FABRIC_MODEL_ID }}');
  for (const block of runBlocks(workflow)) {
    for (const match of block.run.matchAll(/--workspace\s+(\S+)/g)) assert.equal(match[1], '"$WORKSPACE_ID"');
  }
  const everywhere = JSON.stringify(workflow);
  assert.equal(everywhere.match(/vars\.FABRIC_WORKSPACE_ID/g).length, 2, 'only the variable of the job and the name of the concurrency group use it');
  assert.doesNotMatch(workflowText, /change-set\.json[^\n]*workspace|inputs\.workspace/i, 'the workspace is never taken from the change set or from an input');
});

test('the GitHub workflow puts no expression into a shell script: everything reaches a script as an environment variable that is quoted', structured, () => {
  for (const step of runBlocks(workflow)) {
    assert.doesNotMatch(step.run, /\$\{\{/, `${step.name} has an expression in its script`);
    for (const name of ['WORKSPACE_ID', 'FOLDER', 'MODEL_ID', 'INPUT_FOLDER', 'INPUT_REF', 'CHANGE_SET', 'BEFORE_SHA', 'AFTER_SHA']) {
      assert.doesNotMatch(step.run, new RegExp(`(?<=[\\s=(])\\$${name}(?=[\\s)]|$)`, 'm'), `${step.name}: $${name} is not quoted`);
    }
    assert.match(step.run, /^set -/m, `${step.name} sets its shell options`);
  }
});

test('the GitHub workflow finds exactly one model folder before it signs in, backs up before it writes, and verifies after', structured, () => {
  const order = stepsOf(workflow).map((step) => step.name ?? step.uses);
  const at = (pattern) => order.findIndex((name) => pattern.test(name));
  assert.ok(at(/Find the model folder/) >= 0 && at(/Find the model folder/) < at(/Sign in to Azure/), 'the folder is found before anything is signed in');
  assert.ok(at(/Back up the live model/) < at(/Apply the change/) && at(/Apply the change/) < at(/Verify the live model/), 'backup, apply, verify in this order');
  assert.ok(at(/Check the settings/) < at(/Check out the repository/), 'the settings are checked before any code is fetched');
  const find = stepNamed(workflow, /Find the model folder/);
  assert.match(find.run, /model-ci\.mjs "\$\{args\[@\]\}"/);
  assert.match(find.run, /args=\(detect --source "\$source_dir"\)/);
  assert.match(find.run, /--folder "\$INPUT_FOLDER"/);
  assert.match(find.run, /--from "\$BEFORE_SHA" --to "\$AFTER_SHA"/);
  assert.equal(find.id, 'folder');
  const apply = stepNamed(workflow, /Apply the change/);
  assert.equal(apply.if, "env.MODE == 'apply'");
  assert.match(apply.run, /--change-set "\$CHANGE_SET"/);
  assert.match(apply.run, /--backup-dir backups/);
  assert.equal(apply.env.CHANGE_SET, '${{ steps.folder.outputs.change_set }}');
  assert.match(apply.run, /\[ "\$rc" -eq 2 \]/);
  assert.match(stepNamed(workflow, /Back up the live model/).run, /backup --workspace "\$WORKSPACE_ID" --folder "\$FOLDER" --out backups/);
  assert.equal(stepNamed(workflow, /Verify the live model/).run.includes('verify --workspace "$WORKSPACE_ID" --folder "$FOLDER"'), true);
});

test('the GitHub workflow restores from another commit, checked out beside the current one, and only when it is told which', structured, () => {
  const restoreCheckout = stepsOf(workflow).find((step) => step.uses === 'actions/checkout@v4' && step.with.path === 'smc-source');
  assert.equal(restoreCheckout.with.ref, '${{ inputs.ref }}');
  assert.match(restoreCheckout.if, /env\.MODE == 'restore'/);
  const restore = stepNamed(workflow, /Restore the live model/);
  assert.equal(restore.if, "env.MODE == 'restore'");
  assert.match(restore.run, /restore --workspace "\$WORKSPACE_ID" --folder "\$FOLDER" --backup-dir backups/);
  const check = stepNamed(workflow, /Check the settings/);
  assert.match(check.run, /Restore needs "ref"/);
  assert.match(check.run, /Apply and restore run only from the default branch/);
  assert.match(stepNamed(workflow, /Find the model folder/).run, /source_dir=smc-source/);
});

test('the GitHub workflow keeps the backups as an artifact for 90 days even when the run fails, with the hidden files of a model folder', structured, () => {
  const upload = stepsOf(workflow).find((step) => step.uses === 'actions/upload-artifact@v4');
  assert.equal(upload.if, 'always()');
  assert.equal(upload.with['retention-days'], 90);
  assert.equal(upload.with.path, 'backups/');
  assert.equal(upload.with['include-hidden-files'], true, 'without it .platform and .pbi would be left out of the backup');
  assert.match(upload.with.name, /github\.run_id/);
});

test('the GitHub workflow runs its shell steps through a syntax check', { skip: !yamlLib ? 'the yaml package is not installed (npm ci --prefix rayfin-app)' : bash ? false : 'bash is missing' }, () => {
  for (const step of runBlocks(workflow)) {
    const result = run(bash, ['-n'], { input: step.run });
    assert.equal(result.status, 0, `${step.name}: ${result.stderr}`);
  }
});

describe('the settings check of the GitHub workflow, run as it is shipped', { skip: !bash || !yamlLib ? 'bash or the yaml package is missing' : false }, () => {
  const guid = '11111111-2222-4333-8444-555555555555';
  const good = { MODE: 'apply', WORKSPACE_ID: guid, MODEL_ID: '', INPUT_REF: '', REF_NAME: 'main', DEFAULT_BRANCH: 'main', AZURE_CLIENT_ID: guid, AZURE_TENANT_ID: guid };
  const check = (overrides) => run(bash, ['-s'], { input: stepNamed(workflow, /Check the settings/).run, env: { PATH: process.env.PATH ?? process.env.Path, ...good, ...overrides } });
  const cases = [
    ['applies from the default branch', {}, 0],
    ['compares from any branch', { MODE: 'verify', REF_NAME: 'feature' }, 0],
    ['restores a version that is named', { MODE: 'restore', INPUT_REF: 'v1.2/rc-1' }, 0],
    ['accepts the id of a model', { MODEL_ID: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' }, 0],
    ['stops without a workspace', { WORKSPACE_ID: '' }, 1, /FABRIC_WORKSPACE_ID/],
    ['stops when the workspace is not an id', { WORKSPACE_ID: 'my-workspace' }, 1, /FABRIC_WORKSPACE_ID/],
    ['stops when the workspace has something appended', { WORKSPACE_ID: `${guid}; rm -rf ~` }, 1, /FABRIC_WORKSPACE_ID/],
    ['stops without the application id', { AZURE_CLIENT_ID: '' }, 1, /AZURE_CLIENT_ID/],
    ['stops without the tenant id', { AZURE_TENANT_ID: 'tenant' }, 1, /AZURE_TENANT_ID/],
    ['stops when the model id is not an id', { MODEL_ID: 'Sales' }, 1, /FABRIC_MODEL_ID/],
    ['stops for a mode it does not know', { MODE: 'delete' }, 1, /verify, apply or restore/],
    ['refuses apply from another branch', { REF_NAME: 'feature' }, 1, /only from the default branch/],
    ['refuses restore from another branch', { MODE: 'restore', INPUT_REF: 'v1', REF_NAME: 'feature' }, 1, /only from the default branch/],
    ['refuses restore without a version', { MODE: 'restore' }, 1, /Restore needs "ref"/],
    ['refuses apply with a version', { INPUT_REF: 'v1' }, 1, /Apply always uses the commit/],
    ['refuses a version with a space', { MODE: 'verify', INPUT_REF: 'a b' }, 1, /"ref" must be/],
    ['refuses a version with a command in it', { MODE: 'verify', INPUT_REF: '$(touch x)' }, 1, /"ref" must be/],
    ['refuses a version with a semicolon', { MODE: 'verify', INPUT_REF: 'v1;id' }, 1, /"ref" must be/],
    ['refuses a version that is too long', { MODE: 'verify', INPUT_REF: 'a'.repeat(201) }, 1, /"ref" must be/],
  ];
  for (const [name, overrides, status, message] of cases) {
    it(name, () => {
      const result = check(overrides);
      assert.equal(result.status, status, `${result.stdout}${result.stderr}`);
      if (message) assert.match(result.stdout, message);
      else assert.equal(result.stdout, '');
    });
  }
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// The workflow, step by step, on a repository and a Fabric on this computer

describe('the GitHub workflow, run step by step on a repository and a Fabric on this computer', { skip: !bash || !hasGit || !yamlLib ? 'bash, git or the yaml package is missing' : false }, () => {
  const { TOKEN, WORKSPACE_ID, MODEL_ID, createFakeFabric, startFakeFabricServer, json } = fabricStandIn;
  const guid = '11111111-2222-4333-8444-555555555555';
  const NAMES = {
    check: /Check the settings/, find: /Find the model folder/, backup: /Back up the live model/, apply: /Apply the change/,
    restore: /Restore the live model/, verify: /Verify the live model/, summary: /Write the summary/,
  };
  const forward = (path) => path.replace(/\\/g, '/');
  const texts = (parts) => Object.fromEntries(parts.map((entry) => [entry.path, Buffer.from(entry.payload, 'base64').toString('utf8')]));
  // What the app proposes: an edit in a file and a file added; the live model is never asked to lose a part.
  const FLOW_PROPOSED = [
    ...BASELINE('Sales').map((entry) => (entry.path.endsWith('/Sales.tmdl') ? part(entry.path, 'table Sales\n\n\t/// The amount.\n\tcolumn Amount\n\t\tdataType: decimal\n') : entry)),
    part('definition/tables/New Table.tmdl', 'table New\n'),
  ];
  let flow;
  let fake;
  let server;
  let runs = 0;

  /** What the list and the lookup of semantic models answer; the stand-in of the apply code's tests only has the definition. */
  const withCatalog = (inner) => async (url, init = {}) => {
    const target = new URL(url);
    const list = /^\/v1\/workspaces\/([^/]+)\/semanticModels$/.exec(target.pathname);
    const one = /^\/v1\/workspaces\/([^/]+)\/semanticModels\/([^/]+)$/.exec(target.pathname);
    if (!list && !one) return inner.fetch(url, init);
    if (new Headers(init.headers ?? {}).get('authorization') !== `Bearer ${TOKEN}`) return json(401, { errorCode: 'Unauthorized' });
    const model = { id: MODEL_ID, displayName: 'Sales', type: 'SemanticModel', workspaceId: WORKSPACE_ID };
    if (one) return one[2] === MODEL_ID ? json(200, model) : json(404, { errorCode: 'ItemNotFound' });
    return json(200, { value: [model] });
  };

  /** A repository the way a merged pull request leaves it: the baseline commit, then the commit with the change, the change set and the kit. */
  function buildFlow() {
    const dir = fresh('flow');
    const clone = join(dir, 'repo');
    const bundleDir = join(dir, 'bundle');
    mkdirSync(clone, { recursive: true });
    mkdirSync(bundleDir, { recursive: true });
    makeBundle(bundleDir, 'Sales', realResources(), FLOW_PROPOSED);
    gitOk(clone, ['init', '--initial-branch=main']);
    writeFileSync(join(clone, 'README.md'), 'hello\n');
    gitOk(clone, ['add', '-A']);
    gitOk(clone, ['commit', '-m', 'init']);
    cpSync(join(bundleDir, 'baseline', 'Sales.SemanticModel'), join(clone, 'Sales.SemanticModel'), { recursive: true });
    gitOk(clone, ['add', '-A']);
    gitOk(clone, ['commit', '-m', 'Baseline']);
    const baseline = gitOk(clone, ['rev-parse', 'HEAD']);
    rmSync(join(clone, 'Sales.SemanticModel'), { recursive: true });
    cpSync(join(bundleDir, 'proposed', 'Sales.SemanticModel'), join(clone, 'Sales.SemanticModel'), { recursive: true });
    cpSync(join(bundleDir, '.smc'), join(clone, '.smc'), { recursive: true });
    mkdirSync(join(clone, '.smc', 'change-sets'), { recursive: true });
    cpSync(join(bundleDir, 'change-set.json'), join(clone, '.smc', 'change-sets', 'Sales.SemanticModel.json'));
    gitOk(clone, ['add', '-A']);
    gitOk(clone, ['commit', '-m', 'Improve semantic model Sales']);
    return { dir, clone, baseline, head: gitOk(clone, ['rev-parse', 'HEAD']) };
  }

  /** One step of the workflow, as the runner starts a bash step: the script of the step, a file, bash with the options of the runner. Asynchronous: the stand-in of Fabric answers from this process. */
  function step(pattern, env) {
    const found = stepNamed(workflow, pattern);
    assert.ok(found?.run, `the workflow has a step like ${pattern}`);
    const script = join(flow.dir, `step-${++runs}.sh`);
    writeFileSync(script, found.run);
    return runAsync(bash, ['--noprofile', '--norc', '-e', '-o', 'pipefail', script], { cwd: flow.clone, env });
  }

  /** The steps of a run that has something to run, in the order of the workflow, each with what the earlier ones left for it. */
  async function runFlow({ mode, ref = '', folder = '', from = flow.baseline, to = flow.head, event = 'push', model = '' }) {
    const tmp = join(flow.dir, `run-${++runs}`);
    mkdirSync(tmp, { recursive: true });
    const output = join(tmp, 'output');
    const summary = join(tmp, 'summary');
    writeFileSync(output, '');
    writeFileSync(summary, '');
    rmSync(join(flow.clone, 'backups'), { recursive: true, force: true });
    rmSync(join(flow.clone, 'smc-source'), { recursive: true, force: true });
    git(flow.clone, ['worktree', 'prune']);
    const env = gitEnv({
      PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? process.env.Path}`,
      MODE: mode, WORKSPACE_ID, MODEL_ID: model, INPUT_REF: ref, INPUT_FOLDER: folder, EVENT_NAME: event, BEFORE_SHA: from, AFTER_SHA: to, REF_NAME: 'main', DEFAULT_BRANCH: 'main',
      AZURE_CLIENT_ID: guid, AZURE_TENANT_ID: guid, ACTOR: 'octo cat',
      RUNNER_TEMP: forward(tmp), GITHUB_OUTPUT: forward(output), GITHUB_STEP_SUMMARY: forward(summary),
      FABRIC_TOKEN: TOKEN, FABRIC_BASE_URL: server.baseUrl,
    });
    const results = {};
    let outputs = {};
    const go = async (key, extra = {}) => { results[key] = await step(NAMES[key], { ...env, ...extra }); return results[key].status === 0; };
    const finish = async () => {
      await step(NAMES.summary, { ...env, FOLDER: outputs.path ?? '' });
      const kept = existsSync(join(flow.clone, 'backups')) ? readdirSync(join(flow.clone, 'backups'), { withFileTypes: true }) : [];
      return {
        results, outputs, summary: readFileSync(summary, 'utf8'),
        backups: kept.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort(),
        journals: kept.filter((entry) => entry.isFile()).map((entry) => entry.name.replace(/^\d{8}T\d{6}Z-/, '')).sort(),
      };
    };
    if (!(await go('check'))) return finish();
    if (mode === 'restore' || (mode === 'verify' && ref)) gitOk(flow.clone, ['worktree', 'add', '--detach', 'smc-source', ref]);
    if (!(await go('find'))) return finish();
    outputs = Object.fromEntries(readFileSync(output, 'utf8').split('\n').filter(Boolean).map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
    const shared = { FOLDER: outputs.path, CHANGE_SET: outputs.change_set };
    if ((mode === 'apply' || mode === 'restore') && !(await go('backup', shared))) return finish();
    if (mode === 'apply' && !(await go('apply', shared))) return finish();
    if (mode === 'restore' && !(await go('restore', shared))) return finish();
    await go('verify', shared);
    return finish();
  }

  const everything = (flowRun) => [flowRun.summary, ...Object.values(flowRun.results).flatMap((result) => [result.stdout, result.stderr])].join('\n');

  before(async () => {
    flow = buildFlow();
    fake = createFakeFabric({ parts: BASELINE('Sales'), readMode: 'immediate', writeMode: 'immediate' });
    server = await startFakeFabricServer({ fetch: withCatalog(fake), config: fake.config });
  });
  after(async () => { await server?.close(); });

  it('applies what a pull request merged: it finds the folder from the push, backs up, applies with the change set, verifies, and writes the summary', async () => {
    fake.setParts(BASELINE('Sales'));
    const written = fake.counts.updateDefinition;
    const flowRun = await runFlow({ mode: 'apply' });
    for (const [key, result] of Object.entries(flowRun.results)) assert.equal(result.status, 0, `${key}\n${result.stdout}\n${result.stderr}`);
    assert.deepEqual(Object.keys(flowRun.results), ['check', 'find', 'backup', 'apply', 'verify']);
    assert.deepEqual(flowRun.outputs, { path: 'Sales.SemanticModel', change_set: '.smc/change-sets/Sales.SemanticModel.json' });
    assert.equal(fake.counts.updateDefinition - written, 1, 'one update');
    assert.deepEqual(texts(fake.parts), texts(FLOW_PROPOSED), 'the live model is the proposed one');
    assert.match(flowRun.results.apply.stdout, /Applied: the live model "Sales" matches the folder\./);
    assert.doesNotMatch(flowRun.results.apply.stdout, /no check against changes made since/, 'the change set is what the check of the base is made from');
    assert.match(flowRun.results.verify.stdout, /The live model matches the folder/);
    assert.equal(flowRun.backups.length, 2);
    assert.deepEqual(flowRun.backups.map((name) => name.replace(/^\d{8}T\d{6}Z-/, '')).sort(), ['before-apply', 'manual']);
    assert.deepEqual(flowRun.journals, ['apply-operation.json'], 'the progress of the operation is kept next to the backups, with no model content');
    for (const name of flowRun.backups) assert.ok(existsSync(join(flow.clone, 'backups', name, 'manifest.json')));
    for (const heading of ['## Semantic model: apply', '- Folder: `Sales.SemanticModel`', '- Started by: octo_cat', '### backup', '### apply', '### verify']) assert.ok(flowRun.summary.includes(heading), heading);
    assert.ok(!flowRun.summary.includes('### restore'));
    assert.ok(!everything(flowRun).includes(TOKEN), 'the token is nowhere');
  });

  it('does nothing when it runs again after the change was applied, and finds the model by the id in the variable', async () => {
    fake.setParts(FLOW_PROPOSED);
    const written = fake.counts.updateDefinition;
    const flowRun = await runFlow({ mode: 'apply', model: MODEL_ID });
    for (const [key, result] of Object.entries(flowRun.results)) assert.equal(result.status, 0, `${key}\n${result.stdout}\n${result.stderr}`);
    assert.match(flowRun.results.apply.stdout, /Nothing to do: the live model already matches the folder\./);
    assert.equal(fake.counts.updateDefinition, written);
    assert.deepEqual(flowRun.backups.map((name) => name.replace(/^\d{8}T\d{6}Z-/, '')), ['manual'], 'only the backup of the first step');
  });

  it('stops with exit code 2 and the annotation when the live model changed since the change was prepared, and writes nothing', async () => {
    fake.setParts(BASELINE('Sales'));
    fake.mutate((parts) => parts.map((entry) => (entry.path === 'definition/model.tmdl' ? part(entry.path, 'model Model\n\tculture: de-DE\n') : entry)));
    const written = fake.counts.updateDefinition;
    const flowRun = await runFlow({ mode: 'apply' });
    assert.equal(flowRun.results.apply.status, 2, everything(flowRun));
    assert.match(flowRun.results.apply.stdout, /::error::The live model is not the one these changes were prepared on\. Nothing was written\./);
    assert.match(flowRun.results.apply.stdout, /The model changed since the proposal was made, so nothing was written\./);
    assert.equal(flowRun.results.verify, undefined, 'the run stopped at the apply step');
    assert.equal(fake.counts.updateDefinition, written);
    assert.equal(texts(fake.parts)['definition/model.tmdl'], 'model Model\n\tculture: de-DE\n', 'the change made in the service is still there');
    assert.ok(flowRun.summary.includes('### apply'));
    assert.ok(!everything(flowRun).includes(TOKEN));
  });

  it('restores the version of a commit: it reads it from a second checkout, backs up what is there, writes it back, and verifies', async () => {
    fake.setParts(FLOW_PROPOSED);
    const flowRun = await runFlow({ mode: 'restore', ref: flow.baseline });
    for (const [key, result] of Object.entries(flowRun.results)) assert.equal(result.status, 0, `${key}\n${result.stdout}\n${result.stderr}`);
    assert.deepEqual(Object.keys(flowRun.results), ['check', 'find', 'backup', 'restore', 'verify']);
    assert.equal(flowRun.outputs.path, 'smc-source/Sales.SemanticModel');
    assert.deepEqual(texts(fake.parts), texts(BASELINE('Sales')), 'the live model is the baseline again');
    assert.deepEqual(flowRun.backups.map((name) => name.replace(/^\d{8}T\d{6}Z-/, '')).sort(), ['before-restore', 'manual']);
    assert.match(flowRun.results.restore.stdout, /Restored: the live model "Sales" matches the folder\./);
    assert.ok(flowRun.summary.includes('### restore'));
    assert.ok(!everything(flowRun).includes(TOKEN));
  });

  it('compares from a push or by hand: exit code 2 and the annotation when the live model is not the folder, 0 when it is', async () => {
    fake.setParts(BASELINE('Sales'));
    const differs = await runFlow({ mode: 'verify', event: 'workflow_dispatch' });
    assert.equal(differs.results.verify.status, 2, everything(differs));
    assert.match(differs.results.verify.stdout, /::error::The live model is different from the folder in the repository\./);
    assert.match(differs.results.verify.stdout, /The live model is different from the folder/);
    assert.equal(differs.backups.length, 0, 'verify saves nothing');
    fake.setParts(FLOW_PROPOSED);
    const written = fake.counts.updateDefinition;
    const same = await runFlow({ mode: 'verify', event: 'workflow_dispatch', folder: 'Sales.SemanticModel' });
    assert.equal(same.results.verify.status, 0, everything(same));
    assert.equal(fake.counts.updateDefinition, written);
    const older = await runFlow({ mode: 'verify', event: 'workflow_dispatch', ref: flow.baseline });
    assert.equal(older.outputs.path, 'smc-source/Sales.SemanticModel');
    assert.equal(older.results.verify.status, 2, 'the live model is not the older version');
  });

  it('refuses to remove a file of the live model, whatever the folder says, and writes nothing', async () => {
    try {
      rmSync(join(flow.clone, '.smc', 'change-sets'), { recursive: true });
      rmSync(join(flow.clone, 'Sales.SemanticModel', 'definition', 'tables', 'Sales.tmdl'));
      gitOk(flow.clone, ['add', '-A']);
      gitOk(flow.clone, ['commit', '-m', 'drop a table by hand']);
      const dropped = gitOk(flow.clone, ['rev-parse', 'HEAD']);
      fake.setParts(FLOW_PROPOSED);
      const written = fake.counts.updateDefinition;
      const flowRun = await runFlow({ mode: 'apply', from: flow.head, to: dropped });
      assert.equal(flowRun.results.apply.status, 1, everything(flowRun));
      assert.match(flowRun.results.apply.stdout, /Stopped: The folder is missing 1 file that the live model has: definition\/tables\/Sales\.tmdl\. Nothing was written: this tool does not remove parts of a model when it applies\./);
      assert.match(flowRun.results.apply.stdout, /no check against changes made since the change was prepared/, 'a change that has no change set says so');
      assert.equal(flowRun.results.verify, undefined);
      assert.equal(fake.counts.updateDefinition, written);
      assert.deepEqual(texts(fake.parts), texts(FLOW_PROPOSED), 'the live model is untouched');
      assert.deepEqual(flowRun.backups.map((name) => name.replace(/^\d{8}T\d{6}Z-/, '')), ['manual'], 'nothing was saved by the apply step');
    } finally {
      gitOk(flow.clone, ['reset', '--hard', flow.head]);
      gitOk(flow.clone, ['clean', '-fdx']);
    }
  });

  it('stops before it signs in or reads anything from Fabric when a push changed two model folders, or none', async () => {
    const second = join(flow.clone, 'Other.SemanticModel');
    try {
      cpSync(join(flow.clone, 'Sales.SemanticModel'), second, { recursive: true });
      writeFileSync(join(flow.clone, 'Sales.SemanticModel', 'definition', 'tables', 'Sales.tmdl'), 'table Sales\n\n\tcolumn Amount\n\t\tdataType: double\n');
      gitOk(flow.clone, ['add', '-A']);
      gitOk(flow.clone, ['commit', '-m', 'two models']);
      const two = gitOk(flow.clone, ['rev-parse', 'HEAD']);
      writeFileSync(join(flow.clone, 'notes.md'), 'x\n');
      gitOk(flow.clone, ['add', '-A']);
      gitOk(flow.clone, ['commit', '-m', 'notes']);
      const none = gitOk(flow.clone, ['rev-parse', 'HEAD']);
      const calls = fake.calls.length;
      const twoModels = await runFlow({ mode: 'apply', from: flow.head, to: two });
      assert.equal(twoModels.results.find.status, 1, everything(twoModels));
      assert.match(twoModels.results.find.stderr, /More than one model folder was changed: Other\.SemanticModel, Sales\.SemanticModel\./);
      assert.equal(twoModels.results.backup, undefined);
      const noModels = await runFlow({ mode: 'apply', from: two, to: none });
      assert.match(noModels.results.find.stderr, /None of the files this push changed is in a \*\.SemanticModel folder\./);
      assert.equal(fake.calls.length, calls, 'Fabric was not called');
    } finally {
      gitOk(flow.clone, ['reset', '--hard', flow.head]);
      gitOk(flow.clone, ['clean', '-fdx']);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// The pipeline for Azure DevOps

const azureText = read('azure-pipelines.yml');
const azure = yamlLib ? yamlLib.parse(azureText, { strict: true }) : undefined;
const azureSteps = () => azure.stages[0].jobs[0].strategy.runOnce.deploy.steps;
const azureScripts = () => azureSteps().map((step) => step.inputs?.script ?? step.inputs?.inlineScript).filter(Boolean);

test('the Azure pipeline starts from a push to the default branch on model folders, never from a pull request, and waits for the approval of an environment', structured, () => {
  assert.deepEqual(azure.trigger.paths.include, ['**/*.SemanticModel/**']);
  assert.equal(azure.pr, 'none');
  const job = azure.stages[0].jobs[0];
  assert.equal(azure.stages.length, 1);
  assert.equal(job.environment, 'fabric');
  assert.ok(job.deployment, 'a deployment job is what lets an environment hold an approval');
  assert.equal(job.timeoutInMinutes, 60);
  const mode = azure.parameters.find((parameter) => parameter.name === 'mode');
  assert.deepEqual(mode.values, ['verify', 'apply', 'restore']);
  assert.equal(mode.default, 'verify');
});

test('the Azure pipeline signs in with a workload identity service connection and uses no secret', structured, () => {
  const login = azureSteps().find((step) => step.task === 'AzureCLI@2');
  assert.equal(login.inputs.azureSubscription, '$(SMC_SERVICE_CONNECTION)');
  assert.equal(login.inputs.scriptType, 'bash');
  assert.equal(login.env.WORKSPACE_ID, '$(FABRIC_WORKSPACE_ID)');
  assert.doesNotMatch(azureText.split('\n').filter((line) => !/^\s*#/.test(line)).join('\n'), /secret|password|servicePrincipalKey|addSpnToEnvironment|client_secret/i);
  assert.ok(azureSteps().some((step) => step.task === 'PublishPipelineArtifact@1' && step.condition === 'always()' && step.inputs.targetPath === 'backups'));
  assert.ok(azureSteps().some((step) => step.task === 'UseNode@1' && step.inputs.version === '24.x'));
});

test('the Azure pipeline puts no parameter and no variable into script text: only into environment variables', structured, () => {
  for (const script of azureScripts()) {
    assert.doesNotMatch(script, /\$\{\{/, 'no template expression in a script');
    assert.doesNotMatch(script, /\$\((?!basename|node|git|printf|\[)[A-Za-z]/, 'no macro in a script');
  }
  const plan = azureSteps().find((step) => step.name === 'plan');
  assert.deepEqual(Object.keys(plan.env).sort(), ['BUILD_REASON', 'DEFAULT_BRANCH', 'MODEL_ID', 'PARAM_FOLDER', 'PARAM_MODE', 'PARAM_REF', 'SERVICE_CONNECTION', 'SOURCE_BRANCH', 'WORKSPACE_ID']);
});

test('the Azure pipeline finds exactly one model folder, backs up before it writes, and verifies after', structured, () => {
  const plan = azureSteps().find((step) => step.name === 'plan').inputs.script;
  assert.match(plan, /args=\(detect --source "\$source_dir"\)/);
  assert.match(plan, /Apply and restore run only from the default branch/);
  assert.match(plan, /Restore needs ref/);
  const main = azureSteps().find((step) => step.task === 'AzureCLI@2').inputs.inlineScript;
  const at = (text) => main.indexOf(text);
  assert.ok(at('step backup') >= 0 && at('step backup') < at('step apply') && at('step apply') < at('step verify'));
  assert.ok(at('step restore') > at('step apply'));
  assert.match(main, /--change-set "\$CHANGE_SET"/);
  assert.match(main, /--workspace "\$WORKSPACE_ID"/);
  assert.doesNotMatch(main, /--workspace (?!")/);
});

test('the scripts of the Azure pipeline pass a syntax check', { skip: !yamlLib ? 'the yaml package is not installed (npm ci --prefix rayfin-app)' : bash ? false : 'bash is missing' }, () => {
  for (const script of azureScripts()) {
    const result = run(bash, ['-n'], { input: script });
    assert.equal(result.status, 0, result.stderr);
  }
});

describe('the settings check of the Azure pipeline, run as it is shipped', { skip: !bash || !yamlLib ? 'bash or the yaml package is missing' : false }, () => {
  const guid = '11111111-2222-4333-8444-555555555555';
  const good = { BUILD_REASON: 'Manual', SOURCE_BRANCH: 'refs/heads/main', DEFAULT_BRANCH: 'main', WORKSPACE_ID: guid, MODEL_ID: '$(FABRIC_MODEL_ID)', SERVICE_CONNECTION: 'my-connection', PARAM_MODE: 'apply', PARAM_REF: '', PARAM_FOLDER: '' };
  const plan = () => azureSteps().find((step) => step.name === 'plan').inputs.script;
  const check = (overrides) => {
    const dir = fresh('azure');
    mkdirSync(dir, { recursive: true });
    return run(bash, ['-s'], { input: plan(), cwd: dir, env: { PATH: process.env.PATH ?? process.env.Path, ...good, ...overrides } });
  };
  const cases = [
    ['passes every check, and then asks for the tool', {}, 1, /\.smc\/model-ci\.mjs is missing/],
    ['treats an undefined model variable as no model', { MODEL_ID: '$(FABRIC_MODEL_ID)' }, 1, /\.smc\/model-ci\.mjs is missing/],
    ['stops for an undefined service connection variable', { SERVICE_CONNECTION: '$(SMC_SERVICE_CONNECTION)' }, 1, /SMC_SERVICE_CONNECTION/],
    ['stops without a service connection', { SERVICE_CONNECTION: '' }, 1, /SMC_SERVICE_CONNECTION/],
    ['stops without a workspace', { WORKSPACE_ID: '$(FABRIC_WORKSPACE_ID)' }, 1, /FABRIC_WORKSPACE_ID/],
    ['stops for a model that is not an id', { MODEL_ID: 'Sales' }, 1, /FABRIC_MODEL_ID/],
    ['stops for a mode it does not know', { PARAM_MODE: 'drop' }, 1, /verify, apply or restore/],
    ['refuses apply from another branch', { SOURCE_BRANCH: 'refs/heads/feature' }, 1, /only from the default branch/],
    ['lets verify run from another branch', { SOURCE_BRANCH: 'refs/heads/feature', PARAM_MODE: 'verify' }, 1, /\.smc\/model-ci\.mjs is missing/],
    ['applies when a push started it, whatever the parameter says', { BUILD_REASON: 'IndividualCI', PARAM_MODE: 'verify' }, 1, /\.smc\/model-ci\.mjs is missing/],
    ['refuses restore without a version', { PARAM_MODE: 'restore' }, 1, /Restore needs ref/],
    ['refuses apply with a version', { PARAM_REF: 'v1' }, 1, /ref is for restore and verify/],
    ['refuses a version with a command in it', { PARAM_MODE: 'verify', PARAM_REF: 'v1; id' }, 1, /ref must be/],
  ];
  for (const [name, overrides, status, message] of cases) {
    it(name, () => {
      const result = check(overrides);
      assert.equal(result.status, status, `${result.stdout}${result.stderr}`);
      assert.match(result.stdout, message);
    });
  }
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// The guide

test('the guide of the kit names every variable the workflows use, and the options it shows are options of the tool', () => {
  const guide = read('README.md');
  for (const variable of ['AZURE_CLIENT_ID', 'AZURE_TENANT_ID', 'FABRIC_WORKSPACE_ID', 'FABRIC_MODEL_ID', 'SMC_ENVIRONMENT', 'SMC_SERVICE_CONNECTION']) assert.ok(guide.includes(variable), variable);
  for (const text of ['Service principals can use Fabric APIs', 'Contributor', 'repo:OWNER/REPO:environment:fabric', 'api://AzureADTokenExchange', 'Required reviewers', 'private repository', '90 days']) assert.ok(guide.includes(text), text);
  const cli = readFileSync(join(root, 'scripts', 'model-ci.mjs'), 'utf8');
  const usage = /export const USAGE = `([^`]*)`/.exec(cli)[1];
  const known = new Set([...usage.matchAll(/--([a-z][a-z-]+)/g)].map((match) => match[1]));
  assert.ok(known.size >= 10, [...known].join(', '));
  const used = new Set(guide.split('\n').filter((line) => /model-ci\.mjs/.test(line) || /^ {2}--[a-z]/.test(line)).flatMap((line) => [...line.matchAll(/--([a-z][a-z-]+)/g)].map((match) => match[1])));
  assert.ok(used.has('workspace') && used.has('folder') && used.has('backup-dir'), 'the guide shows the tool with its options');
  for (const option of used) assert.ok(known.has(option), `--${option} is in the guide but the tool does not know it`);
  const shownInGuide = /```text\n(node \.smc\/model-ci\.mjs <command> \[options\][^`]*)```/.exec(guide)?.[1];
  assert.ok(shownInGuide, 'the guide shows the options of the tool');
  const optionLines = (text) => text.replace(/\r\n/g, '\n').split('\n').filter((line) => /^ {2}--|^ {28}\S/.test(line));
  assert.deepEqual(optionLines(shownInGuide), optionLines(usage), 'the options in the guide are those of --help, word for word');
});

test('every file the bundle script copies exists in the kit folder', () => {
  for (const file of ['README.md', 'github-actions.yml', 'azure-pipelines.yml', 'apply-bundle.ps1.tpl', 'apply-bundle.sh.tpl', 'pr-body.md.tpl', 'bundle-readme.md.tpl']) assert.ok(existsSync(join(ci, file)), file);
});

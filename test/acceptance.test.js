import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildPlan, findTraces, formatReport, parseAcceptanceArgs, readmeCommands, runAcceptance, shown, tableCommand, tokenize } from '../scripts/acceptance.mjs';
import { parseArgs as parseDeployArgs } from '../scripts/deploy.mjs';
import { DEFAULT_MODEL } from '../scripts/lib/model.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const README = readFileSync(join(root, 'README.md'), 'utf8');
const SUB = '00000000-0000-4000-8000-0000000000aa';
const CAP = '00000000-0000-4000-8000-000000000a01';
const REPO_URL = 'https://github.com/aantonellims/semantic-model-checklist-rayfin-foundry.git';
const ENV = 'smcaccab12';
const WORKSPACE = `SMC Acceptance ${ENV}`;

test('a command line is split into words, keeping quoted phrases and placeholders in angle brackets whole', () => {
  assert.deepEqual(tokenize('node scripts/provision.mjs --subscription <subscription-id>'), ['node', 'scripts/provision.mjs', '--subscription', '<subscription-id>']);
  assert.deepEqual(tokenize('node scripts/x.mjs --workspace-name "SMC Two Step" --note \'a b\''), ['node', 'scripts/x.mjs', '--workspace-name', 'SMC Two Step', '--note', 'a b']);
  assert.deepEqual(tokenize('az login --tenant <tenant id>'), ['az', 'login', '--tenant', '<tenant id>']);
  assert.deepEqual(tokenize('  cd   folder  '), ['cd', 'folder']);
});

test('the commands of the deploy section are the ones in its shell blocks, in order, without comments, and nothing from other sections or languages', () => {
  const markdown = [
    '# Title', '```bash', 'node scripts/before.mjs', '```',
    '## Deploy it in your tenant', 'Text with `node scripts/inline.mjs` is not a block.',
    '```powershell', '# a comment line', 'git clone https://example.invalid/x.git', 'cd x   # then go there', '', '```',
    '```mermaid', 'flowchart LR', '```',
    '### 3. A subsection', '```sh', 'node scripts/one.mjs --a 1   # explained', '```',
    '```text', 'node scripts/not-a-command.mjs', '```',
    '## Next section', '```powershell', 'node scripts/after.mjs', '```',
  ].join('\n');
  assert.deepEqual(readmeCommands(markdown).map((command) => command.text), ['git clone https://example.invalid/x.git', 'cd x', 'node scripts/one.mjs --a 1']);
  assert.deepEqual(readmeCommands(markdown).map((command) => command.line), [9, 10, 18]);
  assert.deepEqual(readmeCommands('## Deploy it in your tenant\n```powershell\nnode   scripts/a.mjs     --x   1   # c\n```').map((command) => command.text), ['node scripts/a.mjs --x 1'], 'runs of spaces are one space');
  assert.throws(() => readmeCommands('# nothing here'), /no "Deploy it in your tenant" section/);
});

test('this README gives clone, cd, sign-in, then the preflight and the two steps, in that order', () => {
  const commands = readmeCommands(README).map((command) => tokenize(command.text));
  assert.deepEqual(commands.map((tokens) => tokens.slice(0, 2).join(' ')), ['git clone', 'cd semantic-model-checklist-rayfin-foundry', 'az login', 'node scripts/preflight.mjs', 'node scripts/provision.mjs', 'node scripts/deploy-rayfin.mjs']);
  assert.equal(commands[0][2], REPO_URL);
});

test('the README rows for checking, previewing and deleting a deployment each carry a command', () => {
  assert.equal(tableCommand(README, 'Check that a deployment still works').text, 'node scripts/smoke.mjs --environment <environment>');
  assert.equal(tableCommand(README, 'See what would be deleted').text, 'node scripts/teardown.mjs --environment <environment>');
  const remove = tableCommand(README, 'Delete everything the deployment created');
  assert.equal(remove.text, 'node scripts/teardown.mjs --environment <environment> --yes');
  assert.match(remove.cell, /add `--delete-workspace`/);
  assert.equal(tableCommand(README, 'No such row'), undefined);
  assert.equal(tableCommand('| Row | `not a node command` |', 'Row'), undefined);
});

const planOptions = { subscription: SUB, environment: ENV, workspaceName: WORKSPACE };
const argvOf = (plan, id) => (plan.steps.find((step) => step.id === id) ?? plan.verification.find((step) => step.id === id)).argv;

test('the plan is the README\'s commands with only names added, and the options a machine needs go to the scripts that take them', () => {
  const plan = buildPlan(README, planOptions);
  assert.deepEqual(plan.problems, []);
  assert.deepEqual(plan.steps.map((step) => step.kind), ['clone', 'cd', 'login', 'script', 'script', 'script']);
  assert.equal(plan.steps[0].url, REPO_URL);
  assert.deepEqual(argvOf(plan, 'preflight'), ['--subscription', SUB], 'the placeholder is filled, and nothing else is added');
  assert.deepEqual(argvOf(plan, 'provision'), ['--subscription', SUB, '--environment', ENV]);
  assert.deepEqual(argvOf(plan, 'deploy-rayfin'), ['--environment', ENV, '--workspace-name', WORKSPACE]);
  assert.deepEqual(argvOf(plan, 'smoke'), ['--environment', ENV]);
  assert.deepEqual(argvOf(plan, 'teardown-preview'), ['--environment', ENV]);
  assert.deepEqual(argvOf(plan, 'teardown'), ['--environment', ENV, '--yes', '--delete-workspace']);
  assert.match(plan.verification.find((step) => step.id === 'teardown').note, /the same README row says to add/);
  assert.equal(shown(plan.steps[4]), `node scripts/provision.mjs --subscription ${SUB} --environment ${ENV}`);
  assert.equal(shown(plan.steps[5]), `node scripts/deploy-rayfin.mjs --environment ${ENV} --workspace-name "${WORKSPACE}"`, 'a name with spaces is shown quoted');

  const machine = buildPlan(README, { ...planOptions, azdPath: 'C:\\tools\\azd.exe', capacityId: CAP, location: 'westeurope', modelCapacity: '100' });
  assert.deepEqual(argvOf(machine, 'preflight'), ['--subscription', SUB, '--capacity-id', CAP, '--azd-path', 'C:\\tools\\azd.exe', '--location', 'westeurope', '--model-capacity', '100'],
    'the preflight only reads and never asks which capacity, so it is given the one chosen, like step 2');
  assert.deepEqual(argvOf(machine, 'provision'), ['--subscription', SUB, '--environment', ENV, '--azd-path', 'C:\\tools\\azd.exe', '--location', 'westeurope', '--model-capacity', '100']);
  assert.deepEqual(argvOf(machine, 'deploy-rayfin'), ['--environment', ENV, '--workspace-name', WORKSPACE, '--capacity-id', CAP], 'the options of step 1 never reach step 2, which refuses them');
  assert.deepEqual(machine.steps.find((step) => step.id === 'deploy-rayfin').added, [['--environment', ENV], ['--workspace-name', WORKSPACE], ['--capacity-id', CAP]]);
});

test('a source other than the README\'s is cloned into the folder the README\'s cd command expects, and an option the README already has is not added twice', () => {
  const plan = buildPlan(README, { ...planOptions, source: 'C:\\work\\copy' });
  assert.equal(plan.steps[0].url, 'C:\\work\\copy');
  assert.equal(plan.steps[0].dirName, 'semantic-model-checklist-rayfin-foundry');
  assert.match(plan.steps[0].note, /cloned from C:\\work\\copy instead/);
  const already = README.replace(/node scripts\/deploy-rayfin\.mjs\s+#/, 'node scripts/deploy-rayfin.mjs --environment mine   #');
  assert.deepEqual(argvOf(buildPlan(already, planOptions), 'deploy-rayfin'), ['--environment', 'mine', '--workspace-name', WORKSPACE]);
});

test('a README this script cannot follow is reported before anything is run: an unknown command, an unfillable placeholder, a missing row', () => {
  const unknown = buildPlan(README.replace(/^az login/m, 'docker build .\naz login'), planOptions);
  assert.match(unknown.problems.join('\n'), /"docker build \." is not a command this script knows how to run/);
  const placeholder = buildPlan(README.replace(/(node scripts\/provision\.mjs\s+--subscription <subscription-id>)/, '$1 --region <region>'), planOptions);
  assert.match(placeholder.problems.join('\n'), /the placeholder <region> is not one this script can fill \(<subscription-id>, <environment>\)/);
  const noRow = buildPlan(README.replace('| Check that a deployment still works |', '| Check something else |'), planOptions);
  assert.match(noRow.problems.join('\n'), /no table row "Check that a deployment still works" with a command/);
  const noClone = buildPlan(README.replace('git clone https://github.com/aantonellims/semantic-model-checklist-rayfin-foundry.git', 'git pull'), planOptions);
  assert.match(noClone.problems.join('\n'), /no "git clone <url>" command/);
});

// Every command that the README gives is accepted by the option parser of its script. Each script parses its options before it does anything,
// and --help then prints its usage and stops, so this reaches no cloud.
test('every command of the real plan is accepted by its script', () => {
  const plan = buildPlan(README, { ...planOptions, azdPath: 'azd', capacityId: CAP });
  const commands = [...plan.steps.filter((step) => step.kind === 'script'), ...plan.verification];
  assert.deepEqual(commands.map((step) => step.script), ['preflight', 'provision', 'deploy-rayfin', 'smoke', 'teardown', 'teardown']);
  for (const step of commands) {
    const result = spawnSync(process.execPath, [join(root, 'scripts', `${step.script}.mjs`), ...step.argv, '--help'], { cwd: root, encoding: 'utf8', timeout: 60_000 });
    assert.equal(result.status, 0, `${shown(step)}\n${result.stdout}${result.stderr}`);
    assert.match(result.stdout, /Usage/);
  }
  // A wrong option is refused by the same check: this is what makes a README that has drifted fail.
  const wrong = spawnSync(process.execPath, [join(root, 'scripts', 'deploy-rayfin.mjs'), '--environment', ENV, '--location', 'westeurope', '--help'], { cwd: root, encoding: 'utf8' });
  assert.notEqual(wrong.status, 0);
  assert.match(wrong.stderr, /--location is not an option of scripts\/deploy-rayfin\.mjs/);
});

test('the options are checked', () => {
  assert.deepEqual(parseAcceptanceArgs(['--subscription', SUB, '--keep', '--dry-run', '--environment', 'team1', '--azd-path', 'azd']), { subscription: SUB, keep: true, dryRun: true, environment: 'team1', azdPath: 'azd' });
  assert.equal(parseAcceptanceArgs(['--help']).help, true);
  assert.throws(() => parseAcceptanceArgs([]), /--subscription <id> is required/);
  assert.throws(() => parseAcceptanceArgs(['--subscription', 'not-a-guid']), /subscription id \(a GUID\)/);
  assert.throws(() => parseAcceptanceArgs(['--subscription', SUB, '--environment', 'Bad Name']), /3-20 lowercase letters or digits/);
  assert.throws(() => parseAcceptanceArgs(['--subscription', SUB, '--capacity-id', 'x']), /capacity id \(a GUID\)/);
  assert.throws(() => parseAcceptanceArgs(['--subscription', SUB, '--kep']), /Unknown option: --kep/);
  assert.throws(() => parseAcceptanceArgs(['--subscription']), /Missing value for --subscription/);
  assert.throws(() => parseAcceptanceArgs(['--subscription', SUB, 'extra']), /Unexpected argument: extra/);
});

// ---------- a whole run, with the cloud, the clone and the scripts replaced by fakes ----------
function harness({ readme = README, cloud = {}, steps = {}, treeStatus = '', options = {}, previewDeletes = false, teardownKeepsWorkspace = false } = {}) {
  const workDir = mkdtempSync(join(tmpdir(), 'smc-acceptance-test-'));
  const world = { group: false, deleted: [], apps: [], workspaces: [], quota: 1000, ...cloud };
  const calls = [];
  const printed = [];
  // The address of the new app: each probe takes the next answer (a status, or an error), the last one stays. The clock only moves when the run waits.
  const clock = { now: Date.parse('2026-11-03T08:00:00Z') };
  const slept = [];
  const probes = [];
  const answers = [...(steps.address ?? [401])];
  const reply = (value) => ({ status: 0, stdout: typeof value === 'string' ? value : JSON.stringify(value), stderr: '' });
  const outputs = {
    preflight: 'Ready to deploy.',
    provision: `Done.\nNext, create the Fabric app:\n  node scripts/deploy-rayfin.mjs --environment ${ENV}\n`,
    'deploy-rayfin': '==> Checking the deployed app (node scripts/smoke.mjs)\n  [ ok ] everything\nDone. Open the app in Fabric:\nhttps://app.fabric.microsoft.com/x\n',
    smoke: 'All checks passed', teardown: 'Removed', ...steps.output,
  };
  const deps = {
    log: (line) => printed.push(line),
    logFile: join(workDir, 'logs', 'acceptance.log'),
    random: () => 'ab12',
    readLocalReadme: () => readme,
    readCloneReadme: () => readme,
    clone: async ({ url, parent, dirName, ref }) => {
      calls.push(`clone ${url}${dirName ? ` -> ${dirName}` : ''}${ref ? ` @${ref}` : ''}`);
      if (steps.clone === 'fail') return { status: 128, output: 'fatal: repository not found' };
      const dir = join(parent, dirName ?? 'semantic-model-checklist-rayfin-foundry');
      mkdirSync(dir, { recursive: true });
      return { status: 0, output: '', dir };
    },
    commit: () => 'abc1234',
    validate: ({ script }) => { calls.push(`validate ${script}`); return steps.reject?.includes(script) ? { status: 1, output: 'Unknown option: --nope\n' } : { status: 0, output: 'Usage' }; },
    runScript: async ({ script, argv }) => {
      calls.push(`run ${script} ${argv.join(' ')}`);
      const yes = argv.includes('--yes');
      if (script === 'provision' && !steps.provision) { world.group = true; world.quota += 500; world.apps.push(`sp-${ENV}-rayfin`); }
      if (script === 'deploy-rayfin' && !steps['deploy-rayfin']) { world.workspaces.push({ id: 'w-1', displayName: WORKSPACE }); world.apps.push(`sp-${ENV}-rayfin-signin`); }
      if (script === 'teardown' && !yes && previewDeletes) world.group = false;
      if (script === 'teardown' && yes && !steps.teardown) {
        world.group = false; world.quota = 1000; world.apps = [];
        if (!teardownKeepsWorkspace) world.workspaces = [];
      }
      return { status: steps[script] ?? 0, output: outputs[script] ?? '' };
    },
    treeStatus: () => treeStatus,
    az: (args) => {
      const line = args.join(' ');
      if (line.startsWith('account show')) return reply({ name: 'Test subscription', user: { name: 'me@example.test' } });
      if (line.startsWith('group exists')) return reply(String(world.group));
      if (line.startsWith('cognitiveservices account list-deleted')) return reply(world.deleted);
      if (line.startsWith('ad app list')) return reply(world.apps);
      if (line.startsWith('cognitiveservices usage list')) return reply([{ name: { value: `OpenAI.GlobalStandard.${DEFAULT_MODEL}` }, currentValue: world.quota }]);
      return { status: 1, stdout: '', stderr: `unscripted ${line}` };
    },
    fabric: async () => ({ status: 200, json: { value: world.workspaces } }),
    readState: () => ({ rayfin: steps.noAddress ? {} : { hostingUrl: 'https://new-app.example.test', deployedAt: new Date(clock.now - 90_000).toISOString() } }),
    http: async (url, init) => {
      probes.push(url);
      assert.equal(init.redirect, 'manual');
      const next = answers.length > 1 ? answers.shift() : answers[0];
      if (next instanceof Error) throw next;
      return { status: next };
    },
    sleep: async (ms) => { slept.push(ms); clock.now += ms; },
    now: () => clock.now,
    cleanup: (dir) => { calls.push('cleanup'); rmSync(dir, { recursive: true, force: true }); },
  };
  const run = () => runAcceptance({ subscription: SUB, workDir: join(workDir, 'work'), ...options }, deps);
  return { run, calls, printed, world, workDir, slept, probes, finish: () => rmSync(workDir, { recursive: true, force: true }) };
}

const rows = (report) => Object.fromEntries(report.rows.map((row) => [row.what.replace(/ --subscription \S+/, '').replace(/ --environment \S+/, ''), row.result]));
const ran = (calls) => calls.filter((call) => call.startsWith('run ')).map((call) => call.replace(`--subscription ${SUB}`, '--subscription <id>'));

test('a run follows the README\'s commands in order in an isolated environment, checks, tears down, and finds nothing left', async () => {
  const h = harness();
  try {
    const report = await h.run();
    assert.equal(report.result, 'PASS', formatReport(report));
    assert.deepEqual(ran(h.calls), [
      'run preflight --subscription <id>',
      `run provision --subscription <id> --environment ${ENV}`,
      `run deploy-rayfin --environment ${ENV} --workspace-name ${WORKSPACE}`,
      `run smoke --environment ${ENV}`,
      `run teardown --environment ${ENV}`,
      `run teardown --environment ${ENV} --yes --delete-workspace`,
    ]);
    assert.deepEqual(h.calls.filter((call) => call.startsWith('validate ')).length, 6, 'every command is checked against its script before the first is run');
    assert.ok(h.calls.indexOf('validate teardown') < h.calls.findIndex((call) => call.startsWith('run ')));
    assert.equal(h.calls[0], `clone ${REPO_URL}`, 'cloned from the README\'s own URL, with no folder named');
    assert.equal(h.calls.at(-1), 'cleanup');
    assert.deepEqual(report.leftovers, []);
    assert.deepEqual(report.quota, { before: 1000, during: 1500, after: 1000 });
    assert.deepEqual(report.differences, ['--environment', '--workspace-name', 'az login is not run (the signed-in account is used)']);
    assert.ok(report.rows.every((row) => ['ok', 'skipped'].includes(row.result)), JSON.stringify(report.rows));
    assert.equal(report.commit, 'abc1234');
    const text = formatReport(report);
    assert.match(text, /Result: PASS\nDifferences from the README: --environment, --workspace-name, az login is not run/);
    assert.match(text, /Left in the cloud: nothing/);
    assert.match(text, /Model quota in use: 1000 before, 1500 while deployed, 1000 after\./);
    assert.ok(existsSync(join(h.workDir, 'logs', 'acceptance.log')), 'the log is written');
    assert.match(readFileSync(join(h.workDir, 'logs', 'acceptance.log'), 'utf8'), /Result: PASS/);
  } finally { h.finish(); }
});

test('the options a machine needs reach only the commands that take them, and the report says so', async () => {
  const h = harness({ options: { azdPath: '/tools/azd', capacityId: CAP, environment: 'team1', workspaceName: 'Acceptance team1' } });
  try {
    const report = await h.run();
    assert.equal(report.result, 'PASS', formatReport(report));
    assert.deepEqual(ran(h.calls).slice(0, 3), [
      'run preflight --subscription <id> --capacity-id ' + CAP + ' --azd-path /tools/azd',
      'run provision --subscription <id> --environment team1 --azd-path /tools/azd',
      'run deploy-rayfin --environment team1 --workspace-name Acceptance team1 --capacity-id ' + CAP,
    ]);
    assert.deepEqual(report.differences.slice(0, 4), ['--capacity-id', '--azd-path', '--environment', '--workspace-name']);
  } finally { h.finish(); }
});

// A README of the shape the plan reads (the deploy section's commands and the three table rows), so that these tests do not depend on how the real README is worded.
const SMALL_README = [
  '## Deploy it in your tenant', '```powershell',
  `git clone ${REPO_URL}`, 'cd semantic-model-checklist-rayfin-foundry', 'az login',
  'node scripts/preflight.mjs --subscription <subscription-id>', 'node scripts/provision.mjs --subscription <subscription-id>', 'node scripts/deploy-rayfin.mjs', '```',
  '## Later',
  '| Check that a deployment still works | `node scripts/smoke.mjs --environment <environment>` |',
  '| See what would be deleted | `node scripts/teardown.mjs --environment <environment>` |',
  '| Delete everything the deployment created | `node scripts/teardown.mjs --environment <environment> --yes`, then add `--delete-workspace` to remove the workspace too |',
].join('\n');
const MODEL_WRITES_MESSAGE = (value) => `--model-writes must be "enabled" or "disabled" (it was "${value}").`;

test('--model-writes is taken as "enabled" or "disabled", is absent unless it is given, and any other value is refused in the words of the deployment scripts', () => {
  assert.deepEqual(parseAcceptanceArgs(['--subscription', SUB, '--model-writes', 'enabled']), { subscription: SUB, modelWrites: 'enabled' });
  assert.deepEqual(parseAcceptanceArgs(['--model-writes', 'disabled', '--subscription', SUB, '--keep']), { modelWrites: 'disabled', subscription: SUB, keep: true });
  assert.equal('modelWrites' in parseAcceptanceArgs(['--subscription', SUB, '--keep']), false, 'not given, so not passed on');
  const deployMessage = (value) => { try { parseDeployArgs(['--model-writes', value], 'rayfin'); } catch (error) { return error.message; } return undefined; };
  for (const value of ['', 'Enabled', 'ENABLED', 'enable', 'on', 'off', 'true', '1', 'enabled,disabled', ' disabled', 'disabled ']) {
    assert.throws(() => parseAcceptanceArgs(['--subscription', SUB, '--model-writes', value]), (error) => error.message === MODEL_WRITES_MESSAGE(value), JSON.stringify(value));
    assert.equal(deployMessage(value), MODEL_WRITES_MESSAGE(value), 'the deployment script refuses it in the same words');
  }
  assert.throws(() => parseAcceptanceArgs(['--subscription', SUB, '--model-writes', 'x'.repeat(500)]), (error) => error.message.length < 120, 'a long value is cut in the message');
  assert.throws(() => parseAcceptanceArgs(['--subscription', SUB, '--model-writes']), /Missing value for --model-writes/);
  assert.throws(() => parseAcceptanceArgs(['--subscription', SUB, '--model-writes', '--keep']), /Missing value for --model-writes/);
  assert.throws(() => parseAcceptanceArgs(['--subscription', SUB, '--model-write', 'enabled']), /Unknown option: --model-write/);
});

test('--help lists every option the parser takes, and says what --model-writes does', () => {
  const help = spawnSync(process.execPath, [join(root, 'scripts', 'acceptance.mjs'), '--help'], { encoding: 'utf8', timeout: 60_000 });
  assert.equal(help.status, 0, help.stderr);
  const source = readFileSync(join(root, 'scripts', 'acceptance.mjs'), 'utf8');
  const options = ['VALUE_OPTIONS', 'FLAG_OPTIONS'].flatMap((name) => [...new RegExp(`const ${name} = \\[([^\\]]*)\\]`).exec(source)[1].matchAll(/'([a-z-]+)'/g)].map((match) => match[1])).filter((name) => name !== 'help');
  assert.ok(options.includes('model-writes') && options.length >= 13, options.join());
  for (const name of options) assert.ok(help.stdout.includes(`--${name}`), `--${name} is in the help`);
  assert.match(help.stdout, /\n {2}--model-writes <enabled\|disabled>\n {27}Passed on to step 2 \(the README's node scripts\/deploy-rayfin\.mjs\): whether the Improve page of the app it deploys may write to a\n {27}model\. Not passed unless you give it, so the deployment's own default \("disabled"\) applies\./);
});

test('a --model-writes choice is added to the commands of step 2 and deploy.mjs only, after the other options, and is listed as a difference; without it nothing is added', () => {
  const plan = buildPlan(SMALL_README, { ...planOptions, modelWrites: 'enabled' });
  assert.deepEqual(plan.problems, []);
  assert.deepEqual(argvOf(plan, 'deploy-rayfin'), ['--environment', ENV, '--workspace-name', WORKSPACE, '--model-writes', 'enabled']);
  assert.deepEqual(plan.steps.find((step) => step.id === 'deploy-rayfin').added, [['--environment', ENV], ['--workspace-name', WORKSPACE], ['--model-writes', 'enabled']]);
  for (const id of ['preflight', 'provision', 'smoke', 'teardown-preview', 'teardown']) assert.ok(!argvOf(plan, id).includes('--model-writes'), `${id} does not get it: step 1 refuses it`);
  assert.equal(shown(plan.steps.find((step) => step.id === 'deploy-rayfin')), `node scripts/deploy-rayfin.mjs --environment ${ENV} --workspace-name "${WORKSPACE}" --model-writes enabled`);

  // With the options a machine needs as well, it comes after them; the machine options of step 1 still stay with step 1.
  const machine = buildPlan(SMALL_README, { ...planOptions, azdPath: 'azd', capacityId: CAP, modelWrites: 'disabled' });
  assert.deepEqual(argvOf(machine, 'deploy-rayfin'), ['--environment', ENV, '--workspace-name', WORKSPACE, '--capacity-id', CAP, '--model-writes', 'disabled']);
  assert.deepEqual(argvOf(machine, 'provision'), ['--subscription', SUB, '--environment', ENV, '--azd-path', 'azd']);

  // deploy.mjs, which runs both steps, takes it too.
  const both = buildPlan(SMALL_README.replace('node scripts/deploy-rayfin.mjs', 'node scripts/deploy.mjs --subscription <subscription-id>'), { ...planOptions, modelWrites: 'enabled' });
  assert.deepEqual(argvOf(both, 'deploy'), ['--subscription', SUB, '--environment', ENV, '--workspace-name', WORKSPACE, '--model-writes', 'enabled']);

  // Not asked: not passed, so the deployment's own default applies.
  for (const options of [planOptions, { ...planOptions, modelWrites: undefined }]) {
    const none = buildPlan(SMALL_README, options);
    assert.deepEqual(none.problems, []);
    assert.deepEqual(argvOf(none, 'deploy-rayfin'), ['--environment', ENV, '--workspace-name', WORKSPACE]);
    assert.ok(none.steps.every((step) => (step.argv ?? []).every((word) => word !== '--model-writes')));
  }
});

test('a README command that already sets --model-writes is followed as written when nothing else was asked or when it agrees, and the run is refused when it disagrees', () => {
  const sets = (value) => SMALL_README.replace('node scripts/deploy-rayfin.mjs', `node scripts/deploy-rayfin.mjs --model-writes ${value}`);
  const asWritten = ['--model-writes', 'enabled', '--environment', ENV, '--workspace-name', WORKSPACE];
  const nothing = buildPlan(sets('enabled'), planOptions);
  assert.deepEqual(nothing.problems, []);
  assert.deepEqual(argvOf(nothing, 'deploy-rayfin'), asWritten);
  const same = buildPlan(sets('enabled'), { ...planOptions, modelWrites: 'enabled' });
  assert.deepEqual(same.problems, []);
  assert.deepEqual(argvOf(same, 'deploy-rayfin'), asWritten, 'not added twice');
  assert.ok(!same.steps.find((step) => step.id === 'deploy-rayfin').added.some(([flag]) => flag === '--model-writes'), 'and not a difference from the README');

  // The two words are never swapped for each other without a word, in either direction.
  for (const [readme, asked] of [['disabled', 'enabled'], ['enabled', 'disabled']]) {
    const clash = buildPlan(sets(readme), { ...planOptions, modelWrites: asked });
    assert.equal(clash.problems.length, 1, `${readme} / ${asked}`);
    assert.match(clash.problems[0], new RegExp(`^README line \\d+: the command sets --model-writes ${readme}, and --model-writes ${asked} was asked for\\. The README is followed as written, so make them the same, or leave the option out\\.$`));
    assert.deepEqual(argvOf(clash, 'deploy-rayfin').slice(0, 2), ['--model-writes', readme], 'the command itself is left as written');
  }
  // Another script of the README that has the option is not the one that was asked about.
  assert.deepEqual(buildPlan(SMALL_README.replace('node scripts/provision.mjs --subscription <subscription-id>', 'node scripts/provision.mjs --subscription <subscription-id> --model-writes disabled'), { ...planOptions, modelWrites: 'enabled' }).problems, []);
});

test('a run passes --model-writes to step 2 only, shows it in the plan and among the differences, and is otherwise the run it would be without it', async () => {
  const asked = harness({ readme: SMALL_README, options: { modelWrites: 'enabled' } });
  const quiet = harness({ readme: SMALL_README });
  try {
    const report = await asked.run();
    assert.equal(report.result, 'PASS', formatReport(report));
    assert.deepEqual(ran(asked.calls), [
      'run preflight --subscription <id>',
      `run provision --subscription <id> --environment ${ENV}`,
      `run deploy-rayfin --environment ${ENV} --workspace-name ${WORKSPACE} --model-writes enabled`,
      `run smoke --environment ${ENV}`,
      `run teardown --environment ${ENV}`,
      `run teardown --environment ${ENV} --yes --delete-workspace`,
    ]);
    assert.deepEqual(report.differences, ['--environment', '--workspace-name', '--model-writes', 'az login is not run (the signed-in account is used)']);
    assert.match(formatReport(report), /Differences from the README: --environment, --workspace-name, --model-writes, az login is not run/);
    assert.match(asked.printed.join('\n'), /run {2}node scripts\/deploy-rayfin\.mjs [^\n]*--model-writes enabled {4}\(added: [^\n]*--model-writes enabled\)/);

    const without = await quiet.run();
    assert.equal(without.result, 'PASS', formatReport(without));
    assert.deepEqual(ran(quiet.calls), ran(asked.calls).map((call) => call.replace(' --model-writes enabled', '')), 'the same run, with nothing passed on');
    assert.ok(!ran(quiet.calls).some((call) => call.includes('--model-writes')));
    assert.deepEqual(without.differences, ['--environment', '--workspace-name', 'az login is not run (the signed-in account is used)']);
  } finally { asked.finish(); quiet.finish(); }
});

test('a README command that disagrees with --model-writes stops the run before anything is run or created, and says why', async () => {
  const h = harness({ readme: SMALL_README.replace('node scripts/deploy-rayfin.mjs', 'node scripts/deploy-rayfin.mjs --model-writes disabled'), options: { modelWrites: 'enabled' } });
  try {
    const report = await h.run();
    assert.equal(report.result, 'FAIL');
    assert.match(report.problems.join('\n'), /the command sets --model-writes disabled, and --model-writes enabled was asked for/);
    assert.deepEqual(ran(h.calls), []);
    assert.equal(h.calls.filter((call) => call.startsWith('validate ')).length, 0, 'not even checked against the scripts');
    assert.equal(report.leftovers, undefined, 'nothing was created, so nothing is looked for afterwards');
  } finally { h.finish(); }
});

test('a value that is not "enabled" or "disabled" is refused before anything is looked at, cloned or created: by the run itself, and at the command line', async () => {
  const seen = [];
  const watching = {
    log: () => {}, readLocalReadme: () => { seen.push('readme'); return README; }, clone: async () => { seen.push('clone'); return { status: 1, output: '' }; },
    az: (args) => { seen.push(`az ${args.join(' ')}`); return { status: 1, stdout: '', stderr: '' }; }, fabric: async () => { seen.push('fabric'); return { status: 500, json: {} }; },
  };
  for (const value of ['on', 'ENABLED', '']) await assert.rejects(runAcceptance({ subscription: SUB, modelWrites: value }, watching), (error) => error.message === MODEL_WRITES_MESSAGE(value), JSON.stringify(value));
  assert.deepEqual(seen, [], 'no Azure CLI call, no Fabric call, no clone, no README');

  // At the command line, with an Azure CLI that records every call it gets: it is never called.
  const dir = mkdtempSync(join(tmpdir(), 'smc-acceptance-az-'));
  try {
    const log = join(dir, 'calls.log');
    const fake = join(dir, 'fake-az.cjs');
    writeFileSync(fake, `require('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + '\\n'); process.exit(1);`);
    const windows = process.platform === 'win32';
    writeFileSync(join(dir, windows ? 'az.cmd' : 'az'), windows ? `@echo off\r\n"${process.execPath}" "${fake}" %*\r\n` : `#!/bin/sh\n"${process.execPath}" "${fake}" "$@"\n`, { mode: 0o700 });
    const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === 'path') ?? 'PATH';
    const env = { ...process.env, [pathKey]: `${dir}${delimiter}${process.env[pathKey]}` };
    spawnSync('az --probe', { shell: true, env, encoding: 'utf8' });
    assert.ok(existsSync(log) && /--probe/.test(readFileSync(log, 'utf8')), 'the stand-in is the Azure CLI this process finds first');
    rmSync(log);
    const result = spawnSync(process.execPath, [join(root, 'scripts', 'acceptance.mjs'), '--subscription', SUB, '--model-writes', 'on'], { cwd: root, encoding: 'utf8', env, timeout: 60_000 });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /--model-writes must be "enabled" or "disabled" \(it was "on"\)/);
    assert.equal(existsSync(log), false, 'the Azure CLI was not called');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('what is passed on is accepted by the real step 2 and deploy.mjs, and step 1 refuses it, which is why it goes to step 2 only', () => {
  const run = (script, argv) => spawnSync(process.execPath, [join(root, 'scripts', `${script}.mjs`), ...argv, '--help'], { cwd: root, encoding: 'utf8', timeout: 60_000 });
  for (const value of ['enabled', 'disabled']) {
    const step2 = argvOf(buildPlan(SMALL_README, { ...planOptions, capacityId: CAP, modelWrites: value }), 'deploy-rayfin');
    assert.deepEqual(step2.slice(-2), ['--model-writes', value]);
    const result = run('deploy-rayfin', step2);
    assert.equal(result.status, 0, `${step2.join(' ')}\n${result.stdout}${result.stderr}`);
    assert.match(result.stdout, /--model-writes <enabled\|disabled>/);
    const all = argvOf(buildPlan(SMALL_README.replace('node scripts/deploy-rayfin.mjs', 'node scripts/deploy.mjs --subscription <subscription-id>'), { ...planOptions, modelWrites: value }), 'deploy');
    assert.equal(run('deploy', all).status, 0, all.join(' '));
  }
  const stepOne = run('provision', ['--subscription', SUB, '--environment', ENV, '--model-writes', 'enabled']);
  assert.notEqual(stepOne.status, 0);
  assert.match(stepOne.stderr, /--model-writes is not an option of scripts\/provision\.mjs \(step 1\)/);
});

test('--dry-run clones, shows the plan and checks every command against its script, and runs and creates nothing', async () => {
  const h = harness({ options: { dryRun: true } });
  try {
    const report = await h.run();
    assert.equal(report.result, 'PASS (dry run)', formatReport(report));
    assert.deepEqual(ran(h.calls), []);
    assert.equal(h.calls.filter((call) => call.startsWith('validate ')).length, 6);
    assert.ok(h.calls.includes('cleanup'), 'the clone is removed');
    const plan = h.printed.join('\n');
    assert.match(plan, /Plan for the environment "smcaccab12" \(each command was checked against the option parser of its script\)/);
    assert.match(plan, /run  node scripts\/provision\.mjs --subscription [^\n]*--environment smcaccab12 {4}\(added: --environment smcaccab12\)/);
    assert.match(plan, /skip az login {4}\(interactive: the account that is signed in is used\)/);
    assert.match(plan, /then node scripts\/teardown\.mjs --environment smcaccab12 --yes --delete-workspace {4}\(with --delete-workspace, which the same README row says to add\)/);
    assert.equal(report.leftovers, undefined, 'nothing could have been left');
  } finally { h.finish(); }
});

test('a step that fails stops the rest, the environment is still torn down, and the run fails', async () => {
  const h = harness({ steps: { provision: 1, output: { provision: 'azd failed' } } });
  try {
    const report = await h.run();
    assert.equal(report.result, 'FAIL');
    assert.deepEqual(rows(report), {
      'git clone https://github.com/aantonellims/semantic-model-checklist-rayfin-foundry.git': 'ok', 'cd semantic-model-checklist-rayfin-foundry': 'ok', 'az login': 'skipped',
      'node scripts/preflight.mjs': 'ok', 'node scripts/provision.mjs': 'FAIL', 'node scripts/deploy-rayfin.mjs': 'not run', 'node scripts/teardown.mjs --yes': 'ok',
    });
    assert.deepEqual(ran(h.calls).map((call) => call.split(' ')[1]), ['preflight', 'provision', 'teardown'], 'nothing after the failure runs but the teardown');
    assert.deepEqual(report.problems, [], 'a step that failed is not also blamed on the README, whose claims are about how a step ends');
    assert.deepEqual(report.leftovers, []);
    assert.match(report.rows.find((row) => row.what.includes('provision')).note, /exit 1/);
  } finally { h.finish(); }
});

test('the address that step 2 reports is waited for and the time it took is measured; one that never answers, or answers without a sign-in, fails the run', async () => {
  const refused = Object.assign(new Error('fetch failed'), { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } });
  const addressRow = (report) => report.rows.find((row) => row.what.startsWith('the address that step 2 reports'));

  // The edge refuses, then answers with an error page, then the app answers: the run passes, and says how long after rayfin up that was.
  const slow = harness({ steps: { address: [refused, 404, 401] } });
  try {
    const report = await slow.run();
    assert.equal(report.result, 'PASS', formatReport(report));
    assert.deepEqual([addressRow(report).result, addressRow(report).note], ['ok', 'HTTP 401 2.0 min after rayfin up reported the address']);
    assert.deepEqual(slow.slept, [15_000, 15_000]);
    assert.equal(slow.probes.length, 3);
    const order = report.rows.map((row) => row.what.replace(/ --subscription \S+/, '').replace(/ --environment \S+/, ''));
    assert.ok(order.indexOf('node scripts/deploy-rayfin.mjs') < order.findIndex((what) => what.startsWith('the address')), 'after step 2');
    assert.ok(order.findIndex((what) => what.startsWith('the address')) < order.indexOf('node scripts/smoke.mjs'), 'before the README\'s own check');
    assert.match(formatReport(report), /the address that step 2 reports answers \(a protected UI: HTTP 401\) +ok +2\.0 min +HTTP 401 2\.0 min after rayfin up reported the address/);
  } finally { slow.finish(); }

  // An address that never answers fails the run after 20 minutes, the rest of the checks still run, and everything is still torn down.
  const never = harness({ steps: { address: [refused] } });
  try {
    const report = await never.run();
    assert.equal(report.result, 'FAIL');
    assert.equal(addressRow(report).result, 'FAIL');
    assert.match(addressRow(report).note, /^no answer 20\.\d min after rayfin up reported the address \(last: UND_ERR_CONNECT_TIMEOUT\)$/);
    assert.ok(never.slept.every((ms) => ms === 15_000));
    assert.ok(ran(never.calls).some((call) => call.startsWith('run smoke')), 'the checks that follow still run');
    assert.ok(ran(never.calls).some((call) => call.includes('--yes --delete-workspace')), 'the teardown still runs');
    assert.deepEqual(report.leftovers, []);
  } finally { never.finish(); }

  // Only 401 and 403 are the app's answer for a protected UI; an error page of the edge is waited out, and an open UI fails at once.
  const open = harness({ steps: { address: [200] } });
  try {
    const report = await open.run();
    assert.equal(report.result, 'FAIL');
    assert.match(addressRow(report).note, /HTTP 200 without a sign-in: the UI is not protected/);
    assert.deepEqual(open.slept, []);
  } finally { open.finish(); }
  const forbidden = harness({ steps: { address: [403] } });
  try { assert.equal((await forbidden.run()).result, 'PASS'); } finally { forbidden.finish(); }

  const none = harness({ steps: { noAddress: true } });
  try {
    const report = await none.run();
    assert.equal(report.result, 'FAIL');
    assert.equal(addressRow(report).note, 'step 2 recorded no address');
    assert.deepEqual(none.probes, []);
  } finally { none.finish(); }
});

test('the model quota in use while deployed is measured even when step 2 fails, before the teardown gives it back', async () => {
  const h = harness({ steps: { 'deploy-rayfin': 1 } });
  try {
    const report = await h.run();
    assert.equal(report.result, 'FAIL');
    assert.deepEqual(report.quota, { before: 1000, during: 1500, after: 1000 });
    assert.deepEqual(h.probes, [], 'no address is probed when step 2 did not finish');
    assert.match(formatReport(report), /Model quota in use: 1000 before, 1500 while deployed, 1000 after\./);
  } finally { h.finish(); }
});

test('a sentence of the README that is no longer true fails the run: step 1 must name the command of step 2, step 2 must check the app and print the way in', async () => {
  const silent = harness({ steps: { output: { provision: 'Done.' } } });
  try {
    const report = await silent.run();
    assert.equal(report.result, 'FAIL');
    assert.ok(report.problems.some((problem) => /not true to what provision\.mjs prints: step 1 ends by naming the command of step 2/.test(problem)), report.problems.join('\n'));
    assert.equal(ran(silent.calls).some((call) => call.includes('deploy-rayfin')), false);
  } finally { silent.finish(); }
  const noCheck = harness({ steps: { output: { 'deploy-rayfin': 'Done. Open the app in Fabric:\nhttps://x' } } });
  try {
    const report = await noCheck.run();
    assert.equal(report.result, 'FAIL');
    assert.ok(report.problems.some((problem) => /step 2 ends with a check of the deployed app/.test(problem)));
  } finally { noCheck.finish(); }
});

test('an environment or workspace that already exists is never touched: the run stops before it clones anything', async () => {
  for (const cloud of [{ group: true }, { apps: [`sp-${ENV}-rayfin`] }, { workspaces: [{ id: 'w', displayName: WORKSPACE }] }, { deleted: [{ name: `aif-${ENV}-abc` }] }]) {
    const h = harness({ cloud });
    try {
      const report = await h.run();
      assert.equal(report.result, 'FAIL');
      assert.match(report.problems[0], /The environment "smcaccab12" is not new, so nothing is run/);
      assert.deepEqual(h.calls.filter((call) => /^(clone|run|validate)/.test(call)), []);
      assert.equal(report.leftovers, undefined, 'what was there before is not reported as left behind');
    } finally { h.finish(); }
  }
  const other = harness({ cloud: { apps: ['sp-someoneelse-rayfin', `sp-${ENV}-rayfin-extra`] } });
  try { assert.equal((await other.run()).result, 'PASS', 'other names, even with the same prefix, do not count'); } finally { other.finish(); }
});

test('what the teardown left behind fails the run and is named; a teardown that fails says how to finish by hand', async () => {
  const left = harness({ teardownKeepsWorkspace: true });
  try {
    const report = await left.run();
    assert.equal(report.result, 'FAIL');
    assert.deepEqual(report.leftovers, [`the Fabric workspace "${WORKSPACE}" (w-1)`]);
    assert.match(formatReport(report), /Left in the cloud: the Fabric workspace "SMC Acceptance smcaccab12" \(w-1\)\./);
  } finally { left.finish(); }
  const stuck = harness({ steps: { teardown: 1 } });
  try {
    const report = await stuck.run();
    assert.equal(report.result, 'FAIL');
    assert.equal(report.rows.find((row) => row.what.includes('--yes')).result, 'FAIL');
    assert.ok(report.leftovers.some((trace) => /resource group rg-smcaccab12-foundry/.test(trace)), 'the scan shows what is still there');
  } finally { stuck.finish(); }
});

test('--keep leaves the environment and the clone, and prints the command that removes them', async () => {
  const h = harness({ options: { keep: true } });
  try {
    const report = await h.run();
    assert.equal(report.result, 'PASS (kept)', formatReport(report));
    assert.equal(report.rows.at(-1).result, 'kept');
    assert.deepEqual(ran(h.calls).filter((call) => call.includes('--yes')), [], 'nothing is deleted');
    assert.equal(h.calls.includes('cleanup'), false);
    assert.equal(h.world.group, true);
    assert.match(formatReport(report), /Kept \(--keep\)\. Remove it with:\n {2}node scripts\/teardown\.mjs --environment smcaccab12 --yes --delete-workspace\n {2}\(run in [^\n]*semantic-model-checklist-rayfin-foundry\)/);
  } finally { h.finish(); }
});

test('a clone that fails explains the likely cause and runs nothing', async () => {
  const h = harness({ steps: { clone: 'fail' } });
  try {
    const report = await h.run();
    assert.equal(report.result, 'FAIL');
    assert.match(report.problems[0], /private[^]*gh auth login[^]*--source/);
    assert.deepEqual(h.calls.filter((call) => /^(run|validate)/.test(call)), []);
  } finally { h.finish(); }
});

test('a clone that makes another folder than the one the README says to enter fails; with --source it is made into that folder', async () => {
  const wrong = harness({ readme: README.replace('cd semantic-model-checklist-rayfin-foundry', 'cd somewhere-else') });
  try {
    const report = await wrong.run();
    assert.equal(report.result, 'FAIL');
    assert.match(report.problems[0], /The README says "cd somewhere-else", but the clone made semantic-model-checklist-rayfin-foundry\./);
    assert.deepEqual(wrong.calls.filter((call) => /^(run|validate)/.test(call)), []);
  } finally { wrong.finish(); }
  const local = harness({ readme: README.replace('cd semantic-model-checklist-rayfin-foundry', 'cd somewhere-else'), options: { source: 'C:\\work\\copy', ref: 'v1.0.0' } });
  try {
    const report = await local.run();
    assert.equal(report.result, 'PASS', formatReport(report));
    assert.equal(local.calls[0], 'clone C:\\work\\copy -> somewhere-else @v1.0.0');
    assert.match(report.rows[0].note, /cloned from C:\\work\\copy instead, into the folder the README's cd command expects/);
    assert.deepEqual(report.differences.slice(-3), ['the source of the clone', 'checked out v1.0.0', 'az login is not run (the signed-in account is used)']);
  } finally { local.finish(); }
});

test('a README command that its script does not accept fails the run before anything is created', async () => {
  const h = harness({ steps: { reject: ['deploy-rayfin'] } });
  try {
    const report = await h.run();
    assert.equal(report.result, 'FAIL');
    assert.match(report.problems.join('\n'), /A README command is not accepted by its script: node scripts\/deploy-rayfin\.mjs [^\n]* -> Unknown option: --nope/);
    assert.deepEqual(ran(h.calls), []);
    assert.equal(report.leftovers, undefined);
  } finally { h.finish(); }
  const unknown = harness({ readme: README.replace(/^az login/m, 'docker build .\naz login') });
  try {
    const report = await unknown.run();
    assert.equal(report.result, 'FAIL');
    assert.match(report.problems.join('\n'), /"docker build \." is not a command this script knows how to run/);
    assert.deepEqual(ran(unknown.calls), []);
  } finally { unknown.finish(); }
});

test('a working tree that is not clean after the README steps, and a preview that deletes something, fail the run, and the teardown still happens', async () => {
  const dirty = harness({ treeStatus: ' M rayfin-app/rayfin/rayfin.yml\n?? stray.txt' });
  try {
    const report = await dirty.run();
    assert.equal(report.result, 'FAIL');
    const tree = report.rows.find((row) => row.what.includes('working tree'));
    assert.deepEqual([tree.result, tree.note], ['FAIL', ' M rayfin-app/rayfin/rayfin.yml | ?? stray.txt']);
    assert.ok(ran(dirty.calls).at(-1).includes('--yes'), 'torn down');
  } finally { dirty.finish(); }
  const preview = harness({ previewDeletes: true });
  try {
    const report = await preview.run();
    assert.equal(report.result, 'FAIL');
    assert.ok(report.problems.some((problem) => /a preview must delete nothing/.test(problem)));
  } finally { preview.finish(); }
});

test('two real checks through the agents are run, and reported as not part of the README, when a model is given', async () => {
  const h = harness({ options: { reviewModel: 'https://app.fabric.microsoft.com/groups/g/semanticmodels/m' } });
  try {
    const report = await h.run();
    assert.equal(report.result, 'PASS', formatReport(report));
    assert.ok(h.calls.includes(`run review https://app.fabric.microsoft.com/groups/g/semanticmodels/m i01,i09 --foundry-service-principal --environment ${ENV}`));
    assert.match(report.rows.find((row) => row.what.startsWith('node scripts/review.mjs')).note, /not in the README/);
  } finally { h.finish(); }
});

test('the look for what is in the cloud covers the resource group, the soft-deleted Foundry account, both app registrations and the workspace, across pages', async () => {
  const pages = [{ status: 200, json: { value: [{ id: 'a', displayName: 'Other' }], continuationToken: 'next' } }, { status: 200, json: { value: [{ id: 'b', displayName: WORKSPACE }] } }];
  const seen = [];
  const traces = await findTraces({ environment: ENV, workspaceName: WORKSPACE, subscription: SUB }, {
    az: (args) => {
      const line = args.join(' ');
      if (line.startsWith('group exists')) return { status: 0, stdout: 'true\n', stderr: '' };
      if (line.startsWith('cognitiveservices account list-deleted')) return { status: 0, stdout: JSON.stringify([{ name: `aif-${ENV}-x` }, { name: 'aif-other-x' }]), stderr: '' };
      return { status: 0, stdout: JSON.stringify([`sp-${ENV}-rayfin`, `sp-${ENV}-rayfin-signin`, `sp-${ENV}-rayfin-other`]), stderr: '' };
    },
    fabric: async (method, route) => { seen.push(route); return pages.shift(); },
  });
  assert.deepEqual(traces, [`the resource group rg-${ENV}-foundry`, `the soft-deleted Foundry account aif-${ENV}-x`, `the app registration "sp-${ENV}-rayfin"`, `the app registration "sp-${ENV}-rayfin-signin"`, `the Fabric workspace "${WORKSPACE}" (b)`]);
  assert.deepEqual(seen, ['/workspaces', '/workspaces?continuationToken=next']);
  await assert.rejects(findTraces({ environment: ENV, workspaceName: WORKSPACE, subscription: SUB }, { az: () => ({ status: 1, stdout: '', stderr: '' }), fabric: async () => ({ status: 403, json: {} }) }), /Could not list the Fabric workspaces \(HTTP 403\)/);
});

test('without an Azure CLI sign-in nothing is run, and the message says to sign in first', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'smc-acceptance-test-'));
  try {
    const report = await runAcceptance({ subscription: SUB }, {
      log: () => {}, logFile: join(workDir, 'x.log'), random: () => 'ab12', readLocalReadme: () => README,
      az: () => ({ status: 1, stdout: '', stderr: 'ERROR: Please run \'az login\' to setup account.' }),
    });
    assert.equal(report.result, 'FAIL');
    assert.match(report.problems[0], /is not available to the signed-in Azure CLI account[^]*Run "az login" first: this script does not sign in for you/);
    assert.equal(report.dir, undefined, 'nothing was cloned');
  } finally { rmSync(workDir, { recursive: true, force: true }); }
});

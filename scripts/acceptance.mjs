#!/usr/bin/env node
// Follows this repository's README, as written, from a fresh clone, then checks the result and removes everything again.
//   node scripts/acceptance.mjs --subscription <id> [options]      (--help lists the options; --dry-run only shows what it would run)
// The commands are not copied into this script: they are read from the README of the clone, in the order the README gives them, so a README
// that has drifted from the scripts (a renamed script, an option that no longer exists) fails here before it can fail a person.
// The only differences from the README are names, so that nothing of a real deployment is touched, and the options a machine needs
// (--azd-path, --capacity-id, ...) when they are given, and --model-writes, the choice of whether the deployed app may write to a model. The report lists every difference.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { az, fabric, GUID, isMain, log, root, sleep } from './lib/cli.mjs';
import { modelWritesProblem } from './deploy.mjs';
import { DEFAULT_MODEL } from './lib/model.mjs';

const HELP = `Usage: node scripts/acceptance.mjs --subscription <id> [options]

Follows this repository's README, as written, from a fresh clone into an isolated environment, checks what it deployed, and removes it again.
It uses real Azure, Microsoft Entra and Fabric resources for about half an hour (an active Fabric capacity and model quota are needed, as for
any deployment). Run it before a release, or when an upstream preview service has changed.

  --subscription <id>      Azure subscription to deploy into (the value of <subscription-id> in the README's commands).
  --source <url|path>      Where to clone from. Default: the URL of the README's own "git clone" command (that is, GitHub).
  --ref <ref>              Branch, tag or commit to check out after cloning. Default: what the clone gives.
  --environment <name>     Name of the isolated environment (default "smcacc" and four random characters). It must not exist yet.
  --workspace-name <name>  Name of the Fabric workspace it creates (default "SMC Acceptance <environment>"). It must not exist yet.
  --capacity-id <guid>, --azd-path <path>, --location <region>, --model-capacity <n>
                           Passed on to the README commands that take them, when this machine needs them.
  --model-writes <enabled|disabled>
                           Passed on to step 2 (the README's node scripts/deploy-rayfin.mjs): whether the Improve page of the app it deploys may write to a
                           model. Not passed unless you give it, so the deployment's own default ("disabled") applies. A README command that already sets
                           it must say the same, or the run is refused before anything is created.
  --review-model <url>     Also run two real checks (i01, i09) through the new agents against this semantic model, after the README steps.
  --work-dir <dir>         Where the clone is made (default: a new folder in the temporary directory).
  --keep                   Do not tear down afterwards: the environment and the clone stay, and the command to remove them is printed.
  --dry-run                Print the commands it would run, check that each one is accepted by its script, and stop. Nothing is created.

It signs in to nothing: "az login" in the README is not run, the account that is signed in to the Azure CLI is used.
`;

const VALUE_OPTIONS = ['subscription', 'source', 'ref', 'environment', 'workspace-name', 'capacity-id', 'azd-path', 'location', 'model-capacity', 'model-writes', 'review-model', 'work-dir'];
const FLAG_OPTIONS = ['keep', 'dry-run', 'help'];

export function parseAcceptanceArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) throw new Error(`Unexpected argument: ${arg}`);
    const key = arg.slice(2);
    const camel = key.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    if (FLAG_OPTIONS.includes(key)) options[camel] = true;
    else if (VALUE_OPTIONS.includes(key)) {
      const value = argv[++i];
      if (value === undefined || value.startsWith('--')) throw new Error(`Missing value for ${arg}`);
      options[camel] = value;
    } else throw new Error(`Unknown option: ${arg}`);
  }
  if (options.help) return options;
  if (!options.subscription) throw new Error('--subscription <id> is required.');
  if (!GUID.test(options.subscription)) throw new Error('--subscription must be a subscription id (a GUID).');
  if (options.environment !== undefined && !/^[a-z0-9]{3,20}$/.test(options.environment)) throw new Error('--environment must be 3-20 lowercase letters or digits.');
  if (options.capacityId !== undefined && !GUID.test(options.capacityId)) throw new Error('--capacity-id must be a capacity id (a GUID).');
  // The words are the deployment scripts' own, so what is refused here is what they would refuse, and nothing is looked at or created first.
  const modelWrites = options.modelWrites === undefined ? undefined : modelWritesProblem(options.modelWrites);
  if (modelWrites) throw new Error(modelWrites);
  return options;
}

// ---------- reading the README ----------
const SHELL_BLOCKS = new Set(['powershell', 'pwsh', 'bash', 'sh', 'shell', 'cmd', 'console']);

// Splits a command line into words. A quoted phrase is one word, and so is a placeholder in angle brackets, which may contain spaces.
export function tokenize(line) {
  const tokens = [];
  for (const match of line.matchAll(/"([^"]*)"|'([^']*)'|(<[^>]*>\S*|\S+)/g)) tokens.push(match[1] ?? match[2] ?? match[3]);
  return tokens;
}

// The commands in the fenced shell blocks of one section of the README, in the order they are given, without their trailing comments.
export function readmeCommands(markdown, section = 'Deploy it in your tenant') {
  const lines = markdown.split(/\r?\n/);
  const start = lines.findIndex((line) => line.replace(/\s+$/, '') === `## ${section}`);
  if (start < 0) throw new Error(`The README has no "${section}" section.`);
  const end = lines.findIndex((line, index) => index > start && /^## /.test(line));
  const commands = [];
  let language;
  for (let index = start + 1; index < (end < 0 ? lines.length : end); index++) {
    const fence = /^```(\w*)\s*$/.exec(lines[index]);
    if (fence) { language = language === undefined ? fence[1].toLowerCase() : undefined; continue; }
    if (language === undefined || !SHELL_BLOCKS.has(language)) continue;
    const text = lines[index].replace(/\s+#.*$/, '').trim().replace(/\s{2,}/g, ' ');
    if (text && !text.startsWith('#')) commands.push({ line: index + 1, text });
  }
  return commands;
}

// The command in the second cell of the table row whose first cell starts with `label`, and the cell it is in.
export function tableCommand(markdown, label) {
  for (const [index, line] of markdown.split(/\r?\n/).entries()) {
    if (!line.startsWith('|')) continue;
    const cells = line.split('|').slice(1, -1).map((cell) => cell.trim());
    if (cells.length < 2 || !cells[0].toLowerCase().startsWith(label.toLowerCase())) continue;
    const code = /`(node [^`]+)`/.exec(cells[1]);
    if (code) return { line: index + 1, text: code[1].trim(), cell: cells[1] };
  }
  return undefined;
}

// Options this script adds, by name, to the README commands of the scripts that take them. They only change names, what a machine needs, and (modelWrites) a choice of the
// deployment that only step 2 and deploy.mjs take: step 1 refuses it.
const PASS_THROUGH = {
  environment: ['provision', 'deploy-rayfin', 'deploy', 'smoke', 'teardown', 'deploy-agents'],
  workspaceName: ['deploy-rayfin', 'deploy'],
  capacityId: ['preflight', 'deploy-rayfin', 'deploy'],
  modelWrites: ['deploy-rayfin', 'deploy'],
  azdPath: ['preflight', 'provision', 'deploy'],
  location: ['preflight', 'provision', 'deploy'],
  modelCapacity: ['preflight', 'provision', 'deploy'],
};
const flagOf = (camel) => `--${camel.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`;

// A README command that already sets --model-writes to another value than the one asked for is not followed in silence: the option is not added twice, and neither value is
// dropped without a word, least of all "disabled" in favour of "enabled". Returns the README's value when it differs.
function conflictingModelWrites(script, argv, asked) {
  if (asked === undefined || !PASS_THROUGH.modelWrites.includes(script)) return undefined;
  const at = argv.indexOf('--model-writes');
  return at >= 0 && argv[at + 1] !== undefined && argv[at + 1] !== asked ? argv[at + 1] : undefined;
}

// What the README says that each step prints, so that a sentence that has stopped being true fails here.
const CLAIMS = {
  provision: [[/node scripts\/deploy-rayfin\.mjs/, 'step 1 ends by naming the command of step 2']],
  'deploy-rayfin': [[/==> Checking the deployed app/, 'step 2 ends with a check of the deployed app'], [/Done\. Open the app in Fabric/, 'step 2 prints the way into the app']],
};

const scriptOf = (tokens) => (tokens[0] === 'node' && /^scripts[\\/][a-z-]+\.mjs$/.test(tokens[1] ?? '') ? tokens[1].replace(/^scripts[\\/]/, '').replace(/\.mjs$/, '') : undefined);

function substitute(tokens, values, problems, where) {
  return tokens.map((token) => {
    const placeholder = /^<([^>]+)>$/.exec(token);
    if (!placeholder) return token;
    if (values[placeholder[1]] === undefined) problems.push(`${where}: the placeholder ${token} is not one this script can fill (${Object.keys(values).map((key) => `<${key}>`).join(', ')})`);
    return values[placeholder[1]] ?? token;
  });
}

// The steps to run, built from the README: what it says (readme), what is run (argv) and which options this script added (added, as [option, value]).
export function buildPlan(markdown, options) {
  const problems = [];
  const values = { 'subscription-id': options.subscription, environment: options.environment };
  const addedFor = (script, argv) => Object.entries(PASS_THROUGH)
    .filter(([camel, scripts]) => scripts.includes(script) && options[camel] !== undefined && !argv.includes(flagOf(camel)))
    .map(([camel]) => [flagOf(camel), options[camel]]);
  const steps = [];
  for (const { line, text } of readmeCommands(markdown)) {
    const tokens = tokenize(text);
    const where = `README line ${line}`;
    const script = scriptOf(tokens);
    if (tokens[0] === 'git' && tokens[1] === 'clone' && tokens.length === 3) steps.push({ id: 'clone', kind: 'clone', readme: text, line, url: tokens[2] });
    else if (tokens[0] === 'cd' && tokens.length === 2) steps.push({ id: 'cd', kind: 'cd', readme: text, line, dir: tokens[1] });
    else if (tokens[0] === 'az' && tokens[1] === 'login') steps.push({ id: 'login', kind: 'login', readme: text, line });
    else if (script) {
      const argv = substitute(tokens.slice(2), values, problems, where);
      const added = addedFor(script, argv);
      const clash = conflictingModelWrites(script, argv, options.modelWrites);
      if (clash !== undefined) problems.push(`${where}: the command sets --model-writes ${clash}, and --model-writes ${options.modelWrites} was asked for. The README is followed as written, so make them the same, or leave the option out.`);
      steps.push({ id: script, kind: 'script', readme: text, line, script, argv: [...argv, ...added.flat()], added, expect: CLAIMS[script] ?? [] });
    } else problems.push(`${where}: "${text}" is not a command this script knows how to run (git clone, cd, az login, node scripts/<name>.mjs)`);
  }
  const clone = steps.find((step) => step.kind === 'clone');
  const cd = steps.find((step) => step.kind === 'cd');
  if (!clone) problems.push('The README has no "git clone <url>" command in its deploy section.');
  if (!cd) problems.push('The README has no "cd <folder>" command after the clone.');
  if (clone && options.source) {
    // A source other than the README's has no reason to be called what the README expects, so the clone is told where to go.
    clone.url = options.source;
    clone.dirName = cd?.dir;
    clone.note = `cloned from ${options.source} instead, into the folder the README's cd command expects`;
  }

  // The README's own commands for the rest of the life of a deployment: check it, see what would be deleted, delete it.
  const verification = [];
  for (const [id, label] of [['smoke', 'Check that a deployment still works'], ['teardown-preview', 'See what would be deleted'], ['teardown', 'Delete everything the deployment created']]) {
    const found = tableCommand(markdown, label);
    if (!found) { problems.push(`The README has no table row "${label}" with a command.`); continue; }
    const tokens = tokenize(found.text);
    const script = scriptOf(tokens);
    if (!script) { problems.push(`README line ${found.line}: "${found.text}" is not a node scripts/<name>.mjs command.`); continue; }
    const argv = substitute(tokens.slice(2), values, problems, `README line ${found.line}`);
    // The same row says to add this option to remove the workspace the deployment created.
    const readmeOption = id === 'teardown' && /add\s+`--delete-workspace`/.test(found.cell) && !argv.includes('--delete-workspace') ? ['--delete-workspace'] : [];
    verification.push({ id, kind: 'script', readme: found.text, line: found.line, script, argv: [...argv, ...readmeOption], added: [], note: readmeOption.length ? 'with --delete-workspace, which the same README row says to add' : undefined });
  }
  return { steps, verification, problems };
}

// ---------- running ----------
const quote = (word) => (/[\s"]/.test(word) ? `"${word.replace(/"/g, '\\"')}"` : word);
export const shown = (step) => (step.kind === 'script' ? ['node', `scripts/${step.script}.mjs`, ...step.argv].map(quote).join(' ') : step.readme);

function streaming(command, args, { cwd, env, out }) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let text = '';
    const take = (chunk) => { const part = chunk.toString(); text += part; out(part); };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    child.on('error', (error) => resolve({ status: -1, output: `${text}${error.message}` }));
    child.on('close', (code) => resolve({ status: code ?? 1, output: text }));
  });
}

const defaults = {
  readLocalReadme: () => fs.readFileSync(path.join(root, 'README.md'), 'utf8'),
  readCloneReadme: (dir) => fs.readFileSync(path.join(dir, 'README.md'), 'utf8'),
  clone: async ({ url, parent, dirName, ref, out }) => {
    const result = await streaming('git', ['clone', url, ...(dirName ? [dirName] : [])], { cwd: parent, env: { GIT_TERMINAL_PROMPT: '0' }, out });
    if (result.status !== 0) return { status: result.status, output: result.output };
    const dir = path.join(parent, dirName ?? path.basename(url).replace(/\.git$/, ''));
    if (ref) {
      const checkout = await streaming('git', ['checkout', '--quiet', ref], { cwd: dir, out });
      if (checkout.status !== 0) return { status: checkout.status, output: checkout.output };
    }
    return { status: 0, output: result.output, dir };
  },
  // Every script of this repository parses its options before it does anything, and --help then prints its usage and stops.
  validate: ({ dir, script, argv }) => {
    const result = spawnSync(process.execPath, [path.join(dir, 'scripts', `${script}.mjs`), ...argv, '--help'], { cwd: dir, encoding: 'utf8', timeout: 60_000 });
    return { status: result.status ?? 1, output: `${result.stdout ?? ''}${result.stderr ?? ''}` };
  },
  runScript: ({ dir, script, argv, out }) => streaming(process.execPath, [path.join(dir, 'scripts', `${script}.mjs`), ...argv], { cwd: dir, out }),
  treeStatus: (dir) => (spawnSync('git', ['status', '--porcelain'], { cwd: dir, encoding: 'utf8' }).stdout ?? '').trim(),
  commit: (dir) => (spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: dir, encoding: 'utf8' }).stdout ?? '').trim(),
  az: (args) => az(args, { allowFailure: true }),
  fabric: (method, route) => fabric(method, route),
  readState: (dir, environment) => {
    try { return JSON.parse(fs.readFileSync(path.join(dir, 'infra', '.deployment', environment, 'state.json'), 'utf8')); } catch { return undefined; }
  },
  http: (url, init) => fetch(url, init),
  sleep,
  now: () => Date.now(),
  cleanup: (dir) => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }),
};

const lastLine = (result) => (result.stderr || result.stdout || '').replace(/\r/g, '').split('\n').filter((line) => line.trim() && !/^WARNING/.test(line)).pop()?.trim() ?? 'no message';

// What of this environment exists in the cloud: nothing may, before the run (so that nothing real is touched) and after the teardown (so that nothing is left).
export async function findTraces({ environment, workspaceName, subscription }, deps) {
  const found = [];
  const group = `rg-${environment}-foundry`;
  const exists = deps.az(['group', 'exists', '--name', group, '--subscription', subscription]);
  if (exists.status === 0 && exists.stdout.trim() === 'true') found.push(`the resource group ${group}`);
  const deleted = deps.az(['cognitiveservices', 'account', 'list-deleted', '--subscription', subscription, '-o', 'json']);
  if (deleted.status === 0) for (const account of JSON.parse(deleted.stdout || '[]')) if (String(account.name).startsWith(`aif-${environment}-`)) found.push(`the soft-deleted Foundry account ${account.name}`);
  const apps = deps.az(['ad', 'app', 'list', '--display-name', `sp-${environment}-rayfin`, '--query', '[].displayName', '-o', 'json']);
  if (apps.status === 0) for (const name of JSON.parse(apps.stdout || '[]')) if (name === `sp-${environment}-rayfin` || name === `sp-${environment}-rayfin-signin`) found.push(`the app registration "${name}"`);
  let continuation;
  do {
    const page = await deps.fabric('GET', `/workspaces${continuation ? `?continuationToken=${encodeURIComponent(continuation)}` : ''}`);
    if (page.status !== 200 || !Array.isArray(page.json?.value)) throw new Error(`Could not list the Fabric workspaces (HTTP ${page.status}).`);
    for (const workspace of page.json.value) if (workspace.displayName === workspaceName) found.push(`the Fabric workspace "${workspaceName}" (${workspace.id})`);
    continuation = page.json.continuationToken;
  } while (continuation);
  return found;
}

// How much of the model quota is in use, so that the report can show that the teardown gave it back.
function quotaInUse({ subscription, location, model }, deps) {
  const result = deps.az(['cognitiveservices', 'usage', 'list', '--location', location, '--subscription', subscription, '-o', 'json']);
  if (result.status !== 0) return undefined;
  return JSON.parse(result.stdout || '[]').find((usage) => usage?.name?.value === `OpenAI.GlobalStandard.${model}`)?.currentValue;
}

const duration = (ms) => (ms >= 90_000 ? `${(ms / 60_000).toFixed(1)} min` : `${Math.round(ms / 1000)} s`);

export function formatReport(report) {
  const lines = [`\nAcceptance report: environment "${report.environment}", source ${report.source || '(none)'}${report.commit ? ` @ ${report.commit}` : ''}`, ''];
  if (report.rows.length) {
    const width = Math.max(...report.rows.map((row) => row.what.length));
    lines.push(`  ${'README step / check'.padEnd(width)}  result   time    note`);
    for (const row of report.rows) lines.push(`  ${row.what.padEnd(width)}  ${row.result.padEnd(7)}  ${(row.ms === undefined ? '' : duration(row.ms)).padEnd(6)}  ${row.note ?? ''}`.trimEnd());
  }
  for (const problem of report.problems) lines.push(`  ! ${problem}`);
  lines.push('');
  if (report.leftovers !== undefined) {
    lines.push(report.leftovers.length ? `Left in the cloud: ${report.leftovers.join('; ')}.` : 'Left in the cloud: nothing (no resource group, soft-deleted Foundry account, app registration or workspace of this environment).');
  }
  if (report.quota.during !== undefined || report.quota.after !== undefined) lines.push(`Model quota in use: ${report.quota.before ?? '?'} before, ${report.quota.during ?? '?'} while deployed, ${report.quota.after ?? '?'} after.`);
  if (report.kept) lines.push(`Kept (--keep). Remove it with:\n  node scripts/teardown.mjs --environment ${report.environment} --yes --delete-workspace\n  (run in ${report.dir})`);
  lines.push(`\nResult: ${report.result}${report.differences.length ? `\nDifferences from the README: ${report.differences.join(', ')}.` : ''}`);
  return lines.join('\n');
}

export async function runAcceptance(options, deps = {}) {
  // Nothing is looked at, cloned or created with a value that the deployment scripts would refuse (the command line is checked first, too: parseAcceptanceArgs).
  const refused = options.modelWrites === undefined ? undefined : modelWritesProblem(options.modelWrites);
  if (refused) throw new Error(refused);
  const d = { ...defaults, ...deps };
  const say = deps.log ?? log;
  const random = deps.random ?? (() => Math.random().toString(36).slice(2, 6).padEnd(4, '0'));
  const environment = options.environment ?? `smcacc${random()}`;
  const workspaceName = options.workspaceName ?? `SMC Acceptance ${environment}`;
  const target = { environment, workspaceName, subscription: options.subscription, location: options.location ?? 'swedencentral', model: DEFAULT_MODEL };
  const planOptions = { ...options, environment, workspaceName };
  const logFile = deps.logFile ?? path.join(root, 'infra', '.deployment', 'acceptance', `${environment}-${new Date().toISOString().replace(/[:.]/g, '-')}.log`);
  const report = { environment, source: '', rows: [], problems: [], differences: [], result: 'FAIL', leftovers: undefined, quota: {}, dir: undefined, kept: false };
  const run = { workDir: undefined, plan: undefined, who: undefined, created: false, deployed: false };
  let logged = '';
  const out = (text) => { logged += text; process.stdout.write(text); };
  const print = (line) => { say(line); logged += `${line}\n`; };
  const row = (what, result, extra = {}) => report.rows.push({ what, result, ...extra });
  let aborted = false;
  const onInterrupt = () => { aborted = true; print('\nInterrupted: what was created is removed before this script ends.'); };
  process.once('SIGINT', onInterrupt);

  const runStep = async (step) => {
    print(`\n##### ${shown(step)}${step.note ? `    (${step.note})` : ''}`);
    const began = Date.now();
    const result = await d.runScript({ dir: report.dir, script: step.script, argv: step.argv, out });
    return { ...result, ms: Date.now() - began };
  };

  // Before anything is created: who is signed in, that the names are free, the clone, the README of the clone, and that every command is accepted by its script.
  async function prepare() {
    const account = d.az(['account', 'show', '--subscription', options.subscription, '-o', 'json']);
    if (account.status !== 0) throw new Error(`The subscription ${options.subscription} is not available to the signed-in Azure CLI account (${lastLine(account)}). Run "az login" first: this script does not sign in for you.`);
    run.who = JSON.parse(account.stdout || '{}');
    print(`Signed in to the Azure CLI as ${run.who.user?.name ?? 'an unknown account'}; subscription ${run.who.name ?? options.subscription}.`);
    const traces = await findTraces(target, d);
    if (traces.length) throw new Error(`The environment "${environment}" is not new, so nothing is run (it could touch a real deployment): ${traces.join('; ')}. Choose another --environment or --workspace-name.`);
    report.quota.before = quotaInUse(target, d);

    const local = buildPlan(d.readLocalReadme(), planOptions);
    const readmeClone = local.steps.find((step) => step.kind === 'clone');
    const cd = local.steps.find((step) => step.kind === 'cd');
    if (!readmeClone || !cd) throw new Error(local.problems.join(' '));
    const source = options.source ?? readmeClone.url;
    report.source = source;
    run.workDir = options.workDir ? path.resolve(options.workDir) : fs.mkdtempSync(path.join(os.tmpdir(), 'smc-acceptance-'));
    fs.mkdirSync(run.workDir, { recursive: true });

    print(`\n##### git clone ${source}${options.source ? ` ${cd.dir}` : ''}`);
    const cloned = await d.clone({ url: source, parent: run.workDir, dirName: options.source ? cd.dir : undefined, ref: options.ref, out });
    if (cloned.status !== 0) {
      row(readmeClone.readme, 'FAIL', { note: 'the clone failed' });
      report.problems.push('The clone failed. If the repository is private, sign in to GitHub first (gh auth login), or pass --source <a local copy>.');
      return false;
    }
    const dir = path.join(run.workDir, cd.dir);
    if (!fs.existsSync(dir)) {
      row(readmeClone.readme, 'FAIL', { note: `no folder ${cd.dir}` });
      report.problems.push(`The README says "cd ${cd.dir}", but the clone made ${cloned.dir ? path.basename(cloned.dir) : 'no such folder'}.`);
      return false;
    }
    report.dir = dir;
    report.commit = d.commit?.(dir);
    run.plan = buildPlan(d.readCloneReadme(dir), { ...planOptions, source: options.source });
    const clone = run.plan.steps.find((step) => step.kind === 'clone');
    row(clone?.readme ?? 'git clone', 'ok', { note: clone?.note ?? (options.ref ? `then checked out ${options.ref}` : undefined) });
    if (run.plan.problems.length) {
      report.problems.push(...run.plan.problems);
      row('the README', 'FAIL', { note: 'it has commands this script cannot run' });
      return false;
    }
    const commands = [...run.plan.steps.filter((step) => step.kind === 'script'), ...run.plan.verification];
    const rejected = commands.map((step) => ({ step, result: d.validate({ dir, script: step.script, argv: step.argv }) })).filter(({ result }) => result.status !== 0);
    print(`\nPlan for the environment "${environment}" (each command was checked against the option parser of its script):`);
    for (const step of run.plan.steps) {
      const mark = step.kind === 'script' ? 'run ' : step.kind === 'login' ? 'skip' : 'do  ';
      const extra = step.kind === 'login' ? 'interactive: the account that is signed in is used' : step.note ?? (step.added?.length ? `added: ${step.added.flat().join(' ')}` : '');
      print(`  ${mark} ${shown(step)}${extra ? `    (${extra})` : ''}`);
    }
    for (const step of run.plan.verification) print(`  then ${shown(step)}${step.note ? `    (${step.note})` : ''}`);
    if (rejected.length) {
      for (const { step, result } of rejected) report.problems.push(`A README command is not accepted by its script: ${shown(step)} -> ${String(result.output).split('\n').find((line) => line.trim()) ?? 'rejected'}`);
      row('the README commands', 'FAIL', { note: 'not accepted by their scripts' });
      return false;
    }
    return true;
  }

  // The README, step by step. Returns whether every step passed.
  async function followReadme() {
    for (const step of run.plan.steps.filter((entry) => entry.kind !== 'clone')) {
      if (step.kind === 'cd') { row(step.readme, 'ok'); continue; }
      if (step.kind === 'login') { row(step.readme, 'skipped', { note: `signed in as ${run.who.user?.name}` }); continue; }
      if (aborted) { row(step.readme, 'not run', { note: 'interrupted' }); continue; }
      run.created = true;
      const result = await runStep(step);
      // What a step prints can only be held against the README when the step finished: a step that failed did not get to print its ending.
      const wrong = result.status === 0 ? step.expect.filter(([pattern]) => !pattern.test(result.output)).map(([, claim]) => claim) : [];
      const notes = [...(step.added.length ? [`+ ${step.added.flat().join(' ')}`] : []), ...(result.status === 0 ? [] : [`exit ${result.status}`])];
      row(step.readme, result.status === 0 && !wrong.length ? 'ok' : 'FAIL', { ms: result.ms, note: notes.join('; ') || undefined });
      if (wrong.length) report.problems.push(`The README is not true to what ${step.script}.mjs prints: ${wrong.join('; ')}.`);
      if (result.status !== 0 || wrong.length) {
        for (const later of run.plan.steps.slice(run.plan.steps.indexOf(step) + 1)) if (later.kind === 'script') row(later.readme, 'not run', { note: 'an earlier step failed' });
        return false;
      }
      if (step.script === 'deploy-rayfin' || step.script === 'deploy') report.quota.during = quotaInUse(target, d);
    }
    return !aborted;
  }

  // The README's step 2 ends by naming the address of the app. The address is behind Azure Front Door and can take minutes to start answering, so it is
  // waited for here and measured from the end of `rayfin up` (recorded as deployedAt). A deployment whose address never answers
  // has not worked, whatever the scripts printed; one that is not protected (answers without a sign-in) is not what the README describes either.
  async function addressAnswers() {
    const what = 'the address that step 2 reports answers (a protected UI: HTTP 401)';
    const state = d.readState(report.dir, environment);
    const url = state?.rayfin?.hostingUrl;
    if (!url) { row(what, 'FAIL', { note: 'step 2 recorded no address' }); return false; }
    const recorded = Date.parse(state.rayfin.deployedAt ?? '');
    const since = Number.isFinite(recorded) && recorded <= d.now() ? recorded : d.now();
    const limit = deps.addressWaitMs ?? 20 * 60_000;
    let last = 'no answer';
    while (!aborted) {
      try {
        const answer = await d.http(url, { redirect: 'manual', signal: AbortSignal.timeout(30_000) });
        if (answer.status === 401 || answer.status === 403) {
          row(what, 'ok', { ms: d.now() - since, note: `HTTP ${answer.status} ${duration(d.now() - since)} after rayfin up reported the address` });
          return true;
        }
        if (answer.status < 400) {
          row(what, 'FAIL', { ms: d.now() - since, note: `HTTP ${answer.status} without a sign-in: the UI is not protected` });
          return false;
        }
        last = `HTTP ${answer.status}`;
      } catch (error) {
        last = String(error?.cause?.code ?? error?.message ?? error);
      }
      if (d.now() - since > limit) break;
      await d.sleep(deps.addressPollMs ?? 15_000);
    }
    row(what, 'FAIL', { ms: d.now() - since, note: aborted ? 'interrupted' : `no answer ${duration(d.now() - since)} after rayfin up reported the address (last: ${last})` });
    return false;
  }

  // What the deployment is, checked with the README's own commands: check it, see what would be deleted (nothing may be), and the state of the clone.
  async function verify() {
    let ok = true;
    for (const step of run.plan.verification.filter((entry) => entry.id !== 'teardown')) {
      const result = await runStep(step);
      row(step.readme, result.status === 0 ? 'ok' : 'FAIL', { ms: result.ms, note: result.status === 0 ? step.note : `exit ${result.status}` });
      if (result.status !== 0) ok = false;
      if (step.id === 'teardown-preview' && result.status === 0) {
        const still = (await findTraces(target, d)).some((trace) => /resource group/.test(trace));
        if (!still) { report.problems.push('The teardown preview was run and the resource group is gone: a preview must delete nothing.'); row('the preview deleted nothing', 'FAIL'); ok = false; }
      }
    }
    const status = d.treeStatus(report.dir);
    row('the working tree of the clone is clean afterwards', status ? 'FAIL' : 'ok', { note: status ? status.split('\n').slice(0, 3).join(' | ') : undefined });
    if (status) ok = false;
    if (options.reviewModel) {
      const result = await runStep({ kind: 'script', script: 'review', argv: [options.reviewModel, 'i01,i09', '--foundry-service-principal', '--environment', environment], note: 'not in the README (docs/deployment.md)' });
      row('node scripts/review.mjs <model> i01,i09 --foundry-service-principal', result.status === 0 ? 'ok' : 'FAIL', { ms: result.ms, note: 'two real checks through the new agents; not in the README' });
      if (result.status !== 0) ok = false;
    }
    return ok;
  }

  // The end, whatever happened: remove what was created (unless asked to keep it), look for what is left, and clean up the clone.
  async function conclude() {
    try {
      const remove = run.plan?.verification.find((step) => step.id === 'teardown');
      if (run.created && !options.dryRun && report.quota.during === undefined) report.quota.during = quotaInUse(target, d);
      let removed = true;
      if (options.keep && !options.dryRun) {
        report.kept = true;
        row('teardown', 'kept', { note: '--keep' });
        removed = false;
      } else if (run.created && remove && report.dir) {
        const result = await runStep(remove);
        removed = result.status === 0;
        row(remove.readme, removed ? 'ok' : 'FAIL', { ms: result.ms, note: remove.note });
        if (removed) report.quota.after = quotaInUse(target, d);
      } else if (run.created) {
        report.problems.push(`Something may have been created, and there is no teardown command to remove it. Remove it by hand: node scripts/teardown.mjs --environment ${environment} --yes --delete-workspace`);
        removed = false;
      }
      if (run.created && !options.dryRun && !report.kept) report.leftovers = await findTraces(target, d).catch((error) => [`(the look for leftovers failed: ${error.message})`]);
      const failed = report.rows.some((entry) => entry.result === 'FAIL') || report.problems.length > 0;
      if (options.dryRun) report.result = failed ? 'FAIL' : 'PASS (dry run)';
      else if (report.kept) report.result = run.deployed && !failed ? 'PASS (kept)' : 'FAIL';
      else report.result = run.deployed && removed && !failed && !(report.leftovers ?? []).length ? 'PASS' : 'FAIL';
    } catch (error) {
      report.problems.push(`The teardown could not be completed: ${error instanceof Error ? error.message : error}. Remove it by hand: node scripts/teardown.mjs --environment ${environment} --yes --delete-workspace`);
      report.result = 'FAIL';
    }
    report.differences = [...new Set((run.plan?.steps ?? []).flatMap((step) => (step.added ?? []).map(([flag]) => flag)))];
    if (options.source) report.differences.push('the source of the clone');
    if (options.ref) report.differences.push(`checked out ${options.ref}`);
    if (run.plan?.steps.some((step) => step.kind === 'login')) report.differences.push('az login is not run (the signed-in account is used)');
    if (run.workDir && (!options.keep || options.dryRun)) {
      try { d.cleanup(run.workDir); } catch { /* a temporary folder that cannot be removed is only clutter */ }
    }
  }

  try {
    if (await prepare()) {
      if (options.dryRun) row('dry run', 'ok', { note: 'nothing was run' });
      else if (await followReadme()) {
        const answered = await addressAnswers();
        const verified = await verify();
        run.deployed = answered && verified;
      }
    }
  } catch (error) {
    report.problems.push(error instanceof Error ? error.message : String(error));
    row('the run', 'FAIL', { note: 'it could not start, or stopped unexpectedly' });
  } finally {
    process.removeListener('SIGINT', onInterrupt);
    await conclude();
    const text = formatReport(report);
    say(text);
    logged += `${text}\n`;
    try {
      fs.mkdirSync(path.dirname(logFile), { recursive: true });
      fs.writeFileSync(logFile, logged);
      say(`\nThe full log: ${logFile}`);
    } catch { /* the report was printed anyway */ }
  }
  return report;
}

async function main() {
  const options = parseAcceptanceArgs(process.argv.slice(2));
  if (options.help) { console.log(HELP); return; }
  const report = await runAcceptance(options);
  process.exitCode = /^PASS/.test(report.result) ? 0 : 1;
}

if (isMain(import.meta.url)) {
  main().catch((error) => { console.error(error instanceof Error ? error.message : 'The acceptance run failed.'); process.exitCode = 1; });
}

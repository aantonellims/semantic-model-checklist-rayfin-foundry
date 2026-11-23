import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { OUTPUT, SOURCE, buildNotebook, notebookText, parseCells } from '../scripts/build-deploy-notebook.mjs';
import { STEP_ONE_OPTIONS, STEP_TWO_OPTIONS, parseArgs } from '../scripts/deploy.mjs';
import { parseNativeArgs } from '../scripts/deploy-agents.mjs';
import { parseTeardownArgs } from '../scripts/teardown.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (file) => readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
const notebook = JSON.parse(read(OUTPUT));
const sourceOf = (cell) => cell.source.join('');
const codeCells = notebook.cells.filter((cell) => cell.cell_type === 'code').map(sourceOf);
const GUID = '00000000-0000-4000-8000-000000000001';

// The Python that runs the cells, when there is one; the tests that need it are skipped otherwise.
const python = ['python3', 'python'].find((name) => {
  const probe = spawnSync(name, ['--version'], { encoding: 'utf8' });
  return probe.status === 0 && /^Python 3\./.test(`${probe.stdout}${probe.stderr}`);
});
const withPython = python ? {} : { skip: 'Python 3 is not installed' };

// The demo-models script that the notebook can build: the one of this repository, else, while it is still being made, the one of the sibling worktree
// ../smc-demo-models; with neither, the tests that read its real usage text and its parser are skipped.
const demoScript = [join(root, 'scripts', 'demo-models.mjs'), join(root, '..', 'smc-demo-models', 'scripts', 'demo-models.mjs')].find((file) => existsSync(file));
const withPythonAndDemoScript = !python ? withPython : demoScript ? {} : { skip: 'scripts/demo-models.mjs is in neither this repository nor ../smc-demo-models, so its usage text and parser are not cross-checked' };

// The node that runs these tests also runs the scripts that the notebook starts (it looks for "node" on the PATH).
const pathKey = Object.keys(process.env).find((name) => name.toLowerCase() === 'path') ?? 'PATH';
const withThisNode = { ...process.env, [pathKey]: `${dirname(process.execPath)}${delimiter}${process.env[pathKey] ?? ''}` };

// Runs `code` in the namespace of the notebook's cells that only define things (the parameters, the helpers), the way a kernel would have them after Run all
// reached the first cell that does something; `code` sets `result` to what the test wants back (anything JSON can hold). CELL_KINDS tells, for every code cell
// in order, whether it only defines things.
function inNotebook(code) {
  const harness = `
import ast, json, sys
cells = json.loads(sys.stdin.read())
namespace = {"__name__": "notebook_cells"}
kinds = []
for source in cells:
    tree = ast.parse(source)
    defining = all(isinstance(node, (ast.Import, ast.ImportFrom, ast.FunctionDef, ast.ClassDef, ast.Assign, ast.AnnAssign))
                   or (isinstance(node, ast.Expr) and isinstance(node.value, ast.Constant)) for node in tree.body)
    kinds.append(defining)
    if defining:
        exec(compile(source, "<cell>", "exec"), namespace)
namespace["CELL_KINDS"] = kinds
exec(compile(${JSON.stringify(code)}, "<test>", "exec"), namespace)
print("RESULT:" + json.dumps(namespace["result"]))
`;
  const done = spawnSync(python, ['-c', harness], { input: JSON.stringify(codeCells), encoding: 'utf8', timeout: 90_000, env: withThisNode });
  assert.equal(done.status, 0, `${done.stderr}\n${done.stdout}`);
  const line = done.stdout.split('\n').reverse().find((entry) => entry.startsWith('RESULT:'));
  assert.ok(line, `the test code printed no result:\n${done.stdout}`);
  return JSON.parse(line.slice('RESULT:'.length));
}

test('the notebook is nbformat 4 with the metadata of a Fabric Python notebook and one parameters cell', () => {
  assert.equal(notebook.nbformat, 4);
  assert.equal(notebook.nbformat_minor, 5);
  assert.deepEqual(notebook.metadata.microsoft.language, 'python');
  assert.deepEqual(notebook.metadata.microsoft.language_group, 'jupyter_python');
  assert.equal(notebook.metadata.kernel_info.name, 'jupyter');
  assert.equal(notebook.metadata.kernelspec.name, 'jupyter');
  assert.deepEqual(notebook.metadata.dependencies, { lakehouse: {} }, 'no default lakehouse is needed');
  const ids = notebook.cells.map((cell) => cell.id);
  assert.equal(new Set(ids).size, ids.length, 'cell ids are unique');
  for (const cell of notebook.cells) {
    assert.ok(['markdown', 'code'].includes(cell.cell_type));
    assert.match(cell.id, /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
    assert.ok(cell.source.every((line, index) => typeof line === 'string' && (index === cell.source.length - 1 || line.endsWith('\n'))));
    assert.equal(cell.metadata.microsoft.language_group, 'jupyter_python');
    if (cell.cell_type === 'code') {
      assert.equal(cell.execution_count, null);
      assert.deepEqual(cell.outputs, []);
    }
  }
  const parameters = notebook.cells.filter((cell) => cell.metadata.tags?.includes('parameters'));
  assert.equal(parameters.length, 1, 'exactly one cell is tagged "parameters"');
  assert.equal(parameters[0].cell_type, 'code');
  assert.equal(parameters[0], notebook.cells.find((cell) => cell.cell_type === 'code'), 'the parameters cell is the first code cell');
  const text = sourceOf(parameters[0]);
  for (const name of ['mode', 'environment', 'repo', 'ref', 'github_token_secret', 'subscription_id', 'tenant_id', 'location', 'model_capacity', 'fabric_capacity_name', 'workspace_name', 'model_writes', 'grant_admin_consent', 'build_demo_models', 'demo_workspace_name']) {
    assert.match(text, new RegExp(`^${name} = `, 'm'), `${name} is a parameter`);
  }
  assert.match(text, /^mode = "check"/m, 'the first run only reads');
  assert.match(text, /^environment = "smchecklist"/m);
  assert.match(text, /^repo = "aantonellims\/semantic-model-checklist-rayfin-foundry"/m);
  assert.match(text, /^ref = "main"/m);
});

test('every code cell is valid Python, and the cells are plain ASCII', withPython, () => {
  for (const [index, source] of codeCells.entries()) {
    const done = spawnSync(python, ['-c', 'import ast,sys; ast.parse(sys.stdin.read())'], { input: source, encoding: 'utf8' });
    assert.equal(done.status, 0, `code cell ${index + 1} is not valid Python:\n${done.stderr}`);
  }
  for (const cell of notebook.cells) assert.doesNotMatch(sourceOf(cell), /[^\x00-\x7f]/, 'a cell holds a character outside ASCII');
});

// What a secret looks like in text: a token, a key, a long random-looking quoted value, an id, or a literal assigned to a name that says it is a secret.
const SECRET_SHAPES = [
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/, 'a JSON web token'],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/, 'a GitHub token'],
  [/github_pat_[A-Za-z0-9_]{20,}/, 'a GitHub token'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, 'a private key'],
  [/['"](?=[A-Za-z0-9+/_-]*\d)(?=[A-Za-z0-9+/_-]*[A-Z])(?=[A-Za-z0-9+/_-]*[a-z])[A-Za-z0-9+/_-]{32,}={0,2}['"]/, 'a long random-looking string'],
  [/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i, 'an id'],
  [/(?:password|secret|token|api_?key)\w*\s*=\s*["'][^"'\s]{6,}["']/i, 'a literal assigned to a secret'],
];
const secretsIn = (text) => SECRET_SHAPES.filter(([shape]) => shape.test(text)).map(([, what]) => what);

test('no cell holds anything that looks like a secret, and the detector does find one', () => {
  assert.ok(secretsIn(`x = "ghp_${'a1B2'.repeat(8)}"`).includes('a GitHub token'));
  assert.ok(secretsIn('client_secret = "hunter2hunter2"').includes('a literal assigned to a secret'));
  assert.ok(secretsIn('id = "00000000-0000-4000-8000-000000000001"').includes('an id'));
  assert.ok(secretsIn('key = "Zm9vYmFyMTIzNDU2Nzg5MEFCQ0RFRkdISUpLTE1OTw"').includes('a long random-looking string'));
  assert.deepEqual(secretsIn('repo = "aantonellims/semantic-model-checklist-rayfin-foundry"'), [], 'a repository name is not a secret');
  assert.ok(secretsIn(`token = "eyJhbGciOiJIUzI1NiJ9.${'abcdefghij'.repeat(3)}"`).includes('a JSON web token'));
  assert.deepEqual(secretsIn('github_token_secret = ""'), [], 'a blank parameter is not a secret');
  const found = notebook.cells.map((cell, index) => [index + 1, secretsIn(sourceOf(cell))]).filter(([, what]) => what.length);
  assert.deepEqual(found, [], 'cells that look as if they hold a secret (cell number, what)');
});

test('the committed notebook is what the generator produces from its source, and --check says so', () => {
  assert.equal(read(OUTPUT), notebookText(read(SOURCE)), 'run: node scripts/build-deploy-notebook.mjs');
  const check = spawnSync(process.execPath, [join(root, 'scripts', 'build-deploy-notebook.mjs'), '--check'], { encoding: 'utf8' });
  assert.equal(check.status, 0, check.stderr);
  const help = spawnSync(process.execPath, [join(root, 'scripts', 'build-deploy-notebook.mjs'), '--check', '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /^Usage: node scripts\/build-deploy-notebook\.mjs/);
});

test('the generator reads the percent format and refuses a source it cannot read', () => {
  const cells = parseCells('# header\n\n# %% [markdown]\n# # Title\n#\n# text\n\n# %% tags=["parameters"]\na = 1\n\n# %%\nprint(a)\n\n');
  assert.deepEqual(cells.map((cell) => cell.type), ['markdown', 'code', 'code']);
  assert.deepEqual(cells[0].lines, ['# Title', '', 'text']);
  assert.deepEqual(cells[1].tags, ['parameters']);
  assert.deepEqual(cells[2].lines, ['print(a)']);
  const twice = buildNotebook('# %% tags=["parameters"]\na = 1\n\n# %%\nprint(1)\n\n# %%\nprint(1)\n').cells;
  assert.equal(new Set(twice.map((cell) => cell.id)).size, 3, 'two cells with the same text still get different ids');
  assert.deepEqual(twice[0].source, ['a = 1']);
  assert.deepEqual(buildNotebook('# %% tags=["parameters"]\na = 1\nb = 2\n').cells[0].source, ['a = 1\n', 'b = 2']);
  assert.throws(() => parseCells('# %% [markdown]\nnot a comment\n# %% tags=["parameters"]\na = 1'), /has to start with "# "/);
  assert.throws(() => parseCells('# %% nope\nx\n'), /not a cell header/);
  assert.throws(() => parseCells('# %%\nx = 1\n'), /tagged "parameters"/);
  assert.throws(() => parseCells('print(1)\n# %% tags=["parameters"]\nx = 1'), /only comments/);
  assert.throws(() => parseCells('# %% tags=["parameters"]\n\n# %%\nx = 1'), /empty/);
  assert.throws(() => parseCells('# %% [markdown] tags=["parameters"]\n# x'), /cannot have tags/);
});

test('the cells that define things only define them, so that the tests and Run all see the same code', withPython, () => {
  const kinds = inNotebook('result = CELL_KINDS');
  assert.equal(kinds.length, codeCells.length);
  codeCells.forEach((source, index) => {
    if (/^def |^class /m.test(source)) assert.ok(kinds[index], `code cell ${index + 1} defines functions and also does something`);
  });
  assert.ok(kinds[0], 'the parameters cell only assigns');
  assert.ok(kinds.includes(false), 'some cells do the work');
});

// A value the notebook has to refuse, and a word that its message has to contain.
const PARAMETER_PROBLEMS = [
  [{ mode: 'destroy' }, 'mode'],
  [{ environment: 'Bad_Name' }, 'environment'],
  [{ repo: 'not-a-repo' }, 'repo'],
  [{ ref: 'main; rm -rf' }, 'ref'],
  [{ subscription_id: 'not-a-guid' }, 'subscription_id'],
  [{ mode: 'deploy', subscription_id: '' }, 'deploy needs subscription_id'],
  [{ tenant_id: 'a b' }, 'tenant_id'],
  [{ location: 'Sweden Central' }, 'location'],
  [{ model: 'gpt 6' }, 'model must'],
  [{ model: 'gpt-6.1-terra; rm -rf' }, 'model must'],
  [{ model_version: '2026 10 26' }, 'model_version'],
  [{ reasoning_effort: 'extreme' }, 'reasoning_effort'],
  [{ reasoning_effort: 'Low' }, 'reasoning_effort'],
  [{ model_capacity: '0' }, 'model_capacity'],
  [{ model_capacity: 'lots' }, 'model_capacity'],
  [{ model_writes: 'maybe' }, 'model_writes'],
  [{ demo_workspace_name: 'x'.repeat(257) }, 'demo_workspace_name'],
  [{ demo_workspace_name: 'two\nlines' }, 'demo_workspace_name'],
  [{ workspace_name: 'x'.repeat(257) }, 'workspace_name'],
  [{ workspace_name: 'two\nlines' }, 'workspace_name'],
  [{ github_token_secret: 'ghp_notaurl' }, 'github_token_secret'],
  [{ sp_client_id_secret: 'https://v.vault.azure.net/secrets/a', tenant_id: GUID }, 'go together'],
  [{ sp_client_id_secret: 'https://v.vault.azure.net/secrets/a', sp_client_secret_secret: 'https://v.vault.azure.net/secrets/b' }, 'needs tenant_id'],
];

test('the parameters are checked before anything is done, and the defaults are valid', withPython, () => {
  const outcome = inNotebook(`
defaults = {name: globals()[name] for name in PARAMETER_NAMES}
def problem(changes):
    try:
        read_parameters({**defaults, **changes})
        return None
    except ValueError as error:
        return str(error)
result = {"defaults": problem({}), "bad": [problem(changes) for changes in ${JSON.stringify(PARAMETER_PROBLEMS.map(([changes]) => changes))}],
          "good": problem({"mode": "deploy", "subscription_id": "${GUID}", "tenant_id": "contoso.onmicrosoft.com", "grant_admin_consent": "true",
                           "github_token_secret": "https://v.vault.azure.net/secrets/token/0123", "fabric_capacity_name": "My Capacity"}),
          "booleans": read_parameters({**defaults, "grant_admin_consent": "true", "build_demo_models": False})}
`);
  assert.equal(outcome.defaults, null, 'the parameters as shipped are valid');
  assert.equal(outcome.good, null);
  assert.deepEqual([outcome.booleans.grant_admin_consent, outcome.booleans.build_demo_models], [true, false]);
  PARAMETER_PROBLEMS.forEach(([changes, wanted], index) => {
    const message = outcome.bad[index] ?? '';
    assert.match(message, /^Fix the parameters cell/, `${JSON.stringify(changes)} is refused`);
    assert.ok(message.includes(wanted), `the message names what is wrong (${wanted}): ${message}`);
  });
});

// The command lines that the notebook builds are parsed by the parsers of the scripts themselves, which also say what each option sets.
test('the options the notebook passes are the options the scripts accept, and they set what the parameters say', withPython, () => {
  const commands = inNotebook(`
defaults = {name: globals()[name] for name in PARAMETER_NAMES}
full = read_parameters({**defaults, "mode": "deploy", "subscription_id": "${GUID}", "tenant_id": "contoso.onmicrosoft.com", "environment": "contoso",
                        "location": "westeurope", "model": "gpt-6.2-sol", "model_version": "2026-11-17", "reasoning_effort": "low", "model_capacity": 300, "fabric_capacity_name": "My Capacity",
                        "workspace_name": "My Checklist Workspace", "model_writes": "enabled", "grant_admin_consent": True})
blank = read_parameters(defaults)
scripts = ("preflight", "provision", "deploy-rayfin", "deploy-agents")
result = {"full": {name: script_command(name, full) for name in scripts}, "blank": {name: script_command(name, blank) for name in scripts},
          "what_if": script_command("provision", full, ["--what-if"]), "teardown": teardown_command("contoso")}
`);
  const argv = (command, script) => {
    assert.deepEqual(command.slice(0, 2), ['node', `scripts/${script}.mjs`]);
    return command.slice(2);
  };
  const { full, blank } = commands;

  const preflight = parseArgs(argv(full.preflight, 'preflight'));
  assert.deepEqual([preflight.subscription, preflight.environment, preflight.location, preflight.modelCapacity, preflight.capacityName], [GUID, 'contoso', 'westeurope', '300', 'My Capacity']);
  assert.deepEqual([preflight.model, preflight.modelVersion], ['gpt-6.2-sol', '2026-11-17'], 'the checks look at the quota of the model that is chosen');
  const provision = parseArgs(argv(full.provision, 'provision'), 'provision');
  assert.deepEqual([provision.subscription, provision.environment, provision.location, provision.modelCapacity], [GUID, 'contoso', 'westeurope', '300']);
  assert.deepEqual([provision.model, provision.modelVersion, provision.reasoningEffort], ['gpt-6.2-sol', '2026-11-17', 'low']);
  assert.equal(parseNativeArgs(argv(full['deploy-agents'], 'deploy-agents')).reasoningEffort, 'low', 'update-agents applies the effort too');
  assert.ok(!argv(full.preflight, 'preflight').includes('--reasoning-effort') && !argv(full['deploy-rayfin'], 'deploy-rayfin').includes('--reasoning-effort'), 'only the steps that publish the agents take the effort');
  const rayfin = parseArgs(argv(full['deploy-rayfin'], 'deploy-rayfin'), 'rayfin');
  assert.deepEqual([rayfin.subscription, rayfin.environment, rayfin.capacityName, rayfin.modelWrites, rayfin.grantAdminConsent], [GUID, 'contoso', 'My Capacity', 'enabled', true]);
  assert.equal(rayfin.workspaceName, 'My Checklist Workspace', 'the workspace that the app is deployed into is the one that the parameter names');
  assert.ok(!argv(full.provision, 'provision').includes('--workspace-name') && !argv(full.preflight, 'preflight').includes('--workspace-name'), 'only step 2 takes the workspace name');
  assert.equal(parseNativeArgs(argv(full['deploy-agents'], 'deploy-agents')).environment, 'contoso');
  assert.equal(parseArgs(argv(commands.what_if, 'provision'), 'provision').whatIf, true);

  // Each step gets only the options of its own step, so the other step's refusal ("belongs to step 2") never happens.
  for (const option of argv(full.provision, 'provision').filter((word) => word.startsWith('--'))) assert.ok(!STEP_TWO_OPTIONS.includes(option.slice(2)), option);
  for (const option of argv(full['deploy-rayfin'], 'deploy-rayfin').filter((word) => word.startsWith('--'))) assert.ok(!STEP_ONE_OPTIONS.includes(option.slice(2)), option);

  // A blank parameter leaves its option out, so the script's own default applies: the recommended capacity, which the prerequisite checks may lower to the quota that is free.
  assert.deepEqual(argv(blank.provision, 'provision'), ['--environment', 'smchecklist', '--location', 'swedencentral']);
  assert.deepEqual(argv(blank['deploy-rayfin'], 'deploy-rayfin'), ['--environment', 'smchecklist', '--model-writes', 'disabled']);
  assert.equal(parseArgs(argv(blank['deploy-rayfin'], 'deploy-rayfin'), 'rayfin').workspaceName, 'Semantic Model Checklist', 'a blank workspace_name leaves the default workspace of the script');
  assert.deepEqual(argv(blank.preflight, 'preflight'), ['--environment', 'smchecklist', '--location', 'swedencentral']);
  const unset = parseArgs(argv(blank.provision, 'provision'), 'provision');
  assert.deepEqual([unset.modelCapacity, unset.modelCapacityAuto], ['600', true]);
  assert.equal(provision.modelCapacityAuto, false, 'a capacity that is typed is never changed by the checks');
  assert.ok(!argv(blank['deploy-rayfin'], 'deploy-rayfin').includes('--grant-admin-consent'), 'administrator consent is never given unless it is asked for');

  // The removal command is shown as text; it is a command that teardown accepts.
  const [node, script, ...rest] = commands.teardown.split(' ');
  assert.deepEqual([node, script], ['node', 'scripts/teardown.mjs']);
  assert.deepEqual(parseTeardownArgs(rest), { environment: 'contoso', yes: true });
});

test('the scripts that the self-test starts all start', withPython, () => {
  const source = codeCells.find((cell) => cell.includes('def check_scripts_load'));
  const names = [...source.match(/names = \(([^)]*)\)/)[1].matchAll(/"([a-z-]+)"/g)].map((match) => match[1]);
  assert.ok(names.length >= 5 && names.includes('deploy'), `the self-test starts ${names.join(', ')}`);
  for (const name of names) {
    const done = spawnSync(process.execPath, [join(root, 'scripts', `${name}.mjs`), '--help'], { cwd: root, encoding: 'utf8', timeout: 60_000 });
    assert.equal(done.status, 0, `node scripts/${name}.mjs --help: ${done.stderr}`);
  }
});

test('the helpers that cannot be tried without Fabric do what they should: versions, the Node.js archive, Key Vault addresses, secrets in output', withPython, () => {
  const shasums = [`${'a'.repeat(64)}  node-v24.11.1-darwin-arm64.tar.gz`, `${'b'.repeat(64)}  node-v24.11.1-linux-arm64.tar.gz`, `${'c'.repeat(64)}  node-v24.11.1-linux-x64.tar.gz`, `${'d'.repeat(64)}  node-v24.11.1-linux-x64.tar.xz`, ''].join('\n');
  const outcome = inNotebook(`
import io
from contextlib import redirect_stdout
secrets_line = "Authorization: Bearer " + "x" * 40 + " and eyJ" + "a" * 20 + "." + "b" * 20 + "." + "c" * 5
def vault(url):
    try:
        return parse_secret_url(url)
    except ValueError:
        return "refused"
shown = io.StringIO()
with redirect_stdout(shown):
    show_device_code("To sign in, use a web browser to open the page https://login.microsoft.com/device and enter the code ABCD1234 to authenticate.")
result = {
    "versions": [parse_version("azd version 1.37.2 (commit abc) (stable)"), parse_version("v24.11.1"), parse_version("none")],
    "at_least": [at_least((1, 37, 2), MIN_AZD), at_least((1, 100, 0), MIN_AZD), at_least((1, 36, 9), MIN_AZD), at_least(None, MIN_AZD)],
    "node": [supported_node("v20.19.0"), supported_node("v22.1.0"), supported_node("v24.11.1"), supported_node("v18.20.0"), supported_node("v26.1.0"), supported_node("")],
    "archive_x64": pick_node_archive(${JSON.stringify(shasums)}, "x64"),
    "archive_arm64": pick_node_archive(${JSON.stringify(shasums)}, "arm64"),
    "vault": [vault("https://myvault.vault.azure.net/secrets/github-token"), vault("https://myvault.vault.azure.net/secrets/github-token/0123abcd"),
              vault("https://myvault.vault.azure.net/keys/a"), vault("http://myvault.vault.azure.net/secrets/a"), vault("myvault")],
    "hidden": hide_secrets(secrets_line),
    "banner": shown.getvalue(),
    "expired": [expired_code_message("ERROR: AADSTS70016: OAuth 2.0 device flow error. Authorization is pending. Continue polling."),
                expired_code_message("ERROR: AADSTS70019: Verification code expired."),
                expired_code_message("ERROR: AADSTS53003: Access has been blocked by Conditional Access policies.")],
}
`);
  assert.deepEqual(outcome.versions, [[1, 37, 2], [24, 11, 1], null]);
  assert.deepEqual(outcome.at_least, [true, true, false, false]);
  assert.deepEqual(outcome.node, [true, true, true, false, false, false]);
  assert.deepEqual(outcome.archive_x64, ['node-v24.11.1-linux-x64.tar.gz', 'c'.repeat(64)]);
  assert.deepEqual(outcome.archive_arm64, ['node-v24.11.1-linux-arm64.tar.gz', 'b'.repeat(64)]);
  assert.deepEqual(outcome.vault, [['https://myvault.vault.azure.net/', 'github-token'], ['https://myvault.vault.azure.net/', 'github-token'], 'refused', 'refused', 'refused']);
  assert.equal(outcome.hidden, 'Authorization: Bearer [token hidden] and [token hidden]');
  assert.match(outcome.banner, /SIGN IN NOW/);
  assert.match(outcome.banner, /https:\/\/login\.microsoft\.com\/device/);
  assert.match(outcome.banner, /ABCD1234/);
  assert.match(outcome.expired[0], /has expired\. Run this cell again.*multi-factor, passkey or Windows Hello/);
  assert.equal(outcome.expired[1], outcome.expired[0]);
  assert.equal(outcome.expired[2], null, 'a policy refusal is not called an expired code');
});

test('a command is run with its output shown as it arrives, a failure stops with the end of its own output, and a command can be stopped', withPython, () => {
  const outcome = inNotebook(`
import io
from contextlib import redirect_stdout
shown = io.StringIO()
with redirect_stdout(shown):
    done = run([sys.executable, "-c", "print('one'); print('Bearer ' + 'y' * 30); print('three')"], "a good command", show=False)
    failed = None
    try:
        run([sys.executable, "-c", "import sys; print('about to fail'); print('the reason'); sys.exit(3)"], "a bad command", show=False)
    except StepFailed as error:
        failed = str(error)
    tolerated = run([sys.executable, "-c", "import sys; sys.exit(4)"], "a tolerated failure", check=False, show=False)
    stopped = run([sys.executable, "-u", "-c", "import time; print('ready', flush=True); time.sleep(60)"], "a stopped command", on_line=lambda line: line == "ready", show=False)
    timed_out = None
    try:
        run([sys.executable, "-c", "import time; time.sleep(60)"], "a slow command", timeout=2, show=False)
    except StepFailed as error:
        timed_out = str(error)
    missing = None
    try:
        run(["no-such-program-anywhere"], "a missing program", show=False)
    except StepFailed as error:
        missing = str(error)
result = {"lines": done.lines, "code": done.code, "shown": shown.getvalue(), "failed": failed, "tolerated": tolerated.code, "stopped": [stopped.stopped, stopped.lines],
          "timed_out": timed_out, "missing": missing}
`);
  assert.deepEqual(outcome.lines, ['one', 'Bearer [token hidden]', 'three']);
  assert.equal(outcome.code, 0);
  assert.equal(outcome.shown.split('\n').filter(Boolean)[0], 'one', 'the output was shown');
  assert.match(outcome.failed, /^a bad command stopped with exit code 3\. The end of its output:\nabout to fail\nthe reason$/);
  assert.equal(outcome.tolerated, 4);
  assert.deepEqual(outcome.stopped, [true, ['ready']]);
  assert.match(outcome.timed_out, /did not finish within 2 seconds/);
  assert.match(outcome.missing, /no-such-program-anywhere was not found/);
});

test('a rerun keeps the project folder and its deployment state for the same commit, and carries the state over to a new commit', withPython, () => {
  const outcome = inNotebook(`
import tempfile, zipfile
folder = Path(tempfile.mkdtemp())
WORK = folder
REPO_DIR = folder / "repo"

def make_zip(commit, extra):
    archive = folder / f"{commit}.zip"
    with zipfile.ZipFile(archive, "w") as bundle:
        bundle.writestr(f"owner-repo-{commit}/scripts/deploy.mjs", "// deploy")
        bundle.writestr(f"owner-repo-{commit}/{extra}", "x")
    return archive

first = unpack_repo(make_zip("abc1234", "first.txt"))
state = REPO_DIR / "infra" / ".deployment" / "env" / "state.json"
state.parent.mkdir(parents=True)
state.write_text('{"kept": true}')
(REPO_DIR / "rayfin-app").mkdir()
(REPO_DIR / "rayfin-app" / "installed.txt").write_text("dependencies")
same = unpack_repo(make_zip("abc1234", "first.txt"))
after_same = [state.exists(), (REPO_DIR / "rayfin-app" / "installed.txt").exists()]
newer = unpack_repo(make_zip("def5678", "second.txt"))
result = {"first": first, "same": same, "after_same": after_same, "newer": newer, "state": state.read_text(), "old_file": (REPO_DIR / "first.txt").exists(),
          "new_file": (REPO_DIR / "second.txt").exists(), "deploy": (REPO_DIR / "scripts" / "deploy.mjs").is_file(), "staging_left": (folder / "repo-new").exists(),
          "marker": (REPO_DIR / ".smc-commit").read_text().strip()}
`);
  assert.deepEqual(outcome.first, ['abc1234', false]);
  assert.deepEqual(outcome.same, ['abc1234', true], 'the same commit is not unpacked again');
  assert.deepEqual(outcome.after_same, [true, true], 'its state and its installed dependencies are still there');
  assert.deepEqual(outcome.newer, ['def5678', false]);
  assert.equal(outcome.state, '{"kept": true}', 'the state of the deployment is carried over to the new commit');
  assert.equal(outcome.old_file, false, 'a file that the new commit no longer has is gone');
  assert.deepEqual([outcome.new_file, outcome.deploy, outcome.staging_left, outcome.marker], [true, true, false, 'def5678']);
});

test('a folder that Windows refuses to replace for a moment (a scan holding what was just unpacked) is replaced on a later try, and the error is given after the last one', withPython, () => {
  const outcome = inNotebook(`
import tempfile
folder = Path(tempfile.mkdtemp())
slept = []
time = SimpleNamespace(sleep=lambda seconds: slept.append(seconds))

class Refuses:
    def __init__(self, times):
        self.times, self.calls = times, 0
    def replace(self, target):
        self.calls += 1
        if self.calls <= self.times:
            raise PermissionError(13, "Access is denied")
        Path(target).mkdir()

target = folder / "repo"
target.mkdir()
(target / "old.txt").write_text("old")
later = Refuses(3)
replace_folder(later, target)
after = {"calls": later.calls, "slept": list(slept), "old_gone": not (target / "old.txt").exists(), "there": target.is_dir()}

slept.clear()
never = Refuses(99)
try:
    replace_folder(never, folder / "other")
    error = None
except PermissionError as refused:
    error = str(refused)
result = {"after": after, "calls": never.calls, "slept": len(slept), "error": error}
`);
  assert.deepEqual(outcome.after, { calls: 4, slept: [0.5, 1, 1.5], old_gone: true, there: true });
  assert.equal(outcome.calls, 8, 'it gives up after eight tries');
  assert.equal(outcome.slept, 7, 'and does not wait after the last one');
  assert.match(outcome.error, /Access is denied/);
});

test('a zip that was uploaded is found as a path or by its name in the Resources of the notebook, is used as the project, and a missing one is explained', withPython, () => {
  const outcome = inNotebook(`
import tempfile
folder = Path(tempfile.mkdtemp())
resources = folder / "resources"
(resources / "builtin").mkdir(parents=True)
(resources / "builtin" / "project.zip").write_bytes(b"the zip")
(folder / "lake.zip").write_bytes(b"the zip")
WORK = folder
looked = ["builtin/project.zip", "./builtin/project.zip", "builtin/other.zip", "/builtin/project.zip", str(folder / "lake.zip")]
outside = [str(local_zip(text)) if local_zip(text) else None for text in looked]
notebookutils = SimpleNamespace(nbResPath=str(resources))
inside = [Path(str(local_zip(text))).name if local_zip(text) else None for text in looked]
defaults = {name: globals()[name] for name in PARAMETER_NAMES}
accepted = read_parameters({**defaults, "source_zip": "./builtin/project.zip"})["source_zip"]
try:
    read_parameters({**defaults, "source_zip": "builtin/missing.zip"})
    refused = None
except ValueError as error:
    refused = str(error)
copied = folder / "copied.zip"
origin = fetch_repo_zip({**defaults, "source_zip": "builtin/project.zip"}, copied)
try:
    fetch_repo_zip({**defaults, "source_zip": "builtin/missing.zip"}, folder / "never.zip")
    missing = None
except FileNotFoundError as error:
    missing = str(error)
result = {"outside": outside, "inside": inside, "accepted": accepted, "refused": refused, "origin": origin, "copied": copied.read_bytes().decode(), "missing": missing}
`);
  assert.deepEqual(outcome.outside.map((value) => value !== null), [false, false, false, false, true], 'outside Fabric only a path that exists is found');
  assert.deepEqual(outcome.inside, ['project.zip', 'project.zip', null, null, 'lake.zip'], 'in Fabric a relative name is also looked for in the Resources, a name that is not there and a rooted path that does not exist are not');
  assert.equal(outcome.accepted, './builtin/project.zip');
  assert.match(outcome.refused, /^Fix the parameters cell:\n- source_zip is not a zip that this session can see[^]*Resources of this notebook[^]*builtin\/<name>\.zip[^]*\/lakehouse\/default\/Files\/<name>\.zip/);
  assert.deepEqual([outcome.origin, outcome.copied], ['the zip project.zip of this session', 'the zip']);
  assert.match(outcome.missing, /not a file of this session: upload the zip to the Resources of this notebook and give builtin\/<name>\.zip/);
});

test('a private repository is pointed to the zip, which needs no token, and a zip that GitHub names after its branch is told apart by its content so that a rerun keeps what was installed', withPython, () => {
  const outcome = inNotebook(`
import tempfile, zipfile
folder = Path(tempfile.mkdtemp())
WORK = folder
REPO_DIR = folder / "repo"
p = {"repo": "owner/repo", "ref": "main"}

def branch_zip(name, content):
    archive = folder / name
    with zipfile.ZipFile(archive, "w") as bundle:
        bundle.writestr("semantic-model-checklist-rayfin-foundry-main/scripts/deploy.mjs", content)
    return archive

first_zip = branch_zip("first.zip", "// one")
first = unpack_repo(first_zip)
(REPO_DIR / "rayfin-app").mkdir()
(REPO_DIR / "rayfin-app" / "installed.txt").write_text("dependencies")
same = unpack_repo(first_zip)
kept = (REPO_DIR / "rayfin-app" / "installed.txt").exists()
other = unpack_repo(branch_zip("other.zip", "// two"))
result = {"not_found": github_refusal(404, p), "limited": github_refusal(429, p), "refused_token": github_refusal(401, p), "first": first, "same": same, "kept": kept,
          "other": other, "replaced": (REPO_DIR / "scripts" / "deploy.mjs").read_text(), "gone": (REPO_DIR / "rayfin-app").exists()}
`);
  for (const key of ['not_found', 'limited']) assert.match(outcome[key], /source_zip to builtin\/<name>\.zip/, key);
  assert.match(outcome.not_found, /Code, Download ZIP/);
  assert.match(outcome.refused_token, /github_token_secret/);
  assert.match(outcome.first[0], /^zip-[0-9a-f]{10}$/);
  assert.deepEqual([outcome.first[1], outcome.same, outcome.kept], [false, [outcome.first[0], true], true], 'the same zip is not unpacked again, and what was installed is kept');
  assert.notEqual(outcome.other[0], outcome.first[0]);
  assert.deepEqual([outcome.other[1], outcome.replaced, outcome.gone], [false, '// two', false], 'another zip replaces the project');
});

test('the closing text names what the deployment script reported and where the state is, and never shows the secret that the state file holds', withPython, () => {
  const secret = 'SECRET-VALUE-THAT-MUST-NOT-APPEAR';
  const outcome = inNotebook(`
import json, tempfile
REPO_DIR = Path(tempfile.mkdtemp())
state = REPO_DIR / "infra" / ".deployment" / "contoso" / "state.json"
state.parent.mkdir(parents=True)
state.write_text(json.dumps({"servicePrincipal": {"tenantId": "tenant-1", "clientId": "app-1", "clientSecret": "${secret}"},
                             "userSignIn": {"clientId": "signin-1"}, "azure": {"resourceGroupName": "rg-contoso-foundry"}, "modelWrites": "disabled",
                             "rayfin": {"portalUrl": "https://app.fabric.microsoft.com/groups/ws/apps/item", "workspaceId": "ws"}}))
p = read_parameters({**{name: globals()[name] for name in PARAMETER_NAMES}, "mode": "deploy", "subscription_id": "${GUID}", "environment": "contoso"})
output = ["step 2 started", "Done. Open the app in Fabric:", "https://app.fabric.microsoft.com/groups/ws/apps/item", "User sign-in", "  consent: https://login.microsoftonline.com/x"]
deployed = summary_lines(p, state_facts("contoso"), output)
checked = summary_lines({**p, "mode": "check"}, {}, [])
updated = summary_lines({**p, "mode": "update-agents"}, {}, [])
result = {"deployed": deployed, "checked": checked, "updated": updated, "facts": state_facts("contoso"), "none": state_facts("absent")}
`);
  const text = outcome.deployed.join('\n');
  assert.ok(!text.includes(secret) && !JSON.stringify(outcome.facts).includes(secret), 'the secret of the state file is not shown');
  assert.match(text, /App address: +https:\/\/app\.fabric\.microsoft\.com\/groups\/ws\/apps\/item/);
  assert.match(text, /adminconsent\?client_id=signin-1/);
  assert.ok(outcome.deployed.includes('Done. Open the app in Fabric:') && !outcome.deployed.includes('step 2 started'), 'the report of the script is copied from its "Done." line');
  assert.match(text, /state\.json/);
  assert.match(text, /node scripts\/teardown\.mjs --environment contoso --yes/);
  assert.match(text, /not run by this notebook/);
  assert.match(outcome.checked.join('\n'), /nothing was created/);
  assert.match(outcome.updated.join('\n'), /Skills and agents/);
  assert.deepEqual(outcome.none, {});
});

test('the self-test shows its report, and the way it ends is the verdict: an exit with the report in Fabric when everything passed, an error with the report otherwise', withPython, () => {
  const outcome = inNotebook(`
import io
from contextlib import redirect_stdout
RESULTS.clear()
TIMINGS.clear()
RESULTS.extend([{"step": "node", "ok": True, "detail": "Node.js v24.1.0 (downloaded)", "seconds": 3.2}, {"step": "azd", "ok": False, "detail": "RuntimeError: x", "seconds": None}])

class Exited(BaseException):
    pass

class Notebook:
    exits = []

    def exit(self, value):
        self.exits.append(value)
        raise Exited()

class Utils:
    notebook = Notebook()

def ending():
    try:
        finish_selftest({"mode": "selftest"})
    except Exited:
        return "exit"
    except RuntimeError as error:
        return str(error)

shown = io.StringIO()
with redirect_stdout(shown):
    notebook_utils = lambda: None
    outside_with_problem = ending()
    notebook_utils = lambda: Utils()
    inside_with_problem = ending()
    RESULTS[1]["ok"] = True
    inside_passed = ending()
    notebook_utils = lambda: None
    outside_passed = ending()
result = {"outside_with_problem": outside_with_problem, "inside_with_problem": inside_with_problem, "inside_passed": inside_passed, "outside_passed": outside_passed,
          "exits": Utils.notebook.exits, "shown": shown.getvalue()}
`);
  assert.match(outcome.outside_with_problem, /^SELFTEST FOUND 1 PROBLEM\(S\) after \d+ s\nruntime: Python 3[^\n]*\nnotebookutils: absent\nok node: Node\.js v24\.1\.0 \(downloaded\) \[3\.2 s\]\nFAILED azd: RuntimeError: x$/);
  assert.match(outcome.inside_with_problem, /^SELFTEST FOUND 1 PROBLEM\(S\)[^]*notebookutils: present/, 'a problem fails the job even in Fabric');
  assert.equal(outcome.inside_passed, 'exit', 'a pass in Fabric ends the run with the report');
  assert.equal(outcome.exits.length, 1);
  assert.ok(outcome.exits[0].startsWith('SELFTEST PASSED') && outcome.exits[0].includes('ok azd: RuntimeError: x'));
  assert.match(outcome.outside_passed, /^SELFTEST PASSED/, 'outside Fabric there is no run to end, so the report is the message of an error');
  assert.ok(outcome.shown.includes('FAILED azd: RuntimeError: x'), 'the report is shown in the output as well');
});

test('the parameters are shown without anything that is a secret: a download address loses its query part, a Key Vault address is shown as the name of its secret', withPython, () => {
  const shown = inNotebook(`
import io
from contextlib import redirect_stdout
values = {name: globals()[name] for name in PARAMETER_NAMES}
values.update({"source_zip": "https://codeload.github.com/o/r/legacy.zip/refs/heads/main?token=SECRETTOKEN123", "github_token_secret": "https://myvault.vault.azure.net/secrets/gh-token"})
shown = io.StringIO()
with redirect_stdout(shown):
    show_parameters(read_parameters(values))
result = shown.getvalue()
`);
  assert.ok(!shown.includes('SECRETTOKEN123') && !shown.includes('token='), 'the query part of the address is not shown');
  assert.match(shown, /source_zip +https:\/\/codeload\.github\.com\/o\/r\/legacy\.zip\/refs\/heads\/main/);
  assert.match(shown, /github_token_secret +the Key Vault secret gh-token/);
  assert.ok(!shown.includes('myvault'), 'the vault is not shown');
});

// A usage text in the shape of the demo-models script's own, which names --capacity "<name>", and the text of an older version that only has --capacity-id.
const NEW_USAGE = [
  'Usage: node scripts/demo-models.mjs [options]',
  '',
  'Builds "Model One" and "Model Two" (same synthetic data) in a Fabric workspace, refreshes them and verifies them.',
  '',
  '  --workspace-name "<name>"  The workspace to use (default "Default Workspace"). Only this workspace is written to.',
  '  --capacity-id <guid>       The capacity of a new workspace, by id.',
  '  --capacity "<name>"        The same, by display name.',
  '  --models <list>            Which models to build.',
].join('\n');
const OLD_USAGE = NEW_USAGE.replace('  --capacity "<name>"        The same, by display name.\n', '');

test('the demo step passes --capacity and --workspace-name only when they are set and the script names them, and says what it is about to build', withPython, () => {
  const outcome = inNotebook(`
import io, tempfile
from contextlib import redirect_stdout
defaults = {name: globals()[name] for name in PARAMETER_NAMES}
account_json = lambda: {"user": {"name": "me@contoso.com"}}

def script(usage):
    """A repository folder whose demo script prints the usage text for --help (or fails when there is none) and otherwise prints its own arguments."""
    folder = Path(tempfile.mkdtemp())
    (folder / "scripts").mkdir()
    body = "const argv = process.argv.slice(2);\\n"
    if usage is None:
        body += "if (argv.includes('--help')) { console.error('Unknown option: --help'); process.exit(1); }\\n"
    else:
        body += "if (argv.includes('--help')) { console.log(" + json.dumps(usage) + "); process.exit(0); }\\n"
    body += "console.log('ARGV:' + JSON.stringify(argv));\\n"
    (folder / "scripts" / "demo-models.mjs").write_text(body)
    return folder

def demo(folder, **changes):
    global REPO_DIR
    REPO_DIR = folder
    p = read_parameters({**defaults, "mode": "deploy", "subscription_id": "${GUID}", "build_demo_models": True, **changes})
    shown = io.StringIO()
    with redirect_stdout(shown):
        do_demo_models(p)
    text = shown.getvalue()
    arguments = [json.loads(line[len("ARGV:"):]) for line in text.splitlines() if line.startswith("ARGV:")]
    return {"argv": arguments[0] if arguments else None, "text": text}

NEW, OLD = ${JSON.stringify(NEW_USAGE)}, ${JSON.stringify(OLD_USAGE)}
named = {"fabric_capacity_name": "My Capacity", "demo_workspace_name": "My Aurora demo"}
result = {
    "named": demo(script(NEW), **named),
    "blank": demo(script(NEW)),
    "old": demo(script(OLD), **named),
    "unreadable": demo(script(None), **named),
    "missing": demo(Path(tempfile.mkdtemp()), **named),
    "in_help": [option_in_help(NEW, "--capacity"), option_in_help(OLD, "--capacity"), option_in_help(OLD, "--capacity-id"), option_in_help(NEW, "--workspace-name"),
                option_in_help("", "--capacity")],
}
`);
  const { named, blank, old, unreadable, missing } = outcome;
  assert.deepEqual(outcome.in_help, [true, false, true, true, false], '--capacity is not found inside --capacity-id');

  assert.deepEqual(named.argv, ['--capacity', 'My Capacity', '--workspace-name', 'My Aurora demo']);
  assert.match(named.text, /builds the semantic models "Model One" and "Model Two" in the Fabric workspace "My Aurora demo", refreshes them and checks them\./);
  assert.match(named.text, /created by the account signed in now \(me@contoso\.com\), which becomes its Admin; nobody else is added/);
  assert.match(named.text, /Capacity: "My Capacity" \(fabric_capacity_name, the capacity of the deployment\) is given with --capacity/);

  assert.deepEqual(blank.argv, [], 'nothing is passed when nothing is set');
  assert.match(blank.text, /in the Fabric workspace "Default Workspace" \(the default name of the script\)/);
  assert.match(blank.text, /fabric_capacity_name is blank and the capacity of the deployment could not be read, so none is named/);

  assert.deepEqual(old.argv, ['--workspace-name', 'My Aurora demo'], 'an older script that has no --capacity option is run without it');
  assert.match(old.text, /does not mention --capacity[^]*fabric_capacity_name was not passed to it/);

  assert.deepEqual(unreadable.argv, [], 'a script whose usage text cannot be read is run without options');
  assert.match(unreadable.text, /does not mention --capacity[^]*does not mention --workspace-name/);
  assert.match(unreadable.text, /the Fabric workspace that the script names by default/);

  assert.equal(missing.argv, null);
  assert.match(missing.text, /^scripts\/demo-models\.mjs is not in aantonellims\/semantic-model-checklist-rayfin-foundry at main, so there are no demo models to build\. Nothing was done\.$/m);
});

test('the flags that the notebook passes to the demo-models script are the ones its real usage text names and its real parser accepts', withPythonAndDemoScript, async () => {
  const usage = spawnSync(process.execPath, [demoScript, '--help'], { cwd: join(dirname(demoScript), '..'), encoding: 'utf8', timeout: 60_000 });
  assert.equal(usage.status, 0, usage.stderr);
  const { DEFAULT_WORKSPACE_NAME, parseDemoArgs } = await import(pathToFileURL(demoScript).href);
  const outcome = inNotebook(`
defaults = {name: globals()[name] for name in PARAMETER_NAMES}
usage = ${JSON.stringify(usage.stdout)}
named = read_parameters({**defaults, "fabric_capacity_name": "My Capacity", "demo_workspace_name": "My Aurora demo"})
blank = read_parameters(defaults)
named_command, named_notes = demo_command(named, usage)
blank_command, blank_notes = demo_command(blank, usage)
deployed_command, deployed_notes = demo_command(blank, usage, ("${GUID}", "Team F64"))
result = {"named": named_command, "named_notes": named_notes, "blank": blank_command, "blank_notes": blank_notes, "deployed": deployed_command, "deployed_notes": deployed_notes,
          "named_plan": demo_plan_lines(named, usage, "me@contoso.com", named_notes), "blank_plan": demo_plan_lines(blank, usage, "me@contoso.com", blank_notes),
          "in_help": [option_in_help(usage, "--capacity"), option_in_help(usage, "--workspace-name")]}
`);
  assert.deepEqual(outcome.in_help, [true, true], `the real usage text names --capacity and --workspace-name (${demoScript})`);
  assert.deepEqual(outcome.named.slice(0, 2), ['node', 'scripts/demo-models.mjs']);
  const named = parseDemoArgs(outcome.named.slice(2));
  assert.deepEqual([named.capacityName, named.capacityId, named.workspaceName], ['My Capacity', undefined, 'My Aurora demo'], 'the real parser reads what the notebook passes');
  assert.deepEqual(outcome.named_notes.filter((note) => /does not mention/.test(note)), [], 'nothing is left out for the real script');
  assert.equal(outcome.blank.length, 2, 'nothing is passed when nothing is set');
  const blank = parseDemoArgs(outcome.blank.slice(2));
  assert.deepEqual([blank.capacityName, blank.capacityId, blank.workspaceName], [undefined, undefined, DEFAULT_WORKSPACE_NAME]);
  const deployed = parseDemoArgs(outcome.deployed.slice(2));
  assert.deepEqual([deployed.capacityId, deployed.capacityName], [GUID, undefined], 'the capacity of the deployment is passed as --capacity-id, which the real parser reads');
  assert.deepEqual(outcome.deployed_notes.filter((note) => /does not mention/.test(note)), [], 'nothing is left out for the real script');
  assert.ok(outcome.blank_plan[0].includes(`"${DEFAULT_WORKSPACE_NAME}"`), 'the default workspace is read from the real usage text');
  assert.ok(!/the two Aurora Retail demo models/.test(outcome.blank_plan[0]), 'the model names are read from the real usage text, not guessed');
  assert.ok(outcome.named_plan[0].includes('"My Aurora demo"') && outcome.named_plan[1].includes('becomes its Admin'));
});

test('the demo workspace goes on the capacity of the deployment when none is named, and a failed demo step leaves the summary that gives the address of the app', withPython, () => {
  const outcome = inNotebook(`
import io, tempfile
from contextlib import redirect_stdout
defaults = {name: globals()[name] for name in PARAMETER_NAMES}
account_json = lambda: {"user": {"name": "me@contoso.com"}}
CALLS = []

def fake_probe(name, args, timeout=120):
    """What the Azure CLI answers to the two reads of the capacity: the workspace of the deployment, and the capacities that the account can see."""
    CALLS.append(list(args))
    url = args[-1]
    if url.endswith("/v1/workspaces/ws-1"):
        return json.dumps({"id": "ws-1", "capacityId": "1111-aaaa"})
    if url.endswith("/v1/capacities"):
        return json.dumps({"value": [{"id": "9999-ppu", "displayName": "Premium Per User - Reserved"}, {"id": "1111-AAAA", "displayName": "Team F64"}]})
    return ""

probe = fake_probe

def project(usage, body):
    """A repository folder whose demo script runs body after --help, with the state that step 2 records for the environment contoso."""
    folder = Path(tempfile.mkdtemp())
    (folder / "scripts").mkdir()
    script = "const argv = process.argv.slice(2);\\nif (argv.includes('--help')) { console.log(" + json.dumps(usage) + "); process.exit(0); }\\n" + body + "\\n"
    (folder / "scripts" / "demo-models.mjs").write_text(script)
    state = folder / "infra" / ".deployment" / "contoso" / "state.json"
    state.parent.mkdir(parents=True)
    state.write_text(json.dumps({"rayfin": {"portalUrl": "https://app.fabric.microsoft.com/groups/ws-1/apps/item", "workspaceId": "ws-1"}}))
    return folder

PRINT_ARGV = "console.log('ARGV:' + JSON.stringify(argv));"
FAIL = "console.log('2 of the 7 capacities that this account can see are Active, so the script cannot choose'); process.exit(1);"

def demo(folder, **changes):
    global REPO_DIR
    REPO_DIR = folder
    CALLS.clear()
    p = read_parameters({**defaults, "mode": "deploy", "subscription_id": "${GUID}", "environment": "contoso", "build_demo_models": True, **changes})
    shown = io.StringIO()
    with redirect_stdout(shown):
        failure = try_demo_models(p)
    text = shown.getvalue()
    arguments = [json.loads(line[len("ARGV:"):]) for line in text.splitlines() if line.startswith("ARGV:")]
    return {"argv": arguments[0] if arguments else None, "text": text, "failure": failure, "reads": len(CALLS), "p": p}

NEW = ${JSON.stringify(NEW_USAGE)}
NO_ID = NEW.replace("  --capacity-id <guid>       The capacity of a new workspace, by id.\\n", "")
blank = demo(project(NEW, PRINT_ARGV))
named = demo(project(NEW, PRINT_ARGV), fabric_capacity_name="My Capacity")
no_id = demo(project(NO_ID, PRINT_ARGV))
probe = lambda *args, **kwargs: ""
unread = demo(project(NEW, PRINT_ARGV))
probe = fake_probe
failed = demo(project(NEW, FAIL))
facts = state_facts("contoso")
output = ["step 2 started", "Done. Open the app in Fabric:", "https://app.fabric.microsoft.com/groups/ws-1/apps/item"]
result = {"blank": {k: v for k, v in blank.items() if k != "p"}, "named": {k: v for k, v in named.items() if k != "p"}, "no_id": {k: v for k, v in no_id.items() if k != "p"},
          "unread": {k: v for k, v in unread.items() if k != "p"}, "failed": {k: v for k, v in failed.items() if k != "p"},
          "with_failure": summary_lines(failed["p"], facts, output, failed["failure"]), "without": summary_lines(blank["p"], facts, output, blank["failure"])}
`);
  const { blank, named, no_id: noId, unread, failed } = outcome;

  assert.deepEqual(blank.argv, ['--capacity-id', '1111-aaaa'], 'the demo workspace is created on the capacity that the workspace of the deployment is on');
  assert.equal(blank.reads, 2, 'two reads: the workspace, then the capacities, for the name');
  assert.match(blank.text, /Capacity: the workspace of the deployment is on "Team F64" \(1111-aaaa\), so the demo workspace is created there \(--capacity-id\)/);
  assert.equal(blank.failure, '');

  assert.deepEqual(named.argv, ['--capacity', 'My Capacity'], 'a capacity that is named wins');
  assert.equal(named.reads, 0, 'and nothing is read from Fabric then');

  assert.deepEqual(noId.argv, [], 'a script that does not name --capacity-id is not given it');
  assert.match(noId.text, /the capacity of the deployment could not be read, so none is named[^]*a Premium Per User capacity counts/);

  assert.deepEqual(unread.argv, [], 'when the capacity of the deployment cannot be read, the script chooses as before');
  assert.match(unread.text, /fabric_capacity_name is blank and the capacity of the deployment could not be read/);

  assert.ok(failed.failure.startsWith('scripts/demo-models.mjs stopped with exit code 1.'), failed.failure);
  assert.match(failed.text, /\[WARNING\] The demo models were not built: scripts\/demo-models\.mjs stopped with exit code 1\./);
  assert.match(failed.text, /The deployment itself is complete/);

  const lines = outcome.with_failure.join('\n');
  assert.match(lines, /App address: +https:\/\/app\.fabric\.microsoft\.com\/groups\/ws-1\/apps\/item/, 'the summary still gives the address of the app');
  assert.match(lines, /Demo models: NOT built\. The deployment above is complete and the app works without them/);
  assert.match(lines, /do_demo_models\(p\)/);
  assert.ok(!outcome.without.join('\n').includes('NOT built'), 'a summary without a failure says nothing about the demo models');
});

test('the documentation names every parameter of the notebook', () => {
  const guide = read(join(root, 'docs', 'deploy-from-notebook.md'));
  const parameters = [...sourceOf(notebook.cells.find((cell) => cell.metadata.tags?.includes('parameters'))).matchAll(/^([a-z_]+) = /gm)].map((match) => match[1]);
  assert.ok(parameters.length >= 13, `found ${parameters.length} parameters`);
  for (const name of parameters) assert.ok(guide.includes(`\`${name}\``), `docs/deploy-from-notebook.md does not describe the parameter ${name}`);
  assert.ok(guide.includes('node scripts/build-deploy-notebook.mjs'), 'the guide says how the notebook is built');
});

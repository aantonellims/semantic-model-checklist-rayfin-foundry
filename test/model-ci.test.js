import test, { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as cli from '../scripts/model-ci.mjs';
import { fingerprintParts } from '../rayfin-app/packages/functions/src/core/fingerprint.js';
import { buildBundle, rewriteCliSource, rewriteCoreSource, sanitizeFolderName as bundleStem } from '../rayfin-app/packages/functions/src/core/bundle.js';
import {
  MODEL_ID, TOKEN, WORKSPACE_ID, createClock, createFakeFabric, json, makeParts, partText, startFakeFabricServer, storeAsFabricDoes,
} from '../rayfin-app/packages/functions/test/helpers/fakeFabric.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const { unzipSync } = createRequire(join(root, 'rayfin-app', 'packages', 'functions', 'package.json'))('fflate');
const scratch = mkdtempSync(join(tmpdir(), 'smc-model-ci-'));
process.on('exit', () => rmSync(scratch, { recursive: true, force: true }));
let counter = 0;
const fresh = (name) => { const dir = join(scratch, `${name}-${++counter}`); mkdirSync(dir, { recursive: true }); return dir; };
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// A model, a folder, a Fabric that holds it, and a way to run the tool against them

const LIVE = {
  '.platform': '{"metadata":{"type":"SemanticModel","displayName":"Sales"},"config":{"version":"2.0","logicalId":"00000000-0000-0000-0000-000000000000"}}\n',
  'definition.pbism': '{"version":"4.2"}\n',
  'definition/database.tmdl': 'database Sales\n\tcompatibilityLevel: 1604\n\n',
  'definition/model.tmdl': "model Model\n\tculture: en-US\n\nref table Sales\nref table 'Business Measures'\n\n",
  'definition/tables/Sales.tmdl': 'table Sales\n\n\tcolumn Amount\n\t\tdataType: decimal\n\t\tsourceColumn: Amount\n\n\tpartition Sales = m\n\t\tmode: import\n\n',
  'definition/tables/Business Measures.tmdl': "table 'Business Measures'\n\n\tmeasure 'Total Sales' = SUM ( Sales[Amount] )\n\t\tformatString: #,0\n\n",
  'Copilot/Instructions/instructions.md': 'Answer in English.\n',
};
const PROPOSED = {
  ...LIVE,
  'definition/tables/Sales.tmdl': LIVE['definition/tables/Sales.tmdl'].replace('\tcolumn Amount\n', '\t/// The sales amount in euro.\n\tcolumn Amount\n'),
  'definition/tables/Business Measures.tmdl': `${LIVE['definition/tables/Business Measures.tmdl']}\t/// Rows sold.\n\tmeasure 'Rows Sold' = COUNTROWS ( Sales )\n\n`,
};

function writeFolder(folder, files) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(folder, ...path.split('/'))), { recursive: true });
    writeFileSync(join(folder, ...path.split('/')), text);
  }
}

const sink = () => {
  let out = '';
  let err = '';
  return { stdout: { write: (chunk) => { out += chunk; return true; } }, stderr: { write: (chunk) => { err += chunk; return true; } }, out: () => out, err: () => err };
};

/** The list and the lookup of semantic models, which the stand-in of the apply core's tests does not have. */
function withCatalog(fake, models, { pageSize = 100, log = [] } = {}) {
  return async (url, init = {}) => {
    const target = new URL(url);
    const list = /^\/v1\/workspaces\/([^/]+)\/semanticModels$/.exec(target.pathname);
    const one = /^\/v1\/workspaces\/([^/]+)\/semanticModels\/([^/]+)$/.exec(target.pathname);
    if (!list && !one) return fake.fetch(url, init);
    log.push({ url: String(url), authorization: new Headers(init.headers ?? {}).get('authorization') });
    if (new Headers(init.headers ?? {}).get('authorization') !== `Bearer ${TOKEN}`) return json(401, { errorCode: 'Unauthorized' });
    const workspace = (list ?? one)[1];
    if (workspace !== WORKSPACE_ID) return json(404, { errorCode: 'WorkspaceNotFound' });
    if (one) {
      const found = models.find((model) => model.id === one[2]);
      return found ? json(200, { ...found, type: 'SemanticModel', workspaceId: workspace }) : json(404, { errorCode: 'ItemNotFound' });
    }
    const start = Number(target.searchParams.get('continuationToken') ?? 0);
    const page = models.slice(start, start + pageSize);
    return json(200, { value: page.map((model) => ({ ...model, type: 'SemanticModel', workspaceId: workspace })), ...(start + pageSize < models.length ? { continuationToken: String(start + pageSize) } : {}) });
  };
}

function makeWorld({ live = LIVE, folder = PROPOSED, fabric = {}, models, name = 'Sales', writeFolderFiles = true, folderName } = {}) {
  const dir = fresh('world');
  const folderPath = join(dir, folderName ?? `${name}.SemanticModel`);
  if (writeFolderFiles) writeFolder(folderPath, folder);
  const fake = createFakeFabric({ parts: makeParts(live), ...fabric });
  const clock = createClock();
  const catalogLog = [];
  const catalog = models ?? [{ id: MODEL_ID, displayName: 'Sales' }];
  const fetch = withCatalog(fake, catalog, { log: catalogLog, pageSize: fabric.pageSize ?? 100 });
  const commands = [];
  const run = async (args, extra = {}) => {
    const io = sink();
    const code = await cli.main(args, {
      env: { FABRIC_TOKEN: TOKEN, ...extra.env }, stdout: io.stdout, stderr: io.stderr, fetch: extra.fetch ?? fetch, now: extra.now ?? clock.now, sleep: extra.sleep ?? clock.sleep, cwd: dir, platform: 'linux',
      runCommand: extra.runCommand ?? (async (file, argv) => { commands.push([file, argv]); return { status: 1, stdout: '', stderr: '' }; }),
    });
    const parsed = args.includes('--json') && io.out().trim() ? JSON.parse(io.out()) : undefined;
    return { code, stdout: io.out(), stderr: io.err(), all: `${io.out()}\n${io.err()}`, json: parsed };
  };
  const base = ['--workspace', WORKSPACE_ID];
  return { dir, folder: folderPath, fake, clock, run, base, catalogLog, commands, backups: join(dir, 'smc-backups'), name };
}

const backupsOf = (world) => (existsSync(world.backups) ? readdirSync(world.backups).filter((entry) => !entry.endsWith('.json')).sort() : []);
const filesOf = (dir) => {
  const found = [];
  const walk = (current, prefix) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(join(current, entry.name), `${prefix}${entry.name}/`);
      else found.push(`${prefix}${entry.name}`);
    }
  };
  walk(dir, '');
  return found.sort();
};
const texts = (parts) => Object.fromEntries(parts.map((part) => [part.path, Buffer.from(part.payload, 'base64').toString('utf8')]));
const noToken = (...values) => { for (const value of values) assert.ok(!String(value).includes(TOKEN), 'the token must not appear'); };

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Arguments

describe('arguments', () => {
  const ws = ['--workspace', WORKSPACE_ID];
  it('reads every command with the options it takes, in both spellings of a value', () => {
    assert.deepEqual(cli.parseArgs(['backup', ...ws, '--model', 'Sales', '--out', 'b']), { command: 'backup', options: { workspace: WORKSPACE_ID, model: 'Sales', out: 'b' }, help: false });
    assert.deepEqual(cli.parseArgs(['verify', `--workspace=${WORKSPACE_ID}`, '--base-fingerprint', 'a'.repeat(64), '--json']).options, { workspace: WORKSPACE_ID, 'base-fingerprint': 'a'.repeat(64), json: true });
    assert.deepEqual(cli.parseArgs(['apply', ...ws, '--folder', 'F.SemanticModel', '--backup-dir', 'b', '--change-set', 'c.json', '--dry-run']).options, { workspace: WORKSPACE_ID, folder: 'F.SemanticModel', 'backup-dir': 'b', 'change-set': 'c.json', 'dry-run': true });
    assert.deepEqual(cli.parseArgs(['restore', ...ws, '--folder', 'x', '--model', 'id']).command, 'restore');
    assert.deepEqual(cli.parseArgs(['detect', '--source', 'src', '--from', 'abc1234', '--to', 'def5678']).options, { source: 'src', from: 'abc1234', to: 'def5678' });
    assert.deepEqual(cli.parseArgs(['apply', '--folder=a=b', ...ws]).options.folder, 'a=b', 'only the first = splits');
  });

  it('asks for --help before anything else, wherever it is', () => {
    for (const argv of [['--help'], ['-h'], ['apply', '--bogus', '--help'], ['nope', '-h'], ['apply', '--workspace', '--help']]) assert.equal(cli.parseArgs(argv).help, true, argv.join(' '));
  });

  const refused = [
    [[], /Say what to do/],
    [['bogus'], /Unknown command: bogus/],
    [['apply', 'extra'], /Unexpected argument: extra/],
    [['apply', '--nope'], /Unknown option: --nope/],
    [['apply', '--workspace'], /--workspace needs a value/],
    [['apply', '--workspace', '--json'], /--workspace needs a value/],
    [['apply', '--workspace='], /--workspace needs a value/],
    [['apply', '--workspace', '  '], /--workspace needs a value/],
    [['apply', '--workspace', 'a', '--workspace', 'b'], /given twice/],
    [['apply', '--json=1'], /takes no value/],
    [['backup', '--dry-run'], /--dry-run is not used by backup/],
    [['backup', '--folder', 'x', '--change-set', 'y'], /--change-set is not used by backup/],
    [['verify', '--dry-run'], /--dry-run is not used by verify/],
    [['verify', '--backup-dir', 'x'], /--backup-dir is not used by verify/],
    [['restore', '--base-fingerprint', 'x'], /--base-fingerprint is not used by restore/],
    [['detect', '--workspace', WORKSPACE_ID], /--workspace is not used by detect/],
  ];
  for (const [argv, message] of refused) it(`refuses: ${argv.join(' ') || '(nothing)'}`, () => assert.throws(() => cli.parseArgs(argv), message));

  it('prints the usage and exits 0 for --help, and a plain message with exit 1 for a mistake, never a stack trace', async () => {
    const help = sink();
    assert.equal(await cli.main(['--help'], { stdout: help.stdout, stderr: help.stderr }), 0);
    assert.equal(help.out(), cli.USAGE);
    for (const option of ['--workspace', '--model', '--folder', '--backup-dir', '--out', '--base-fingerprint', '--change-set', '--dry-run', '--json', '--source', '--from', '--to']) assert.ok(cli.USAGE.includes(option), option);
    for (const command of ['backup', 'verify', 'apply', 'restore', 'detect']) assert.match(cli.USAGE, new RegExp(`^  ${command} `, 'm'));
    const bad = sink();
    assert.equal(await cli.main(['apply', '--bogus'], { stdout: bad.stdout, stderr: bad.stderr }), 1);
    assert.equal(bad.out(), '');
    assert.match(bad.err(), /^Unknown option: --bogus\. See --help\.\n$/);
  });

  it('checks the ids and the fingerprint before it reads or signs in to anything', async () => {
    const world = makeWorld();
    const cases = [
      [['backup', '--workspace', 'not-a-guid', '--model', 'Sales'], /--workspace must be an id/],
      [['verify', ...world.base, '--folder', world.folder, '--base-fingerprint', 'abc'], /verify needs one thing to compare/],
      [['verify', ...world.base, '--base-fingerprint', 'XYZ'], /--base-fingerprint must be 64 hexadecimal characters/],
      [['verify', ...world.base], /verify needs one thing to compare/],
      [['apply', ...world.base], /apply needs the folder/],
      [['restore', ...world.base], /restore needs the folder/],
      [['backup', ...world.base], /Say which model/],
      [['apply', ...world.base, '--folder', world.folder, '--out', 'a', '--backup-dir', 'b'], /--out and --backup-dir are the same option/],
    ];
    for (const [argv, message] of cases) {
      let signedIn = false;
      const result = await world.run(argv, { runCommand: async () => { signedIn = true; return { status: 1 }; }, env: { FABRIC_TOKEN: '' } });
      assert.equal(result.code, 1, argv.join(' '));
      assert.match(result.stderr, message, argv.join(' '));
      if (!/--out and --backup-dir/.test(String(message))) assert.equal(signedIn, false, `${argv.join(' ')} must stop before it asks for a token`);
    }
    assert.equal(world.fake.calls.length, 0);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// The token

describe('the token', () => {
  const jwt = `eyJhbGciOiJSUzI1NiJ9.${'x'.repeat(40)}.${'y'.repeat(40)}`;
  it('comes from FABRIC_TOKEN when it is set, without a Bearer prefix and without spaces around it', async () => {
    let asked = false;
    const runCommand = async () => { asked = true; return { status: 1 }; };
    assert.equal(await cli.getToken({ env: { FABRIC_TOKEN: jwt }, runCommand }), jwt);
    assert.equal(await cli.getToken({ env: { FABRIC_TOKEN: `  Bearer ${jwt}\n` }, runCommand }), jwt);
    assert.equal(asked, false);
  });

  it('is refused when FABRIC_TOKEN is set to something that cannot be a token (spaces, line breaks, quotes, too short, too long)', async () => {
    for (const bad of ['short', `${jwt} extra`, `${jwt}\nX-Injected: 1`, `"${jwt}"`, 'a'.repeat(9000), '   ', `${jwt};rm`]) {
      await assert.rejects(() => cli.getToken({ env: { FABRIC_TOKEN: bad }, runCommand: async () => ({ status: 1 }) }), /FABRIC_TOKEN does not look like an access token/, JSON.stringify(bad.slice(0, 20)));
    }
  });

  it('is asked of the Azure CLI when there is no FABRIC_TOKEN: always for the same resource, with arguments that carry nothing from outside', async () => {
    const seen = [];
    const runCommand = async (file, args, options) => { seen.push({ file, args, options }); return { status: 0, stdout: `${jwt}\n`, stderr: '' }; };
    for (const env of [{}, { FABRIC_TOKEN: '' }]) assert.equal(await cli.getToken({ env, runCommand, platform: 'linux' }), jwt);
    assert.equal(seen[0].file, 'az');
    assert.deepEqual(seen[0].args, ['account', 'get-access-token', '--resource', 'https://api.fabric.microsoft.com', '--query', 'accessToken', '-o', 'tsv']);
    seen.length = 0;
    await cli.getToken({ env: {}, runCommand, platform: 'win32' });
    assert.equal(seen[0].file, 'cmd.exe');
    assert.deepEqual(seen[0].args.slice(0, 3), ['/c', 'az', 'account']);
    assert.ok(seen[0].args.every((arg) => /^[\w/.:-]+$/.test(arg)), 'constant words only');
  });

  it('is reported in plain words when the Azure CLI is missing, fails or answers with something else, and none of its output is shown', async () => {
    const attempt = (result) => cli.getToken({ env: {}, runCommand: async () => result, platform: 'linux' });
    await assert.rejects(() => attempt({ status: null, error: Object.assign(new Error('spawn az ENOENT'), { code: 'ENOENT' }) }), /Azure CLI \(az\) is not installed/);
    for (const result of [{ status: 1, stdout: '', stderr: `ERROR: AADSTS70043 token ${jwt}` }, { status: 0, stdout: 'not a token at all, with spaces', stderr: '' }, { status: 0, stdout: '', stderr: '' }, { status: null, error: new Error('timeout'), stdout: '', stderr: '' }]) {
      const error = await attempt(result).then(() => assert.fail('must fail'), (failure) => failure);
      assert.match(error.message, /^Could not get a token from the Azure CLI\. Run az login/);
      assert.ok(!error.message.includes('AADSTS') && !error.message.includes(jwt));
    }
  });

  it('runs a program without a shell, collects what it prints, and reports a program that is missing or too slow', async () => {
    const ok = await cli.runProgram(process.execPath, ['-e', 'process.stdout.write("a b"); process.stderr.write("c")']);
    assert.deepEqual([ok.status, ok.stdout, ok.stderr], [0, 'a b', 'c']);
    const viaShell = await cli.runProgram(process.execPath, ['-e', 'process.stdout.write(process.argv[1])', '$(echo injected); echo "x"']);
    assert.equal(viaShell.stdout, '$(echo injected); echo "x"', 'an argument is never interpreted');
    const missing = await cli.runProgram('definitely-not-a-program-smc', []);
    assert.equal(missing.error.code, 'ENOENT');
    const slow = await cli.runProgram(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { timeoutMs: 300 });
    assert.equal(slow.status, null);
    assert.equal(slow.error.code, 'ETIMEDOUT');
  });

  it('never appears in anything the tool prints, writes or runs: not in the report, the JSON, the backups, the journal or a command line', async () => {
    const world = makeWorld();
    const runCommand = async (file, argv) => { world.commands.push([file, argv]); return { status: 0, stdout: 'x', stderr: '' }; };
    const jsonRun = await world.run(['apply', ...world.base, '--folder', world.folder, '--json'], { runCommand });
    assert.equal(jsonRun.code, 0, jsonRun.all);
    const human = await makeWorld().run(['verify', ...world.base, '--folder', world.folder]);
    noToken(jsonRun.all, human.all, JSON.stringify(world.commands));
    for (const file of filesOf(world.dir)) noToken(readFileSync(join(world.dir, file), 'utf8'));
    // Fabric answers with the token inside an error message: it is scrubbed on the way out.
    const leaky = makeWorld({ fabric: {} });
    leaky.fake.inject('getDefinition', () => json(400, { errorCode: 'Bad', message: `the token ${TOKEN} was refused`, 'x-extra': TOKEN }), { times: 5 });
    const leak = await leaky.run(['verify', ...leaky.base, '--folder', leaky.folder]);
    assert.equal(leak.code, 1);
    noToken(leak.all);
  });

  it('is sent only to Fabric: the base URL must be a Fabric host (or this computer, for tests), never anything else', () => {
    assert.equal(cli.resolveBaseUrl({}), 'https://api.fabric.microsoft.com/v1');
    assert.equal(cli.resolveBaseUrl({ FABRIC_BASE_URL: '' }), 'https://api.fabric.microsoft.com/v1');
    assert.equal(cli.resolveBaseUrl({ FABRIC_BASE_URL: 'https://api.fabric.microsoft.com/v1/' }), 'https://api.fabric.microsoft.com/v1');
    assert.equal(cli.resolveBaseUrl({ FABRIC_BASE_URL: 'https://x.fabric.microsoft.com/v1' }), 'https://x.fabric.microsoft.com/v1');
    assert.equal(cli.resolveBaseUrl({ FABRIC_BASE_URL: 'http://127.0.0.1:8123/v1' }), 'http://127.0.0.1:8123/v1');
    assert.equal(cli.resolveBaseUrl({ FABRIC_BASE_URL: 'http://localhost:9/v1' }), 'http://localhost:9/v1');
    for (const bad of ['http://api.fabric.microsoft.com/v1', 'https://evil.example/v1', 'https://api.fabric.microsoft.com.evil.example/v1', 'https://evil.example/api.fabric.microsoft.com', 'https://user:pass@api.fabric.microsoft.com/v1', 'https://api.fabric.microsoft.com/v1?x=1', 'ftp://127.0.0.1/', 'not a url', 'http://10.0.0.1/v1', 'https://fabric.microsoft.com.cn.evil/v1']) {
      assert.throws(() => cli.resolveBaseUrl({ FABRIC_BASE_URL: bad }), /FABRIC_BASE_URL/, bad);
    }
  });

  it('is never sent to a host that Fabric names but that is not Fabric\'s', async () => {
    const world = makeWorld();
    world.fake.config.locationHost = 'evil.example';
    world.fake.config.extraHosts = ['evil.example'];
    const result = await world.run(['apply', ...world.base, '--folder', world.folder]);
    assert.equal(result.code, 1, result.all);
    assert.match(result.all, /does not trust|address it does not trust/);
    for (const call of world.fake.calls.filter((entry) => entry.host === 'evil.example')) assert.equal(call.authorization, null, 'no token to a foreign host');
    assert.equal(world.fake.calls.filter((entry) => entry.host === 'evil.example').length, 0);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Which model: by id, by exact name, from the folder; never more than one, never a new one

describe('which model', () => {
  const verify = (world, extra = []) => world.run(['verify', ...world.base, ...extra]);
  const make = (options = {}) => makeWorld({ folder: LIVE, ...options });
  it('is looked up by id: one call, and the name comes back from Fabric', async () => {
    const world = make();
    const result = await verify(world, ['--model', MODEL_ID.toUpperCase(), '--folder', world.folder, '--json']);
    assert.equal(result.code, 0, result.all);
    assert.deepEqual(result.json.model, { workspaceId: WORKSPACE_ID, modelId: MODEL_ID, displayName: 'Sales' });
    assert.equal(world.catalogLog.length, 1);
    assert.ok(world.catalogLog[0].url.endsWith(`/semanticModels/${MODEL_ID}`));
  });

  it('is refused plainly when the id is not in the workspace, and nothing else is read', async () => {
    const world = makeWorld();
    const result = await verify(world, ['--model', '99999999-9999-4999-8999-999999999999', '--folder', world.folder]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /No semantic model with this id was found in the workspace/);
    assert.equal(world.fake.counts.getDefinition, 0);
  });

  it('is found by its exact name in the workspace, however many pages the list has, and only that one is read', async () => {
    const models = Array.from({ length: 7 }, (_, index) => ({ id: `0000000${index}-0000-4000-8000-000000000000`, displayName: `Other ${index}` }));
    models.splice(5, 0, { id: MODEL_ID, displayName: 'Sales' });
    const world = make({ models, fabric: { pageSize: 3 } });
    const result = await verify(world, ['--model', 'Sales', '--folder', world.folder]);
    assert.equal(result.code, 0, result.all);
    assert.equal(world.catalogLog.length, 3, 'three pages');
    assert.ok(world.catalogLog[1].url.includes('continuationToken=3'));
  });

  it('is found by the displayName of the .platform file of the folder when --model is not given', async () => {
    const world = make({ models: [{ id: '33333333-3333-4333-8333-333333333333', displayName: 'Marketing' }, { id: MODEL_ID, displayName: 'Sales' }] });
    const result = await verify(world, ['--folder', world.folder]);
    assert.equal(result.code, 0, result.all);
    assert.match(result.stdout, /Model: "Sales"/);
  });

  it('is found by the name of the folder when it has no .platform file', async () => {
    const files = { ...PROPOSED };
    delete files['.platform'];
    const world = makeWorld({ folder: files, live: Object.fromEntries(Object.entries(LIVE)) });
    const result = await verify(world, ['--folder', world.folder, '--json']);
    assert.equal(result.json.model.modelId, MODEL_ID);
    assert.match(result.stdout, /"differs"|"matches"/);
  });

  it('is refused when no model has the name: it is never created, and the message says so', async () => {
    const world = makeWorld();
    const result = await verify(world, ['--model', 'Nothing Like It', '--folder', world.folder]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /No semantic model named "Nothing Like It" was found in the workspace\..*Nothing is ever created/);
    assert.equal(world.fake.counts.getDefinition + world.fake.counts.updateDefinition, 0);
  });

  it('is refused when two models have the name, and their ids are listed so that the right one can be chosen', async () => {
    const other = '44444444-4444-4444-8444-444444444444';
    const world = makeWorld({ models: [{ id: MODEL_ID, displayName: 'Sales' }, { id: other, displayName: 'Sales' }] });
    const result = await verify(world, ['--model', 'Sales', '--folder', world.folder]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, new RegExp(`More than one semantic model is named "Sales" in the workspace \\(ids: ${MODEL_ID}, ${other}\\)`));
    assert.equal(world.fake.counts.getDefinition, 0);
  });

  it('is matched without regard to case when no model has exactly that name, and still refused when that makes two', async () => {
    const one = makeWorld({ models: [{ id: MODEL_ID, displayName: 'SALES' }] });
    assert.equal((await verify(one, ['--model', 'sales', '--folder', one.folder, '--json'])).json.model.modelId, MODEL_ID);
    const two = makeWorld({ models: [{ id: MODEL_ID, displayName: 'SALES' }, { id: '55555555-5555-4555-8555-555555555555', displayName: 'Sales' }] });
    assert.equal((await verify(two, ['--model', 'sales', '--folder', two.folder])).code, 1);
    const exact = makeWorld({ models: [{ id: MODEL_ID, displayName: 'Sales' }, { id: '55555555-5555-4555-8555-555555555555', displayName: 'SALES' }] });
    assert.equal((await verify(exact, ['--model', 'Sales', '--folder', exact.folder, '--json'])).json.model.modelId, MODEL_ID, 'an exact match wins over a case variant');
  });

  it('is refused when the folder says it is another model: a rename, a wrong folder or a wrong id', async () => {
    const world = makeWorld({ models: [{ id: MODEL_ID, displayName: 'Finance' }] });
    const result = await verify(world, ['--model', MODEL_ID, '--folder', world.folder]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /The folder says the model is called "Sales", but the model it would change is called "Finance"\. If the model was renamed, change displayName in the \.platform file/);
    assert.equal(world.fake.counts.getDefinition, 0);
  });

  it('is asked for when there is neither --model nor anything in the folder to say it', async () => {
    const files = { ...PROPOSED };
    delete files['.platform'];
    const world = makeWorld({ folder: files, folderName: 'x.SemanticModel', models: [{ id: MODEL_ID, displayName: 'Sales' }] });
    assert.equal((await verify(world, ['--folder', world.folder])).code, 1, 'x is not a model name');
    assert.equal((await verify(world, ['--base-fingerprint', 'a'.repeat(64)])).code, 1);
    assert.match((await verify(world, ['--base-fingerprint', 'a'.repeat(64)])).stderr, /Say which model/);
  });

  it('is not listed more than a hundred pages deep, and a list or a model Fabric describes badly is a plain error', async () => {
    const world = makeWorld();
    const never = async () => json(200, { value: [{ id: MODEL_ID, displayName: 'Other' }], continuationToken: 'again' });
    const deep = await world.run(['verify', ...world.base, '--model', 'Sales', '--folder', world.folder], { fetch: never });
    assert.match(deep.stderr, /more semantic models than this tool is willing to list/);
    for (const [body, message] of [[{ value: 'x' }, /list of models that could not be read/], ['not json', /answer that could not be read/], [null, /answer that could not be read/]]) {
      const bad = await world.run(['verify', ...world.base, '--model', 'Sales', '--folder', world.folder], { fetch: async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status: 200 }) });
      assert.match(bad.stderr, message);
    }
    const noName = await world.run(['verify', ...world.base, '--model', MODEL_ID, '--folder', world.folder], { fetch: async () => json(200, { id: MODEL_ID }) });
    assert.match(noName.stderr, /description of the model that could not be read/);
  });

  it('is told plainly what to do for each answer Fabric can give to the lookup', async () => {
    const world = makeWorld();
    const answer = (status, headers) => async () => new Response('{}', { status, headers });
    const cases = [[401, {}, /did not accept the token \(401\)/], [403, {}, /refused access \(403\)[^]*Contributor[^]*Service principals can use Fabric APIs/], [404, {}, /did not find the workspace or the model \(404\)/], [429, { 'retry-after': '12' }, /limiting the number of calls \(429\)\. Try again in 12 seconds/], [429, {}, /Try again later/], [503, {}, /reported an error \(503\)/], [418, {}, /unexpected status \(418\)/]];
    for (const [status, headers, message] of cases) {
      const result = await world.run(['verify', ...world.base, '--model', 'Sales', '--folder', world.folder], { fetch: answer(status, headers) });
      assert.equal(result.code, 1, String(status));
      assert.match(result.stderr, message, String(status));
    }
    const offline = await world.run(['verify', ...world.base, '--model', 'Sales', '--folder', world.folder], { fetch: async () => { throw new TypeError('fetch failed: connect ECONNREFUSED 10.1.2.3'); } });
    assert.match(offline.stderr, /^Stopped: Could not reach Fabric\. Check the network and try again\.\n$/);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// The folder

describe('the model folder', () => {
  it('is read as parts, in path order, byte for byte, leaving out what belongs to a person\'s machine and saying so', () => {
    const dir = fresh('folder');
    const folder = join(dir, 'Sales.SemanticModel');
    writeFolder(folder, PROPOSED);
    writeFolder(folder, { '.gitignore': '.pbi/localSettings.json\n', '.gitattributes': '* text=auto\n', '.pbi/localSettings.json': '{}', '.pbi/cache.abf': 'x', '.DS_Store': 'x', 'definition/.DS_Store': 'x', 'Thumbs.db': 'x', 'desktop.ini': 'x', '.pbi/editorSettings.json': '{"a":1}\n', '.git/config': 'x' });
    writeFileSync(join(folder, 'definition', 'binary.bin'), Buffer.from([0, 255, 1]));
    writeFileSync(join(folder, 'definition', 'crlf.tmdl'), 'a\r\nb\r\n');
    const read = cli.readModelFolder(folder);
    assert.deepEqual(read.parts.map((part) => part.path), [...Object.keys(PROPOSED), '.pbi/editorSettings.json', 'definition/binary.bin', 'definition/crlf.tmdl'].sort((a, b) => (a < b ? -1 : 1)));
    assert.ok(read.parts.every((part) => part.payloadType === 'InlineBase64'));
    assert.deepEqual(Buffer.from(read.parts.find((part) => part.path === 'definition/binary.bin').payload, 'base64'), Buffer.from([0, 255, 1]));
    assert.equal(partText(read.parts, 'definition/crlf.tmdl'), 'a\r\nb\r\n');
    assert.deepEqual([...read.ignored].sort(), ['.DS_Store', '.git/', '.gitattributes', '.gitignore', '.pbi/cache.abf', '.pbi/localSettings.json', 'Thumbs.db', 'definition/.DS_Store', 'desktop.ini'].sort());
    assert.equal(read.name, 'Sales.SemanticModel');
    assert.equal(read.stem, 'Sales');
    assert.deepEqual(read.platform, { type: 'SemanticModel', displayName: 'Sales' });
  });

  it('is refused when it is missing, is a file, or is not a semantic model folder in the TMDL format', () => {
    const dir = fresh('folder');
    assert.throws(() => cli.readModelFolder(join(dir, 'nope')), /The folder was not found/);
    writeFileSync(join(dir, 'file.txt'), 'x');
    assert.throws(() => cli.readModelFolder(join(dir, 'file.txt')), /This is not a folder/);
    writeFolder(join(dir, 'a'), { 'readme.md': 'x' });
    assert.throws(() => cli.readModelFolder(join(dir, 'a')), /does not look like a semantic model folder in the TMDL format: it needs definition\.pbism and definition\/model\.tmdl/);
    writeFolder(join(dir, 'b'), { 'definition.pbism': '{}', 'model.bim': '{}' });
    assert.throws(() => cli.readModelFolder(join(dir, 'b')), /TMSL format \(model\.bim\)/);
    writeFolder(join(dir, 'c'), { 'definition.pbism': '{}', 'definition/model.tmdl': 'model M\n', '.platform': '{not json' });
    assert.throws(() => cli.readModelFolder(join(dir, 'c')), /\.platform file of the folder is not valid JSON/);
    writeFolder(join(dir, 'd'), { 'definition.pbism': '{}', 'definition/model.tmdl': 'model M\n', '.platform': '{"metadata":{"type":"Report","displayName":"R"}}' });
    assert.throws(() => cli.readModelFolder(join(dir, 'd')), /not for a semantic model/);
  });

  it('is refused when it holds a link, since nothing may be sent or saved through one', () => {
    const dir = fresh('folder');
    writeFolder(join(dir, 'm'), PROPOSED);
    writeFolder(join(dir, 'outside'), { 'secret.tmdl': 'x' });
    try { symlinkSync(join(dir, 'outside'), join(dir, 'm', 'linked'), 'junction'); } catch { return; }
    assert.throws(() => cli.readModelFolder(join(dir, 'm')), /is a link\. Links are not allowed inside a model folder/);
    rmSync(join(dir, 'm', 'linked'), { recursive: true, force: true });
    try { symlinkSync(join(dir, 'm'), join(dir, 'self'), 'junction'); } catch { return; }
    assert.throws(() => cli.readModelFolder(join(dir, 'self')), /is a link, which is not allowed/);
  });

  it('is limited in the number of files, the size of a file, the size of the whole, and the names the files may have', () => {
    const entry = (name, kind = 'file') => ({ name, isFile: () => kind === 'file', isDirectory: () => kind === 'dir', isSymbolicLink: () => kind === 'link' });
    const fakeFs = (tree, content = () => Buffer.from('x')) => ({
      lstatSync: () => ({ isSymbolicLink: () => false, isDirectory: () => true }),
      readdirSync: (dir) => tree[dir.replace(/\\/g, '/')] ?? [],
      readFileSync: (file) => content(file),
    });
    const required = [entry('definition.pbism'), entry('definition', 'dir')];
    const many = Array.from({ length: 5001 }, (_, index) => entry(`f${index}.tmdl`));
    assert.throws(() => cli.readModelFolder('m', fakeFs({ m: [...required, ...many], 'm/definition': [entry('model.tmdl')] })), /more than 5000 files/);
    assert.throws(() => cli.readModelFolder('m', fakeFs({ m: required, 'm/definition': [entry('model.tmdl')] }, () => Buffer.alloc(32_000_001))), /larger than this tool is willing to send/);
    const big = Array.from({ length: 4 }, (_, index) => entry(`big${index}.bin`));
    assert.throws(() => cli.readModelFolder('m', fakeFs({ m: [...required, ...big], 'm/definition': [entry('model.tmdl')] }, () => Buffer.alloc(30_000_000))), /larger than this tool is willing to send/);
    for (const bad of ['a:b.tmdl', 'a\\b.tmdl', 'a?.tmdl', 'trailing.', 'x'.repeat(300)]) {
      assert.throws(() => cli.readModelFolder('m', fakeFs({ m: [...required, entry(bad)], 'm/definition': [entry('model.tmdl')] })), /cannot be stored safely|empty or too long/, bad);
    }
    assert.throws(() => cli.readModelFolder('m', fakeFs({ m: [...required, entry('socket', 'other')], 'm/definition': [entry('model.tmdl')] })), /is not a regular file/);
  });

  it('shows names safely: no control characters, no Markdown code ticks, bounded', () => {
    assert.equal(cli.shown('a\u0000b\u202ec\u200bd\n e`f'), 'a b c d e\'f');
    assert.equal(cli.shown('x'.repeat(300), 10), `${'x'.repeat(9)}…`);
    assert.equal(cli.shown(undefined), '');
    assert.equal(cli.scrub(`a ${TOKEN} b Bearer abcdefghijklmnopqrstuvwxyz eyJabcdefgh.abcdefgh.abc`, [TOKEN]), 'a [token hidden] b Bearer [token hidden] [token hidden]');
  });

  it('is named by the same rule the bundle uses for its folders', () => {
    for (const name of ['Sales', 'Ventas año', 'a/b', '..', '', '   ', 'CON', 'lpt1.x', 'x'.repeat(200), '😀', 'dots.. ']) assert.equal(cli.folderStem(name), bundleStem(name), JSON.stringify(name));
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// backup

describe('backup', () => {
  it('saves the live model as a folder of its own parts and a manifest, reads it back from disk, and says where it is', async () => {
    const world = makeWorld();
    const result = await world.run(['backup', ...world.base, '--folder', world.folder, '--json']);
    assert.equal(result.code, 0, result.all);
    const [id] = backupsOf(world);
    assert.match(id, /^\d{8}T\d{6}Z-manual$/);
    const dir = join(world.backups, id);
    assert.deepEqual(filesOf(dir).filter((file) => file !== 'manifest.json'), Object.keys(LIVE).map((file) => `Sales.SemanticModel/${file}`).sort());
    for (const [path, text] of Object.entries(LIVE)) assert.equal(readFileSync(join(dir, 'Sales.SemanticModel', ...path.split('/')), 'utf8'), text, path);
    const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
    assert.deepEqual(Object.keys(manifest), ['version', 'tool', 'createdAt', 'reason', 'model', 'folder', 'fingerprint', 'partCount', 'bytes', 'parts']);
    assert.equal(manifest.version, 1);
    assert.equal(manifest.tool, 'semantic-model-checklist');
    assert.equal(manifest.reason, 'manual');
    assert.deepEqual(manifest.model, { workspaceId: WORKSPACE_ID, modelId: MODEL_ID, displayName: 'Sales' });
    assert.equal(manifest.folder, 'Sales.SemanticModel');
    assert.equal(manifest.fingerprint, fingerprintParts(world.fake.parts));
    assert.equal(manifest.partCount, 7);
    assert.deepEqual(manifest.parts.map((row) => row.path), Object.keys(LIVE).sort());
    for (const row of manifest.parts) assert.equal(row.sha256, sha(Buffer.from(LIVE[row.path])), row.path);
    assert.equal(result.json.status, 'backed-up');
    assert.equal(result.json.backup.dir, dir);
    assert.equal(result.json.backup.fingerprint, manifest.fingerprint);
    assert.equal(world.fake.counts.updateDefinition, 0, 'a backup never writes');
  });

  it('uses --out and --backup-dir for the same thing, the current folder\'s smc-backups when neither is given, and never overwrites an earlier backup', async () => {
    const world = makeWorld({ fabric: { readMode: 'immediate' } });
    for (const flag of ['--out', '--backup-dir']) assert.equal((await world.run(['backup', ...world.base, '--model', 'Sales', flag, 'elsewhere'])).code, 0);
    assert.equal(readdirSync(join(world.dir, 'elsewhere')).length, 2, 'the same second, so the second one got a suffix');
    assert.deepEqual(readdirSync(join(world.dir, 'elsewhere')).map((name) => name.replace(/^\d{8}T\d{6}Z/, '')).sort(), ['-manual', '-manual-2']);
    assert.equal((await world.run(['backup', ...world.base, '--model', 'Sales'])).code, 0);
    assert.equal(backupsOf(world).length, 1);
    const first = filesOf(join(world.dir, 'elsewhere'));
    await world.run(['backup', ...world.base, '--model', 'Sales', '--out', 'elsewhere']);
    assert.deepEqual(filesOf(join(world.dir, 'elsewhere')).filter((file) => first.includes(file)), first, 'earlier backups are untouched');
  });

  it('puts a model whose name has accents or characters a folder cannot have into a folder that every system can hold', async () => {
    const world = makeWorld({ models: [{ id: MODEL_ID, displayName: 'Ventas año: <2026>/Q1?' }], live: { ...LIVE, '.platform': LIVE['.platform'].replace('"Sales"', '"Ventas año: <2026>/Q1?"') }, folder: { ...PROPOSED, '.platform': LIVE['.platform'].replace('"Sales"', '"Ventas año: <2026>/Q1?"') } });
    const result = await world.run(['backup', ...world.base, '--model', MODEL_ID]);
    assert.equal(result.code, 0, result.all);
    assert.deepEqual(readdirSync(join(world.backups, backupsOf(world)[0])).sort(), ['Ventas año_ _2026__Q1_.SemanticModel', 'manifest.json']);
  });

  it('stops without writing anything when the model cannot be read, with the reason and no token', async () => {
    const world = makeWorld();
    world.fake.inject('getDefinition', () => json(403, { errorCode: 'Forbidden', message: `no (${TOKEN})` }));
    const result = await world.run(['backup', ...world.base, '--model', 'Sales']);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /Read and Write permission are needed on this semantic model/);
    assert.equal(backupsOf(world).length, 0);
    noToken(result.all);
  });

  it('stops with a plain message when the backup cannot be written, and the model is untouched', async () => {
    const world = makeWorld();
    writeFileSync(join(world.dir, 'blocked'), 'a file where a folder should be');
    const result = await world.run(['backup', ...world.base, '--model', 'Sales', '--out', 'blocked']);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /The backup could not be written to .*Nothing was changed in the model/);
    assert.equal(world.fake.counts.updateDefinition, 0);
  });

  it('does not save a model whose files it could not save as they are', async () => {
    const world = makeWorld({ live: { ...LIVE, '.gitignore': 'x\n' } });
    const result = await world.run(['backup', ...world.base, '--model', 'Sales']);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /contains a file the tool cannot save as it is: \.gitignore/);
    assert.equal(backupsOf(world).length, 0);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// reading a backup back

describe('reading a backup', () => {
  async function aBackup() {
    const world = makeWorld();
    await world.run(['backup', ...world.base, '--model', 'Sales']);
    const dir = join(world.backups, backupsOf(world)[0]);
    return { world, dir, folder: join(dir, 'Sales.SemanticModel') };
  }

  it('gives back the parts it saved, after checking every file against the manifest', async () => {
    const { folder } = await aBackup();
    const read = cli.readBackup(folder);
    assert.equal(read.manifest.version, 1);
    assert.deepEqual(texts(read.parts), LIVE);
  });

  it('refuses a backup that was changed, lost a file or got one more, and says which', async () => {
    const changed = await aBackup();
    writeFileSync(join(changed.folder, 'definition', 'model.tmdl'), 'tampered');
    assert.throws(() => cli.readBackup(changed.folder), /The backup was changed after it was made, so it is not used: definition\/model\.tmdl was changed/);
    const lost = await aBackup();
    rmSync(join(lost.folder, 'Copilot'), { recursive: true });
    assert.throws(() => cli.readBackup(lost.folder), /Copilot\/Instructions\/instructions\.md is missing/);
    const more = await aBackup();
    writeFileSync(join(more.folder, 'definition', 'extra.tmdl'), 'x');
    assert.throws(() => cli.readBackup(more.folder), /definition\/extra\.tmdl is not in the manifest/);
  });

  it('refuses a manifest that is not for the folder, is not readable or is not this tool\'s when one is required, and ignores someone else\'s when it is not', async () => {
    const { dir, folder } = await aBackup();
    const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ ...manifest, folder: 'Other.SemanticModel' }));
    assert.throws(() => cli.readBackup(folder), /does not belong to it/);
    writeFileSync(join(dir, 'manifest.json'), '{broken');
    assert.throws(() => cli.readBackup(folder), /manifest\.json of the backup could not be read/);
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ name: 'web app manifest' }));
    assert.throws(() => cli.readBackup(folder), /is not one this tool wrote/);
    assert.equal(cli.readBackup(folder, { requireManifest: false }).manifest, null, 'a manifest of something else is not ours to check');
    rmSync(join(dir, 'manifest.json'));
    assert.throws(() => cli.readBackup(folder), /no manifest\.json, so it cannot be checked/);
    assert.equal(cli.readBackup(folder, { requireManifest: false }).parts.length, 7);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// verify

describe('verify', () => {
  it('says the model matches the folder, and exits 0, when every file is the same (the JSON has no content)', async () => {
    const world = makeWorld({ folder: LIVE });
    const result = await world.run(['verify', ...world.base, '--folder', world.folder, '--json']);
    assert.equal(result.code, 0, result.all);
    assert.deepEqual(Object.keys(result.json), ['ok', 'status', 'exitCode', 'message', 'model', 'fingerprint', 'compared', 'command']);
    assert.equal(result.json.status, 'matches');
    assert.equal(result.json.compared, 7);
    assert.equal(result.json.fingerprint, fingerprintParts(world.fake.parts));
    assert.ok(!result.stdout.includes('SUM ( Sales'), 'no model content in the report');
    assert.equal(world.fake.counts.updateDefinition, 0);
  });

  it('says what differs, and exits 2, when the folder and the model are not the same: changed, only in the folder, only in the model', async () => {
    const folder = { ...PROPOSED, 'definition/tables/New.tmdl': 'table New\n' };
    delete folder['Copilot/Instructions/instructions.md'];
    const world = makeWorld({ folder });
    const result = await world.run(['verify', ...world.base, '--folder', world.folder]);
    assert.equal(result.code, 2);
    assert.match(result.stdout, /The live model is different from the folder:/);
    assert.match(result.stdout, /2 files different: definition\/tables\/Business Measures\.tmdl, definition\/tables\/Sales\.tmdl/);
    assert.match(result.stdout, /1 file only in the folder: definition\/tables\/New\.tmdl/);
    assert.match(result.stdout, /1 file only in the live model: Copilot\/Instructions\/instructions\.md/);
    assert.match(result.stderr, /^Stopped: The live model is different from the folder \(4 files\)\.\n$/);
    const asJson = await world.run(['verify', ...world.base, '--folder', world.folder, '--json']);
    assert.equal(asJson.code, 2);
    assert.deepEqual(asJson.json.differences, { changed: ['definition/tables/Business Measures.tmdl', 'definition/tables/Sales.tmdl'], added: ['definition/tables/New.tmdl'], removed: ['Copilot/Instructions/instructions.md'] });
    assert.equal(asJson.json.status, 'differs');
  });

  it('does not call it a difference when Fabric stores the text its own way: line endings, indentation, flags', async () => {
    const stored = { ...PROPOSED, 'definition/tables/Sales.tmdl': PROPOSED['definition/tables/Sales.tmdl'].replace(/\t/g, '    ').replace(/\n/g, '\r\n') };
    const world = makeWorld({ folder: stored, live: PROPOSED });
    const result = await world.run(['verify', ...world.base, '--folder', world.folder]);
    assert.equal(result.code, 0, result.all);
    const different = makeWorld({ folder: { ...stored, 'definition/tables/Sales.tmdl': stored['definition/tables/Sales.tmdl'].replace('euro', 'dollar') }, live: PROPOSED });
    assert.equal((await different.run(['verify', ...different.base, '--folder', different.folder])).code, 2, 'a real change in the text is a difference');
  });

  it('checks that the live model is still the one a change was prepared on, by fingerprint, without a folder', async () => {
    const world = makeWorld();
    const fingerprint = fingerprintParts(world.fake.parts);
    const same = await world.run(['verify', ...world.base, '--model', 'Sales', '--base-fingerprint', fingerprint.toUpperCase(), '--json']);
    assert.equal(same.code, 0, same.all);
    assert.equal(same.json.status, 'base-matches');
    world.fake.mutate((parts) => parts.map((part) => (part.path === 'Copilot/Instructions/instructions.md' ? { ...part, payload: Buffer.from('Changed.\n').toString('base64') } : part)));
    const moved = await world.run(['verify', ...world.base, '--model', 'Sales', '--base-fingerprint', fingerprint, '--json']);
    assert.equal(moved.code, 2);
    assert.equal(moved.json.status, 'base-differs');
    assert.equal(moved.json.expected, fingerprint);
    assert.notEqual(moved.json.fingerprint, fingerprint);
    assert.match(moved.json.message, /has changed since/);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// apply

describe('apply', () => {
  it('backs up the live model before it writes, writes the folder, reads it back and says so, and the model then holds the folder', async () => {
    const world = makeWorld();
    const seen = [];
    world.fake.inject('updateDefinition', () => { seen.push(backupsOf(world).map((id) => filesOf(join(world.backups, id)).length)); return undefined; });
    const result = await world.run(['apply', ...world.base, '--folder', world.folder, '--json']);
    assert.equal(result.code, 0, result.all);
    assert.deepEqual(seen, [[8]], 'the backup (seven parts and a manifest) was on disk when the update was sent');
    assert.deepEqual(texts(world.fake.parts), PROPOSED);
    assert.equal(world.fake.updates.length, 1);
    assert.deepEqual(world.fake.updates[0].parts.map((part) => part.path).sort(), Object.keys(PROPOSED).sort());
    assert.equal(result.json.status, 'applied');
    assert.match(result.json.message, /^Applied: the live model "Sales" matches the folder\. Read back and compared: 2 changed files equal to the folder, 5 other files identical to before\. Backup of the model as it was: /);
    const [id] = backupsOf(world);
    assert.match(id, /^\d{8}T\d{6}Z-before-apply$/);
    assert.equal(result.json.backup.dir, join(world.backups, id));
    assert.equal(result.json.backup.id, id);
    assert.deepEqual(texts(cli.readBackup(join(world.backups, id, 'Sales.SemanticModel')).parts), LIVE, 'the backup holds the model as it was');
    assert.deepEqual(result.json.differences, { changed: ['definition/tables/Business Measures.tmdl', 'definition/tables/Sales.tmdl'], added: [], removed: [] });
    assert.equal(result.json.operation.state, 'done');
    assert.equal(result.json.operation.ok, true);
    assert.ok(!JSON.stringify(result.json).includes('payload'), 'no definition content in the JSON');
    assert.match(result.stderr, /Saving a backup|A backup was saved and checked/);
    assert.ok(readdirSync(world.backups).some((name) => name.endsWith('-apply-operation.json')));
    const journal = JSON.parse(readFileSync(join(world.backups, readdirSync(world.backups).find((name) => name.endsWith('-apply-operation.json'))), 'utf8'));
    assert.equal(journal.state, 'done');
    assert.ok(!('targetParts' in journal), 'the journal keeps no copy of the model');
  });

  it('works the same when Fabric answers at once, and when it takes many polls, with a clock that moves only when the tool waits', async () => {
    for (const fabric of [{ readMode: 'immediate', writeMode: 'immediate' }, { readMode: 'lro-inline', writeMode: 'lro', polls: 6 }, { readMode: 'lro', writeMode: 'lro', polls: 40 }]) {
      const world = makeWorld({ fabric });
      const result = await world.run(['apply', ...world.base, '--folder', world.folder]);
      assert.equal(result.code, 0, `${JSON.stringify(fabric)}\n${result.all}`);
      assert.deepEqual(texts(world.fake.parts), PROPOSED);
    }
  });

  it('takes the text as Fabric stores it for what was sent: its own line endings and flags are not a failure', async () => {
    const sent = { ...PROPOSED, 'definition/tables/Sales.tmdl': PROPOSED['definition/tables/Sales.tmdl'].replace(/\t/g, '    ').replace(/\n/g, '\r\n') };
    const world = makeWorld({ folder: sent, fabric: {} });
    world.fake.config.transform = storeAsFabricDoes;
    const result = await world.run(['apply', ...world.base, '--folder', world.folder]);
    assert.equal(result.code, 0, result.all);
    assert.equal(partText(world.fake.parts, 'definition/tables/Sales.tmdl'), PROPOSED['definition/tables/Sales.tmdl'], 'Fabric rewrote it');
    const again = await world.run(['apply', ...world.base, '--folder', world.folder]);
    assert.equal(again.code, 0, again.all);
    assert.match(again.stdout, /Nothing to do: the live model already matches the folder\./);
    assert.equal(world.fake.updates.length, 1, 'the second run found nothing to do');
  });

  it('does nothing when the model already holds what the folder has: no backup, no update, exit 0', async () => {
    const world = makeWorld({ live: PROPOSED });
    const result = await world.run(['apply', ...world.base, '--folder', world.folder, '--json']);
    assert.equal(result.code, 0, result.all);
    assert.equal(result.json.status, 'unchanged');
    assert.equal(world.fake.counts.updateDefinition, 0);
    assert.equal(backupsOf(world).length, 0);
    assert.equal(existsSync(world.backups), false);
  });

  it('is refused, with exit 2 and nothing written, when the model changed since the change was prepared (--base-fingerprint)', async () => {
    const world = makeWorld();
    const stale = fingerprintParts(makeParts({ ...LIVE, 'definition/model.tmdl': 'model Other\n' }));
    const result = await world.run(['apply', ...world.base, '--folder', world.folder, '--base-fingerprint', stale, '--json']);
    assert.equal(result.code, 2, result.all);
    assert.equal(result.json.status, 'drift');
    assert.equal(result.json.expected, stale);
    assert.equal(result.json.fingerprint, fingerprintParts(world.fake.parts));
    assert.match(result.json.message, /^The model changed since the proposal was made, so nothing was written\./);
    assert.equal(world.fake.counts.updateDefinition, 0);
    assert.equal(existsSync(world.backups), false, 'not even a backup');
    const human = await world.run(['apply', ...world.base, '--folder', world.folder, '--base-fingerprint', stale]);
    assert.match(human.stderr, /^Stopped: The model changed since the proposal was made/);
  });

  it('is applied when the fingerprint is that of the model as it is, in capital letters or not', async () => {
    const world = makeWorld();
    const result = await world.run(['apply', ...world.base, '--folder', world.folder, '--base-fingerprint', fingerprintParts(world.fake.parts).toUpperCase()]);
    assert.equal(result.code, 0, result.all);
    assert.deepEqual(texts(world.fake.parts), PROPOSED);
  });

  it('is refused with exit 2 when the model changes between the check and the write, because the apply code checks the fingerprint again', async () => {
    const world = makeWorld();
    const expected = fingerprintParts(world.fake.parts);
    world.fake.inject('getDefinition', () => { world.fake.mutate((parts) => parts.map((part) => (part.path === 'Copilot/Instructions/instructions.md' ? { ...part, payload: Buffer.from('Edited by somebody else.\n').toString('base64') } : part))); return undefined; }, { skip: 1 });
    const result = await world.run(['apply', ...world.base, '--folder', world.folder, '--base-fingerprint', expected, '--json']);
    assert.equal(result.code, 2, result.all);
    assert.equal(result.json.status, 'drift');
    assert.equal(world.fake.counts.updateDefinition, 0);
  });

  it('uses the base fingerprint of a change set when the folder is exactly the proposed model of that change set, and says so when it is not', async () => {
    const world = makeWorld();
    const live = fingerprintParts(world.fake.parts);
    const proposed = fingerprintParts(makeParts(PROPOSED));
    const write = (name, value) => { writeFileSync(join(world.dir, name), JSON.stringify(value)); return name; };
    const set = (base, prop) => ({ version: 1, tool: 'semantic-model-checklist', base: { fingerprint: base, partCount: 7 }, proposed: { fingerprint: prop, partCount: 7 } });
    const moved = write('moved.json', set('a'.repeat(64), proposed));
    const refused = await world.run(['apply', ...world.base, '--folder', world.folder, '--change-set', moved]);
    assert.equal(refused.code, 2, refused.all);
    assert.equal(world.fake.counts.updateDefinition, 0);
    const matching = write('matching.json', set(live, proposed));
    assert.equal((await world.run(['apply', ...world.base, '--folder', world.folder, '--change-set', matching, '--dry-run'])).code, 0);
    const edited = write('edited.json', set('b'.repeat(64), 'c'.repeat(64)));
    const unused = await world.run(['apply', ...world.base, '--folder', world.folder, '--change-set', edited]);
    assert.equal(unused.code, 0, unused.all);
    assert.match(unused.stdout, /Note: the folder is not exactly the proposed model of this change set .* so the change set is not used for the check/);
    assert.match(unused.stdout, /Note: no check against changes made since the change was prepared/);
  });

  it('refuses a change set that is not one of this tool\'s, is missing, or cannot be read, before it signs in', async () => {
    const world = makeWorld();
    writeFileSync(join(world.dir, 'bad.json'), '{"version":2}');
    writeFileSync(join(world.dir, 'broken.json'), '{nope');
    writeFileSync(join(world.dir, 'short.json'), JSON.stringify({ version: 1, tool: 'semantic-model-checklist', base: { fingerprint: 'abc' }, proposed: { fingerprint: 'abc' } }));
    for (const [file, message] of [['bad.json', /not one this tool knows/], ['broken.json', /not valid JSON/], ['short.json', /not one this tool knows/], ['missing.json', /The change set was not found/]]) {
      const result = await world.run(['apply', ...world.base, '--folder', world.folder, '--change-set', file], { env: { FABRIC_TOKEN: '' } });
      assert.equal(result.code, 1, file);
      assert.match(result.stderr, message, file);
    }
    assert.equal(world.fake.calls.length, 0);
  });

  it('applies without a check against changes made since, and says that it does', async () => {
    const world = makeWorld();
    const result = await world.run(['apply', ...world.base, '--folder', world.folder]);
    assert.equal(result.code, 0);
    assert.match(result.stdout, /Note: no check against changes made since the change was prepared \(no --base-fingerprint, and no change set that matches the folder\)/);
  });

  it('never removes a part of the model: a folder that lacks a file the model has is refused with the files named, and nothing is written', async () => {
    const folder = { ...PROPOSED };
    delete folder['Copilot/Instructions/instructions.md'];
    delete folder['definition/database.tmdl'];
    const world = makeWorld({ folder });
    const result = await world.run(['apply', ...world.base, '--folder', world.folder, '--json']);
    assert.equal(result.code, 1);
    assert.equal(result.json.status, 'removal-refused');
    assert.match(result.json.message, /The folder is missing 2 files that the live model has: Copilot\/Instructions\/instructions\.md, definition\/database\.tmdl\. Nothing was written: this tool does not remove parts of a model when it applies\./);
    assert.deepEqual(result.json.removed, ['Copilot/Instructions/instructions.md', 'definition/database.tmdl']);
    assert.equal(world.fake.counts.updateDefinition, 0);
    assert.equal(existsSync(world.backups), false);
  });

  it('does add a part the model does not have, and sends nothing that belongs to a person\'s machine', async () => {
    const folder = { ...PROPOSED, 'definition/tables/New.tmdl': 'table New\n', '.gitignore': 'x\n', '.pbi/localSettings.json': '{}', 'Thumbs.db': 'x' };
    const world = makeWorld({ folder });
    const result = await world.run(['apply', ...world.base, '--folder', world.folder]);
    assert.equal(result.code, 0, result.all);
    assert.match(result.stdout, /Left out \(not part of the model\): \.gitignore, \.pbi\/localSettings\.json, Thumbs\.db/);
    assert.deepEqual(world.fake.updates[0].parts.map((part) => part.path).sort(), [...Object.keys(PROPOSED), 'definition/tables/New.tmdl'].sort());
  });

  it('puts the backup back and says the model was rolled back when the update fails after it changed something', async () => {
    const world = makeWorld({ fabric: { polls: 1 } });
    world.fake.config.updateOutcome = 'fail-after-apply';
    world.fake.config.transform = (sent) => sent.filter((part) => part.path !== 'definition/tables/Business Measures.tmdl');
    world.fake.inject('updateDefinition', () => {
      if (world.fake.counts.updateDefinition === 2) { world.fake.config.updateOutcome = 'succeed'; world.fake.config.transform = null; }
      return undefined;
    }, { times: 3 });
    const result = await world.run(['apply', ...world.base, '--folder', world.folder, '--json']);
    assert.equal(result.code, 1, result.all);
    assert.equal(result.json.status, 'rolled-back');
    assert.match(result.json.message, /rolled back/);
    assert.match(result.json.message, /Backup: /);
    assert.equal(world.fake.counts.updateDefinition, 2, 'the change, then the backup');
    assert.deepEqual(texts(world.fake.parts), LIVE, 'the model is what it was');
    noToken(result.all);
  });

  it('puts the backup back when the model does not read back as it was sent, and does not keep a half-applied model', async () => {
    const world = makeWorld();
    world.fake.config.transform = (sent) => sent.map((part) => (part.path === 'definition.pbism' ? { ...part, payload: Buffer.from('{"version":"9"}\n').toString('base64') } : part));
    world.fake.inject('updateDefinition', () => { if (world.fake.counts.updateDefinition === 2) world.fake.config.transform = null; return undefined; }, { times: 3 });
    const result = await world.run(['apply', ...world.base, '--folder', world.folder, '--json']);
    assert.equal(result.code, 1, result.all);
    assert.equal(result.json.status, 'rolled-back');
    assert.equal(world.fake.counts.updateDefinition, 2);
    assert.deepEqual(texts(world.fake.parts), LIVE);
  });

  it('says plainly that the model may not be what it was, and how to put it back, when the backup cannot be put back either', async () => {
    const world = makeWorld();
    world.fake.config.transform = (sent) => sent.map((part) => (part.path === 'definition.pbism' ? { ...part, payload: Buffer.from('{"version":"9"}\n').toString('base64') } : part));
    const result = await world.run(['apply', ...world.base, '--folder', world.folder, '--json']);
    assert.equal(result.code, 1, result.all);
    assert.equal(result.json.status, 'needs-attention');
    assert.equal(result.json.operation.needsAttention, true);
    assert.match(result.json.message, /The model could not be restored automatically and may not be in the state you expect\. These files still differ from the backup: definition\.pbism\./);
    assert.ok(!/backup list|command line tool/.test(result.json.message), 'the words of the web page are not shown on a command line');
    assert.ok(result.json.message.includes(`To put the model back, run restore with --folder "${join(result.json.backup.dir, 'Sales.SemanticModel')}".`), result.json.message);
    assert.equal(result.json.backup.folder, 'Sales.SemanticModel');
    assert.deepEqual(texts(cli.readBackup(join(result.json.backup.dir, 'Sales.SemanticModel')).parts), LIVE, 'the backup is whole, so the advice holds');
    noToken(result.all);
  });

  it('stops without writing when the backup cannot be saved, and tells where the problem is', async () => {
    const world = makeWorld();
    writeFileSync(join(world.dir, 'blocked'), 'file');
    const result = await world.run(['apply', ...world.base, '--folder', world.folder, '--backup-dir', 'blocked', '--json']);
    assert.equal(result.code, 1, result.all);
    assert.equal(result.json.status, 'failed');
    assert.match(result.json.message, /The backup could not be saved\. Nothing was changed\./);
    assert.equal(world.fake.counts.updateDefinition, 0);
    assert.deepEqual(texts(world.fake.parts), LIVE);
  });

  it('shows what would change and writes nothing, saves nothing and creates nothing with --dry-run, and still refuses when the model changed', async () => {
    const world = makeWorld();
    const result = await world.run(['apply', ...world.base, '--folder', world.folder, '--dry-run', '--json']);
    assert.equal(result.code, 0, result.all);
    assert.equal(result.json.status, 'dry-run');
    assert.deepEqual(result.json.differences.changed, ['definition/tables/Business Measures.tmdl', 'definition/tables/Sales.tmdl']);
    assert.match(result.stderr, /The folder differs from the live model in 2 files:/);
    assert.equal(world.fake.counts.updateDefinition, 0);
    assert.equal(existsSync(world.backups), false);
    assert.deepEqual(filesOf(world.dir).filter((file) => !file.startsWith('Sales.SemanticModel/')), []);
    const drift = await world.run(['apply', ...world.base, '--folder', world.folder, '--dry-run', '--base-fingerprint', 'a'.repeat(64)]);
    assert.equal(drift.code, 2);
    const withoutDatabase = { ...PROPOSED };
    delete withoutDatabase['definition/database.tmdl'];
    const removal = makeWorld({ folder: withoutDatabase });
    assert.equal((await removal.run(['apply', ...removal.base, '--folder', removal.folder, '--dry-run'])).code, 1);
  });

  it('refuses plainly when Fabric says no (401, 403, 404, 429, 500), with nothing written, and the model never read twice', async () => {
    const cases = [[401, /did not accept the sign-in/], [403, /Read and Write permission are needed/], [404, /semantic model was not found/], [429, /throttling requests/], [500, /Fabric had a problem \(HTTP 500\)/]];
    for (const [status, message] of cases) {
      const world = makeWorld();
      world.fake.inject('getDefinition', () => new Response(JSON.stringify({ errorCode: 'X', message: 'nope' }), { status, headers: { 'retry-after': '2' } }), { times: 20 });
      const result = await world.run(['apply', ...world.base, '--folder', world.folder, '--json']);
      assert.equal(result.code, 1, String(status));
      assert.match(result.stderr + result.stdout, message, String(status));
      assert.equal(world.fake.counts.updateDefinition, 0, String(status));
      assert.equal(existsSync(world.backups), false, String(status));
    }
  });

  it('stops with a plain message when an operation never finishes, instead of waiting for ever', async () => {
    const world = makeWorld({ fabric: { readMode: 'immediate', writeMode: 'lro', polls: 1_000_000 } });
    let time = 1_700_000_000_000;
    const result = await world.run(['apply', ...world.base, '--folder', world.folder, '--json'], { now: () => time, sleep: async () => { time += 10 * 60_000; } });
    assert.equal(result.code, 1);
    assert.match(result.json.message, /The update did not finish in time\. Do not run anything else yet: check the model in Fabric, then run verify\. Backups so far are in /);
  });

  it('refuses a model that is not the one named, before it reads or writes', async () => {
    const world = makeWorld({ models: [{ id: MODEL_ID, displayName: 'Finance' }] });
    const result = await world.run(['apply', ...world.base, '--folder', world.folder, '--model', MODEL_ID]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /The folder says the model is called "Sales"/);
    assert.equal(world.fake.counts.getDefinition + world.fake.counts.updateDefinition, 0);
  });

  it('refuses a folder that is not a model folder, a link, or a missing one, before it signs in', async () => {
    const world = makeWorld();
    mkdirSync(join(world.dir, 'empty'));
    for (const folder of ['empty', 'missing']) {
      const result = await world.run(['apply', ...world.base, '--folder', folder], { env: { FABRIC_TOKEN: '' } });
      assert.equal(result.code, 1, folder);
    }
    assert.equal(world.fake.calls.length, 0);
  });

  it('shows an unexpected failure as one plain sentence, never a stack trace, and never the token', async () => {
    const world = makeWorld();
    const readError = await world.run(['apply', ...world.base, '--folder', world.folder, '--model', 'Sales'], { fetch: async () => ({ ok: true, headers: null, text: async () => { throw new RangeError(`broken ${TOKEN} at C:\\x\\y.js:1:1`); } }) });
    assert.equal(readError.code, 1);
    assert.match(readError.stderr, /^Stopped: Fabric sent an answer that could not be read\.\n$/);
    const surprise = await world.run(['apply', ...world.base, '--folder', world.folder, '--model', 'Sales'], { fetch: async () => ({ get ok() { throw new TypeError(`boom ${TOKEN} at C:\\x\\y.js:1:1\n    at Object.<anonymous>`); } }) });
    assert.equal(surprise.code, 1);
    assert.match(surprise.stderr, /^Stopped: Something unexpected went wrong: boom \[token hidden\] at C:\\x\\y\.js:1:1 at Object\.<anonymous>\n$/);
    assert.ok(!/\n\s+at /.test(surprise.stderr));
    noToken(readError.all, surprise.all);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// restore

describe('restore', () => {
  async function aBackupOf(world) {
    await world.run(['backup', ...world.base, '--model', 'Sales']);
    return join(world.backups, backupsOf(world)[0], 'Sales.SemanticModel');
  }

  it('puts the model back to the content of a backup, byte for byte, after saving a backup of what it is now', async () => {
    const world = makeWorld();
    const backup = await aBackupOf(world);
    await world.run(['apply', ...world.base, '--folder', world.folder]);
    assert.deepEqual(texts(world.fake.parts), PROPOSED);
    const result = await world.run(['restore', ...world.base, '--folder', backup, '--json']);
    assert.equal(result.code, 0, result.all);
    assert.equal(result.json.status, 'restored');
    assert.deepEqual(texts(world.fake.parts), LIVE, 'byte-identical to the backup');
    assert.match(result.stdout + result.stderr, /Backup checked: 7 files match the manifest/);
    assert.ok(backupsOf(world).some((name) => name.endsWith('-before-restore')), 'the state before the restore was saved');
    const beforeRestore = backupsOf(world).find((name) => name.endsWith('-before-restore'));
    assert.deepEqual(texts(cli.readBackup(join(world.backups, beforeRestore, 'Sales.SemanticModel')).parts), PROPOSED);
  });

  it('removes the parts the older version does not have, because that is what going back means, and says so before it does', async () => {
    const world = makeWorld();
    const backup = await aBackupOf(world);
    world.fake.mutate((parts) => [...parts, ...makeParts({ 'definition/tables/Added Later.tmdl': 'table Later\n' })]);
    const preview = await world.run(['restore', ...world.base, '--folder', backup, '--dry-run', '--json']);
    assert.equal(preview.code, 0, preview.all);
    assert.deepEqual(preview.json.differences.removed, ['definition/tables/Added Later.tmdl']);
    assert.match(preview.stdout + preview.stderr, /A restore removes the files that only the live model has/);
    assert.equal(world.fake.counts.updateDefinition, 0);
    const result = await world.run(['restore', ...world.base, '--folder', backup]);
    assert.equal(result.code, 0, result.all);
    assert.deepEqual(texts(world.fake.parts), LIVE);
  });

  it('does nothing when the model already is what the backup holds', async () => {
    const world = makeWorld();
    const backup = await aBackupOf(world);
    const result = await world.run(['restore', ...world.base, '--folder', backup, '--json']);
    assert.equal(result.code, 0);
    assert.equal(result.json.status, 'unchanged');
    assert.equal(world.fake.counts.updateDefinition, 0);
  });

  it('refuses a backup that was changed, one of another model, and one without a name that matches, with nothing written', async () => {
    const world = makeWorld();
    const backup = await aBackupOf(world);
    world.fake.mutate((parts) => parts.filter((part) => part.path !== 'definition/database.tmdl'));
    writeFileSync(join(backup, 'definition', 'model.tmdl'), 'tampered');
    const tampered = await world.run(['restore', ...world.base, '--folder', backup]);
    assert.equal(tampered.code, 1);
    assert.match(tampered.stderr, /The backup was changed after it was made, so it is not used: definition\/model\.tmdl was changed/);
    writeFileSync(join(backup, 'definition', 'model.tmdl'), LIVE['definition/model.tmdl']);
    const manifestPath = join(dirname(backup), 'manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    writeFileSync(manifestPath, JSON.stringify({ ...manifest, model: { ...manifest.model, modelId: '77777777-7777-4777-8777-777777777777' } }));
    const other = await world.run(['restore', ...world.base, '--folder', backup]);
    assert.equal(other.code, 1);
    assert.match(other.stderr, /This backup was made from another model \(a different id\)/);
    assert.equal(world.fake.counts.updateDefinition, 0);
  });

  it('restores an older version taken from Git, with no manifest beside it, and ignores a manifest.json that is something else', async () => {
    const world = makeWorld({ live: PROPOSED, folder: LIVE });
    writeFileSync(join(world.dir, 'manifest.json'), JSON.stringify({ name: 'a web app', version: 1 }));
    const result = await world.run(['restore', ...world.base, '--folder', world.folder, '--json']);
    assert.equal(result.code, 0, result.all);
    assert.deepEqual(texts(world.fake.parts), LIVE);
    assert.ok(backupsOf(world).some((name) => name.endsWith('-before-restore')));
  });

  it('refuses a folder whose .platform names another model, and one with a manifest that does not belong to it', async () => {
    const world = makeWorld({ models: [{ id: MODEL_ID, displayName: 'Finance' }] });
    const result = await world.run(['restore', ...world.base, '--folder', world.folder, '--model', MODEL_ID]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /The folder says the model is called "Sales"/);
    writeFileSync(join(world.dir, 'manifest.json'), JSON.stringify({ tool: 'semantic-model-checklist', version: 1, folder: 'Other.SemanticModel', parts: [] }));
    const mismatch = await world.run(['restore', ...world.base, '--folder', world.folder]);
    assert.match(mismatch.stderr, /does not belong to it, so the backup is not used/);
  });

  it('puts the backup back when the restore cannot be verified, and says so', async () => {
    const world = makeWorld({ live: PROPOSED, folder: LIVE });
    world.fake.config.transform = (sent) => sent.map((part) => (part.path === 'definition.pbism' ? { ...part, payload: Buffer.from('{"version":"0"}\n').toString('base64') } : part));
    world.fake.inject('updateDefinition', () => { if (world.fake.counts.updateDefinition === 2) world.fake.config.transform = null; return undefined; }, { times: 3 });
    const result = await world.run(['restore', ...world.base, '--folder', world.folder, '--json']);
    assert.equal(result.code, 1, result.all);
    assert.equal(result.json.status, 'rolled-back', result.all);
    assert.equal(world.fake.counts.updateDefinition, 2);
    assert.deepEqual(texts(world.fake.parts), PROPOSED);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// detect

describe('detect', () => {
  const sourceWith = (folders, extra = {}) => {
    const dir = fresh('source');
    for (const folder of folders) writeFolder(join(dir, ...folder.split('/')), { 'definition.pbism': '{}', 'definition/model.tmdl': 'model M\n' });
    writeFolder(dir, extra);
    return dir;
  };
  const detect = async (options, runCommand) => {
    const io = sink();
    const args = [...options];
    const at = args.indexOf('--source');
    let cwd = scratch;
    if (at >= 0 && isAbsolute(args[at + 1] ?? '')) { cwd = args[at + 1]; args[at + 1] = '.'; }
    const code = await cli.main(['detect', ...args], { stdout: io.stdout, stderr: io.stderr, cwd, runCommand: runCommand ?? (async () => ({ status: 1 })) });
    return { code, out: io.out(), err: io.err() };
  };

  it('prints the one model folder of a checkout, and only that, on stdout', async () => {
    const source = sourceWith(['Sales.SemanticModel'], { 'README.md': 'x', 'other/file.txt': 'x' });
    const result = await detect(['--source', source]);
    assert.deepEqual([result.code, result.out, result.err], [0, 'Sales.SemanticModel\n', '']);
    const nested = sourceWith(['models/Sales.SemanticModel', 'models/Sales.SemanticModel/inner.SemanticModel/x']);
    assert.equal((await detect(['--source', nested])).out, 'models/Sales.SemanticModel\n', 'the outermost folder, found once');
    const asJson = await detect(['--source', source, '--json']);
    assert.deepEqual(JSON.parse(asJson.out), { ok: true, status: 'found', exitCode: 0, message: 'Sales.SemanticModel', folder: 'Sales.SemanticModel', relative: 'Sales.SemanticModel', command: 'detect' });
  });

  it('prefixes the folder with the checkout when it is not the current folder, the way the next step needs it', async () => {
    const parent = fresh('checkout');
    mkdirSync(join(parent, 'smc-source'));
    writeFolder(join(parent, 'smc-source', 'Sales.SemanticModel'), { 'definition.pbism': '{}' });
    const from = async (...argv) => {
      const io = sink();
      const code = await cli.main(['detect', ...argv], { stdout: io.stdout, stderr: io.stderr, cwd: parent });
      return { code, out: io.out(), err: io.err() };
    };
    assert.equal((await from('--source', 'smc-source')).out, 'smc-source/Sales.SemanticModel\n');
    assert.equal((await from('--source', 'smc-source/', '--folder', 'Sales.SemanticModel')).out, 'smc-source/Sales.SemanticModel\n');
    assert.equal((await from('--source', '.\\smc-source')).out, './smc-source/Sales.SemanticModel\n');
    assert.equal((await from('--source', 'missing')).code, 1);
    const here = sink();
    assert.equal(await cli.main(['detect', '--source', '.'], { stdout: here.stdout, stderr: here.stderr, cwd: join(parent, 'smc-source') }), 0);
    assert.equal(here.out(), 'Sales.SemanticModel\n');
  });

  it('refuses none, and more than one, with the folders named and what to do', async () => {
    const none = await detect(['--source', sourceWith([], { 'README.md': 'x' })]);
    assert.equal(none.code, 1);
    assert.equal(none.out, '');
    assert.match(none.err, /^Stopped: No \.SemanticModel folder was found in the checkout\. Name the folder with --folder\.\n$/);
    const two = await detect(['--source', sourceWith(['A.SemanticModel', 'sub/B.SemanticModel'])]);
    assert.equal(two.code, 1);
    assert.match(two.err, /More than one model folder was found: A\.SemanticModel, sub\/B\.SemanticModel\. This pipeline changes one model per run: split the change, or run it by hand and name the folder\./);
    const many = await detect(['--source', sourceWith(Array.from({ length: 15 }, (_, index) => `M${String(index).padStart(2, '0')}.SemanticModel`))]);
    assert.match(many.err, /M00\.SemanticModel, .*M11\.SemanticModel, and 3 more/);
  });

  it('skips .git and node_modules, and does not follow links', async () => {
    const source = sourceWith(['Real.SemanticModel'], { '.git/Hidden.SemanticModel/x': 'x', 'node_modules/pkg/Dep.SemanticModel/x': 'x' });
    assert.equal((await detect(['--source', source])).out, 'Real.SemanticModel\n');
    try { symlinkSync(join(source, 'Real.SemanticModel'), join(source, 'Linked.SemanticModel'), 'junction'); } catch { return; }
    assert.equal((await detect(['--source', source])).out, 'Real.SemanticModel\n');
  });

  it('takes the folder the request names, and checks it: it must be there, be a plain folder, end with .SemanticModel and stay inside', async () => {
    const source = sourceWith(['Sales.SemanticModel', 'Other.SemanticModel']);
    assert.equal((await detect(['--source', source, '--folder', 'Other.SemanticModel'])).out, 'Other.SemanticModel\n');
    assert.equal((await detect(['--source', source, '--folder', './Other.SemanticModel/'])).out, 'Other.SemanticModel\n');
    assert.equal((await detect(['--source', source, '--folder', 'Other.SemanticModel\\'])).out, 'Other.SemanticModel\n');
    for (const bad of ['../x.SemanticModel', '/abs.SemanticModel', 'C:\\x.SemanticModel', 'Sales', 'a/.git/x.SemanticModel', 'a//b.SemanticModel', 'x\ny.SemanticModel', '.SemanticModel']) {
      const result = await detect(['--source', source, '--folder', bad]);
      assert.equal(result.code, 1, JSON.stringify(bad));
      assert.match(result.err, /--folder must be/, JSON.stringify(bad));
      assert.equal(result.out, '');
    }
    const missing = await detect(['--source', source, '--folder', 'Gone.SemanticModel']);
    assert.match(missing.err, /The folder Gone\.SemanticModel is not in this checkout \(was it removed\?\)\. This pipeline never removes a model\./);
    writeFileSync(join(source, 'File.SemanticModel'), 'a file');
    assert.match((await detect(['--source', source, '--folder', 'File.SemanticModel'])).err, /is not a plain folder/);
    assert.match((await detect(['--source', join(source, 'nope')])).err, /The checkout was not found/);
    assert.match((await detect(['--source', join(source, 'File.SemanticModel')])).err, /The checkout is not a folder/);
  });

  describe('with the commits of a push', { skip: spawnSync('git', ['--version']).status === 0 ? false : 'git is missing' }, () => {
    const env = () => {
      const empty = join(scratch, 'empty-gitconfig');
      if (!existsSync(empty)) writeFileSync(empty, '');
      return { ...process.env, GIT_CONFIG_GLOBAL: empty, GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };
    };
    const git = (cwd, ...args) => { const result = spawnSync('git', args, { cwd, env: env(), encoding: 'utf8' }); assert.equal(result.status, 0, result.stderr); return result.stdout.trim(); };
    function repo(steps) {
      const dir = fresh('repo');
      git(dir, 'init', '--initial-branch=main');
      const shas = [];
      for (const files of steps) {
        for (const [path, text] of Object.entries(files)) {
          if (text === null) rmSync(join(dir, ...path.split('/')), { recursive: true, force: true });
          else { mkdirSync(dirname(join(dir, ...path.split('/'))), { recursive: true }); writeFileSync(join(dir, ...path.split('/')), text); }
        }
        git(dir, 'add', '-A');
        git(dir, 'commit', '--allow-empty', '-m', 'step');
        shas.push(git(dir, 'rev-parse', 'HEAD'));
      }
      return { dir, shas };
    }
    const model = (name, extra = {}) => ({ [`${name}/definition.pbism`]: '{}', [`${name}/definition/model.tmdl`]: 'model M\n', ...extra });
    const gitRun = async (file, args) => { const result = spawnSync(file, args, { env: env(), encoding: 'utf8' }); return { status: result.status, stdout: result.stdout, stderr: result.stderr }; };
    const detectGit = (dir, from, to) => detect(['--source', dir, '--from', from, '--to', to], gitRun);

    it('finds the one model folder the push changed, among other changes', async () => {
      const { dir, shas } = repo([{ ...model('A.SemanticModel'), ...model('B.SemanticModel'), 'README.md': 'x' }, { 'A.SemanticModel/definition/tables/T.tmdl': 'table T\n', 'docs/x.md': 'y', '.smc/change-sets/A.SemanticModel.json': '{}' }]);
      const result = await detectGit(dir, shas[0], shas[1]);
      assert.deepEqual([result.code, result.out], [0, 'A.SemanticModel\n'], result.err);
    });

    it('refuses a push that changed two model folders, or none', async () => {
      const { dir, shas } = repo([{ ...model('A.SemanticModel'), ...model('B.SemanticModel') }, { 'A.SemanticModel/definition/model.tmdl': 'model A\n', 'B.SemanticModel/definition/model.tmdl': 'model B\n' }, { 'README.md': 'x' }]);
      const two = await detectGit(dir, shas[0], shas[1]);
      assert.equal(two.code, 1);
      assert.match(two.err, /More than one model folder was changed: A\.SemanticModel, B\.SemanticModel/);
      const none = await detectGit(dir, shas[1], shas[2]);
      assert.equal(none.code, 1);
      assert.match(none.err, /None of the files this push changed is in a \*\.SemanticModel folder/);
    });

    it('looks through the checkout when the push is the first one (all zeros) or the commit is not known, as a shallow checkout would not have it', async () => {
      const { dir, shas } = repo([model('A.SemanticModel')]);
      assert.equal((await detectGit(dir, '0'.repeat(40), shas[0])).out, 'A.SemanticModel\n');
      assert.equal((await detectGit(dir, 'deadbeef'.repeat(5), shas[0])).out, 'A.SemanticModel\n');
    });

    it('refuses a push that removed the model folder: a pipeline never removes a model', async () => {
      const { dir, shas } = repo([model('A.SemanticModel'), { 'A.SemanticModel': null, 'README.md': 'x' }]);
      const result = await detectGit(dir, shas[0], shas[1]);
      assert.equal(result.code, 1);
      assert.match(result.err, /The folder A\.SemanticModel is not in this checkout \(was it removed\?\)\. This pipeline never removes a model\./);
    });

    it('takes only commit ids, so a value can never be read as an option of git, and needs both ends', async () => {
      const { dir, shas } = repo([model('A.SemanticModel')]);
      let asked = false;
      for (const bad of ['--output=x', '-p', 'HEAD', 'a b', 'main..other', '']) {
        const result = await detect(['--source', dir, '--from', bad || 'x', '--to', shas[0]], async () => { asked = true; return { status: 1 }; });
        assert.equal(result.code, 1, bad);
      }
      assert.equal(asked, false, 'git was never run with such a value');
      assert.match((await detect(['--source', dir, '--from', shas[0]])).err, /--from and --to go together/);
      assert.match((await detect(['--source', dir, '--to', shas[0]])).err, /--from and --to go together/);
    });

    it('runs git without a shell, with the commits as separate arguments after the options', async () => {
      const { dir, shas } = repo([model('A.SemanticModel'), { 'A.SemanticModel/definition/model.tmdl': 'model A\n' }]);
      const seen = [];
      const result = await detect(['--source', dir, '--from', shas[0], '--to', shas[1]], async (file, args, options) => { seen.push({ file, args, options }); return gitRun(file, args); });
      assert.equal(result.code, 0, result.err);
      assert.equal(seen[0].file, 'git');
      assert.deepEqual(seen[0].args, ['-C', dir, '-c', 'core.quotepath=false', 'diff', '--name-only', '-z', shas[0], shas[1], '--']);
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// what it asks of Fabric

describe('what it asks of Fabric', () => {
  it('sends only the requests it needs: it reads, and it updates the definition of the one model; it never creates, deletes or touches another item', async () => {
    const world = makeWorld({ fabric: { readMode: 'lro', writeMode: 'lro', polls: 1 } });
    const catalog = withCatalog(world.fake, [{ id: MODEL_ID, displayName: 'Sales' }, { id: '33333333-3333-4333-8333-333333333333', displayName: 'Other' }]);
    const seen = [];
    const spy = async (url, init = {}) => { seen.push(`${String(init.method ?? 'GET').toUpperCase()} ${new URL(url).pathname}`); return catalog(url, init); };
    const backup = await world.run(['backup', ...world.base, '--folder', world.folder], { fetch: spy });
    assert.equal(backup.code, 0, backup.all);
    const verify = await world.run(['verify', ...world.base, '--folder', world.folder, '--model', 'Sales'], { fetch: spy });
    assert.equal(verify.code, 2, verify.all);
    const applied = await world.run(['apply', ...world.base, '--folder', world.folder, '--model', MODEL_ID], { fetch: spy });
    assert.equal(applied.code, 0, applied.all);
    const [saved] = backupsOf(world).filter((name) => name.endsWith('-before-apply'));
    const restored = await world.run(['restore', ...world.base, '--folder', join(world.backups, saved, 'Sales.SemanticModel')], { fetch: spy });
    assert.equal(restored.code, 0, restored.all);

    const id = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
    const allowed = [
      new RegExp(`^GET /v1/workspaces/${WORKSPACE_ID}/semanticModels$`),
      new RegExp(`^GET /v1/workspaces/${WORKSPACE_ID}/semanticModels/${MODEL_ID}$`),
      new RegExp(`^POST /v1/workspaces/${WORKSPACE_ID}/semanticModels/${MODEL_ID}/(getDefinition|updateDefinition)$`),
      new RegExp(`^GET /v1/operations/${id}$`),
      new RegExp(`^GET /v1/operations/${id}/result$`),
    ];
    const all = [...seen, ...world.fake.calls.map((call) => `${call.method} ${call.pathname}`)];
    assert.ok(all.length > 20, 'the commands did talk to Fabric');
    for (const request of all) assert.ok(allowed.some((pattern) => pattern.test(request)), `not a request this tool may send: ${request}`);
    assert.ok(!all.some((request) => /^(DELETE|PUT|PATCH) /.test(request)));
    assert.equal(world.fake.updates.length, 2, 'one update to apply and one to restore');
    for (const update of world.fake.updates) assert.deepEqual(Object.keys(update.body), ['definition'], 'nothing but the definition is sent');
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// the program itself, as a pipeline runs it

function runNode(args, { env = {}, cwd } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

describe('as a program', () => {
  it('prints its usage and exits 0 for --help, wherever it is started from', async () => {
    const result = await runNode([join(root, 'scripts', 'model-ci.mjs'), '--help'], { cwd: scratch });
    assert.equal(result.status, 0);
    assert.equal(result.stdout, cli.USAGE);
    const documented = await runNode([join(root, 'scripts', 'model-ci.mjs'), 'apply', '--workspace', '<id>', '--folder', '<dir>', '--help']);
    assert.equal(documented.status, 0, 'every documented command line accepts --help, as the guides are tested');
  });

  it('exits 1 with one plain line for a mistake, 2 for a difference, 0 for a match, against a Fabric on this computer', async () => {
    const world = makeWorld({ folder: LIVE, fabric: { readMode: 'immediate', writeMode: 'immediate' } });
    const server = await startFakeFabricServer({ ...world.fake, fetch: withCatalog(world.fake, [{ id: MODEL_ID, displayName: 'Sales' }]), config: world.fake.config });
    try {
      const env = { FABRIC_TOKEN: TOKEN, FABRIC_BASE_URL: server.baseUrl };
      const script = join(root, 'scripts', 'model-ci.mjs');
      const match = await runNode([script, 'verify', '--workspace', WORKSPACE_ID, '--folder', world.folder], { env, cwd: world.dir });
      assert.equal(match.status, 0, match.stderr);
      assert.match(match.stdout, /The live model matches the folder \(7 files compared\)\./);
      world.fake.mutate((parts) => parts.filter((part) => part.path !== 'definition/database.tmdl'));
      const differs = await runNode([script, 'verify', '--workspace', WORKSPACE_ID, '--folder', world.folder, '--json'], { env, cwd: world.dir });
      assert.equal(differs.status, 2);
      assert.equal(JSON.parse(differs.stdout).status, 'differs');
      const bad = await runNode([script, 'verify', '--workspace', 'nope', '--folder', world.folder], { env, cwd: world.dir });
      assert.equal(bad.status, 1);
      assert.equal(bad.stdout, '');
      assert.match(bad.stderr, /^Stopped: --workspace must be an id/);
      const refused = await runNode([script, 'verify', '--workspace', WORKSPACE_ID, '--folder', world.folder], { env: { ...env, FABRIC_BASE_URL: 'https://evil.example/v1' }, cwd: world.dir });
      assert.equal(refused.status, 1);
      assert.match(refused.stderr, /FABRIC_BASE_URL is not allowed/);
    } finally {
      await server.close();
    }
  });

  it('applies and restores for real: a second process, a real HTTP request, files on disk, and the exit codes', async () => {
    const world = makeWorld({ fabric: { readMode: 'immediate', writeMode: 'immediate' } });
    const server = await startFakeFabricServer({ ...world.fake, fetch: withCatalog(world.fake, [{ id: MODEL_ID, displayName: 'Sales' }]), config: world.fake.config });
    try {
      const env = { FABRIC_TOKEN: TOKEN, FABRIC_BASE_URL: server.baseUrl };
      const script = join(root, 'scripts', 'model-ci.mjs');
      const applied = await runNode([script, 'apply', '--workspace', WORKSPACE_ID, '--folder', world.folder, '--backup-dir', join(world.dir, 'b')], { env, cwd: world.dir });
      assert.equal(applied.status, 0, `${applied.stdout}\n${applied.stderr}`);
      assert.deepEqual(texts(world.fake.parts), PROPOSED);
      const [backup] = readdirSync(join(world.dir, 'b')).filter((name) => !name.endsWith('.json'));
      const restored = await runNode([script, 'restore', '--workspace', WORKSPACE_ID, '--folder', join(world.dir, 'b', backup, 'Sales.SemanticModel'), '--backup-dir', join(world.dir, 'b')], { env, cwd: world.dir });
      assert.equal(restored.status, 0, `${restored.stdout}\n${restored.stderr}`);
      assert.deepEqual(texts(world.fake.parts), LIVE);
      noToken(applied.stdout, applied.stderr, restored.stdout, restored.stderr);
    } finally {
      await server.close();
    }
  });

  it('works with its sibling files copied into any folder, as a pipeline has them: no repository, no packages, a package.json that says CommonJS', async () => {
    const dir = fresh('kit');
    const tool = join(dir, '.smc');
    mkdirSync(tool);
    const core = join(root, 'rayfin-app', 'packages', 'functions', 'src', 'core');
    writeFileSync(join(tool, 'model-ci.mjs'), rewriteCliSource(readFileSync(join(root, 'scripts', 'model-ci.mjs'), 'utf8')));
    writeFileSync(join(tool, 'definition-apply.mjs'), rewriteCoreSource(readFileSync(join(core, 'definition-apply.js'), 'utf8')));
    copyFileSync(join(core, 'fingerprint.js'), join(tool, 'fingerprint.mjs'));
    writeFileSync(join(dir, 'package.json'), '{"type":"commonjs"}');
    chmodSync(join(tool, 'model-ci.mjs'), 0o755);
    const help = await runNode([join(tool, 'model-ci.mjs'), '--help'], { cwd: tmpdir() });
    assert.equal(help.status, 0, help.stderr);
    assert.equal(help.stdout, cli.USAGE);
    assert.doesNotMatch(readFileSync(join(tool, 'model-ci.mjs'), 'utf8'), /rayfin-app/);
    const world = makeWorld({ folder: LIVE, fabric: { readMode: 'immediate', writeMode: 'immediate' } });
    const server = await startFakeFabricServer({ ...world.fake, fetch: withCatalog(world.fake, [{ id: MODEL_ID, displayName: 'Sales' }]), config: world.fake.config });
    try {
      const result = await runNode([join(tool, 'model-ci.mjs'), 'verify', '--workspace', WORKSPACE_ID, '--folder', world.folder], { env: { FABRIC_TOKEN: TOKEN, FABRIC_BASE_URL: server.baseUrl }, cwd: dir });
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    } finally {
      await server.close();
    }
    for (const file of readdirSync(tool)) assert.ok(!readFileSync(join(tool, file), 'utf8').includes("from '../"), `${file} does not reach out of its folder`);
  });

  it('is written so that nothing can be run through a shell, and nothing but Fabric gets the token', () => {
    const source = readFileSync(join(root, 'scripts', 'model-ci.mjs'), 'utf8');
    assert.doesNotMatch(source, /shell:\s*true|child_process['"]\)?\.exec\b|\bexecSync\b|\bexec\(|\beval\(|new Function\(|\bspawnSync\(/, 'no shell, no eval');
    assert.match(source, /shell: false/);
    assert.doesNotMatch(source, /console\.(log|error)\([^)]*token/i, 'the token is never logged');
    const imports = [...source.matchAll(/^import .* from '([^']+)';$/gm)].map((match) => match[1]);
    assert.deepEqual(imports.filter((specifier) => !specifier.startsWith('node:')), ['../rayfin-app/packages/functions/src/core/definition-apply.js'], 'only Node.js and the apply code');
    assert.match(source, /^#!\/usr\/bin\/env node\r?\n/);
    assert.equal(source.match(/Bearer \$\{/g).length, 1, 'there is one place where the token leaves this file');
  });
});

    describe('a bundle built from the real files', () => {
      it('brings a tool that applies the change set it carries, restores from its baseline, and refuses a model that changed since', async () => {
        const core = join(root, 'rayfin-app', 'packages', 'functions', 'src', 'core');
        const kit = join(root, 'infra', 'ci');
        const text = (file) => readFileSync(file, 'utf8');
        const bundle = buildBundle({
          model: { workspaceId: WORKSPACE_ID, modelId: MODEL_ID, displayName: 'Sales' },
          baseline: makeParts(LIVE),
          proposed: makeParts(PROPOSED),
          changes: [{ proposalId: 'p-1', itemId: 'i30', title: 'Describe Amount', route: 'agent-editable', risk: 'safe', summary: 'Adds a description', ops: [{ path: 'definition/tables/Sales.tmdl', kind: 'description', risk: 'safe', object: 'Sales[Amount]' }] }],
          resources: {
            cli: text(join(root, 'scripts', 'model-ci.mjs')),
            core: { definitionApply: text(join(core, 'definition-apply.js')), fingerprint: text(join(core, 'fingerprint.js')) },
            githubWorkflow: text(join(kit, 'github-actions.yml')),
            azurePipeline: text(join(kit, 'azure-pipelines.yml')),
            readme: text(join(kit, 'README.md')),
            applyPs1: text(join(kit, 'apply-bundle.ps1.tpl')),
            applySh: text(join(kit, 'apply-bundle.sh.tpl')),
            prBody: text(join(kit, 'pr-body.md.tpl')),
            bundleReadme: text(join(kit, 'bundle-readme.md.tpl')),
          },
          now: '2026-11-11T10:32:07Z',
        });
        const dir = fresh('real-bundle');
        for (const [name, data] of Object.entries(unzipSync(bundle.bytes))) {
          mkdirSync(dirname(join(dir, name)), { recursive: true });
          writeFileSync(join(dir, name), data);
        }
        const changeSet = JSON.parse(readFileSync(join(dir, 'change-set.json'), 'utf8'));
        assert.equal(changeSet.base.fingerprint, fingerprintParts(makeParts(LIVE)), 'the bundle and the tool compute the same fingerprint');
        assert.equal(changeSet.proposed.fingerprint, fingerprintParts(makeParts(PROPOSED)));

        const world = makeWorld({ folder: LIVE, fabric: { readMode: 'immediate', writeMode: 'immediate' } });
        const server = await startFakeFabricServer({ ...world.fake, fetch: withCatalog(world.fake, [{ id: MODEL_ID, displayName: 'Sales' }]), config: world.fake.config });
        try {
          const env = { FABRIC_TOKEN: TOKEN, FABRIC_BASE_URL: server.baseUrl };
          const tool = join(dir, '.smc', 'model-ci.mjs');
          const proposed = join(dir, 'proposed', 'Sales.SemanticModel');
          const baseline = join(dir, 'baseline', 'Sales.SemanticModel');
          const common = ['--workspace', WORKSPACE_ID, '--backup-dir', join(dir, 'backups'), '--json'];
          const apply = () => runNode([tool, 'apply', ...common, '--folder', proposed, '--change-set', join(dir, 'change-set.json')], { env, cwd: dir });

          const original = world.fake.parts;
          world.fake.mutate((parts) => parts.map((part) => (part.path === 'definition/model.tmdl' ? makeParts({ [part.path]: `${partText(parts, part.path)}\t/// Edited in the service.\n` })[0] : part)));
          const drifted = await apply();
          assert.equal(drifted.status, 2, `${drifted.stdout}\n${drifted.stderr}`);
          assert.equal(JSON.parse(drifted.stdout).status, 'drift');
          assert.equal(world.fake.counts.updateDefinition, 0, 'nothing was written');
          assert.equal(existsSync(join(dir, 'backups')), false, 'nothing was saved');

          world.fake.setParts(original);
          const applied = await apply();
          assert.equal(applied.status, 0, `${applied.stdout}\n${applied.stderr}`);
          assert.equal(JSON.parse(applied.stdout).status, 'applied');
          assert.deepEqual(texts(world.fake.parts), PROPOSED);

          const verified = await runNode([tool, 'verify', '--workspace', WORKSPACE_ID, '--folder', proposed, '--json'], { env, cwd: dir });
          assert.equal(verified.status, 0, `${verified.stdout}\n${verified.stderr}`);
          const back = await runNode([tool, 'restore', ...common, '--folder', baseline], { env, cwd: dir });
          assert.equal(back.status, 0, `${back.stdout}\n${back.stderr}`);
          assert.equal(JSON.parse(back.stdout).status, 'restored');
          assert.deepEqual(texts(world.fake.parts), LIVE, 'the baseline of the bundle puts the model back');
          noToken(applied.stdout, applied.stderr, back.stdout, back.stderr, drifted.stdout, drifted.stderr);
        } finally {
          await server.close();
        }
      });
    });

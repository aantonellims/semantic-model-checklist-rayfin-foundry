import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { forgetRayfinRecord, parseTeardownArgs, planTeardown, RELATED_ITEM_TYPES, relatedItems, teardown } from '../scripts/teardown.mjs';

const SUB = '00000000-0000-4000-8000-0000000000a1';
const WS = '00000000-0000-4000-8000-0000000000b1';
const ITEM = '00000000-0000-4000-8000-0000000000c1';
const stateFor = (overrides = {}) => ({
  azure: { subscription: SUB, resourceGroupName: 'rg-envx-foundry', accountName: 'aif-envx-abc123', location: 'swedencentral', projectEndpoint: 'https://example.invalid' },
  servicePrincipal: { displayName: 'sp-envx-rayfin', clientId: 'foundry-app', clientSecret: 'FAKE-SECRET' },
  userSignIn: { displayName: 'sp-envx-rayfin-signin', clientId: 'signin-app' },
  rayfin: { workspaceId: WS, workspaceCreated: true, itemId: ITEM, itemName: 'app' },
  ...overrides,
});
const ok = (stdout = '') => ({ status: 0, stdout, stderr: '' });
const failed = (stderr) => ({ status: 1, stdout: '', stderr });

// A scripted az and Fabric that remember every call; answers can be replaced per command prefix. items is what the workspace contains.
function harness(answers = {}, fabricAnswers = {}, items = []) {
  const calls = [];
  const logs = [];
  const removed = [];
  const defaults = {
    'group show': ok(JSON.stringify({ tags: { workload: 'semantic-model-checklist', environment: 'envx' } })),
    'group delete': ok(),
    'cognitiveservices account list-deleted': ok(JSON.stringify([{ name: 'aif-envx-abc123' }])),
    'cognitiveservices account purge': ok(),
    'ad app show --id signin-app': ok('sp-envx-rayfin-signin\n'),
    'ad app show --id foundry-app': ok('sp-envx-rayfin\n'),
    'ad app delete': ok(),
  };
  const az = (args) => {
    const line = args.join(' ');
    calls.push(line);
    // Answers given by a test win over the defaults.
    const table = [...Object.entries(answers), ...Object.entries(defaults)];
    const match = table.find(([prefix]) => line.startsWith(prefix));
    return match ? match[1] : failed(`unscripted: ${line}`);
  };
  const fabric = async (method, route) => {
    calls.push(`fabric ${method} ${route}`);
    const answer = fabricAnswers[`${method} ${route}`];
    if (answer) return answer;
    if (method === 'GET' && route.endsWith('/items')) return { status: 200, json: { value: items } };
    return { status: 200, json: '' };
  };
  return { calls, logs, removed, deps: (state) => ({ az, fabric, state, log: (message) => logs.push(message), removeState: (environment) => removed.push(environment), rayfinRecord: join(tmpdir(), 'smc-no-such-record.json') }) };
}
const options = (extra = {}) => ({ environment: 'envx', ...extra });

test('the arguments are strict: a name, flags, and nothing else', () => {
  assert.deepEqual(parseTeardownArgs([]), { environment: 'smchecklist' });
  const parsed = parseTeardownArgs(['--environment', 'envx', '--yes', '--delete-workspace', '--skip-entra', '--keep-state']);
  assert.deepEqual([parsed.environment, parsed.yes, parsed.deleteWorkspace, parsed.skipEntra, parsed.keepState], ['envx', true, true, true, true]);
  assert.throws(() => parseTeardownArgs(['--environment']), /Missing value/);
  assert.throws(() => parseTeardownArgs(['--environment', 'Bad Name']), /3-20 lowercase/);
  assert.throws(() => parseTeardownArgs(['--force']), /Unknown option/);
  assert.throws(() => parseTeardownArgs(['envx']), /Unexpected argument/);
});

test('without --yes the plan is printed and nothing is deleted', async () => {
  const scenario = harness();
  const result = await teardown(options(), scenario.deps(stateFor()));
  assert.equal(result.dryRun, true);
  assert.deepEqual(scenario.calls, [], 'not even a read');
  const text = scenario.logs.join('\n');
  assert.match(text, /Rayfin app "app"/);
  assert.match(text, /resource group rg-envx-foundry/);
  assert.match(text, /"sp-envx-rayfin-signin" \(sign-in app/);
  assert.match(text, /"sp-envx-rayfin" \(Foundry service principal app/);
  assert.match(text, /kept: add --delete-workspace/);
  assert.match(text, /Nothing was deleted\. Run again with --yes/);
  assert.ok(!text.includes('FAKE-SECRET'));
  assert.deepEqual(scenario.removed, []);
});

test('--yes deletes the app item and what Rayfin created beside it, the resource group (then purges the Foundry account) and both app registrations, in that order', async () => {
  const beside = [
    { id: ITEM, type: 'AppBackend', displayName: 'app' },
    { id: 'db-1', type: 'SQLDatabase', displayName: 'app' },
    { id: 'endpoint-1', type: 'SQLEndpoint', displayName: 'app' },
    { id: 'fn-1', type: 'UserDataFunction', displayName: 'app' },
    { id: 'someone-elses-db', type: 'SQLDatabase', displayName: 'another name' },
    { id: 'report-1', type: 'Report', displayName: 'app' },
  ];
  const scenario = harness({}, {}, beside);
  const result = await teardown(options({ yes: true }), scenario.deps(stateFor()));
  assert.equal(result.ok, true);
  assert.deepEqual(scenario.calls, [
    `fabric DELETE /workspaces/${WS}/items/${ITEM}`,
    `fabric GET /workspaces/${WS}/items`,
    `fabric DELETE /workspaces/${WS}/items/db-1`,
    `fabric DELETE /workspaces/${WS}/items/fn-1`,
    `group show --name rg-envx-foundry --subscription ${SUB} -o json`,
    `group delete --name rg-envx-foundry --subscription ${SUB} --yes`,
    `cognitiveservices account list-deleted --subscription ${SUB} -o json`,
    `cognitiveservices account purge --name aif-envx-abc123 --resource-group rg-envx-foundry --location swedencentral --subscription ${SUB}`,
    'ad app show --id signin-app --query displayName -o tsv',
    'ad app delete --id signin-app',
    'ad app show --id foundry-app --query displayName -o tsv',
    'ad app delete --id foundry-app',
  ]);
  assert.deepEqual(result.results.map((entry) => entry.outcome), ['deleted', 'deleted SQLDatabase, UserDataFunction', 'deleted and purged', 'deleted', 'deleted']);
  assert.deepEqual(scenario.removed, ['envx'], 'the local state is removed after a complete teardown');
  assert.ok(!scenario.logs.join('\n').includes('FAKE-SECRET'));
});

test('the items beside the app are found across pages, and only by name and type', async () => {
  const pages = {
    [`/workspaces/${WS}/items`]: { status: 200, json: { value: [{ id: 'a', type: 'SQLDatabase', displayName: 'app' }], continuationToken: 'more' } },
    [`/workspaces/${WS}/items?continuationToken=more`]: { status: 200, json: { value: [{ id: 'b', type: 'UserDataFunction', displayName: 'app' }, { id: ITEM, type: 'UserDataFunction', displayName: 'app' }, { id: 'c', type: 'Lakehouse', displayName: 'app' }] } },
  };
  const found = await relatedItems(async (method, route) => pages[route], WS, 'app', ITEM);
  assert.deepEqual(found.map((item) => item.id), ['a', 'b']);
  await assert.rejects(relatedItems(async () => ({ status: 403, json: {} }), WS, 'app', ITEM), /HTTP 403/);
  assert.deepEqual(RELATED_ITEM_TYPES, ['UserDataFunction', 'SQLDatabase']);
});

test('the Fabric workspace is deleted only when the deployment created it and --delete-workspace is given', async () => {
  const withFlag = harness();
  await teardown(options({ yes: true, deleteWorkspace: true }), withFlag.deps(stateFor()));
  assert.deepEqual(withFlag.calls.filter((line) => line.startsWith('fabric')), [`fabric DELETE /workspaces/${WS}/items/${ITEM}`, `fabric GET /workspaces/${WS}/items`, `fabric DELETE /workspaces/${WS}`]);

  const given = harness();
  await teardown(options({ yes: true, deleteWorkspace: true }), given.deps(stateFor({ rayfin: { workspaceId: WS, workspaceCreated: false, itemId: ITEM, itemName: 'app' } })));
  assert.deepEqual(given.calls.filter((line) => line.startsWith('fabric')), [`fabric DELETE /workspaces/${WS}/items/${ITEM}`, `fabric GET /workspaces/${WS}/items`], 'a workspace that was only given is never deleted');
  assert.ok(!given.logs.join('\n').includes('kept: add --delete-workspace'));
});

test('a resource that is already gone is a success, which makes a rerun safe', async () => {
  const scenario = harness({
    'group show': failed('(ResourceGroupNotFound) Resource group \'rg-envx-foundry\' could not be found.'),
    'ad app show': failed('Resource does not exist'),
  }, { [`DELETE /workspaces/${WS}/items/${ITEM}`]: { status: 404, json: {} } });
  const result = await teardown(options({ yes: true }), scenario.deps(stateFor()));
  assert.equal(result.ok, true);
  assert.deepEqual(result.results.map((entry) => entry.outcome), ['already gone', 'none left', 'already gone', 'already gone', 'already gone']);
  assert.ok(scenario.calls.every((line) => !/ delete /.test(` ${line} `) || line.startsWith('fabric')), 'no delete was issued for anything missing');
});

test('a resource group or app registration that is not the one the deployment recorded is refused, and the state is kept', async () => {
  const wrongTags = harness({ 'group show': ok(JSON.stringify({ tags: { workload: 'something-else' } })) });
  const first = await teardown(options({ yes: true }), wrongTags.deps(stateFor()));
  assert.equal(first.ok, false);
  assert.match(first.results.find((entry) => entry.id === 'azure').outcome, /not tagged as this deployment's/);
  assert.ok(!wrongTags.calls.some((line) => line.startsWith('group delete')));
  assert.deepEqual(wrongTags.removed, [], 'a failed teardown keeps the state so it can be repeated');
  assert.match(wrongTags.logs.join('\n'), /state was kept so that you can run this again/);

  const renamed = harness({ 'ad app show --id signin-app': ok('Someone else\'s app\n') });
  const second = await teardown(options({ yes: true, skipAzure: true, skipFabric: true }), renamed.deps(stateFor()));
  assert.match(second.results.find((entry) => entry.id === 'entra-signin').outcome, /is now called "Someone else's app"/);
  assert.ok(!renamed.calls.includes('ad app delete --id signin-app'));
  assert.ok(renamed.calls.includes('ad app delete --id foundry-app'), 'the other registration is still handled');
});

test('a failing step does not stop the others, and the exit result reports it', async () => {
  const scenario = harness({ 'group delete': failed('Authorization failed') }, { [`DELETE /workspaces/${WS}/items/${ITEM}`]: { status: 403, json: {} } });
  const result = await teardown(options({ yes: true }), scenario.deps(stateFor()));
  assert.equal(result.ok, false);
  assert.deepEqual(result.results.map((entry) => entry.ok), [false, true, false, true, true]);
  assert.match(result.results[0].outcome, /HTTP 403/);
  assert.match(result.results[2].outcome, /Deleting the resource group failed: Authorization failed/);
  assert.ok(scenario.calls.includes('ad app delete --id foundry-app'));
});

test('--skip-* keeps those parts and the local state, and a purge failure is reported with the command to run', async () => {
  const partial = harness();
  const kept = await teardown(options({ yes: true, skipAzure: true, skipFabric: true }), partial.deps(stateFor()));
  assert.equal(kept.ok, true);
  assert.deepEqual(partial.calls.filter((line) => /group|fabric/.test(line)), []);
  assert.deepEqual(partial.removed, []);
  assert.match(partial.logs.join('\n'), /local deployment state was kept too/);

  const stuck = harness({ 'cognitiveservices account purge': failed('Forbidden') });
  const result = await teardown(options({ yes: true, skipEntra: true, skipFabric: true }), stuck.deps(stateFor()));
  assert.equal(result.ok, true);
  assert.match(result.results[0].outcome, /purging the soft-deleted account failed \(Forbidden\): az cognitiveservices account purge --name aif-envx-abc123/);

  const kept2 = harness();
  await teardown(options({ yes: true, keepState: true }), kept2.deps(stateFor()));
  assert.deepEqual(kept2.removed, []);
});

test('an environment without recorded state, or with a partly recorded one, is handled', async () => {
  const none = harness();
  const nothing = await teardown(options({ yes: true }), none.deps({}));
  assert.deepEqual(nothing, { ok: true, results: [] });
  assert.match(none.logs.join('\n'), /No deployment state was found/);
  assert.deepEqual(none.calls, []);

  const partial = stateFor();
  delete partial.rayfin;
  delete partial.userSignIn;
  assert.deepEqual(planTeardown(partial, options()).map((planned) => planned.id), ['azure', 'entra-foundry']);
  assert.deepEqual(planTeardown({ rayfin: { workspaceId: WS, workspaceCreated: true } }, options({ deleteWorkspace: true })).map((planned) => planned.id), ['fabric-workspace']);
});

test('a sign-in to another tenant stops the teardown before anything is deleted or taken for "already gone", and the preview needs no sign-in', async () => {
  const TENANT = '11111111-2222-4333-8444-555555555555';
  const OTHER = '99999999-8888-4777-8666-555555555555';
  const inTenant = () => stateFor({ servicePrincipal: { displayName: 'sp-envx-rayfin', clientId: 'foundry-app', clientSecret: 'FAKE-SECRET', tenantId: TENANT } });

  // Another tenant answers "not found" for the workspace and the app registrations, which would count as deleted, and the state with the only copy of the secret would go.
  const wrong = harness();
  await assert.rejects(teardown(options({ yes: true }), { ...wrong.deps(inTenant()), tenant: () => OTHER }), (error) => {
    assert.match(error.message, new RegExp(`signed in to the tenant ${OTHER}, but the environment "envx" belongs to the tenant ${TENANT}`));
    assert.ok(error.message.includes(`az account set --subscription ${SUB}`) && error.message.includes(`az login --tenant ${TENANT}`));
    assert.ok(!error.message.includes('FAKE-SECRET'));
    return true;
  });
  assert.deepEqual(wrong.calls, [], 'nothing was looked up or deleted');
  assert.deepEqual(wrong.removed, [], 'the local state is still there');

  const right = harness();
  const result = await teardown(options({ yes: true }), { ...right.deps(inTenant()), tenant: () => TENANT.toUpperCase() });
  assert.equal(result.ok, true);
  assert.deepEqual(right.removed, ['envx']);

  const preview = harness();
  const planned = await teardown(options(), { ...preview.deps(inTenant()), tenant: () => { throw new Error('the preview must not ask az'); } });
  assert.equal(planned.dryRun, true);
  assert.deepEqual(preview.calls, []);
});

test('a sign-in to another tenant in the middle of the teardown stops the steps after it, so that the app registrations are not taken for gone and the state stays', async () => {
  const TENANT = '11111111-2222-4333-8444-555555555555';
  const OTHER = '99999999-8888-4777-8666-555555555555';
  const state = stateFor({ servicePrincipal: { displayName: 'sp-envx-rayfin', clientId: 'foundry-app', clientSecret: 'FAKE-SECRET', tenantId: TENANT } });
  // The steps are the app item, what is beside it, the resource group and the two app registrations: the sign-in moves while the resource group is being deleted, which takes minutes.
  const scenario = harness();
  let reads = 0;
  const deps = { ...scenario.deps(state), tenant: () => (++reads >= 4 ? OTHER : TENANT) };
  const result = await teardown(options({ yes: true }), deps);
  assert.equal(result.ok, false);
  assert.deepEqual(result.results.map((entry) => [entry.id, entry.ok]), [['fabric-item', true], ['fabric-related', true], ['azure', true], ['entra-signin', false]]);
  assert.match(result.results.at(-1).outcome, new RegExp(`signed in to the tenant ${OTHER}, but the environment "envx" belongs to the tenant ${TENANT}`));
  assert.ok(!scenario.calls.some((call) => call.startsWith('ad app')), 'the app registrations were not looked up, so they were not taken for gone');
  assert.deepEqual(scenario.removed, [], 'the state, with the only copy of the secret, is kept');
  const text = scenario.logs.join('\n');
  assert.match(text, /The steps after it were not run\./);
  assert.match(text, /Some steps failed\. The local deployment state was kept/);
  assert.ok(!text.includes('FAKE-SECRET'));

  // A sign-in that stays right changes nothing, and one more read happens before each step after the first.
  reads = 0;
  const steady = harness();
  const finished = await teardown(options({ yes: true }), { ...steady.deps(state), tenant: () => { reads++; return TENANT; } });
  assert.equal(finished.ok, true);
  assert.equal(reads, 5, 'once before the first step, then once before each of the other four');
  assert.deepEqual(steady.removed, ['envx']);
});

test('the Rayfin deployment record is cleaned only of the item that was deleted', () => {
  const dir = mkdtempSync(join(tmpdir(), 'smc-record-'));
  const file = join(dir, '.deployments.json');
  try {
    writeFileSync(file, JSON.stringify({ deployments: { a: { fabricItemId: ITEM }, b: { fabricItemId: 'other' } }, active: 'a' }));
    assert.equal(forgetRayfinRecord(ITEM, file), true);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { deployments: { b: { fabricItemId: 'other' } }, active: 'b' });
    assert.equal(forgetRayfinRecord(ITEM, file), false, 'nothing left to forget');
    assert.equal(forgetRayfinRecord('other', file), true);
    assert.equal(existsSync(file), false, 'an empty record is removed');
    assert.equal(forgetRayfinRecord(undefined, file), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

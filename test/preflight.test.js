import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ELIGIBLE_SKU, MIN_AZD, atLeast, discoverCapacity, eligibleCapacities, formatChecks, listCapacities, nodeNewer, nodeSupported, parseVersion, pickCapacity, quotaCheck, runPreflight,
} from '../scripts/preflight.mjs';

const capacity = (overrides = {}) => ({ id: '00000000-0000-4000-8000-000000000a01', displayName: 'cap-one', sku: 'F8', state: 'Active', region: 'West US 3', ...overrides });
const ok = (stdout = '') => ({ status: 0, stdout, stderr: '' });
const failed = (stderr = 'boom') => ({ status: 1, stdout: '', stderr });

test('versions are compared numerically, not as text', () => {
  assert.deepEqual(parseVersion('azd version 1.37.2 (commit abc) (stable)'), [1, 37, 2]);
  assert.equal(parseVersion('no version here'), undefined);
  assert.ok(atLeast([1, 37, 2], MIN_AZD));
  assert.ok(atLeast([1, 100, 0], MIN_AZD), '1.100 is newer than 1.37');
  assert.ok(atLeast([2, 0, 0], MIN_AZD));
  assert.ok(!atLeast([1, 30, 0], MIN_AZD));
  assert.ok(!atLeast([1, 36, 9], MIN_AZD));
  assert.ok(!atLeast(undefined, MIN_AZD));
});

test('only the Node.js lines the Rayfin CLI supports pass, newer ones warn, older or odd ones fail', () => {
  for (const version of ['20.19.0', 'v22.11.0', '24.22.1']) assert.ok(nodeSupported(version), version);
  for (const version of ['18.20.0', '21.7.0', '23.1.0', '26.13.0']) assert.ok(!nodeSupported(version), version);
  assert.deepEqual(['25.0.0', '26.13.0'].map((version) => nodeNewer(version)), [true, true]);
  assert.deepEqual(['18.20.0', '23.1.0', '24.22.1'].map((version) => nodeNewer(version)), [false, false, false]);
});

test('only active capacities that can host Fabric items are eligible', () => {
  assert.ok(['F2', 'f64', 'FT1', 'P1', 'P5'].every((sku) => ELIGIBLE_SKU.test(sku)));
  assert.ok(['PP3', 'A4', 'EM1', 'P6', ''].every((sku) => !ELIGIBLE_SKU.test(sku)));
  const list = [capacity({ id: 'a' }), capacity({ id: 'b', state: 'Inactive' }), capacity({ id: 'c', sku: 'PP3' }), capacity({ id: 'd', sku: 'A2' })];
  assert.deepEqual(eligibleCapacities(list).map((entry) => entry.id), ['a']);
});

test('a capacity is picked for you only when exactly one is usable, and the reason says what to do otherwise', () => {
  assert.equal(pickCapacity([capacity(), capacity({ id: 'x', state: 'Inactive' })]).capacity.displayName, 'cap-one');
  const several = pickCapacity([capacity({ id: 'a', displayName: 'first' }), capacity({ id: 'b', displayName: 'second' })]);
  assert.equal(several.capacity, undefined);
  assert.match(several.reason, /More than one[^]*first[^]*second/);
  const paused = pickCapacity([capacity({ displayName: 'sleepy', state: 'Inactive' })]);
  assert.match(paused.reason, /paused[^]*sleepy[^]*Resume/);
  assert.match(pickCapacity([]).reason, /trial or create an F2/);
  assert.match(pickCapacity([capacity({ sku: 'PP3' })]).reason, /No Fabric capacity/);
});

test('capacities are listed across pages', async () => {
  const pages = { '/capacities': { value: [capacity({ id: 'a' })], continuationToken: 'next page' }, '/capacities?continuationToken=next%20page': { value: [capacity({ id: 'b' })] } };
  const seen = [];
  const request = async (method, route) => { seen.push(`${method} ${route}`); return { status: 200, json: pages[route] }; };
  assert.deepEqual((await listCapacities(request)).map((entry) => entry.id), ['a', 'b']);
  assert.equal(seen.length, 2);
  await assert.rejects(listCapacities(async () => ({ status: 403, json: {} })), /HTTP 403/);
  assert.equal((await discoverCapacity({ fabric: request })).capacity, undefined, 'two active capacities are ambiguous');
});

test('quota is compared with what is free, and an unlisted model is a warning rather than a failure', () => {
  const usages = [{ name: { value: 'OpenAI.GlobalStandard.gpt-5.4' }, currentValue: 1000, limit: 3000 }];
  const base = { model: 'gpt-5.4', location: 'swedencentral' };
  assert.equal(quotaCheck(usages, { ...base, capacity: '500' }).status, 'ok');
  assert.equal(quotaCheck(usages, { ...base, capacity: '2000' }).status, 'ok', 'exactly the free amount fits');
  const short = quotaCheck(usages, { ...base, capacity: '2500' });
  assert.equal(short.status, 'fail');
  assert.match(short.fix, /--model-capacity 2000/);
  const none = quotaCheck([{ name: { value: 'OpenAI.GlobalStandard.gpt-5.4' }, currentValue: 3000, limit: 3000 }], { ...base, capacity: '10' });
  assert.equal(none.status, 'fail');
  assert.doesNotMatch(none.fix, /--model-capacity/);
  const unlisted = quotaCheck(usages, { model: 'gpt-9', location: 'westus', capacity: '10' });
  assert.equal(unlisted.status, 'warn');
  assert.match(unlisted.fix, /az cognitiveservices usage list --location westus/);
});

// A scripted az/azd: each key is "<command> <first args>" and the first match wins.
function scripted(answers) {
  const calls = [];
  const run = (command, args) => {
    const line = `${command} ${args.join(' ')}`;
    calls.push(line);
    for (const [prefix, answer] of Object.entries(answers)) if (line.startsWith(prefix)) return typeof answer === 'function' ? answer(line) : answer;
    return failed(`unscripted: ${line}`);
  };
  return { run, calls };
}
const account = { name: 'Contoso subscription', tenantId: 'tenant-1', user: { name: 'ada@contoso.example', type: 'user' } };
const healthy = (extra = {}) => ({
  'az version': ok(JSON.stringify({ 'azure-cli': '2.91.0' })),
  'az account show --subscription': ok(JSON.stringify({ name: 'Contoso subscription', id: 'sub-1', state: 'Enabled' })),
  'az account show': ok(JSON.stringify(account)),
  'az ad signed-in-user': ok('object-id'),
  'az ad app list': ok(''),
  'az cognitiveservices usage list': ok(JSON.stringify([{ name: { value: 'OpenAI.GlobalStandard.gpt-5.4' }, currentValue: 0, limit: 3000 }])),
  'azd version': ok('azd version 1.37.2 (commit abc) (stable)'),
  ...extra,
});
const capacities = (list) => async () => ({ status: 200, json: { value: list } });
const baseOptions = { subscription: 'sub-1', capacityId: '00000000-0000-4000-8000-000000000a01', location: 'swedencentral', model: 'gpt-5.4', modelCapacity: '500', environment: 'envx' };
const statusOf = (result) => Object.fromEntries(result.checks.map((entry) => [entry.id, entry.status]));
const deps = (answers, extra = {}) => ({ ...scripted(answers), fabric: capacities([capacity()]), token: () => 'token', exists: () => true, nodeVersion: '24.22.1', ...extra });

test('a healthy machine passes every check and nothing is created', async () => {
  const scenario = deps(healthy());
  const result = await runPreflight(baseOptions, scenario);
  assert.equal(result.ok, true);
  assert.deepEqual(statusOf(result), { node: 'ok', az: 'ok', login: 'ok', subscription: 'ok', entra: 'ok', quota: 'ok', azd: 'ok', fabric: 'ok', rayfin: 'ok' });
  assert.ok(scenario.calls.every((line) => !/\b(create|delete|set|install|register)\b/.test(line)), scenario.calls.join('\n'));
  assert.match(formatChecks(result.checks), /Ready to deploy\./);
  assert.match(formatChecks(result.checks), /Power BI Model Context Protocol/);
});

test('a missing Azure CLI or sign-in stops the checks at once, with the command that fixes it', async () => {
  const noAz = await runPreflight(baseOptions, deps({ 'az version': { status: 1, stdout: '', stderr: '', error: new Error('ENOENT') } }));
  assert.equal(noAz.ok, false);
  assert.deepEqual(noAz.checks.map((entry) => entry.id), ['node', 'az']);
  assert.match(noAz.checks.at(-1).fix, /install-azure-cli/);

  const signedOut = await runPreflight(baseOptions, deps(healthy({ 'az account show': failed('Please run az login') })));
  assert.deepEqual(signedOut.checks.map((entry) => entry.id), ['node', 'az', 'login']);
  assert.match(signedOut.checks.at(-1).fix, /az login/);
  assert.match(formatChecks(signedOut.checks), /1 problem to fix/);
});

test('each blocking problem is reported with its own fix', async () => {
  const result = await runPreflight({ ...baseOptions, modelCapacity: '5000' }, deps(healthy({
    'az account show --subscription': failed('not found'),
    'az ad app list': failed('Forbidden'),
    'azd version': ok('azd version 1.30.0 (stable)'),
  }), { nodeVersion: '18.20.0', fabric: capacities([]) }));
  assert.equal(result.ok, false);
  assert.deepEqual(statusOf(result), { node: 'fail', az: 'ok', login: 'ok', subscription: 'fail', entra: 'fail', quota: 'fail', azd: 'fail', fabric: 'fail', rayfin: 'ok' });
  const byId = Object.fromEntries(result.checks.map((entry) => [entry.id, entry]));
  assert.match(byId.node.fix, /Node\.js 24/);
  assert.match(byId.subscription.fix, /az account list/);
  assert.match(byId.azd.detail, /1\.30\.0 found, 1\.37\.0 or newer/);
  assert.match(byId.azd.fix, /--azd-path/);
  assert.match(byId.quota.detail, /5000 requested/);
});

test('the capacity and workspace checks follow what was asked for', async () => {
  const paused = await runPreflight(baseOptions, deps(healthy(), { fabric: capacities([capacity({ state: 'Inactive' })]) }));
  assert.match(paused.checks.find((entry) => entry.id === 'fabric').detail, /is Inactive/);
  const missing = await runPreflight({ ...baseOptions, capacityId: 'someone-elses' }, deps(healthy()));
  assert.match(missing.checks.find((entry) => entry.id === 'fabric').detail, /not in the list of capacities you can use/);
  const wrongSku = await runPreflight(baseOptions, deps(healthy(), { fabric: capacities([capacity({ sku: 'PP3' })]) }));
  assert.match(wrongSku.checks.find((entry) => entry.id === 'fabric').detail, /cannot host Fabric items/);

  const noTarget = await runPreflight({ ...baseOptions, capacityId: undefined }, deps(healthy(), { fabric: capacities([capacity({ id: 'a' }), capacity({ id: 'b' })]) }));
  assert.match(noTarget.checks.find((entry) => entry.id === 'fabric').detail, /More than one/);
  const single = await runPreflight({ ...baseOptions, capacityId: undefined }, deps(healthy()));
  assert.match(single.checks.find((entry) => entry.id === 'fabric').detail, /only active one and will be used/);

  const workspace = (status, json) => async (method, route) => (route.startsWith('/workspaces/') ? { status, json } : { status: 200, json: { value: [capacity()] } });
  const options = { ...baseOptions, capacityId: undefined, workspaceId: '00000000-0000-4000-8000-0000000000bb' };
  const fine = await runPreflight(options, deps(healthy(), { fabric: workspace(200, { displayName: 'Checklist', capacityId: capacity().id }) }));
  assert.match(fine.checks.find((entry) => entry.id === 'fabric').detail, /"Checklist" on cap-one \(F8\)/);
  const noCapacity = await runPreflight(options, deps(healthy(), { fabric: workspace(200, { displayName: 'Checklist' }) }));
  assert.match(noCapacity.checks.find((entry) => entry.id === 'fabric').detail, /has no capacity/);
  const denied = await runPreflight(options, deps(healthy(), { fabric: workspace(404, {}) }));
  assert.match(denied.checks.find((entry) => entry.id === 'fabric').detail, /not available to you \(HTTP 404\)/);
  const notAGuid = await runPreflight({ ...options, workspaceId: 'my-workspace' }, deps(healthy()));
  assert.match(notAGuid.checks.find((entry) => entry.id === 'fabric').fix, /GUID/);
});

test('phases that are skipped, and a what-if, do not need their tools', async () => {
  const noAzd = deps(healthy({ 'azd version': failed('not found') }));
  const skipAgents = await runPreflight({ ...baseOptions, skipAgents: true }, noAzd);
  assert.equal(skipAgents.checks.some((entry) => entry.id === 'azd'), false);
  assert.equal(skipAgents.ok, true);

  const onlyAzure = await runPreflight({ ...baseOptions, whatIf: true }, deps(healthy({ 'azd version': failed('x') }), { token: () => { throw new Error('no token'); } }));
  assert.deepEqual(onlyAzure.checks.map((entry) => entry.id), ['node', 'az', 'login', 'subscription', 'quota']);
  assert.equal(onlyAzure.ok, true);

  const noAzure = await runPreflight({ ...baseOptions, skipAzure: true, skipAgents: true }, deps(healthy()));
  assert.deepEqual(noAzure.checks.map((entry) => entry.id), ['node', 'az', 'login', 'subscription', 'fabric', 'rayfin']);

  // Step 1 (provision.mjs) never touches Fabric, so it needs neither a Fabric token nor a capacity.
  const stepOne = await runPreflight({ ...baseOptions, skipRayfin: true }, deps(healthy(), { token: () => { throw new Error('no token'); }, fabric: capacities([]) }));
  assert.deepEqual(stepOne.checks.map((entry) => entry.id), ['node', 'az', 'login', 'subscription', 'entra', 'quota', 'azd']);
  assert.equal(stepOne.ok, true);

  const redeploy = await runPreflight(baseOptions, deps(healthy({ 'az cognitiveservices': failed('would fail') }), { state: { azure: { subscription: 'sub-1' } } }));
  assert.match(redeploy.checks.find((entry) => entry.id === 'quota').detail, /already deployed/);
});

test('a Node.js newer than the supported lines is a warning that does not block the deployment', async () => {
  const result = await runPreflight(baseOptions, deps(healthy(), { nodeVersion: '26.13.0' }));
  assert.equal(result.ok, true);
  const node = result.checks.find((entry) => entry.id === 'node');
  assert.equal(node.status, 'warn');
  assert.match(node.detail, /v26\.13\.0 is newer/);
  assert.match(node.fix, /Node\.js 24 LTS/);
  assert.match(formatChecks(result.checks), /Ready to deploy \(1 warning\)\./);
});

test('a Fabric token that cannot be issued is explained by the tenant to sign in to', async () => {
  const result = await runPreflight(baseOptions, deps(healthy(), { token: () => { throw new Error('AADSTS'); } }));
  const fabric = result.checks.find((entry) => entry.id === 'fabric');
  assert.equal(fabric.status, 'fail');
  assert.match(fabric.fix, /az login --tenant tenant-1/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ELIGIBLE_SKU, MIN_AZD, atLeast, describeCapacity, discoverCapacity, eligibleCapacities, findCapacityByName, findModelDeployment, formatChecks, listCapacities, lookUpModelDeployment, nodeNewer, nodeSupported, parseVersion,
  pickCapacity, quotaCheck, runPreflight,
} from '../scripts/preflight.mjs';
import { DEFAULT_CAPACITY, DEFAULT_MODEL, FALLBACK_MODEL, MIN_CAPACITY } from '../scripts/lib/model.mjs';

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

test('a capacity that was not chosen is lowered to the free quota down to the minimum, and one that was chosen is never changed', () => {
  const usages = (free, model = DEFAULT_MODEL) => [{ name: { value: `OpenAI.GlobalStandard.${model}` }, currentValue: 3000 - free, limit: 3000 }];
  const base = { model: DEFAULT_MODEL, location: 'swedencentral', capacity: String(DEFAULT_CAPACITY) };
  const enough = quotaCheck(usages(900), { ...base, adjustable: true });
  assert.deepEqual([enough.status, enough.capacity], ['ok', undefined], 'enough is free: nothing to fit');

  const fitted = quotaCheck(usages(450), { ...base, adjustable: true });
  assert.deepEqual([fitted.status, fitted.capacity], ['warn', 450], 'less than asked but enough to work: the capacity to deploy comes with the warning');
  assert.match(fitted.detail, /450 of 3000[^]*600 is recommended[^]*will use 450/);
  assert.match(fitted.fix, /rate limited waits and is repeated[^]*ask for more quota/);
  assert.equal(quotaCheck(usages(MIN_CAPACITY), { ...base, adjustable: true }).capacity, MIN_CAPACITY, 'exactly the minimum still fits');

  const short = quotaCheck(usages(MIN_CAPACITY - 1), { ...base, adjustable: true });
  assert.deepEqual([short.status, short.capacity], ['fail', undefined]);
  assert.match(short.fix, new RegExp(`${MIN_CAPACITY - 1} is free and the app needs at least ${MIN_CAPACITY}[^]*another --location[^]*--model ${FALLBACK_MODEL}[^]*--model-capacity ${MIN_CAPACITY - 1}`));
  assert.doesNotMatch(quotaCheck(usages(MIN_CAPACITY - 1, FALLBACK_MODEL), { ...base, model: FALLBACK_MODEL, adjustable: true }).fix, /--model gpt-5\.4/, 'the older model is not told to fall back on itself');
  assert.doesNotMatch(quotaCheck(usages(0), { ...base, adjustable: true }).fix, /--model-capacity/, 'nothing is free: a smaller capacity would not help');

  const chosen = quotaCheck(usages(450), { ...base, adjustable: false });
  assert.deepEqual([chosen.status, chosen.capacity], ['fail', undefined], 'a capacity that was chosen is never lowered');
  assert.match(chosen.fix, /--model-capacity 450/);
  const low = quotaCheck(usages(900), { ...base, capacity: '200' });
  assert.deepEqual([low.status, low.capacity], ['warn', undefined], 'a capacity under the minimum is allowed, with a warning that says why it is not recommended');
  assert.match(low.detail, new RegExp(`below the ${MIN_CAPACITY} the app is validated with`));
});

test('a model deployment that Azure already holds counts as free quota, and a capacity that was not chosen stays what it is deployed with', () => {
  const usages = (free) => [{ name: { value: `OpenAI.GlobalStandard.${DEFAULT_MODEL}` }, currentValue: 3000 - free, limit: 3000 }];
  const base = { model: DEFAULT_MODEL, location: 'swedencentral', capacity: String(DEFAULT_CAPACITY) };
  // 600 is deployed and 507 is free besides: a first deployment would be lowered to 507, a rerun keeps the 600.
  const kept = quotaCheck(usages(507), { ...base, adjustable: true, existing: 600 });
  assert.deepEqual([kept.status, kept.capacity], ['ok', 600]);
  assert.match(kept.detail, /already in place with 600[^]*keeps it/);
  const tight = quotaCheck(usages(100), { ...base, adjustable: true, existing: 600 });
  assert.deepEqual([tight.status, tight.capacity], ['ok', 600], 'where a first deployment would stop for want of quota, the rerun of one that exists does not');
  assert.deepEqual([quotaCheck(usages(100), { ...base, adjustable: true }).status, quotaCheck(usages(100), { ...base, adjustable: true }).capacity], ['fail', undefined], 'without it, as before');
  // A capacity that was chosen is compared with what is free once the quota of the deployment itself is counted.
  assert.equal(quotaCheck(usages(100), { ...base, capacity: '700', existing: 600 }).status, 'ok');
  const over = quotaCheck(usages(100), { ...base, capacity: '800', existing: 600 });
  assert.equal(over.status, 'fail');
  assert.match(over.detail, /700 of 3000[^]*counting the 600 that its deployment holds/);
  assert.match(over.fix, /--model-capacity 700/);
});

test('the model deployment that Azure holds is found by its name and model, in the resource group of the environment, and what is not found is not an error', () => {
  const listed = [
    { name: 'other', sku: { name: 'GlobalStandard', capacity: 50 }, properties: { model: { name: 'gpt-5.4' } } },
    { name: 'checklist-gpt-61-terra', sku: { name: 'GlobalStandard', capacity: 600 }, properties: { model: { name: 'gpt-6.1-terra' } } },
  ];
  assert.deepEqual(findModelDeployment(listed, { deployment: 'checklist-gpt-61-terra', model: 'gpt-6.1-terra' }), { name: 'checklist-gpt-61-terra', capacity: 600 });
  assert.equal(findModelDeployment(listed, { deployment: 'checklist-gpt-61-terra', model: 'gpt-5.4' }), undefined, 'the name of another model is not this deployment');
  assert.equal(findModelDeployment(listed, { deployment: 'missing', model: 'gpt-6.1-terra' }), undefined);
  assert.equal(findModelDeployment([{ name: 'x', sku: { capacity: 'none' } }], { deployment: 'x', model: 'm' }), undefined, 'a capacity that is not a number says nothing');
  assert.equal(findModelDeployment(undefined, { deployment: 'x', model: 'm' }), undefined);

  const asked = [];
  const run = (command, args) => {
    const line = `${command} ${args.join(' ')}`;
    asked.push(line);
    if (line.startsWith('az cognitiveservices account list')) return ok(JSON.stringify([{ name: 'aif-envx-abc' }]));
    if (line.startsWith('az cognitiveservices account deployment list')) return ok(JSON.stringify(listed));
    return failed('unscripted');
  };
  const where = { subscription: 'sub-1', resourceGroup: 'rg-envx-foundry', deployment: 'checklist-gpt-61-terra', model: 'gpt-6.1-terra' };
  assert.deepEqual(lookUpModelDeployment(run, where), { account: 'aif-envx-abc', name: 'checklist-gpt-61-terra', capacity: 600 });
  assert.deepEqual(asked, [
    'az cognitiveservices account list --resource-group rg-envx-foundry --subscription sub-1 -o json',
    'az cognitiveservices account deployment list --name aif-envx-abc --resource-group rg-envx-foundry --subscription sub-1 -o json',
  ]);
  asked.length = 0;
  assert.equal(lookUpModelDeployment(run, { ...where, foundryName: 'mine' })?.account, 'mine', 'a Foundry account that was chosen is not looked for');
  assert.ok(!asked.some((line) => line.startsWith('az cognitiveservices account list')));
  assert.equal(lookUpModelDeployment(() => failed('ResourceGroupNotFound'), where), undefined, 'a group that does not exist holds nothing');
  assert.equal(lookUpModelDeployment(() => ok('not json'), where), undefined, 'an answer that cannot be read holds nothing');
  assert.equal(lookUpModelDeployment(() => ok('{"value":1}'), where), undefined, 'an answer of another shape holds nothing');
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
const deps = (answers, extra = {}) => ({ ...scripted(answers), fabric: capacities([capacity()]), token: () => 'token', exists: () => true, nodeVersion: '24.22.1', pause: async () => {}, ...extra });

test('a Microsoft Graph read that fails once is asked again, and a sign-in that keeps failing is still reported with its fix', async () => {
  let reads = 0;
  const flaky = deps(healthy({ 'az ad signed-in-user': () => (reads++ === 0 ? failed('Connection reset') : ok('object-id')) }));
  const result = await runPreflight(baseOptions, flaky);
  assert.equal(statusOf(result).entra, 'ok', 'a one-off failure does not stop a deployment');
  assert.equal(flaky.calls.filter((line) => line.startsWith('az ad signed-in-user')).length, 2);

  const waits = [];
  const down = deps(healthy({ 'az ad signed-in-user': failed('Connection reset') }), { pause: async (ms) => { waits.push(ms); } });
  const stopped = await runPreflight(baseOptions, down);
  assert.equal(statusOf(stopped).entra, 'fail');
  assert.match(stopped.checks.find((entry) => entry.id === 'entra').fix, /az login/);
  assert.equal(down.calls.filter((line) => line.startsWith('az ad signed-in-user')).length, 3, 'asked three times and no more');
  assert.deepEqual(waits, [3000, 3000], 'with a pause between the tries');

  let lists = 0;
  const appsFlaky = deps(healthy({ 'az ad app list': () => (lists++ === 0 ? failed('Timeout') : ok('')) }));
  assert.equal(statusOf(await runPreflight(baseOptions, appsFlaky)).entra, 'ok', 'the read of the app registrations is asked again too');
});

test('a healthy machine passes every check and nothing is created', async () => {
  const scenario = deps(healthy());
  const result = await runPreflight(baseOptions, scenario);
  assert.equal(result.ok, true);
  assert.deepEqual(statusOf(result), { node: 'ok', az: 'ok', login: 'ok', subscription: 'ok', entra: 'ok', quota: 'ok', azd: 'ok', fabric: 'ok', rayfin: 'ok' });
  assert.ok(scenario.calls.every((line) => !/\b(create|delete|set|install|register)\b/.test(line)), scenario.calls.join('\n'));
  assert.match(formatChecks(result.checks), /Ready to deploy\./);
  assert.match(formatChecks(result.checks), /Power BI Model Context Protocol/);
});

test('a rerun without the local record keeps the capacity that Azure says is deployed, instead of lowering it to what is free', async () => {
  const usage = (used) => ok(JSON.stringify([{ name: { value: `OpenAI.GlobalStandard.${DEFAULT_MODEL}` }, currentValue: used, limit: 2000 }]));
  const options = { ...baseOptions, model: DEFAULT_MODEL, modelCapacity: String(DEFAULT_CAPACITY), modelCapacityAuto: true };
  const holds = {
    'az cognitiveservices usage list': usage(1493),
    'az cognitiveservices account list': ok(JSON.stringify([{ name: 'aif-envx-abc' }])),
    'az cognitiveservices account deployment list': ok(JSON.stringify([{ name: 'checklist-gpt-61-terra', sku: { capacity: 600 }, properties: { model: { name: DEFAULT_MODEL } } }])),
  };
  const kept = await runPreflight(options, deps(healthy(holds)));
  const quota = kept.checks.find((entry) => entry.id === 'quota');
  assert.deepEqual([quota.status, quota.capacity], ['ok', 600], 'the 600 that are deployed are kept; 507 is what is free besides them');
  assert.equal(kept.ok, true);
  // The same usage with nothing deployed under that name is a first deployment: lowered to what is free, as before.
  const lowered = (await runPreflight(options, deps(healthy({ 'az cognitiveservices usage list': usage(1493) })))).checks.find((entry) => entry.id === 'quota');
  assert.deepEqual([lowered.status, lowered.capacity], ['warn', 507]);
  // With the local record the check does not look at Azure for it.
  const recorded = deps(healthy(holds));
  await runPreflight(options, { ...recorded, state: { azure: { modelDeploymentName: 'checklist-gpt-61-terra', modelCapacity: 600 } } });
  assert.ok(!recorded.calls.some((line) => line.startsWith('az cognitiveservices account')), recorded.calls.join(' | '));
  // A capacity that was chosen is never changed by what is deployed: it is compared with what is free once the deployment's own quota is counted.
  const chosen = await runPreflight({ ...options, modelCapacity: '1000', modelCapacityAuto: false }, deps(healthy(holds)));
  const asked = chosen.checks.find((entry) => entry.id === 'quota');
  assert.deepEqual([asked.status, asked.capacity], ['ok', undefined]);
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

test('a default subscription in another tenant than the one asked for is reported with the way back, and nothing is checked in the wrong tenant', async () => {
  const inTenant = (tenantId) => ({ 'az account show --subscription': ok(JSON.stringify({ name: 'Contoso subscription', id: 'sub-1', state: 'Enabled', ...(tenantId ? { tenantId } : {}) })) });
  // Another account is the default of the Azure CLI (several accounts on one machine): Entra and Fabric would be asked in its tenant, and could list capacities that are not the
  // deployment's. It was seen listing twenty trial capacities of another tenant as the ones to choose from.
  const wrong = deps(healthy(inTenant('tenant-2')));
  const result = await runPreflight(baseOptions, wrong);
  assert.equal(result.ok, false);
  assert.deepEqual(result.checks.map((entry) => entry.id), ['node', 'az', 'login', 'subscription'], 'it stops here');
  const found = result.checks.at(-1);
  assert.equal(found.status, 'fail');
  assert.equal(found.detail, 'Contoso subscription (sub-1) is in the tenant tenant-2, but the default subscription of the Azure CLI is in the tenant tenant-1 (ada@contoso.example): the checks of Microsoft Entra and Fabric would be made there');
  assert.equal(found.fix, 'az account set --subscription sub-1   (or, if "az account list" no longer shows it: az login --tenant tenant-2), then run this again');
  assert.ok(!wrong.calls.some((line) => /^(az ad|az cognitiveservices|azd )/.test(line)), `nothing else was looked at: ${wrong.calls.join(' | ')}`);
  assert.match(formatChecks(result.checks), /1 problem to fix/);

  // The same tenant (whatever the letters), or a subscription that does not say its tenant, is as before.
  for (const tenantId of ['tenant-1', 'TENANT-1', undefined]) {
    const same = await runPreflight(baseOptions, deps(healthy(inTenant(tenantId))));
    assert.equal(same.ok, true, String(tenantId));
    assert.equal(statusOf(same).subscription, 'ok');
  }
  // A subscription that is disabled is reported as that, before its tenant is looked at; without --subscription nothing is compared.
  const disabled = await runPreflight(baseOptions, deps(healthy({ 'az account show --subscription': ok(JSON.stringify({ name: 'Contoso subscription', id: 'sub-1', state: 'Disabled', tenantId: 'tenant-2' })) })));
  assert.match(disabled.checks.find((entry) => entry.id === 'subscription').detail, /is Disabled/);
  const none = await runPreflight({ ...baseOptions, subscription: undefined }, deps(healthy(inTenant('tenant-2'))));
  assert.equal(statusOf(none).subscription, 'warn');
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

test('the prerequisite checks hand the fitted capacity to the deployment, and a refusal still stops it', async () => {
  const rows = (free) => ({ 'az cognitiveservices usage list': ok(JSON.stringify([{ name: { value: `OpenAI.GlobalStandard.${DEFAULT_MODEL}` }, currentValue: 3000 - free, limit: 3000 }])) });
  const options = { ...baseOptions, model: DEFAULT_MODEL, modelCapacity: String(DEFAULT_CAPACITY), modelCapacityAuto: true };
  const fitted = await runPreflight(options, deps(healthy(rows(450))));
  assert.equal(fitted.ok, true);
  assert.equal(fitted.checks.find((entry) => entry.id === 'quota').capacity, 450);
  assert.match(formatChecks(fitted.checks), /\[warn\] Model quota[^]*will use 450[^]*Ready to deploy \(1 warning\)/);
  assert.equal((await runPreflight(options, deps(healthy(rows(100))))).ok, false, 'under the minimum the deployment is stopped');
  assert.equal((await runPreflight({ ...options, modelCapacityAuto: false }, deps(healthy(rows(450))))).ok, false, 'a capacity that was typed is not lowered for you');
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
  // The deployment that is recorded is the one this run uses: its quota is in the usage. Another model is a new deployment beside it, which needs quota of its own.
  const same = await runPreflight(baseOptions, deps(healthy({ 'az cognitiveservices': failed('would fail') }), { state: { azure: { modelDeploymentName: 'checklist-gpt-54' } } }));
  assert.match(same.checks.find((entry) => entry.id === 'quota').detail, /already deployed/);
  const moves = await runPreflight({ ...baseOptions, model: DEFAULT_MODEL, modelCapacity: String(DEFAULT_CAPACITY), modelCapacityAuto: true }, deps(healthy({
    'az cognitiveservices usage list': ok(JSON.stringify([{ name: { value: `OpenAI.GlobalStandard.${DEFAULT_MODEL}` }, currentValue: 3000 - 450, limit: 3000 }])),
  }), { state: { azure: { modelDeploymentName: 'checklist-gpt-54' } } }));
  assert.deepEqual([moves.checks.find((entry) => entry.id === 'quota').status, moves.checks.find((entry) => entry.id === 'quota').capacity], ['warn', 450]);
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

test('a capacity is found by its name, whatever the letters, and the reason says what is wrong otherwise', () => {
  const list = [capacity({ id: 'a', displayName: 'Contoso-F8' }), capacity({ id: 'b', displayName: 'Contoso-F64', sku: 'F64' }), capacity({ id: 'c', displayName: 'Sleepy', state: 'Inactive' }), capacity({ id: 'd', displayName: 'Reports', sku: 'PP3' })];
  assert.equal(findCapacityByName(list, ' contoso-f64 ').capacity.id, 'b');
  assert.match(findCapacityByName(list, 'nope').reason, /No Fabric capacity you can use is called "nope"\. The ones that can be used are:\n {2}- Contoso-F8 \(F8, West US 3\) a\n {2}- Contoso-F64 \(F64, West US 3\) b$/);
  assert.match(findCapacityByName(list, 'Sleepy').reason, /Sleepy is Inactive\. Resume it in the Azure portal/);
  assert.match(findCapacityByName(list, 'Reports').reason, /Reports is PP3, which cannot host Fabric items/);
  assert.match(findCapacityByName([...list, capacity({ id: 'e', displayName: 'CONTOSO-f8' })], 'contoso-f8').reason, /More than one Fabric capacity is called "contoso-f8"[^]*--capacity-id[^]*Contoso-F8[^]*CONTOSO-f8/);
  assert.match(findCapacityByName([], 'x').reason, /^No Fabric capacity you can use is called "x"\.$/);
  assert.equal(describeCapacity(capacity()), 'cap-one (F8, West US 3)');
});

test('the capacity check also follows a capacity that was named', async () => {
  const options = { ...baseOptions, capacityId: undefined, capacityName: 'CAP-ONE' };
  const fabricOf = async (scenario, withOptions = options) => (await runPreflight(withOptions, scenario)).checks.find((entry) => entry.id === 'fabric');
  const fine = await fabricOf(deps(healthy()));
  assert.equal(fine.status, 'ok');
  assert.match(fine.detail, /cap-one \(F8, West US 3\)/);
  const missing = await fabricOf(deps(healthy()), { ...options, capacityName: 'nope' });
  assert.equal(missing.status, 'fail');
  assert.match(missing.detail, /No Fabric capacity you can use is called "nope"/);
  assert.match(missing.fix, /--capacity-name/);
  const paused = await fabricOf(deps(healthy(), { fabric: capacities([capacity({ state: 'Inactive' })]) }));
  assert.equal(paused.status, 'fail');
  assert.match(paused.detail, /is Inactive/);
  // With several capacities and nothing said, the fix names the options that choose one.
  const several = await fabricOf(deps(healthy(), { fabric: capacities([capacity({ id: 'a' }), capacity({ id: 'b' })]) }), { ...baseOptions, capacityId: undefined });
  assert.match(several.fix, /--capacity-name <name>, --capacity-id <id> or --workspace-id <id>/);
});

test('a resource group that was chosen must not belong to someone else, because teardown deletes all of it', async () => {
  const options = { ...baseOptions, resourceGroup: 'rg-contoso-ai' };
  const groupOf = (tags) => ok(JSON.stringify({ name: 'rg-contoso-ai', ...(tags ? { tags } : {}) }));
  const look = async (answer, withOptions = options) => {
    const scenario = deps(healthy({ 'az group show': answer }));
    const result = await runPreflight(withOptions, scenario);
    return { entry: result.checks.find((item) => item.id === 'group'), result, scenario };
  };
  const missing = await look(failed("(ResourceGroupNotFound) Resource group 'rg-contoso-ai' could not be found."));
  assert.equal(missing.entry.status, 'ok');
  assert.match(missing.entry.detail, /does not exist yet and will be created/);
  assert.ok(missing.scenario.calls.some((line) => line.startsWith('az group show --name rg-contoso-ai --subscription sub-1')));
  const own = await look(groupOf({ workload: 'semantic-model-checklist', environment: 'envx' }));
  assert.equal(own.entry.status, 'ok');
  assert.match(own.entry.detail, /this environment's own/);
  for (const tags of [{ owner: 'someone' }, { workload: 'semantic-model-checklist', environment: 'another' }, undefined]) {
    const foreign = await look(groupOf(tags));
    assert.equal(foreign.entry.status, 'fail', JSON.stringify(tags));
    assert.match(foreign.entry.detail, /already exists and is not this deployment's/);
    assert.match(foreign.entry.fix, /teardown deletes that whole group/);
    assert.equal(foreign.result.ok, false);
  }
  const unreadable = await look(failed('Authorization failed'));
  assert.equal(unreadable.entry.status, 'fail');
  assert.match(unreadable.entry.detail, /could not look for rg-contoso-ai \(Authorization failed\)/);
  assert.equal(unreadable.result.ok, false, 'a group that cannot be read is never used, because the deployment could not show it to be its own');
  // Nothing is looked up for a group nobody chose, or when step 2 runs alone.
  assert.equal((await runPreflight(baseOptions, deps(healthy()))).checks.some((item) => item.id === 'group'), false);
  assert.equal((await runPreflight({ ...options, skipAzure: true, skipAgents: true }, deps(healthy()))).checks.some((item) => item.id === 'group'), false);
});

test('a Foundry name that was chosen must be free across Azure, which Azure is asked, unless it is the environment\'s own', async () => {
  const options = { ...baseOptions, foundryName: 'contoso-checklist' };
  const look = async (reply, extra = {}, more = {}, withOptions = options) => {
    const scenario = deps(healthy({ 'az rest': reply, ...more }), extra);
    const result = await runPreflight(withOptions, scenario);
    return { entry: result.checks.find((item) => item.id === 'foundry-name'), result, scenario };
  };
  const free = await look(ok(JSON.stringify({ isSubdomainAvailable: true, subdomainName: 'contoso-checklist' })));
  assert.equal(free.entry.status, 'ok');
  const asked = free.scenario.calls.find((line) => line.startsWith('az rest'));
  assert.match(asked, /--method post --url https:\/\/management\.azure\.com\/subscriptions\/sub-1\/providers\/Microsoft\.CognitiveServices\/checkDomainAvailability\?api-version=2023-05-01/);
  assert.match(asked, /"subdomainName":"contoso-checklist"/);
  const taken = await look(ok(JSON.stringify({ isSubdomainAvailable: false, reason: "Please pick a different name. The subdomain name is not available as it's already used by a resource." })));
  assert.equal(taken.entry.status, 'fail');
  assert.match(taken.entry.detail, /contoso-checklist cannot be used: Please pick a different name/);
  assert.match(taken.entry.fix, /unique across Azure/);
  assert.equal(taken.result.ok, false);
  assert.match((await look(ok(JSON.stringify({ isSubdomainAvailable: false, reason: 'Sub domain name should not contain reserved words.' })))).entry.detail, /reserved words/);
  assert.match((await look(ok(JSON.stringify({ isSubdomainAvailable: false })))).entry.detail, /Azure says it is not available/);
  const unreachable = await look(failed('Forbidden'));
  assert.equal(unreachable.entry.status, 'warn');
  assert.equal(unreachable.result.ok, true, 'a name that could not be checked does not stop the deployment');
  // The account of this environment is not "taken": a rerun is never refused by its own name.
  const own = await look(failed('must not be asked'), { state: { azure: { subscription: 'sub-1', accountName: 'contoso-checklist' } } });
  assert.equal(own.entry.status, 'ok');
  assert.match(own.entry.detail, /this environment's own account/);
  assert.equal(own.scenario.calls.some((line) => line.startsWith('az rest')), false);

  // Taken, but by this environment's own account: found in the group the deployment uses, whose tags show it is this deployment's. That is a rerun whose state was not
  // saved (the deployment stopped after the account was created), or one from another machine, or the standalone preflight of a deployed environment.
  const takenAnswer = ok(JSON.stringify({ isSubdomainAvailable: false, reason: 'Please pick a different name. It is already used by a resource.' }));
  const groupTagged = (name, tags) => ok(JSON.stringify({ name, tags }));
  const ours = { workload: 'semantic-model-checklist', environment: 'envx' };
  const unsaved = await look(takenAnswer, {}, { 'az cognitiveservices account show': ok(JSON.stringify({ name: 'contoso-checklist' })), 'az group show': groupTagged('rg-envx-foundry', ours) });
  assert.equal(unsaved.entry.status, 'ok');
  assert.match(unsaved.entry.detail, /this environment's own account, in rg-envx-foundry/);
  assert.ok(unsaved.scenario.calls.some((line) => line.startsWith('az cognitiveservices account show --name contoso-checklist --resource-group rg-envx-foundry --subscription sub-1')));
  const inChosenGroup = await look(takenAnswer, {}, { 'az cognitiveservices account show': ok('{}'), 'az group show': groupTagged('rg-contoso-ai', ours) }, { ...options, resourceGroup: 'rg-contoso-ai' });
  assert.match(inChosenGroup.entry.detail, /in rg-contoso-ai/, 'the group that was chosen is the one looked in');
  const recorded = await look(takenAnswer, { state: { azure: { subscription: 'sub-1', resourceGroupName: 'rg-recorded' } } }, { 'az cognitiveservices account show': ok('{}'), 'az group show': groupTagged('rg-recorded', ours) });
  assert.match(recorded.entry.detail, /in rg-recorded/, 'else the group the state recorded');
  // An account that is not in that group, or in a group that is not this deployment's, is somebody else's and the name stays taken.
  const elsewhere = await look(takenAnswer, {}, { 'az cognitiveservices account show': failed('ResourceNotFound'), 'az group show': groupTagged('rg-envx-foundry', ours) });
  assert.equal(elsewhere.entry.status, 'fail');
  const foreignGroup = await look(takenAnswer, {}, { 'az cognitiveservices account show': ok('{}'), 'az group show': groupTagged('rg-envx-foundry', { owner: 'someone' }) });
  assert.equal(foreignGroup.entry.status, 'fail');
  assert.match(foreignGroup.entry.detail, /contoso-checklist cannot be used: Please pick a different name/);
  // Nothing is asked about a name nobody chose.
  assert.equal((await runPreflight(baseOptions, deps(healthy()))).checks.some((item) => item.id === 'foundry-name'), false);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { APP_LOGIN, APP_SCOPE, expectedAgents, formatSmoke, parseSmokeArgs, readRayfinSecrets, runSmoke, withRetry } from '../scripts/smoke.mjs';
import { SIGNIN_SCOPES } from '../scripts/deploy.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
// What the app declares and the agents it needs are read from where they are declared, so a secret or an agent that is added there is expected here without another change.
const DECLARED = [...readFileSync(join(root, 'rayfin-app', 'rayfin', 'rayfin.yml'), 'utf8').matchAll(/^\s*- name: ([A-Z][A-Z0-9_]*)\s*$/gm)].map((match) => match[1]);
const AGENTS = JSON.parse(readFileSync(join(root, 'infra', 'foundry-native', 'agents.json'), 'utf8')).agents.map((agent) => agent.name);
const SUB = '00000000-0000-4000-8000-0000000000aa';
const WS = '00000000-0000-4000-8000-0000000000bb';
const ITEM = '00000000-0000-4000-8000-0000000000cc';
const CAP = '00000000-0000-4000-8000-000000000a01';
const SIGNIN_APP = '11111111-1111-4111-8111-111111111111';
const FOUNDRY_APP = '22222222-2222-4222-8222-222222222222';
const HOSTING = 'https://example-app-0000000000-westus3.webapp.fabricapps.net';
const ACCOUNT_ID = `/subscriptions/${SUB}/resourceGroups/rg-testenv-foundry/providers/Microsoft.CognitiveServices/accounts/aif-testenv-abc`;
const POWER_BI = '00000009-0000-0000-c000-000000000000';
const DAY = 86_400_000;
const NOW = Date.parse('2026-11-03T08:00:00Z');

const stateFixture = () => ({
  azure: { subscription: SUB, resourceGroupName: 'rg-testenv-foundry', accountName: 'aif-testenv-abc', accountResourceId: ACCOUNT_ID, modelDeploymentName: 'checklist-gpt-54' },
  servicePrincipal: { displayName: 'sp-testenv-rayfin', clientId: FOUNDRY_APP, objectId: '33333333-3333-4333-8333-333333333333', clientSecret: 'never printed' },
  userSignIn: { clientId: SIGNIN_APP, displayName: 'sp-testenv-rayfin-signin' },
  rayfin: { workspaceId: WS, itemId: ITEM, itemName: 'app', hostingUrl: HOSTING, apiUrl: 'https://api.invalid/', publishableKey: 'pk-secret-key', workspaceCreated: true },
});
// The same deployment, its app deployed this many minutes before NOW.
const deployedMinutesAgo = (minutes) => {
  const state = stateFixture();
  state.rayfin.deployedAt = new Date(NOW - minutes * 60_000).toISOString();
  return state;
};

const signInApp = () => ({
  id: 'obj-signin', appId: SIGNIN_APP, displayName: 'sp-testenv-rayfin-signin', signInAudience: 'AzureADMyOrg',
  spa: { redirectUris: [HOSTING, `${HOSTING}/redirect.html`, 'http://localhost:5173'] },
  web: { implicitGrantSettings: { enableAccessTokenIssuance: false, enableIdTokenIssuance: false } },
  requiredResourceAccess: [{ resourceAppId: POWER_BI, resourceAccess: SIGNIN_SCOPES.map((_, index) => ({ id: `scope-${index}`, type: 'Scope' })) }],
  passwordCredentials: [],
});

// The argument forms the Azure CLI accepts for each call, as verified against real resources (it refuses --ids on "account show", for one).
// A call in any other form is answered like the CLI does and is reported by the test that made it.
function azForms(recorded) {
  const { azure, servicePrincipal } = recorded;
  return {
    'group show': { '--name': azure.resourceGroupName, '--subscription': azure.subscription },
    'cognitiveservices account show': { '--name': azure.accountName, '--resource-group': azure.resourceGroupName, '--subscription': azure.subscription },
    'cognitiveservices account deployment show': { '--name': azure.accountName, '--resource-group': azure.resourceGroupName, '--deployment-name': azure.modelDeploymentName, '--subscription': azure.subscription },
    'role assignment list': { '--assignee': servicePrincipal.objectId, '--scope': azure.accountResourceId, '--subscription': azure.subscription },
  };
}

// Everything healthy; a test changes the one thing it is about. Every call is recorded, and nothing leaves the process.
function scenario(change = {}) {
  const state = stateFixture();
  const calls = [];
  const violations = [];
  const world = {
    group: { location: 'swedencentral', tags: { workload: 'semantic-model-checklist', environment: 'testenv' } },
    account: { name: 'aif-testenv-abc', kind: 'AIServices', properties: { provisioningState: 'Succeeded', disableLocalAuth: true } },
    modelDeployment: { properties: { provisioningState: 'Succeeded', model: { name: 'gpt-5.4', version: '2026-03-05' } }, sku: { capacity: 500 } },
    roles: [{ roleDefinitionName: 'Foundry User' }],
    foundryApp: { id: 'obj-foundry', displayName: 'sp-testenv-rayfin', passwordCredentials: [{ endDateTime: new Date(Date.now() + 300 * DAY).toISOString() }] },
    signInApp: signInApp(),
    consent: true,
    items: [{ id: ITEM, type: 'AppBackend', displayName: 'app' }, { id: 'db', type: 'SQLDatabase', displayName: 'app' }, { id: 'fn', type: 'UserDataFunction', displayName: 'app' }, { id: 'ep', type: 'SQLEndpoint', displayName: 'app' }],
    workspace: { status: 200, json: { displayName: 'W', capacityId: CAP } },
    capacities: [{ id: CAP, displayName: 'cap-one', sku: 'F8', state: 'Active', region: 'West US 3' }],
    http: async () => ({ status: 401 }),
    hosted: { sections: [{ id: 's1' }, { id: 's2' }], run: null, owner: 'o', auth: { clientId: SIGNIN_APP } },
    status: { ready: true, model: 'checklist-gpt-54', agents: AGENTS, missing: [], message: '' },
    connect: undefined,
    secretNames: DECLARED,
    tokenError: undefined,
    ...change,
  };
  const sleeps = [];
  const closed = [];
  const answer = (stdout) => ({ status: 0, stdout: JSON.stringify(stdout), stderr: '' });
  const deps = {
    state: change.state ?? state,
    az: (args) => {
      calls.push(`az ${args.slice(0, 4).join(' ')}`);
      const line = args.join(' ');
      const firstFlag = args.findIndex((arg) => arg.startsWith('-'));
      const form = args.slice(0, firstFlag < 0 ? args.length : firstFlag).join(' ');
      const expected = azForms(change.state ?? state)[form];
      if (expected) {
        const given = {};
        for (let i = firstFlag; i >= 0 && i < args.length; i += 2) given[args[i]] = args[i + 1];
        const { '-o': output, ...flags } = given;
        if (output !== 'json' || JSON.stringify(flags, Object.keys(flags).sort()) !== JSON.stringify(expected, Object.keys(expected).sort())) {
          violations.push(`"az ${line}" is not the form of "az ${form}" that was verified: ${JSON.stringify(expected)} -o json`);
          return { status: 2, stdout: '', stderr: `ERROR: the following arguments are required: ${Object.keys(expected).join(', ')}\n\nhttps://aka.ms/cli_ref\nRead more about the command in reference docs` };
        }
      }
      if (line.startsWith('group show')) return answer(world.group);
      if (line.startsWith('cognitiveservices account show')) return answer(world.account);
      if (line.startsWith('cognitiveservices account deployment show')) return answer(world.modelDeployment);
      if (line.startsWith('role assignment list')) return answer(world.roles);
      if (line.startsWith('account show')) return world.signedInTenant === undefined ? { status: 1, stdout: '', stderr: 'ERROR: unscripted account show' } : { status: 0, stdout: `${world.signedInTenant}\n`, stderr: '' };
      return { status: 1, stdout: '', stderr: `ERROR: unscripted ${line}` };
    },
    graph: (method, route) => {
      calls.push(`graph ${method} ${route.split('?')[0]}`);
      if (route.startsWith('/applications?') && route.includes(FOUNDRY_APP)) return { value: world.foundryApp ? [world.foundryApp] : [] };
      if (route.startsWith('/applications?') && route.includes(SIGNIN_APP)) return { value: world.signInApp ? [world.signInApp] : [] };
      if (route.startsWith('/servicePrincipals?')) return { value: [{ id: route.includes(POWER_BI) ? '44444444-4444-4444-8444-444444444444' : '55555555-5555-4555-8555-555555555555' }] };
      if (route.startsWith('/oauth2PermissionGrants?')) return { value: world.consent ? [{ consentType: 'AllPrincipals', scope: SIGNIN_SCOPES.join(' ') }] : [] };
      throw new Error(`unscripted graph ${method} ${route}`);
    },
    fabric: async (method, route) => {
      calls.push(`fabric ${method} ${route}`);
      if (route === `/workspaces/${WS}/items`) return { status: 200, json: { value: world.items } };
      if (route === `/workspaces/${WS}`) return world.workspace;
      if (route === '/capacities') return world.capacities instanceof Error ? { status: 403, json: {} } : { status: 200, json: { value: world.capacities } };
      return { status: 404, json: {} };
    },
    http: async (url, init) => { calls.push(`http ${url}`); assert.equal(init.redirect, 'manual'); return world.http(url, init); },
    secrets: async ({ itemId }) => {
      calls.push('secrets');
      assert.equal(itemId, ITEM);
      if (world.secretNames instanceof Error) throw world.secretNames;
      return world.secretNames === 'other-app' ? { otherApp: true, declared: DECLARED } : { names: world.secretNames, declared: DECLARED };
    },
    token: (scope) => {
      calls.push(`token ${scope}`);
      if (world.tokenError) throw world.tokenError;
      return 'entra-token-value';
    },
    connect: world.connect ?? (async (connection) => {
      calls.push('connect');
      assert.equal(connection.entraToken, 'entra-token-value');
      return {
        invoke: async (name) => { calls.push(`invoke ${name}`); const value = name === 'getHostedState' ? world.hosted : world.status; if (value instanceof Error) throw value; return value; },
        close: async () => { closed.push(true); },
      };
    }),
    sleep: async (ms) => { sleeps.push(ms); },
    now: () => NOW,
    log: () => {},
    statusAttempts: 3, statusWaitMs: 5,
    retry: { attempts: 3, waitMs: 7 },
  };
  return { deps, calls, sleeps, closed, world, violations };
}

const run = async (change, options = {}) => {
  const s = scenario(change);
  const result = await runSmoke({ environment: 'testenv', ...options }, s.deps);
  assert.deepEqual(s.violations, [], 'every Azure CLI call must be in a form the CLI accepts');
  return { ...result, ...s };
};
const byId = (result) => Object.fromEntries(result.checks.map((entry) => [entry.id, entry]));
const statuses = (result) => Object.fromEntries(result.checks.map((entry) => [entry.id, entry.status]));

test('a healthy deployment passes every check, asks the app itself, ends the session it opened, and prints no secret', async () => {
  const result = await run();
  assert.equal(result.ok, true);
  assert.deepEqual(statuses(result), {
    state: 'ok', group: 'ok', foundry: 'ok', model: 'ok', role: 'ok', secret: 'ok', signin: 'ok', consent: 'ok', fabric: 'ok', capacity: 'ok', hosting: 'ok', secrets: 'ok',
    'app-signin': 'ok', 'app-state': 'ok', 'app-foundry': 'ok',
  });
  assert.deepEqual(result.calls.filter((call) => /^(connect|invoke|token)/.test(call)), [`token ${APP_SCOPE}`, 'connect', 'invoke getHostedState', 'invoke foundryStatus']);
  assert.deepEqual(result.closed, [true]);
  const text = JSON.stringify(result.checks) + formatSmoke(result.checks);
  for (const secret of ['entra-token-value', 'pk-secret-key', 'never printed']) assert.ok(!text.includes(secret), `${secret} must not appear`);
  assert.match(formatSmoke(result.checks), /All checks passed: the deployed app answers, its database works and its Foundry agents are ready\./);
});

test('nothing recorded means nothing is checked, and the message names the step to run', async () => {
  for (const [change, expected] of [
    [{ azure: undefined }, /Azure and Foundry \(step 1/],
    [{ servicePrincipal: undefined }, /the agent identity/],
    [{ rayfin: { workspaceId: WS } }, /the Fabric app \(step 2/],
  ]) {
    const s = scenario();
    const state = { ...s.deps.state, ...change };
    const result = await runSmoke({ environment: 'testenv' }, { ...s.deps, state });
    assert.equal(result.ok, false);
    assert.equal(result.checks.length, 1);
    assert.match(result.checks[0].detail, expected);
    assert.match(result.checks[0].detail, /environment "testenv"/);
    assert.deepEqual(s.calls, [], 'no cloud call was made');
  }
});

const TENANT = '11111111-2222-4333-8444-555555555555';
const OTHER_TENANT = '99999999-8888-4777-8666-555555555555';
const inTenant = () => ({ ...stateFixture(), servicePrincipal: { ...stateFixture().servicePrincipal, tenantId: TENANT } });

test('a sign-in to another tenant is reported first and once, and nothing is looked for in the wrong place', async () => {
  const result = await run({ state: inTenant(), signedInTenant: OTHER_TENANT });
  assert.equal(result.ok, false);
  assert.deepEqual(statuses(result), { state: 'ok', tenant: 'fail' });
  assert.equal(byId(result).tenant.detail, `signed in to the tenant ${OTHER_TENANT}, but the environment "testenv" is in the tenant ${TENANT}, so the other checks would look in the wrong place`);
  assert.equal(byId(result).tenant.fix, `az account set --subscription ${SUB}   (or, when "az account list" no longer shows that subscription: az login --tenant ${TENANT})`);
  assert.deepEqual(result.calls, ['az account show --query tenantId'], 'no other call was made');
  assert.match(formatSmoke(result.checks), /\[FAIL\] Azure CLI tenant[^]*az account set --subscription 00000000-0000-4000-8000-0000000000aa[^]*az login --tenant 11111111-2222-4333-8444-555555555555/);
});

test('the tenant is no problem when it is the same, in another letter case, or cannot be read, and an environment recorded without one is not asked', async () => {
  for (const signedInTenant of [TENANT, TENANT.toUpperCase(), undefined]) {
    const result = await run({ state: inTenant(), signedInTenant });
    assert.equal(result.ok, true, String(signedInTenant));
    assert.ok(!('tenant' in statuses(result)), 'a tenant that is right adds no line to the report');
    assert.equal(result.calls.includes('az account show --query tenantId'), true);
  }
  const unrecorded = await run({ signedInTenant: OTHER_TENANT });
  assert.equal(unrecorded.ok, true);
  assert.ok(!unrecorded.calls.some((call) => call.startsWith('az account show')));
});

test('a failed command is reported with what it said, not only that it failed', async () => {
  const s = scenario();
  const failed = Object.assign(new Error('az rest --method GET failed (exit 1).\nWARNING: a warning\nERROR: Request failed with status code 429'), { detail: 'WARNING: a warning\nERROR: Request failed with status code 429' });
  s.deps.graph = () => { throw failed; };
  const result = await runSmoke({ environment: 'testenv', skipApp: true }, s.deps);
  assert.equal(byId(result).secret.status, 'fail');
  assert.equal(byId(result).secret.detail, 'az rest --method GET failed (exit 1): ERROR: Request failed with status code 429');

  s.deps.graph = () => { throw new Error('plain failure\nsecond line'); };
  assert.equal(byId(await runSmoke({ environment: 'testenv', skipApp: true }, s.deps)).secret.detail, 'plain failure', 'an error that is not a failed command is reported as before');
});

test('Azure problems are named: tags, provisioning, API keys, the model deployment and the role of the agent identity', async () => {
  const wrongTags = await run({ group: { location: 'x', tags: { workload: 'other', environment: 'testenv' } } });
  assert.match(byId(wrongTags).group.detail, /not tagged as this deployment's/);
  assert.equal(wrongTags.ok, false);

  const failed = await run({ account: { name: 'a', kind: 'AIServices', properties: { provisioningState: 'Failed', disableLocalAuth: true } } });
  assert.deepEqual([byId(failed).foundry.status, byId(failed).foundry.detail], ['fail', 'a is Failed']);

  const keys = await run({ account: { name: 'a', kind: 'AIServices', properties: { provisioningState: 'Succeeded', disableLocalAuth: false } } });
  assert.equal(byId(keys).foundry.status, 'warn');
  assert.equal(keys.ok, true, 'a warning does not fail the check');

  const notDone = await run({ modelDeployment: { properties: { provisioningState: 'Creating' }, sku: {} } });
  assert.equal(byId(notDone).model.status, 'fail');

  const noRole = await run({ roles: [{ roleDefinitionName: 'Reader' }] });
  assert.equal(byId(noRole).role.status, 'fail');
  assert.match(byId(noRole).role.detail, /no Foundry User role[^]*\(it has: Reader\)/);
  assert.equal((await run({ roles: [{ roleDefinitionName: 'Azure AI User' }] })).ok, true, 'the earlier name of the role counts too');
  assert.equal((await run({ roles: [] })).checks.find((entry) => entry.id === 'role').detail.includes('none'), true);

  const missingGroup = scenario();
  missingGroup.deps.az = () => ({ status: 3, stdout: '', stderr: 'ERROR: (ResourceGroupNotFound) Resource group could not be found.\nWARNING: x' });
  const result = await runSmoke({ environment: 'testenv', skipApp: true }, missingGroup.deps);
  assert.match(result.checks.find((entry) => entry.id === 'group').detail, /resource group rg-testenv-foundry: ERROR: \(ResourceGroupNotFound\)/);
});

test('a refusal of the Azure CLI is reported by its ERROR line, not by the documentation links it ends with, and a form it would refuse is caught', async () => {
  const usage = scenario();
  usage.deps.az = () => ({ status: 2, stdout: '', stderr: 'ERROR: the following arguments are required: --resource-group/-g, --name/-n\n\nExamples from command\'s help:\naz cognitiveservices account show --name x\nShow account information.\n\nhttps://aka.ms/cli_ref\nRead more about the command in reference docs\n' });
  const result = await runSmoke({ environment: 'testenv', skipApp: true }, usage.deps);
  assert.equal(byId(result).foundry.detail, 'Foundry account: ERROR: the following arguments are required: --resource-group/-g, --name/-n');

  // The form the CLI refused on a real account: the fake answers it like the CLI does, and records it.
  const wrong = scenario();
  const strict = wrong.deps.az;
  const refused = strict(['cognitiveservices', 'account', 'show', '--ids', ACCOUNT_ID, '-o', 'json']);
  assert.equal(refused.status, 2);
  assert.equal(wrong.violations.length, 1);
  assert.match(wrong.violations[0], /az cognitiveservices account show --ids/);
});

test('the secret of the agent identity must exist, be valid, and is flagged a month before it expires', async () => {
  assert.equal(byId(await run({ foundryApp: undefined })).secret.detail, 'the Foundry app registration no longer exists');
  const expired = await run({ foundryApp: { displayName: 'sp', passwordCredentials: [{ endDateTime: new Date(Date.now() - DAY).toISOString() }] } });
  assert.deepEqual([byId(expired).secret.status, expired.ok], ['fail', false]);
  const soon = await run({ foundryApp: { displayName: 'sp', passwordCredentials: [{ endDateTime: new Date(Date.now() + 10 * DAY + 3600_000).toISOString() }] } });
  assert.equal(byId(soon).secret.status, 'warn');
  assert.match(byId(soon).secret.detail, /expires in 10 days/);
  const two = await run({ foundryApp: { displayName: 'sp', passwordCredentials: [{ endDateTime: new Date(Date.now() - DAY).toISOString() }, { endDateTime: new Date(Date.now() + 200 * DAY).toISOString() }, { endDateTime: new Date(Date.now() + 100 * DAY).toISOString() }] } });
  assert.match(byId(two).secret.detail, /2 valid secrets; the newest expires /);
});

test('the sign-in registration is compared with what the app needs, and consent is reported without ever failing the check', async () => {
  const missingUri = signInApp();
  missingUri.spa.redirectUris = [HOSTING];
  const uri = await run({ signInApp: missingUri });
  assert.equal(byId(uri).signin.status, 'fail');
  assert.match(byId(uri).signin.detail, new RegExp(`redirect URI ${HOSTING.replace(/\./g, '\\.')}/redirect\\.html is missing`));

  const implicit = signInApp();
  implicit.web.implicitGrantSettings.enableIdTokenIssuance = true;
  implicit.signInAudience = 'AzureADMultipleOrgs';
  implicit.requiredResourceAccess[0].resourceAccess.length = 2;
  const drifted = byId(await run({ signInApp: implicit })).signin;
  assert.equal(drifted.status, 'fail');
  for (const part of [/implicit grant is switched on/, /audience is AzureADMultipleOrgs/, /2 of 6 Power BI permissions/]) assert.match(drifted.detail, part);
  assert.match(drifted.fix, /Run step 2 again/);

  assert.equal(byId(await run({ signInApp: undefined })).signin.status, 'fail');
  const secret = signInApp();
  secret.passwordCredentials = [{ keyId: 'k' }];
  assert.equal(byId(await run({ signInApp: secret })).signin.status, 'warn');

  const noConsent = await run({ consent: false });
  assert.equal(byId(noConsent).consent.status, 'warn');
  assert.match(byId(noConsent).consent.fix, /deploy-rayfin\.mjs --grant-admin-consent/);
  assert.equal(noConsent.ok, true);

  const skipped = scenario();
  const state = stateFixture();
  delete state.userSignIn;
  const result = await runSmoke({ environment: 'testenv' }, { ...skipped.deps, state, connect: async () => ({ invoke: async (name) => (name === 'getHostedState' ? { sections: [{}], auth: null } : { ready: true, model: 'checklist-gpt-54', agents: AGENTS }), close: async () => {} }) });
  assert.equal(byId(result).signin.status, 'warn');
  assert.match(byId(result).signin.detail, /--skip-signin/);
  assert.equal(byId(result).consent, undefined, 'no consent check without a sign-in app');
  assert.equal(byId(result)['app-state'].status, 'warn', 'an app without sign-in is what --skip-signin asked for');
});

test('the Fabric items and the capacity are checked, and a paused capacity explains the rest instead of failing it', async () => {
  const noDatabase = await run({ items: [{ id: ITEM, type: 'AppBackend', displayName: 'app' }, { id: 'fn', type: 'UserDataFunction', displayName: 'app' }] });
  assert.match(byId(noDatabase).fabric.detail, /no SQLDatabase item/);
  const noApp = await run({ items: [{ id: 'db', type: 'SQLDatabase', displayName: 'app' }] });
  assert.equal(byId(noApp).fabric.detail, 'the app item is not in the workspace any more');
  const otherName = await run({ items: [{ id: ITEM, type: 'AppBackend', displayName: 'app' }, { id: 'db', type: 'SQLDatabase', displayName: 'another app' }, { id: 'fn', type: 'UserDataFunction', displayName: 'app' }] });
  assert.match(byId(otherName).fabric.detail, /no SQLDatabase item/, 'a database of another app does not count');

  const paused = await run({ capacities: [{ id: CAP, displayName: 'cap-one', sku: 'F8', state: 'Inactive', region: 'x' }] });
  assert.deepEqual([byId(paused).capacity.status, paused.ok], ['fail', false]);
  assert.match(byId(paused).capacity.detail, /cap-one is Inactive/);
  assert.equal(byId(paused).hosting.status, 'warn');
  assert.deepEqual(paused.calls.filter((call) => /^(http|connect|invoke)/.test(call)), [], 'the paused app is neither fetched nor signed in to');

  const unreadable = await run({ capacities: new Error('forbidden') });
  assert.match(byId(unreadable).capacity.detail, /state cannot be read with your account/);
  assert.equal(unreadable.ok, true);
  const noCapacity = await run({ workspace: { status: 200, json: { displayName: 'W' } } });
  assert.match(byId(noCapacity).capacity.detail, /has no capacity/);
  const gone = await run({ workspace: { status: 404, json: {} } });
  assert.match(byId(gone).capacity.detail, /workspace cannot be read \(HTTP 404\)/);
});

test('the hosted UI must refuse a caller who is not signed in; a UI that answers, or none at all, is reported', async () => {
  assert.match(byId(await run({})).hosting.detail, /answers HTTP 401 without a sign-in: the UI is protected/);
  const open = await run({ http: async () => ({ status: 200 }) });
  assert.deepEqual([byId(open).hosting.status, open.ok], ['warn', true]);
  const error = await run({ http: async () => ({ status: 500 }) });
  assert.equal(byId(error).hosting.status, 'fail');
  const silent = await run({ http: async () => { throw Object.assign(new Error('fetch failed'), { cause: { code: 'ENOTFOUND' } }); } });
  assert.match(byId(silent).hosting.detail, /does not answer \(ENOTFOUND\)/);
  assert.match(byId(silent).hosting.fix, /capacity may be paused/);
  assert.equal(silent.calls.filter((call) => call.startsWith('http ')).length, 3, 'a network error is asked again (the test allows 3 attempts)');

  // A new address that needs a moment: the second attempt answers, and that is what is judged; an answer is never asked twice.
  let attempts = 0;
  const slow = await run({ http: async () => { if (++attempts < 2) throw Object.assign(new Error('fetch failed'), { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } }); return { status: 401 }; } });
  assert.match(byId(slow).hosting.detail, /answers HTTP 401 without a sign-in/);
  assert.equal(attempts, 2);
  assert.equal(error.calls.filter((call) => call.startsWith('http ')).length, 1, 'an HTTP 500 is an answer: it is not asked again');
});

test('a hosting address that Fabric refuses because the capacity is over its limits is told as that, and a new deployment is not advised', async () => {
  const body = JSON.stringify({ code: 'CapacityLimitExceeded', message: 'Unable to complete the action because your organization’s Fabric compute capacity has exceeded its limits. Try again later.' });
  const refused = await run({ http: async () => ({ status: 429, text: async () => body }) });
  assert.deepEqual([byId(refused).hosting.status, refused.ok], ['fail', false]);
  assert.match(byId(refused).hosting.detail, /answered HTTP 429: Fabric says the capacity is over its limits/);
  assert.match(byId(refused).hosting.fix, /scale it up/);
  assert.match(byId(refused).hosting.fix, /running step 2 again does not help/);
  assert.equal(refused.calls.filter((call) => call.startsWith('http ')).length, 1, 'an HTTP 429 is an answer: it is not asked again');
  // A 429 that does not say so, or whose body cannot be read, keeps the ordinary advice.
  const plain = await run({ http: async () => ({ status: 429, text: async () => 'slow down' }) });
  assert.deepEqual([byId(plain).hosting.status, byId(plain).hosting.detail, byId(plain).hosting.fix], ['fail', `${HOSTING} answered HTTP 429`, 'Run step 2 again.']);
  const unreadable = await run({ http: async () => ({ status: 429, text: async () => { throw new Error('connection reset'); } }) });
  assert.equal(byId(unreadable).hosting.fix, 'Run step 2 again.');
  const bare = await run({ http: async () => ({ status: 429 }) });
  assert.equal(byId(bare).hosting.fix, 'Run step 2 again.');
});

test('right after a deployment the address of the app is waited for and, if it still does not answer, that is a warning; later it is a failure', async () => {
  const httpCalls = (result) => result.calls.filter((call) => call.startsWith('http ')).length;
  const unreachable = async () => { throw Object.assign(new Error('fetch failed'), { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } }); };

  // A new address that never answers within the wait: a warning that says what it is and how to check again, and the check as a whole still passes.
  const fresh = await run({ state: deployedMinutesAgo(2), http: unreachable });
  assert.deepEqual([byId(fresh).hosting.status, fresh.ok], ['warn', true]);
  assert.match(byId(fresh).hosting.detail, /does not answer yet \(UND_ERR_CONNECT_TIMEOUT\): a new address can take several minutes/);
  assert.equal(byId(fresh).hosting.fix, 'Run this check again in a few minutes: node scripts/smoke.mjs --environment testenv');
  assert.equal(httpCalls(fresh), 3, 'the test allows 3 attempts');

  // The same address 20 minutes after the deployment is not new any more.
  const old = await run({ state: deployedMinutesAgo(20), http: unreachable });
  assert.deepEqual([byId(old).hosting.status, old.ok], ['fail', false]);
  assert.match(byId(old).hosting.detail, /does not answer \(UND_ERR_CONNECT_TIMEOUT\)/);

  // An error page of the edge, before the new address has reached it, is not the app's answer: it is asked again until the app answers.
  const answers = [404, 502, 401];
  const edge = await run({ state: deployedMinutesAgo(1), http: async () => ({ status: answers.shift() }) });
  assert.match(byId(edge).hosting.detail, /answers HTTP 401 without a sign-in: the UI is protected/);
  assert.equal(httpCalls(edge), 3);
  const stuck = await run({ state: deployedMinutesAgo(1), http: async () => ({ status: 404 }) });
  assert.deepEqual([byId(stuck).hosting.status, stuck.ok], ['warn', true]);
  assert.match(byId(stuck).hosting.detail, /does not answer yet \(HTTP 404 from the edge, not from the app\)/);

  // Not new: a 404 is the answer. New: an answer of the app itself (401, 403, an open page) is final at once.
  const settled = await run({ state: deployedMinutesAgo(60), http: async () => ({ status: 404 }) });
  assert.deepEqual([byId(settled).hosting.status, httpCalls(settled)], ['fail', 1]);
  const open = await run({ state: deployedMinutesAgo(1), http: async () => ({ status: 200 }) });
  assert.deepEqual([byId(open).hosting.status, httpCalls(open)], ['warn', 1]);
  assert.match(byId(open).hosting.detail, /answered HTTP 200 without a sign-in/);

  // A time that is missing, unreadable or in the future does not make an address new.
  for (const deployedAt of [undefined, 'not a date', new Date(NOW + 3_600_000).toISOString()]) {
    const state = stateFixture();
    state.rayfin.deployedAt = deployedAt;
    assert.equal(byId(await run({ state, http: unreachable })).hosting.status, 'fail', String(deployedAt));
  }
});

test('how long an address that does not answer is waited for: 12 tries 15 s apart for a new app, 6 tries 10 s apart for an older one', async () => {
  const unreachable = async () => { throw Object.assign(new Error('fetch failed'), { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } }); };
  for (const [state, tries, wait, status] of [[deployedMinutesAgo(2), 12, 15_000, 'warn'], [deployedMinutesAgo(120), 6, 10_000, 'fail']]) {
    const s = scenario({ state, http: unreachable });
    s.deps.retry = {};
    const result = await runSmoke({ environment: 'testenv', skipApp: true }, s.deps);
    assert.equal(s.calls.filter((call) => call.startsWith('http ')).length, tries);
    assert.deepEqual(s.sleeps, Array(tries - 1).fill(wait));
    assert.equal(byId(result).hosting.status, status);
  }
  // A streak that ends within the patience is not a problem: four refusals in a row, then the answer (seen on a real address that had answered twice before).
  let refused = 0;
  const streak = scenario({ state: deployedMinutesAgo(120), http: async () => { if (++refused <= 4) return unreachable(); return { status: 401 }; } });
  streak.deps.retry = {};
  const result = await runSmoke({ environment: 'testenv', skipApp: true }, streak.deps);
  assert.equal(byId(result).hosting.status, 'ok');
  assert.equal(refused, 5);
});

test('the app itself is only asked when it can be: --skip-app, and a deployment that did not record its address, ask nothing', async () => {
  const skipped = await run({}, { skipApp: true });
  assert.equal(byId(skipped)['app'].status, 'warn');
  assert.deepEqual(skipped.calls.filter((call) => /^(connect|invoke)/.test(call)), []);
  assert.match(formatSmoke(skipped.checks), /No problem found[^]*the app itself was not asked/);

  const s = scenario();
  const state = stateFixture();
  delete state.rayfin.apiUrl;
  const result = await runSmoke({ environment: 'testenv' }, { ...s.deps, state });
  assert.match(byId(result).app.detail, /not recorded/);
  assert.match(byId(result).app.fix, /deploy-rayfin\.mjs/);
  assert.equal(result.ok, true);
});

test('a session that cannot be opened is a warning that skips the two checks of the app, a refusal is not repeated, and a slow start is waited for', async () => {
  const refused = scenario();
  let attempts = 0;
  refused.deps.connect = async () => { attempts++; throw Object.assign(new Error('Item Execute permission is required.'), { code: 'INSUFFICIENT_PERMISSIONS' }); };
  const denied = await runSmoke({ environment: 'testenv' }, refused.deps);
  assert.equal(attempts, 1, 'a refusal does not change by waiting');
  assert.deepEqual([byId(denied)['app-signin'].status, denied.ok], ['warn', true]);
  assert.match(byId(denied)['app-signin'].detail, /Item Execute permission is required/);
  assert.equal(byId(denied)['app-state'], undefined);
  assert.equal(byId(denied)['app-foundry'], undefined);

  const slow = scenario();
  let tries = 0;
  const ready = slow.deps.connect;
  slow.deps.connect = async (connection) => { if (++tries < 3) throw Object.assign(new Error('Entra token exchange failed.'), { code: 'TOKEN_EXCHANGE_FAILED' }); return ready(connection); };
  const started = await runSmoke({ environment: 'testenv' }, slow.deps);
  assert.equal(tries, 3);
  assert.deepEqual(slow.sleeps, [7, 7], 'waited between the attempts');
  assert.equal(byId(started)['app-foundry'].status, 'ok');

  const never = scenario();
  never.deps.connect = async () => { throw Object.assign(new Error('Entra token exchange failed.'), { code: 'TOKEN_EXCHANGE_FAILED' }); };
  assert.equal(byId(await runSmoke({ environment: 'testenv' }, never.deps))['app-signin'].status, 'warn', 'after the last attempt');
});

test('the app\'s own state must show a checklist, a database that answers and the sign-in this deployment registered', async () => {
  assert.equal(byId(await run({ hosted: { sections: [], auth: { clientId: SIGNIN_APP } } }))['app-state'].detail, 'the app has no checklist');
  const noAuth = byId(await run({ hosted: { sections: [{}], auth: null } }))['app-state'];
  assert.deepEqual([noAuth.status, /USER_AUTH_CLIENT_ID or FOUNDRY_TENANT_ID secret is missing/.test(noAuth.detail)], ['fail', true]);
  const other = byId(await run({ hosted: { sections: [{}], auth: { clientId: '99999999-9999-4999-8999-999999999999' } } }))['app-state'];
  assert.match(other.detail, /another registration than the one this deployment created/);
  assert.equal(byId(await run({ hosted: { sections: [{}], auth: { clientId: SIGNIN_APP.toUpperCase() } } }))['app-state'].status, 'ok', 'the client id is compared without regard to case');
  const broken = await run({ hosted: new Error('The database did not answer') });
  assert.equal(byId(broken)['app-state'].status, 'fail');
  assert.match(byId(broken)['app-state'].detail, /database did not answer/);
  assert.deepEqual(broken.closed, [true], 'the session is ended even when a check fails');
});

test('the app must find its Foundry agents: a role that is still on its way is waited for, anything else is named', async () => {
  const waiting = scenario();
  let asked = 0;
  waiting.deps.connect = async () => ({
    invoke: async (name) => {
      if (name === 'getHostedState') return { sections: [{}], auth: { clientId: SIGNIN_APP } };
      return ++asked < 3 ? { ready: false, model: 'checklist-gpt-54', agents: [], missing: [], message: 'Foundry refused the app (403)' } : { ready: true, model: 'checklist-gpt-54', agents: AGENTS };
    },
    close: async () => {},
  });
  const result = await runSmoke({ environment: 'testenv' }, waiting.deps);
  assert.equal(asked, 3);
  assert.deepEqual(waiting.sleeps, [5, 5]);
  assert.equal(byId(result)['app-foundry'].status, 'ok');

  const stuck = await run({ status: { ready: false, model: 'm', agents: [], missing: ['smc-native-dax-reviewer'], message: 'Missing Foundry agents: smc-native-dax-reviewer. Run the deployment script.' } });
  assert.deepEqual([byId(stuck)['app-foundry'].status, stuck.ok], ['fail', false]);
  assert.match(byId(stuck)['app-foundry'].detail, /Missing Foundry agents: smc-native-dax-reviewer/);
  assert.equal(stuck.calls.filter((call) => call === 'invoke foundryStatus').length, 3, 'asked the configured number of times');
  assert.match(byId(stuck)['app-foundry'].fix, /troubleshooting/);

  assert.match(byId(await run({ status: { ready: true, model: 'another-model', agents: AGENTS } }))['app-foundry'].detail, /uses the model deployment "another-model", not "checklist-gpt-54"/);
  assert.equal(byId(await run({ status: { ready: true, model: 'checklist-gpt-54', agents: AGENTS.slice(1) } }))['app-foundry'].detail, `${AGENTS.length - 1} of ${AGENTS.length} agents were found`);
  assert.equal(byId(await run({ status: { ready: false, model: '', agents: [], missing: [], message: '' } }))['app-foundry'].detail, 'the app says its Foundry agents are not ready');
});

test('the number of agents the app must find is the number the manifest lists, and what is missing is named', async () => {
  assert.deepEqual(expectedAgents(), AGENTS);
  assert.ok(AGENTS.length >= 8 && AGENTS.includes('smc-native-improver') && AGENTS.includes('smc-native-question-writer') && AGENTS.includes('smc-native-evaluator'), 'the new agents are in the manifest');
  const healthy = await run({ status: { ready: true, model: 'checklist-gpt-54', agents: AGENTS } });
  assert.equal(byId(healthy)['app-foundry'].detail, `ready from inside the app: model checklist-gpt-54, ${AGENTS.length} agents`);

  // An app that was deployed before the three agents were added asks for the five it knows: it is ready, and still short of what the manifest lists.
  const earlier = AGENTS.filter((name) => !['smc-native-improver', 'smc-native-question-writer', 'smc-native-evaluator'].includes(name));
  const old = await run({ status: { ready: true, model: 'checklist-gpt-54', agents: earlier } });
  assert.deepEqual([byId(old)['app-foundry'].status, old.ok], ['fail', false]);
  assert.equal(byId(old)['app-foundry'].detail, `${earlier.length} of ${AGENTS.length} agents were found`);
  assert.match(byId(old)['app-foundry'].fix, /not reported: smc-native-improver, smc-native-question-writer, smc-native-evaluator\)/);
  assert.match(byId(old)['app-foundry'].fix, /Run step 1 again[^]*then step 2/);
  assert.match(formatSmoke(old.checks), /\[FAIL\] Foundry agents +[^\n]*\n +-> Run step 1 again/);

  // Anything the manifest lists is expected, whatever it is called: three agents listed, three needed.
  for (const [agents, expected] of [[['x', 'y', 'z'], 'ok'], [['x', 'y'], 'fail']]) {
    const s = scenario({ status: { ready: true, model: 'checklist-gpt-54', agents, missing: [], message: '' } });
    const result = await runSmoke({ environment: 'testenv' }, { ...s.deps, agents: ['x', 'y', 'z'] });
    assert.equal(byId(result)['app-foundry'].status, expected, agents.join());
    if (expected === 'fail') assert.equal(byId(result)['app-foundry'].detail, '2 of 3 agents were found');
  }
  // An answer without names (or without a list) names nothing but still counts.
  const unnamed = await run({ status: { ready: true, model: 'checklist-gpt-54', agents: [1, 2], missing: [], message: '' } });
  assert.equal(byId(unnamed)['app-foundry'].detail, `2 of ${AGENTS.length} agents were found`);
  assert.doesNotMatch(byId(unnamed)['app-foundry'].fix, /not reported/);
  const none = await run({ status: { ready: true, model: 'checklist-gpt-54', missing: [], message: '' } });
  assert.equal(byId(none)['app-foundry'].detail, `0 of ${AGENTS.length} agents were found`);

  // The message of an app that is not ready points at the row of the troubleshooting guide that names missing agents.
  const missing = await run({ status: { ready: false, model: 'm', agents: earlier, missing: ['smc-native-improver'], message: 'Missing Foundry agents: smc-native-improver. Run the deployment script.' } });
  assert.match(byId(missing)['app-foundry'].fix, /troubleshooting\.md, "Missing Foundry agents"/);
});

test('the manifest of the agents is read with its names, and one that lists none is refused', () => {
  const dir = mkdtempSync(join(tmpdir(), 'smc-agents-'));
  try {
    const manifest = (value) => { const file = join(dir, 'agents.json'); writeFileSync(file, JSON.stringify(value)); return file; };
    assert.deepEqual(expectedAgents(manifest({ agents: [{ key: 'a', name: 'smc-native-a' }, { key: 'b', name: 'smc-native-b' }] })), ['smc-native-a', 'smc-native-b']);
    for (const bad of [{}, { agents: [] }, { agents: 'x' }, { agents: [{ key: 'a' }] }, { agents: [{ name: '' }] }, { agents: [null] }]) {
      assert.throws(() => expectedAgents(manifest(bad)), /does not list the agents/, JSON.stringify(bad));
    }
    assert.throws(() => expectedAgents(join(dir, 'missing.json')), /ENOENT/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the secrets of the deployed app are compared with the ones it declares, by name only; a missing one is a defect, not being able to look is not', async () => {
  assert.match(byId(await run()).secrets.detail, new RegExp(`has all ${DECLARED.length} secrets it declares \\(names only: values are never read\\)`));
  const absent = await run({ secretNames: DECLARED.filter((name) => name !== 'FOUNDRY_CLIENT_SECRET') });
  assert.deepEqual([byId(absent).secrets.status, absent.ok], ['fail', false]);
  assert.match(byId(absent).secrets.detail, /the deployed app lacks FOUNDRY_CLIENT_SECRET, which it declares/);
  assert.match(byId(absent).secrets.fix, /Run step 2 again: it sets the secrets/);

  // Without a sign-in app (--skip-signin) the secret of the sign-in app is rightly missing, and says what that means.
  const skipped = scenario({ secretNames: DECLARED.filter((name) => name !== 'USER_AUTH_CLIENT_ID') });
  const state = stateFixture();
  delete state.userSignIn;
  const result = await runSmoke({ environment: 'testenv', skipApp: true }, { ...skipped.deps, state });
  assert.deepEqual([byId(result).secrets.status, byId(result).secrets.detail], ['warn', 'USER_AUTH_CLIENT_ID is not set (--skip-signin), so the app cannot sign users in']);
  // ... but with a sign-in app recorded, the same absence is a defect.
  assert.equal(byId(await run({ secretNames: DECLARED.filter((name) => name !== 'USER_AUTH_CLIENT_ID') })).secrets.status, 'fail');

  const other = await run({ secretNames: 'other-app' });
  assert.deepEqual([byId(other).secrets.status, other.ok], ['warn', true]);
  assert.match(byId(other).secrets.detail, /the Rayfin project in rayfin-app is set to another app/);
  assert.match(byId(other).secrets.fix, /npx rayfin up switch/);
  const unreadable = await run({ secretNames: new Error('the Rayfin CLI is not installed (run "npm ci" in rayfin-app, which the deployment does)') });
  assert.deepEqual([byId(unreadable).secrets.status, unreadable.ok], ['warn', true]);
  assert.match(byId(unreadable).secrets.detail, /not looked at: the Rayfin CLI is not installed/);
  const paused = await run({ capacities: [{ id: CAP, displayName: 'cap-one', sku: 'F8', state: 'Inactive', region: 'x' }] });
  assert.equal(byId(paused).secrets, undefined, 'nothing is read from an app whose capacity is paused');
});

test('the MODEL_WRITES secret is held to the rule of the others: a deployed app without it has a defect, named by its name only', async () => {
  assert.ok(DECLARED.includes('MODEL_WRITES'), 'the app declares the switch of the Improve page');
  const absent = await run({ secretNames: DECLARED.filter((name) => name !== 'MODEL_WRITES') });
  assert.deepEqual([byId(absent).secrets.status, absent.ok], ['fail', false]);
  assert.equal(byId(absent).secrets.detail, 'the deployed app lacks MODEL_WRITES, which it declares');
  assert.match(byId(absent).secrets.fix, /Run step 2 again: it sets the secrets/);
  assert.match(formatSmoke(absent.checks), /\[FAIL\] Rayfin secrets +the deployed app lacks MODEL_WRITES/);

  // Without a sign-in app the one that is rightly missing is USER_AUTH_CLIENT_ID; a missing MODEL_WRITES next to it is still a defect, and both are named.
  const state = stateFixture();
  delete state.userSignIn;
  const skipped = scenario({ secretNames: DECLARED.filter((name) => !['USER_AUTH_CLIENT_ID', 'MODEL_WRITES'].includes(name)) });
  const result = await runSmoke({ environment: 'testenv', skipApp: true }, { ...skipped.deps, state });
  assert.deepEqual([byId(result).secrets.status, byId(result).secrets.detail], ['fail', 'the deployed app lacks USER_AUTH_CLIENT_ID, MODEL_WRITES, which it declares']);

  // Only the names are taken from what the CLI lists: a value that came with them (it does not) would not be passed on, so it can never be printed.
  const dir = mkdtempSync(join(tmpdir(), 'smc-model-writes-'));
  try {
    const cliDir = join(dir, 'node_modules', '@microsoft', 'rayfin-cli');
    mkdirSync(cliDir, { recursive: true });
    mkdirSync(join(dir, 'rayfin'), { recursive: true });
    writeFileSync(join(cliDir, 'package.json'), JSON.stringify({ bin: { rayfin: 'cli.js' } }));
    writeFileSync(join(dir, 'rayfin', 'rayfin.yml'), readFileSync(join(root, 'rayfin-app', 'rayfin', 'rayfin.yml'), 'utf8'));
    const listing = JSON.stringify({ status: 'success', secrets: [{ name: 'MODEL_WRITES', value: 'enabled' }, { name: 'FOUNDRY_CLIENT_SECRET', value: 'hunter2-hunter2' }] });
    const found = readRayfinSecrets({ itemId: ITEM, appDir: dir, token: () => 'fabric-token', run: () => ({ status: 0, stdout: listing, stderr: '' }) });
    assert.deepEqual(found, { names: ['MODEL_WRITES', 'FOUNDRY_CLIENT_SECRET'], declared: DECLARED });
    assert.ok(!JSON.stringify(found).includes('enabled') && !JSON.stringify(found).includes('hunter2-hunter2'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('without the permission for the app\'s token exchange the app is not asked, with the sign-in that gives it, and nothing fails', async () => {
  const result = await run({ tokenError: new Error('the Azure CLI sign-in does not carry the Item.Execute.All permission that the app asks for') });
  assert.deepEqual([byId(result)['app-signin'].status, result.ok], ['warn', true]);
  assert.match(byId(result)['app-signin'].detail, /the app itself was not asked: the Azure CLI sign-in does not carry the Item\.Execute\.All permission/);
  assert.ok(byId(result)['app-signin'].fix.includes('az login --scope https://analysis.windows.net/powerbi/api/Item.Execute.All'));
  assert.equal(APP_LOGIN, `az login --scope ${APP_SCOPE}`);
  assert.deepEqual(result.calls.filter((call) => /^(connect|invoke)/.test(call)), []);
  assert.equal(byId(result)['app-state'], undefined);
  assert.match(formatSmoke(result.checks), /No problem found[^]*the app itself was not asked/);
});

test('the secrets are read with the CLI of rayfin-app for the active deployment only, and the CLI\'s answer is checked', () => {
  const dir = mkdtempSync(join(tmpdir(), 'smc-secrets-'));
  try {
    const cliDir = join(dir, 'node_modules', '@microsoft', 'rayfin-cli');
    mkdirSync(cliDir, { recursive: true });
    mkdirSync(join(dir, 'rayfin'), { recursive: true });
    writeFileSync(join(cliDir, 'package.json'), JSON.stringify({ bin: { rayfin: 'cli.js' } }));
    writeFileSync(join(dir, 'rayfin', 'rayfin.yml'), 'secrets:\n  - name: ONE_SECRET\n    description: x\n  - name: TWO_SECRET\n    description: y\nservices:\n  - name: not_a_secret\n');
    writeFileSync(join(dir, 'rayfin', '.env'), `RAYFIN_PUBLIC_ITEM_ID=${ITEM}\nOTHER=1\n`);
    const calls = [];
    const answer = `[rayfin] using ambient token from RAYFIN_TOKEN\n${JSON.stringify({ status: 'success', count: 2, secrets: [{ name: 'ONE_SECRET', createdAt: 'x' }, { name: 'TWO_SECRET' }] })}`;
    const cli = (command, args, options) => { calls.push({ command, args: args.slice(1), env: Object.keys(options.env), cwd: options.cwd }); return { status: 0, stdout: answer, stderr: '' }; };
    const found = readRayfinSecrets({ itemId: ITEM.toUpperCase(), appDir: dir, token: () => 'fabric-token', run: cli });
    assert.deepEqual(found, { names: ['ONE_SECRET', 'TWO_SECRET'], declared: ['ONE_SECRET', 'TWO_SECRET'] });
    assert.deepEqual(calls, [{ command: process.execPath, args: ['--json', 'secret', 'list'], env: ['RAYFIN_TOKEN'], cwd: dir }]);

    const elsewhere = readRayfinSecrets({ itemId: '99999999-9999-4999-8999-999999999999', appDir: dir, token: () => { throw new Error('no token is needed'); }, run: () => { throw new Error('nothing is run'); } });
    assert.deepEqual(elsewhere, { otherApp: true, declared: ['ONE_SECRET', 'TWO_SECRET'] });
    assert.throws(() => readRayfinSecrets({ itemId: ITEM, appDir: dir, token: () => 't', run: () => ({ status: 1, stdout: '', stderr: 'ERROR: not signed in\n' }) }), /rayfin secret list failed: ERROR: not signed in/);
    assert.throws(() => readRayfinSecrets({ itemId: ITEM, appDir: dir, token: () => 't', run: () => ({ status: 0, stdout: 'a banner and nothing else', stderr: '' }) }), /not the list of secrets/);
    assert.throws(() => readRayfinSecrets({ itemId: ITEM, appDir: join(dir, 'missing') }), /the Rayfin CLI is not installed \(run "npm ci" in rayfin-app/);
    rmSync(join(dir, 'rayfin', '.env'));
    assert.deepEqual(readRayfinSecrets({ itemId: ITEM, appDir: dir, token: () => 't', run: cli }).names, ['ONE_SECRET', 'TWO_SECRET'], 'without a record of the active deployment the list is read');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the report marks each check, puts the fix under every problem, and says what was not checked', async () => {
  const text = formatSmoke((await run({ roles: [], consent: false })).checks);
  assert.match(text, /\[ ok \] Azure resource group +rg-testenv-foundry/);
  assert.match(text, /\[FAIL\] Agent identity +[^\n]*\n +-> Run step 1 again: it assigns the role\./);
  assert.match(text, /\[warn\] Tenant consent[^\n]*\n +-> A tenant administrator approves once/);
  assert.match(text, /\n1 problem found\.\n/);
  assert.match(text, /Not checked from here: a user signing in from a browser \(docs\/validation\.md has a ten-minute checklist\)/);
  assert.match(formatSmoke((await run({ roles: [], items: [] })).checks), /\n2 problems found\.\n/);
  assert.match(formatSmoke((await run({ consent: false })).checks), /All checks passed \(1 warning\)/);
});

test('the options are checked, and a mistyped one is named', () => {
  assert.deepEqual(parseSmokeArgs([]), { environment: 'smchecklist' });
  assert.deepEqual(parseSmokeArgs(['--environment', 'team1', '--skip-app']), { environment: 'team1', skipApp: true });
  assert.equal(parseSmokeArgs(['--help']).help, true);
  assert.throws(() => parseSmokeArgs(['--skip-ap']), /Unknown option: --skip-ap/);
  assert.throws(() => parseSmokeArgs(['--environment']), /Missing value for --environment/);
  assert.throws(() => parseSmokeArgs(['--environment', 'Bad Name']), /3-20 lowercase letters or digits/);
  assert.throws(() => parseSmokeArgs(['team1']), /Unexpected argument: team1/);
});

test('a call that fails is repeated a few times, with a message, unless the failure is a refusal', async () => {
  const said = [];
  const waits = [];
  const options = { attempts: 4, waitMs: 3000, sleep: async (ms) => { waits.push(ms); }, say: (line) => said.push(line) };
  let calls = 0;
  assert.equal(await withRetry('thing', async () => { if (++calls < 3) throw new Error('HTTP 503 from the app'); return 'fine'; }, options), 'fine');
  assert.deepEqual(waits, [3000, 3000]);
  assert.match(said[0], /thing: HTTP 503 from the app; trying again in 3 s \(1\/3\)/);

  let always = 0;
  await assert.rejects(withRetry('thing', async () => { always++; throw new Error('still down'); }, options), /still down/);
  assert.equal(always, 4);

  let refused = 0;
  await assert.rejects(withRetry('thing', async () => { refused++; throw new Error('HTTP 403 Forbidden'); }, options), /403/);
  await assert.rejects(withRetry('thing', async () => { refused++; throw Object.assign(new Error('x'), { code: 'AUTH_FAILED' }); }, options), /x/);
  assert.equal(refused, 2, 'a refusal is not waited for');
});

// The Rayfin SDK that the check uses is the one installed in rayfin-app; its calls are answered by a stub in a process of their own, because the SDK keeps timers alive.
const sdkInstalled = existsSync(join(root, 'rayfin-app', 'node_modules', '@microsoft', 'rayfin-client', 'package.json'));
test('the SDK exchanges the Azure CLI token for a session, calls a function with that session only, and ends it', { skip: !sdkInstalled && 'the dependencies of rayfin-app are not installed' }, () => {
  const script = `
    import { connectToApp } from ${JSON.stringify(pathToFileURL(join(root, 'scripts', 'smoke.mjs')).href)};
    const seen = [];
    globalThis.fetch = async (url, init = {}) => {
      const headers = Object.fromEntries(new Headers(init.headers ?? {}).entries());
      seen.push({ method: init.method ?? 'GET', path: new URL(String(url)).pathname.replace(/^.*\\/appbackends\\/[^/]+/, ''), authorization: headers.authorization, key: headers['x-publishable-key'], moniker: headers['x-ms-workload-resource-moniker'] });
      const reply = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
      if (String(url).endsWith('/api/auth/v1/brokered/token')) return reply({ accessToken: 'rayfin.session.token', tokenType: 'Bearer', expiresIn: 3600, refreshToken: 'refresh' });
      if (String(url).endsWith('/functions/foundryStatus/invoke')) return reply({ status: 'Succeeded', output: JSON.stringify({ ready: true, model: 'm', agents: ['a'], missing: [], message: '' }), errors: [] });
      return reply({});
    };
    const app = await connectToApp({
      apiUrl: 'https://example.invalid/webapi/capacities/c/workloads/BaaS/BaaSService/automatic/v1/workspaces/w/appbackends/b/', publishableKey: 'pk-test',
      itemId: 'item-1', workspaceId: 'ws-1', portalUrl: 'https://app.fabric.microsoft.com', entraToken: 'entra.token.value',
    });
    const status = await app.invoke('foundryStatus');
    await app.close();
    console.log(JSON.stringify({ status, seen }));
    process.exit(0);
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 90_000, cwd: root });
  assert.equal(result.status, 0, result.stderr);
  const { status, seen } = JSON.parse(result.stdout.split('\n').filter(Boolean).pop());
  assert.deepEqual(status, { ready: true, model: 'm', agents: ['a'], missing: [], message: '' }, 'the JSON text a function returns arrives as an object');
  const exchange = seen.find((call) => call.path === '/api/auth/v1/brokered/token');
  assert.deepEqual([exchange.method, exchange.authorization, exchange.key, exchange.moniker], ['POST', 'Bearer entra.token.value', 'pk-test', 'item-1']);
  const invoked = seen.find((call) => call.path === '/functions/foundryStatus/invoke');
  assert.deepEqual([invoked.method, invoked.authorization, invoked.key], ['POST', 'Bearer rayfin.session.token', 'pk-test'], 'a function is called with the app\'s session, never with the Entra token');
  assert.ok(seen.filter((call) => call.authorization === 'Bearer entra.token.value').length === 1, 'the Entra token is sent once, to the exchange');
});

test('without the SDK the check says what to do instead of failing obscurely', async () => {
  const { connectToApp } = await import('../scripts/smoke.mjs');
  await assert.rejects(connectToApp({ apiUrl: 'https://example.invalid/', publishableKey: 'pk', entraToken: 't', appDir: join(root, 'infra') }), /the Rayfin SDK is not installed \(run "npm ci" in rayfin-app/);
});

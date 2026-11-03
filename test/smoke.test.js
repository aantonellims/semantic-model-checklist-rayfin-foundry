import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { formatSmoke, parseSmokeArgs, runSmoke, withRetry } from '../scripts/smoke.mjs';
import { SIGNIN_SCOPES } from '../scripts/deploy.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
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

const stateFixture = () => ({
  azure: { subscription: SUB, resourceGroupName: 'rg-testenv-foundry', accountName: 'aif-testenv-abc', accountResourceId: ACCOUNT_ID, modelDeploymentName: 'checklist-gpt-54' },
  servicePrincipal: { displayName: 'sp-testenv-rayfin', clientId: FOUNDRY_APP, objectId: '33333333-3333-4333-8333-333333333333', clientSecret: 'never printed' },
  userSignIn: { clientId: SIGNIN_APP, displayName: 'sp-testenv-rayfin-signin' },
  rayfin: { workspaceId: WS, itemId: ITEM, itemName: 'app', hostingUrl: HOSTING, apiUrl: 'https://api.invalid/', publishableKey: 'pk-secret-key', workspaceCreated: true },
});

const signInApp = () => ({
  id: 'obj-signin', appId: SIGNIN_APP, displayName: 'sp-testenv-rayfin-signin', signInAudience: 'AzureADMyOrg',
  spa: { redirectUris: [HOSTING, `${HOSTING}/redirect.html`, 'http://localhost:5173'] },
  web: { implicitGrantSettings: { enableAccessTokenIssuance: false, enableIdTokenIssuance: false } },
  requiredResourceAccess: [{ resourceAppId: POWER_BI, resourceAccess: SIGNIN_SCOPES.map((_, index) => ({ id: `scope-${index}`, type: 'Scope' })) }],
  passwordCredentials: [],
});

// Everything healthy; a test changes the one thing it is about. Every call is recorded, and nothing leaves the process.
function scenario(change = {}) {
  const state = stateFixture();
  const calls = [];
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
    status: { ready: true, model: 'checklist-gpt-54', agents: ['a', 'b', 'c', 'd', 'e'], missing: [], message: '' },
    connect: undefined,
    token: () => 'entra-token-value',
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
      if (line.startsWith('group show')) return answer(world.group);
      if (line.startsWith('cognitiveservices account show')) return answer(world.account);
      if (line.startsWith('cognitiveservices account deployment show')) return answer(world.modelDeployment);
      if (line.startsWith('role assignment list')) return answer(world.roles);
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
    token: world.token,
    connect: world.connect ?? (async (connection) => {
      calls.push('connect');
      assert.equal(connection.entraToken, 'entra-token-value');
      return {
        invoke: async (name) => { calls.push(`invoke ${name}`); const value = name === 'getHostedState' ? world.hosted : world.status; if (value instanceof Error) throw value; return value; },
        close: async () => { closed.push(true); },
      };
    }),
    sleep: async (ms) => { sleeps.push(ms); },
    log: () => {},
    statusAttempts: 3, statusWaitMs: 5,
    retry: { attempts: 3, waitMs: 7 },
  };
  return { deps, calls, sleeps, closed, world };
}

const run = (change, options = {}) => { const s = scenario(change); return runSmoke({ environment: 'testenv', ...options }, s.deps).then((result) => ({ ...result, ...s })); };
const byId = (result) => Object.fromEntries(result.checks.map((entry) => [entry.id, entry]));
const statuses = (result) => Object.fromEntries(result.checks.map((entry) => [entry.id, entry.status]));

test('a healthy deployment passes every check, asks the app itself, ends the session it opened, and prints no secret', async () => {
  const result = await run();
  assert.equal(result.ok, true);
  assert.deepEqual(statuses(result), {
    state: 'ok', group: 'ok', foundry: 'ok', model: 'ok', role: 'ok', secret: 'ok', signin: 'ok', consent: 'ok', fabric: 'ok', capacity: 'ok', hosting: 'ok',
    'app-signin': 'ok', 'app-state': 'ok', 'app-foundry': 'ok',
  });
  assert.deepEqual(result.calls.filter((call) => /^(connect|invoke)/.test(call)), ['connect', 'invoke getHostedState', 'invoke foundryStatus']);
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
  const result = await runSmoke({ environment: 'testenv' }, { ...skipped.deps, state, connect: async () => ({ invoke: async (name) => (name === 'getHostedState' ? { sections: [{}], auth: null } : { ready: true, model: 'checklist-gpt-54', agents: [1, 2, 3, 4, 5] }), close: async () => {} }) });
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
      return ++asked < 3 ? { ready: false, model: 'checklist-gpt-54', agents: [], missing: [], message: 'Foundry refused the app (403)' } : { ready: true, model: 'checklist-gpt-54', agents: [1, 2, 3, 4, 5] };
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

  assert.match(byId(await run({ status: { ready: true, model: 'another-model', agents: [1, 2, 3, 4, 5] } }))['app-foundry'].detail, /uses the model deployment "another-model", not "checklist-gpt-54"/);
  assert.equal(byId(await run({ status: { ready: true, model: 'checklist-gpt-54', agents: [1, 2, 3, 4] } }))['app-foundry'].detail, '4 of 5 agents were found');
  assert.equal(byId(await run({ status: { ready: false, model: '', agents: [], missing: [], message: '' } }))['app-foundry'].detail, 'the app says its Foundry agents are not ready');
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

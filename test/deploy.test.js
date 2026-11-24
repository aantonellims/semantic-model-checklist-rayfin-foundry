import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, copyFileSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { join, delimiter } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  parseArgs, ensureServicePrincipal, ensureUserSignIn, ensureWorkspace, receiptItemId, withoutHostingUrls, DEFAULT_ITEM_NAME, normalizeHostingOrigin, resolveSignInScopes,
  buildSignInAppPayload, planSignInAppUpdate, userSignInDisplayName, adminConsentUrl, signInInstructions, SIGNIN_SCOPES, SIGNIN_REDIRECT_PATHS, POWER_BI_RESOURCE_APP_ID,
  grantTenantConsent, helpText, nextStepAfterProvision, PHASES, STEP_ONE_OPTIONS, STEP_TWO_OPTIONS, appConnection, recordWorkspace,
  applyRecordedNames, askForCapacity, azureParameters, chosenNames, ensureOwnResourceGroup, graphRequest, resolveWorkspace, tenantGuardedGraph,
  DEFAULT_MODEL_WRITES, MODEL_WRITES_VALUES, modelWritesProblem, modelWritesSummary, resolveModelWrites, rememberedCapacity, fittedCapacity, azureRecord, agentArguments,
} from '../scripts/deploy.mjs';
import { nameProblems } from '../scripts/lib/names.mjs';
import { DEFAULT_CAPACITY, DEFAULT_MODEL, DEFAULT_REASONING_EFFORT, FALLBACK_MODEL, MIN_CAPACITY, MODEL_VERSIONS, REASONING_EFFORTS, deploymentNameFor, effortOf, movesToAnotherDeployment, reasoningProblem, rememberedEffort } from '../scripts/lib/model.mjs';

test('tenant-wide consent is opt-in, targets only the sign-in app and the Power BI service, and is idempotent', () => {
  assert.equal(parseArgs([]).grantAdminConsent, undefined);
  assert.equal(parseArgs(['--grant-admin-consent']).grantAdminConsent, true);
  const ids = { 'app-client': '11111111-1111-4111-8111-111111111111', [POWER_BI_RESOURCE_APP_ID]: '22222222-2222-4222-8222-222222222222' };
  let grants = [];
  const calls = [];
  const graph = (method, route, body) => {
    calls.push({ method, route, body });
    if (route.startsWith('/servicePrincipals?')) return { value: [{ id: ids[/'([^']+)'/.exec(route)[1]] }] };
    if (route.startsWith('/oauth2PermissionGrants?')) return { value: grants };
    if (method === 'POST') { grants = [{ id: 'grant-1', consentType: body.consentType, scope: body.scope }]; return grants[0]; }
    if (method === 'PATCH') { grants[0].scope = body.scope; return null; }
    throw new Error(`unexpected ${method} ${route}`);
  };
  const say = () => {};
  assert.equal(grantTenantConsent(graph, 'app-client', ['Workspace.Read.All', 'Item.Read.All'], say), 'granted');
  const post = calls.find((call) => call.method === 'POST');
  assert.deepEqual(post.body, { clientId: ids['app-client'], consentType: 'AllPrincipals', resourceId: ids[POWER_BI_RESOURCE_APP_ID], scope: 'Workspace.Read.All Item.Read.All' });
  assert.equal(grantTenantConsent(graph, 'app-client', ['Item.Read.All'], say), 'already in place');
  assert.equal(grantTenantConsent(graph, 'app-client', ['Dataset.Read.All'], say), 'updated');
  assert.equal(grants[0].scope, 'Workspace.Read.All Item.Read.All Dataset.Read.All');
  assert.throws(() => grantTenantConsent(() => ({ value: [] }), 'app-client', ['Item.Read.All'], say), /Could not find the enterprise applications/);
});

test('deployment arguments reject typos and incomplete inputs', () => {
  assert.throws(() => parseArgs(['--skip-agent']), /Unknown option/);
  assert.throws(() => parseArgs(['--subscription']), /Missing value/);
  assert.equal(parseArgs(['--model-capacity', '500']).modelCapacity, '500');
});

test('the model defaults are the shared ones, a known model needs no version, and a capacity that is typed is never lowered by the checks', () => {
  const defaults = parseArgs([]);
  assert.deepEqual([defaults.model, defaults.modelVersion, defaults.modelCapacity, defaults.modelCapacityAuto], [DEFAULT_MODEL, MODEL_VERSIONS[DEFAULT_MODEL], String(DEFAULT_CAPACITY), true]);
  assert.ok(DEFAULT_CAPACITY > MIN_CAPACITY && MODEL_VERSIONS[FALLBACK_MODEL], 'the default asks for more than the minimum, and the fallback has a version');
  const older = parseArgs(['--model', FALLBACK_MODEL]);
  assert.deepEqual([older.model, older.modelVersion], [FALLBACK_MODEL, MODEL_VERSIONS[FALLBACK_MODEL]]);
  assert.equal(parseArgs(['--model', FALLBACK_MODEL, '--model-version', '1999-01-01']).modelVersion, '1999-01-01');
  assert.equal(parseArgs(['--model', 'unknown-model']).modelVersion, undefined);
  const typed = parseArgs(['--model-capacity', '300']);
  assert.deepEqual([typed.modelCapacity, typed.modelCapacityAuto], ['300', false]);
});

test('--reasoning-effort is a choice of step 1 that takes only the known levels, is kept by the reruns, and reaches the agents only when it was asked for', () => {
  assert.equal(parseArgs([]).reasoningEffort, undefined, 'not given: the effort that is deployed, or else the model\'s own, applies later');
  assert.equal(DEFAULT_REASONING_EFFORT, 'default');
  for (const phase of ['all', 'provision']) {
    for (const level of REASONING_EFFORTS) assert.equal(parseArgs(['--reasoning-effort', level], phase).reasoningEffort, level, `${phase} ${level}`);
  }
  for (const value of ['', 'Low', 'LOW', 'extreme', 'low,high', '1']) {
    assert.throws(() => parseArgs(['--reasoning-effort', value]), (error) => error.message === `--reasoning-effort must be one of ${REASONING_EFFORTS.join(', ')} (it was "${value}").`, JSON.stringify(value));
  }
  assert.throws(() => parseArgs(['--reasoning-effort', 'low'], 'rayfin'), /--reasoning-effort is not an option of scripts\/deploy-rayfin\.mjs \(step 2\)[^]*step 1, scripts\/provision\.mjs/);
  assert.ok(STEP_ONE_OPTIONS.includes('reasoning-effort') && !STEP_TWO_OPTIONS.includes('reasoning-effort'));
  assert.equal(reasoningProblem('medium'), undefined);
  assert.deepEqual(['default', undefined, '', 'low', 'xhigh'].map(effortOf), [undefined, undefined, undefined, 'low', 'xhigh'], 'the model\'s own effort writes nothing into an agent');
  assert.equal(rememberedEffort('high', 'low'), 'high', 'the option wins');
  assert.equal(rememberedEffort(undefined, 'low'), 'low', 'a rerun keeps what is deployed');
  assert.deepEqual([rememberedEffort(undefined, undefined), rememberedEffort(undefined, 'weird')], ['default', 'default'], 'nothing recorded, or a value that is not a level: the default, the model\'s own effort');
  assert.equal(effortOf(rememberedEffort(undefined, undefined)), undefined, 'a deployment that is told nothing publishes the definitions that were always published, with no effort in them');
  assert.equal(rememberedEffort(undefined, 'default'), 'default', 'a rerun keeps the model\'s own effort that an earlier choice left');
  // What deploy-agents.mjs is given: the effort only when it was asked for, so that an agent that has one keeps it through a rerun that does not mention it.
  assert.deepEqual(agentArguments({ environment: 'team1' }), ['--environment', 'team1']);
  assert.deepEqual(agentArguments({ environment: 'team1', azdPath: 'C:\\tools\\azd.exe', reasoningEffort: 'low' }), ['--environment', 'team1', '--azd', 'C:\\tools\\azd.exe', '--reasoning-effort', 'low']);
});

test('infra/main.bicep deploys the model and the capacity that the scripts deploy by default', () => {
  const bicep = readFileSync(new URL('../infra/main.bicep', import.meta.url), 'utf8');
  const param = (name) => new RegExp(`^param ${name} \\w+ = '?([^'\\r\\n]+)'?`, 'm').exec(bicep)?.[1];
  assert.deepEqual([param('modelName'), param('modelVersion'), param('modelCapacity')], [DEFAULT_MODEL, MODEL_VERSIONS[DEFAULT_MODEL], String(DEFAULT_CAPACITY)]);
});

test('the deployment a run uses is named as the template names it, and an environment that holds another one gets a new deployment beside it', () => {
  assert.equal(deploymentNameFor({ model: 'gpt-6.1-terra' }), 'checklist-gpt-61-terra');
  assert.equal(deploymentNameFor({ model: 'gpt-5.4', modelDeployment: 'mine' }), 'mine');
  const foundry = readFileSync(new URL('../infra/modules/foundry.bicep', import.meta.url), 'utf8');
  assert.match(foundry, /empty\(modelDeploymentName\) \? 'checklist-\$\{replace\(modelName, '\.', ''\)\}' : modelDeploymentName/, 'the template and the scripts name the deployment alike');
  const state = (name) => ({ azure: { modelDeploymentName: name } });
  assert.equal(movesToAnotherDeployment({ model: 'gpt-6.1-terra' }, state('checklist-gpt-54')), true);
  assert.equal(movesToAnotherDeployment({ model: 'gpt-6.1-terra' }, state('checklist-gpt-61-terra')), false);
  assert.equal(movesToAnotherDeployment({ model: 'gpt-6.1-terra', modelDeployment: 'mine' }, state('mine')), false, 'a deployment that was named is the same one');
  assert.equal(movesToAnotherDeployment({ model: 'gpt-6.1-terra' }, {}), false, 'nothing is recorded: a new environment');
});

test('the capacity that is deployed is fitted to the free quota, kept by a rerun, never changed when it was typed, and recorded', () => {
  const quota = (capacity) => ({ id: 'quota', status: 'warn', ...(capacity ? { capacity } : {}) });
  const auto = parseArgs([]);
  assert.equal(fittedCapacity(auto, [{ id: 'az', status: 'ok' }, quota(450)]), '450');
  assert.equal(fittedCapacity(auto, [quota()]), String(DEFAULT_CAPACITY), 'nothing was fitted: what was asked');
  assert.equal(fittedCapacity(parseArgs(['--model-capacity', '800']), [quota(450)]), '800');
  assert.equal(rememberedCapacity(auto, { azure: { modelCapacity: 450 } }), '450', 'a rerun keeps what is deployed');
  assert.equal(rememberedCapacity(auto, {}), String(DEFAULT_CAPACITY));
  assert.equal(rememberedCapacity(auto, { azure: { modelCapacity: 450, modelDeploymentName: 'checklist-gpt-61-terra' } }), '450', 'the same deployment: what is deployed is kept');
  assert.equal(rememberedCapacity(auto, { azure: { modelCapacity: 450, modelDeploymentName: 'checklist-gpt-54' } }), String(DEFAULT_CAPACITY), 'another model is a new deployment, with the capacity that is asked for it');
  assert.equal(rememberedCapacity(parseArgs(['--model-capacity', '700']), { azure: { modelCapacity: 450 } }), '700', 'and a typed capacity wins');
  assert.deepEqual(azureRecord({ subscription: 'sub', modelCapacity: '450', resourceGroup: 'rg-x' }, { accountName: 'aif-x' }), { subscription: 'sub', accountName: 'aif-x', modelCapacity: 450, chosen: { resourceGroup: 'rg-x' } });
  assert.equal(azureRecord({ subscription: 'sub', modelCapacity: '600' }, {}).chosen, undefined);
});

test('Azure what-if never creates an app registration, a credential, or any cloud resource', () => {
  const dir = mkdtempSync(join(tmpdir(), 'smc-deploy-preview-'));
  const calls = join(dir, 'calls.jsonl');
  const fake = join(dir, 'fake-az.cjs');
  writeFileSync(fake, `
    const fs = require('node:fs');
    const args = process.argv.slice(2);
    fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + '\\n');
    if (args[0] === 'account' && args[1] === 'show') {
      console.log(args.includes('--query') ? '00000000-0000-0000-0000-000000000001' : JSON.stringify({user:{type:'user'}}));
    } else if (args[0] === 'ad' && args[1] === 'signed-in-user') console.log('00000000-0000-0000-0000-000000000002');
    else if (args.includes('what-if')) console.log('No changes (preview fixture).');
    else if (!(args[0] === 'account' && args[1] === 'set')) { console.error('Unexpected write'); process.exit(1); }
  `);
  const windows = process.platform === 'win32';
  writeFileSync(join(dir, windows ? 'az.cmd' : 'az'), windows
    ? `@echo off\r\n"${process.execPath}" "${fake}" %*\r\n`
    : `#!/bin/sh\n"${process.execPath}" "${fake}" "$@"\n`, { mode: 0o700 });
  try {
    // deploy.mjs (both steps) and provision.mjs (step 1) preview the same Azure deployment, and neither creates anything.
    for (const script of ['deploy.mjs', 'provision.mjs']) {
      writeFileSync(calls, '');
      const result = spawnSync(process.execPath, [fileURLToPath(new URL(`../scripts/${script}`, import.meta.url)),
        '--subscription', '00000000-0000-0000-0000-000000000001', '--environment', 'previewtest', '--what-if', '--skip-preflight'], {
        cwd: new URL('..', import.meta.url),
        env: { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}` },
        encoding: 'utf8',
      });
      assert.equal(result.status, 0, `${script}: ${result.stderr}`);
      const commands = readFileSync(calls, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
      assert.ok(commands.some((args) => args.includes('what-if')), script);
      assert.ok(commands.every((args) => !args.some((arg) => ['create', 'reset', 'append', 'delete'].includes(arg))), script);
      assert.equal(existsSync(new URL('../infra/.deployment/previewtest/state.json', import.meta.url)), false, script);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---------- user sign-in (Entra SPA app registration) ----------
const POWER_BI = '00000009-0000-0000-c000-000000000000';
const WANTED_SCOPES = ['Workspace.Read.All', 'Item.Read.All', 'SemanticModel.ReadWrite.All', 'Dataset.Read.All', 'Item.ReadWrite.All', 'Dataset.ReadWrite.All'];
const HOSTING = 'https://example-app-0000000000-westus3.webapp.fabricapps.net';
const LOCAL_URIS = ['http://localhost:5173', 'http://127.0.0.1:5173'];
// Each origin is registered as is (where a full-page sign-in returns) and with the redirect page the frontend serves (/redirect.html).
const spaUris = (origin) => [origin, ...LOCAL_URIS].flatMap((base) => [base, `${base}/redirect.html`]);
const TENANT = '11111111-2222-4333-8444-555555555555';
const SECRET = 'FAKE-CLIENT-SECRET-DO-NOT-LOG';
const SUBSCRIPTION = '00000000-0000-4000-8000-0000000000aa';
const WORKSPACE = '00000000-0000-4000-8000-0000000000bb';

// Fixture ids are made up: the script must take the real ones from the tenant, so these never match anything it knows.
const scopeId = (index) => `aaaaaaaa-0000-4000-8000-${String(index + 1).padStart(12, '0')}`;
const SCOPE_IDS = WANTED_SCOPES.map((_, index) => scopeId(index));
function powerBiScopes() {
  return [
    ...WANTED_SCOPES.map((value, index) => ({ id: scopeId(index), value, type: 'User', isEnabled: true })),
    { id: 'bbbbbbbb-0000-4000-8000-000000000001', value: 'Report.Read.All', type: 'User', isEnabled: true },
    { id: 'bbbbbbbb-0000-4000-8000-000000000002', value: 'Tenant.ReadWrite.All', type: 'Admin', isEnabled: true },
  ];
}
const newTenant = (overrides = {}) => ({ counter: 0, apps: [], servicePrincipals: [], scopes: powerBiScopes(), ...overrides });

// In-memory stand-in for the Microsoft Graph v1.0 routes the sign-in step uses (anything else throws). It is
// self-contained because the fake `az` below embeds its source.
function routeGraph(tenant, method, route, body) {
  const guid = () => `00000000-0000-4000-8000-${String(++tenant.counter).padStart(12, '0')}`;
  const filterValue = (field) => {
    const filter = /[?&]\$filter=([^&]*)/.exec(route)?.[1] ?? '';
    const match = new RegExp(`^${field} eq '(.*)'$`).exec(filter);
    return match ? match[1].replace(/''/g, "'") : undefined;
  };
  const patched = (current, patch) => {
    const next = { ...current };
    for (const [key, value] of Object.entries(patch)) next[key] = value && typeof value === 'object' && !Array.isArray(value) ? { ...next[key], ...value } : value;
    return next;
  };
  // Like Graph, list results only carry the properties asked for with $select.
  const project = (item) => {
    const select = /[?&]\$select=([^&]*)/.exec(route)?.[1];
    return select ? Object.fromEntries(select.split(',').filter((field) => field in item).map((field) => [field, item[field]])) : item;
  };
  let match;
  if (method === 'GET' && route === "/servicePrincipals(appId='00000009-0000-0000-c000-000000000000')?$select=oauth2PermissionScopes") return { oauth2PermissionScopes: tenant.scopes };
  if (method === 'GET' && route.startsWith('/applications?')) {
    const appId = filterValue('appId');
    const name = filterValue('displayName');
    return { value: tenant.apps.filter((app) => (appId !== undefined ? app.appId === appId : app.displayName === name)).map(project) };
  }
  if (method === 'POST' && route === '/applications') {
    const app = { id: guid(), appId: guid(), passwordCredentials: [], ...body };
    tenant.apps.push(app);
    return app;
  }
  if (method === 'PATCH' && (match = /^\/applications\/([0-9a-f-]{36})$/.exec(route))) {
    const index = tenant.apps.findIndex((app) => app.id === match[1]);
    if (index < 0) throw new Error('Request_ResourceNotFound: the application does not exist');
    tenant.apps[index] = patched(tenant.apps[index], body);
    return null;
  }
  if (method === 'GET' && route.startsWith('/servicePrincipals?')) {
    const appId = filterValue('appId');
    return { value: tenant.servicePrincipals.filter((principal) => principal.appId === appId).map(project) };
  }
  if (method === 'POST' && route === '/servicePrincipals') {
    const principal = { id: guid(), appId: body.appId };
    tenant.servicePrincipals.push(principal);
    return principal;
  }
  if (method === 'GET' && route.startsWith('/oauth2PermissionGrants?')) return { value: tenant.grants ?? [] };
  if (method === 'POST' && route === '/oauth2PermissionGrants') {
    const grant = { id: guid(), ...body };
    (tenant.grants ??= []).push(grant);
    return grant;
  }
  throw new Error(`Unexpected Graph call: ${method} ${route}`);
}

// ensureUserSignIn wired to routeGraph through its injection points. failures: { 'POST /servicePrincipals': ['message', ...] }
// makes the next calls to that route throw those messages.
function harness({ tenant = newTenant(), state, failures = {}, options = { environment: 'smchecklist' } } = {}) {
  const calls = [];
  const logs = [];
  const saves = [];
  const sleeps = [];
  state ??= { servicePrincipal: { tenantId: TENANT, clientId: 'foundry-app', clientSecret: SECRET } };
  const deps = {
    graph: (method, route, body) => {
      calls.push({ method, route, body: body === undefined ? undefined : structuredClone(body) });
      const failure = failures[`${method} ${route.split('?')[0]}`]?.shift();
      if (failure) throw new Error(failure);
      return structuredClone(routeGraph(tenant, method, route, body));
    },
    save: (current) => saves.push(structuredClone(current)),
    log: (message) => logs.push(message),
    sleep: async (ms) => { sleeps.push(ms); },
  };
  return { tenant, state, calls, logs, saves, sleeps, run: (hostingUrl = HOSTING) => ensureUserSignIn(options, state, hostingUrl, deps) };
}
const writes = (calls) => calls.filter((call) => call.method !== 'GET');
const kinds = (calls) => calls.map((call) => `${call.method} ${call.route.split('?')[0]}`);

test('--skip-signin is a plain flag that is documented in the help text', () => {
  assert.ok(!parseArgs([]).skipSignin);
  assert.equal(parseArgs(['--skip-signin']).skipSignin, true);
  const options = parseArgs(['--skip-signin', '--subscription', 'sub', '--skip-rayfin']);
  assert.deepEqual([options.skipSignin, options.skipRayfin, options.subscription], [true, true, 'sub']);
  assert.throws(() => parseArgs(['--skip-sign-in']), /Unknown option/);
  assert.throws(() => parseArgs(['--skip-signin', 'yes']), /Unexpected argument/);
  const help = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/deploy.mjs', import.meta.url)), '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--skip-signin\s[^\n]*USER_AUTH_CLIENT_ID/);
  assert.match(help.stdout, /--skip-rayfin/);
});

test('the hosting origin is normalized to scheme, host and a non-default port', () => {
  for (const [input, expected] of [
    [HOSTING, HOSTING],
    [`${HOSTING}/`, HOSTING],
    ['https://x.webapp.fabricapps.net/', 'https://x.webapp.fabricapps.net'],
    ['  HTTPS://X.WebApp.FabricApps.net/app/index.html?tab=1#top  ', 'https://x.webapp.fabricapps.net'],
    ['https://x.webapp.fabricapps.net:443/', 'https://x.webapp.fabricapps.net'],
    ['https://x.webapp.fabricapps.net:8443/path', 'https://x.webapp.fabricapps.net:8443'],
  ]) assert.equal(normalizeHostingOrigin(input), expected, input);
});

test('hosting origins that cannot be a safe redirect URI are rejected without echoing credentials', () => {
  for (const [input, message] of [
    ['http://x.webapp.fabricapps.net', /must use https \(it uses http\)/],
    ['ftp://x.webapp.fabricapps.net', /must use https/],
    ['javascript:alert(1)', /must use https/],
    ['https://user:p%40ss@x.webapp.fabricapps.net/', /credentials/],
    ['https://user@x.webapp.fabricapps.net/', /credentials/],
    ['https://*.fabricapps.net', /concrete host/],
    ["https://x'y.webapp.fabricapps.net", /concrete host/],
    ['https://x(y).webapp.fabricapps.net', /concrete host/],
    ['https://x$y.webapp.fabricapps.net', /concrete host/],
    ['not a url', /valid absolute URL/],
    ['x.webapp.fabricapps.net', /valid absolute URL/],
    ['https://', /valid absolute URL/],
    ['', /did not report a hosting URL/],
    ['   ', /did not report a hosting URL/],
    [undefined, /did not report a hosting URL/],
    [null, /did not report a hosting URL/],
    [42, /did not report a hosting URL/],
  ]) assert.throws(() => normalizeHostingOrigin(input), message, String(input));
  assert.throws(() => normalizeHostingOrigin('https://admin:hunter2@x.webapp.fabricapps.net/'), (error) => !/hunter2|admin/.test(error.message));
});

test('the sign-in app name derives from --service-principal and stays command-line safe', () => {
  assert.equal(userSignInDisplayName({ environment: 'smchecklist' }), 'sp-smchecklist-rayfin-signin');
  assert.equal(userSignInDisplayName({ environment: 'smchecklist', servicePrincipal: 'Contoso Rayfin_1.0' }), 'Contoso Rayfin_1.0-signin');
  assert.equal(userSignInDisplayName({ environment: 'e', servicePrincipal: 'x'.repeat(113) }).length, 120);
  for (const bad of ['a&b', 'a"b', 'a|b', 'a^b', 'a%PATH%', "a'b", 'a(b)', ' lead', '', 'x'.repeat(114)]) {
    assert.throws(() => userSignInDisplayName({ environment: 'smchecklist', servicePrincipal: bad }), /sign-in app name/, JSON.stringify(bad));
  }
});

test('Power BI scope ids come from the tenant, are never hard-coded, and the requested list is the reviewed one', () => {
  assert.deepEqual(SIGNIN_SCOPES, WANTED_SCOPES);
  assert.equal(POWER_BI_RESOURCE_APP_ID, POWER_BI);
  const resolved = resolveSignInScopes(powerBiScopes());
  assert.deepEqual(resolved.map((scope) => scope.value), WANTED_SCOPES);
  assert.deepEqual(resolved.map((scope) => scope.id), SCOPE_IDS);
  const shifted = powerBiScopes().map((scope) => ({ ...scope, id: scope.id.replace('aaaaaaaa', 'cccccccc').toUpperCase() }));
  assert.ok(resolveSignInScopes(shifted).every((scope) => /^cccccccc-/.test(scope.id)), 'ids are taken as given (lower-cased), not looked up in a table');
  const source = readFileSync(new URL('../scripts/deploy.mjs', import.meta.url), 'utf8');
  assert.deepEqual([...new Set(source.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi))], [POWER_BI]);
});

test('a wanted scope that is missing, disabled or admin-only fails by name instead of being skipped', () => {
  const without = (...values) => powerBiScopes().filter((scope) => !values.includes(scope.value));
  assert.throws(() => resolveSignInScopes(without('Item.Read.All')), /Item\.Read\.All \(not offered by the Power BI Service\)/);
  assert.throws(() => resolveSignInScopes(without('Item.Read.All', 'Dataset.Read.All')), (error) => /Item\.Read\.All/.test(error.message) && /Dataset\.Read\.All/.test(error.message));
  const adminOnly = powerBiScopes().map((scope) => (scope.value === 'Workspace.Read.All' ? { ...scope, type: 'Admin' } : scope));
  assert.throws(() => resolveSignInScopes(adminOnly), /Workspace\.Read\.All \(needs administrator consent: type Admin\)/);
  const disabled = powerBiScopes().map((scope) => (scope.value === 'Dataset.ReadWrite.All' ? { ...scope, isEnabled: false } : scope));
  assert.throws(() => resolveSignInScopes(disabled), /Dataset\.ReadWrite\.All \(disabled\)/);
  const noId = powerBiScopes().map((scope) => (scope.value === 'Item.ReadWrite.All' ? { ...scope, id: 'nope' } : scope));
  assert.throws(() => resolveSignInScopes(noId), /Item\.ReadWrite\.All \(has no valid id\)/);
  for (const bad of [undefined, null, {}, 'scopes']) assert.throws(() => resolveSignInScopes(bad), /did not return the delegated permission scopes/);
  // Scopes that were not asked for are never requested, whatever the tenant offers.
  assert.ok(!resolveSignInScopes(powerBiScopes()).some((scope) => ['Report.Read.All', 'Tenant.ReadWrite.All'].includes(scope.value)));
});

test('the sign-in app payload is a secretless single-tenant SPA registration for the hosted origin', () => {
  const payload = buildSignInAppPayload(`${HOSTING}/`, SCOPE_IDS);
  assert.deepEqual(payload, {
    signInAudience: 'AzureADMyOrg',
    isFallbackPublicClient: false,
    spa: { redirectUris: spaUris(HOSTING) },
    web: { implicitGrantSettings: { enableAccessTokenIssuance: false, enableIdTokenIssuance: false } },
    requiredResourceAccess: [{ resourceAppId: POWER_BI, resourceAccess: SCOPE_IDS.map((id) => ({ id, type: 'Scope' })) }],
  });
  for (const forbidden of ['passwordCredentials', 'keyCredentials', 'publicClient', 'identifierUris', 'api', 'displayName']) assert.ok(!(forbidden in payload), forbidden);
  assert.equal(payload.web.redirectUris, undefined);
  assert.deepEqual(payload.spa.redirectUris, [
    HOSTING, `${HOSTING}/redirect.html`, 'http://localhost:5173', 'http://localhost:5173/redirect.html', 'http://127.0.0.1:5173', 'http://127.0.0.1:5173/redirect.html',
  ]);
  assert.ok(payload.spa.redirectUris.filter((uri) => uri.startsWith('http://')).every((uri) => LOCAL_URIS.some((local) => uri === local || uri === `${local}/redirect.html`)));
  assert.equal(payload.requiredResourceAccess.length, 1);
});

test('the payload builder validates its inputs and does not mutate them', () => {
  const ids = [...SCOPE_IDS];
  buildSignInAppPayload(HOSTING, ids);
  assert.deepEqual(ids, SCOPE_IDS);
  assert.throws(() => buildSignInAppPayload('http://x.webapp.fabricapps.net', SCOPE_IDS), /must use https/);
  assert.throws(() => buildSignInAppPayload(undefined, SCOPE_IDS), /did not report a hosting URL/);
  for (const bad of [undefined, [], ['not-a-guid'], [SCOPE_IDS[0], 7]]) assert.throws(() => buildSignInAppPayload(HOSTING, bad), /scope id/);
  const duplicated = buildSignInAppPayload(HOSTING, [SCOPE_IDS[0], SCOPE_IDS[0].toUpperCase(), SCOPE_IDS[1]]);
  assert.deepEqual(duplicated.requiredResourceAccess[0].resourceAccess.map((access) => access.id), [SCOPE_IDS[0], SCOPE_IDS[1]]);
});

test('the redirect page registered for MSAL is the one the frontend hands to it', (t) => {
  assert.deepEqual(SIGNIN_REDIRECT_PATHS, ['', '/redirect.html']);
  // Read-only look at the frontend so the two cannot drift apart: Entra matches redirect URIs on their exact path.
  const file = new URL('../rayfin-app/packages/frontend/src/auth.ts', import.meta.url);
  if (!existsSync(file)) return t.skip('the frontend sign-in module is not in this checkout');
  const declared = /export const REDIRECT_PATH = '([^']+)'/.exec(readFileSync(file, 'utf8'))?.[1];
  if (!declared) return t.skip('REDIRECT_PATH was not found in the frontend sign-in module');
  assert.ok(SIGNIN_REDIRECT_PATHS.includes(declared), `the frontend redirects MSAL to ${declared}, so SIGNIN_REDIRECT_PATHS in scripts/deploy.mjs must register it`);
  return undefined;
});

test('an existing app registration is patched only where it drifted', () => {
  const desired = buildSignInAppPayload(HOSTING, SCOPE_IDS);
  const live = (overrides = {}) => ({
    id: scopeId(90), appId: scopeId(91), displayName: 'x', ...structuredClone(desired), isFallbackPublicClient: null, passwordCredentials: [],
    spa: { redirectUris: [...desired.spa.redirectUris].reverse() },
    requiredResourceAccess: [{ resourceAppId: POWER_BI.toUpperCase(), resourceAccess: [...desired.requiredResourceAccess[0].resourceAccess].reverse() }],
    ...overrides,
  });
  assert.equal(planSignInAppUpdate(live(), desired), null, 'order, case and null defaults are not drift');
  assert.deepEqual(planSignInAppUpdate(live({ spa: { redirectUris: [HOSTING] } }), desired), { spa: { redirectUris: desired.spa.redirectUris } });
  assert.deepEqual(planSignInAppUpdate(live({ spa: { redirectUris: [...desired.spa.redirectUris, 'https://stale.example.net'] } }), desired), { spa: { redirectUris: desired.spa.redirectUris } });
  assert.deepEqual(planSignInAppUpdate(live({ signInAudience: 'AzureADandPersonalMicrosoftAccount' }), desired), { signInAudience: 'AzureADMyOrg' });
  assert.deepEqual(planSignInAppUpdate(live({ isFallbackPublicClient: true }), desired), { isFallbackPublicClient: false });
  assert.deepEqual(planSignInAppUpdate(live({ web: { implicitGrantSettings: { enableIdTokenIssuance: true, enableAccessTokenIssuance: false } } }), desired), { web: desired.web });
  const fewer = desired.requiredResourceAccess[0].resourceAccess.slice(1);
  assert.deepEqual(planSignInAppUpdate(live({ requiredResourceAccess: [{ resourceAppId: POWER_BI, resourceAccess: fewer }] }), desired), { requiredResourceAccess: desired.requiredResourceAccess });
  const extra = [...live().requiredResourceAccess, { resourceAppId: '00000003-0000-0000-c000-000000000000', resourceAccess: [{ id: scopeId(50), type: 'Scope' }] }];
  assert.deepEqual(planSignInAppUpdate(live({ requiredResourceAccess: extra }), desired), { requiredResourceAccess: desired.requiredResourceAccess });
  assert.deepEqual(planSignInAppUpdate(live({ requiredResourceAccess: [], spa: undefined, signInAudience: undefined }), desired), {
    signInAudience: 'AzureADMyOrg', spa: desired.spa, requiredResourceAccess: desired.requiredResourceAccess,
  });
});

test('consent guidance names the tenant-admin URL and the final instructions say users must sign in', () => {
  assert.equal(adminConsentUrl(TENANT, scopeId(7)), `https://login.microsoftonline.com/${TENANT}/adminconsent?client_id=${scopeId(7)}`);
  const text = signInInstructions({ displayName: 'sp-x-rayfin-signin', clientId: scopeId(7), tenantId: TENANT }).join('\n');
  assert.match(text, new RegExp(`sp-x-rayfin-signin \\(client id ${scopeId(7)}; client ids are not secret\\)`));
  assert.match(text, /Until a tenant administrator consents, each user is sent to Microsoft/);
  assert.match(text, /first time they sign in/);
  assert.ok(text.includes(adminConsentUrl(TENANT, scopeId(7))));
  assert.match(text, /requires each user to sign in with Microsoft/);
});

test('the final instructions do not ask users to consent, or print the admin URL, once tenant-wide consent is in place', () => {
  const text = signInInstructions({ displayName: 'sp-x-rayfin-signin', clientId: scopeId(7), tenantId: TENANT, consentInPlace: true }).join('\n');
  assert.match(text, /Tenant-wide consent is in place: users are not asked to consent/);
  assert.doesNotMatch(text, /first time they sign in|adminconsent/);
  assert.match(text, /requires each user to sign in with Microsoft/);
});

test('a first run creates the app registration and its enterprise application, records state and grants no consent', async () => {
  const h = harness();
  const result = await h.run(`${HOSTING}/`);
  assert.equal(result.action, 'created');
  assert.equal(result.tenantId, TENANT);
  assert.equal(h.calls[0].route, `/servicePrincipals(appId='${POWER_BI}')?$select=oauth2PermissionScopes`);
  assert.deepEqual(kinds(h.calls), [
    `GET /servicePrincipals(appId='${POWER_BI}')`, 'GET /applications', 'POST /applications', 'GET /servicePrincipals', 'POST /servicePrincipals',
    // Read-only look at whether tenant-wide consent is already in place (the Power BI service is not in this fixture tenant, so no grants are read).
    'GET /servicePrincipals', 'GET /servicePrincipals',
  ]);
  assert.match(h.calls[1].route, /^\/applications\?\$filter=displayName eq 'sp-smchecklist-rayfin-signin'&\$select=/);
  assert.deepEqual(h.calls[2].body, { displayName: 'sp-smchecklist-rayfin-signin', ...buildSignInAppPayload(HOSTING, SCOPE_IDS) });
  assert.deepEqual(h.calls[4].body, { appId: result.clientId });
  const [app] = h.tenant.apps;
  assert.equal(result.clientId, app.appId);
  assert.deepEqual(h.state.userSignIn, {
    clientId: app.appId, objectId: app.id, displayName: 'sp-smchecklist-rayfin-signin', redirectUris: spaUris(HOSTING), scopes: WANTED_SCOPES,
  });
  assert.deepEqual(h.saves.at(-1).userSignIn, h.state.userSignIn, 'the state is persisted');
  assert.equal(h.tenant.servicePrincipals[0].appId, app.appId);
  // The Foundry credentials in the state are left alone and never printed; no secret, grant or role assignment is created.
  assert.equal(h.state.servicePrincipal.clientSecret, SECRET);
  assert.ok(h.logs.every((line) => !line.includes(SECRET)));
  assert.ok(writes(h.calls).every((call) => !/oauth2PermissionGrants|addPassword|appRoleAssignment|adminconsent|keyCredentials/i.test(call.route + JSON.stringify(call.body ?? ''))));
  assert.ok(h.logs.some((line) => line.includes(adminConsentUrl(TENANT, app.appId))));
  assert.ok(h.logs.some((line) => /No admin consent was granted/.test(line)));
  assert.equal(result.consentInPlace, false);
});

test('a run with --grant-admin-consent grants one tenant-wide delegated grant to the Power BI service, reports it, and a rerun adds nothing', async () => {
  const powerBiPrincipal = '00000000-0000-4000-8000-0000000000cc';
  const tenant = newTenant({ servicePrincipals: [{ id: powerBiPrincipal, appId: POWER_BI }] });
  const h = harness({ tenant, options: { environment: 'smchecklist', grantAdminConsent: true } });
  const result = await h.run();
  assert.equal(result.consentInPlace, true);
  assert.equal(tenant.grants.length, 1);
  const [grant] = tenant.grants;
  assert.equal(grant.consentType, 'AllPrincipals');
  assert.equal(grant.resourceId, powerBiPrincipal);
  assert.equal(grant.clientId, tenant.servicePrincipals.find((principal) => principal.appId === result.clientId).id);
  assert.deepEqual(grant.scope.split(' ').sort(), [...WANTED_SCOPES].sort());
  assert.ok(h.logs.some((line) => /Tenant-wide consent granted/.test(line)));
  assert.ok(h.logs.every((line) => !/No admin consent was granted/.test(line)));
  assert.doesNotMatch(signInInstructions(result).join('\n'), /first time they sign in|adminconsent/);

  const again = await h.run();
  assert.equal(again.consentInPlace, true);
  assert.equal(tenant.grants.length, 1);
  assert.ok(h.logs.some((line) => /Tenant-wide consent already in place/.test(line)));
});

test('without the flag, a rerun reports consent that is already in place without changing anything, and an unreadable or partial grant never fails the run', async () => {
  const powerBiPrincipal = '00000000-0000-4000-8000-0000000000cc';
  const withPowerBi = () => newTenant({ servicePrincipals: [{ id: powerBiPrincipal, appId: POWER_BI }] });

  const granted = withPowerBi();
  await harness({ tenant: granted, options: { environment: 'smchecklist', grantAdminConsent: true } }).run();
  const reread = harness({ tenant: granted });
  const result = await reread.run();
  assert.equal(result.consentInPlace, true);
  assert.deepEqual(writes(reread.calls), []);
  assert.ok(reread.logs.some((line) => /Tenant-wide consent is already in place/.test(line)));
  assert.ok(reread.logs.every((line) => !/No admin consent was granted/.test(line)));

  const partial = withPowerBi();
  await harness({ tenant: partial, options: { environment: 'smchecklist', grantAdminConsent: true } }).run();
  partial.grants[0].scope = 'Workspace.Read.All';
  const narrow = harness({ tenant: partial });
  assert.equal((await narrow.run()).consentInPlace, false);
  assert.ok(narrow.logs.some((line) => /No admin consent was granted/.test(line)));

  const denied = harness({ tenant: withPowerBi(), failures: { 'GET /oauth2PermissionGrants': ['Authorization_RequestDenied: Insufficient privileges to complete the operation.'] } });
  assert.equal((await denied.run()).consentInPlace, false);
  assert.ok(denied.logs.some((line) => /No admin consent was granted/.test(line)));
});

test('a rerun changes nothing; the app is found by its recorded client id or, without state, by its exact name', async () => {
  const h = harness();
  const first = await h.run();
  h.calls.length = 0;
  const again = await h.run();
  assert.equal(again.action, 'already up to date');
  assert.equal(again.clientId, first.clientId);
  assert.deepEqual(writes(h.calls), []);
  // The last two reads look at whether tenant-wide consent is already in place; they never write.
  assert.deepEqual(kinds(h.calls), [`GET /servicePrincipals(appId='${POWER_BI}')`, 'GET /applications', 'GET /servicePrincipals', 'GET /servicePrincipals', 'GET /servicePrincipals']);
  assert.match(h.calls[1].route, new RegExp(`\\$filter=appId eq '${first.clientId}'`));

  // State lost: the exact name finds it again, and a similarly named app is not mistaken for it.
  h.tenant.apps.unshift({ id: scopeId(80), appId: scopeId(81), displayName: 'sp-smchecklist-rayfin-signin-old', passwordCredentials: [] });
  delete h.state.userSignIn;
  h.calls.length = 0;
  const byName = await h.run();
  assert.equal(byName.clientId, first.clientId);
  assert.deepEqual(writes(h.calls), []);
  assert.match(h.calls[1].route, /\$filter=displayName eq 'sp-smchecklist-rayfin-signin'&/);
  assert.equal(h.state.userSignIn.clientId, first.clientId);
});

test('a recorded app that was deleted is replaced instead of being patched blindly', async () => {
  const h = harness();
  const first = await h.run();
  h.tenant.apps.length = 0;
  h.tenant.servicePrincipals.length = 0;
  h.calls.length = 0;
  const second = await h.run();
  assert.equal(second.action, 'created');
  assert.notEqual(second.clientId, first.clientId);
  assert.equal(h.state.userSignIn.clientId, second.clientId);
  assert.ok(h.logs.some((line) => line.includes(`${first.clientId} no longer exists`)));
  assert.deepEqual(kinds(writes(h.calls)), ['POST /applications', 'POST /servicePrincipals']);
});

test('drifted redirect URIs and scopes are repaired with one targeted PATCH, setting the lists exactly', async () => {
  const h = harness();
  await h.run();
  const app = h.tenant.apps[0];
  app.spa.redirectUris.push('https://stale.example.net');
  app.requiredResourceAccess[0].resourceAccess.pop();
  h.calls.length = 0;
  const repaired = await h.run();
  assert.equal(repaired.action, 'updated (spa, requiredResourceAccess)');
  const patches = h.calls.filter((call) => call.method === 'PATCH');
  assert.equal(patches.length, 1);
  assert.equal(patches[0].route, `/applications/${app.id}`);
  assert.deepEqual(Object.keys(patches[0].body).sort(), ['requiredResourceAccess', 'spa']);
  assert.deepEqual(h.tenant.apps[0].spa.redirectUris, spaUris(HOSTING));
  assert.equal(h.tenant.apps[0].requiredResourceAccess[0].resourceAccess.length, WANTED_SCOPES.length);
  h.calls.length = 0;
  assert.equal((await h.run()).action, 'already up to date');
  assert.deepEqual(writes(h.calls), []);

  // A different hosting origin only changes the SPA redirect URIs, and the old origin is dropped.
  h.calls.length = 0;
  await h.run('https://new-host.webapp.fabricapps.net');
  assert.deepEqual(h.calls.filter((call) => call.method === 'PATCH').map((call) => call.body), [{ spa: { redirectUris: spaUris('https://new-host.webapp.fabricapps.net') } }]);
});

test('an app that was changed by hand to allow implicit grant or another tenant is brought back, and its secrets are flagged', async () => {
  const h = harness();
  await h.run();
  Object.assign(h.tenant.apps[0], {
    signInAudience: 'AzureADMultipleOrgs', isFallbackPublicClient: true,
    web: { implicitGrantSettings: { enableAccessTokenIssuance: true, enableIdTokenIssuance: true } }, passwordCredentials: [{ keyId: scopeId(60) }],
  });
  h.calls.length = 0;
  h.logs.length = 0;
  await h.run();
  assert.deepEqual(h.calls.filter((call) => call.method === 'PATCH').map((call) => call.body), [{
    signInAudience: 'AzureADMyOrg', isFallbackPublicClient: false, web: { implicitGrantSettings: { enableAccessTokenIssuance: false, enableIdTokenIssuance: false } },
  }]);
  assert.ok(h.logs.some((line) => /WARNING: .*client secrets/.test(line)));
  assert.equal(h.calls.some((call) => /passwordCredentials|removePassword/i.test(JSON.stringify(call.body ?? '') + call.method + call.route.split('?')[0])), false, 'secrets are only reported, never touched');
});

test('ambiguous, unusable or insecure inputs stop the step before anything is written', async () => {
  const duplicate = (id, app) => ({ id: scopeId(id), appId: scopeId(app), displayName: 'sp-smchecklist-rayfin-signin', passwordCredentials: [] });
  const ambiguous = harness({ tenant: newTenant({ apps: [duplicate(70, 71), duplicate(72, 73)] }) });
  await assert.rejects(ambiguous.run(), (error) => error.message.includes('2 app registrations are named "sp-smchecklist-rayfin-signin"')
    && error.message.includes(`client ids: ${scopeId(71)}, ${scopeId(73)}`));
  assert.deepEqual(writes(ambiguous.calls), []);
  assert.equal(ambiguous.saves.length, 0);

  const missingScope = harness({ tenant: newTenant({ scopes: powerBiScopes().filter((scope) => scope.value !== 'Item.Read.All') }) });
  await assert.rejects(missingScope.run(), /Item\.Read\.All/);
  assert.equal(missingScope.calls.length, 1, 'only the scope lookup ran: nothing was created');
  assert.equal(missingScope.saves.length, 0);

  const insecure = harness();
  await assert.rejects(insecure.run('http://x.webapp.fabricapps.net'), /must use https/);
  assert.equal(insecure.calls.length, 0);

  const noTenant = harness({ state: { servicePrincipal: {} } });
  await assert.rejects(noTenant.run(), /No tenant id is recorded/);
  assert.equal(noTenant.calls.length, 0);

  const unreadable = harness({ failures: { [`GET /servicePrincipals(appId='${POWER_BI}')`]: ['Request_ResourceNotFound'] } });
  await assert.rejects(unreadable.run(), /Could not read the Power BI Service principal.*Request_ResourceNotFound/s);
  assert.equal(unreadable.calls.length, 1);
});

test('an enterprise application that already exists or is still replicating is tolerated; other errors are not', async () => {
  const exists = harness({ failures: { 'POST /servicePrincipals': ['Another object with the same value for property servicePrincipalNames already exists.'] } });
  assert.equal((await exists.run()).action, 'created');

  const slow = harness({ failures: { 'POST /servicePrincipals': ["The appId 'x' of the service principal does not reference a valid application object.", 'Request_ResourceNotFound'] } });
  await slow.run();
  assert.deepEqual(slow.sleeps, [5000, 5000]);
  assert.equal(slow.tenant.servicePrincipals.length, 1);

  const denied = harness({ failures: { 'POST /servicePrincipals': ['Authorization_RequestDenied: Insufficient privileges to complete the operation.'] } });
  await assert.rejects(denied.run(), /Insufficient privileges/);
  assert.equal(denied.sleeps.length, 0);
  assert.equal(denied.state.userSignIn.clientId, denied.tenant.apps[0].appId, 'the app registration was recorded before the enterprise application was attempted');

  const never = harness({ failures: { 'POST /servicePrincipals': Array(8).fill('Request_ResourceNotFound') } });
  await assert.rejects(never.run(), /Request_ResourceNotFound/);
  assert.equal(never.sleeps.length, 7);
});

// ---------- end to end in a sandbox: a copy of the script, a fake `az` and a fake Rayfin CLI ----------
// The real Azure CLI can never be reached: the fake `az` comes first on PATH, AZURE_CONFIG_DIR points at an empty folder
// (no sign-in), and every run is probed first. State, Rayfin app folder and cloud are all fakes inside one temp folder.
const fakeAzScript = () => `
  const fs = require('node:fs');
  ${routeGraph.toString()}
  const args = process.argv.slice(2);
  if (args[0] === '--fake-probe') { console.log('FAKE-AZ'); process.exit(0); }
  fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ tool: 'az', args }) + '\\n');
  if (args[0] === 'account' && args[1] === 'show') {
    if (!args.includes('tenantId')) { console.log(process.env.FAKE_SUBSCRIPTION); process.exit(0); }
    // The tenant of the default subscription: FAKE_DEFAULT_TENANT until a subscription is selected with "az account set" (a profile whose default is elsewhere), then the
    // recorded one, unless FAKE_ACTIVE_TENANT says another. With FAKE_SWITCH_AFTER=n it moves there after n reads, as an "az login" in another terminal does.
    const entries = fs.readFileSync(process.env.FAKE_LOG, 'utf8').split('\\n').filter(Boolean).map((line) => JSON.parse(line));
    const reads = entries.filter((entry) => (entry.args ?? []).includes('tenantId')).length;
    const selected = entries.some((entry) => entry.tool === 'az' && entry.args[0] === 'account' && entry.args[1] === 'set');
    const moved = !process.env.FAKE_SWITCH_AFTER || reads > Number(process.env.FAKE_SWITCH_AFTER);
    console.log(process.env.FAKE_DEFAULT_TENANT && !selected ? process.env.FAKE_DEFAULT_TENANT : (moved && process.env.FAKE_ACTIVE_TENANT ? process.env.FAKE_ACTIVE_TENANT : '${TENANT}'));
    process.exit(0);
  }
  if (args[0] === 'account' && args[1] === 'get-access-token') { console.log('fake-token'); process.exit(0); }
  if (args[0] === 'account' && args[1] === 'set') process.exit(0);
  if (args[0] === 'rest') {
    const option = (name) => args[args.indexOf(name) + 1];
    const prefix = 'https://graph.microsoft.com/v1.0';
    const url = option('--url');
    if (!url || !url.startsWith(prefix)) { console.error('ERROR: not a Microsoft Graph v1.0 URL: ' + url); process.exit(1); }
    const tenant = JSON.parse(fs.readFileSync(process.env.FAKE_TENANT, 'utf8'));
    try {
      const body = args.includes('--body') ? JSON.parse(option('--body')) : undefined;
      const result = routeGraph(tenant, option('--method'), url.slice(prefix.length), body);
      fs.writeFileSync(process.env.FAKE_TENANT, JSON.stringify(tenant));
      if (result !== null && result !== undefined) console.log(JSON.stringify(result, null, 2));
    } catch (error) { console.error('ERROR: ' + error.message); process.exit(1); }
    process.exit(0);
  }
  console.error('Unexpected az call: ' + args.join(' '));
  process.exit(1);
`;
const fakeRayfinScript = `
  const fs = require('node:fs');
  const args = process.argv.slice(2);
  const log = (entry) => fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ tool: 'rayfin', ...entry }) + '\\n');
  if (args[0] === 'up') {
    log({ args, token: process.env.RAYFIN_TOKEN });
    if (process.env.FAKE_RAYFIN_UP_EXIT && !args.includes('--dry-run')) { console.error('fake rayfin: the deployment failed'); process.exit(Number(process.env.FAKE_RAYFIN_UP_EXIT)); }
    console.log(args.includes('--dry-run') ? '{"status":"dry-run"}' : JSON.stringify({ status: 'success', deployment: { fabricItemId: '00000000-0000-4000-8000-0000000000cc', fabricPortalUrl: 'https://app.fabric.microsoft.com/groups/g/appbackends/b', hostingUrl: process.env.FAKE_HOSTING_URL, fabricApiUrl: 'https://example.invalid/webapi/appbackends/b/', publishableKey: 'pk-fake-key' } }));
    process.exit(0);
  }
  if (args[0] === 'secret' && args[1] === 'set') {
    let value = '';
    try { value = fs.readFileSync(0, 'utf8'); } catch {}
    log({ args, value, token: process.env.RAYFIN_TOKEN });
    process.exit(0);
  }
  console.error('Unexpected rayfin call: ' + args.join(' '));
  process.exit(1);
`;

function installAzShim(bin, script) {
  const windows = process.platform === 'win32';
  writeFileSync(join(bin, windows ? 'az.cmd' : 'az'), windows
    // Same shape as the real az.cmd: %* is expanded inside an IF (...) block, where an unquoted ")" argument ends the block early.
    ? `@IF EXIST "${process.execPath}" (\r\n  "${process.execPath}" "${join(bin, script)}" %*\r\n) ELSE (\r\n  exit /b 1\r\n)\r\n`
    : `#!/bin/sh\n"${process.execPath}" "${join(bin, script)}" "$@"\n`, { mode: 0o700 });
}

function sandboxVars(box, extra = {}) {
  const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === 'path') ?? 'PATH';
  return {
    [pathKey]: `${box.bin}${delimiter}${process.env[pathKey]}`, AZURE_CONFIG_DIR: box.config,
    FAKE_LOG: box.log, FAKE_TENANT: box.tenant ?? '', FAKE_SUBSCRIPTION: SUBSCRIPTION, FAKE_HOSTING_URL: HOSTING, ...extra,
  };
}

function assertFakeAz(box, extra) {
  const probe = spawnSync('az --fake-probe', { shell: true, encoding: 'utf8', env: { ...process.env, ...sandboxVars(box, extra) } });
  if (!/FAKE-AZ/.test(probe.stdout ?? '')) throw new Error('The fake az does not shadow the real Azure CLI; refusing to continue.');
}

function makeSandbox({ tenant = newTenant() } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'smc-signin-'));
  const box = { dir, bin: join(dir, 'bin'), config: join(dir, 'azure-config'), repo: join(dir, 'repo'), log: join(dir, 'calls.jsonl'), tenant: join(dir, 'tenant.json') };
  const stateDir = join(box.repo, 'infra', '.deployment', 'signin');
  const cliDir = join(box.repo, 'rayfin-app', 'node_modules', '@microsoft', 'rayfin-cli');
  for (const folder of [box.bin, box.config, join(box.repo, 'scripts'), stateDir, cliDir]) mkdirSync(folder, { recursive: true });
  box.stateFile = join(stateDir, 'state.json');
  // The copy resolves its repo root from its own location, so it reads and writes only the state inside the sandbox.
  mkdirSync(join(box.repo, 'scripts', 'lib'), { recursive: true });
  for (const file of ['deploy.mjs', 'provision.mjs', 'deploy-rayfin.mjs', 'preflight.mjs', join('lib', 'cli.mjs'), join('lib', 'model.mjs'), join('lib', 'names.mjs'), join('lib', 'prompt.mjs')]) copyFileSync(fileURLToPath(new URL(`../scripts/${file}`, import.meta.url)), join(box.repo, 'scripts', file));
  writeFileSync(box.stateFile, JSON.stringify({
    azure: { subscription: SUBSCRIPTION, projectEndpoint: 'https://example.invalid/api/projects/p', modelDeploymentName: 'model' },
    servicePrincipal: { displayName: 'sp-signin-rayfin', tenantId: TENANT, clientId: 'foundry-app', objectId: 'foundry-object', clientSecret: SECRET },
  }));
  writeFileSync(join(cliDir, 'package.json'), JSON.stringify({ name: '@microsoft/rayfin-cli', bin: { rayfin: 'cli.js' } }));
  writeFileSync(join(cliDir, 'cli.js'), fakeRayfinScript);
  writeFileSync(join(box.bin, 'fake-az.cjs'), fakeAzScript());
  installAzShim(box.bin, 'fake-az.cjs');
  writeFileSync(box.log, '');
  writeFileSync(box.tenant, JSON.stringify(tenant));
  try { assertFakeAz(box); } catch (error) { rmSync(dir, { recursive: true, force: true }); throw error; }
  return box;
}

// The sandbox has no cloud for the smoke test to look at, so deploy.mjs and deploy-rayfin.mjs skip it unless a test asks for the real step with "--with-smoke".
function smokeArgs(script, args) {
  if (args.includes('--with-smoke')) return args.filter((arg) => arg !== '--with-smoke');
  return ['deploy.mjs', 'deploy-rayfin.mjs'].includes(script) && !args.includes('--skip-smoke') ? [...args, '--skip-smoke'] : args;
}

function runDeploy(box, args = [], extra = {}) {
  return spawnSync(process.execPath, [
    join(box.repo, 'scripts', 'deploy.mjs'), '--subscription', SUBSCRIPTION, '--environment', 'signin', '--skip-azure', '--skip-agents', '--skip-preflight', '--workspace-id', WORKSPACE, ...smokeArgs('deploy.mjs', args),
  ], { cwd: box.repo, encoding: 'utf8', env: { ...process.env, ...sandboxVars(box, extra) } });
}

const takeCalls = (box) => {
  const entries = readFileSync(box.log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  writeFileSync(box.log, '');
  return entries;
};
const graphCalls = (entries) => entries.filter((entry) => entry.tool === 'az' && entry.args[0] === 'rest').map((entry) => {
  const at = (name) => entry.args[entry.args.indexOf(name) + 1];
  return { method: at('--method'), url: at('--url'), body: entry.args.includes('--body') ? JSON.parse(at('--body')) : undefined, args: entry.args };
});
const secretsSet = (entries) => entries.filter((entry) => entry.tool === 'rayfin' && entry.args[0] === 'secret');
const GRAPH = 'https://graph.microsoft.com/v1.0';
const FOUNDRY_SECRETS = ['FOUNDRY_PROJECT_ENDPOINT', 'FOUNDRY_MODEL_DEPLOYMENT', 'FOUNDRY_TENANT_ID', 'FOUNDRY_CLIENT_ID', 'FOUNDRY_CLIENT_SECRET'];

test('end to end (sandbox): the sign-in app is configured through az rest between rayfin up and the secrets, and a rerun changes nothing', () => {
  const box = makeSandbox();
  try {
    const first = runDeploy(box, [], { FAKE_HOSTING_URL: `${HOSTING}/` });
    assert.equal(first.status, 0, first.stderr);
    const entries = takeCalls(box);
    const label = entries.map((entry) => (entry.tool === 'rayfin' ? `rayfin ${entry.args.slice(0, 2).join(' ')}` : `az ${entry.args[0]}`)).join(', ');
    const upIndex = entries.findIndex((entry) => entry.tool === 'rayfin' && entry.args.includes('--yes'));
    const firstSecret = entries.findIndex((entry) => entry.tool === 'rayfin' && entry.args[0] === 'secret');
    const graphIndexes = entries.flatMap((entry, index) => (entry.tool === 'az' && entry.args[0] === 'rest' ? [index] : []));
    assert.equal(graphIndexes.length, 7, label);
    assert.ok(upIndex >= 0 && graphIndexes.every((index) => index > upIndex && index < firstSecret), `Graph calls run after rayfin up and before the secrets: ${label}`);

    // Exactly these Graph calls, through az rest, all against v1.0. The last two only read, to see whether tenant-wide consent is already in place.
    const calls = graphCalls(entries);
    assert.deepEqual(calls.map((call) => `${call.method} ${call.url.slice(GRAPH.length).split('?')[0]}`), [
      `GET /servicePrincipals(appId='${POWER_BI}')`, 'GET /applications', 'POST /applications', 'GET /servicePrincipals', 'POST /servicePrincipals',
      'GET /servicePrincipals', 'GET /servicePrincipals',
    ]);
    assert.equal(calls[0].url, `${GRAPH}/servicePrincipals(appId='${POWER_BI}')?$select=oauth2PermissionScopes`);
    assert.deepEqual(calls[0].args, ['rest', '--method', 'GET', '--url', calls[0].url, '-o', 'json']);
    assert.deepEqual(calls[2].args.slice(0, 8), ['rest', '--method', 'POST', '--url', `${GRAPH}/applications`, '--headers', 'Content-Type=application/json', '--body']);
    assert.deepEqual(calls[2].body, { displayName: 'sp-signin-rayfin-signin', ...buildSignInAppPayload(HOSTING, SCOPE_IDS) });

    const tenant = JSON.parse(readFileSync(box.tenant, 'utf8'));
    const [app] = tenant.apps;
    assert.equal(tenant.apps.length, 1);
    assert.deepEqual(tenant.servicePrincipals.map((principal) => principal.appId), [app.appId]);
    assert.deepEqual(app.spa.redirectUris, spaUris(HOSTING));

    const secrets = secretsSet(entries);
    assert.deepEqual(secrets.map((entry) => entry.args[2]), [...FOUNDRY_SECRETS, 'USER_AUTH_CLIENT_ID', 'MODEL_WRITES']);
    assert.equal(secrets.find((entry) => entry.args[2] === 'USER_AUTH_CLIENT_ID').value, app.appId);
    assert.equal(secrets.find((entry) => entry.args[2] === 'FOUNDRY_TENANT_ID').value, TENANT);
    assert.equal(secrets.find((entry) => entry.args[2] === 'MODEL_WRITES').value, 'disabled', 'the app does not write to a model unless it was asked to');

    assert.ok(!first.stdout.includes(SECRET) && !first.stderr.includes(SECRET));
    assert.match(first.stdout, new RegExp(`sp-signin-rayfin-signin \\(client id ${app.appId}`));
    assert.ok(first.stdout.includes(`https://login.microsoftonline.com/${TENANT}/adminconsent?client_id=${app.appId}`));
    assert.ok(first.stdout.indexOf('Done. Open the app in Fabric') < first.stdout.indexOf('requires each user to sign in with Microsoft'), 'the final instructions come last');

    const state = JSON.parse(readFileSync(box.stateFile, 'utf8'));
    assert.deepEqual(state.userSignIn, { clientId: app.appId, objectId: app.id, displayName: 'sp-signin-rayfin-signin', redirectUris: spaUris(HOSTING), scopes: WANTED_SCOPES });
    assert.equal(state.servicePrincipal.clientSecret, SECRET, 'the rest of the state is preserved');
    assert.ok(!JSON.stringify(state.userSignIn).includes(SECRET));

    const second = runDeploy(box, [], { FAKE_HOSTING_URL: HOSTING });
    assert.equal(second.status, 0, second.stderr);
    const rerun = takeCalls(box);
    assert.deepEqual(graphCalls(rerun).map((call) => call.method), ['GET', 'GET', 'GET', 'GET', 'GET'], 'a rerun only reads');
    assert.match(second.stdout, /already up to date/);
    assert.equal(secretsSet(rerun).find((entry) => entry.args[2] === 'USER_AUTH_CLIENT_ID').value, app.appId);
    assert.equal(JSON.parse(readFileSync(box.tenant, 'utf8')).apps.length, 1);
  } finally { rmSync(box.dir, { recursive: true, force: true }); }
});

test('end to end (sandbox): --skip-signin skips the step and --skip-rayfin skips it with a warning', () => {
  const box = makeSandbox();
  try {
    const skipped = runDeploy(box, ['--skip-signin']);
    assert.equal(skipped.status, 0, skipped.stderr);
    const entries = takeCalls(box);
    assert.deepEqual(graphCalls(entries), []);
    assert.deepEqual(secretsSet(entries).map((entry) => entry.args[2]), [...FOUNDRY_SECRETS, 'MODEL_WRITES'], 'USER_AUTH_CLIENT_ID is not touched');
    assert.match(skipped.stdout, /Skipping the user sign-in app \(--skip-signin\)/);
    assert.doesNotMatch(skipped.stdout, /requires each user to sign in/);
    assert.equal(JSON.parse(readFileSync(box.stateFile, 'utf8')).userSignIn, undefined);

    const noRayfin = runDeploy(box, ['--skip-rayfin']);
    assert.equal(noRayfin.status, 0, noRayfin.stderr);
    const skippedRayfin = takeCalls(box);
    assert.deepEqual(skippedRayfin.filter((entry) => entry.tool === 'rayfin'), []);
    assert.deepEqual(graphCalls(skippedRayfin), []);
    assert.match(noRayfin.stdout, /WARNING: the user sign-in app registration was skipped because the Rayfin deployment was skipped/);
    assert.match(noRayfin.stdout, /Done \(Rayfin deployment skipped\)/);

    const quiet = runDeploy(box, ['--skip-rayfin', '--skip-signin']);
    assert.equal(quiet.status, 0, quiet.stderr);
    assert.doesNotMatch(quiet.stdout, /WARNING/);
  } finally { rmSync(box.dir, { recursive: true, force: true }); }
});

test('end to end (sandbox): a sign-in failure stops before any secret is set and bad inputs fail before any cloud call', () => {
  const box = makeSandbox({ tenant: newTenant({ scopes: powerBiScopes().filter((scope) => scope.value !== 'Item.Read.All') }) });
  try {
    const missing = runDeploy(box);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /Item\.Read\.All \(not offered by the Power BI Service\)/);
    assert.match(missing.stderr, /Rayfin secrets were not updated in this run[^]*--skip-signin/);
    const entries = takeCalls(box);
    assert.equal(graphCalls(entries).length, 1, 'only the scope lookup ran');
    assert.deepEqual(secretsSet(entries), []);
    assert.deepEqual(JSON.parse(readFileSync(box.tenant, 'utf8')).apps, []);
    assert.equal(JSON.parse(readFileSync(box.stateFile, 'utf8')).userSignIn, undefined);
    assert.ok(!missing.stdout.includes(SECRET) && !missing.stderr.includes(SECRET));

    const insecure = runDeploy(box, [], { FAKE_HOSTING_URL: 'http://insecure.example.net' });
    assert.equal(insecure.status, 1);
    assert.match(insecure.stderr, /must use https/);
    const insecureCalls = takeCalls(box);
    assert.deepEqual(graphCalls(insecureCalls), []);
    assert.deepEqual(secretsSet(insecureCalls), []);

    const badName = runDeploy(box, ['--service-principal', 'bad&name']);
    assert.equal(badName.status, 1);
    assert.match(badName.stderr, /sign-in app name/);
    assert.deepEqual(takeCalls(box), [], 'nothing, not even az account show, ran');
    assert.equal(runDeploy(box, ['--service-principal', 'bad&name', '--skip-signin']).status, 0, 'the name only matters when the step runs');
  } finally { rmSync(box.dir, { recursive: true, force: true }); }
});

test('end to end (sandbox): a sign-in app name with spaces survives the command line and the JSON body round-trips', () => {
  const box = makeSandbox();
  try {
    const result = runDeploy(box, ['--service-principal', 'Contoso Rayfin_1.0']);
    assert.equal(result.status, 0, result.stderr);
    const calls = graphCalls(takeCalls(box));
    assert.match(calls[1].url, /\$filter=displayName eq 'Contoso Rayfin_1\.0-signin'&\$select=/);
    assert.equal(calls.find((call) => call.method === 'POST' && call.url.endsWith('/applications')).body.displayName, 'Contoso Rayfin_1.0-signin');
    assert.deepEqual(JSON.parse(readFileSync(box.tenant, 'utf8')).apps.map((app) => app.displayName), ['Contoso Rayfin_1.0-signin']);
    assert.equal(JSON.parse(readFileSync(box.stateFile, 'utf8')).userSignIn.displayName, 'Contoso Rayfin_1.0-signin');
  } finally { rmSync(box.dir, { recursive: true, force: true }); }
});

test('end to end (sandbox): a sign-in to another tenant stops the deployment, from the start or in the middle, and a rerun in the right tenant continues', () => {
  const box = makeSandbox();
  const OTHER_TENANT = '99999999-8888-4777-8666-555555555555';
  const describe = (entry) => `${entry.tool} ${entry.args.join(' ')}`;
  try {
    // The environment was provisioned in TENANT and the Azure CLI is signed in to another one (an `az login` since): nothing is created, requested or sent.
    const wrong = runDeploy(box, [], { FAKE_ACTIVE_TENANT: OTHER_TENANT });
    assert.equal(wrong.status, 1);
    assert.match(wrong.stderr, new RegExp(`signed in to the tenant ${OTHER_TENANT}, but the environment "signin" belongs to the tenant ${TENANT}`));
    assert.ok(wrong.stderr.includes(`\n  az account set --subscription ${SUBSCRIPTION}\nOtherwise sign in again:\n  az login --tenant ${TENANT}`), 'the way back is printed, the one without a browser first');
    assert.deepEqual(takeCalls(box).map(describe), ['az account show --query id -o tsv', `az account set --subscription ${SUBSCRIPTION}`, 'az account show --query tenantId -o tsv'], 'no token, no Graph call, no Rayfin command');

    // In the middle: the sign-in moves after the app was deployed (what happened during the end-user run: the Graph calls and the secrets would have gone to the other tenant).
    // The tenant is read at the start, at the start of the Rayfin step, before the Rayfin token is requested, and before the sign-in step: it moves after the third read.
    const midRun = runDeploy(box, [], { FAKE_ACTIVE_TENANT: OTHER_TENANT, FAKE_SWITCH_AFTER: '3' });
    assert.equal(midRun.status, 1);
    assert.match(midRun.stderr, new RegExp(`signed in to the tenant ${OTHER_TENANT}, but the environment "signin" belongs to the tenant ${TENANT}`));
    const stopped = takeCalls(box);
    assert.equal(stopped.filter((entry) => entry.tool === 'rayfin' && entry.args.includes('--yes')).length, 1, 'the app had been deployed');
    assert.deepEqual(graphCalls(stopped), [], 'but nothing was sent to the other tenant');
    assert.deepEqual(secretsSet(stopped), []);
    assert.equal(JSON.parse(readFileSync(box.stateFile, 'utf8')).rayfin.hostingUrl, HOSTING, 'the deployed app was recorded, so that the rerun continues');

    const rerun = runDeploy(box, []);
    assert.equal(rerun.status, 0, rerun.stderr);
    const finished = takeCalls(box);
    assert.ok(graphCalls(finished).length > 0 && secretsSet(finished).length > 0, 'the rerun configured the sign-in and the secrets');
    assert.equal(JSON.parse(readFileSync(box.stateFile, 'utf8')).userSignIn.displayName, 'sp-signin-rayfin-signin');
  } finally { rmSync(box.dir, { recursive: true, force: true }); }
});

test('end to end (sandbox): the tenant is checked before the first Fabric call of step 2, and a step that fails after the sign-in moved is explained by it', () => {
  const box = makeSandbox();
  const OTHER_TENANT = '99999999-8888-4777-8666-555555555555';
  const tenantReads = (entries) => entries.filter((entry) => entry.tool === 'az' && entry.args.includes('tenantId')).length;
  const changed = new RegExp(`signed in to the tenant ${OTHER_TENANT}, but the environment "signin" belongs to the tenant ${TENANT}`);
  try {
    // The sign-in moves right after the first check: the second one, at the start of the Rayfin step, stops it before a token is requested or the Rayfin CLI is run.
    const early = runDeploy(box, [], { FAKE_ACTIVE_TENANT: OTHER_TENANT, FAKE_SWITCH_AFTER: '1' });
    assert.equal(early.status, 1);
    assert.match(early.stderr, changed);
    assert.doesNotMatch(early.stderr, /The step that stopped had failed with/, 'nothing had failed: the check stopped it');
    const entries = takeCalls(box);
    assert.equal(tenantReads(entries), 2);
    assert.deepEqual(entries.filter((entry) => entry.tool === 'rayfin' || entry.args.includes('get-access-token')), [], 'no token was requested and the Rayfin CLI did not run');

    // The sign-in moves after the last check before the deployment, and the deployment fails with what the other tenant answers: the cause is reported, and the failure under it.
    const failing = runDeploy(box, [], { FAKE_ACTIVE_TENANT: OTHER_TENANT, FAKE_SWITCH_AFTER: '3', FAKE_RAYFIN_UP_EXIT: '1' });
    assert.equal(failing.status, 1);
    assert.match(failing.stderr, changed);
    assert.match(failing.stderr, /az login --tenant 11111111-2222-4333-8444-555555555555\n\nThe step that stopped had failed with:\n[^]*up --yes failed \(exit 1\)\.\n {2}fake rayfin: the deployment failed/);
    assert.equal(tenantReads(takeCalls(box)), 4, 'the three checks, and one more after the failure');

    // The same failure with the sign-in where it was: the error is the one the step gave, with no tenant in it.
    const sameTenant = runDeploy(box, [], { FAKE_RAYFIN_UP_EXIT: '1' });
    assert.equal(sameTenant.status, 1);
    assert.match(sameTenant.stderr, /up --yes failed \(exit 1\)\.\nfake rayfin: the deployment failed/);
    assert.doesNotMatch(sameTenant.stderr, /signed in to the tenant|The step that stopped/);
    takeCalls(box);   // the fake az counts the reads of the tenant in this log

    // The sign-in moves after the app was deployed, in the seconds before the sign-in app is first written: nothing is created in the other tenant, no secret is set, and the
    // report is the change of tenant (once: the note that the app is deployed is kept, and the failure is not explained a second time).
    const beforeWrite = runDeploy(box, [], { FAKE_ACTIVE_TENANT: OTHER_TENANT, FAKE_SWITCH_AFTER: '4' });
    assert.equal(beforeWrite.status, 1);
    assert.match(beforeWrite.stderr, changed);
    assert.match(beforeWrite.stderr, /The Rayfin app is deployed, but the Rayfin secrets were not updated in this run/);
    assert.doesNotMatch(beforeWrite.stderr, /The step that stopped had failed with/);
    const writes = takeCalls(box);
    assert.ok(graphCalls(writes).length > 0 && graphCalls(writes).every((call) => call.method === 'GET'), 'it had only read when the write was refused');
    assert.deepEqual(secretsSet(writes), []);
    assert.deepEqual(JSON.parse(readFileSync(box.tenant, 'utf8')).apps, [], 'no app registration was created');
    assert.equal(JSON.parse(readFileSync(box.stateFile, 'utf8')).userSignIn, undefined);
  } finally { rmSync(box.dir, { recursive: true, force: true }); }
});

test('what was looked up for the workspace is recorded only when the sign-in is still in the deployment\'s tenant, and the Graph writes of the sign-in app are refused when it is not', async () => {
  // A workspace found by name with a sign-in that moved would be the other tenant's: recorded, it would be reused by the rerun, which looks nothing up again.
  const options = { workspaceName: 'Semantic Model Checklist', environment: 'envx' };
  const found = { id: WORKSPACE, name: 'Semantic Model Checklist', created: false };
  const checks = [];
  const saved = [];
  const moves = (after) => () => { checks.push('check'); if (checks.length > after) throw Object.assign(new Error('signed in to another tenant'), { code: 'TENANT_CHANGED' }); };
  const state = {};
  await assert.rejects(resolveWorkspace(options, state, { assertTenant: moves(1), ensure: async () => found, save: (current) => saved.push(current) }), /another tenant/);
  assert.equal(state.rayfin, undefined, 'nothing was recorded');
  assert.deepEqual(saved, []);
  assert.equal(checks.length, 2, 'before the look-up, and after it');

  checks.length = 0;
  const kept = {};
  assert.deepEqual(await resolveWorkspace(options, kept, { assertTenant: moves(2), ensure: async () => ({ ...found, created: true }), save: (current) => saved.push(current) }), { ...found, created: true });
  assert.deepEqual(kept.rayfin, { workspaceId: WORKSPACE, workspaceCreated: true });
  assert.equal(saved.length, 1);

  // A workspace this run just created is recorded as created even when the sign-in moves right after it (no second check: the one before its creation said which tenant it
  // is in, and teardown must be able to delete it); the check before the Rayfin token stops the run after that.
  checks.length = 0;
  const created = {};
  await resolveWorkspace(options, created, { assertTenant: moves(1), ensure: async () => ({ ...found, created: true }), save: () => {} });
  assert.deepEqual(created.rayfin, { workspaceId: WORKSPACE, workspaceCreated: true });
  assert.equal(checks.length, 1, 'only the first check');

  // The look-up is given the check too (it makes it before it creates anything), and a workspace id that was given needs no look-up and so no second check.
  let given;
  checks.length = 0;
  await resolveWorkspace(options, {}, { assertTenant: moves(9), ensure: async (_, deps) => { given = deps; return found; }, save: () => {} });
  assert.equal(typeof given.assertTenant, 'function');
  assert.equal(checks.length, 2);
  checks.length = 0;
  await resolveWorkspace({ ...options, workspaceId: WORKSPACE }, {}, { assertTenant: moves(9), ensure: async () => ({ id: WORKSPACE, created: false }), save: () => {} });
  assert.equal(checks.length, 1, 'only the first check');
  assert.equal((await resolveWorkspace(options, {}, { ensure: async () => found, save: () => {} })).id, WORKSPACE, 'with no check given nothing is checked');

  // A Graph read goes straight through; every write is preceded by the check, and a refused one is never sent.
  const sent = [];
  const graph = tenantGuardedGraph(moves(0), (method, route, body) => { sent.push(`${method} ${route}`); return { body }; });
  checks.length = 0;
  assert.deepEqual(graph('GET', '/applications'), { body: undefined });
  assert.equal(checks.length, 0);
  for (const method of ['POST', 'PATCH', 'PUT', 'DELETE']) assert.throws(() => graph(method, '/applications', { x: 1 }), /another tenant/, method);
  assert.deepEqual(sent, ['GET /applications'], 'a write that was refused was not sent');
  assert.equal(checks.length, 4);
  const open = tenantGuardedGraph(() => {}, (method, route, body) => ({ method, route, body }));
  assert.deepEqual(open('POST', '/servicePrincipals', { appId: 'a' }), { method: 'POST', route: '/servicePrincipals', body: { appId: 'a' } });
});

test('a workspace is not created, or even looked for, with a sign-in that has moved: the tenant is checked right before the creating call', async () => {
  const options = { capacityId: activeCapacity.id, workspaceName: 'Semantic Model Checklist' };
  const fresh = fabricFake();
  const seen = [];
  await ensureWorkspace(options, { fabric: fresh.request, log: quietLog, assertTenant: () => seen.push(fresh.calls.map((call) => call.method)) });
  assert.deepEqual(seen, [['GET']], 'once, after the look-up by name and right before the POST');
  assert.equal(fresh.calls.at(-1).method, 'POST');

  const moved = fabricFake();
  await assert.rejects(ensureWorkspace(options, { fabric: moved.request, log: quietLog, assertTenant: () => { throw new Error('signed in to another tenant'); } }), /signed in to another tenant/);
  assert.equal(moved.calls.some((call) => call.method === 'POST'), false, 'nothing was created');

  // Nothing is created in these two, so nothing is asked.
  const forbidden = () => { throw new Error('the tenant must not be asked when nothing is created'); };
  const reuse = fabricFake({ workspaces: [{ id: WORKSPACE, displayName: 'Semantic Model Checklist' }] });
  assert.equal((await ensureWorkspace(options, { fabric: reuse.request, log: quietLog, assertTenant: forbidden })).created, false);
  assert.deepEqual(await ensureWorkspace({ workspaceId: WORKSPACE }, { fabric: fabricFake().request, log: quietLog, assertTenant: forbidden }), { id: WORKSPACE, created: false });

  // The token that creates the workspace is taken before the check, and the request is sent with it: a workspace that is created is created in the tenant that was checked,
  // wherever the sign-in goes after the check. The look-up before it takes no token of its own here (a test double), and a token that cannot be taken creates nothing.
  const order = [];
  const request = async (method, route, body, opts) => {
    order.push(method === 'GET' ? 'GET' : `${method} ${route} with ${opts?.token}`);
    return method === 'GET' ? { status: 200, json: { value: [] } } : { status: 201, json: { id: WORKSPACE } };
  };
  const made = await ensureWorkspace(options, { fabric: request, log: quietLog, token: () => { order.push('token'); return 'T1'; }, assertTenant: () => order.push('check') });
  assert.deepEqual(order, ['GET', 'token', 'check', 'POST /workspaces with T1']);
  assert.deepEqual(made, { id: WORKSPACE, name: 'Semantic Model Checklist', created: true });
  const unavailable = fabricFake();
  await assert.rejects(ensureWorkspace(options, { fabric: unavailable.request, log: quietLog, token: () => { throw new Error('no token'); }, assertTenant: forbidden }), /no token/);
  assert.equal(unavailable.calls.some((call) => call.method === 'POST'), false);
});

test('end to end (sandbox): the deployment selects its own subscription first, so a default subscription in another tenant does not stop it', () => {
  const box = makeSandbox();
  const OTHER_TENANT = '99999999-8888-4777-8666-555555555555';
  try {
    // An account of another tenant is the default (it was the last one signed in), and the subscription of the deployment is still in the profile.
    const result = runDeploy(box, [], { FAKE_DEFAULT_TENANT: OTHER_TENANT });
    assert.equal(result.status, 0, result.stderr);
    const entries = takeCalls(box);
    const first = entries.slice(0, 3).map((entry) => `${entry.tool} ${entry.args.join(' ')}`);
    assert.deepEqual(first, ['az account show --query id -o tsv', `az account set --subscription ${SUBSCRIPTION}`, 'az account show --query tenantId -o tsv'], 'selected before the tenant is looked at');
    assert.ok(secretsSet(entries).length > 0, 'the deployment went through');
  } finally { rmSync(box.dir, { recursive: true, force: true }); }
});

test('a Graph read that fails for a moment is asked again, and a write or an answer that will not change is not', () => {
  const calls = [];
  const waits = [];
  const wait = (ms) => waits.push(ms);
  const scripted = (...outcomes) => (args) => { calls.push(args); const next = outcomes.shift(); if (next instanceof Error) throw next; return next; };
  const failed = (reason) => new Error(`az rest --method GET failed (exit 1).\n${reason}`);
  const reset = () => { calls.length = 0; waits.length = 0; };

  assert.deepEqual(graphRequest('GET', '/applications?$top=1', undefined, { run: scripted(failed('ERROR: Too Many Requests'), failed(''), { value: [1] }), wait }), { value: [1] });
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[0], ['rest', '--method', 'GET', '--url', 'https://graph.microsoft.com/v1.0/applications?$top=1']);
  assert.deepEqual(waits, [2000, 4000]);

  reset();
  assert.throws(() => graphRequest('GET', '/x', undefined, { run: scripted(failed('1'), failed('2'), failed('3')), wait }), /\n3$/, 'the last error is kept');
  assert.equal(calls.length, 3);

  for (const reason of ['ERROR: Forbidden: Insufficient privileges to complete the operation.', 'ERROR: Request_ResourceNotFound', 'ERROR: Bad Request 400', 'AADSTS70043: the refresh token has expired', "ERROR: Please run 'az login' to setup account."]) {
    reset();
    assert.throws(() => graphRequest('GET', '/x', undefined, { run: scripted(failed(reason)), wait }), (error) => error.message.includes(reason));
    assert.equal(calls.length, 1, `${reason}: asking again cannot change it`);
    assert.deepEqual(waits, []);
  }

  reset();
  assert.throws(() => graphRequest('POST', '/servicePrincipals', { appId: 'a' }, { run: scripted(failed('ERROR: Too Many Requests'), { id: 'b' }), wait }), /Too Many Requests/);
  assert.equal(calls.length, 1, 'a write may have gone through, so it is never repeated');
  assert.deepEqual(calls[0].slice(0, 8), ['rest', '--method', 'POST', '--url', 'https://graph.microsoft.com/v1.0/servicePrincipals', '--headers', 'Content-Type=application/json', '--body']);
  assert.equal(calls[0][8], '{"appId":"a"}');
});

function withEnv(vars, work) {
  const previous = Object.fromEntries(Object.keys(vars).map((key) => [key, process.env[key]]));
  const print = console.log;
  Object.assign(process.env, vars);
  console.log = () => {};
  try { return work(); } finally {
    console.log = print;
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
}

test('the Foundry service principal is looked up by its exact name, so the sign-in app is never mistaken for it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'smc-sp-lookup-'));
  const box = { bin: join(dir, 'bin'), config: join(dir, 'azure-config'), log: join(dir, 'calls.jsonl') };
  mkdirSync(box.bin);
  mkdirSync(box.config);
  writeFileSync(box.log, '');
  writeFileSync(join(box.bin, 'fake-az.cjs'), `
    const fs = require('node:fs');
    const args = process.argv.slice(2);
    if (args[0] === '--fake-probe') { console.log('FAKE-AZ'); process.exit(0); }
    fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ tool: 'az', args }) + '\\n');
    const apps = JSON.parse(process.env.FAKE_APPS);
    const option = (name) => args[args.indexOf(name) + 1];
    if (args[0] === 'account' && args[1] === 'show') { console.log('${TENANT}'); process.exit(0); }
    if (args[0] === 'ad' && args[1] === 'app' && args[2] === 'list') {
      let matches = apps;
      // --display-name is a prefix match in the real Azure CLI; --filter is whatever OData expression it is given.
      if (args.includes('--display-name')) matches = apps.filter((app) => app.displayName.startsWith(option('--display-name')));
      if (args.includes('--filter')) { const exact = /^displayName eq '(.*)'$/.exec(option('--filter')); matches = exact ? apps.filter((app) => app.displayName === exact[1]) : []; }
      console.log(matches.length ? matches[0].appId : '');
      process.exit(0);
    }
    if (args[0] === 'ad' && args[1] === 'sp' && args[2] === 'show') { console.log('object-of-' + option('--id')); process.exit(0); }
    if (args[0] === 'ad' && args[1] === 'sp' && args[2] === 'create-for-rbac') { console.log(JSON.stringify({ appId: 'new-foundry-app', password: 'new-password' })); process.exit(0); }
    console.error('Unexpected az call: ' + args.join(' '));
    process.exit(1);
  `);
  installAzShim(box.bin, 'fake-az.cjs');
  const signIn = { appId: 'signin-app-id', displayName: 'sp-envx-rayfin-signin' };
  const foundry = { appId: 'foundry-app-id', displayName: 'sp-envx-rayfin' };
  try {
    // The sign-in app is listed first on purpose: a prefix match on "sp-envx-rayfin" would return it.
    const extra = { FAKE_APPS: JSON.stringify([signIn, foundry]) };
    assertFakeAz(box, extra);
    const found = withEnv(sandboxVars(box, extra), () => ensureServicePrincipal({ environment: 'envx' }, { servicePrincipal: { clientId: 'foundry-app-id', clientSecret: 'kept-secret' } }));
    assert.deepEqual(found, { displayName: 'sp-envx-rayfin', tenantId: TENANT, clientId: 'foundry-app-id', objectId: 'object-of-foundry-app-id', clientSecret: 'kept-secret' });
    const lookups = readFileSync(box.log, 'utf8').trim().split('\n').map((line) => JSON.parse(line).args).filter((args) => args.slice(0, 3).join(' ') === 'ad app list');
    assert.equal(lookups.length, 1);
    assert.ok(lookups[0].includes('--filter') && !lookups[0].includes('--display-name'));

    // With only the sign-in app present, a Foundry service principal is created rather than the sign-in app adopted.
    const onlySignIn = { FAKE_APPS: JSON.stringify([signIn]) };
    const created = withEnv(sandboxVars(box, onlySignIn), () => ensureServicePrincipal({ environment: 'envx' }, {}));
    assert.equal(created.clientId, 'new-foundry-app');
    assert.equal(created.clientSecret, 'new-password');
    const calls = readFileSync(box.log, 'utf8').trim().split('\n').map((line) => JSON.parse(line).args);
    assert.ok(calls.some((args) => args.slice(0, 3).join(' ') === 'ad sp create-for-rbac' && args.includes('sp-envx-rayfin')));
    assert.ok(calls.every((args) => !args.includes('reset')), 'no credential was added to the sign-in app');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---------- Fabric workspace, Rayfin authentication and the recorded deployment ----------
test('the new options are plain flags and values, and the old token flag is still accepted', () => {
  const options = parseArgs(['--item-name', 'my-app', '--rayfin-login', '--skip-preflight', '--use-azure-cli-token']);
  assert.deepEqual([options.itemName, options.rayfinLogin, options.skipPreflight, options.useAzureCliToken], ['my-app', true, true, true]);
  assert.equal(parseArgs([]).itemName, undefined, 'the default name is applied at deployment time, so a recorded name can win');
  assert.throws(() => parseArgs(['--item-name']), /Missing value/);
  assert.equal(DEFAULT_ITEM_NAME, 'semantic-model-checklist-foundry');
});

const fabricFake = ({ workspaces = [], capacities = [], created = { status: 201, json: { id: '00000000-0000-4000-8000-0000000000dd' } } } = {}) => {
  const calls = [];
  const request = async (method, route, body) => {
    calls.push({ method, route, body });
    if (method === 'GET' && route.startsWith('/workspaces')) return { status: 200, json: { value: workspaces } };
    if (method === 'GET' && route.startsWith('/capacities')) return { status: 200, json: { value: capacities } };
    if (method === 'POST' && route === '/workspaces') return created;
    throw new Error(`unexpected ${method} ${route}`);
  };
  return { request, calls };
};
const quietLog = () => {};
const activeCapacity = { id: '00000000-0000-4000-8000-000000000a01', displayName: 'cap-one', sku: 'F8', state: 'Active', region: 'West US 3' };

test('an explicit workspace is used as is, without a call to Fabric', async () => {
  const fake = fabricFake();
  const workspace = await ensureWorkspace({ workspaceId: WORKSPACE }, { fabric: fake.request, log: quietLog });
  assert.deepEqual(workspace, { id: WORKSPACE, created: false });
  assert.deepEqual(fake.calls, []);
});

test('a workspace is created on the given capacity, and an existing one with the same name is reused, not created', async () => {
  const options = { capacityId: activeCapacity.id, workspaceName: 'Semantic Model Checklist' };
  const fresh = fabricFake();
  assert.deepEqual(await ensureWorkspace(options, { fabric: fresh.request, log: quietLog }), { id: '00000000-0000-4000-8000-0000000000dd', name: 'Semantic Model Checklist', created: true });
  assert.deepEqual(fresh.calls.at(-1), { method: 'POST', route: '/workspaces', body: { displayName: 'Semantic Model Checklist', capacityId: activeCapacity.id } });

  const reuse = fabricFake({ workspaces: [{ id: WORKSPACE, displayName: 'Semantic Model Checklist' }, { id: 'other', displayName: 'Other' }] });
  assert.deepEqual(await ensureWorkspace(options, { fabric: reuse.request, log: quietLog }), { id: WORKSPACE, name: 'Semantic Model Checklist', created: false });
  assert.ok(reuse.calls.every((call) => call.method === 'GET'), 'nothing was created');

  const twins = fabricFake({ workspaces: [{ id: 'a', displayName: 'Semantic Model Checklist' }, { id: 'b', displayName: 'Semantic Model Checklist' }] });
  await assert.rejects(ensureWorkspace(options, { fabric: twins.request, log: quietLog }), /More than one workspace has this name/);

  const refused = fabricFake({ created: { status: 403, json: { errorCode: 'Forbidden' } } });
  await assert.rejects(ensureWorkspace(options, { fabric: refused.request, log: quietLog }), /Creating the Fabric workspace failed \(HTTP 403\)/);
});

test('without --capacity-id the only active capacity is used, and an ambiguous or empty choice stops with what to do', async () => {
  const messages = [];
  const one = fabricFake({ capacities: [activeCapacity, { ...activeCapacity, id: 'paused', state: 'Inactive' }] });
  const workspace = await ensureWorkspace({ workspaceName: 'W' }, { fabric: one.request, log: (message) => messages.push(message) });
  assert.equal(workspace.created, true);
  assert.equal(one.calls.find((call) => call.method === 'POST').body.capacityId, activeCapacity.id);
  assert.match(messages[0], /Using the Fabric capacity "cap-one" \(F8, West US 3\)/);

  const two = fabricFake({ capacities: [activeCapacity, { ...activeCapacity, id: 'b' }] });
  await assert.rejects(ensureWorkspace({ workspaceName: 'W' }, { fabric: two.request, log: quietLog }), /More than one Fabric capacity[^]*--capacity-id/);
  assert.equal(two.calls.some((call) => call.method === 'POST'), false, 'nothing was created');
  await assert.rejects(ensureWorkspace({ workspaceName: 'W' }, { fabric: fabricFake().request, log: quietLog }), /No Fabric capacity[^]*--workspace-id/);
});

test('the hosting URL that rayfin up adds to rayfin.yml is taken out again, and any other change is left alone', () => {
  const before = 'services:\n  auth:\n    allowedRedirectUris:\n      - http://localhost:5173\n      - http://127.0.0.1:5173\n  data:\n    enabled: true\n';
  const added = before.replace('      - http://127.0.0.1:5173\n', '      - http://127.0.0.1:5173\n      - https://example-app-0000000000-westus3.webapp.fabricapps.net\n');
  assert.equal(withoutHostingUrls(before, added), before);
  assert.equal(withoutHostingUrls(before, added.replace(/\n/g, '\r\n')), before, 'line endings do not matter');
  assert.equal(withoutHostingUrls(before, before), undefined, 'nothing changed, nothing to restore');
  assert.equal(withoutHostingUrls(before, added.replace('enabled: true', 'enabled: false')), undefined, 'a real edit is kept');
  assert.equal(withoutHostingUrls(before, added.replace('  data:', '  database:')), undefined);
  assert.equal(withoutHostingUrls(before, `${before}      - http://plain-http.example\n`), undefined, 'only an https hosting URL is taken out');
  assert.equal(withoutHostingUrls(before, before.replace('      - http://127.0.0.1:5173\n', '')), undefined, 'a removed line is a real edit');
});

test('the item id comes from the Rayfin receipt, or from the project deployment record when the receipt lacks it', () => {
  const id = '00000000-0000-4000-8000-0000000000cc';
  assert.equal(receiptItemId({ deployment: { fabricItemId: id } }, 'app', () => { throw new Error('not read'); }), id);
  const record = () => ({ deployments: { first: { itemName: 'other', fabricItemId: '00000000-0000-4000-8000-0000000000ee' }, second: { itemName: 'app', fabricItemId: id } } });
  assert.equal(receiptItemId({ deployment: {} }, 'app', record), id);
  assert.equal(receiptItemId({}, 'missing', record), undefined);
  assert.equal(receiptItemId({}, 'app', () => { throw new Error('no record'); }), undefined);
  assert.equal(receiptItemId({ deployment: { fabricItemId: 'not-a-guid' } }, 'app', () => ({})), undefined);
});

test('end to end (sandbox): Rayfin is authenticated with the Azure CLI sign-in by default, and the deployment is recorded for teardown', () => {
  const box = makeSandbox();
  try {
    const result = runDeploy(box);
    assert.equal(result.status, 0, result.stderr);
    const rayfin = takeCalls(box).filter((entry) => entry.tool === 'rayfin');
    assert.ok(rayfin.length >= 4 && rayfin.every((entry) => entry.token === 'fake-token'), 'every Rayfin call carries the Azure CLI token');
    assert.ok(!result.stdout.includes('fake-token') && !result.stderr.includes('fake-token'), 'the token is never printed');
    assert.deepEqual(rayfin.find((entry) => entry.args.includes('--yes')).args.slice(-4), ['--workspace-id', WORKSPACE, '--item-name', DEFAULT_ITEM_NAME]);
    const state = JSON.parse(readFileSync(box.stateFile, 'utf8'));
    assert.equal(state.rayfin.workspaceId, WORKSPACE);
    assert.equal(state.rayfin.workspaceCreated, false, 'a workspace that was given is never marked for deletion');
    assert.equal(state.rayfin.itemId, '00000000-0000-4000-8000-0000000000cc');
    assert.equal(state.rayfin.itemName, DEFAULT_ITEM_NAME);
    assert.match(result.stdout, /node scripts\/teardown\.mjs --environment signin --yes/);

    const own = runDeploy(box, ['--rayfin-login', '--item-name', 'custom-app']);
    assert.equal(own.status, 0, own.stderr);
    const ownCalls = takeCalls(box).filter((entry) => entry.tool === 'rayfin');
    assert.ok(ownCalls.every((entry) => entry.token === undefined), 'with --rayfin-login the Rayfin session is used');
    assert.ok(ownCalls.find((entry) => entry.args.includes('--yes')).args.includes('custom-app'));

    const again = runDeploy(box);
    assert.equal(again.status, 0, again.stderr);
    assert.ok(takeCalls(box).find((entry) => entry.tool === 'rayfin' && entry.args.includes('--yes')).args.includes('custom-app'), 'the recorded item name wins over the default');
  } finally { rmSync(box.dir, { recursive: true, force: true }); }
});

// ---------- the two steps: provision.mjs (Azure, Entra, Foundry) and deploy-rayfin.mjs (the Fabric app, with rayfin up) ----------
function optionsInSource() {
  const source = readFileSync(fileURLToPath(new URL('../scripts/deploy.mjs', import.meta.url)), 'utf8');
  const read = (name) => [...new RegExp(`const ${name} = new Set\\(\\[([^\\]]*)\\]\\)`).exec(source)[1].matchAll(/'([a-z-]+)'/g)].map((match) => match[1]);
  return { flags: read('flags'), values: read('values') };
}
const SHARED_OPTIONS = ['environment', 'help', 'skip-preflight', 'subscription'];

// The options a script takes: the ones parseArgs does not refuse for its phase. A value option is probed with a word it accepts ("enabled" for the one that takes only two words).
const PROBE_VALUES = { 'model-writes': 'enabled', 'reasoning-effort': 'low' };
function acceptedBy(phase) {
  const { flags, values } = optionsInSource();
  const accepts = (argv) => {
    try { parseArgs(argv, phase); return true; } catch (error) {
      if (/is not an option of scripts\//.test(error.message)) return false;
      throw error;
    }
  };
  return [...flags.filter((key) => accepts([`--${key}`])), ...values.filter((key) => accepts([`--${key}`, PROBE_VALUES[key] ?? 'x']))].sort();
}

test('each step takes its own options and refuses the other step\'s by naming the script that has them; deploy.mjs takes all of them', () => {
  const { flags, values } = optionsInSource();
  const every = [...flags, ...values].sort();
  assert.deepEqual(STEP_ONE_OPTIONS.filter((key) => STEP_TWO_OPTIONS.includes(key)), [], 'no option belongs to both steps');
  // Every option is classified, so a new one cannot be added without deciding which step it belongs to.
  assert.deepEqual([...new Set([...STEP_ONE_OPTIONS, ...STEP_TWO_OPTIONS, ...SHARED_OPTIONS, 'skip-rayfin'])].sort(), every);
  assert.deepEqual(acceptedBy('all'), every);
  assert.deepEqual(acceptedBy('provision'), [...STEP_ONE_OPTIONS, ...SHARED_OPTIONS].sort());
  assert.deepEqual(acceptedBy('rayfin'), [...STEP_TWO_OPTIONS, ...SHARED_OPTIONS].sort());

  assert.throws(() => parseArgs(['--capacity-id', WORKSPACE], 'provision'), /--capacity-id is not an option of scripts\/provision\.mjs \(step 1\)[^]*step 2, scripts\/deploy-rayfin\.mjs/);
  assert.throws(() => parseArgs(['--location', 'westus'], 'rayfin'), /--location is not an option of scripts\/deploy-rayfin\.mjs \(step 2\)[^]*step 1, scripts\/provision\.mjs/);
  for (const phase of ['provision', 'rayfin']) assert.throws(() => parseArgs(['--skip-rayfin'], phase), /only exists on scripts\/deploy\.mjs, which runs both steps/);
  assert.throws(() => parseArgs(['--skip-agent'], 'provision'), /Unknown option/);
  assert.throws(() => parseArgs(['--location'], 'provision'), /Missing value/);
  assert.equal(parseArgs(['--subscription', 'sub', '--what-if'], 'provision').whatIf, true);
  assert.equal(parseArgs(['--item-name', 'app', '--skip-signin'], 'rayfin').itemName, 'app');
});

test('--help of each script is its own text and lists the options that script accepts, and none of the other step\'s', () => {
  // --model covers its version and capacity, and the old token flag is only still accepted for scripts written before it became the default.
  const withoutOwnLine = new Set(['help', 'use-azure-cli-token', 'model-version', 'model-capacity']);
  for (const [phase, { script }] of Object.entries(PHASES)) {
    const result = spawnSync(process.execPath, [fileURLToPath(new URL(`../scripts/${script}`, import.meta.url)), '--help'], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, `${helpText(phase)}\n`, script);
    const shown = [...result.stdout.matchAll(/^ {2}--([a-z-]+)/gm)].map((match) => match[1]).sort();
    assert.deepEqual(shown, acceptedBy(phase).filter((key) => !withoutOwnLine.has(key)), script);
    assert.ok(result.stdout.startsWith(`Usage: node scripts/${script} `), script);
  }
  assert.match(helpText('provision'), /Step 1 of 2[^]*scripts\/deploy-rayfin\.mjs/);
  assert.match(helpText('rayfin'), /Step 2 of 2[^]*rayfin up[^]*scripts\/provision\.mjs/);
});

test('step 1 ends by naming the exact command of step 2, with the environment when it is not the default', () => {
  const standard = nextStepAfterProvision({ environment: 'smchecklist' }).join('\n');
  assert.match(standard, /\n {2}node scripts\/deploy-rayfin\.mjs\n/);
  assert.match(standard, /rayfin up/);
  assert.match(standard, /--capacity-id <guid>[^]*--workspace-id <guid>/);
  assert.match(nextStepAfterProvision({ environment: 'team1' }).join('\n'), /\n {2}node scripts\/deploy-rayfin\.mjs --environment team1\n/);
});

function runScript(box, script, args = [], extra = {}) {
  return spawnSync(process.execPath, [join(box.repo, 'scripts', script), ...smokeArgs(script, args)], { cwd: box.repo, encoding: 'utf8', env: { ...process.env, ...sandboxVars(box, extra) } });
}

test('end to end (sandbox): step 2 deploys from what step 1 recorded, without a subscription, and does no Azure or Foundry work', () => {
  const box = makeSandbox();
  try {
    const result = runScript(box, 'deploy-rayfin.mjs', ['--environment', 'signin', '--skip-preflight', '--workspace-id', WORKSPACE]);
    assert.equal(result.status, 0, result.stderr);
    const entries = takeCalls(box);
    const upCalls = entries.filter((entry) => entry.tool === 'rayfin' && entry.args[0] === 'up').map((entry) => entry.args.slice(1));
    assert.deepEqual(upCalls, [
      ['--dry-run', '--json', '--workspace-id', WORKSPACE, '--item-name', DEFAULT_ITEM_NAME],
      ['--yes', '--json', '--workspace-id', WORKSPACE, '--item-name', DEFAULT_ITEM_NAME],
    ], 'rayfin up previews, then deploys');
    assert.deepEqual(secretsSet(entries).map((entry) => entry.args[2]), [...FOUNDRY_SECRETS, 'USER_AUTH_CLIENT_ID', 'MODEL_WRITES']);
    assert.equal(secretsSet(entries).find((entry) => entry.args[2] === 'FOUNDRY_PROJECT_ENDPOINT').value, 'https://example.invalid/api/projects/p', 'the values are the ones step 1 recorded');
    // The fake az exits with an error on any call it does not expect, so a deployment, an agent publication or a credential reset would have failed.
    assert.ok(entries.filter((entry) => entry.tool === 'az').every((entry) => ['account', 'rest'].includes(entry.args[0])), 'only sign-in lookups and the sign-in app registration use az');

    assert.match(result.stdout, /Using what step 1 recorded for "signin": the Foundry project https:\/\/example\.invalid\/api\/projects\/p/);
    assert.match(result.stdout, /rayfin up --dry-run --workspace-id [^\n]*\n\s+rayfin up --yes --workspace-id /);
    assert.match(result.stdout, /rayfin secret set <name> --stdin/);
    assert.match(result.stdout, /WARNING: no Foundry agents are recorded for this environment/);
    assert.match(result.stdout, /Done\. Open the app in Fabric/);
    assert.ok(!result.stdout.includes(SECRET) && !result.stderr.includes(SECRET));
    const state = JSON.parse(readFileSync(box.stateFile, 'utf8'));
    assert.equal(state.rayfin.workspaceId, WORKSPACE);
    assert.equal(state.azure.projectEndpoint, 'https://example.invalid/api/projects/p', 'what step 1 recorded is kept');
  } finally { rmSync(box.dir, { recursive: true, force: true }); }
});

test('end to end (sandbox): step 2 does not warn about the agents once step 1 has recorded them', () => {
  const box = makeSandbox();
  try {
    const state = JSON.parse(readFileSync(box.stateFile, 'utf8'));
    state.native = { skills: {}, agents: { reviewer: { name: 'smc-native-model-reviewer', definitionHash: 'abc' } } };
    writeFileSync(box.stateFile, JSON.stringify(state));
    const result = runScript(box, 'deploy-rayfin.mjs', ['--environment', 'signin', '--skip-preflight', '--workspace-id', WORKSPACE]);
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stdout, /WARNING/);
  } finally { rmSync(box.dir, { recursive: true, force: true }); }
});

test('end to end (sandbox): step 2 refuses an environment that step 1 has not provisioned, and says what to run first', () => {
  const box = makeSandbox();
  try {
    const none = runScript(box, 'deploy-rayfin.mjs', ['--environment', 'neverran', '--skip-preflight', '--workspace-id', WORKSPACE]);
    assert.equal(none.status, 1);
    assert.match(none.stderr, /Step 1 has not finished for the environment "neverran" on this machine \(no Azure deployment is recorded\)/);
    assert.match(none.stderr, /node scripts\/provision\.mjs --subscription <id> --environment neverran/);
    assert.match(none.stderr, /Environments with a recorded deployment here: signin\./);
    assert.deepEqual(takeCalls(box), [], 'nothing ran');

    const standard = runScript(box, 'deploy-rayfin.mjs', ['--skip-preflight']);
    assert.equal(standard.status, 1);
    assert.match(standard.stderr, /"smchecklist"[^]*\n {2}node scripts\/provision\.mjs --subscription <id>\n/, 'the default environment needs no flag');

    // Step 1 that stopped before the service principal secret was recorded is not enough either.
    const state = JSON.parse(readFileSync(box.stateFile, 'utf8'));
    delete state.servicePrincipal.clientSecret;
    writeFileSync(box.stateFile, JSON.stringify(state));
    const partial = runScript(box, 'deploy-rayfin.mjs', ['--environment', 'signin', '--skip-preflight', '--workspace-id', WORKSPACE]);
    assert.equal(partial.status, 1);
    assert.match(partial.stderr, /no Foundry service principal credentials are recorded/);
    assert.deepEqual(takeCalls(box), []);
  } finally { rmSync(box.dir, { recursive: true, force: true }); }
});

test('end to end (sandbox): step 2 rejects the options of step 1, and a subscription other than the recorded one, before any cloud call', () => {
  const box = makeSandbox();
  try {
    const wrongOption = runScript(box, 'deploy-rayfin.mjs', ['--environment', 'signin', '--location', 'westus']);
    assert.equal(wrongOption.status, 1);
    assert.match(wrongOption.stderr, /--location is not an option of scripts\/deploy-rayfin\.mjs \(step 2\)/);
    const other = runScript(box, 'deploy-rayfin.mjs', ['--environment', 'signin', '--subscription', '00000000-0000-4000-8000-0000000000ff', '--skip-preflight']);
    assert.equal(other.status, 1);
    assert.match(other.stderr, /belongs to a different subscription/);
    assert.deepEqual(takeCalls(box), []);

    const same = runScript(box, 'deploy-rayfin.mjs', ['--environment', 'signin', '--subscription', SUBSCRIPTION, '--skip-preflight', '--workspace-id', WORKSPACE]);
    assert.equal(same.status, 0, same.stderr);
  } finally { rmSync(box.dir, { recursive: true, force: true }); }
});

test('end to end (sandbox): the sign-in app takes its name from the service principal that step 1 recorded, unless another name is given', () => {
  const box = makeSandbox();
  try {
    const state = JSON.parse(readFileSync(box.stateFile, 'utf8'));
    state.servicePrincipal.displayName = 'Contoso Foundry SP';
    writeFileSync(box.stateFile, JSON.stringify(state));
    const result = runScript(box, 'deploy-rayfin.mjs', ['--environment', 'signin', '--skip-preflight', '--workspace-id', WORKSPACE]);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(readFileSync(box.tenant, 'utf8')).apps.map((app) => app.displayName), ['Contoso Foundry SP-signin']);
    assert.equal(JSON.parse(readFileSync(box.stateFile, 'utf8')).userSignIn.displayName, 'Contoso Foundry SP-signin');

    // deploy.mjs follows the same rule, so a rerun without --service-principal never creates a second service principal.
    const all = runDeploy(box);
    assert.equal(all.status, 0, all.stderr);
    assert.deepEqual(JSON.parse(readFileSync(box.tenant, 'utf8')).apps.map((app) => app.displayName), ['Contoso Foundry SP-signin']);
  } finally { rmSync(box.dir, { recursive: true, force: true }); }
});

test('end to end (sandbox): step 1 does no Fabric or Rayfin work, checks the sign-in app name up front and ends with the command of step 2', () => {
  const box = makeSandbox();
  try {
    const result = runScript(box, 'provision.mjs', ['--subscription', SUBSCRIPTION, '--environment', 'signin', '--skip-azure', '--skip-agents', '--skip-preflight']);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(takeCalls(box).filter((entry) => entry.tool === 'rayfin' || (entry.tool === 'az' && entry.args[0] === 'rest')), [], 'no Rayfin and no sign-in registration');
    assert.match(result.stdout, /Done\. Azure and Microsoft Foundry are provisioned for the environment "signin"/);
    assert.match(result.stdout, /\n {2}node scripts\/deploy-rayfin\.mjs --environment signin\n/);
    assert.doesNotMatch(result.stdout, /WARNING/);

    // Step 2 cannot rename the service principal, so a name it could not use for the sign-in app is refused here.
    const badName = runScript(box, 'provision.mjs', ['--subscription', SUBSCRIPTION, '--environment', 'signin', '--skip-azure', '--skip-agents', '--skip-preflight', '--service-principal', 'bad&name']);
    assert.equal(badName.status, 1);
    assert.match(badName.stderr, /sign-in app name/);
    assert.deepEqual(takeCalls(box), [], 'nothing ran');

    const wrongOption = runScript(box, 'provision.mjs', ['--subscription', SUBSCRIPTION, '--capacity-id', WORKSPACE]);
    assert.equal(wrongOption.status, 1);
    assert.match(wrongOption.stderr, /--capacity-id is not an option of scripts\/provision\.mjs \(step 1\)/);
    const noSubscription = runScript(box, 'provision.mjs', ['--environment', 'signin']);
    assert.equal(noSubscription.status, 1);
    assert.match(noSubscription.stdout, /Usage: node scripts\/provision\.mjs --subscription <id>/);
  } finally { rmSync(box.dir, { recursive: true, force: true }); }
});

// ---------- the switch of the Improve page: --model-writes and the MODEL_WRITES secret ----------
const deployRayfinArgs = ['--environment', 'signin', '--skip-preflight', '--workspace-id', WORKSPACE];

test('--model-writes takes exactly "enabled" or "disabled", belongs to step 2, and anything else is refused before any work is done', () => {
  assert.deepEqual(MODEL_WRITES_VALUES, ['enabled', 'disabled']);
  assert.equal(DEFAULT_MODEL_WRITES, 'disabled', 'writing is off unless somebody turns it on');
  assert.equal(parseArgs([]).modelWrites, undefined, 'not given: the recorded value, or else the default, applies later');
  for (const phase of ['all', 'rayfin']) {
    for (const value of MODEL_WRITES_VALUES) assert.equal(parseArgs(['--model-writes', value], phase).modelWrites, value, `${phase} ${value}`);
  }
  for (const value of ['', 'Enabled', 'ENABLED', 'enable', 'on', 'off', 'true', '1', 'yes', 'enabled ', ' disabled', 'enabled,disabled', 'none']) {
    assert.throws(() => parseArgs(['--model-writes', value]), (error) => error.message === `--model-writes must be "enabled" or "disabled" (it was "${value}").`, JSON.stringify(value));
  }
  assert.throws(() => parseArgs(['--model-writes', 'x'.repeat(500)]), (error) => error.message.length < 120 && error.message.includes('x'.repeat(40)) && !error.message.includes('x'.repeat(41)), 'a long value is cut in the message');
  // The check that the parser makes is available to the scripts that pass the option on (scripts/acceptance.mjs), in the same words.
  for (const value of MODEL_WRITES_VALUES) assert.equal(modelWritesProblem(value), undefined, value);
  for (const value of ['', 'Enabled', 'on', undefined, null, 1]) assert.equal(modelWritesProblem(value), `--model-writes must be "enabled" or "disabled" (it was "${value}").`, String(value));
  assert.throws(() => parseArgs(['--model-writes']), /Missing value for --model-writes/);
  assert.throws(() => parseArgs(['--model-writes', '--skip-signin']), /Missing value for --model-writes/);
  assert.throws(() => parseArgs(['--model-writes=enabled']), /Unknown option: --model-writes=enabled/);
  assert.throws(() => parseArgs(['--model-write', 'enabled']), /Unknown option/);
  assert.throws(() => parseArgs(['--model-writes', 'enabled'], 'provision'), /--model-writes is not an option of scripts\/provision\.mjs \(step 1\): it belongs to step 2, scripts\/deploy-rayfin\.mjs/);
  assert.ok(STEP_TWO_OPTIONS.includes('model-writes') && !STEP_ONE_OPTIONS.includes('model-writes'));
});

test('the value of the switch is the one asked for, else the one the environment has, else "disabled", and a value that is not one of the two words never turns writing on', () => {
  assert.equal(resolveModelWrites({}, {}), 'disabled');
  assert.equal(resolveModelWrites({}, { modelWrites: 'enabled' }), 'enabled', 'kept for the reruns');
  assert.equal(resolveModelWrites({}, { modelWrites: 'disabled' }), 'disabled');
  assert.equal(resolveModelWrites({ modelWrites: 'disabled' }, { modelWrites: 'enabled' }), 'disabled', 'what is asked for wins');
  assert.equal(resolveModelWrites({ modelWrites: 'enabled' }, { modelWrites: 'disabled' }), 'enabled');
  assert.equal(resolveModelWrites({ modelWrites: 'enabled' }, {}), 'enabled');
  for (const recorded of ['Enabled', 'ENABLED', 'true', true, 1, null, '', 'maybe', ['enabled'], { enabled: true }]) assert.equal(resolveModelWrites({}, { modelWrites: recorded }), 'disabled', JSON.stringify(recorded));
});

test('the summary says what the switch is set to, what that means for the Improve page and the command that changes it, with the environment when it is not the default', () => {
  const off = modelWritesSummary('disabled').join('\n');
  assert.match(off, /Model writes: disabled \(the MODEL_WRITES secret\)/);
  assert.match(off, /The app never writes to a semantic model[^]*exports them for your own pipeline/);
  assert.ok(off.endsWith('\n    node scripts/deploy-rayfin.mjs --model-writes enabled'));
  const on = modelWritesSummary('enabled', 'team1').join('\n');
  assert.match(on, /Model writes: enabled \(the MODEL_WRITES secret\)/);
  assert.match(on, /apply approved changes to a semantic model: after a backup, with the signed-in user's own permissions, and only once the user has typed the model's name/);
  assert.ok(on.endsWith('\n    node scripts/deploy-rayfin.mjs --environment team1 --model-writes disabled'));
  // Anything that is not "enabled" is described as off: the summary never claims more than the secret allows.
  for (const value of [undefined, 'Enabled', 'true', '']) assert.match(modelWritesSummary(value).join('\n'), /Model writes: disabled/, String(value));
  // The commands it prints are commands step 2 accepts.
  for (const line of [...modelWritesSummary('enabled', 'team1'), ...modelWritesSummary('disabled')].filter((entry) => entry.trim().startsWith('node scripts/'))) {
    assert.doesNotThrow(() => parseArgs(line.trim().split(/\s+/).slice(2), 'rayfin'), line);
  }
});

test('--model-writes is in the help of the scripts that take it, under its name because the name is wider than the column, and every other option keeps its column', () => {
  for (const phase of ['all', 'rayfin']) {
    const text = helpText(phase);
    assert.match(text, /\n {2}--model-writes <enabled\|disabled>\n {29}Whether the Improve page may write approved changes to a semantic model, after a backup \(the MODEL_WRITES secret\)\.\n {29}"disabled" still lets it propose changes and export them for your own pipeline\. Default: what the\n {29}environment already has, else "disabled"\./);
    for (const line of text.split('\n').filter((entry) => /^ {2}--/.test(entry))) {
      const name = /^ {2}(--[a-z-]+(?: <[^>]+>)?)/.exec(line)[1];
      assert.ok(line.trim() === name ? name.length >= 27 : line[28] === ' ' && line[29] !== ' ' && line.slice(2, 28).trim() === name, `${phase}: ${line}`);
    }
  }
  assert.doesNotMatch(helpText('provision'), /model-writes|MODEL_WRITES/);
});

test('end to end (sandbox): step 2 sets MODEL_WRITES to "disabled" unless asked, keeps what was chosen for the reruns, and says what it is set to', () => {
  const box = makeSandbox();
  try {
    const valueOf = (entries) => secretsSet(entries).find((entry) => entry.args[2] === 'MODEL_WRITES');
    const recorded = () => JSON.parse(readFileSync(box.stateFile, 'utf8')).modelWrites;
    const step2 = (extra = []) => runScript(box, 'deploy-rayfin.mjs', [...deployRayfinArgs, '--skip-signin', ...extra]);
    const check = (result, expected, how) => {
      assert.equal(result.status, 0, `${how}: ${result.stderr}`);
      const entries = takeCalls(box);
      const secret = valueOf(entries);
      assert.deepEqual(secret.args, ['secret', 'set', 'MODEL_WRITES', '--stdin'], `${how}: the value is passed on standard input, never on a command line`);
      assert.equal(secret.value, expected, how);
      assert.deepEqual(secretsSet(entries).map((entry) => entry.args[2]), [...FOUNDRY_SECRETS, 'MODEL_WRITES'], `${how}: the other secrets are set as before`);
      assert.equal(recorded(), expected, `${how}: recorded for the reruns`);
      assert.match(result.stdout, new RegExp(`\\nModel writes: ${expected} \\(the MODEL_WRITES secret\\)\\n`), how);
      assert.ok(result.stdout.indexOf('Done. Open the app in Fabric') < result.stdout.indexOf('Model writes:') && result.stdout.indexOf('Model writes:') < result.stdout.indexOf('To remove everything'), `${how}: part of the summary`);
      assert.match(result.stdout, /MODEL_WRITES: set\n/);
      assert.ok(!result.stdout.includes(SECRET) && !result.stderr.includes(SECRET));
    };

    check(step2(), 'disabled', 'first run, nothing asked');
    check(step2(['--model-writes', 'enabled']), 'enabled', 'asked to enable');
    check(step2(), 'enabled', 'a rerun without the option keeps it');
    check(step2(['--model-writes', 'disabled']), 'disabled', 'asked to disable');
    check(step2(), 'disabled', 'a rerun keeps that too');

    // deploy.mjs, which runs both steps, takes the option as well and follows the same rule.
    check(runDeploy(box, ['--skip-signin', '--model-writes', 'enabled']), 'enabled', 'deploy.mjs asked to enable');
    check(runDeploy(box, ['--skip-signin']), 'enabled', 'deploy.mjs rerun');

    // A state edited by hand to something else never turns writing on, and is put right.
    const state = JSON.parse(readFileSync(box.stateFile, 'utf8'));
    state.modelWrites = 'Enabled';
    writeFileSync(box.stateFile, JSON.stringify(state));
    check(step2(), 'disabled', 'a recorded value that is not one of the two words');
  } finally { rmSync(box.dir, { recursive: true, force: true }); }
});

test('end to end (sandbox): the choice is recorded before anything is deployed, so a run that stops early does not lose it', () => {
  const box = makeSandbox();
  const OTHER_TENANT = '99999999-8888-4777-8666-555555555555';
  const recorded = () => JSON.parse(readFileSync(box.stateFile, 'utf8')).modelWrites;
  try {
    // Stopped by a change of tenant at the start of step 2, before the workspace is looked up: nothing was done, and the choice is already recorded.
    const moved = runScript(box, 'deploy-rayfin.mjs', [...deployRayfinArgs, '--skip-signin', '--model-writes', 'enabled'], { FAKE_ACTIVE_TENANT: OTHER_TENANT, FAKE_SWITCH_AFTER: '1' });
    assert.equal(moved.status, 1);
    assert.match(moved.stderr, /signed in to the tenant/);
    assert.deepEqual(takeCalls(box).filter((entry) => entry.tool === 'rayfin'), [], 'the Rayfin CLI did not run');
    assert.equal(recorded(), 'enabled');
    assert.equal(JSON.parse(readFileSync(box.stateFile, 'utf8')).rayfin, undefined, 'and nothing else was recorded');

    // Stopped by a failure of rayfin up: no secret was set, and the choice is recorded.
    const failed = runScript(box, 'deploy-rayfin.mjs', [...deployRayfinArgs, '--skip-signin', '--model-writes', 'disabled'], { FAKE_RAYFIN_UP_EXIT: '1' });
    assert.equal(failed.status, 1);
    assert.deepEqual(secretsSet(takeCalls(box)), [], 'no secret was set');
    assert.equal(recorded(), 'disabled');

    const again = runScript(box, 'deploy-rayfin.mjs', [...deployRayfinArgs, '--skip-signin', '--model-writes', 'enabled']);
    assert.equal(again.status, 0, again.stderr);
    takeCalls(box);
    const repeated = runScript(box, 'deploy-rayfin.mjs', [...deployRayfinArgs, '--skip-signin']);
    assert.equal(repeated.status, 0, repeated.stderr);
    assert.equal(secretsSet(takeCalls(box)).find((entry) => entry.args[2] === 'MODEL_WRITES').value, 'enabled', 'the rerun without the option applies what was chosen');
    assert.match(repeated.stdout, /Model writes: enabled/);
  } finally { rmSync(box.dir, { recursive: true, force: true }); }
});

test('end to end (sandbox): a value that is not "enabled" or "disabled" stops every script before any cloud call, and step 1 does not take the option', () => {
  const box = makeSandbox();
  try {
    const before = readFileSync(box.stateFile, 'utf8');
    for (const [script, args] of [
      ['deploy-rayfin.mjs', ['--environment', 'signin']],
      ['deploy.mjs', ['--subscription', SUBSCRIPTION, '--environment', 'signin', '--skip-azure', '--skip-agents']],
      ['preflight.mjs', ['--subscription', SUBSCRIPTION, '--environment', 'signin']],
    ]) {
      const result = runScript(box, script, [...args, '--model-writes', 'ENABLED', '--skip-preflight']);
      assert.equal(result.status, 1, script);
      assert.match(result.stderr, /--model-writes must be "enabled" or "disabled" \(it was "ENABLED"\)/, script);
      assert.deepEqual(takeCalls(box), [], `${script}: nothing ran, not even az account show`);
    }
    assert.equal(readFileSync(box.stateFile, 'utf8'), before, 'nothing was recorded');

    const stepOne = runScript(box, 'provision.mjs', ['--subscription', SUBSCRIPTION, '--environment', 'signin', '--model-writes', 'enabled', '--skip-preflight']);
    assert.equal(stepOne.status, 1);
    assert.match(stepOne.stderr, /--model-writes is not an option of scripts\/provision\.mjs \(step 1\): it belongs to step 2, scripts\/deploy-rayfin\.mjs/);
    assert.deepEqual(takeCalls(box), []);
    assert.equal(readFileSync(box.stateFile, 'utf8'), before);
  } finally { rmSync(box.dir, { recursive: true, force: true }); }
});

test('end to end (sandbox): --model-writes with --skip-rayfin is not applied, says so, and records nothing', () => {
  const box = makeSandbox();
  try {
    const result = runDeploy(box, ['--skip-rayfin', '--skip-signin', '--model-writes', 'enabled']);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(takeCalls(box).filter((entry) => entry.tool === 'rayfin'), [], 'step 2 did not run');
    assert.match(result.stdout, /WARNING: --model-writes enabled was not applied: it is set by step 2, which was skipped \(--skip-rayfin\)\./);
    assert.equal(JSON.parse(readFileSync(box.stateFile, 'utf8')).modelWrites, undefined);
  } finally { rmSync(box.dir, { recursive: true, force: true }); }
});

// ---------- what is recorded about the workspace and the app, and the check of the deployed app at the end ----------
const ID_A = '00000000-0000-4000-8000-0000000000a1';
const ID_B = '00000000-0000-4000-8000-0000000000b2';

test('the workspace is recorded as soon as it is known, so a workspace this deployment created is still its own after a failed first run', () => {
  assert.deepEqual(recordWorkspace(undefined, { id: WORKSPACE, name: 'W', created: true }), { workspaceId: WORKSPACE, workspaceCreated: true });
  // The repeat finds the workspace by its name and no longer creates it, but it stays the deployment's own.
  assert.deepEqual(recordWorkspace({ workspaceId: WORKSPACE, workspaceCreated: true }, { id: WORKSPACE, created: false }), { workspaceId: WORKSPACE, workspaceCreated: true });
  // A workspace that was found, or given, is never marked as created.
  assert.deepEqual(recordWorkspace(undefined, { id: WORKSPACE, created: false }), { workspaceId: WORKSPACE, workspaceCreated: false });
  // What else was recorded about the same workspace is kept; another workspace starts afresh.
  const known = { workspaceId: WORKSPACE, workspaceCreated: false, itemId: ID_A, itemName: 'app', hostingUrl: 'https://h.invalid' };
  assert.deepEqual(recordWorkspace(known, { id: WORKSPACE, created: false }), known);
  assert.deepEqual(recordWorkspace(known, { id: ID_B, created: true }), { workspaceId: ID_B, workspaceCreated: true });
});

test('the item id and the API address of the app come from the receipt, or else from the record of this item in this workspace', () => {
  const record = () => ({ deployments: {
    other: { itemName: 'app', fabricWorkspaceId: ID_A, fabricItemId: ID_A, fabricApiUrl: 'https://other.invalid/', publishableKey: 'pk-other' },
    mine: { itemName: 'app', fabricWorkspaceId: WORKSPACE, fabricItemId: ID_B, fabricApiUrl: 'https://mine.invalid/', publishableKey: 'pk-mine' },
  } });
  const target = { itemName: 'app', workspaceId: WORKSPACE };
  assert.equal(receiptItemId({}, 'app', record, WORKSPACE), ID_B, 'the record of this workspace, not of another with the same app name');
  assert.deepEqual(appConnection({ deployment: { fabricApiUrl: ' https://receipt.invalid/ ', publishableKey: 'pk-receipt' } }, target, record), { apiUrl: 'https://receipt.invalid/', publishableKey: 'pk-receipt' });
  assert.deepEqual(appConnection({ deployment: {} }, target, record), { apiUrl: 'https://mine.invalid/', publishableKey: 'pk-mine' });
  assert.deepEqual(appConnection({}, { itemName: 'app', workspaceId: 'elsewhere' }, record), { apiUrl: undefined, publishableKey: undefined });
  assert.deepEqual(appConnection({}, target, () => { throw new Error('no record'); }), { apiUrl: undefined, publishableKey: undefined }, 'the record is optional');
});

const stubSmokeScript = `
  import fs from 'node:fs';
  fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ tool: 'smoke', args: process.argv.slice(2) }) + '\\n');
  console.log('SMOKE-STUB');
  process.exit(Number(process.env.FAKE_SMOKE_EXIT ?? 0));
`;
test('end to end (sandbox): step 2 records how to reach the app, checks it before it prints the way in, and reports a problem without hiding the link', () => {
  const box = makeSandbox();
  try {
    writeFileSync(join(box.repo, 'scripts', 'smoke.mjs'), stubSmokeScript);
    const passing = runScript(box, 'deploy-rayfin.mjs', [...deployRayfinArgs, '--with-smoke']);
    assert.equal(passing.status, 0, passing.stderr);
    const calls = takeCalls(box);
    assert.deepEqual(calls.filter((entry) => entry.tool === 'smoke').map((entry) => entry.args), [['--environment', 'signin']]);
    const out = passing.stdout;
    assert.ok(out.indexOf('USER_AUTH_CLIENT_ID: set') < out.indexOf('==> Checking the deployed app (node scripts/smoke.mjs)'), 'after the secrets are set');
    assert.ok(out.indexOf('SMOKE-STUB') < out.indexOf('Done. Open the app in Fabric'), 'before the way in is printed');
    assert.doesNotMatch(out, /found a problem/);
    const state = JSON.parse(readFileSync(box.stateFile, 'utf8'));
    assert.equal(state.rayfin.apiUrl, 'https://example.invalid/webapi/appbackends/b/');
    assert.equal(state.rayfin.publishableKey, 'pk-fake-key');
    assert.ok(Math.abs(Date.now() - Date.parse(state.rayfin.deployedAt)) < 120_000, 'the time the app was deployed is recorded');
    assert.ok(!out.includes('pk-fake-key'), 'the key is not printed');

    const failing = runScript(box, 'deploy-rayfin.mjs', [...deployRayfinArgs, '--with-smoke'], { FAKE_SMOKE_EXIT: '1' });
    assert.equal(failing.status, 1, 'the exit code says the check failed');
    assert.match(failing.stdout, /The app is deployed, but the check above found a problem\. Fix it and check again with:\n {2}node scripts\/smoke\.mjs --environment signin/);
    assert.match(failing.stdout, /Done\. Open the app in Fabric/, 'the link is still printed');
    takeCalls(box);

    const skipped = runScript(box, 'deploy-rayfin.mjs', [...deployRayfinArgs, '--skip-smoke']);
    assert.equal(skipped.status, 0, skipped.stderr);
    assert.deepEqual(takeCalls(box).filter((entry) => entry.tool === 'smoke'), []);
    assert.doesNotMatch(skipped.stdout, /Checking the deployed app/);
  } finally { rmSync(box.dir, { recursive: true, force: true }); }
});

test('end to end (sandbox): a workspace created by a run whose rayfin up failed is still recorded as the deployment\'s own when the run is repeated', () => {
  const box = makeSandbox();
  try {
    const fabricFile = join(box.dir, 'fabric.json');
    const stub = join(box.dir, 'fabric-stub.mjs');
    writeFileSync(fabricFile, JSON.stringify({ capacities: [{ id: '00000000-0000-4000-8000-000000000a01', displayName: 'cap-one', sku: 'F8', state: 'Active', region: 'West US 3' }], workspaces: [] }));
    // A preloaded module answers the few Fabric calls the step makes: capacities, listing workspaces and creating one.
    writeFileSync(stub, `
      import fs from 'node:fs';
      const file = process.env.FAKE_FABRIC;
      const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
      globalThis.fetch = async (url, init = {}) => {
        const route = String(url).replace('https://api.fabric.microsoft.com/v1', '').split('?')[0];
        const method = init.method ?? 'GET';
        const data = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (method === 'GET' && route === '/capacities') return reply(200, { value: data.capacities });
        if (method === 'GET' && route === '/workspaces') return reply(200, { value: data.workspaces });
        if (method === 'POST' && route === '/workspaces') {
          const workspace = { id: '00000000-0000-4000-8000-' + String(data.workspaces.length + 1).padStart(12, '0'), displayName: JSON.parse(init.body).displayName };
          data.workspaces.push(workspace);
          fs.writeFileSync(file, JSON.stringify(data));
          return reply(201, workspace);
        }
        return reply(404, { route });
      };
    `);
    const run = (extra = {}) => spawnSync(process.execPath, ['--import', pathToFileURL(stub).href, join(box.repo, 'scripts', 'deploy-rayfin.mjs'),
      '--environment', 'signin', '--skip-preflight', '--skip-smoke', '--workspace-name', 'Created By The Test'], {
      cwd: box.repo, encoding: 'utf8', env: { ...process.env, ...sandboxVars(box, { FAKE_FABRIC: fabricFile, ...extra }) },
    });
    const recorded = () => JSON.parse(readFileSync(box.stateFile, 'utf8')).rayfin;

    const failed = run({ FAKE_RAYFIN_UP_EXIT: '1' });
    assert.equal(failed.status, 1);
    assert.match(failed.stdout, /Created the Fabric workspace "Created By The Test"/);
    assert.equal(recorded().workspaceCreated, true, 'known before rayfin up ran, so teardown can offer to delete it');
    assert.equal(recorded().itemId, undefined, 'nothing was deployed');
    const created = JSON.parse(readFileSync(fabricFile, 'utf8')).workspaces;
    assert.equal(created.length, 1);
    assert.equal(recorded().workspaceId, created[0].id);

    const repeated = run();
    assert.equal(repeated.status, 0, repeated.stderr);
    assert.match(repeated.stdout, /Reusing the Fabric workspace recorded for this environment/);
    assert.equal(recorded().workspaceCreated, true, 'the repeat did not create it, and it is still the deployment\'s own');
    assert.equal(recorded().itemId, '00000000-0000-4000-8000-0000000000cc');
    assert.equal(JSON.parse(readFileSync(fabricFile, 'utf8')).workspaces.length, 1, 'no second workspace');
  } finally { rmSync(box.dir, { recursive: true, force: true }); }
});

// ---------- choosing the names and the capacity ----------
test('the names and the capacity are options, and each belongs to its own step', () => {
  const one = parseArgs(['--resource-group', 'rg-contoso-ai', '--foundry-name', 'contoso-checklist', '--foundry-project', 'checklist', '--model-deployment', 'gpt-checklist'], 'provision');
  assert.deepEqual([one.resourceGroup, one.foundryName, one.foundryProject, one.modelDeployment], ['rg-contoso-ai', 'contoso-checklist', 'checklist', 'gpt-checklist']);
  assert.equal(parseArgs(['--capacity-name', 'Contoso F8', '--workspace-name', 'Contoso Checklist'], 'rayfin').capacityName, 'Contoso F8');
  // Nothing is chosen unless asked: the template names everything from the environment, as it always did.
  const bare = parseArgs([]);
  for (const key of ['resourceGroup', 'foundryName', 'foundryProject', 'modelDeployment', 'capacityName', 'capacityId']) assert.equal(bare[key], undefined, key);
  for (const option of ['resource-group', 'foundry-name', 'foundry-project', 'model-deployment']) {
    assert.throws(() => parseArgs([`--${option}`, 'x'], 'rayfin'), new RegExp(`--${option} is not an option of scripts/deploy-rayfin\\.mjs \\(step 2\\)[^]*scripts/provision\\.mjs`));
    assert.throws(() => parseArgs([`--${option}`]), /Missing value/);
  }
  assert.throws(() => parseArgs(['--capacity-name', 'x'], 'provision'), /--capacity-name is not an option of scripts\/provision\.mjs \(step 1\)[^]*scripts\/deploy-rayfin\.mjs/);
  assert.throws(() => parseArgs(['--capacity-name']), /Missing value/);
});

test('chosen names are checked before anything is created, and a name that was not chosen is not', () => {
  assert.deepEqual(nameProblems({}), []);
  assert.deepEqual(nameProblems({ resourceGroup: 'rg-contoso_ai.(prod)', foundryName: 'contoso-checklist-01', foundryProject: 'Checklist_1', modelDeployment: 'checklist-gpt-5.4' }), []);
  // The names that the deployment makes itself pass its own rules.
  assert.deepEqual(nameProblems({ resourceGroup: 'rg-smchecklist-foundry', foundryName: 'aif-smchecklist-hemv7s', foundryProject: 'smchecklist-project', modelDeployment: 'checklist-gpt-54' }), []);
  const bad = nameProblems({ resourceGroup: 'my group.', foundryName: 'Contoso_AI', foundryProject: 'a', modelDeployment: '-x' });
  assert.equal(bad.length, 4);
  assert.match(bad[0], /--resource-group "my group\." is not a valid name: use up to 90 letters/);
  assert.match(bad[1], /--foundry-name "Contoso_AI" is not a valid name: use 2 to 64 lowercase letters, digits and hyphens/);
  assert.match(bad[2], /--foundry-project "a" is not a valid name/);
  assert.match(bad[3], /--model-deployment "-x" is not a valid name/);
  // The longest name accepted and the shortest refused, for each.
  assert.deepEqual([90, 91].map((length) => nameProblems({ resourceGroup: 'g'.repeat(length) }).length), [0, 1]);
  assert.deepEqual([1, 2, 64, 65].map((length) => nameProblems({ foundryName: 'a'.repeat(length) }).length), [1, 0, 0, 1]);
  assert.deepEqual([1, 2, 64, 65].map((length) => nameProblems({ foundryProject: 'p'.repeat(length) }).length), [1, 0, 0, 1]);
  assert.deepEqual([1, 2, 64, 65].map((length) => nameProblems({ modelDeployment: 'd'.repeat(length) }).length), [1, 0, 0, 1]);
  assert.equal(nameProblems({ foundryName: '-bad' }).length + nameProblems({ foundryName: 'bad-' }).length, 2, 'a Foundry name neither starts nor ends with a hyphen');
});

test('names that were chosen are kept for the reruns, and another name for the same environment is refused', () => {
  const state = { azure: { resourceGroupName: 'rg-a', accountName: 'acct-a', projectName: 'proj-a', modelDeploymentName: 'dep-a', chosen: { resourceGroup: 'rg-a', foundryName: 'acct-a', modelDeployment: 'dep-a' } } };
  const rerun = { environment: 'envx' };
  applyRecordedNames(rerun, state);
  assert.deepEqual([rerun.resourceGroup, rerun.foundryName, rerun.foundryProject, rerun.modelDeployment], ['rg-a', 'acct-a', undefined, 'dep-a'], 'what was chosen is kept; the project was not chosen, so it is still made from the environment');
  const again = { environment: 'envx', resourceGroup: 'rg-a', foundryName: 'acct-a', foundryProject: 'proj-a' };
  applyRecordedNames(again, state);
  assert.equal(again.foundryProject, 'proj-a', 'the recorded name may be given again');
  assert.throws(() => applyRecordedNames({ environment: 'envx', resourceGroup: 'rg-b' }, state), /already has the resource group "rg-a", so --resource-group rg-b would build a second set beside it[^]*another --environment[^]*teardown\.mjs --environment envx/);
  assert.throws(() => applyRecordedNames({ environment: 'envx', foundryName: 'acct-b' }, state), /already has the Foundry account "acct-a"/);
  assert.throws(() => applyRecordedNames({ environment: 'envx', foundryProject: 'proj-b' }, state), /already has the Foundry project "proj-a"/);
  const other = { environment: 'envx', modelDeployment: 'dep-b' };
  applyRecordedNames(other, state);
  assert.equal(other.modelDeployment, 'dep-b', 'another model deployment is just another deployment');
  // Provisioned without these options, or not at all: nothing is added, so the template names everything as it always did.
  for (const earlier of [{ azure: { resourceGroupName: 'rg-x', accountName: 'aif-x', projectName: 'x-project', modelDeploymentName: 'checklist-gpt-54' } }, {}]) {
    const options = { environment: 'envx' };
    applyRecordedNames(options, earlier);
    assert.deepEqual(chosenNames(options), {});
  }
  assert.deepEqual(chosenNames({ resourceGroup: 'rg', foundryName: undefined, foundryProject: 'p', modelDeployment: 'd', location: 'x' }), { resourceGroup: 'rg', foundryProject: 'p', modelDeployment: 'd' });
});

test('infra/main.bicep is given a name only when one was chosen, and the template takes every parameter the script passes', () => {
  const principal = { id: 'object-id', type: 'User' };
  const base = { environment: 'envx', location: 'swedencentral', model: 'gpt-5.4', modelVersion: '2026-03-05', modelCapacity: '500' };
  const plain = azureParameters(base, principal, 'app-object-id');
  assert.deepEqual(plain, ['environmentName=envx', 'location=swedencentral', 'modelName=gpt-5.4', 'modelVersion=2026-03-05', 'modelCapacity=500', 'deployerPrincipalId=object-id', 'deployerPrincipalType=User', 'appPrincipalId=app-object-id']);
  const chosen = azureParameters({ ...base, resourceGroup: 'rg-a', foundryName: 'acct-a', foundryProject: 'proj-a', modelDeployment: 'dep-a' }, principal);
  assert.deepEqual(chosen.slice(plain.length), ['resourceGroupName=rg-a', 'accountName=acct-a', 'projectName=proj-a', 'modelDeploymentName=dep-a']);
  assert.equal(chosen[7], 'appPrincipalId=', 'no service principal yet');

  const main = readFileSync(new URL('../infra/main.bicep', import.meta.url), 'utf8');
  const module = readFileSync(new URL('../infra/modules/foundry.bicep', import.meta.url), 'utf8');
  for (const entry of chosen) assert.match(main, new RegExp(`^param ${entry.split('=')[0]} `, 'm'), `${entry.split('=')[0]} is a parameter of main.bicep`);
  for (const name of ['accountName', 'projectName', 'modelDeploymentName']) {
    assert.match(main, new RegExp(`^param ${name} string = ''`, 'm'), `${name} is empty by default in main.bicep`);
    assert.match(main, new RegExp(`^\\s+${name}: ${name}\\s*$`, 'm'), `main.bicep hands ${name} to the module`);
    assert.match(module, new RegExp(`^param ${name} string = ''`, 'm'), `${name} is empty by default in the module`);
  }
  // Without a chosen name the template makes the same names as before.
  assert.match(module, /empty\(accountName\) \? 'aif-\$\{environmentName\}-\$\{suffix\}' : accountName/);
  assert.match(module, /empty\(projectName\) \? '\$\{environmentName\}-project' : projectName/);
  assert.match(module, /empty\(modelDeploymentName\) \? 'checklist-\$\{replace\(modelName, '\.', ''\)\}' : modelDeploymentName/);
  assert.match(main, /^param resourceGroupName string = 'rg-\$\{environmentName\}-foundry'/m);
});

test('a capacity can be named instead of given by its id, and the reason is clear when it cannot be used', async () => {
  const messages = [];
  const capacities = [activeCapacity, { ...activeCapacity, id: '00000000-0000-4000-8000-000000000a02', displayName: 'Contoso-F64', sku: 'F64' }];
  const named = fabricFake({ capacities });
  const workspace = await ensureWorkspace({ capacityName: 'contoso-f64', workspaceName: 'W' }, { fabric: named.request, log: (message) => messages.push(message) });
  assert.equal(workspace.created, true);
  assert.equal(named.calls.find((call) => call.method === 'POST').body.capacityId, '00000000-0000-4000-8000-000000000a02', 'the capacity with that name, whatever the letters');
  assert.match(messages[0], /Using the Fabric capacity "Contoso-F64" \(F64, West US 3\)/);

  const refuses = async (list, name, reason) => {
    const fake = fabricFake({ capacities: list });
    await assert.rejects(ensureWorkspace({ capacityName: name, workspaceName: 'W' }, { fabric: fake.request, log: quietLog }), reason);
    assert.equal(fake.calls.some((call) => call.method === 'POST'), false, 'nothing was created');
  };
  await refuses(capacities, 'nope', /No Fabric capacity you can use is called "nope"\. The ones that can be used are:\n[^]*cap-one[^]*Contoso-F64/);
  await refuses([{ ...activeCapacity, state: 'Inactive' }], 'cap-one', /cap-one is Inactive\. Resume it/);
  await refuses([{ ...activeCapacity, sku: 'PP3' }], 'cap-one', /cap-one is PP3, which cannot host Fabric items/);
  await refuses([activeCapacity, { ...activeCapacity, id: 'b' }], 'cap-one', /More than one Fabric capacity is called "cap-one"[^]*--capacity-id/);
  await refuses([], 'nope', /No Fabric capacity you can use is called "nope"\.$/);
});

test('a person at the terminal is asked which capacity when several can be used, and nobody else is', async () => {
  const several = fabricFake({ capacities: [activeCapacity, { ...activeCapacity, id: 'b', displayName: 'a-first' }, { ...activeCapacity, id: 'c', displayName: 'paused', state: 'Inactive' }] });
  const asked = [];
  const messages = [];
  const ask = async (question, choices) => { asked.push({ question, choices }); return 1; };
  assert.equal(await askForCapacity({}, { fabric: several.request, interactive: true, ask, log: (message) => messages.push(message) }), activeCapacity.id, 'the second one of the list');
  assert.equal(asked.length, 1);
  assert.match(asked[0].question, /Which one should it be created on\?/);
  assert.deepEqual(asked[0].choices, ['a-first (F8, West US 3) b', `cap-one (F8, West US 3) ${activeCapacity.id}`], 'sorted by name, and only the ones that can be used');
  assert.match(messages[0], /Using the Fabric capacity "cap-one" \(F8, West US 3\)/);

  const never = async () => { throw new Error('nobody should be asked'); };
  const quiet = { fabric: several.request, interactive: true, ask: never, log: quietLog };
  for (const options of [{ workspaceId: WORKSPACE }, { capacityId: activeCapacity.id }, { capacityName: 'cap-one' }]) assert.equal(await askForCapacity(options, quiet), undefined, JSON.stringify(options));
  assert.equal(await askForCapacity({}, { ...quiet, interactive: false }), undefined, 'no terminal: a pipeline is never waited for');
  assert.equal(await askForCapacity({}, { ...quiet, fabric: fabricFake({ capacities: [activeCapacity] }).request }), undefined, 'one capacity needs no question');
  assert.equal(await askForCapacity({}, { ...quiet, fabric: fabricFake().request }), undefined, 'none to choose from: the preflight explains');
  assert.equal(await askForCapacity({}, { ...quiet, fabric: async () => ({ status: 403, json: {} }) }), undefined, 'a list that cannot be read is for the preflight to report');
  await assert.rejects(askForCapacity({}, { ...quiet, ask: async () => undefined }), /No Fabric capacity was chosen[^]*--capacity-name[^]*--capacity-id[^]*--workspace-id/);
});

test('end to end (sandbox): a name that is not valid, or that renames what is already provisioned, is refused before any cloud call', () => {
  const box = makeSandbox();
  try {
    const bad = runScript(box, 'provision.mjs', ['--subscription', SUBSCRIPTION, '--environment', 'signin', '--foundry-name', 'Bad_Name', '--skip-preflight']);
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /--foundry-name "Bad_Name" is not a valid name/);
    assert.deepEqual(takeCalls(box), [], 'nothing ran');

    const state = JSON.parse(readFileSync(box.stateFile, 'utf8'));
    state.azure = { ...state.azure, resourceGroupName: 'rg-first', accountName: 'aif-first', projectName: 'first-project' };
    writeFileSync(box.stateFile, JSON.stringify(state));
    const renamed = runScript(box, 'provision.mjs', ['--subscription', SUBSCRIPTION, '--environment', 'signin', '--resource-group', 'rg-second', '--skip-preflight']);
    assert.equal(renamed.status, 1);
    assert.match(renamed.stderr, /The environment "signin" already has the resource group "rg-first", so --resource-group rg-second would build a second set beside it/);
    for (const [flag, value, what] of [['--foundry-name', 'aif-second', 'Foundry account "aif-first"'], ['--foundry-project', 'second-project', 'Foundry project "first-project"']]) {
      const result = runScript(box, 'provision.mjs', ['--subscription', SUBSCRIPTION, '--environment', 'signin', flag, value, '--skip-preflight']);
      assert.equal(result.status, 1);
      assert.match(result.stderr, new RegExp(`already has the ${what}`));
    }
    assert.deepEqual(takeCalls(box), [], 'nothing ran');

    const both = runScript(box, 'deploy-rayfin.mjs', ['--environment', 'signin', '--capacity-id', ID_A, '--capacity-name', 'cap', '--skip-preflight']);
    assert.equal(both.status, 1);
    assert.match(both.stderr, /Give --capacity-id or --capacity-name, not both/);
    assert.deepEqual(takeCalls(box), [], 'nothing ran');
  } finally { rmSync(box.dir, { recursive: true, force: true }); }
});

test('end to end (sandbox): a model whose version is not known is refused before any cloud call', () => {
  const box = makeSandbox();
  try {
    const bad = runScript(box, 'provision.mjs', ['--subscription', SUBSCRIPTION, '--environment', 'signin', '--model', 'mystery-model', '--skip-preflight']);
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /--model mystery-model needs --model-version <version>: only gpt-6\.1-terra, gpt-5\.4/);
    assert.deepEqual(takeCalls(box), [], 'nothing ran');
  } finally { rmSync(box.dir, { recursive: true, force: true }); }
});

test('end to end (sandbox): the workspace is created on the capacity that --capacity-name names, and an unclear choice stops before anything is created', () => {
  const box = makeSandbox();
  try {
    const fabricFile = join(box.dir, 'fabric.json');
    const stub = join(box.dir, 'fabric-stub.mjs');
    const capacity = (id, displayName, sku = 'F8') => ({ id, displayName, sku, state: 'Active', region: 'West US 3' });
    writeFileSync(fabricFile, JSON.stringify({ capacities: [capacity(ID_A, 'Team-F8'), capacity(ID_B, 'Team-F64', 'F64')], workspaces: [] }));
    writeFileSync(stub, `
      import fs from 'node:fs';
      const file = process.env.FAKE_FABRIC;
      const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
      globalThis.fetch = async (url, init = {}) => {
        const route = String(url).replace('https://api.fabric.microsoft.com/v1', '').split('?')[0];
        const method = init.method ?? 'GET';
        const data = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (method === 'GET' && route === '/capacities') return reply(200, { value: data.capacities });
        if (method === 'GET' && route === '/workspaces') return reply(200, { value: data.workspaces });
        if (method === 'POST' && route === '/workspaces') {
          const body = JSON.parse(init.body);
          const workspace = { id: '00000000-0000-4000-8000-' + String(data.workspaces.length + 1).padStart(12, '0'), displayName: body.displayName, capacityId: body.capacityId };
          data.workspaces.push(workspace);
          fs.writeFileSync(file, JSON.stringify(data));
          return reply(201, workspace);
        }
        return reply(404, { route });
      };
    `);
    const run = (args) => spawnSync(process.execPath, ['--import', pathToFileURL(stub).href, join(box.repo, 'scripts', 'deploy-rayfin.mjs'),
      '--environment', 'signin', '--skip-preflight', '--skip-smoke', '--workspace-name', 'Named Capacity Test', ...args], {
      cwd: box.repo, encoding: 'utf8', env: { ...process.env, ...sandboxVars(box, { FAKE_FABRIC: fabricFile }) },
    });
    const workspaces = () => JSON.parse(readFileSync(fabricFile, 'utf8')).workspaces.map((workspace) => [workspace.displayName, workspace.capacityId]);

    // Two capacities and nothing said: not run from a terminal, so nothing is asked and the three ways to choose are named.
    const unclear = run([]);
    assert.equal(unclear.status, 1);
    assert.match(unclear.stderr, /More than one Fabric capacity is active and usable[^]*Team-F8[^]*Team-F64[^]*--capacity-name <name>, --capacity-id <id>[^]*--workspace-id <id>/);
    assert.deepEqual(workspaces(), [], 'no workspace was created');

    const missing = run(['--capacity-name', 'Team-F128']);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /No Fabric capacity you can use is called "Team-F128"[^]*Team-F8[^]*Team-F64/);
    assert.deepEqual(workspaces(), [], 'no workspace was created');

    const named = run(['--capacity-name', 'team-f64']);
    assert.equal(named.status, 0, named.stderr);
    assert.match(named.stdout, /Using the Fabric capacity "Team-F64" \(F64, West US 3\)/);
    assert.deepEqual(workspaces(), [['Named Capacity Test', ID_B]]);
    assert.equal(JSON.parse(readFileSync(box.stateFile, 'utf8')).rayfin.workspaceCreated, true);
  } finally { rmSync(box.dir, { recursive: true, force: true }); }
});

test('a resource group that was chosen is only used when it is the deployment\'s own, even when the preflight is skipped, and a lookup that fails stops the deployment', () => {
  const options = { resourceGroup: 'rg-x', subscription: SUBSCRIPTION, environment: 'envx' };
  const ours = JSON.stringify({ tags: { workload: 'semantic-model-checklist', environment: 'envx' } });
  const done = (stdout = '') => ({ status: 0, stdout, stderr: '' });
  const scripted = (answers) => {
    const calls = [];
    return { calls, run: (args) => { calls.push(args.join(' ')); return answers[args[1]] ?? { status: 1, stdout: '', stderr: `unscripted: ${args.join(' ')}` }; } };
  };
  // Not chosen: nothing is looked up, so a deployment without the option behaves as it always did.
  ensureOwnResourceGroup({ environment: 'envx', subscription: SUBSCRIPTION }, () => { throw new Error('must not run'); });
  // Not there yet: it will be created.
  const absent = scripted({ exists: done('false\n') });
  ensureOwnResourceGroup(options, absent.run);
  assert.deepEqual(absent.calls, [`group exists --name rg-x --subscription ${SUBSCRIPTION} -o tsv`]);
  // There, and this environment's own (a rerun).
  ensureOwnResourceGroup(options, scripted({ exists: done('true'), show: done(ours) }).run);
  // There, and somebody else's: the template would replace its tags with ours, and teardown would then delete it, so it is never used.
  for (const tags of [{ owner: 'someone' }, { workload: 'semantic-model-checklist', environment: 'another' }, undefined]) {
    assert.throws(() => ensureOwnResourceGroup(options, scripted({ exists: done('true'), show: done(JSON.stringify(tags ? { tags } : {})) }).run),
      /The resource group "rg-x" already exists and is not this deployment's[^]*teardown deletes that whole group[^]*choose another --resource-group/, JSON.stringify(tags));
  }
  // A lookup that fails does not let it through.
  assert.throws(() => ensureOwnResourceGroup(options, scripted({ exists: { status: 1, stdout: '', stderr: 'ERROR: AuthorizationFailed' } }).run), /Could not check whether the resource group "rg-x" exists, so nothing was deployed: ERROR: AuthorizationFailed/);
  assert.throws(() => ensureOwnResourceGroup(options, scripted({ exists: done('true'), show: { status: 1, stdout: '', stderr: 'Forbidden' } }).run), /Could not read the tags of the resource group "rg-x", so nothing was deployed: Forbidden/);
});

test('Azure what-if hands the chosen names to the template, and only those', () => {
  const dir = mkdtempSync(join(tmpdir(), 'smc-deploy-names-'));
  const calls = join(dir, 'calls.jsonl');
  const fake = join(dir, 'fake-az.cjs');
  writeFileSync(fake, `
    const fs = require('node:fs');
    const args = process.argv.slice(2);
    fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + '\\n');
    if (args[0] === 'account' && args[1] === 'show') {
      console.log(args.includes('--query') ? '00000000-0000-0000-0000-000000000001' : JSON.stringify({user:{type:'user'}}));
    } else if (args[0] === 'ad' && args[1] === 'signed-in-user') console.log('00000000-0000-0000-0000-000000000002');
    else if (args.includes('what-if')) console.log('No changes (preview fixture).');
    else if (args[0] === 'group' && args[1] === 'exists') console.log(process.env.FAKE_GROUP ? 'true' : 'false');
    else if (args[0] === 'group' && args[1] === 'show') console.log(JSON.stringify({ tags: process.env.FAKE_GROUP === 'ours' ? { workload: 'semantic-model-checklist', environment: 'nametest' } : { owner: 'someone' } }));
    else if (!(args[0] === 'account' && args[1] === 'set')) { console.error('Unexpected call'); process.exit(1); }
  `);
  const windows = process.platform === 'win32';
  writeFileSync(join(dir, windows ? 'az.cmd' : 'az'), windows
    ? `@echo off\r\n"${process.execPath}" "${fake}" %*\r\n`
    : `#!/bin/sh\n"${process.execPath}" "${fake}" "$@"\n`, { mode: 0o700 });
  const attempt = (extra, group) => {
    writeFileSync(calls, '');
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/provision.mjs', import.meta.url)),
      '--subscription', '00000000-0000-0000-0000-000000000001', '--environment', 'nametest', '--what-if', '--skip-preflight', ...extra], {
      cwd: new URL('..', import.meta.url), env: { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}`, ...(group ? { FAKE_GROUP: group } : {}) }, encoding: 'utf8',
    });
    return { result, commands: readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) };
  };
  const preview = (extra, group) => {
    const { result, commands } = attempt(extra, group);
    assert.equal(result.status, 0, result.stderr);
    return commands.find((args) => args.includes('what-if'));
  };
  try {
    const plain = preview([]);
    assert.ok(plain.includes('environmentName=nametest'));
    assert.ok(!plain.some((arg) => /^(resourceGroupName|accountName|projectName|modelDeploymentName)=/.test(arg)), 'nothing chosen, nothing passed: the template makes the names');
    const chosen = preview(['--resource-group', 'rg-contoso-ai', '--foundry-name', 'contoso-checklist', '--foundry-project', 'checklist-project', '--model-deployment', 'gpt-checklist']);
    for (const entry of ['resourceGroupName=rg-contoso-ai', 'accountName=contoso-checklist', 'projectName=checklist-project', 'modelDeploymentName=gpt-checklist']) assert.ok(chosen.includes(entry), entry);
    assert.equal(existsSync(new URL('../infra/.deployment/nametest/state.json', import.meta.url)), false, 'a what-if records nothing');

    // The preflight is skipped here, and the deployment still never takes over a group that is not its own.
    const group = ['--resource-group', 'rg-contoso-ai'];
    assert.ok(preview(group, 'ours').includes('resourceGroupName=rg-contoso-ai'), 'a group that is this environment\'s own is used');
    const foreign = attempt(group, 'foreign');
    assert.equal(foreign.result.status, 1);
    assert.match(foreign.result.stderr, /The resource group "rg-contoso-ai" already exists and is not this deployment's[^]*choose another --resource-group/);
    assert.equal(foreign.commands.some((args) => args.includes('what-if')), false, 'nothing was previewed or deployed');
    assert.equal(attempt([], 'foreign').commands.some((args) => args[0] === 'group'), false, 'without --resource-group no group is looked up');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

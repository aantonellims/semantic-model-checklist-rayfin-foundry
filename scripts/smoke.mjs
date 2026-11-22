#!/usr/bin/env node
// Checks a deployed environment from the outside, with your own sign-ins, and says whether the app can work. It changes nothing.
//   node scripts/smoke.mjs [--environment <name>] [--skip-app]
// It reads infra/.deployment/<environment>/state.json (written by scripts/provision.mjs and scripts/deploy-rayfin.mjs), looks at the Azure,
// Microsoft Entra and Fabric resources, reads which secrets the deployed app has (names only), and then asks the deployed app itself: it opens
// a session on the app (the token exchange the Fabric portal makes for a user) and calls two read-only functions. That proves what no other
// check can: the secrets reached the functions, the database answers, and the functions can reach the Foundry agents. The exchange needs a
// token with the Item.Execute.All permission, which the Azure CLI only has after one interactive "az login --scope ..." (the check says so
// and is skipped, as a warning, until then). scripts/deploy-rayfin.mjs runs this at the end.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { az, azureToken, exec, fabric, isMain, loadState, log, odataString, root, sameTenant, sleep, tenantLogin, tenantSelect } from './lib/cli.mjs';
import { DEFAULT_ENVIRONMENT, graphRequest, normalizeHostingOrigin, POWER_BI_RESOURCE_APP_ID, SIGNIN_SCOPES, tenantConsentInPlace } from './deploy.mjs';
import { listCapacities } from './preflight.mjs';
import { isCapacityLimit } from '../rayfin-app/packages/functions/src/core/capacity.js';

// The app's token exchange accepts a delegated Power BI token that carries this permission (or AppBackend.Execute.All).
export const APP_SCOPE = 'https://analysis.windows.net/powerbi/api/Item.Execute.All';
export const APP_LOGIN = `az login --scope ${APP_SCOPE}`;

const HELP = `Usage: node scripts/smoke.mjs [--environment <name>] [--skip-app]

Checks a deployed environment from the outside, with your own sign-ins, and says whether the app can work. Nothing is changed.

  --environment <name>   The environment to check (default "${DEFAULT_ENVIRONMENT}"): the one given to scripts/provision.mjs and scripts/deploy-rayfin.mjs.
  --skip-app             Do not ask the deployed app itself (no session is opened on it); check the cloud resources only.

It checks the Azure resource group, the Foundry account and model deployment, the identity that calls the agents, the sign-in app registration,
the Fabric items and capacity, the protection of the hosted UI, and that the app has all the secrets it declares (names only; values are never read).
Then it opens a session on the app and calls two read-only functions: one reads the app's database and configuration, the other asks the app
whether its Foundry agents are ready. Opening that session needs your Azure CLI sign-in to carry the Item.Execute.All permission, which takes one
interactive sign-in:  ${APP_LOGIN}

The address of the app is behind Azure Front Door. A new one can take several minutes to start answering, and connections to it have been seen to time
out for a minute or two even for an address that had answered before (the cause is not established), so a network error is asked again several times.
For 15 minutes after a deployment an address that still does not answer is reported as a warning; later it is a failure.
`;

export function parseSmokeArgs(argv) {
  const options = { environment: DEFAULT_ENVIRONMENT };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help') options.help = true;
    else if (arg === '--skip-app') options.skipApp = true;
    else if (arg === '--environment') {
      const value = argv[++i];
      if (value === undefined || value.startsWith('--')) throw new Error(`Missing value for ${arg}`);
      options.environment = value;
    } else if (arg.startsWith('--')) throw new Error(`Unknown option: ${arg}`);
    else throw new Error(`Unexpected argument: ${arg}`);
  }
  if (!/^[a-z0-9]{3,20}$/.test(options.environment)) throw new Error('--environment must be 3-20 lowercase letters or digits.');
  return options;
}

const check = (id, label, status, detail, fix) => ({ id, label, status, detail, ...(fix ? { fix } : {}) });
const reasonLines = (value) => String(value ?? '').replace(/\r/g, '').split('\n').map((line) => line.trim()).filter((line) => line && !/^WARNING/.test(line));
// The first line of an error, and for a command that failed ("az rest --method GET failed (exit 1).") what the command said, which follows that line: the check of a
// deployment once reported such a failure with no cause at all.
const firstLine = (error) => {
  const [summary = 'failed'] = reasonLines(error instanceof Error ? error.message : error);
  const detail = error instanceof Error ? reasonLines(error.detail) : [];
  const cause = (detail.find((line) => /^ERROR/i.test(line)) ?? detail.at(-1))?.slice(0, 300);
  return cause && !summary.includes(cause) ? `${summary.replace(/\.$/, '')}: ${cause}` : summary;
};
// The Azure CLI ends a usage error with documentation links: the message is its ERROR line, else the last line that is not a warning or a link.
const lastLine = (result) => {
  const lines = (result.stderr || result.stdout || '').replace(/\r/g, '').split('\n').map((line) => line.trim()).filter((line) => line && !/^WARNING/.test(line));
  return lines.find((line) => /^ERROR:/.test(line)) ?? lines.filter((line) => !/^(https?:\/\/|Read more about)/i.test(line)).pop() ?? 'no message';
};

// The parsed JSON of an `az ... -o json` result, or the reason it failed.
function readJson(result, what) {
  if (result.status !== 0) throw new Error(`${what}: ${lastLine(result)}`);
  return JSON.parse(result.stdout || 'null');
}

const REFUSED = /\b(401|403)\b|AUTH_FAILED|INSUFFICIENT_PERMISSIONS|Unauthorized|Forbidden/i;

// The Azure CLI's token for the app's token exchange. It only has the permission after "az login --scope ...", an interactive sign-in.
function azScopeToken(scope) {
  const result = az(['account', 'get-access-token', '--scope', scope, '--query', 'accessToken', '-o', 'tsv'], { allowFailure: true });
  if (result.status !== 0 || !result.stdout.trim()) throw new Error('the Azure CLI sign-in does not carry the Item.Execute.All permission that the app asks for');
  return result.stdout.trim();
}

// Which secrets the deployed app has (names and times only: the CLI never prints a value) and which ones its rayfin.yml declares. The CLI lists those
// of the active deployment of the Rayfin project, so when that is another app than the one checked, nothing is read.
export function readRayfinSecrets({ itemId, appDir = path.join(root, 'rayfin-app'), token = () => azureToken('https://api.fabric.microsoft.com'), run = exec }) {
  const manifest = path.join(appDir, 'node_modules', '@microsoft', 'rayfin-cli', 'package.json');
  if (!fs.existsSync(manifest)) throw new Error('the Rayfin CLI is not installed (run "npm ci" in rayfin-app, which the deployment does)');
  const cli = path.join(path.dirname(manifest), JSON.parse(fs.readFileSync(manifest, 'utf8')).bin.rayfin);
  const declared = [...fs.readFileSync(path.join(appDir, 'rayfin', 'rayfin.yml'), 'utf8').matchAll(/^\s*- name: ([A-Z][A-Z0-9_]*)\s*$/gm)].map((match) => match[1]);
  const envFile = path.join(appDir, 'rayfin', '.env');
  const active = fs.existsSync(envFile) ? /^RAYFIN_PUBLIC_ITEM_ID=(\S+)/m.exec(fs.readFileSync(envFile, 'utf8'))?.[1] : undefined;
  if (active && itemId && active.toLowerCase() !== itemId.toLowerCase()) return { otherApp: true, declared };
  const result = run(process.execPath, [cli, '--json', 'secret', 'list'], { cwd: appDir, env: { RAYFIN_TOKEN: token() }, allowFailure: true });
  if (result.status !== 0) throw new Error(`rayfin secret list failed: ${lastLine(result)}`);
  const text = String(result.stdout);
  let parsed;
  try { parsed = JSON.parse(text.slice(text.indexOf('{'))); } catch { /* reported below */ }
  if (parsed?.status !== 'success' || !Array.isArray(parsed.secrets)) throw new Error('rayfin secret list gave an answer that is not the list of secrets');
  return { names: parsed.secrets.map((secret) => secret.name), declared };
}

// A call to the app that can fail while it is still starting (the functions, the database and the network need a moment after a deployment).
// A refusal is not waited for: nothing a few seconds later will change it.
export async function withRetry(label, work, { attempts = 8, waitMs = 15_000, sleep: wait = sleep, say = log } = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await work();
    } catch (error) {
      if (attempt >= attempts || REFUSED.test(String(error?.code ?? '') + String(error?.message ?? ''))) throw error;
      const reason = `${firstLine(error)}${error?.cause?.code ? ` (${error.cause.code})` : ''}`.slice(0, 160);
      say(`  ${label}: ${reason}; trying again in ${Math.round(waitMs / 1000)} s (${attempt}/${attempts - 1})`);
      await wait(waitMs);
    }
  }
}

// A client of the deployed app, signed in with the caller's Entra token: the Rayfin SDK installed in rayfin-app does the exchange and the calls.
export async function connectToApp({ apiUrl, publishableKey, itemId, workspaceId, portalUrl, entraToken, appDir = path.join(root, 'rayfin-app'), timeoutMs = 240_000 }) {
  const require = createRequire(path.join(appDir, 'package.json'));
  let clientEntry;
  let providerEntry;
  try {
    clientEntry = require.resolve('@microsoft/rayfin-client');
    providerEntry = require.resolve('@microsoft/rayfin-auth-provider-fabric');
  } catch {
    throw new Error('the Rayfin SDK is not installed (run "npm ci" in rayfin-app, which the deployment does)');
  }
  const { RayfinClient } = await import(pathToFileURL(clientEntry).href);
  const { signInWithEntraToken } = await import(pathToFileURL(providerEntry).href);
  const client = new RayfinClient({ baseUrl: apiUrl, publishableKey, runtimeConfig: { workspaceId, itemId, portalUrl } });
  await signInWithEntraToken(client.auth, { entraToken });
  return {
    // The functions return JSON text; the SDK has already parsed it when it can.
    async invoke(name, input = {}) {
      let timer;
      const out = await Promise.race([
        client.functions[name].invoke(input),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${name} did not answer within ${Math.round(timeoutMs / 1000)} s`)), timeoutMs); }),
      ]).finally(() => clearTimeout(timer));
      return typeof out === 'string' ? JSON.parse(out) : out;
    },
    // Ends the session that was opened for this check, on the app's side too; the SDK keeps timers that would otherwise keep the process alive.
    async close() {
      await Promise.race([client.auth.signOut(), sleep(10_000)]).catch(() => undefined);
    },
  };
}

// The agents the app needs are the ones infra/foundry-native/agents.json lists (step 1 publishes them), so an agent that is added there is expected here without another change.
export function expectedAgents(manifestFile = path.join(root, 'infra', 'foundry-native', 'agents.json')) {
  const agents = JSON.parse(fs.readFileSync(manifestFile, 'utf8')).agents;
  if (!Array.isArray(agents) || !agents.length || !agents.every((agent) => typeof agent?.name === 'string' && agent.name)) throw new Error('infra/foundry-native/agents.json does not list the agents');
  return agents.map((agent) => agent.name);
}
// The address of the app is behind Azure Front Door. A new one can take several minutes to start answering after `rayfin up` has reported it, and connections
// to it were seen to time out for about 100 s even for an address that had answered twice before (the cause is not established). So a network error is
// asked again, and for this long after a deployment an address that still does not answer is a warning (and is waited for longer), not a failure.
const NEW_ADDRESS_MS = 15 * 60_000;

export async function runSmoke(options, deps = {}) {
  const state = deps.state ?? loadState(options.environment);
  const run = deps.az ?? ((args) => az(args, { allowFailure: true }));
  const request = deps.fabric ?? ((method, route) => fabric(method, route));
  const graph = deps.graph ?? graphRequest;
  const http = deps.http ?? ((url, init) => fetch(url, init));
  const connect = deps.connect ?? connectToApp;
  const token = deps.token ?? azScopeToken;
  const secretsOf = deps.secrets ?? readRayfinSecrets;
  const wait = deps.sleep ?? sleep;
  const now = deps.now ?? Date.now;
  const say = deps.log ?? log;
  const retry = { sleep: wait, say, ...(deps.retry ?? {}) };
  const checks = [];
  const attempt = async (id, label, body) => {
    try {
      checks.push(...[].concat(await body()));
    } catch (error) {
      checks.push(check(id, label, 'fail', firstLine(error)));
    }
  };
  const done = () => ({ checks, ok: checks.every((entry) => entry.status !== 'fail') });

  const missing = [];
  if (!state.azure?.resourceGroupName) missing.push('Azure and Foundry (step 1, node scripts/provision.mjs)');
  if (!state.servicePrincipal?.clientId) missing.push('the agent identity (step 1)');
  if (!state.rayfin?.itemId) missing.push('the Fabric app (step 2, node scripts/deploy-rayfin.mjs)');
  if (missing.length) {
    checks.push(check('state', 'Recorded deployment', 'fail', `nothing is recorded for ${missing.join(' and ')} in the environment "${options.environment}"`,
      'Run the steps of the README for this environment first, with the same --environment.'));
    return done();
  }
  const { azure, servicePrincipal, rayfin } = state;
  const subscription = azure.subscription;
  checks.push(check('state', 'Recorded deployment', 'ok', `environment "${options.environment}"`));

  // A sign-in to another tenant (an `az login` since the deployment) would make every check below look in the wrong place and fail with "not found": say so once, and stop.
  if (servicePrincipal.tenantId) {
    const signedIn = run(['account', 'show', '--query', 'tenantId', '-o', 'tsv']);
    const current = signedIn.status === 0 ? String(signedIn.stdout).trim() : '';
    if (current && !sameTenant(current, servicePrincipal.tenantId)) {
      checks.push(check('tenant', 'Azure CLI tenant', 'fail', `signed in to the tenant ${current}, but the environment "${options.environment}" is in the tenant ${servicePrincipal.tenantId}, so the other checks would look in the wrong place`,
        `${tenantSelect(subscription)}   (or, when "az account list" no longer shows that subscription: ${tenantLogin(servicePrincipal.tenantId)})`));
      return done();
    }
  }

  await attempt('group', 'Azure resource group', async () => {
    const group = readJson(run(['group', 'show', '--name', azure.resourceGroupName, '--subscription', subscription, '-o', 'json']), `resource group ${azure.resourceGroupName}`);
    const tags = group.tags ?? {};
    if (tags.workload !== 'semantic-model-checklist' || tags.environment !== options.environment) {
      return check('group', 'Azure resource group', 'fail', `${azure.resourceGroupName} exists but is not tagged as this deployment's (workload, environment)`, 'Use the --environment you deployed with.');
    }
    return check('group', 'Azure resource group', 'ok', `${azure.resourceGroupName} (${group.location})`);
  });

  await attempt('foundry', 'Foundry account', async () => {
    const account = readJson(run(['cognitiveservices', 'account', 'show', '--name', azure.accountName, '--resource-group', azure.resourceGroupName, '--subscription', subscription, '-o', 'json']), 'Foundry account');
    const props = account.properties ?? {};
    if (props.provisioningState !== 'Succeeded') return check('foundry', 'Foundry account', 'fail', `${account.name} is ${props.provisioningState}`, 'Wait for it, or run step 1 again.');
    if (props.disableLocalAuth !== true) return check('foundry', 'Foundry account', 'warn', `${account.name} accepts API keys (the deployment turns them off)`, 'Set disableLocalAuth to true on the account, or run step 1 again.');
    return check('foundry', 'Foundry account', 'ok', `${account.name} (${account.kind}), Entra-only access`);
  });

  await attempt('model', 'Model deployment', async () => {
    const deployment = readJson(run(['cognitiveservices', 'account', 'deployment', 'show', '--name', azure.accountName, '--resource-group', azure.resourceGroupName,
      '--deployment-name', azure.modelDeploymentName, '--subscription', subscription, '-o', 'json']), 'model deployment');
    const props = deployment.properties ?? {};
    if (props.provisioningState !== 'Succeeded') return check('model', 'Model deployment', 'fail', `${azure.modelDeploymentName} is ${props.provisioningState}`, 'Run step 1 again.');
    return check('model', 'Model deployment', 'ok', `${azure.modelDeploymentName}: ${props.model?.name} ${props.model?.version}, capacity ${deployment.sku?.capacity}`);
  });

  await attempt('role', 'Agent identity', async () => {
    const assignments = readJson(run(['role', 'assignment', 'list', '--assignee', servicePrincipal.objectId, '--scope', azure.accountResourceId, '--subscription', subscription, '-o', 'json']), 'role assignments');
    const roles = [...new Set(assignments.map((assignment) => assignment.roleDefinitionName))];
    if (!roles.some((role) => /^(Foundry|Azure AI) User$/i.test(String(role)))) {
      return check('role', 'Agent identity', 'fail', `${servicePrincipal.displayName ?? 'the service principal'} has no Foundry User role on the account (it has: ${roles.join(', ') || 'none'})`, 'Run step 1 again: it assigns the role.');
    }
    return check('role', 'Agent identity', 'ok', `${servicePrincipal.displayName ?? 'service principal'} holds ${roles.join(', ')} on the account`);
  });

  await attempt('secret', 'Agent identity secret', async () => {
    const app = (graph('GET', `/applications?$filter=appId eq ${odataString(servicePrincipal.clientId)}&$select=id,displayName,passwordCredentials`)?.value ?? [])[0];
    if (!app) return check('secret', 'Agent identity secret', 'fail', 'the Foundry app registration no longer exists', 'Run step 1 again.');
    const valid = (app.passwordCredentials ?? []).filter((credential) => new Date(credential.endDateTime) > new Date());
    if (!valid.length) return check('secret', 'Agent identity secret', 'fail', `${app.displayName} has no valid client secret, so the app cannot call the agents`, 'Rotate it: docs/deployment.md, "Rotate the Foundry client secret".');
    const newest = new Date(Math.max(...valid.map((credential) => new Date(credential.endDateTime).getTime())));
    const days = Math.floor((newest.getTime() - Date.now()) / 86_400_000);
    return days < 30
      ? check('secret', 'Agent identity secret', 'warn', `the newest secret of ${app.displayName} expires in ${days} days`, 'Rotate it: docs/deployment.md, "Rotate the Foundry client secret".')
      : check('secret', 'Agent identity secret', 'ok', `${valid.length} valid secret${valid.length > 1 ? 's' : ''}; the newest expires ${newest.toISOString().slice(0, 10)}`);
  });

  if (!state.userSignIn?.clientId) {
    checks.push(check('signin', 'Sign-in app', 'warn', 'not configured (the deployment was run with --skip-signin), so the app cannot sign users in', 'Run step 2 again without --skip-signin.'));
  } else {
    await attempt('signin', 'Sign-in app', async () => {
      const app = (graph('GET', `/applications?$filter=appId eq ${odataString(state.userSignIn.clientId)}&$select=id,appId,displayName,signInAudience,spa,web,requiredResourceAccess,passwordCredentials`)?.value ?? [])[0];
      if (!app) return check('signin', 'Sign-in app', 'fail', 'the sign-in app registration no longer exists', 'Run step 2 again: it creates it.');
      const origin = normalizeHostingOrigin(rayfin.hostingUrl);
      const registered = app.spa?.redirectUris ?? [];
      const problems = [origin, `${origin}/redirect.html`].filter((uri) => !registered.includes(uri)).map((uri) => `redirect URI ${uri} is missing`);
      if (app.web?.implicitGrantSettings?.enableAccessTokenIssuance || app.web?.implicitGrantSettings?.enableIdTokenIssuance) problems.push('an implicit grant is switched on');
      if (app.signInAudience !== 'AzureADMyOrg') problems.push(`the audience is ${app.signInAudience}, not this tenant only`);
      const scopes = (app.requiredResourceAccess ?? []).find((resource) => resource.resourceAppId === POWER_BI_RESOURCE_APP_ID)?.resourceAccess?.length ?? 0;
      if (scopes < SIGNIN_SCOPES.length) problems.push(`${scopes} of ${SIGNIN_SCOPES.length} Power BI permissions are requested`);
      if (problems.length) return check('signin', 'Sign-in app', 'fail', `${app.displayName}: ${problems.join('; ')}`, 'Run step 2 again: it repairs the registration.');
      const secrets = app.passwordCredentials?.length ?? 0;
      return secrets
        ? check('signin', 'Sign-in app', 'warn', `${app.displayName} is configured, but it has ${secrets} client secret${secrets > 1 ? 's' : ''}, which the browser sign-in never uses`, 'Remove them in the Microsoft Entra admin center.')
        : check('signin', 'Sign-in app', 'ok', `${app.displayName}: single-page app for ${origin}, ${scopes} Power BI permissions, no secret`);
    });
    await attempt('consent', 'Tenant consent', async () => (tenantConsentInPlace(graph, state.userSignIn.clientId, SIGNIN_SCOPES)
      ? check('consent', 'Tenant consent', 'ok', 'approved for the whole tenant: users are not asked to approve anything')
      : check('consent', 'Tenant consent', 'warn', 'not approved for the tenant (or not readable with your account): each user sees Microsoft\'s one-time consent screen, and inside Fabric the app asks them to open it in its own tab',
        'A tenant administrator approves once: node scripts/deploy-rayfin.mjs --grant-admin-consent (README: "Approve the sign-in once").')));
  }

  let capacityPaused = false;
  await attempt('fabric', 'Fabric app items', async () => {
    const items = [];
    let continuation;
    do {
      const page = await request('GET', `/workspaces/${rayfin.workspaceId}/items${continuation ? `?continuationToken=${encodeURIComponent(continuation)}` : ''}`);
      if (page.status !== 200 || !Array.isArray(page.json?.value)) throw new Error(`the items of the workspace cannot be listed (HTTP ${page.status})`);
      items.push(...page.json.value);
      continuation = page.json.continuationToken;
    } while (continuation);
    const app = items.find((item) => item.id === rayfin.itemId);
    if (!app) return check('fabric', 'Fabric app items', 'fail', 'the app item is not in the workspace any more', 'Run step 2 again.');
    const name = rayfin.itemName ?? app.displayName;
    const types = new Set(items.filter((item) => item.displayName === name).map((item) => item.type));
    const absent = ['AppBackend', 'SQLDatabase', 'UserDataFunction'].filter((type) => !types.has(type));
    return absent.length
      ? check('fabric', 'Fabric app items', 'fail', `"${name}" has no ${absent.join(' and ')} item in the workspace`, 'Run step 2 again.')
      : check('fabric', 'Fabric app items', 'ok', `app, SQL database and functions of "${name}" are in the workspace`);
  });
  await attempt('capacity', 'Fabric capacity', async () => {
    const workspace = await request('GET', `/workspaces/${rayfin.workspaceId}`);
    if (workspace.status !== 200) return check('capacity', 'Fabric capacity', 'fail', `the workspace cannot be read (HTTP ${workspace.status})`, 'Check that you are still a member of it.');
    if (!workspace.json?.capacityId) return check('capacity', 'Fabric capacity', 'fail', `"${workspace.json?.displayName}" has no capacity, so nothing in it can run`, 'Assign a capacity in the workspace settings.');
    const capacity = (await listCapacities(request).catch(() => [])).find((candidate) => String(candidate.id).toLowerCase() === String(workspace.json.capacityId).toLowerCase());
    if (!capacity) return check('capacity', 'Fabric capacity', 'ok', `"${workspace.json.displayName}" has a capacity (its state cannot be read with your account)`);
    if (capacity.state !== 'Active') {
      capacityPaused = true;
      return check('capacity', 'Fabric capacity', 'fail', `${capacity.displayName} is ${capacity.state}: the app and its functions are unreachable`, 'Resume the capacity in the Azure portal.');
    }
    return check('capacity', 'Fabric capacity', 'ok', `${capacity.displayName} (${capacity.sku}) is Active`);
  });

  if (capacityPaused) {
    checks.push(check('hosting', 'Deployed app', 'warn', 'not asked: the capacity is paused'));
    return done();
  }

  await attempt('hosting', 'App hosting', async () => {
    if (!rayfin.hostingUrl) return check('hosting', 'App hosting', 'warn', 'no hosting URL is recorded', 'Run step 2 again.');
    const origin = normalizeHostingOrigin(rayfin.hostingUrl);
    const age = now() - Date.parse(rayfin.deployedAt ?? '');
    const isNew = age >= 0 && age < NEW_ADDRESS_MS;
    const patience = isNew ? { attempts: 12, waitMs: 15_000 } : { attempts: 6, waitMs: 10_000 };
    let response;
    try {
      // A network error is asked again a few times, and for a new address for minutes; so is an error page of the edge, which is not the app's answer.
      // Any other answer is final.
      response = await withRetry('app hosting', async () => {
        const answer = await http(rayfin.hostingUrl, { redirect: 'manual', signal: AbortSignal.timeout(30_000) });
        if (isNew && (answer.status === 404 || answer.status >= 500)) throw new Error(`HTTP ${answer.status} from the edge, not from the app`);
        return answer;
      }, { ...patience, ...retry });
    } catch (error) {
      const reason = error?.cause?.code ?? error?.message;
      return isNew
        ? check('hosting', 'App hosting', 'warn', `${origin} does not answer yet (${reason}): a new address can take several minutes to start answering`,
          `Run this check again in a few minutes: node scripts/smoke.mjs --environment ${options.environment}`)
        : check('hosting', 'App hosting', 'fail', `${origin} does not answer (${reason})`, 'The Fabric capacity may be paused, or the app was deleted.');
    }
    if (response.status === 401 || response.status === 403) return check('hosting', 'App hosting', 'ok', `${origin} answers HTTP ${response.status} without a sign-in: the UI is protected`);
    if (response.status < 400) return check('hosting', 'App hosting', 'warn', `${origin} answered HTTP ${response.status} without a sign-in`, 'The UI is meant to be protected (assetAccess: protected in rayfin.yml).');
    if (response.status === 429) {
      // A capacity that is over its limits refuses the page of the app too, in Fabric's own words (HTTP 429, code CapacityLimitExceeded): deploying again does not change that.
      const body = typeof response.text === 'function' ? await response.text().catch(() => '') : '';
      if (isCapacityLimit(body.slice(0, 4000))) {
        return check('hosting', 'App hosting', 'fail', `${origin} answered HTTP 429: Fabric says the capacity is over its limits, so it refuses the page of the app and every other request to it`,
          `Wait for the capacity to recover, stop other work on it, or scale it up for a while in the Azure portal; running step 2 again does not help. Then run this check again: node scripts/smoke.mjs --environment ${options.environment}`);
      }
    }
    return check('hosting', 'App hosting', 'fail', `${origin} answered HTTP ${response.status}`, 'Run step 2 again.');
  });

  // Names only: a value is never read. A secret that is missing is a defect; not being able to look is not.
  await attempt('secrets', 'Rayfin secrets', async () => {
    let found;
    try {
      found = await secretsOf({ itemId: rayfin.itemId });
    } catch (error) {
      return check('secrets', 'Rayfin secrets', 'warn', `not looked at: ${firstLine(error)}`, 'Look at the secrets in the Fabric portal (the app item, Settings), or run step 2 again.');
    }
    if (found.otherApp) {
      return check('secrets', 'Rayfin secrets', 'warn', 'not looked at: the Rayfin project in rayfin-app is set to another app than the one of this environment',
        'Select this deployment in rayfin-app (npx rayfin up switch), or look at the secrets in the Fabric portal.');
    }
    const absent = found.declared.filter((name) => !found.names.includes(name));
    const withoutSignIn = absent.length === 1 && absent[0] === 'USER_AUTH_CLIENT_ID' && !state.userSignIn?.clientId;
    if (withoutSignIn) return check('secrets', 'Rayfin secrets', 'warn', 'USER_AUTH_CLIENT_ID is not set (--skip-signin), so the app cannot sign users in', 'Run step 2 again without --skip-signin.');
    if (absent.length) return check('secrets', 'Rayfin secrets', 'fail', `the deployed app lacks ${absent.join(', ')}, which it declares`, 'Run step 2 again: it sets the secrets.');
    return check('secrets', 'Rayfin secrets', 'ok', `the deployed app has all ${found.declared.length} secrets it declares (names only: values are never read)`);
  });

  if (options.skipApp) {
    checks.push(check('app', 'Deployed app', 'warn', 'not asked (--skip-app)'));
    return done();
  }
  if (!rayfin.apiUrl || !rayfin.publishableKey) {
    checks.push(check('app', 'Deployed app', 'warn', 'its API address is not recorded (it was deployed by an older version of the scripts)', 'Run step 2 again: node scripts/deploy-rayfin.mjs'));
    return done();
  }

  let app;
  try {
    let entraToken;
    try {
      entraToken = await token(APP_SCOPE);
    } catch (error) {
      checks.push(check('app-signin', 'App sign-in', 'warn', `the app itself was not asked: ${firstLine(error)}`,
        `To ask it too, sign in once with that permission (a browser prompt), then run this check again:  ${APP_LOGIN}`));
      return done();
    }
    app = await withRetry('app sign-in', () => connect({
      apiUrl: rayfin.apiUrl, publishableKey: rayfin.publishableKey, itemId: rayfin.itemId, workspaceId: rayfin.workspaceId, portalUrl: 'https://app.fabric.microsoft.com', entraToken,
    }), retry);
    checks.push(check('app-signin', 'App sign-in', 'ok', 'a session was opened on the app with your Azure CLI sign-in (the token exchange the Fabric portal makes for a user)'));
  } catch (error) {
    checks.push(check('app-signin', 'App sign-in', 'warn', `no session could be opened on the app: ${firstLine(error)}`,
      'This skips the next two checks only: it does not mean the app is broken. Open the app in a browser to confirm.'));
    return done();
  }
  try {
    await attempt('app-state', 'App state', async () => {
      const hosted = await withRetry('app state', () => app.invoke('getHostedState'), retry);
      if (!Array.isArray(hosted?.sections) || !hosted.sections.length) return check('app-state', 'App state', 'fail', 'the app has no checklist', 'Run step 2 again.');
      if (!hosted.auth) {
        return state.userSignIn?.clientId
          ? check('app-state', 'App state', 'fail', 'the app has no sign-in configured: its USER_AUTH_CLIENT_ID or FOUNDRY_TENANT_ID secret is missing', 'Run step 2 again: it sets the secrets.')
          : check('app-state', 'App state', 'warn', 'the app has no sign-in configured (--skip-signin)', 'Run step 2 again without --skip-signin.');
      }
      if (state.userSignIn?.clientId && String(hosted.auth.clientId).toLowerCase() !== state.userSignIn.clientId.toLowerCase()) {
        return check('app-state', 'App state', 'fail', 'the app signs users in with another registration than the one this deployment created', 'Run step 2 again: it sets the secret.');
      }
      return check('app-state', 'App state', 'ok', `${hosted.sections.length} checklist sections; the database answers; sign-in is configured for the recorded app`);
    });
    await attempt('app-foundry', 'Foundry agents', async () => {
      let status;
      for (let tries = 1; ; tries++) {
        status = await withRetry('Foundry agents', () => app.invoke('foundryStatus'), retry);
        // A role assignment made minutes ago can still be on its way to Foundry: the answer is asked for again before it is believed.
        if (status?.ready || tries >= (deps.statusAttempts ?? 6)) break;
        say(`  Foundry agents: ${String(status?.message ?? 'not ready').slice(0, 160)}; asking again in ${Math.round((deps.statusWaitMs ?? 20_000) / 1000)} s (${tries}/${(deps.statusAttempts ?? 6) - 1})`);
        await wait(deps.statusWaitMs ?? 20_000);
      }
      if (!status?.ready) return check('app-foundry', 'Foundry agents', 'fail', status?.message || 'the app says its Foundry agents are not ready', 'docs/troubleshooting.md, "Missing Foundry agents" when the message names agents, otherwise "Foundry credentials/model/agents not ready".');
      if (state.azure?.modelDeploymentName && status.model !== state.azure.modelDeploymentName) {
        return check('app-foundry', 'Foundry agents', 'fail', `the app uses the model deployment "${status.model}", not "${state.azure.modelDeploymentName}"`, 'Run step 2 again: it sets the secret.');
      }
      const wanted = deps.agents ?? expectedAgents();
      const count = Array.isArray(status.agents) ? status.agents.length : 0;
      if (count >= wanted.length) return check('app-foundry', 'Foundry agents', 'ok', `ready from inside the app: model ${status.model}, ${count} agents`);
      // The names the app did not report, when it reports names: an app deployed before an agent was added does not ask for it, and step 1 may have published it already.
      const absent = Array.isArray(status.agents) ? wanted.filter((name) => !status.agents.includes(name)) : [];
      const named = absent.length && absent.length < wanted.length ? ` (not reported: ${absent.join(', ')})` : '';
      return check('app-foundry', 'Foundry agents', 'fail', `${count} of ${wanted.length} agents were found`,
        `Run step 1 again, which publishes the agents of infra/foundry-native/agents.json that are missing${named}, then step 2, which deploys the app that asks for all of them.`);
    });
  } finally {
    await app.close?.();
  }
  return done();
}

const MARKS = { ok: '[ ok ]', warn: '[warn]', fail: '[FAIL]' };

export function formatSmoke(checks) {
  const width = Math.max(...checks.map((entry) => entry.label.length));
  const lines = checks.map((entry) => {
    const head = `  ${MARKS[entry.status]} ${entry.label.padEnd(width)}  ${entry.detail}`;
    return entry.fix && entry.status !== 'ok' ? `${head}\n         -> ${entry.fix}` : head;
  });
  const failed = checks.filter((entry) => entry.status === 'fail').length;
  const warned = checks.filter((entry) => entry.status === 'warn').length;
  const asked = checks.some((entry) => entry.id === 'app-foundry' && entry.status === 'ok');
  if (failed) lines.push(`\n${failed} problem${failed > 1 ? 's' : ''} found.`);
  else if (asked) lines.push(`\nAll checks passed${warned ? ` (${warned} warning${warned > 1 ? 's' : ''})` : ''}: the deployed app answers, its database works and its Foundry agents are ready.`);
  else lines.push(`\nNo problem found${warned ? ` (${warned} warning${warned > 1 ? 's' : ''})` : ''}, but the app itself was not asked (see above): open it in your browser to confirm.`);
  lines.push('Not checked from here: a user signing in from a browser (docs/validation.md has a ten-minute checklist), and the Fabric tenant setting "Users can use the Power BI Model Context Protocol server endpoint".');
  return lines.join('\n');
}

async function main() {
  const options = parseSmokeArgs(process.argv.slice(2));
  if (options.help) { console.log(HELP); return; }
  const result = await runSmoke(options);
  log(formatSmoke(result.checks));
  // The Rayfin SDK keeps timers alive after a session was opened, so the process is ended here.
  process.exit(result.ok ? 0 : 1);
}

if (isMain(import.meta.url)) {
  main().catch((error) => { console.error(error instanceof Error ? error.message : 'The smoke test failed.'); process.exit(1); });
}

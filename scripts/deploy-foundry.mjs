#!/usr/bin/env node
// End-to-end deployment of the Foundry-backed Semantic Model Checklist on Rayfin:
//   1. Azure: resource group, Microsoft Foundry account + project + model deployment (infra/main.bicep)
//   2. Entra: service principal the Rayfin function uses to call the Foundry agents
//   3. Foundry: versioned native Skills, authenticated MCP and five new Copilot-harness agents
//   4. Fabric: workspace on your capacity, then the Rayfin app (UI, database, functions)
//   5. Entra: user sign-in (SPA) app registration for the deployed origin, so each user signs in with their own identity
//   6. Rayfin secrets: Foundry endpoint, deployment name, service principal and sign-in client id (never printed)
// Every step is idempotent: run it again to update.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const appDir = path.join(root, 'rayfin-app');

const HELP = `Usage: node scripts/deploy-foundry.mjs --subscription <id> --capacity-id <guid> [options]

Required
  --subscription <id>        Azure subscription that will host the Foundry resources.
  --capacity-id <guid>       Fabric capacity (F2+/trial) for the new workspace; or use --workspace-id.

Options
  --workspace-id <guid>      Deploy into an existing Fabric workspace instead of creating one.
  --workspace-name <name>    Name of the workspace to create/reuse (default "Semantic Model Checklist").
  --environment <name>       Resource name prefix, 3-20 chars (default "smchecklist").
  --location <region>        Azure region (default "swedencentral").
  --model <name>             Model to deploy (default "gpt-5.4"); with --model-version and --model-capacity.
  --service-principal <name> Entra app registration name (default "sp-<environment>-rayfin"); the sign-in app is "<name>-signin".
  --azd-path <path>          Compatible azd executable (1.37+), if not on PATH.
  --skip-azure | --skip-agents | --skip-rayfin   Skip a phase.
  --skip-signin              Skip the user sign-in app registration (Entra SPA app + the USER_AUTH_CLIENT_ID secret).
                             It is also skipped, with a warning, when --skip-rayfin is used.
  --grant-admin-consent      Opt in: approve the sign-in app's delegated Power BI scopes once for the whole tenant, so no user is
                             ever shown a Microsoft consent prompt and the app signs users in silently. Needs a Global Administrator,
                             Privileged Role Administrator or Cloud Application Administrator. Never done unless you pass this flag.
  --use-azure-cli-token      Authenticate the Rayfin CLI with your Azure CLI sign-in (CI or cache problems).
  --what-if                  Preview the Azure deployment only.
`;

export function parseArgs(argv) {
  const options = { environment: 'smchecklist', location: 'swedencentral', model: 'gpt-5.4', modelVersion: '2026-03-05', modelCapacity: '500', workspaceName: 'Semantic Model Checklist' };
  const flags = new Set(['skip-azure', 'skip-agents', 'skip-rayfin', 'skip-signin', 'grant-admin-consent', 'use-azure-cli-token', 'what-if', 'help']);
  const values = new Set(['subscription', 'capacity-id', 'workspace-id', 'workspace-name', 'environment', 'location', 'model', 'model-version', 'model-capacity', 'service-principal', 'azd-path']);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) throw new Error(`Unexpected argument: ${arg}`);
    const key = arg.slice(2);
    const camel = key.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    if (flags.has(key)) options[camel] = true;
    else {
      if (!values.has(key)) throw new Error(`Unknown option: ${arg}`);
      const value = argv[++i];
      if (value === undefined || value.startsWith('--')) throw new Error(`Missing value for ${arg}`);
      options[camel] = value;
    }
  }
  return options;
}

// Parentheses must be quoted too: az.cmd expands %* inside an IF (...) block, where an unquoted ")" ends the block early.
const quote = (value) => (/[\s"&|<>^()]/.test(value) ? `"${value.replace(/"/g, '\\"')}"` : value);
function exec(command, args, { cwd = root, input, env, capture = true, allowFailure = false } = {}) {
  const windows = process.platform === 'win32';
  const result = spawnSync(windows ? [command, ...args.map(quote)].join(' ') : command, windows ? [] : args, {
    cwd, input, env: { ...process.env, ...env }, encoding: 'utf8', shell: windows,
    stdio: [input === undefined ? 'inherit' : 'pipe', capture ? 'pipe' : 'inherit', capture ? 'pipe' : 'inherit'],
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0 && !allowFailure) {
    throw new Error(`${command} ${args.slice(0, 3).join(' ')} failed (exit ${result.status}).\n${(result.stderr || '').replace(/\r/g, '').split('\n').filter((l) => l && !/^WARNING/.test(l)).slice(-12).join('\n')}`);
  }
  return result;
}
const az = (args, options) => exec('az', args, options);
const azJson = (args, options) => JSON.parse(az([...args, '-o', 'json'], options).stdout || 'null');
const azTsv = (args) => az([...args, '-o', 'tsv']).stdout.trim();
const log = (message) => console.log(message);
const step = (message) => log(`\n==> ${message}`);
// OData string literal for $filter expressions (single quotes are doubled).
const odataString = (value) => `'${String(value).replace(/'/g, "''")}'`;

async function sleep(ms) { await new Promise((resolve) => setTimeout(resolve, ms)); }
function azureToken(resource) { return azTsv(['account', 'get-access-token', '--resource', resource, '--query', 'accessToken']); }

// ---------- state (git-ignored) ----------
function statePaths(environment) {
  const dir = path.join(root, 'infra', '.deployment', environment);
  return { dir, file: path.join(dir, 'state.json') };
}
function loadState(environment) {
  const { file } = statePaths(environment);
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
}
function saveState(environment, state) {
  const { dir, file } = statePaths(environment);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(state, null, 2), { mode: 0o600 });
}

// ---------- 1. Azure + Entra ----------
function currentPrincipal() {
  const account = azJson(['account', 'show']);
  if (account.user?.type === 'servicePrincipal') {
    return { id: azTsv(['ad', 'sp', 'show', '--id', account.user.name, '--query', 'id']), type: 'ServicePrincipal' };
  }
  return { id: azTsv(['ad', 'signed-in-user', 'show', '--query', 'id']), type: 'User' };
}

export function ensureServicePrincipal(options, state) {
  const displayName = options.servicePrincipal ?? `sp-${options.environment}-rayfin`;
  const tenantId = azTsv(['account', 'show', '--query', 'tenantId']);
  // --display-name is a prefix match and would also return the "<name>-signin" user sign-in app, so match the name exactly.
  let appId = azTsv(['ad', 'app', 'list', '--filter', `displayName eq ${odataString(displayName)}`, '--query', '[0].appId']);
  let secret = state.servicePrincipal?.clientId === appId ? state.servicePrincipal.clientSecret : undefined;
  if (!appId) {
    log(`Creating the Entra app registration "${displayName}"...`);
    const created = azJson(['ad', 'sp', 'create-for-rbac', '--name', displayName, '--skip-assignment']);
    appId = created.appId;
    secret = created.password;
  } else if (!secret) {
    log(`Creating a new client secret for "${displayName}" (the previous secret is not stored locally)...`);
    secret = azTsv(['ad', 'app', 'credential', 'reset', '--id', appId, '--append', '--display-name', `deploy-${new Date().toISOString().slice(0, 10)}`, '--years', '1', '--query', 'password']);
  }
  let objectId = azTsv(['ad', 'sp', 'show', '--id', appId, '--query', 'id']);
  if (!objectId) {
    az(['ad', 'sp', 'create', '--id', appId]);
    objectId = azTsv(['ad', 'sp', 'show', '--id', appId, '--query', 'id']);
  }
  return { displayName, tenantId, clientId: appId, objectId, clientSecret: secret };
}

function deployAzure(options, state) {
  const principal = currentPrincipal();
  if (!options.whatIf) {
    state.servicePrincipal = ensureServicePrincipal(options, state);
    saveState(options.environment, state);
  }
  const parameters = [
    `environmentName=${options.environment}`, `location=${options.location}`, `modelName=${options.model}`,
    `modelVersion=${options.modelVersion}`, `modelCapacity=${options.modelCapacity}`,
    `deployerPrincipalId=${principal.id}`, `deployerPrincipalType=${principal.type}`, `appPrincipalId=${state.servicePrincipal?.objectId ?? ''}`,
  ];
  const base = ['--subscription', options.subscription, '--location', options.location, '--template-file', path.join(root, 'infra', 'main.bicep'), '--parameters', ...parameters];
  if (options.whatIf) {
    step('Azure what-if');
    log('Read-only preview: no Entra application, credentials, role assignments or Fabric items are created.');
    if (!state.servicePrincipal) log('The app role assignment will be included after its service principal is created during an actual deployment.');
    log(az(['deployment', 'sub', 'what-if', '--name', `${options.environment}-foundry`, ...base, '--no-pretty-print', '--query', 'changes[].{change:changeType,resource:resourceId}', '-o', 'table']).stdout);
    return undefined;
  }
  step('Provisioning Azure resources (resource group, Foundry account/project, model deployment, RBAC)');
  const outputs = azJson(['deployment', 'sub', 'create', '--name', `${options.environment}-foundry`, ...base, '--query', 'properties.outputs']);
  const values = Object.fromEntries(Object.entries(outputs).map(([key, entry]) => [key, entry.value]));
  state.azure = { subscription: options.subscription, ...values };
  saveState(options.environment, state);
  log(`Resource group: ${values.resourceGroupName}\nFoundry project endpoint: ${values.projectEndpoint}\nModel deployment: ${values.modelDeploymentName}`);
  return values;
}

// ---------- 2. Foundry agents ----------
function skillCatalog() {
  const directory = path.join(root, 'skills');
  return fs.readdirSync(directory, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => {
    const text = fs.readFileSync(path.join(directory, e.name, 'SKILL.md'), 'utf8');
    return { name: e.name, description: /^description:\s*(.+)$/m.exec(text)?.[1].replace(/^['"]|['"]$/g, '') ?? '' };
  });
}

export function buildAgentDefinitions(modelDeployment) {
  const dir = path.join(root, 'infra', 'agents');
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'agents.json'), 'utf8'));
  const tools = JSON.parse(fs.readFileSync(path.join(dir, 'tools.json'), 'utf8'));
  const catalog = skillCatalog();
  const skillText = `\n\n## Available skills\n${catalog.map((s) => `- \`${s.name}\`: ${s.description}`).join('\n')}\n`;
  const reviewSkill = fs.readFileSync(path.join(root, 'skills', 'semantic-model-review', 'SKILL.md'), 'utf8').replace(/^---[\s\S]*?---\s*/, '');
  const embedded = `\n\n## Skill: semantic-model-review (already loaded)\n${reviewSkill.trim()}\n`;
  return manifest.agents.map((agent) => {
    const usesSkills = agent.toolSets.includes('skills');
    const reviews = agent.toolSets.includes('record');
    const instructions = agent.instructions.map((file) => fs.readFileSync(path.join(dir, file), 'utf8').trim()).join('\n\n') + (usesSkills ? skillText : '') + (reviews ? embedded : '');
    const definition = {
      kind: 'prompt', model: modelDeployment, instructions,
      tools: agent.toolSets.flatMap((set) => tools[set] ?? (() => { throw new Error(`Unknown tool set ${set}`); })()),
      ...(agent.reasoningEffort ?? manifest.reasoningEffort ? { reasoning: { effort: agent.reasoningEffort ?? manifest.reasoningEffort } } : {}),
    };
    return { name: agent.name, description: agent.description, definition, hash: createHash('sha256').update(JSON.stringify(definition)).digest('hex') };
  });
}

async function foundryRequest(method, endpoint, route, body) {
  const response = await fetch(`${endpoint}${route}`, {
    method, headers: { Authorization: `Bearer ${azureToken('https://ai.azure.com')}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(60_000),
  });
  const text = await response.text();
  let json; try { json = JSON.parse(text); } catch { json = text; }
  return { status: response.status, json };
}

async function deployAgents(endpoint, modelDeployment) {
  step('Creating the Foundry agents');
  for (const agent of buildAgentDefinitions(modelDeployment)) {
    const existing = await foundryRequest('GET', endpoint, `/agents/${agent.name}?api-version=v1`);
    const latest = existing.status === 200 ? existing.json?.versions?.latest : undefined;
    if (latest?.metadata?.definition_hash === agent.hash) {
      log(`  ${agent.name}: unchanged (version ${latest.version})`);
      continue;
    }
    const deadline = Date.now() + 6 * 60_000;
    for (; ;) {
      const created = await foundryRequest('POST', endpoint, `/agents/${agent.name}/versions?api-version=v1`, {
        description: agent.description, metadata: { definition_hash: agent.hash, source: 'semantic-model-checklist' }, definition: agent.definition,
      });
      if (created.status < 300) { log(`  ${agent.name}: created version ${created.json?.version}`); break; }
      // Role assignments can take a few minutes to propagate to the Foundry data plane.
      if ((created.status === 401 || created.status === 403) && Date.now() < deadline) {
        log('  waiting for the Azure AI User role assignment to propagate...');
        await sleep(20_000);
        continue;
      }
      throw new Error(`Creating agent ${agent.name} failed (HTTP ${created.status}): ${JSON.stringify(created.json).slice(0, 500)}`);
    }
  }
}

// ---------- 3. Fabric workspace + Rayfin ----------
async function fabric(method, route, body) {
  const response = await fetch(`https://api.fabric.microsoft.com/v1${route}`, {
    method, headers: { Authorization: `Bearer ${azureToken('https://api.fabric.microsoft.com')}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(60_000),
  });
  const text = await response.text();
  let json; try { json = JSON.parse(text); } catch { json = text; }
  return { status: response.status, json };
}

async function ensureWorkspace(options) {
  if (options.workspaceId) return options.workspaceId;
  if (!options.capacityId) throw new Error('Provide --capacity-id (to create a workspace) or --workspace-id.');
  const matches = [];
  let continuation;
  do {
    const list = await fabric('GET', `/workspaces${continuation ? `?continuationToken=${encodeURIComponent(continuation)}` : ''}`);
    if (list.status !== 200 || !Array.isArray(list.json?.value)) throw new Error(`Could not list Fabric workspaces (HTTP ${list.status}).`);
    matches.push(...list.json.value.filter((workspace) => workspace.displayName === options.workspaceName));
    continuation = list.json.continuationToken;
  } while (continuation);
  if (matches.length > 1) throw new Error('More than one workspace has this name. Select the intended target with --workspace-id.');
  const found = matches[0];
  if (found) { log(`Using the existing Fabric workspace "${found.displayName}" (${found.id}).`); return found.id; }
  const created = await fabric('POST', '/workspaces', { displayName: options.workspaceName, capacityId: options.capacityId });
  if (created.status >= 300) throw new Error(`Creating the Fabric workspace failed (HTTP ${created.status}): ${JSON.stringify(created.json).slice(0, 400)}`);
  log(`Created the Fabric workspace "${options.workspaceName}" (${created.json.id}).`);
  return created.json.id;
}

function rayfinCli() {
  if (!fs.existsSync(path.join(appDir, 'node_modules'))) {
    step('Installing the Rayfin app dependencies');
    exec('npm', ['ci', '--no-audit', '--no-fund'], { cwd: appDir, capture: false });
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(appDir, 'node_modules', '@microsoft', 'rayfin-cli', 'package.json'), 'utf8'));
  return path.join(appDir, 'node_modules', '@microsoft', 'rayfin-cli', manifest.bin.rayfin);
}

function rayfinEnv(options) {
  return options.useAzureCliToken ? { RAYFIN_TOKEN: azureToken('https://api.fabric.microsoft.com') } : {};
}

async function deployRayfin(options, state) {
  if (!state.servicePrincipal?.clientSecret) throw new Error('No Foundry service-principal credentials are recorded for this environment. Run the Azure deployment first.');
  const workspaceId = await ensureWorkspace(options);
  const cli = rayfinCli();
  const env = rayfinEnv(options);
  step('Deploying the Rayfin app (UI, database, authentication, functions)');
  exec(process.execPath, [cli, 'up', '--dry-run', '--json', '--workspace-id', workspaceId, '--item-name', 'semantic-model-checklist-foundry'], { cwd: appDir, env });
  const out = exec(process.execPath, [cli, 'up', '--yes', '--json', '--workspace-id', workspaceId, '--item-name', 'semantic-model-checklist-foundry'], { cwd: appDir, env }).stdout;
  const receipt = JSON.parse(out.slice(out.indexOf('{')));
  if (receipt.status !== 'success') throw new Error('Rayfin did not report a successful deployment.');

  // The sign-in redirect URI is the hosting origin, which is only known once the app has been deployed.
  let signIn;
  if (options.skipSignin) log('\nSkipping the user sign-in app (--skip-signin): the USER_AUTH_CLIENT_ID secret is left unchanged.');
  else {
    step('Configuring user sign-in (Microsoft Entra app registration used by the browser)');
    try {
      signIn = await ensureUserSignIn(options, state, receipt.deployment?.hostingUrl);
    } catch (error) {
      throw new Error(`${error instanceof Error ? error.message : error}\nThe Rayfin app is deployed, but the Rayfin secrets were not updated in this run. Fix the problem above and run again (every step is idempotent), or use --skip-signin.`);
    }
  }

  step('Configuring the Rayfin secrets (values are not printed)');
  const secrets = {
    FOUNDRY_PROJECT_ENDPOINT: state.azure.projectEndpoint, FOUNDRY_MODEL_DEPLOYMENT: state.azure.modelDeploymentName,
    FOUNDRY_TENANT_ID: state.servicePrincipal.tenantId, FOUNDRY_CLIENT_ID: state.servicePrincipal.clientId, FOUNDRY_CLIENT_SECRET: state.servicePrincipal.clientSecret,
    ...(signIn ? { USER_AUTH_CLIENT_ID: signIn.clientId } : {}),
  };
  for (const [name, value] of Object.entries(secrets)) {
    exec(process.execPath, [cli, 'secret', 'set', name, '--stdin'], { cwd: appDir, env, input: value });
    log(`  ${name}: set`);
  }
  state.rayfin = { workspaceId, portalUrl: receipt.deployment?.fabricPortalUrl, hostingUrl: receipt.deployment?.hostingUrl };
  saveState(options.environment, state);
  return { ...state.rayfin, signIn };
}

// ---------- 4. Entra: user sign-in (SPA) app registration ----------
// The browser signs each user in with MSAL.js (authorization code + PKCE) and the app then calls Power BI and Fabric with
// that user's own delegated token. The registration is a public client: no secret and no implicit grant. This script never
// grants consent unless asked (--grant-admin-consent): otherwise each user consents on first sign-in, and a tenant administrator
// may approve for everyone.
export const POWER_BI_RESOURCE_APP_ID = '00000009-0000-0000-c000-000000000000';
// Scope ids are never hard-coded: they are resolved from the tenant's Power BI Service principal at deploy time.
export const SIGNIN_SCOPES = ['Workspace.Read.All', 'Item.Read.All', 'SemanticModel.ReadWrite.All', 'Dataset.Read.All', 'Item.ReadWrite.All', 'Dataset.ReadWrite.All'];
export const SIGNIN_LOCAL_REDIRECT_URIS = ['http://localhost:5173', 'http://127.0.0.1:5173'];
// Entra matches a redirect URI on its exact path. The origin itself is where a full-page sign-in returns (the app finishes it there),
// and the frontend's redirect page (REDIRECT_PATH in rayfin-app/packages/frontend/src/auth.ts) is where the hidden silent sign-in
// returns, so each origin is registered as is and with that page.
export const SIGNIN_REDIRECT_PATHS = ['', '/redirect.html'];
const GRAPH_URL = 'https://graph.microsoft.com/v1.0';
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function userSignInDisplayName(options) {
  const name = `${options.servicePrincipal ?? `sp-${options.environment}-rayfin`}-signin`;
  // The name travels through a Windows command line and an OData filter, so keep it to a conservative character set.
  if (!/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,119}$/.test(name)) {
    throw new Error(`The sign-in app name "${name}" (--service-principal plus "-signin") must start with a letter or digit, use only letters, digits, spaces, ".", "_" and "-", and be at most 120 characters. Use another --service-principal name, or --skip-signin.`);
  }
  return name;
}

// The hosted origin (https scheme, host and any non-default port) is all a redirect URI needs; path, query and fragment are dropped.
export function normalizeHostingOrigin(value) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error('Rayfin did not report a hosting URL, so the sign-in redirect URI cannot be derived. Run again once the app is deployed, or use --skip-signin.');
  }
  let url;
  try { url = new URL(value.trim()); } catch { throw new Error('The hosting URL is not a valid absolute URL, so it cannot be used as a sign-in redirect URI.'); }
  if (url.protocol !== 'https:') throw new Error(`The hosting URL must use https (it uses ${url.protocol.slice(0, -1)}); Microsoft Entra only accepts https redirect URIs for a hosted app.`);
  if (url.username || url.password) throw new Error('The hosting URL must not contain credentials.');
  if (!url.hostname || /[*!$'(),;]/.test(url.hostname)) throw new Error('The hosting URL must name one concrete host without wildcards or characters that Microsoft Entra rejects in redirect URIs.');
  return url.origin;
}

// Picks the wanted delegated scopes out of the Power BI Service principal's oauth2PermissionScopes. Every wanted scope must
// exist, be enabled and be user-consentable (type "User"); anything else fails by name instead of being skipped silently.
export function resolveSignInScopes(permissionScopes, wanted = SIGNIN_SCOPES) {
  if (!Array.isArray(permissionScopes)) throw new Error('Microsoft Graph did not return the delegated permission scopes of the Power BI Service principal.');
  const resolved = [];
  const problems = [];
  for (const value of wanted) {
    const matches = permissionScopes.filter((scope) => scope?.value === value);
    const enabled = matches.filter((scope) => scope.isEnabled !== false);
    const userConsentable = enabled.filter((scope) => scope.type === 'User');
    const usable = userConsentable.find((scope) => GUID.test(String(scope.id)));
    if (usable) resolved.push({ value, id: usable.id.toLowerCase() });
    else if (!matches.length) problems.push(`${value} (not offered by the Power BI Service)`);
    else if (!enabled.length) problems.push(`${value} (disabled)`);
    else if (!userConsentable.length) problems.push(`${value} (needs administrator consent: type ${enabled[0].type})`);
    else problems.push(`${value} (has no valid id)`);
  }
  if (problems.length) throw new Error(`The sign-in app needs enabled, user-consentable Power BI delegated scopes, but: ${problems.join('; ')}.`);
  return resolved;
}

// Microsoft Graph application settings for the sign-in app (the caller adds displayName when creating).
export function buildSignInAppPayload(hostingUrl, scopeIds) {
  const origin = normalizeHostingOrigin(hostingUrl);
  if (!Array.isArray(scopeIds) || !scopeIds.length || !scopeIds.every((id) => typeof id === 'string' && GUID.test(id))) {
    throw new Error('At least one Power BI delegated scope id (a GUID) is required to build the sign-in app.');
  }
  return {
    signInAudience: 'AzureADMyOrg',
    isFallbackPublicClient: false,
    spa: { redirectUris: [origin, ...SIGNIN_LOCAL_REDIRECT_URIS].flatMap((base) => SIGNIN_REDIRECT_PATHS.map((suffix) => `${base}${suffix}`)) },
    web: { implicitGrantSettings: { enableAccessTokenIssuance: false, enableIdTokenIssuance: false } },
    requiredResourceAccess: [{
      resourceAppId: POWER_BI_RESOURCE_APP_ID,
      resourceAccess: [...new Set(scopeIds.map((id) => id.toLowerCase()))].map((id) => ({ id, type: 'Scope' })),
    }],
  };
}

const sameSet = (left, right) => {
  const a = [...new Set(left ?? [])].sort();
  const b = [...new Set(right ?? [])].sort();
  return a.length === b.length && a.every((value, index) => value === b[index]);
};
const accessKeys = (resources) => (resources ?? []).flatMap((resource) => {
  const appId = String(resource.resourceAppId).toLowerCase();
  return [`resource:${appId}`, ...(resource.resourceAccess ?? []).map((access) => `${appId}:${access.type}:${String(access.id).toLowerCase()}`)];
});

// The settings of an existing app registration that differ from the desired state (the redirect URI and scope lists are
// set exactly, order ignored), or null when it already matches.
export function planSignInAppUpdate(app, desired) {
  const patch = {};
  if (app.signInAudience !== desired.signInAudience) patch.signInAudience = desired.signInAudience;
  if ((app.isFallbackPublicClient ?? false) !== desired.isFallbackPublicClient) patch.isFallbackPublicClient = desired.isFallbackPublicClient;
  if (!sameSet(app.spa?.redirectUris, desired.spa.redirectUris)) patch.spa = { redirectUris: desired.spa.redirectUris };
  const implicit = app.web?.implicitGrantSettings;
  if (implicit?.enableAccessTokenIssuance || implicit?.enableIdTokenIssuance) patch.web = { implicitGrantSettings: desired.web.implicitGrantSettings };
  if (!sameSet(accessKeys(app.requiredResourceAccess), accessKeys(desired.requiredResourceAccess))) patch.requiredResourceAccess = desired.requiredResourceAccess;
  return Object.keys(patch).length ? patch : null;
}

export function adminConsentUrl(tenantId, clientId) {
  return `https://login.microsoftonline.com/${encodeURIComponent(tenantId)}/adminconsent?client_id=${encodeURIComponent(clientId)}`;
}

export function signInInstructions({ displayName, clientId, tenantId, consentInPlace = false }) {
  return [
    '\nUser sign-in',
    `  Sign-in app: ${displayName} (client id ${clientId}; client ids are not secret)`,
    ...(consentInPlace
      ? ['  Tenant-wide consent is in place: users are not asked to consent, and the app signs them in silently with the Fabric account they already use.']
      : [
        '  Until a tenant administrator consents, each user is sent to Microsoft to approve the delegated Power BI permissions the first time they sign in with Microsoft.',
        '  A tenant administrator can approve once for everyone (or rerun this script with --grant-admin-consent):',
        `    ${adminConsentUrl(tenantId, clientId)}`,
      ]),
    '  The app now requires each user to sign in with Microsoft.',
  ];
}

// Microsoft Graph v1.0 through `az rest`; returns the parsed JSON body (null for an empty response).
function graphRequest(method, route, body) {
  const args = ['rest', '--method', method, '--url', `${GRAPH_URL}${route}`];
  if (body !== undefined) args.push('--headers', 'Content-Type=application/json', '--body', JSON.stringify(body));
  return azJson(args);
}

// Creates the enterprise application (service principal) so consent can be given; returns false when it already existed.
async function ensureSignInServicePrincipal(graph, clientId, say, wait) {
  const present = () => (graph('GET', `/servicePrincipals?$filter=appId eq ${odataString(clientId)}&$select=id,appId`)?.value ?? []).length > 0;
  if (present()) return false;
  for (let attempt = 1; ; attempt++) {
    try {
      graph('POST', '/servicePrincipals', { appId: clientId });
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/already exists|MultipleObjectsWithSameKeyValue/i.test(message)) return false;
      // A just-created app registration can take a few seconds to replicate before its service principal can be created.
      if (attempt >= 8 || !/does not reference a valid application object|ResourceNotFound|does not exist/i.test(message)) throw error;
      say('  waiting for the new app registration to replicate...');
      await wait(5_000);
    }
  }
}

// Tenant-wide (AllPrincipals) delegated consent: one oauth2PermissionGrant from the sign-in app to the Power BI Service. It only
// pre-approves the listed scopes; every user still gets just their own access. Idempotent: an existing grant is widened, never narrowed.
function consentTarget(graph, clientAppId) {
  const servicePrincipal = (appId) => graph('GET', `/servicePrincipals?$filter=appId eq ${odataString(appId)}&$select=id`)?.value?.[0]?.id;
  const clientId = servicePrincipal(clientAppId);
  const resourceId = servicePrincipal(POWER_BI_RESOURCE_APP_ID);
  if (!GUID.test(String(clientId)) || !GUID.test(String(resourceId))) throw new Error('Could not find the enterprise applications needed to grant consent. Run the step again in a minute.');
  const grants = graph('GET', `/oauth2PermissionGrants?$filter=clientId eq '${clientId}' and resourceId eq '${resourceId}'`)?.value ?? [];
  return { clientId, resourceId, grants };
}

export function grantTenantConsent(graph, clientAppId, scopeValues, say = log) {
  const { clientId, resourceId, grants } = consentTarget(graph, clientAppId);
  const existing = grants.find((grant) => grant.consentType === 'AllPrincipals');
  const wanted = new Set(scopeValues);
  if (existing) {
    const merged = new Set([...String(existing.scope ?? '').split(/\s+/).filter(Boolean), ...wanted]);
    if (merged.size === String(existing.scope ?? '').split(/\s+/).filter(Boolean).length) return 'already in place';
    graph('PATCH', `/oauth2PermissionGrants/${existing.id}`, { scope: [...merged].join(' ') });
    say('  Existing tenant-wide grant widened to include the sign-in scopes.');
    return 'updated';
  }
  graph('POST', '/oauth2PermissionGrants', { clientId, consentType: 'AllPrincipals', resourceId, scope: [...wanted].join(' ') });
  return 'granted';
}

// Read-only: whether tenant-wide consent already covers every wanted scope, so a rerun can say so instead of asking for it again.
// Any failure (for example a caller who may not read grants) means "unknown", which must never stop a deployment.
export function tenantConsentInPlace(graph, clientAppId, scopeValues) {
  try {
    const covered = new Set(consentTarget(graph, clientAppId).grants
      .filter((grant) => grant.consentType === 'AllPrincipals')
      .flatMap((grant) => String(grant.scope ?? '').split(/\s+/).filter(Boolean)));
    return scopeValues.every((scope) => covered.has(scope));
  } catch {
    return false;
  }
}

// Idempotent: reuses the app recorded in state (or found by its exact name), patches only what drifted and never writes
// a secret. It grants consent only with --grant-admin-consent. deps replaces the Graph transport, state persistence, logging and waiting (tests).
export async function ensureUserSignIn(options, state, hostingUrl, deps = {}) {
  const graph = deps.graph ?? graphRequest;
  const save = deps.save ?? ((current) => saveState(options.environment, current));
  const say = deps.log ?? log;
  const wait = deps.sleep ?? sleep;
  const displayName = userSignInDisplayName(options);
  const tenantId = state.servicePrincipal?.tenantId;
  if (!tenantId) throw new Error('No tenant id is recorded for this environment. Run the Azure deployment first.');
  normalizeHostingOrigin(hostingUrl);

  // Resolve the scope ids before anything is created: if the tenant cannot offer them, nothing is written.
  let powerBi;
  try {
    powerBi = graph('GET', `/servicePrincipals(appId='${POWER_BI_RESOURCE_APP_ID}')?$select=oauth2PermissionScopes`);
  } catch (error) {
    throw new Error(`Could not read the Power BI Service principal (${POWER_BI_RESOURCE_APP_ID}) from Microsoft Graph, so its delegated scopes cannot be resolved.\n${error instanceof Error ? error.message : error}`);
  }
  const scopes = resolveSignInScopes(powerBi?.oauth2PermissionScopes);
  const desired = buildSignInAppPayload(hostingUrl, scopes.map((scope) => scope.id));

  const applications = (filter) => graph('GET', `/applications?$filter=${filter}&$select=id,appId,displayName,signInAudience,isFallbackPublicClient,spa,web,requiredResourceAccess,passwordCredentials`)?.value ?? [];
  let app;
  const recorded = state.userSignIn?.clientId;
  if (typeof recorded === 'string' && GUID.test(recorded)) {
    app = applications(`appId eq ${odataString(recorded)}`)[0];
    if (!app) say(`The recorded sign-in app ${recorded} no longer exists; looking for "${displayName}" by name instead.`);
  }
  if (!app) {
    const matches = applications(`displayName eq ${odataString(displayName)}`);
    if (matches.length > 1) {
      throw new Error(`${matches.length} app registrations are named "${displayName}" (client ids: ${matches.map((match) => match.appId).join(', ')}). Delete the duplicates in the Microsoft Entra admin center or choose another --service-principal name, then run again.`);
    }
    app = matches[0];
  }

  let action = 'already up to date';
  const verified = (candidate) => {
    if (!GUID.test(String(candidate?.id)) || !GUID.test(String(candidate?.appId))) throw new Error('Microsoft Graph did not return valid ids for the sign-in app registration.');
    return candidate;
  };
  if (!app) {
    app = verified(graph('POST', '/applications', { displayName, ...desired }));
    action = 'created';
  } else {
    verified(app);
    const patch = planSignInAppUpdate(app, desired);
    if (patch) {
      graph('PATCH', `/applications/${app.id}`, patch);
      action = `updated (${Object.keys(patch).join(', ')})`;
    }
    if (app.passwordCredentials?.length) say('  WARNING: this app registration has client secrets. The browser sign-in flow does not use one; consider removing them in the Microsoft Entra admin center.');
  }

  const record = { clientId: app.appId, objectId: app.id, displayName: app.displayName ?? displayName, redirectUris: desired.spa.redirectUris, scopes: scopes.map((scope) => scope.value) };
  state.userSignIn = record;
  save(state);

  const servicePrincipalCreated = await ensureSignInServicePrincipal(graph, record.clientId, say, wait);
  say(`User sign-in app "${record.displayName}" (client id ${record.clientId}): ${action}${servicePrincipalCreated ? '; enterprise application created' : ''}.`);
  say(`  SPA redirect URIs: ${record.redirectUris.join(', ')}`);
  say(`  Delegated Power BI scopes: ${record.scopes.join(', ')}`);
  say('  No client secret or implicit grant is configured.');
  let consentInPlace = false;
  if (options.grantAdminConsent) {
    const outcome = grantTenantConsent(graph, record.clientId, record.scopes, say);
    consentInPlace = true;
    say(`  Tenant-wide consent ${outcome}: users are no longer asked to consent, and the app signs them in silently.`);
  } else if (tenantConsentInPlace(graph, record.clientId, record.scopes)) {
    consentInPlace = true;
    say('  Tenant-wide consent is already in place for these scopes (nothing was changed): users are not asked to consent, and the app signs them in silently.');
  } else {
    say('  No admin consent was granted. Until someone consents, the app cannot sign users in silently: each user is sent to Microsoft to approve it the first time (inside Fabric, the app asks them to open it in its own tab).');
    say('  To remove that prompt for everyone, rerun with --grant-admin-consent, or have a tenant administrator approve once:');
    say(`    ${adminConsentUrl(tenantId, record.clientId)}`);
  }
  return { ...record, tenantId, action, consentInPlace };
}

// ---------- main ----------
async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help || !options.subscription) { console.log(HELP); process.exitCode = options.help ? 0 : 1; return; }
  if (!/^[a-z0-9]{3,20}$/.test(options.environment)) throw new Error('--environment must be 3-20 lowercase letters or digits.');
  if (options.whatIf && options.skipAzure) throw new Error('--what-if cannot be combined with --skip-azure; it previews Azure only and never deploys Rayfin.');
  // Fail before any cloud call if the sign-in app name could not be used later.
  if (!options.whatIf && !options.skipRayfin && !options.skipSignin) userSignInDisplayName(options);
  const state = loadState(options.environment);
  if (state.azure?.subscription && state.azure.subscription !== options.subscription) {
    throw new Error('This environment belongs to a different subscription. Choose another --environment rather than overwriting its deployment state.');
  }
  azTsv(['account', 'show', '--query', 'id']);
  exec('az', ['account', 'set', '--subscription', options.subscription]);

  if (!options.skipAzure) {
    const outputs = deployAzure(options, state);
    if (options.whatIf) process.exit(0);
    if (!outputs) process.exit(1);
  }
  if (!state.azure) throw new Error('No Azure deployment recorded for this environment. Run without --skip-azure first.');
  if (!options.skipAgents) {
    step('Deploying versioned native Skills, authenticated MCP and Microsoft Copilot harness agents');
    exec(process.execPath, [
      path.join(root, 'scripts', 'deploy-native-foundry.mjs'), '--environment', options.environment,
      ...(options.azdPath ? ['--azd', options.azdPath] : []),
    ], { capture: false });
    state.native = loadState(options.environment).native;
  }
  if (!options.skipRayfin) {
    const result = await deployRayfin(options, state);
    log(`\nDone. Open the app in Fabric:\n${result.portalUrl}`);
    if (result.signIn) for (const line of signInInstructions(result.signIn)) log(line);
  } else {
    if (!options.skipSignin) log('\nWARNING: the user sign-in app registration was skipped because the Rayfin deployment was skipped; its redirect URI is the hosting origin, which is only known after "rayfin up". Run again without --skip-rayfin to configure it.');
    log('\nDone (Rayfin deployment skipped).');
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error(error instanceof Error ? error.message : 'Deployment failed.'); process.exitCode = 1; });
}

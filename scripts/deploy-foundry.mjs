#!/usr/bin/env node
// End-to-end deployment of the Foundry-backed Semantic Model Checklist on Rayfin:
//   1. Azure: resource group, Microsoft Foundry account + project + model deployment (infra/main.bicep)
//   2. Entra: service principal the Rayfin function uses to call the Foundry agents
//   3. Foundry: the five checklist agents (instructions + skills catalog + tool schemas)
//   4. Fabric: workspace on your capacity, then the Rayfin app (UI, database, functions)
//   5. Rayfin secrets: Foundry endpoint, deployment name and service principal (never printed)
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
  --service-principal <name> Entra app registration name (default "sp-<environment>-rayfin").
  --skip-azure | --skip-agents | --skip-rayfin   Skip a phase.
  --use-azure-cli-token      Authenticate the Rayfin CLI with your Azure CLI sign-in (CI or cache problems).
  --what-if                  Preview the Azure deployment only.
`;

export function parseArgs(argv) {
  const options = { environment: 'smchecklist', location: 'swedencentral', model: 'gpt-5.4', modelVersion: '2026-03-05', modelCapacity: '500', workspaceName: 'Semantic Model Checklist' };
  const flags = new Set(['skip-azure', 'skip-agents', 'skip-rayfin', 'use-azure-cli-token', 'what-if', 'help']);
  const values = new Set(['subscription', 'capacity-id', 'workspace-id', 'workspace-name', 'environment', 'location', 'model', 'model-version', 'model-capacity', 'service-principal']);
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

const quote = (value) => (/[\s"&|<>^]/.test(value) ? `"${value.replace(/"/g, '\\"')}"` : value);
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

function ensureServicePrincipal(options, state) {
  const displayName = options.servicePrincipal ?? `sp-${options.environment}-rayfin`;
  const tenantId = azTsv(['account', 'show', '--query', 'tenantId']);
  let appId = azTsv(['ad', 'app', 'list', '--display-name', displayName, '--query', '[0].appId']);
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

  step('Configuring the Rayfin secrets (values are not printed)');
  const secrets = {
    FOUNDRY_PROJECT_ENDPOINT: state.azure.projectEndpoint, FOUNDRY_MODEL_DEPLOYMENT: state.azure.modelDeploymentName,
    FOUNDRY_TENANT_ID: state.servicePrincipal.tenantId, FOUNDRY_CLIENT_ID: state.servicePrincipal.clientId, FOUNDRY_CLIENT_SECRET: state.servicePrincipal.clientSecret,
  };
  for (const [name, value] of Object.entries(secrets)) {
    exec(process.execPath, [cli, 'secret', 'set', name, '--stdin'], { cwd: appDir, env, input: value });
    log(`  ${name}: set`);
  }
  state.rayfin = { workspaceId, portalUrl: receipt.deployment?.fabricPortalUrl, hostingUrl: receipt.deployment?.hostingUrl };
  saveState(options.environment, state);
  return state.rayfin;
}

// ---------- main ----------
async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help || !options.subscription) { console.log(HELP); process.exitCode = options.help ? 0 : 1; return; }
  if (!/^[a-z0-9]{3,20}$/.test(options.environment)) throw new Error('--environment must be 3-20 lowercase letters or digits.');
  if (options.whatIf && options.skipAzure) throw new Error('--what-if cannot be combined with --skip-azure; it previews Azure only and never deploys Rayfin.');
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
  if (!options.skipAgents) await deployAgents(state.azure.projectEndpoint, state.azure.modelDeploymentName);
  if (!options.skipRayfin) {
    const result = await deployRayfin(options, state);
    log(`\nDone. Open the app in Fabric:\n${result.portalUrl}`);
  } else {
    log('\nDone (Rayfin deployment skipped).');
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error(error instanceof Error ? error.message : 'Deployment failed.'); process.exitCode = 1; });
}

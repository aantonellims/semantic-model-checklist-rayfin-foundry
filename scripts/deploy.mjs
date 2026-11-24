#!/usr/bin/env node
// End-to-end deployment of the Foundry-backed Semantic Model Checklist on Rayfin, in two steps that can be run on their own or together:
//
//   Step 1, scripts/provision.mjs: everything outside Fabric
//     0. Preflight: tools, sign-ins and quota are checked before anything is created (scripts/preflight.mjs)
//     1. Azure: resource group, Microsoft Foundry account + project + model deployment (infra/main.bicep)
//     2. Entra: service principal the Rayfin function uses to call the Foundry agents
//     3. Foundry: versioned native Skills, authenticated MCP and the Copilot-harness agents that infra/foundry-native/agents.json lists (scripts/deploy-agents.mjs)
//   Step 2, scripts/deploy-rayfin.mjs: the Fabric app, created and deployed with the Rayfin CLI
//     4. Fabric: workspace on your capacity, then `rayfin up` creates and deploys the app (UI, database, functions)
//     5. Entra: user sign-in (SPA) app registration for the deployed origin, so each user signs in with their own identity
//     6. Rayfin secrets: Foundry endpoint, deployment name, service principal and sign-in client id (never printed), and MODEL_WRITES, whether the Improve page may write to a model (--model-writes)
//   scripts/deploy.mjs (this file, run directly) does both steps in order.
//
// This file holds the implementation of all three; provision.mjs and deploy-rayfin.mjs only call runDeployment with their phase.
// Every step is idempotent: run it again to update.
import fs from 'node:fs';
import path from 'node:path';
import { activeTenant, az, azJson, azTsv, azureToken, ensureTenant, exec, explainFailure, fabric, GUID, isMain, loadState, log, odataString, recordedEnvironments, root, saveState, sleep, step, withAttempts } from './lib/cli.mjs';
import { nameProblems } from './lib/names.mjs';
import { DEFAULT_CAPACITY, DEFAULT_MODEL, FALLBACK_MODEL, MIN_CAPACITY, MODEL_VERSIONS, REASONING_EFFORTS, UNASKED_REASONING_EFFORT, deploymentNameFor, movesToAnotherDeployment, reasoningProblem, versionOf } from './lib/model.mjs';
import { askChoice, canAsk } from './lib/prompt.mjs';
import { describeCapacity, eligibleCapacities, findCapacityByName, formatChecks, listCapacities, ownsResourceGroup, pickCapacity, runPreflight } from './preflight.mjs';

const appDir = path.join(root, 'rayfin-app');
export const DEFAULT_ITEM_NAME = 'semantic-model-checklist-foundry';
export const DEFAULT_ENVIRONMENT = 'smchecklist';
// The MODEL_WRITES secret: whether the Improve page of the app may write approved changes to a semantic model. Only the exact word "enabled" turns it on.
export const MODEL_WRITES_VALUES = ['enabled', 'disabled'];
export const DEFAULT_MODEL_WRITES = 'disabled';
// Why a value of --model-writes cannot be used, or undefined when it can. The parser of this script and scripts/acceptance.mjs, which passes the option on, ask it.
export const modelWritesProblem = (value) => (MODEL_WRITES_VALUES.includes(value) ? undefined : `--model-writes must be "enabled" or "disabled" (it was "${String(value).slice(0, 40)}").`);

// "all" is deploy.mjs, "provision" is step 1 (provision.mjs), "rayfin" is step 2 (deploy-rayfin.mjs).
export const PHASES = {
  all: { script: 'deploy.mjs' },
  provision: { script: 'provision.mjs' },
  rayfin: { script: 'deploy-rayfin.mjs' },
};

// Options that belong to one step only. Each step refuses the other's and says which script takes it; deploy.mjs accepts both.
export const STEP_ONE_OPTIONS = ['location', 'model', 'model-version', 'model-capacity', 'reasoning-effort', 'model-deployment', 'resource-group', 'foundry-name', 'foundry-project', 'service-principal', 'azd-path', 'skip-azure', 'skip-agents', 'what-if'];
export const STEP_TWO_OPTIONS = ['capacity-id', 'capacity-name', 'workspace-id', 'workspace-name', 'item-name', 'model-writes', 'skip-signin', 'skip-smoke', 'grant-admin-consent', 'rayfin-login', 'use-azure-cli-token'];

const OPTION_HELP = {
  subscription: ['--subscription <id>', 'Azure subscription that will host the Foundry resources.'],
  'subscription-step-two': ['--subscription <id>', 'Azure subscription of step 1. It is read from the recorded state; give it only to have it checked.'],
  'capacity-id': ['--capacity-id <guid>', 'Fabric capacity (F2+/trial), by id, on which a new workspace is created.'],
  'capacity-name': ['--capacity-name <name>', 'Fabric capacity, by its name (any letter case), instead of --capacity-id.'],
  'workspace-id': ['--workspace-id <guid>', 'Deploy into an existing Fabric workspace instead of creating one.'],
  'workspace-name': ['--workspace-name <name>', 'Name of the workspace to create/reuse (default "Semantic Model Checklist").'],
  'item-name': ['--item-name <name>', `Name of the Rayfin app item in the workspace (default "${DEFAULT_ITEM_NAME}", or the one recorded for the environment).`],
  'model-writes': ['--model-writes <enabled|disabled>', 'Whether the Improve page may write approved changes to a semantic model, after a backup (the MODEL_WRITES secret).\n"disabled" still lets it propose changes and export them for your own pipeline. Default: what the\nenvironment already has, else "disabled". Turn it on for a development or demonstration environment.'],
  environment: ['--environment <name>', 'Resource name prefix, 3-20 lowercase letters/digits (default "smchecklist"). One environment per Fabric workspace.'],
  location: ['--location <region>', 'Azure region (default "swedencentral").'],
  model: ['--model <name>', `Model to deploy (default "${DEFAULT_MODEL}"; "${FALLBACK_MODEL}" is the older one to use when the default has no quota). The versions of the models\nthe README names are known; another model needs --model-version <version>. --model-capacity sets the quota of the deployment in thousand\ntokens per minute (default ${DEFAULT_CAPACITY}, or what is free when that is less, ${MIN_CAPACITY} at least).`],
  'model-deployment': ['--model-deployment <name>', 'Name of the model deployment the agents use (default "checklist-<model>", for example "checklist-gpt-61-terra").'],
  'reasoning-effort': ['--reasoning-effort <level>', `How much the model thinks before it answers: ${REASONING_EFFORTS.join(', ')}. The default is "${UNASKED_REASONING_EFFORT}", which leaves it to the model\n(the effort every validation ran with). "low" is an option that makes a review about 40 % quicker and 20 % cheaper on the demo models and that may be\nmore lenient on the checks that call for judgement (docs/deployment.md, "Which model and which effort"). The level is written into all eight agents (a model that\ncannot use it with the agents, gpt-6.2-sol for one, is found out by the first agent's answer and the run stops), and a rerun without the option keeps the level that is deployed.`],
  'resource-group': ['--resource-group <name>', 'Azure resource group to create (default "rg-<environment>-foundry"). Teardown deletes all of it, so it must be one only this deployment uses.'],
  'foundry-name': ['--foundry-name <name>', 'Microsoft Foundry account (default "aif-<environment>-<suffix>"). It starts the endpoint address, so it must be unique across Azure.'],
  'foundry-project': ['--foundry-project <name>', 'Microsoft Foundry project (default "<environment>-project").'],
  'service-principal': ['--service-principal <name>', 'Entra app registration name (default "sp-<environment>-rayfin", or the one recorded); the sign-in app is "<name>-signin".'],
  'azd-path': ['--azd-path <path>', 'azd executable (1.37+), if the one on PATH is older.'],
  'skip-azure': ['--skip-azure', 'Skip the Azure resources and the Entra service principal.'],
  'skip-agents': ['--skip-agents', 'Skip the Foundry Skills, MCP connection and agents.'],
  'skip-rayfin': ['--skip-rayfin', 'Skip step 2: the Fabric app and what follows it. The sign-in registration is skipped too, with a warning,\nbecause its redirect URI is the hosting origin, which is only known once the app is deployed.'],
  'skip-signin': ['--skip-signin', 'Skip the user sign-in app registration (Entra SPA app + the USER_AUTH_CLIENT_ID secret).'],
  'skip-smoke': ['--skip-smoke', 'Do not check the deployed app at the end (node scripts/smoke.mjs runs on its own, too).'],
  'grant-admin-consent': ['--grant-admin-consent', 'Opt in: approve the sign-in app\'s delegated Power BI scopes once for the whole tenant, so no user is\never shown a Microsoft consent prompt and the app signs users in silently. Needs a Global Administrator,\nPrivileged Role Administrator or Cloud Application Administrator. Never done unless you pass this flag.'],
  'rayfin-login': ['--rayfin-login', 'Use your own "rayfin login" session instead of authenticating the Rayfin CLI with your Azure CLI sign-in.'],
  'skip-preflight': ['--skip-preflight', 'Do not run the prerequisite checks first (npm run preflight runs them on their own).'],
  'what-if': ['--what-if', 'Preview the Azure deployment only.'],
};

const HELP_LAYOUT = {
  all: {
    usage: 'Usage: node scripts/deploy.mjs --subscription <id> [--capacity-name <name> | --capacity-id <guid> | --workspace-id <guid>] [options]\n       npm run deploy -- --subscription <id> [options]',
    about: 'Both steps in order: step 1 (scripts/provision.mjs: Azure, Microsoft Entra, Microsoft Foundry), then step 2\n(scripts/deploy-rayfin.mjs: the Fabric app, created and deployed with the Rayfin CLI). Each step can also be run on its own.',
    sections: [
      ['Required', ['subscription']],
      ['Fabric target (one of; with none, the only active Fabric capacity you can use is picked, and with several a terminal asks which)', ['capacity-id', 'capacity-name', 'workspace-id']],
      ['Options', ['workspace-name', 'item-name', 'model-writes', 'environment', 'location', 'model', 'reasoning-effort', 'model-deployment', 'resource-group', 'foundry-name', 'foundry-project', 'service-principal', 'azd-path', 'skip-azure', 'skip-agents', 'skip-rayfin', 'skip-signin', 'skip-smoke', 'grant-admin-consent', 'rayfin-login', 'skip-preflight', 'what-if']],
    ],
  },
  provision: {
    usage: 'Usage: node scripts/provision.mjs --subscription <id> [options]\n       npm run provision -- --subscription <id> [options]',
    about: 'Step 1 of 2. Provisions everything outside Fabric: the Azure resource group with the Microsoft Foundry account, project and model\ndeployment, the Microsoft Entra service principal, and the Foundry Skills, Power BI MCP connection and the Copilot-harness agents\n(infra/foundry-native/agents.json lists them). It records what step 2 needs in infra/.deployment/<environment>/state.json.\nStep 2 (scripts/deploy-rayfin.mjs) then creates and deploys the Fabric app.',
    sections: [
      ['Required', ['subscription']],
      ['Options', ['environment', 'location', 'model', 'reasoning-effort', 'model-deployment', 'resource-group', 'foundry-name', 'foundry-project', 'service-principal', 'azd-path', 'skip-azure', 'skip-agents', 'skip-preflight', 'what-if']],
    ],
  },
  rayfin: {
    usage: 'Usage: node scripts/deploy-rayfin.mjs [--environment <name>] [--capacity-name <name> | --capacity-id <guid> | --workspace-id <guid>] [options]\n       npm run deploy:rayfin -- [options]',
    about: 'Step 2 of 2. Creates and deploys the Fabric app with the Rayfin CLI (rayfin up): workspace, protected UI, database, authentication and\nfunctions. Then it registers the app\'s Microsoft sign-in and sets the Rayfin secrets (Foundry endpoint, model deployment, service\nprincipal, sign-in client id, and whether the Improve page may write to a model) from what step 1 (scripts/provision.mjs) recorded in\ninfra/.deployment/<environment>/state.json, so use the same --environment as in step 1.',
    sections: [
      ['Fabric target (one of; with none, the workspace recorded for the environment, or else the only active capacity you can use, and with several a terminal asks which)', ['capacity-id', 'capacity-name', 'workspace-id']],
      ['Options', ['environment', 'subscription-step-two', 'workspace-name', 'item-name', 'model-writes', 'skip-signin', 'skip-smoke', 'grant-admin-consent', 'rayfin-login', 'skip-preflight']],
    ],
  },
};

export function helpText(phase = 'all') {
  const layout = HELP_LAYOUT[phase];
  const width = 27;
  const sections = layout.sections.map(([title, keys]) => `${title}\n${keys.map((key) => {
    const [name, text] = OPTION_HELP[key];
    const indent = (line) => `${' '.repeat(width + 2)}${line}`;
    // A name that does not fit in its column has the line to itself, and its text follows on the next lines.
    if (name.length >= width) return [`  ${name}`, ...text.split('\n').map(indent)].join('\n');
    const [first, ...more] = text.split('\n');
    return [`  ${name.padEnd(width - 1)} ${first}`, ...more.map(indent)].join('\n');
  }).join('\n')}`);
  return `${layout.usage}\n\n${layout.about}\n\n${sections.join('\n\n')}\n`;
}

// What the step does with an option that belongs to the other step.
function refuseOtherStep(key, phase) {
  const script = PHASES[phase].script;
  if (key === 'skip-rayfin' && phase !== 'all') throw new Error(`--skip-rayfin is not an option of scripts/${script}; it only exists on scripts/deploy.mjs, which runs both steps.`);
  if (phase === 'provision' && STEP_TWO_OPTIONS.includes(key)) throw new Error(`--${key} is not an option of scripts/provision.mjs (step 1): it belongs to step 2, scripts/deploy-rayfin.mjs. scripts/deploy.mjs takes both.`);
  if (phase === 'rayfin' && STEP_ONE_OPTIONS.includes(key)) throw new Error(`--${key} is not an option of scripts/deploy-rayfin.mjs (step 2): it belongs to step 1, scripts/provision.mjs. scripts/deploy.mjs takes both.`);
}

export function parseArgs(argv, phase = 'all') {
  // modelCapacityAuto: no --model-capacity was given, so the default is only what is asked for first; the prerequisite checks may lower it to the quota that is free.
  const options = { environment: DEFAULT_ENVIRONMENT, location: 'swedencentral', model: DEFAULT_MODEL, modelCapacity: String(DEFAULT_CAPACITY), modelCapacityAuto: true, workspaceName: 'Semantic Model Checklist' };
  // --use-azure-cli-token is accepted because it was the way to ask for what is now the default.
  const flags = new Set(['skip-azure', 'skip-agents', 'skip-rayfin', 'skip-signin', 'skip-smoke', 'skip-preflight', 'grant-admin-consent', 'rayfin-login', 'use-azure-cli-token', 'what-if', 'help']);
  const values = new Set(['subscription', 'capacity-id', 'capacity-name', 'workspace-id', 'workspace-name', 'item-name', 'model-writes', 'environment', 'location', 'model', 'model-version', 'model-capacity', 'reasoning-effort', 'model-deployment', 'resource-group', 'foundry-name', 'foundry-project', 'service-principal', 'azd-path']);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) throw new Error(`Unexpected argument: ${arg}`);
    const key = arg.slice(2);
    const camel = key.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    if (flags.has(key)) { refuseOtherStep(key, phase); options[camel] = true; }
    else {
      if (!values.has(key)) throw new Error(`Unknown option: ${arg}`);
      refuseOtherStep(key, phase);
      const value = argv[++i];
      if (value === undefined || value.startsWith('--')) throw new Error(`Missing value for ${arg}`);
      // The value of a switch that lets the app write to a model is never guessed at: anything but the two words is refused before any work is done.
      const problem = key === 'model-writes' ? modelWritesProblem(value) : key === 'reasoning-effort' ? reasoningProblem(value) : undefined;
      if (problem) throw new Error(problem);
      if (key === 'model-capacity') options.modelCapacityAuto = false;
      options[camel] = value;
    }
  }
  // --model alone is enough for the models whose version is known; whether another model was given its version is checked by runDeployment, before any cloud call.
  options.modelVersion ??= versionOf(options.model);
  return options;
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

// The Azure resources whose names an option can choose: [option, the name step 1 records for it, what it is]. A resource group, Foundry account or project cannot be
// renamed, so it is never changed in place.
const RESOURCE_NAMES = [
  ['resourceGroup', 'resourceGroupName', 'resource group'],
  ['foundryName', 'accountName', 'Foundry account'],
  ['foundryProject', 'projectName', 'Foundry project'],
];
const flagFor = (key) => `--${key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`;

// A name chosen on the first run is kept on every later run, and another name for the same environment is refused: it would build a second set of resources beside
// the first. With no option nothing is recorded or applied, and the template names everything from the environment, as before.
export function applyRecordedNames(options, state) {
  const azure = state.azure ?? {};
  for (const [key, recordedKey, label] of RESOURCE_NAMES) {
    if (options[key] === undefined) options[key] = azure.chosen?.[key];
    else if (azure[recordedKey] && azure[recordedKey] !== options[key]) {
      throw new Error(`The environment "${options.environment}" already has the ${label} "${azure[recordedKey]}", so ${flagFor(key)} ${options[key]} would build a second set beside it. Use another --environment, or remove this one first: node scripts/teardown.mjs --environment ${options.environment}`);
    }
  }
  options.modelDeployment ??= azure.chosen?.modelDeployment;
}

// The names that were chosen with an option, to be kept for the reruns.
export const chosenNames = (options) => Object.fromEntries(['resourceGroup', 'foundryName', 'foundryProject', 'modelDeployment'].filter((key) => options[key] !== undefined).map((key) => [key, options[key]]));

// What scripts/deploy-agents.mjs is given: the environment, and the choices of this run that it could not take from the state step 1 recorded. The reasoning effort is only passed
// when it was asked for: without it the agents keep the effort they have.
export const agentArguments = (options) => [
  '--environment', options.environment,
  ...(options.azdPath ? ['--azd', options.azdPath] : []),
  ...(options.reasoningEffort ? ['--reasoning-effort', options.reasoningEffort] : []),
];

// A rerun keeps the capacity that is deployed (it may have been lowered to the quota that was free), unless --model-capacity says another, or the run adds another model.
export const rememberedCapacity = (options, state) => (options.modelCapacityAuto && state.azure?.modelCapacity && !movesToAnotherDeployment(options, state) ? String(state.azure.modelCapacity) : options.modelCapacity);

// When less quota is free than the default asks for, the prerequisite checks say what the deployment is made with (and the check above the call says so); never more than that.
export const fittedCapacity = (options, checks) => {
  const fitted = checks.find((entry) => entry.id === 'quota' && entry.capacity);
  return options.modelCapacityAuto && fitted ? String(fitted.capacity) : options.modelCapacity;
};

// What step 1 records about the Azure deployment: its outputs, the capacity that was deployed and the names that were chosen.
export const azureRecord = (options, values) => {
  const chosen = chosenNames(options);
  return { subscription: options.subscription, ...values, modelCapacity: Number(options.modelCapacity), ...(Object.keys(chosen).length ? { chosen } : {}) };
};

// What infra/main.bicep is given. A name is only passed when one was chosen; the template makes the others from the environment name.
export function azureParameters(options, principal, appPrincipalId = '') {
  return [
    `environmentName=${options.environment}`, `location=${options.location}`, `modelName=${options.model}`,
    `modelVersion=${options.modelVersion}`, `modelCapacity=${options.modelCapacity}`,
    `deployerPrincipalId=${principal.id}`, `deployerPrincipalType=${principal.type}`, `appPrincipalId=${appPrincipalId}`,
    ...(options.resourceGroup ? [`resourceGroupName=${options.resourceGroup}`] : []),
    ...(options.foundryName ? [`accountName=${options.foundryName}`] : []),
    ...(options.foundryProject ? [`projectName=${options.foundryProject}`] : []),
    ...(options.modelDeployment ? [`modelDeploymentName=${options.modelDeployment}`] : []),
  ];
}

// A resource group that was chosen must be one this deployment owns. The template tags the group it deploys to, replacing the tags the group had, and teardown deletes a
// group that carries those tags, with everything in it, so a group that belongs to someone else must never get that far. This holds when the preflight was skipped, and a
// lookup that fails stops the deployment instead of letting it through. Without --resource-group the group is made from the environment name and nothing is looked up.
export function ensureOwnResourceGroup(options, run = (args) => az(args, { allowFailure: true })) {
  const name = options.resourceGroup;
  if (!name) return;
  const reason = (result) => String(result.stderr || result.error?.message || '').replace(/\r/g, '').split('\n').find((line) => line.trim() && !/^WARNING/.test(line)) ?? `exit ${result.status}`;
  const exists = run(['group', 'exists', '--name', name, '--subscription', options.subscription, '-o', 'tsv']);
  if (exists.status !== 0) throw new Error(`Could not check whether the resource group "${name}" exists, so nothing was deployed: ${reason(exists)}`);
  if (String(exists.stdout).trim().toLowerCase() !== 'true') return;
  const shown = run(['group', 'show', '--name', name, '--subscription', options.subscription, '-o', 'json']);
  if (shown.status !== 0) throw new Error(`Could not read the tags of the resource group "${name}", so nothing was deployed: ${reason(shown)}`);
  if (!ownsResourceGroup(JSON.parse(shown.stdout || '{}').tags ?? {}, options.environment)) {
    throw new Error(`The resource group "${name}" already exists and is not this deployment's (it is not tagged workload=semantic-model-checklist, environment=${options.environment}). The deployment tags the group it uses and teardown deletes that whole group, so it is not used: choose another --resource-group.`);
  }
}

function deployAzure(options, state) {
  const principal = currentPrincipal();
  ensureOwnResourceGroup(options);
  if (!options.whatIf) {
    state.servicePrincipal = ensureServicePrincipal(options, state);
    saveState(options.environment, state);
  }
  const parameters = azureParameters(options, principal, state.servicePrincipal?.objectId ?? '');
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
  state.azure = azureRecord(options, values);
  saveState(options.environment, state);
  log(`Resource group: ${values.resourceGroupName}\nFoundry project endpoint: ${values.projectEndpoint}\nModel deployment: ${values.modelDeploymentName}`);
  return values;
}

// ---------- 2. Fabric workspace + Rayfin ----------
async function workspacesNamed(request, name) {
  const matches = [];
  let continuation;
  do {
    const list = await request('GET', `/workspaces${continuation ? `?continuationToken=${encodeURIComponent(continuation)}` : ''}`);
    if (list.status !== 200 || !Array.isArray(list.json?.value)) throw new Error(`Could not list Fabric workspaces (HTTP ${list.status}).`);
    matches.push(...list.json.value.filter((workspace) => workspace.displayName === name));
    continuation = list.json.continuationToken;
  } while (continuation);
  return matches;
}

// Returns the workspace to deploy into and whether this run created it (teardown only deletes a workspace the deployment created).
// Without --workspace-id the workspace is looked up by name and created on the capacity (--capacity-id, --capacity-name, or the only active one you can use).
// deps.assertTenant is called before the workspace is created, with the token that creates it already in hand: every request takes its own token, and a sign-in that moved to
// another tenant meanwhile would otherwise create the workspace there, on a capacity of that tenant. The token is taken first and the request is sent with it, so a workspace
// that is created is created in the tenant that was checked, wherever the sign-in goes next (deps.token replaces how the token is taken, for the tests).
export async function ensureWorkspace(options, deps = {}) {
  const request = deps.fabric ?? fabric;
  const say = deps.log ?? log;
  const assertTenant = deps.assertTenant ?? (() => {});
  const takeToken = deps.token ?? (deps.fabric ? () => undefined : () => azureToken('https://api.fabric.microsoft.com'));
  if (options.workspaceId) return { id: options.workspaceId, created: false };
  let capacityId = options.capacityId;
  if (!capacityId) {
    const capacities = await listCapacities(request);
    const picked = options.capacityName ? findCapacityByName(capacities, options.capacityName) : pickCapacity(capacities);
    if (!picked.capacity) throw new Error(options.capacityName ? picked.reason : `${picked.reason}\nPass --capacity-name <name>, --capacity-id <id> (to create a workspace) or --workspace-id <id>.`);
    capacityId = picked.capacity.id;
    say(`Using the Fabric capacity "${picked.capacity.displayName}" (${picked.capacity.sku}, ${picked.capacity.region}).`);
  }
  const matches = await workspacesNamed(request, options.workspaceName);
  if (matches.length > 1) throw new Error('More than one workspace has this name. Select the intended target with --workspace-id.');
  const found = matches[0];
  if (found) { say(`Using the existing Fabric workspace "${found.displayName}" (${found.id}).`); return { id: found.id, name: found.displayName, created: false }; }
  const token = takeToken();
  assertTenant();
  const created = await request('POST', '/workspaces', { displayName: options.workspaceName, capacityId }, token ? { token } : undefined);
  if (created.status >= 300) throw new Error(`Creating the Fabric workspace failed (HTTP ${created.status}): ${JSON.stringify(created.json).slice(0, 400)}`);
  say(`Created the Fabric workspace "${options.workspaceName}" (${created.json.id}).`);
  return { id: created.json.id, name: options.workspaceName, created: true };
}

// With several capacities to choose from and nobody saying which, a person at the terminal is asked once, before anything is created; returns the id they chose.
// Nothing is asked when a workspace or a capacity was named, when only one capacity can be used, or when no person is there (a pipeline, a test): the script then
// goes on to name the options that choose one. The preflight reports a capacity that cannot be listed, so a failure to list it is not reported here.
export async function askForCapacity(options, deps = {}) {
  if (!(deps.interactive ?? canAsk()) || options.workspaceId || options.capacityId || options.capacityName) return undefined;
  let usable;
  try { usable = eligibleCapacities(await listCapacities(deps.fabric ?? fabric)).sort((a, b) => String(a.displayName).localeCompare(String(b.displayName))); } catch { return undefined; }
  if (usable.length < 2) return undefined;
  const index = await (deps.ask ?? askChoice)('More than one Fabric capacity can host the workspace. Which one should it be created on?', usable.map((capacity) => `${describeCapacity(capacity)} ${capacity.id}`));
  if (index === undefined) throw new Error('No Fabric capacity was chosen. Run again and choose one, or pass --capacity-name <name>, --capacity-id <id> or --workspace-id <id>.');
  (deps.log ?? log)(`Using the Fabric capacity "${usable[index].displayName}" (${usable[index].sku}, ${usable[index].region}).`);
  return usable[index].id;
}

function rayfinCli() {
  if (!fs.existsSync(path.join(appDir, 'node_modules'))) {
    step('Installing the Rayfin app dependencies');
    exec('npm', ['ci', '--no-audit', '--no-fund'], { cwd: appDir, capture: false });
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(appDir, 'node_modules', '@microsoft', 'rayfin-cli', 'package.json'), 'utf8'));
  return path.join(appDir, 'node_modules', '@microsoft', 'rayfin-cli', manifest.bin.rayfin);
}

// The Rayfin CLI is authenticated with the Azure CLI sign-in, the account that creates everything else, unless --rayfin-login is used.
function rayfinEnv(options) {
  return options.rayfinLogin ? {} : { RAYFIN_TOKEN: azureToken('https://api.fabric.microsoft.com') };
}

const readDeploymentRecord = () => JSON.parse(fs.readFileSync(path.join(appDir, 'rayfin', '.deployments.json'), 'utf8'));

// The project's deployment record keeps one entry per workspace the app was deployed to; this is the one of this item in this workspace.
function recordedDeployment(record, itemName, workspaceId) {
  return Object.values(record?.deployments ?? {}).find((deployment) => deployment.itemName === itemName
    && (!workspaceId || !deployment.fabricWorkspaceId || deployment.fabricWorkspaceId === workspaceId));
}

// The Rayfin receipt names the item it created; older CLI output only has it in the project's deployment record.
export function receiptItemId(receipt, itemName, readRecord = readDeploymentRecord, workspaceId) {
  const direct = receipt?.deployment?.fabricItemId ?? receipt?.deployment?.itemId;
  if (GUID.test(String(direct))) return direct;
  try {
    const match = recordedDeployment(readRecord(), itemName, workspaceId);
    if (GUID.test(String(match?.fabricItemId))) return match.fabricItemId;
  } catch { /* the record is optional */ }
  return undefined;
}

// How a client reaches the deployed app: its API URL and publishable key, from the receipt or else the deployment record. Neither is a secret
// (the browser is given both), but they are kept with the rest of the private state, which the smoke test reads.
export function appConnection(receipt, { itemName, workspaceId }, readRecord = readDeploymentRecord) {
  const direct = receipt?.deployment ?? {};
  let recorded = {};
  try { recorded = recordedDeployment(readRecord(), itemName, workspaceId) ?? {}; } catch { /* the record is optional */ }
  const text = (...values) => values.find((value) => typeof value === 'string' && value.trim())?.trim();
  return { apiUrl: text(direct.fabricApiUrl, direct.apiUrl, recorded.fabricApiUrl), publishableKey: text(direct.publishableKey, recorded.publishableKey) };
}

// What the state keeps about the workspace as soon as it is known, so that teardown can tell a workspace this deployment created from one it
// found even when a later step fails and the run is repeated (the repeat finds the workspace by its name and no longer "creates" it).
export function recordWorkspace(rayfin, workspace) {
  const known = rayfin?.workspaceId === workspace.id ? rayfin : undefined;
  return { ...(known ?? {}), workspaceId: workspace.id, workspaceCreated: Boolean(known?.workspaceCreated || workspace.created) };
}

// The Rayfin CLI adds the hosting URL of the deployment to allowedRedirectUris in the tracked rayfin.yml. That value belongs to one
// deployment, so the file is put back when it is the only change; the next `rayfin up` adds it again. Returns the text to restore, or
// undefined when there is nothing to restore or the file changed in any other way.
export function withoutHostingUrls(before, after) {
  if (before === after) return undefined;
  const original = before.split(/\r?\n/);
  const added = [];
  let matched = 0;
  for (const line of after.split(/\r?\n/)) {
    if (matched < original.length && line === original[matched]) matched++;
    else added.push(line);
  }
  return matched === original.length && added.length && added.every((line) => /^\s*-\s+https:\/\/\S+\s*$/.test(line)) ? before : undefined;
}

// The workspace to deploy into, looked up or created, and recorded. Every request of the look-up takes its own token, so what it found is only this deployment's if the sign-in
// stayed in its tenant: that is checked before the first request, before a workspace is created (with the token that creates it in hand, see ensureWorkspace), and, for one that
// was only looked up, before it is recorded (a workspace of another tenant that was recorded would be reused by the rerun, which looks nothing up again and would then ask the
// Rayfin CLI for it). With a workspace id given nothing is looked up, and only the first check is made. A workspace that this run just created is recorded without another
// check: the one before its creation already told which tenant it is in, it must be recorded as created for teardown to delete it, and the check before the Rayfin token
// catches a sign-in that moved after it.
export async function resolveWorkspace(options, state, { assertTenant = () => {}, ensure = ensureWorkspace, save = (current) => saveState(options.environment, current) } = {}) {
  assertTenant();
  const workspace = await ensure(options, { assertTenant });
  if (!options.workspaceId && !workspace.created) assertTenant();
  state.rayfin = recordWorkspace(state.rayfin, workspace);
  save(state);
  return workspace;
}

// Whether the Improve page may write to a model: what --model-writes asked for, else what this environment already has, else "disabled". A value in the state that is not
// one of the two words (a file edited by hand) never turns writing on.
export function resolveModelWrites(options, state) {
  if (options.modelWrites !== undefined) return options.modelWrites;
  return MODEL_WRITES_VALUES.includes(state.modelWrites) ? state.modelWrites : DEFAULT_MODEL_WRITES;
}

// What the summary of step 2 says about it: what the app can do now, and the command that changes it.
export function modelWritesSummary(modelWrites, environment = DEFAULT_ENVIRONMENT) {
  const flag = environment === DEFAULT_ENVIRONMENT ? '' : ` --environment ${environment}`;
  const change = (value) => `    node scripts/deploy-rayfin.mjs${flag} --model-writes ${value}`;
  return modelWrites === 'enabled'
    ? [
      '\nModel writes: enabled (the MODEL_WRITES secret)',
      '  The Improve page can apply approved changes to a semantic model: after a backup, with the signed-in user\'s own permissions, and only once the user has typed the model\'s name. It exports changes for a pipeline as well.',
      '  To turn it off again:', change('disabled'),
    ]
    : [
      '\nModel writes: disabled (the MODEL_WRITES secret)',
      '  The app never writes to a semantic model. The Improve page proposes changes, shows them and exports them for your own pipeline (CI/CD).',
      '  To let it apply approved changes itself, after a backup (for a development or demonstration environment):', change('enabled'),
    ];
}

async function deployRayfin(options, state, assertTenant = () => {}) {
  if (!state.servicePrincipal?.clientSecret) throw new Error('No Foundry service-principal credentials are recorded for this environment. Run the Azure deployment first.');
  // Chosen once and kept for the reruns, like a name, and recorded before any cloud call: a run that stops early leaves the choice where the next run finds it.
  const modelWrites = resolveModelWrites(options, state);
  if (state.modelWrites !== modelWrites) { state.modelWrites = modelWrites; saveState(options.environment, state); }
  const workspace = await resolveWorkspace(options, state, { assertTenant });
  const workspaceId = workspace.id;
  const itemName = options.itemName ?? state.rayfin?.itemName ?? DEFAULT_ITEM_NAME;
  const cli = rayfinCli();
  // Installing the dependencies of a fresh clone takes minutes, which is time for another terminal to sign in elsewhere: the token below must be the right tenant's.
  assertTenant();
  const env = rayfinEnv(options);
  const configFile = path.join(appDir, 'rayfin', 'rayfin.yml');
  const configBefore = fs.existsSync(configFile) ? fs.readFileSync(configFile, 'utf8') : undefined;
  step('Deploying the Rayfin app (UI, database, authentication, functions)');
  log(`Running the Rayfin CLI in rayfin-app/ (a dry run first, then the deployment):\n  rayfin up --dry-run --workspace-id ${workspaceId} --item-name ${itemName}\n  rayfin up --yes --workspace-id ${workspaceId} --item-name ${itemName}`);
  exec(process.execPath, [cli, 'up', '--dry-run', '--json', '--workspace-id', workspaceId, '--item-name', itemName], { cwd: appDir, env });
  const out = exec(process.execPath, [cli, 'up', '--yes', '--json', '--workspace-id', workspaceId, '--item-name', itemName], { cwd: appDir, env }).stdout;
  if (configBefore !== undefined) {
    const restored = withoutHostingUrls(configBefore, fs.readFileSync(configFile, 'utf8'));
    if (restored !== undefined) fs.writeFileSync(configFile, restored);
  }
  const receipt = JSON.parse(out.slice(out.indexOf('{')));
  if (receipt.status !== 'success') throw new Error('Rayfin did not report a successful deployment.');
  // Recorded before the later steps so that teardown can find the app even if one of them fails. deployedAt lets the check of the app know that its address is new:
  // the address is behind Azure Front Door, and a new one can take several minutes to start answering.
  state.rayfin = {
    workspaceId, workspaceCreated: state.rayfin.workspaceCreated, itemId: receiptItemId(receipt, itemName, undefined, workspaceId), itemName,
    portalUrl: receipt.deployment?.fabricPortalUrl, hostingUrl: receipt.deployment?.hostingUrl, ...appConnection(receipt, { itemName, workspaceId }), deployedAt: new Date().toISOString(),
  };
  saveState(options.environment, state);

  // The sign-in redirect URI is the hosting origin, which is only known once the app has been deployed.
  let signIn;
  if (options.skipSignin) log('\nSkipping the user sign-in app (--skip-signin): the USER_AUTH_CLIENT_ID secret is left unchanged.');
  else {
    step('Configuring user sign-in (Microsoft Entra app registration used by the browser)');
    assertTenant();
    try {
      signIn = await ensureUserSignIn(options, state, receipt.deployment?.hostingUrl, { graph: tenantGuardedGraph(assertTenant) });
    } catch (error) {
      // The code of the error is kept, so that a change of tenant is still recognised as one (and not explained again) by the caller.
      throw Object.assign(new Error(`${error instanceof Error ? error.message : error}\nThe Rayfin app is deployed, but the Rayfin secrets were not updated in this run. Fix the problem above and run again (every step is idempotent), or use --skip-signin.`), { cause: error }, error?.code ? { code: error.code } : {});
    }
  }

  step('Configuring the Rayfin secrets with "rayfin secret set <name> --stdin" (values are not printed)');
  const secrets = {
    FOUNDRY_PROJECT_ENDPOINT: state.azure.projectEndpoint, FOUNDRY_MODEL_DEPLOYMENT: state.azure.modelDeploymentName,
    FOUNDRY_TENANT_ID: state.servicePrincipal.tenantId, FOUNDRY_CLIENT_ID: state.servicePrincipal.clientId, FOUNDRY_CLIENT_SECRET: state.servicePrincipal.clientSecret,
    ...(signIn ? { USER_AUTH_CLIENT_ID: signIn.clientId } : {}),
    MODEL_WRITES: modelWrites,
  };
  for (const [name, value] of Object.entries(secrets)) {
    exec(process.execPath, [cli, 'secret', 'set', name, '--stdin'], { cwd: appDir, env, input: value });
    log(`  ${name}: set`);
  }
  return { ...state.rayfin, signIn, modelWrites };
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

// An answer that asking again will not change: not allowed, not found, a bad request, or a sign-in that has to be redone.
const FINAL_GRAPH_ERROR = /\b(400|401|403|404)\b|Forbidden|Unauthorized|Authorization_RequestDenied|Insufficient privileges|Request_ResourceNotFound|ResourceNotFound|BadRequest|AADSTS\d+|az login/i;

// Microsoft Graph v1.0 through `az rest`; returns the parsed JSON body (null for an empty response). A read that fails for a moment (Graph asking to wait, the network, the token
// cache held by another az process) is asked again, as a check of a deployment once failed on one such read and passed on the next. A write is never repeated, because it may have
// gone through: the steps that make one are safe to run again.
export function graphRequest(method, route, body, { attempts = 3, wait, run = azJson } = {}) {
  const args = ['rest', '--method', method, '--url', `${GRAPH_URL}${route}`];
  if (body !== undefined) args.push('--headers', 'Content-Type=application/json', '--body', JSON.stringify(body));
  return method === 'GET' ? withAttempts(() => run(args), { attempts, wait, retryable: (error) => !FINAL_GRAPH_ERROR.test(String(error?.message)) }) : run(args);
}

// The Graph transport of the sign-in app with the tenant checked before every request that writes: each `az rest` takes its own token, so a sign-in that moved to another tenant
// in the seconds between the reads and a write would otherwise create the app registration there, and record it as this deployment's.
export const tenantGuardedGraph = (assertTenant, graph = graphRequest) => (method, route, body) => {
  if (method !== 'GET') assertTenant();
  return graph(method, route, body);
};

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
// The deployed app is asked, with your own sign-ins, whether it works (scripts/smoke.mjs). Returns whether nothing was found wrong.
function checkDeployedApp(options) {
  step('Checking the deployed app (node scripts/smoke.mjs)');
  const result = exec(process.execPath, [path.join(root, 'scripts', 'smoke.mjs'), '--environment', options.environment], { capture: false, allowFailure: true });
  return result.status === 0;
}

// Step 2 reads what step 1 recorded, so without it there is nothing the app could connect to.
function requireProvisioned(options, state) {
  if (state.azure && state.servicePrincipal?.clientSecret) return;
  const known = recordedEnvironments();
  const flag = options.environment === DEFAULT_ENVIRONMENT ? '' : ` --environment ${options.environment}`;
  throw new Error([
    `Step 1 has not finished for the environment "${options.environment}" on this machine (${state.azure ? 'no Foundry service principal credentials are' : 'no Azure deployment is'} recorded), so there is nothing for the Fabric app to connect to.`,
    `Run step 1 first:\n  node scripts/provision.mjs --subscription <id>${flag}`,
    ...(known.length ? [`Environments with a recorded deployment here: ${known.join(', ')}. Pass --environment <name> to use one of them.`] : []),
  ].join('\n'));
}

export function nextStepAfterProvision(options) {
  const flag = options.environment === DEFAULT_ENVIRONMENT ? '' : ` --environment ${options.environment}`;
  return [
    `\nDone. Azure and Microsoft Foundry are provisioned for the environment "${options.environment}"; what step 2 needs is recorded in infra/.deployment/${options.environment}/state.json.`,
    '\nNext, create and deploy the Fabric app with the Rayfin CLI (rayfin up), then register its sign-in and set its secrets:',
    `  node scripts/deploy-rayfin.mjs${flag}`,
    'Add --capacity-name <name> or --capacity-id <guid> to create the workspace on a capacity you choose, or --workspace-id <guid> to deploy into a workspace you already have.',
  ];
}

// phase: "all" (deploy.mjs), "provision" (step 1, provision.mjs) or "rayfin" (step 2, deploy-rayfin.mjs).
export async function runDeployment(argv, phase = 'all') {
  const options = parseArgs(argv, phase);
  if (options.help || (phase !== 'rayfin' && !options.subscription)) { console.log(helpText(phase)); process.exitCode = options.help ? 0 : 1; return; }
  if (!/^[a-z0-9]{3,20}$/.test(options.environment)) throw new Error('--environment must be 3-20 lowercase letters or digits.');
  const badNames = nameProblems(options);
  if (badNames.length) throw new Error(badNames.join('\n'));
  // A model the scripts do not know by name needs its version: Azure would refuse it only after the run began.
  if (phase !== 'rayfin' && !options.modelVersion) {
    throw new Error(`--model ${options.model} needs --model-version <version>: only ${Object.keys(MODEL_VERSIONS).join(', ')} are known by name. The versions Azure offers: az cognitiveservices model list --location ${options.location} -o table`);
  }
  if (options.capacityId && options.capacityName) throw new Error('Give --capacity-id or --capacity-name, not both.');
  if (phase === 'provision') options.skipRayfin = true;
  if (phase === 'rayfin') Object.assign(options, { skipAzure: true, skipAgents: true });
  if (options.whatIf && options.skipAzure) throw new Error('--what-if cannot be combined with --skip-azure; it previews Azure only and never deploys Rayfin.');
  const state = loadState(options.environment);
  if (phase === 'rayfin') {
    requireProvisioned(options, state);
    options.subscription ??= state.azure.subscription;
  }
  // A rerun keeps the names of the environment unless another is given, so the sign-in app always follows the service principal.
  options.servicePrincipal ??= state.servicePrincipal?.displayName;
  // The same holds for the names chosen with --resource-group, --foundry-name, --foundry-project and --model-deployment.
  if (!options.skipAzure) applyRecordedNames(options, state);
  if (!options.skipAzure) options.modelCapacity = rememberedCapacity(options, state);
  if (!options.skipAzure && movesToAnotherDeployment(options, state)) {
    log(`This environment already runs the model deployment "${state.azure.modelDeploymentName}". This run adds "${deploymentNameFor(options)}" beside it and moves the agents to it; the old deployment keeps its quota until you delete it. To stay on the old model, run again with its --model (for example --model ${FALLBACK_MODEL}).`);
  }
  // Fail before any cloud call if the sign-in app name could not be used later; step 1 checks it too, because step 2 cannot rename the service principal.
  if (!options.whatIf && (phase === 'provision' || (!options.skipRayfin && !options.skipSignin))) userSignInDisplayName(options);
  if (state.azure?.subscription && state.azure.subscription !== options.subscription) {
    throw new Error('This environment belongs to a different subscription. Choose another --environment rather than overwriting its deployment state.');
  }
  // A rerun updates the workspace the environment was deployed into, unless another target is named.
  if (!options.workspaceId && !options.capacityId && !options.capacityName && state.rayfin?.workspaceId) {
    options.workspaceId = state.rayfin.workspaceId;
    log(`Reusing the Fabric workspace recorded for this environment (${options.workspaceId}).`);
  }
  azTsv(['account', 'show', '--query', 'id']);
  // The subscription of the deployment is selected before anything else: the tokens for Fabric and Microsoft Graph, and every az command that is not given --subscription, go to
  // the tenant of the default subscription, and an `az login` adds an account and makes it the default. A subscription that cannot be selected is reported by the preflight.
  exec('az', ['account', 'set', '--subscription', options.subscription], { allowFailure: true });
  // The tenant this deployment belongs to: the one it was provisioned in (a rerun), else the one of the subscription. An `az login` to another tenant while a step runs would
  // send every later call there, so it is looked at again after each long step.
  let tenantId = state.servicePrincipal?.tenantId;
  const assertTenant = () => { if (tenantId) ensureTenant(tenantId, { environment: options.environment, subscription: options.subscription }); else tenantId = activeTenant(); };
  assertTenant();
  // A long step that fails is looked at once more: when the sign-in has moved to another tenant meanwhile, that is the cause to report, not the "not found" it was answered.
  const guarded = async (work) => {
    try { return await work(); } catch (error) { return explainFailure(error, assertTenant); }
  };
  // With several capacities and nobody saying which, a person at the terminal is asked now, so that the rest can run unattended. The capacities listed are those of the tenant
  // of the default subscription, which is why this comes after the subscription of the deployment is selected.
  if (!options.skipRayfin && !options.whatIf) options.capacityId = (await askForCapacity(options)) ?? options.capacityId;
  if (!options.skipPreflight) {
    step('Checking prerequisites');
    const preflight = await runPreflight(options, { state });
    log(formatChecks(preflight.checks));
    if (!preflight.ok) throw new Error('The prerequisite checks found problems that would stop the deployment (above). Fix them and run again, or pass --skip-preflight to continue anyway.');
    options.modelCapacity = fittedCapacity(options, preflight.checks);
  }
  exec('az', ['account', 'set', '--subscription', options.subscription]);

  if (!options.skipAzure) {
    const outputs = await guarded(() => deployAzure(options, state));
    if (options.whatIf) process.exit(0);
    if (!outputs) process.exit(1);
  }
  if (!state.azure) throw new Error('No Azure deployment recorded for this environment. Run without --skip-azure first.');
  if (!options.skipAgents) {
    assertTenant();
    step('Deploying versioned native Skills, authenticated MCP and Microsoft Copilot harness agents');
    await guarded(() => exec(process.execPath, [path.join(root, 'scripts', 'deploy-agents.mjs'), ...agentArguments(options)], { capture: false }));
    state.native = loadState(options.environment).native;
  } else if (options.reasoningEffort) {
    log(`\nWARNING: --reasoning-effort ${options.reasoningEffort} was not applied: it is written into the agents, which --skip-agents skipped.`);
  }
  if (!options.skipRayfin) {
    if (phase === 'rayfin') {
      log(`Using what step 1 recorded for "${options.environment}": the Foundry project ${state.azure.projectEndpoint}.`);
      if (!Object.keys(state.native?.agents ?? {}).length) log('\nWARNING: no Foundry agents are recorded for this environment. The app will say its agents are not ready until step 1 (scripts/provision.mjs) has published them.');
    }
    const result = await guarded(() => deployRayfin(options, state, assertTenant));
    const smoked = options.skipSmoke ? undefined : checkDeployedApp(options);
    if (smoked === false) {
      process.exitCode = 1;
      log('\nThe app is deployed, but the check above found a problem. Fix it and check again with:\n  node scripts/smoke.mjs' + (options.environment === DEFAULT_ENVIRONMENT ? '' : ` --environment ${options.environment}`));
    }
    log(`\nDone. Open the app in Fabric:\n${result.portalUrl}`);
    if (result.signIn) for (const line of signInInstructions(result.signIn)) log(line);
    for (const line of modelWritesSummary(result.modelWrites, options.environment)) log(line);
    log(`\nTo remove everything this deployment created later:\n  node scripts/teardown.mjs --environment ${options.environment} --yes`);
  } else if (phase === 'provision') {
    for (const line of nextStepAfterProvision(options)) log(line);
  } else {
    if (!options.skipSignin) log('\nWARNING: the user sign-in app registration was skipped because the Rayfin deployment was skipped; its redirect URI is the hosting origin, which is only known after "rayfin up". Run again without --skip-rayfin to configure it.');
    if (options.modelWrites) log(`\nWARNING: --model-writes ${options.modelWrites} was not applied: it is set by step 2, which was skipped (--skip-rayfin).`);
    log('\nDone (Rayfin deployment skipped).');
  }
}

if (isMain(import.meta.url)) {
  runDeployment(process.argv.slice(2)).catch((error) => { console.error(error instanceof Error ? error.message : 'Deployment failed.'); process.exitCode = 1; });
}

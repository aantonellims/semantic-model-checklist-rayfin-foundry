#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureTenant, isMain } from './lib/cli.mjs';
import { effortOf, reasoningProblem, rememberedEffort } from './lib/model.mjs';
import { modelRefused } from './lib/agent-probe.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const nativeRoot = path.join(root, 'infra', 'foundry-native');
const manifest = JSON.parse(fs.readFileSync(path.join(nativeRoot, 'agents.json'), 'utf8'));
const project = path.join(nativeRoot, manifest.projectDirectory);
const learnPolicy = JSON.parse(fs.readFileSync(path.join(project, 'skills', 'microsoft-learn-semantic-models', 'references', 'grounding.json'), 'utf8'));

function nativeMcpTools(agent) {
  return [
    ...(agent.mcp ? [{
      type: 'mcp', server_label: 'powerbi_modeling', server_url: manifest.mcpEndpoint,
      project_connection_id: manifest.connectionName, require_approval: 'always',
      allowed_tools: ['connection_operations', 'dax_query_operations'],
    }] : []),
    ...(agent.learn ? [{
      type: 'mcp', server_label: learnPolicy.serverLabel, server_url: learnPolicy.endpoint,
      require_approval: 'always', allowed_tools: learnPolicy.tools,
    }] : []),
  ];
}

export function parseNativeArgs(args) {
  const options = { environment: 'smchecklist', azd: process.env.AZD_EXECUTABLE || 'azd' };
  const values = new Set(['environment', 'azd', 'azd-path', 'agent', 'reasoning-effort']);
  const flags = new Set(['render-only', 'skip-skills', 'republish', 'help']);
  for (let i = 0; i < args.length; i++) {
    const key = args[i].slice(2);
    if (!args[i].startsWith('--') || (!values.has(key) && !flags.has(key))) throw new Error(`Unknown option: ${args[i]}`);
    const name = key.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
    if (flags.has(key)) options[name] = true;
    else {
      const value = args[++i];
      if (!value || value.startsWith('--')) throw new Error(`Missing value for --${key}`);
      options[name] = value;
    }
  }
  // --azd-path is the name the deployment scripts give this option; --azd is the older one.
  if (options.azdPath !== undefined) options.azd = options.azdPath;
  if (!/^[a-z0-9]{3,20}$/.test(options.environment)) throw new Error('Invalid deployment environment name.');
  if (options.agent && !manifest.agents.some((agent) => [agent.key, agent.name].includes(options.agent))) throw new Error(`Unknown native agent: ${options.agent}`);
  if (options.reasoningEffort !== undefined) {
    const problem = reasoningProblem(options.reasoningEffort);
    if (problem) throw new Error(problem);
  }
  return options;
}

export function validateSkillPackage(name, directory) {
  const hash = createHash('sha256');
  const skill = fs.readFileSync(path.join(directory, 'SKILL.md'), 'utf8').replace(/\r\n/g, '\n');
  if (!skill.startsWith('---\n') || !new RegExp(`^name: ${name}$`, 'm').test(skill) || !/^description: (?!['"])\S/m.test(skill)) {
    throw new Error(`Skill ${name} needs valid unquoted name/description front matter.`);
  }
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (entry.isFile()) {
        const content = fs.readFileSync(file);
        hash.update(path.relative(directory, file).split(path.sep).join('/')).update(content);
        if (!entry.name.endsWith('.md')) continue;
        for (const match of content.toString('utf8').matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
          const target = match[1].split('#')[0];
          if (!target || /^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
          const resolved = path.resolve(path.dirname(file), decodeURIComponent(target));
          const relative = path.relative(directory, resolved);
          if (relative.startsWith(`..${path.sep}`) || relative === '..' || path.isAbsolute(relative) || !fs.existsSync(resolved)) {
            throw new Error(`Skill ${name} has a missing or out-of-package reference: ${path.relative(directory, file)} -> ${target}`);
          }
        }
      } else throw new Error('Skill packages cannot contain symlinks or special files.');
    }
  };
  walk(directory);
  return hash.digest('hex');
}

// `reasoningEffort` is how much the model thinks before it answers; without one (or with "default") the definition says nothing about it, and is the one that was always published.
export function buildNativeProject(skillVersions, { reasoningEffort } = {}) {
  const effort = effortOf(reasoningEffort);
  const groups = JSON.parse(fs.readFileSync(path.join(root, 'infra', 'agents', 'tools.json'), 'utf8'));
  const services = { 'ai-project': { host: 'azure.ai.project', endpoint: '${FOUNDRY_PROJECT_ENDPOINT}' } };
  const definitions = {};
  for (const agent of manifest.agents) {
    const skills = agent.skills.map((name) => {
      const version = skillVersions[name]?.version;
      if (!/^[1-9]\d*$/.test(String(version))) throw new Error(`Native Skill ${name} has no resolved immutable version. Register it before rendering.`);
      return { name, version: String(version) };
    });
    const instructions = agent.instructions.map((name) => fs.readFileSync(path.join(root, 'infra', 'agents', name), 'utf8').trim())
      .join('\n\n')
      .replace(/`load_skill` \/ `read_skill_reference` \(load `powerbi-modeling` for modelling rules\)/g, 'attached versioned Power BI Skills');
    definitions[agent.name] = {
      kind: 'prompt', name: agent.name, model: '${AZURE_AI_MODEL_DEPLOYMENT_NAME}', ...(effort ? { reasoning: { effort } } : {}), description: agent.description,
      harness: { type: 'microsoft_copilot_preview' }, skills, instructions,
      tools: [
        { type: 'microsoft_copilot_toolset_preview', defaultConfig: { enabled: false }, configs: [] },
        ...agent.toolSets.flatMap((name) => {
          if (!groups[name]) throw new Error(`Unknown native function tool set: ${name}`);
          return groups[name];
        }),
        ...nativeMcpTools(agent),
      ],
    };
    services[agent.name] = { host: 'azure.ai.agent', project: '.', uses: ['ai-project'], $ref: `agents/${agent.name}.json` };
  }
  return { definitions, config: { name: 'semantic-model-checklist-native', infra: { provider: 'microsoft.foundry' }, services } };
}

// `options.reasoningEffort`, when given, is what the published agent must carry too ("default" or nothing: no reasoning setting at all), so that an agent that kept the
// effort of an earlier run, or that the service did not keep the effort for, is not reported as the one that was asked for.
export function verifyNativeDefinition(definition, agent, skillVersions, modelDeployment, options = {}) {
  if (definition?.kind !== 'prompt' || definition.harness?.type !== 'microsoft_copilot_preview') {
    throw new Error(`Published ${agent.name} is missing the requested Copilot harness.`);
  }
  // The rendered definition only carries a placeholder for the model, so what an agent runs on is checked on what is published: an agent that
  // stayed on the deployment of an earlier model would otherwise be reported as unchanged when the environment is moved to another model.
  if (modelDeployment !== undefined && definition.model !== modelDeployment) {
    throw new Error(`Published ${agent.name} runs on ${definition.model ?? 'no model deployment'}, not on ${modelDeployment}.`);
  }
  if ('reasoningEffort' in options) {
    const wanted = effortOf(options.reasoningEffort);
    const published = definition.reasoning?.effort ?? undefined;
    if (published !== wanted) {
      throw new Error(`Published ${agent.name} has ${published ? `the reasoning effort "${published}"` : 'no reasoning effort'}, not ${wanted ? `"${wanted}"` : 'the model\'s own'}${wanted && !published ? ' (the service did not keep it)' : ''}.`);
    }
  }
  const expected = new Map(agent.skills.map((name) => [name, String(skillVersions[name]?.version)]));
  if (!Array.isArray(definition.skills) || definition.skills.length !== expected.size
    || new Set(definition.skills.map((skill) => skill.name)).size !== expected.size
    || definition.skills.some((skill) => expected.get(skill.name) !== String(skill.version))) {
    throw new Error(`Published ${agent.name} has incorrect native Skill references.`);
  }
  if (definition.tools?.some((tool) => ['load_skill', 'read_skill_reference'].includes(tool.name))) {
    throw new Error(`Published ${agent.name} still exposes legacy function-based Skill loading.`);
  }
  // Reading Skill files through a harness built-in leaves responses open indefinitely, so no built-in may be enabled.
  const builtins = definition.tools?.find((tool) => tool.type === 'microsoft_copilot_toolset_preview');
  if ((builtins?.default_config ?? builtins?.defaultConfig)?.enabled !== false || (builtins.configs ?? []).some((config) => config.enabled !== false)) {
    throw new Error(`Published ${agent.name} has unsafe or missing Copilot built-in restrictions.`);
  }
  const mcps = definition.tools.filter((tool) => tool.type === 'mcp');
  const expectedMcps = nativeMcpTools(agent);
  if (mcps.length !== expectedMcps.length || new Set(mcps.map((mcp) => mcp.server_label)).size !== expectedMcps.length
    || expectedMcps.some((expected) => {
      const mcp = mcps.find((tool) => tool.server_label === expected.server_label);
      const allowed = Array.isArray(mcp?.allowed_tools) ? mcp.allowed_tools : mcp?.allowed_tools?.tool_names;
      return !mcp || mcp.project_connection_id !== expected.project_connection_id || mcp.server_url !== expected.server_url
        || mcp.require_approval !== 'always' || !Array.isArray(allowed) || allowed.length !== expected.allowed_tools.length
        || !expected.allowed_tools.every((name) => allowed.includes(name));
    })) {
    throw new Error(`Published ${agent.name} has an incorrect native MCP policy.`);
  }
}

export const AZD_EXTENSIONS = ['azure.ai.agents', 'azure.ai.skills'];

// What is published for an agent follows from this rendered definition (instructions, tools, pinned Skill versions).
export const definitionHash = (definition) => createHash('sha256').update(JSON.stringify(definition)).digest('hex');

// azd only runs inside a project. The full configuration (one service per agent) is rendered further down, once the Skill versions are
// known; a fresh clone has no azure.yaml yet, so a minimal one lets the azd environment be created first.
export function ensureAzdProject(directory) {
  const file = path.join(directory, 'azure.yaml');
  if (fs.existsSync(file)) return false;
  fs.writeFileSync(file, JSON.stringify({ name: 'semantic-model-checklist-native', infra: { provider: 'microsoft.foundry' } }, null, 2));
  return true;
}

const blockingSleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// azd prints a bare null, not [], for a list that is empty because nothing was created in the project yet.
export function asList(value, label) {
  const list = value === null ? [] : Array.isArray(value) ? value : value?.data;
  if (!Array.isArray(list)) throw new Error(`Foundry returned an invalid ${label}.`);
  return list;
}
const REFUSED = /\b(401|403)\b|Forbidden|Unauthorized|PermissionDenied|not authorized|AuthorizationFailed/i;
const TRANSIENT = /AzureDeveloperCLICredential|AzureCLICredential|ECONNRESET|ETIMEDOUT|EAI_AGAIN|temporarily unavailable|\b(429|502|503|504)\b/i;
const FOUNDRY_SCOPE = 'https://ai.azure.com/.default';

// The first Foundry calls after the Azure phase can fail for reasons that clear by themselves. A role assignment made moments ago takes a
// few minutes to reach Foundry, so a refusal (401/403) is waited for at length; a credential or network hiccup is retried a few
// times. Every other error is reported at once.
export function retryTransient(run, { refusedAttempts = 24, transientAttempts = 5, waitMs = 20_000, transientWaitMs = 15_000, say = console.log, sleep = blockingSleep } = {}) {
  let refused = 0;
  let transient = 0;
  for (; ;) {
    try {
      return run();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (REFUSED.test(message) && ++refused < refusedAttempts) {
        say('  waiting for the Azure AI User role assignment to reach Foundry (this can take a few minutes)...');
        sleep(waitMs);
      } else if (!REFUSED.test(message) && TRANSIENT.test(message) && ++transient < transientAttempts) {
        say('  the call failed in a way that usually clears by itself; trying again...');
        sleep(transientWaitMs);
      } else throw error;
    }
  }
}

// The Foundry extensions get their tokens by running `azd auth token` themselves, with ten seconds to answer. The first run for a
// subscription has to find the subscription's tenant, which azd then remembers in its profile (subscriptions.cache). On a slow machine that
// first run takes longer than ten seconds, is cut off before it can remember anything, and fails again every time (on Windows as
// "AzureDeveloperCLICredential: exit status 1"). The same request is made once here, with no time limit, before the first Foundry call.
export function warmAzdToken(command, scope = FOUNDRY_SCOPE) {
  try {
    command(['auth', 'token', '--scope', scope, '--output', 'json', '--no-prompt']);
    return true;
  } catch {
    return false; // a real credential problem is reported, with its cause, by the Foundry call that follows
  }
}

// Publishing an agent (`azd deploy <agent>`, about a minute) makes azd ask for a token again and again, and one request that is cut off at its ten seconds ends the whole
// publication with "AzureDeveloperCLICredential: exit status 1", although the next try works (a deployment whose first four agents were published failed on the fifth while the
// machine was busy, and the same command, run again, finished). Its output goes straight to the screen, so the error that is thrown has no text to tell that cause apart from another:
// publishing is safe to repeat (an agent that is already there is replaced by the same definition), so it is tried once more before the step stops.
export function publishWithRetry(run, { attempts = 2, waitMs = 15_000, say = console.log, sleep = blockingSleep } = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      return run();
    } catch (error) {
      if (attempt >= attempts) throw error;
      say('  publishing that agent failed; it is safe to repeat, so it is tried once more...');
      sleep(waitMs);
    }
  }
}

// The extensions run whichever `azd` comes first on PATH to get that token, so when a particular azd was chosen (--azd, for a PATH that
// only has an older one) it is put first there too: the version this script checked is then the one that signs the extensions in.
export function withAzdOnPath(env, azd) {
  if (!/[\\/]/.test(azd)) return env;
  const key = Object.keys(env).find((name) => name.toLowerCase() === 'path') ?? 'PATH';
  const directory = path.resolve(path.dirname(azd));
  return { ...env, [key]: [directory, ...String(env[key] ?? '').split(path.delimiter).filter((entry) => entry && entry !== directory)].join(path.delimiter) };
}

// Signs azd in with the Azure CLI account (the one that created the Azure resources and runs the rest of the deployment)
// and installs the extensions the Foundry commands come from. Both are idempotent and only touch the azd profile directory.
export function prepareAzd(command, profileDir) {
  fs.mkdirSync(profileDir, { recursive: true });
  command(['config', 'set', 'auth.useAzCliAuth', 'true']);
  const installed = command(['extension', 'list', '--installed']);
  for (const extension of AZD_EXTENSIONS) {
    if (new RegExp(`^\\s*${extension.replace(/\./g, '\\.')}\\s`, 'm').test(installed)) continue;
    console.log(`Installing the azd extension ${extension}...`);
    command(['extension', 'install', extension, '--no-prompt']);
  }
}

export function deployNative(args = process.argv.slice(2)) {
  const options = parseNativeArgs(args);
  if (options.help) {
    console.log('Usage: node scripts/deploy-agents.mjs [--environment <name>] [--azd-path <executable>] [--reasoning-effort <level>] [--agent <key/name>] [--skip-skills] [--republish] [--render-only]\n  --azd-path          azd 1.37+, if the one on PATH is older (--azd is the same option under its earlier name)\n  --reasoning-effort  how much the model thinks before it answers: default (the model\'s own, the default), low (about 40 % quicker and 20 % cheaper on the demo models, and possibly more lenient on the checks that call for judgement), none, minimal, medium, high or xhigh; written into every agent, and kept by the reruns\n  --republish         publish every selected agent again even when its rendered definition is unchanged');
    return;
  }
  const stateFile = path.join(root, 'infra', '.deployment', options.environment, 'state.json');
  if (!fs.existsSync(stateFile)) throw new Error('Deploy the Azure Foundry resources first; no private deployment state was found.');
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  if (!state.azure?.projectEndpoint || !state.azure?.projectResourceId) throw new Error('Deploy the Azure Foundry resources first.');
  const nativeState = state.native ?? { skills: {}, agents: {} };
  nativeState.skills ??= {};
  nativeState.agents ??= {};
  // What the agents are published with: the choice of this run, else what the agents of this environment carry, else the default (the model's own effort).
  const reasoningEffort = rememberedEffort(options.reasoningEffort, nativeState.reasoningEffort);
  const nativeEnvironment = `${options.environment}-native`;
  const deploy = !options.renderOnly;
  const save = () => {
    state.native = nativeState;
    fs.writeFileSync(stateFile, JSON.stringify(state, null, 2), { mode: 0o600 });
  };
  // azd keeps its own profile for this deployment, so the operator's global azd configuration is never changed.
  const azdConfigDir = process.env.AZD_CONFIG_DIR || path.join(root, 'infra', '.deployment', 'azd');
  function command(commandArgs, capture = true, extraEnv = {}) {
    const result = spawnSync(options.azd, commandArgs, {
      cwd: project, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024,
      env: withAzdOnPath({ ...process.env, AZD_CONFIG_DIR: azdConfigDir, AZD_ALPHA_ENABLE_AGENTS_MANAGED_HARNESS: 'true', ...extraEnv }, options.azd),
      stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`azd ${commandArgs.slice(0, 3).join(' ')} failed: ${(result.stderr || result.stdout || '').trim().slice(-1200)}`);
    return capture ? result.stdout : '';
  }
  const json = (commandArgs) => JSON.parse(command([...commandArgs, '--output', 'json']));
  const hashes = Object.fromEntries(manifest.skills.map((name) => [name, validateSkillPackage(name, path.join(project, 'skills', name))]));
  if (deploy) {
    // Run on its own (to change the agents only), azd takes its tokens from the default account of the Azure CLI, which another sign-in may have changed since step 1.
    ensureTenant(state.servicePrincipal?.tenantId, { environment: options.environment, subscription: state.azure.subscription });
    const version = /\bversion (\d+)\.(\d+)\.(\d+)/i.exec(command(['version']));
    if (!version || Number(version[1]) < 1 || (Number(version[1]) === 1 && Number(version[2]) < 37)) {
      throw new Error('Native harness deployment requires azd 1.37+ and current microsoft.foundry extensions. Use --azd to select a compatible CLI.');
    }
    prepareAzd(command, azdConfigDir);
    ensureAzdProject(project);
    if (!fs.existsSync(path.join(project, '.azure', nativeEnvironment, '.env'))) {
      command(['env', 'new', nativeEnvironment, '--subscription', state.azure.subscription, '--no-prompt']);
    }
    // The hooks of the azd extensions resolve azd's default environment, not the one --environment names. Without this, the last one that was created
    // is used for every other, and one that teardown removed stops the deployment: "'smcbench-native': environment not found".
    command(['env', 'select', nativeEnvironment]);
    for (const [name, value] of Object.entries({
      FOUNDRY_PROJECT_ENDPOINT: state.azure.projectEndpoint,
      AZURE_AI_PROJECT_ENDPOINT: state.azure.projectEndpoint,
      AZURE_AI_PROJECT_ID: state.azure.projectResourceId,
      AZURE_AI_MODEL_DEPLOYMENT_NAME: state.azure.modelDeploymentName,
      AZURE_SUBSCRIPTION_ID: state.azure.subscription,
      AZURE_TENANT_ID: state.servicePrincipal.tenantId,
    })) command(['env', 'set', name, value, '--environment', nativeEnvironment]);
    // The environment the extensions run in, so that the token request below resolves the same subscription and tenant they will.
    warmAzdToken((args) => command(args, true, {
      AZURE_SUBSCRIPTION_ID: state.azure.subscription, AZURE_TENANT_ID: state.servicePrincipal.tenantId, AZURE_ENV_NAME: nativeEnvironment,
    }));
    const current = retryTransient(() => json(['ai', 'skill', 'list', '--project-endpoint', state.azure.projectEndpoint]));
    const parents = asList(current, 'native Skill list');
    for (const name of manifest.skills) {
      const parent = parents.find((skill) => skill.name === name);
      if (options.skipSkills) {
        const version = nativeState.skills[name]?.version ?? parent?.default_version;
        if (!parent || !/^[1-9]\d*$/.test(String(version))) throw new Error(`Cannot skip unregistered Skill ${name}.`);
        nativeState.skills[name] ??= { version: String(version) };
        continue;
      }
      if (parent && nativeState.skills[name]?.hash === hashes[name]) continue;
      const skill = json(['ai', 'skill', parent ? 'update' : 'create', name, '--file', path.join(project, 'skills', name), '--project-endpoint', state.azure.projectEndpoint]);
      if (!/^[1-9]\d*$/.test(String(skill.version))) throw new Error(`Skill ${name} returned no immutable version.`);
      nativeState.skills[name] = { version: String(skill.version), hash: hashes[name] };
      save();
      console.log(`Skill ${name}: version ${skill.version}`);
    }
    const listed = retryTransient(() => json(['ai', 'connection', 'list', '--kind', 'remote-tool', '--project-endpoint', state.azure.projectEndpoint]));
    const connections = asList(listed, 'project connection list');
    const found = connections.find((connection) => connection.name === manifest.connectionName || connection.name?.endsWith(`/${manifest.connectionName}`));
    if (found && (found.target !== manifest.mcpEndpoint || found.authType !== 'ProjectManagedIdentity')) {
      throw new Error(`Existing connection ${manifest.connectionName} has a different endpoint or identity policy. Review it explicitly before deployment.`);
    }
    if (!found) {
      json(['ai', 'connection', 'create', manifest.connectionName, '--kind', 'remote-tool', '--target', manifest.mcpEndpoint,
        '--auth-type', 'project-managed-identity', '--audience', 'https://api.fabric.microsoft.com',
        '--project-endpoint', state.azure.projectEndpoint]);
    }
    save();
  }
  const rendered = buildNativeProject(nativeState.skills, { reasoningEffort });
  fs.mkdirSync(path.join(project, 'agents'), { recursive: true });
  for (const [name, definition] of Object.entries(rendered.definitions)) {
    fs.writeFileSync(path.join(project, 'agents', `${name}.json`), JSON.stringify(definition, null, 2));
  }
  fs.writeFileSync(path.join(project, 'azure.yaml'), JSON.stringify(rendered.config, null, 2));
  // The service takes any model deployment and any reasoning effort for an agent, and only a run of the agent finds out that the model cannot be used with the harness ("400 Unsupported
  // parameter: 'reasoning.effort' is not supported with this model", which every check of every review would end in). The first agent that a run publishes is therefore asked for a trivial
  // answer before the others are touched. When the model refuses a parameter: with an effort, that agent is published again without it and asked again, to tell a model that does not take
  // the effort from a model that cannot be used with the agents at all; either way the run stops, and the other agents are left as they were.
  const ask = (agent) => {
    const probe = spawnSync(process.execPath, [path.join(root, 'scripts', 'probe-agent.mjs'), '--endpoint', state.azure.projectEndpoint, '--agent', agent.name], { encoding: 'utf8', timeout: 240_000, env: process.env });
    try { return JSON.parse((probe.stdout || '').trim().split(/\r?\n/).pop() || '{}'); } catch { return { ok: false, message: String(probe.stderr || probe.stdout || 'no answer').slice(0, 200) }; }
  };
  const checkModel = (agent) => {
    const level = effortOf(reasoningEffort);
    const deployment = state.azure.modelDeploymentName;
    const answer = ask(agent);
    if (answer.ok) { console.log(`${agent.name} answered: the model deployment works with the agents${level ? ` and takes the reasoning effort "${level}"` : ''}.`); return; }
    if (!modelRefused(answer.message)) {
      console.warn(`Could not check that the model deployment works with the agents (${String(answer.message ?? 'no answer').slice(0, 160)}). Start a review soon: if every check fails at once with "Unsupported parameter", the model cannot be used with them${level ? ' (or not with the reasoning effort: run this again with --reasoning-effort default)' : ''}.`);
      return;
    }
    if (level) {
      const plain = buildNativeProject(nativeState.skills, { reasoningEffort: undefined });
      fs.writeFileSync(path.join(project, 'agents', `${agent.name}.json`), JSON.stringify(plain.definitions[agent.name], null, 2));
      publishWithRetry(() => command(['deploy', agent.name, '--environment', nativeEnvironment, '--no-prompt'], false));
      const restored = json(['ai', 'agent', 'show', agent.name, '--environment', nativeEnvironment]);
      verifyNativeDefinition(restored.versions?.latest?.definition, agent, nativeState.skills, deployment, { reasoningEffort: undefined });
      nativeState.agents[agent.key] = { name: agent.name, published: restored, definitionHash: definitionHash(plain.definitions[agent.name]) };
      save();
      if (ask(agent).ok) {
        throw new Error(`The model deployment ${deployment} does not take the reasoning effort "${level}" with the agents (${String(answer.message).slice(0, 200)}). ${agent.name} was published again without it and answers, and the other agents were left as they were. Run this again with --reasoning-effort default, or with a level that the model takes.`);
      }
    }
    throw new Error(`The model deployment ${deployment} cannot be used with these agents (${String(answer.message).slice(0, 200)}): ${agent.name}, the first agent that was published on it, fails${level ? ' with and without the reasoning effort' : ''}, and every check of a review would. The other agents were left as they were. Choose another model with --model (gpt-6.1-terra is the one the journeys of the validation notes ran on) and run this again; that publishes ${agent.name} again.`);
  };
  if (deploy) {
    console.log(`Reasoning effort of the agents: ${effortOf(reasoningEffort) ?? 'the model\'s own (default)'}.`);
    let asked = false;
    for (const agent of manifest.agents.filter((agent) => !options.agent || [agent.key, agent.name].includes(options.agent))) {
      const hash = definitionHash(rendered.definitions[agent.name]);
      if (!options.republish && nativeState.agents[agent.key]?.definitionHash === hash) {
        // Publishing an agent takes about a minute, so one whose rendered definition has not changed is left alone,
        // after checking that what is published still has the harness, the pinned Skills and the MCP policy.
        try {
          const current = json(['ai', 'agent', 'show', agent.name, '--environment', nativeEnvironment]);
          verifyNativeDefinition(current.versions?.latest?.definition, agent, nativeState.skills, state.azure.modelDeploymentName, { reasoningEffort });
          console.log(`${agent.name}: unchanged (version ${current.versions?.latest?.version}), not published again.`);
          continue;
        } catch { /* it is missing or no longer matches (another model deployment included): publish it again below */ }
      }
      console.log(`Deploying ${agent.name} with Copilot harness and ${agent.skills.length} native Skills...`);
      publishWithRetry(() => command(['deploy', agent.name, '--environment', nativeEnvironment, '--no-prompt'], false));
      const published = json(['ai', 'agent', 'show', agent.name, '--environment', nativeEnvironment]);
      verifyNativeDefinition(published.versions?.latest?.definition, agent, nativeState.skills, state.azure.modelDeploymentName, { reasoningEffort });
      nativeState.agents[agent.key] = { name: agent.name, published, definitionHash: hash };
      save();
      if (!asked) { asked = true; checkModel(agent); }
    }
    // Recorded only when every selected agent carries it, so that a rerun that was cut short does not claim an effort that some agents never got.
    if (!options.agent) { nativeState.reasoningEffort = reasoningEffort; save(); }
  }
  console.log(deploy ? 'Native Skills and selected harness agents deployed.' : 'Native configuration rendered without cloud writes.');
}

if (isMain(import.meta.url)) {
  try {
    deployNative();
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Deploying the agents failed.');
    process.exitCode = 1;
  }
}

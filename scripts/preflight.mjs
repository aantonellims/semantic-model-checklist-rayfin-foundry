#!/usr/bin/env node
// Checks everything the deployment needs before it creates anything, and says how to fix what is missing.
//   node scripts/preflight.mjs --subscription <id> [--capacity-id <guid> | --workspace-id <guid>] [options]
// It accepts the options of scripts/deploy.mjs (see its --help), which cover both steps (scripts/provision.mjs and scripts/deploy-rayfin.mjs), and only reads: it never creates or changes a resource.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { azureToken, exec, fabric, GUID, log, root } from './lib/cli.mjs';

export const MIN_AZD = [1, 37, 0];
export const MIN_AZ = [2, 50, 0];
// The Rayfin CLI declares these Node.js lines in its engines field. Newer ones are allowed with a warning: the CLI and the app's build
// are not declared to support them, but they have not been seen to fail.
export const SUPPORTED_NODE_MAJORS = [20, 22, 24];
// Fabric capacities that can host Fabric items: F (and trial) SKUs and P1-P5. Power BI Embedded (A, EM) and Premium Per User (PP) cannot.
export const ELIGIBLE_SKU = /^(F\d+|FT\d+|P[1-5])$/i;

export const parseVersion = (text) => {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(String(text ?? ''));
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
};
export const atLeast = (version, minimum) => {
  if (!version) return false;
  for (let i = 0; i < 3; i++) if (version[i] !== minimum[i]) return version[i] > minimum[i];
  return true;
};
const nodeMajor = (version) => Number(String(version).replace(/^v/, '').split('.')[0]);
export const nodeSupported = (version = process.versions.node) => SUPPORTED_NODE_MAJORS.includes(nodeMajor(version));
export const nodeNewer = (version = process.versions.node) => nodeMajor(version) > Math.max(...SUPPORTED_NODE_MAJORS);

const check = (id, label, status, detail, fix) => ({ id, label, status, detail, ...(fix ? { fix } : {}) });

// ---------- Fabric capacity ----------
export const eligibleCapacities = (capacities) => capacities.filter((capacity) => capacity.state === 'Active' && ELIGIBLE_SKU.test(String(capacity.sku)));

export async function listCapacities(request = fabric) {
  const all = [];
  let continuation;
  do {
    const page = await request('GET', `/capacities${continuation ? `?continuationToken=${encodeURIComponent(continuation)}` : ''}`);
    if (page.status !== 200 || !Array.isArray(page.json?.value)) throw new Error(`Could not list Fabric capacities (HTTP ${page.status}).`);
    all.push(...page.json.value);
    continuation = page.json.continuationToken;
  } while (continuation);
  return all;
}

// Picks the capacity for a new workspace when --capacity-id was not given: the only active one the caller can use.
export function pickCapacity(capacities) {
  const usable = eligibleCapacities(capacities);
  if (usable.length === 1) return { capacity: usable[0] };
  const describe = (capacity) => `${capacity.displayName} (${capacity.sku}, ${capacity.region}) ${capacity.id}`;
  if (usable.length > 1) return { reason: `More than one Fabric capacity is active and usable, so none was picked for you:\n${usable.map((capacity) => `  - ${describe(capacity)}`).join('\n')}` };
  const paused = capacities.filter((capacity) => ELIGIBLE_SKU.test(String(capacity.sku)));
  return {
    reason: paused.length
      ? `Your Fabric capacities are paused (state Inactive): ${paused.map((capacity) => capacity.displayName).join(', ')}. Resume one in the Azure portal, then run again.`
      : 'No Fabric capacity (F SKU, trial or P1+) is available to you. Start a Fabric trial or create an F2 capacity, and make sure you are a capacity contributor.',
  };
}

export async function discoverCapacity({ fabric: request = fabric } = {}) {
  return pickCapacity(await listCapacities(request));
}

// ---------- model quota ----------
export function quotaCheck(usages, { model, capacity, sku = 'GlobalStandard', location }) {
  const row = (usages ?? []).find((usage) => usage?.name?.value === `OpenAI.${sku}.${model}`);
  if (!row) {
    return check('quota', 'Model quota', 'warn', `no ${sku} quota is listed for ${model} in ${location}; the deployment fails if the model is not offered there`,
      `Pick a region and model that are offered: az cognitiveservices usage list --location ${location} -o table`);
  }
  const free = Number(row.limit) - Number(row.currentValue);
  const detail = `${model} ${sku} in ${location}: ${free} of ${row.limit} (thousand tokens per minute) free, ${capacity} requested`;
  if (free >= Number(capacity)) return check('quota', 'Model quota', 'ok', detail);
  return check('quota', 'Model quota', 'fail', detail,
    free > 0 ? `Use --model-capacity ${free} (or less), another --location, or ask for more quota in the Azure portal (Quotas).` : 'Use another --location, or ask for more quota in the Azure portal (Quotas).');
}

// ---------- the checks ----------
const defaultRun = (command, args) => exec(command, args, { allowFailure: true });

export async function runPreflight(options, deps = {}) {
  const run = deps.run ?? defaultRun;
  const request = deps.fabric ?? fabric;
  const nodeVersion = deps.nodeVersion ?? process.versions.node;
  const checks = [];
  const phases = {
    azure: !options.skipAzure,
    agents: !options.skipAgents && !options.whatIf,
    rayfin: !options.skipRayfin && !options.whatIf,
  };
  const attempt = async (id, label, body) => {
    try {
      checks.push(await body());
    } catch (error) {
      checks.push(check(id, label, 'fail', error instanceof Error ? error.message.split('\n')[0] : String(error)));
    }
  };
  const json = (command, args) => {
    const result = run(command, [...args, '-o', 'json']);
    if (result.status !== 0) throw new Error((result.stderr || result.error?.message || `${command} failed`).replace(/\r/g, '').split('\n').filter((line) => line && !/^WARNING/.test(line)).pop() ?? `${command} failed`);
    return JSON.parse(result.stdout || 'null');
  };

  await attempt('node', 'Node.js', async () => {
    const shown = `v${nodeVersion.replace(/^v/, '')}`;
    if (nodeSupported(nodeVersion)) return check('node', 'Node.js', 'ok', shown);
    if (nodeNewer(nodeVersion)) return check('node', 'Node.js', 'warn', `${shown} is newer than the versions the Rayfin CLI declares support for (20, 22, 24)`, 'Continue; if the Rayfin step fails, install Node.js 24 LTS from https://nodejs.org and run again.');
    return check('node', 'Node.js', 'fail', `${shown} is not supported by the Rayfin CLI (needs 20, 22 or 24)`, 'Install Node.js 24 LTS from https://nodejs.org and open a new terminal.');
  });

  let account;
  await attempt('az', 'Azure CLI', async () => {
    const result = run('az', ['version', '-o', 'json']);
    if (result.status !== 0 || result.error) return check('az', 'Azure CLI', 'fail', 'az was not found', 'Install the Azure CLI: https://learn.microsoft.com/cli/azure/install-azure-cli');
    const version = parseVersion(JSON.parse(result.stdout || '{}')['azure-cli']);
    return atLeast(version, MIN_AZ)
      ? check('az', 'Azure CLI', 'ok', version.join('.'))
      : check('az', 'Azure CLI', 'fail', `${version?.join('.') ?? 'unknown version'} found, ${MIN_AZ.slice(0, 2).join('.')} or newer required`, 'Update it: az upgrade');
  });
  if (checks.at(-1)?.status === 'fail') return summarize(checks);

  await attempt('login', 'Azure sign-in', async () => {
    try {
      account = json('az', ['account', 'show']);
    } catch {
      return check('login', 'Azure sign-in', 'fail', 'not signed in', 'Run: az login   (add --tenant <tenant id> if you work in several tenants)');
    }
    return check('login', 'Azure sign-in', 'ok', `${account.user?.name ?? 'unknown account'} (tenant ${account.tenantId})`);
  });
  if (checks.at(-1)?.status === 'fail') return summarize(checks);

  if (options.subscription) {
    await attempt('subscription', 'Subscription', async () => {
      let subscription;
      try {
        subscription = json('az', ['account', 'show', '--subscription', options.subscription]);
      } catch {
        return check('subscription', 'Subscription', 'fail', `${options.subscription} is not available to ${account.user?.name}`,
          'List yours with: az account list -o table   (and az login --tenant <tenant id> if it is in another tenant)');
      }
      return subscription.state === 'Enabled'
        ? check('subscription', 'Subscription', 'ok', `${subscription.name} (${subscription.id})`)
        : check('subscription', 'Subscription', 'fail', `${subscription.name} is ${subscription.state}`, 'Choose an enabled subscription.');
    });
  } else {
    checks.push(check('subscription', 'Subscription', 'warn', `none given; the default is ${account.name}`, 'Pass --subscription <id> to deploy.'));
  }

  if (phases.azure && !options.whatIf) {
    await attempt('entra', 'Microsoft Entra', async () => {
      const principal = account.user?.type === 'servicePrincipal'
        ? run('az', ['ad', 'sp', 'show', '--id', account.user.name, '--query', 'id', '-o', 'tsv'])
        : run('az', ['ad', 'signed-in-user', 'show', '--query', 'id', '-o', 'tsv']);
      if (principal.status !== 0) return check('entra', 'Microsoft Entra', 'fail', 'cannot read your directory identity', 'Sign in again: az login');
      const apps = run('az', ['ad', 'app', 'list', '--filter', `displayName eq 'smc-preflight-probe'`, '--query', '[0].appId', '-o', 'tsv']);
      return apps.status === 0
        ? check('entra', 'Microsoft Entra', 'ok', 'can read app registrations (the deployment also needs to create two)')
        : check('entra', 'Microsoft Entra', 'fail', 'cannot read app registrations from Microsoft Graph', 'Sign in again (az login), and ask a tenant administrator for the Application Developer role if your tenant blocks app registration.');
    });
  }

  if (phases.azure) {
    const recorded = options.environment ? deps.state?.azure : undefined;
    if (recorded) {
      checks.push(check('quota', 'Model quota', 'ok', 'this environment is already deployed; its model deployment is part of the current usage'));
    } else {
      await attempt('quota', 'Model quota', async () => {
        const location = options.location ?? 'swedencentral';
        const usages = json('az', ['cognitiveservices', 'usage', 'list', '--location', location, ...(options.subscription ? ['--subscription', options.subscription] : [])]);
        return quotaCheck(usages, { model: options.model ?? 'gpt-5.4', capacity: options.modelCapacity ?? '500', location });
      });
    }
  }

  if (phases.agents) {
    await attempt('azd', 'Azure Developer CLI', async () => {
      const azd = options.azdPath ?? 'azd';
      const result = run(azd, ['version']);
      if (result.status !== 0 || result.error) {
        return check('azd', 'Azure Developer CLI', 'fail', `${azd} was not found`, 'Install azd 1.37 or newer: winget install microsoft.azd (Windows), brew install azd (macOS), curl -fsSL https://aka.ms/install-azd.sh | bash (Linux).');
      }
      const version = parseVersion(result.stdout);
      return atLeast(version, MIN_AZD)
        ? check('azd', 'Azure Developer CLI', 'ok', `${version.join('.')}${options.azdPath ? ` (${options.azdPath})` : ''}`)
        : check('azd', 'Azure Developer CLI', 'fail', `${version?.join('.') ?? 'unknown version'} found, ${MIN_AZD.join('.')} or newer required`,
          'Upgrade it (winget upgrade microsoft.azd / brew upgrade azd / the install script), or download a release from https://github.com/Azure/azure-dev/releases and pass --azd-path <azd executable>.');
    });
  }

  if (phases.rayfin) {
    await attempt('fabric', 'Fabric access', async () => {
      try {
        (deps.token ?? azureToken)('https://api.fabric.microsoft.com');
      } catch {
        return check('fabric', 'Fabric access', 'fail', 'no Fabric token can be issued for this sign-in', `Sign in with the account that uses Fabric: az login --tenant ${account.tenantId}`);
      }
      if (options.workspaceId) {
        if (!GUID.test(options.workspaceId)) return check('fabric', 'Fabric workspace', 'fail', `${options.workspaceId} is not a workspace id`, 'Use the GUID after /groups/ in the workspace URL.');
        const workspace = await request('GET', `/workspaces/${options.workspaceId}`);
        if (workspace.status !== 200) return check('fabric', 'Fabric workspace', 'fail', `workspace ${options.workspaceId} is not available to you (HTTP ${workspace.status})`, 'Check the id, and that you are an Admin or Member of the workspace.');
        if (!workspace.json.capacityId) return check('fabric', 'Fabric workspace', 'fail', `"${workspace.json.displayName}" has no capacity`, 'Assign an F2+ or trial capacity to it in the workspace settings, or use --capacity-id to create a new workspace.');
        const capacity = (await listCapacities(request).catch(() => [])).find((candidate) => candidate.id === workspace.json.capacityId);
        if (capacity && capacity.state !== 'Active') return check('fabric', 'Fabric workspace', 'fail', `"${workspace.json.displayName}" runs on ${capacity.displayName}, which is ${capacity.state}`, 'Resume the capacity in the Azure portal, then run again.');
        return check('fabric', 'Fabric workspace', 'ok', `"${workspace.json.displayName}"${capacity ? ` on ${capacity.displayName} (${capacity.sku})` : ''}`);
      }
      const capacities = await listCapacities(request);
      if (options.capacityId) {
        const chosen = capacities.find((capacity) => capacity.id.toLowerCase() === options.capacityId.toLowerCase());
        if (!chosen) return check('fabric', 'Fabric capacity', 'fail', `capacity ${options.capacityId} is not in the list of capacities you can use`, 'List yours with: node scripts/preflight.mjs, or in the Fabric admin portal (Capacity settings). You must be a capacity contributor.');
        if (chosen.state !== 'Active') return check('fabric', 'Fabric capacity', 'fail', `${chosen.displayName} is ${chosen.state}`, 'Resume it in the Azure portal, then run again.');
        if (!ELIGIBLE_SKU.test(String(chosen.sku))) return check('fabric', 'Fabric capacity', 'fail', `${chosen.displayName} is ${chosen.sku}, which cannot host Fabric items`, 'Use an F2+, trial or P1+ capacity.');
        return check('fabric', 'Fabric capacity', 'ok', `${chosen.displayName} (${chosen.sku}, ${chosen.region})`);
      }
      const picked = pickCapacity(capacities);
      return picked.capacity
        ? check('fabric', 'Fabric capacity', 'ok', `${picked.capacity.displayName} (${picked.capacity.sku}, ${picked.capacity.region}) is the only active one and will be used`)
        : check('fabric', 'Fabric capacity', 'fail', picked.reason, 'Pass --capacity-id <id> or --workspace-id <id>.');
    });

    await attempt('rayfin', 'Rayfin CLI', async () => {
      const installed = (deps.exists ?? fs.existsSync)(path.join(root, 'rayfin-app', 'node_modules', '@microsoft', 'rayfin-cli', 'package.json'));
      return installed
        ? check('rayfin', 'Rayfin CLI', 'ok', 'installed')
        : check('rayfin', 'Rayfin CLI', 'ok', 'will be installed by the deployment (npm ci in rayfin-app, a couple of minutes)');
    });
  }

  return summarize(checks);
}

function summarize(checks) {
  return { checks, ok: checks.every((entry) => entry.status !== 'fail') };
}

const MARKS = { ok: '[ ok ]', warn: '[warn]', fail: '[FAIL]' };
export function formatChecks(checks) {
  const width = Math.max(...checks.map((entry) => entry.label.length));
  const lines = checks.map((entry) => {
    const head = `  ${MARKS[entry.status]} ${entry.label.padEnd(width)}  ${entry.detail}`;
    return entry.fix && entry.status !== 'ok' ? `${head}\n         -> ${entry.fix}` : head;
  });
  const failed = checks.filter((entry) => entry.status === 'fail').length;
  const warned = checks.filter((entry) => entry.status === 'warn').length;
  lines.push(failed ? `\n${failed} problem${failed > 1 ? 's' : ''} to fix before deploying.` : `\nReady to deploy${warned ? ` (${warned} warning${warned > 1 ? 's' : ''})` : ''}.`);
  lines.push('Not checked from here: the Fabric tenant setting "Users can use the Power BI Model Context Protocol server endpoint" must be on for the people who will use the app.');
  return lines.join('\n');
}

async function main() {
  const { parseArgs } = await import('./deploy.mjs');
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log('Usage: node scripts/preflight.mjs --subscription <id> [--capacity-id <guid> | --workspace-id <guid>] [--location <region>] [--model <name>] [--model-capacity <n>] [--azd-path <path>]\nSame options as scripts/deploy.mjs; nothing is created.');
    return;
  }
  const result = await runPreflight(options);
  log(formatChecks(result.checks));
  process.exitCode = result.ok ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error(error instanceof Error ? error.message : 'Preflight failed.'); process.exitCode = 1; });
}

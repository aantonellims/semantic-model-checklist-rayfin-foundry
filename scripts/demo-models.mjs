#!/usr/bin/env node
// Builds two demo semantic models of the fictional retailer "Aurora Retail" in a NEW (or an earlier created) Fabric workspace: "Aurora Retail - Generic", built the way an analyst's model
// grows, and "Aurora Retail - AI Ready", the same data built with best practices and prepared for AI. The data is synthetic, deterministic and embedded in the partitions of the models,
// so they need no data source, credentials or connection. Each model is created (or updated in place, keeping its item id), refreshed and verified: row counts, every measure, totals that must be
// identical in both, how the measures behave under a slicer or a direct filter (AI ready model), and the definition read back.
//   node scripts/demo-models.mjs [--workspace-name "SMC Demo - Aurora Retail"] [--capacity-id <guid> | --capacity "<display name>"] [--admin-id <guid>] [--admin-group-id <guid>]
//                                [--models generic,ai-ready] [--recreate] [--no-report] [--out-dir .demo] [--manifest <file>] [--dry-run]
// The only writes are: creating the workspace (once, on an Active capacity that was named, or that is the only Active one the account can see), adding as Admin the Entra users and groups that were
// asked for with --admin-id and --admin-group-id (nobody by default), creating, updating, refreshing, querying and deleting semantic models inside it, creating or updating, inside it, the one
// report that is bound to the AI ready model (the page that verified answers are made from, see demo/report.mjs), and switching that model to the large semantic model storage format, which
// Power BI needs before verified answers can be made. Nothing else of Fabric is changed: no capacity is paused, resumed, scaled or assigned, and no other workspace or item is written.
import fs from 'node:fs';
import path from 'node:path';
import { GUID, azureToken, hideSecrets, isMain, root, sleep } from './lib/cli.mjs';
import { DEFAULT_SEED, generateData } from './demo/data.mjs';
import { buildDefinition, toApiParts } from './demo/tmdl.mjs';
import { REPORT_KEY, REPORT_NAME, buildReport, checkReport, compareReportRoundTrip } from './demo/report.mjs';
import { acceptedDependencies, checkSpec, compareRoundTrip, validateWithApp } from './demo/validate.mjs';

export const DEFAULT_WORKSPACE_NAME = 'SMC Demo - Aurora Retail';
const FABRIC_AUDIENCE = 'https://api.fabric.microsoft.com';
const POWER_BI_AUDIENCE = 'https://analysis.windows.net/powerbi/api';
const FABRIC_API = 'https://api.fabric.microsoft.com/v1';
const POWER_BI_API = 'https://api.powerbi.com/v1.0/myorg';
const TOKEN_HOSTS = /^(?:api\.fabric\.microsoft\.com|api\.powerbi\.com|(?:[a-z0-9-]+\.)+analysis\.windows\.net)$/i;
// Queries are sent one at a time with this gap, and a request that the service blocks (HTTP 429 or 503) waits for the time that it states, at most MAX_THROTTLE_WAIT seconds each time.
export const QUERY_GAP_MS = 1000;
const MAX_THROTTLE_WAIT = 30 * 60;
const THROTTLE_ATTEMPTS = 12;
const TIME_AFTER_UNTIL = /until:?\s*(\d{1,4}[/-]\d{1,2}[/-]\d{1,4}[T\s]+\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:\s*[AP]M)?Z?)/i;

/**
 * Seconds to wait after HTTP 429 or 503: the Retry-After header (seconds or a date), else the time in the message ("Request is blocked ... until: 11/20/2026 9:30:15 PM (UTC)"), else a growing
 * default. One second is added so that the request does not go out at the very moment the block ends.
 */
export function throttleDelay({ retryAfter, text = '', attempt = 1, now = Date.now() } = {}) {
  const header = String(retryAfter ?? '').trim();
  if (/^\d+$/.test(header)) return Number(header) + 1;
  const stated = header ? Date.parse(header) : Number.NaN;
  const inText = TIME_AFTER_UNTIL.exec(String(text))?.[1];
  const until = Number.isFinite(stated) ? stated : inText ? Date.parse(/Z$/i.test(inText) ? inText : `${inText} UTC`) : Number.NaN;
  return Number.isFinite(until) ? Math.max(1, Math.ceil((until - now) / 1000) + 1) : 5 * attempt;
}
export const MODEL_KEYS = ['generic', 'ai-ready'];
const BUILDERS = {
  generic: async () => (await import('./demo/generic-model.mjs')).buildGeneric,
  'ai-ready': async () => (await import('./demo/ai-ready-model.mjs')).buildAiReady,
};

const HELP = `Usage: node scripts/demo-models.mjs [options]

Builds "Aurora Retail - Generic" and "Aurora Retail - AI Ready" (same synthetic data, the first built the way an analyst's model grows, the second prepared for AI) in a Fabric
workspace, refreshes them and verifies them. The data is embedded in the models: no data source, no credentials.

  --workspace-name "<name>"  The workspace to use; it is created when it does not exist (default "${DEFAULT_WORKSPACE_NAME}"). Only this workspace is written to, and a workspace
                             that exists is used as it is.
  --capacity-id <guid>       The capacity of a new workspace, by id. It must be Active: this script never resumes, pauses, scales or assigns a capacity.
  --capacity "<name>"        The same, by display name. With neither option the capacities that the account can see are read: when exactly one is Active it is used, otherwise the
                             script stops and lists them (name, id, state, SKU). Not needed when the workspace exists.
  --admin-id <guid>          Add this Entra user (its object id) to the demo workspace as Admin, unless it is a member already. Can be repeated. The account that creates the
                             workspace is its Admin already.
  --admin-group-id <guid>    The same for an Entra group (its object id). By default nobody is added.
  --models <list>            Which models to build: generic, ai-ready or both separated by a comma (default generic,ai-ready).
  --recreate                 Delete the model of that name in the demo workspace and create it again. Without it an existing model gets the new definition and keeps its verified answers.
                             A model that is created again has none, which Power BI keeps with the model (the report is bound to the new model by this run).
  --no-report                Do not create or update the report of the AI ready model ("${REPORT_NAME}"), the page that its verified answers are made from. The AI ready model is
                             switched to the large semantic model storage format either way: Power BI makes verified answers only for a model that uses it.
  --out-dir <folder>         Also write the generated definitions (and a summary) to this folder (default .demo in this repository, which git ignores).
  --manifest <file>          The JSON file that receives the workspace, the models, the row counts and the check results (default <out-dir>/manifest.json).
  --seed <n>                 The seed of the synthetic data (default ${DEFAULT_SEED}); the same seed always gives the same data.
  --app-dist <folder>        The compiled functions of the checklist app (rayfin-app/packages/functions/dist): when present its own parsers validate the AI ready model
                             before it is uploaded (default: SMC_APP_DIST, else the dist folder of this repository when it was built).
  --dry-run                  Generate and validate locally and write --out-dir. It also says what a real run would do with the workspace, the capacity and the admins: that only
                             reads from Fabric (nothing is written there), and without a sign-in it says so and still succeeds.
  --help                     This text.
`;

export function parseDemoArgs(argv) {
  const options = { workspaceName: DEFAULT_WORKSPACE_NAME, models: [...MODEL_KEYS], recreate: false, report: true, outDir: path.join(root, '.demo'), seed: DEFAULT_SEED, dryRun: false, adminIds: [], adminGroupIds: [] };
  const withValue = {
    '--workspace-name': 'workspaceName', '--capacity-id': 'capacityId', '--capacity': 'capacityName', '--models': 'models', '--out-dir': 'outDir', '--manifest': 'manifest', '--seed': 'seed', '--app-dist': 'appDist',
  };
  const repeatable = { '--admin-id': 'adminIds', '--admin-group-id': 'adminGroupIds' };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help') options.help = true;
    else if (arg === '--recreate') options.recreate = true;
    else if (arg === '--no-report') options.report = false;
    else if (arg === '--dry-run') options.dryRun = true;
    else if (arg in withValue || arg in repeatable) {
      const value = argv[++i];
      if (value === undefined || value.startsWith('--')) throw new Error(`Missing value for ${arg}`);
      if (arg in repeatable) options[repeatable[arg]].push(value);
      else options[withValue[arg]] = value;
    } else if (arg.startsWith('--')) throw new Error(`Unknown option: ${arg}`);
    else throw new Error(`Unexpected argument: ${arg}`);
  }
  if (options.help) return options;
  options.workspaceName = options.workspaceName.trim();
  if (!options.workspaceName || options.workspaceName.length > 256) throw new Error('--workspace-name must be 1 to 256 characters.');
  if (options.capacityId !== undefined && options.capacityName !== undefined) throw new Error('Give --capacity-id or --capacity, not both.');
  if (options.capacityId !== undefined) {
    if (!GUID.test(options.capacityId)) throw new Error('--capacity-id must be a GUID.');
    options.capacityId = options.capacityId.toLowerCase();
  }
  if (options.capacityName !== undefined) {
    options.capacityName = options.capacityName.trim();
    if (!options.capacityName) throw new Error('--capacity needs the display name of a capacity.');
  }
  // The principals that are added as Admin: only these may be, and the write guard checks every one against this list.
  options.admins = [];
  for (const [flag, ids, type] of [['--admin-id', options.adminIds, 'User'], ['--admin-group-id', options.adminGroupIds, 'Group']]) {
    for (const value of ids) {
      if (!GUID.test(value)) throw new Error(`${flag} must be the object id of an Entra ${type.toLowerCase()}, a GUID.`);
      const id = value.toLowerCase();
      if (!options.admins.some((admin) => admin.id === id && admin.type === type)) options.admins.push({ id, type });
    }
  }
  delete options.adminIds;
  delete options.adminGroupIds;
  const models = typeof options.models === 'string' ? options.models.split(',').map((key) => key.trim().toLowerCase()).filter(Boolean) : options.models;
  const unknown = models.filter((key) => !MODEL_KEYS.includes(key));
  if (!models.length || unknown.length) throw new Error(`--models takes ${MODEL_KEYS.join(' and/or ')}${unknown.length ? ` (not: ${unknown.join(', ')})` : ''}.`);
  options.models = MODEL_KEYS.filter((key) => models.includes(key));
  options.seed = Number(options.seed);
  if (!Number.isInteger(options.seed) || options.seed < 0) throw new Error('--seed must be a whole number of at least 0.');
  options.outDir = path.resolve(options.outDir);
  options.manifest = path.resolve(options.manifest ?? path.join(options.outDir, 'manifest.json'));
  options.appDist = options.appDist ?? process.env.SMC_APP_DIST ?? path.join(root, 'rayfin-app', 'packages', 'functions', 'dist');
  return options;
}

// ---------- the capacity of a new workspace ----------
const capacityRow = (name, id, state, sku) => `  ${String(name ?? '').padEnd(30)} ${String(id ?? '').padEnd(36)}  ${String(state ?? '').padEnd(9)} ${sku ?? ''}`.trimEnd();
/** Every capacity as name, id, state and SKU, the Active ones first. */
export const capacityTable = (capacities) => [
  capacityRow('Name', 'Id', 'State', 'SKU'),
  ...[...capacities].sort((a, b) => (b.state === 'Active') - (a.state === 'Active') || String(a.displayName ?? '').localeCompare(String(b.displayName ?? ''))).map((capacity) => capacityRow(capacity.displayName, capacity.id, capacity.state, capacity.sku)),
].join('\n');

/**
 * The capacity for a new workspace, from the capacities the account can see: the one that --capacity-id or --capacity names or, with neither, the only Active one. A capacity that is not Active
 * is refused (this script never resumes, pauses, scales or assigns one), and so is a choice it cannot make: the message then lists every capacity (name, id, state, SKU).
 */
export function chooseCapacity(capacities, { capacityId, capacityName } = {}) {
  const table = capacityTable(capacities);
  const ask = 'name the one for the new workspace with --capacity-id <guid> or --capacity "<display name>"';
  if (capacityId || capacityName) {
    const matches = capacities.filter((capacity) => (capacityId ? String(capacity.id).toLowerCase() === capacityId.toLowerCase() : String(capacity.displayName ?? '').toLowerCase() === capacityName.toLowerCase()));
    const wanted = capacityId ? `with the id ${capacityId}` : `named "${capacityName}"`;
    if (!matches.length) throw new Error(`No capacity ${wanted} is visible to this account. The capacities it can see:\n${table}`);
    if (matches.length > 1) throw new Error(`${matches.length} capacities are ${wanted}: use --capacity-id.\n${capacityTable(matches)}`);
    const [capacity] = matches;
    if (capacity.state !== 'Active') {
      throw new Error(`The capacity ${capacity.displayName} (${capacity.id}) is ${capacity.state}, not Active. This script never resumes, pauses, scales or assigns a capacity: resume it yourself or choose an Active one.\n${table}`);
    }
    return capacity;
  }
  const active = capacities.filter((capacity) => capacity.state === 'Active');
  if (active.length === 1) return active[0];
  if (!capacities.length) throw new Error('This account can see no capacity, so there is nowhere to create the workspace: ask for access to an Active capacity.');
  throw new Error(active.length
    ? `${active.length} of the ${capacities.length} capacities that this account can see are Active, so the script cannot choose: ${ask}.\n${table}`
    : `None of the ${capacities.length} capacities that this account can see is Active, and this script never resumes one: resume a capacity yourself, then ${ask}.\n${table}`);
}

/** How the capacity of a new workspace is chosen, in words. */
const capacityChoice = (options) => (options.capacityId ? 'named by --capacity-id' : options.capacityName ? 'named by --capacity' : 'the only Active capacity this account can see');
const adminList = (admins) => admins.map((admin) => `${admin.id} (${admin.type}${admin.result ? `, ${admin.result}` : ''})`).join('; ');

// ---------- what the script may write ----------
const GUID_RE = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
/** The value of `targetStorageMode` for the large semantic model storage format (the other value is `Abf`, the small format). */
const LARGE_STORAGE = 'PremiumFiles';

/**
 * Throws for any request that changes something or asks the service to work (getDefinition, refreshes and executeQueries are POSTs), unless it is one the script makes: creating the demo
 * workspace once, on the capacity that was chosen; adding to the demo workspace, as Admin, a user or group that was asked for with --admin-id or --admin-group-id (context.admins); and, inside
 * the demo workspace only, creating, updating, reading and deleting a semantic model, refreshing it and running a DAX query on it, switching it to the large storage format (one setting, nothing
 * else of the model), and creating, updating and reading a report (never deleting one). Reads (GET) are not restricted.
 */
export function assertAllowedDemoWrite(method, url, body, context) {
  const verb = String(method).toUpperCase();
  if (verb === 'GET' || verb === 'HEAD') return;
  const target = new URL(url);
  const route = target.pathname.toLowerCase().replace(/\/+$/, '');
  const workspace = context.workspaceId?.toLowerCase();
  const on = (host, allowedVerb, pattern) => target.protocol === 'https:' && target.hostname === host && verb === allowedVerb && new RegExp(`^${pattern}$`).test(route);
  const inWorkspace = workspace && /^[0-9a-f-]{36}$/.test(workspace);
  const requested = (principal) => (context.admins ?? []).some((admin) => admin.type === principal?.type && String(admin.id).toLowerCase() === String(principal?.id ?? '').toLowerCase());
  const allowed = [
    !workspace && context.capacityId && body?.capacityId?.toLowerCase() === context.capacityId.toLowerCase() && body?.displayName === context.workspaceName && on('api.fabric.microsoft.com', 'POST', '/v1/workspaces'),
    inWorkspace && body?.role === 'Admin' && requested(body?.principal) && on('api.fabric.microsoft.com', 'POST', `/v1/workspaces/${workspace}/roleassignments`),
    inWorkspace && on('api.fabric.microsoft.com', 'POST', `/v1/workspaces/${workspace}/semanticmodels`),
    inWorkspace && on('api.fabric.microsoft.com', 'POST', `/v1/workspaces/${workspace}/semanticmodels/${GUID_RE}/(?:getdefinition|updatedefinition)`),
    inWorkspace && on('api.fabric.microsoft.com', 'DELETE', `/v1/workspaces/${workspace}/semanticmodels/${GUID_RE}`),
    inWorkspace && on('api.fabric.microsoft.com', 'POST', `/v1/workspaces/${workspace}/reports`),
    inWorkspace && on('api.fabric.microsoft.com', 'POST', `/v1/workspaces/${workspace}/reports/${GUID_RE}/(?:getdefinition|updatedefinition)`),
    inWorkspace && on('api.powerbi.com', 'POST', `/v1.0/myorg/groups/${workspace}/datasets/${GUID_RE}/(?:refreshes|executequeries)`),
    inWorkspace && Object.keys(body ?? {}).join() === 'targetStorageMode' && body.targetStorageMode === LARGE_STORAGE && on('api.powerbi.com', 'PATCH', `/v1.0/myorg/groups/${workspace}/datasets/${GUID_RE}`),
  ];
  if (allowed.some(Boolean)) return;
  throw new Error(`Refused: ${verb} ${target.hostname}${target.pathname} is not a change this script makes.`);
}

// ---------- Fabric and Power BI ----------
function errorText({ status, json, text }) {
  const error = json?.error ?? json ?? {};
  const details = (error['pbi.error']?.details ?? []).map((detail) => detail?.detail?.value).filter(Boolean);
  const message = [error.errorCode, error.code, error.message, ...(error.moreDetails ?? []).map((detail) => detail?.message), ...details, json === undefined ? text : undefined]
    .filter((value) => typeof value === 'string' && value.trim());
  return hideSecrets(`HTTP ${status}${message.length ? `: ${[...new Set(message)].join(' - ')}` : ''}`).slice(0, 2000);
}

function refreshFailure(refresh) {
  let code;
  let details = [];
  try {
    const { error } = JSON.parse(refresh.serviceExceptionJson);
    code = error?.code;
    details = (error?.['pbi.error']?.details ?? []).map((detail) => detail?.detail?.value);
  } catch { /* the messages say it */ }
  const lines = [...new Set([...details, ...(refresh.messages ?? []).map((message) => message.message ?? message.code)].filter(Boolean))];
  return hideSecrets([code, ...lines.slice(0, 4)].filter(Boolean).join(' | ') || String(refresh.serviceExceptionJson ?? 'no message')).slice(0, 1500);
}

export function createDemoApi(context) {
  const tokens = new Map();
  const token = (audience) => {
    const cached = tokens.get(audience);
    if (cached && cached.until > Date.now()) return cached.value;
    const value = azureToken(audience);
    tokens.set(audience, { value, until: Date.now() + 20 * 60_000 });
    return value;
  };

  async function call(method, url, { audience = FABRIC_AUDIENCE, body, repeat = method === 'GET' } = {}) {
    assertAllowedDemoWrite(method, url, body, context);
    const { hostname, protocol } = new URL(url);
    if (protocol !== 'https:' || !TOKEN_HOSTS.test(hostname)) throw new Error(`Refusing to send a token to ${hostname}.`);
    for (let attempt = 1; ; attempt++) {
      let response;
      try {
        response = await fetch(url, {
          method, headers: { Authorization: `Bearer ${token(audience)}`, 'Content-Type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(300_000),
        });
      } catch (error) {
        if (repeat && attempt < 4) { await sleep(2000 * attempt); continue; }
        throw new Error(`${method} ${hostname} got no answer (${error?.cause?.code ?? error?.message}).`);
      }
      // 429 and 503 say the request was not taken, so it is asked again even when it creates something, after the time that the service states.
      if ([429, 503].includes(response.status) && attempt < THROTTLE_ATTEMPTS) {
        const seconds = Math.min(MAX_THROTTLE_WAIT, throttleDelay({ retryAfter: response.headers.get('retry-after'), text: await response.text().catch(() => ''), attempt }));
        context.say?.(`  The service asked to wait (HTTP ${response.status}): waiting ${seconds} s.`);
        await sleep(seconds * 1000);
        continue;
      }
      const text = await response.text();
      let json;
      try { json = text ? JSON.parse(text) : undefined; } catch { json = undefined; }
      return { status: response.status, headers: response.headers, json, text };
    }
  }

  // Queries go one at a time, at least QUERY_GAP_MS after the end of the one before: Power BI blocks a caller that asks too often.
  let queryQueue = Promise.resolve();
  let lastQueryEnd = 0;
  const paced = (task) => {
    const run = queryQueue.then(async () => {
      const wait = lastQueryEnd + (context.queryGapMs ?? QUERY_GAP_MS) - Date.now();
      if (wait > 0) await sleep(wait);
      try { return await task(); } finally { lastQueryEnd = Date.now(); }
    });
    queryQueue = run.catch(() => {});
    return run;
  };

  // The answer of a request that can be a long running operation: done at once (200/201), or 202 with the address to follow.
  async function finish(what, first, { result = false, minutes = 20 } = {}) {
    if (first.status === 200 || first.status === 201) return first.json;
    if (first.status !== 202) throw new Error(`${what} failed (${errorText(first)})`);
    const location = first.headers.get('location');
    if (!location) throw new Error(`${what}: the service accepted the request but gave no address to follow.`);
    const deadline = Date.now() + minutes * 60_000;
    for (;;) {
      await sleep(2000);
      const poll = await call('GET', location);
      if (poll.status !== 200) throw new Error(`${what}: asking for the state failed (${errorText(poll)})`);
      const state = poll.json?.status;
      if (state === 'Succeeded') {
        if (!result) return undefined;
        const answer = await call('GET', poll.headers.get('location') ?? `${location.replace(/\/+$/, '')}/result`);
        if (answer.status !== 200) throw new Error(`${what}: reading the result failed (${errorText(answer)})`);
        return answer.json;
      }
      if (state === 'Failed' || state === 'Cancelled') throw new Error(`${what} ${state.toLowerCase()}: ${hideSecrets([poll.json.error?.errorCode, poll.json.error?.message].filter(Boolean).join(' - ')).slice(0, 2000)}`);
      if (Date.now() > deadline) throw new Error(`${what} did not finish within ${minutes} minutes (last state: ${state ?? 'unknown'}).`);
    }
  }

  async function list(route) {
    const items = [];
    let continuation;
    do {
      const page = await call('GET', `${FABRIC_API}${route}${continuation ? `${route.includes('?') ? '&' : '?'}continuationToken=${encodeURIComponent(continuation)}` : ''}`);
      if (page.status !== 200) throw new Error(`Listing ${route} failed (${errorText(page)})`);
      items.push(...(page.json?.value ?? []));
      continuation = page.json?.continuationToken;
    } while (continuation);
    return items;
  }

  const models = () => `${FABRIC_API}/workspaces/${context.workspaceId}/semanticModels`;
  const reports = () => `${FABRIC_API}/workspaces/${context.workspaceId}/reports`;
  return {
    async findWorkspace(name) {
      const found = (await list('/workspaces')).filter((workspace) => workspace.displayName === name);
      if (found.length > 1) throw new Error(`${found.length} workspaces are named "${name}": give another --workspace-name.`);
      return found[0];
    },
    async capacities() {
      return list('/capacities');
    },
    async createWorkspace(displayName, capacityId) {
      const created = await call('POST', `${FABRIC_API}/workspaces`, { body: { displayName, capacityId } });
      if (created.status !== 201 && created.status !== 200) throw new Error(`Creating the workspace failed (${errorText(created)})`);
      return created.json;
    },
    roleAssignments: (workspaceId) => list(`/workspaces/${workspaceId}/roleAssignments`),
    async addAdmin(principal) {
      const added = await call('POST', `${FABRIC_API}/workspaces/${context.workspaceId}/roleAssignments`, { body: { principal: { id: principal.id, type: principal.type }, role: 'Admin' } });
      if (added.status !== 200 && added.status !== 201) throw new Error(`Adding ${principal.id} as Admin failed (${errorText(added)})`);
    },
    async findModel(name) {
      return (await list(`/workspaces/${context.workspaceId}/semanticModels`)).find((item) => item.displayName.toLowerCase() === name.toLowerCase());
    },
    async deleteModel(id, name) {
      const answer = await call('DELETE', `${models()}/${id}`, { repeat: true });
      if (answer.status !== 200 && answer.status !== 404) throw new Error(`Deleting the semantic model failed (${errorText(answer)})`);
      for (let waited = 0; waited < 90_000 && await this.findModel(name); waited += 3000) await sleep(3000);
    },
    async createModel(displayName, parts) {
      const created = await finish('Creating the semantic model', await call('POST', models(), { body: { displayName, definition: { parts } } }), { result: true });
      return created.id ?? (await this.findModel(displayName))?.id;
    },
    async updateModel(id, parts) {
      await finish('Updating the semantic model', await call('POST', `${models()}/${id}/updateDefinition`, { body: { definition: { parts } } }));
    },
    async getDefinition(id) {
      const answer = await finish('Reading the definition', await call('POST', `${models()}/${id}/getDefinition?format=TMDL`, { repeat: true }), { result: true });
      if (!Array.isArray(answer?.definition?.parts)) throw new Error('Reading the definition returned no parts.');
      return answer.definition.parts.map((part) => ({ path: part.path, text: Buffer.from(part.payload, 'base64').toString('utf8') }));
    },
    async findReport(name) {
      return (await list(`/workspaces/${context.workspaceId}/reports`)).find((item) => item.displayName.toLowerCase() === name.toLowerCase());
    },
    async createReport(displayName, parts) {
      const created = await finish('Creating the report', await call('POST', reports(), { body: { displayName, definition: { parts } } }), { result: true });
      return created?.id ?? (await this.findReport(displayName))?.id;
    },
    async updateReport(id, parts) {
      await finish('Updating the report', await call('POST', `${reports()}/${id}/updateDefinition`, { body: { definition: { parts } } }));
    },
    async getReportDefinition(id) {
      const answer = await finish('Reading the report definition', await call('POST', `${reports()}/${id}/getDefinition`, { repeat: true }), { result: true });
      if (!Array.isArray(answer?.definition?.parts)) throw new Error('Reading the report definition returned no parts.');
      return answer.definition.parts.map((part) => ({ path: part.path, text: Buffer.from(part.payload, 'base64').toString('utf8') }));
    },
    // A full refresh; resolves when it completed, rejects with the message of the service when it did not.
    async refresh(id) {
      const base = `${POWER_BI_API}/groups/${context.workspaceId}/datasets/${id}/refreshes`;
      const started = Date.now();
      const post = await call('POST', base, { audience: POWER_BI_AUDIENCE, body: { type: 'full' } });
      if (post.status !== 200 && post.status !== 202) throw new Error(`Starting the refresh failed (${errorText(post)})`);
      const requestId = post.headers.get('x-ms-request-id') ?? post.headers.get('requestid');
      const location = post.headers.get('location');
      const statusUrl = location && TOKEN_HOSTS.test(new URL(location).hostname) ? location : requestId ? `${base}/${requestId}` : `${base}?$top=1`;
      for (;;) {
        await sleep(3000);
        const answer = await call('GET', statusUrl, { audience: POWER_BI_AUDIENCE });
        if (answer.status === 404 && Date.now() - started < 60_000) continue;
        if (answer.status !== 200 && answer.status !== 202) throw new Error(`Asking for the state of the refresh failed (${errorText(answer)})`);
        const refresh = answer.json?.value ? answer.json.value[0] : answer.json;
        const state = refresh?.status;
        if (state === 'Completed') return { seconds: (Date.now() - started) / 1000 };
        if (['Failed', 'Cancelled', 'TimedOut', 'Disabled'].includes(state)) throw new Error(`The refresh ${state.toLowerCase()}: ${refreshFailure(refresh)}`);
        if (Date.now() - started > 30 * 60_000) throw new Error(`The refresh did not finish within 30 minutes (last state: ${state ?? 'unknown'}).`);
      }
    },
    // The storage format of a model, as the Power BI service names it: `Abf` (small) or `PremiumFiles` (large).
    async storageMode(id) {
      const answer = await call('GET', `${POWER_BI_API}/groups/${context.workspaceId}/datasets/${id}`, { audience: POWER_BI_AUDIENCE });
      if (answer.status !== 200) throw new Error(`Reading the storage format failed (${errorText(answer)})`);
      return answer.json?.targetStorageMode;
    },
    async useLargeStorage(id) {
      const answer = await call('PATCH', `${POWER_BI_API}/groups/${context.workspaceId}/datasets/${id}`, { audience: POWER_BI_AUDIENCE, repeat: true, body: { targetStorageMode: LARGE_STORAGE } });
      if (![200, 202, 204].includes(answer.status)) throw new Error(`Turning on the large storage format failed (${errorText(answer)})`);
    },
    async dax(id, query) {
      return paced(async () => {
        const answer = await call('POST', `${POWER_BI_API}/groups/${context.workspaceId}/datasets/${id}/executeQueries`, {
          audience: POWER_BI_AUDIENCE, repeat: true, body: { queries: [{ query }], serializerSettings: { includeNulls: true } },
        });
        if (answer.status !== 200) throw new Error(errorText(answer));
        const result = answer.json?.results?.[0];
        if (result?.error) throw new Error(hideSecrets(JSON.stringify(result.error)).slice(0, 800));
        return result?.tables?.[0]?.rows ?? [];
      });
    },
  };
}

// ---------- verification ----------
const daxText = (text) => `"${String(text).replace(/"/g, '""')}"`;
const daxTable = (name) => `'${String(name).replace(/'/g, "''")}'`;
const daxMeasure = (name) => `[${String(name).replace(/\]/g, ']]')}]`;

/** Evaluates scalar DAX expressions in one query, and one by one when that fails, to say which one does. Returns a Map of the key to a value or an `error:` text. */
async function evaluateScalars(api, id, items) {
  const values = new Map();
  try {
    const [row] = await api.dax(id, `EVALUATE ROW(${items.map((item, index) => `"v${index}", ${item.dax}`).join(', ')})`);
    items.forEach((item, index) => values.set(item.key, row?.[`[v${index}]`] ?? null));
  } catch {
    for (const item of items) {
      try { values.set(item.key, (await api.dax(id, `EVALUATE ROW("v", ${item.dax})`))[0]?.['[v]'] ?? null); } catch (error) { values.set(item.key, `error: ${error.message}`); }
    }
  }
  return values;
}

async function rowCounts(api, id, tables) {
  const counts = new Map();
  try {
    const rows = await api.dax(id, `EVALUATE UNION(${tables.map((table) => `ROW("t", ${daxText(table)}, "n", COUNTROWS(${daxTable(table)}))`).join(', ')})`);
    for (const row of rows) counts.set(row['[t]'], Number(row['[n]'] ?? 0));
  } catch {
    for (const table of tables) {
      try { counts.set(table, Number((await api.dax(id, `EVALUATE ROW("n", COUNTROWS(${daxTable(table)}))`))[0]?.['[n]'] ?? 0)); } catch (error) { counts.set(table, `error: ${error.message}`); }
    }
  }
  return counts;
}

export async function verifyModel(api, id, built, say) {
  const problems = [];
  const { checks } = built;
  const counts = await rowCounts(api, id, Object.keys(checks.rowCounts));
  const rows = Object.entries(checks.rowCounts).map(([table, expected]) => ({ table, expected, actual: counts.get(table) }));
  for (const row of rows) if (row.actual !== row.expected) problems.push(`Table ${row.table} has ${row.actual} rows, expected ${row.expected}.`);

  const contexts = checks.contexts ?? {};
  const values = await evaluateScalars(api, id, checks.measures.map((name) => ({ key: name, dax: contexts[name] ? `CALCULATE(${daxMeasure(name)}, ${contexts[name]})` : daxMeasure(name) })));
  const measures = [...values].map(([name, value]) => ({ name, value, ...(contexts[name] ? { context: contexts[name] } : {}) }));
  for (const { name, value } of measures) {
    const isDate = checks.dateMeasures?.includes(name) && typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value);
    if (!isDate && (typeof value !== 'number' || !Number.isFinite(value))) problems.push(`Measure [${name}] does not return a number (${value}).`);
    else if (checks.plausible?.[name] && (value < checks.plausible[name][0] || value > checks.plausible[name][1])) problems.push(`Measure [${name}] returns ${value}, outside the plausible range ${checks.plausible[name].join(' to ')}.`);
  }

  // Each check evaluates one DAX expression against what the rows say; null stands for blank, a string for a date (the model answers with a date and time).
  const compare = async (list) => {
    const evaluated = await evaluateScalars(api, id, list.map((check) => ({ key: check.label, dax: check.dax })));
    return list.map((check) => {
      const actual = evaluated.get(check.label);
      const tolerance = check.tolerance ?? 0.005;
      const ok = check.expected === null ? actual === null
        : typeof check.expected === 'string' ? typeof actual === 'string' && actual.startsWith(check.expected)
          : typeof actual === 'number' && Math.abs(actual - check.expected) <= tolerance;
      const show = (value) => (value === null ? 'blank' : value);
      if (!ok) problems.push(`${check.label}: the model returns ${show(actual)}, the data says ${show(check.expected)}.`);
      return { label: check.label, expected: check.expected, actual, ok };
    });
  };
  const reconcile = await compare(checks.reconcile);
  const filters = await compare(checks.filters ?? []);
  say(`  rows      ${rows.map((row) => `${row.table} ${row.actual}`).join(', ')}`);
  say(`  measures  ${measures.filter((measure) => typeof measure.value === 'number' || checks.dateMeasures?.includes(measure.name)).length} of ${measures.length} return a value`);
  say(`  totals    ${reconcile.filter((check) => check.ok).length} of ${reconcile.length} agree with the data`);
  if (filters.length) say(`  filters   ${filters.filter((check) => check.ok).length} of ${filters.length} behave as expected under a slicer or a direct filter`);
  return { rows, measures, reconcile, filters, problems };
}

// ---------- the run ----------
function writeDefinition(outDir, key, parts) {
  const base = path.join(outDir, key);
  fs.rmSync(base, { recursive: true, force: true });
  for (const part of parts) {
    const file = path.join(base, ...part.path.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, part.text);
  }
  return base;
}

const number = (value) => (typeof value === 'number' ? value.toLocaleString('en-US', { maximumFractionDigits: 2 }) : String(value));
/** The model id that the report files written by --dry-run are bound to: no model exists then. */
const PLACEHOLDER_MODEL_ID = '00000000-0000-0000-0000-000000000000';

/**
 * Power BI makes verified answers only for a model that uses the large semantic model storage format: in Prep data for AI the page is greyed out, under a banner that offers a button, until
 * it does. The AI ready model is switched to it, once, before its refresh (an in-place update and a refresh keep it afterwards). It is not fatal when this does not work, because nothing else
 * of the demo depends on it: the result says so and the person turns it on in Prep data for AI. Resolves to { state, error? }.
 */
export async function ensureLargeStorage(api, modelId, say = () => {}) {
  try {
    if (await api.storageMode(modelId) === LARGE_STORAGE) {
      say('  large semantic model storage format: already on.');
      return { state: 'already on' };
    }
    await api.useLargeStorage(modelId);
    const after = await api.storageMode(modelId);
    if (after !== LARGE_STORAGE) throw new Error(`the model still reports the storage format "${after ?? 'unknown'}"`);
    say('  large semantic model storage format: turned on (verified answers need it).');
    return { state: 'turned on' };
  } catch (error) {
    const message = hideSecrets(error instanceof Error ? error.message : String(error));
    say(`  large semantic model storage format: NOT turned on (${message}). Turn it on in Prep data for AI before you make verified answers: the page offers a button.`);
    return { state: 'not turned on', error: message };
  }
}

/**
 * Creates the report of the AI ready model, or updates it (which also binds it to the model that was just built), then reads it back and compares what came back with what was sent.
 * Verified answers are not made here: Power BI makes them from a visual of this report, in its own screens (docs/demo-models.md).
 */
export async function publishReport(api, workspace, modelId, say = () => {}) {
  const sent = buildReport({ modelId });
  const parts = toApiParts(sent);
  const existing = await api.findReport(REPORT_NAME);
  let id = existing?.id;
  if (existing) {
    say(`  updating the report ${existing.id}...`);
    await api.updateReport(existing.id, parts);
  } else {
    say('  creating the report...');
    id = await api.createReport(REPORT_NAME, parts);
    if (!id) throw new Error('The report was created but its id is not known.');
  }
  const roundTrip = compareReportRoundTrip(sent, await api.getReportDefinition(id), modelId);
  say(`  report read back: ${roundTrip.summary}`);
  return {
    name: REPORT_NAME, id, modelId, url: `https://app.powerbi.com/groups/${workspace.id}/reports/${id}`,
    state: roundTrip.problems.length ? 'created (problems)' : 'created+verified', problems: roundTrip.problems,
  };
}

/**
 * What a real run would do with the workspace, the capacity and the admins, said by --dry-run. It only reads from Fabric (the workspaces and the capacities that the account can see). When Fabric
 * cannot be read, for example without a sign-in, it says so and the dry run still succeeds.
 */
export async function describePlan(options, say = console.log, api = createDemoApi({ workspaceName: options.workspaceName, capacityId: undefined, workspaceId: undefined, admins: options.admins })) {
  const admins = options.admins.length
    ? `Admins: a real run adds, as Admin and unless they are members already: ${adminList(options.admins)}.`
    : 'Admins: none requested, so nobody is added (the account that creates the workspace is its Admin already; --admin-id and --admin-group-id add more).';
  let workspace;
  let capacities;
  try {
    workspace = await api.findWorkspace(options.workspaceName);
    capacities = await api.capacities();
  } catch (error) {
    const reason = hideSecrets(error instanceof Error ? error.message : String(error)).split('\n')[0];
    say(`Workspace and capacity: not looked up, because Fabric could not be read (${reason}). A real run reuses the workspace "${options.workspaceName}" when it exists and otherwise creates it on the capacity named by `
      + '--capacity-id or --capacity, or on the only Active capacity that the account can see.');
    say(admins);
    return;
  }
  say(workspace
    ? `Workspace "${options.workspaceName}" exists (${workspace.id}): a real run reuses it as it is.`
    : `Workspace "${options.workspaceName}" does not exist: a real run creates it.`);
  const need = workspace ? 'not needed, because the workspace exists. For a new workspace' : 'for the new workspace';
  try {
    const capacity = chooseCapacity(capacities, options);
    say(`Capacity: ${need} it would be ${capacity.displayName} (${capacity.id}, ${capacity.sku}), ${capacityChoice(options)}.`);
  } catch (error) {
    say(`Capacity: ${need} a real run would stop and ask:\n${error.message}`);
  }
  say(admins);
}

export async function runDemo(options, say = console.log) {
  const started = Date.now();
  const data = generateData({ seed: options.seed });
  say(`Data (seed ${data.seed}): ${Object.entries(data.tables).map(([name, rows]) => `${name} ${rows.length}`).join(', ')}.`);

  const built = [];
  for (const key of options.models) {
    const build = await BUILDERS[key]();
    const { spec, checks } = build(data);
    const definition = buildDefinition(spec);
    const problems = [...checkSpec(spec, definition), ...(await validateWithApp(key, spec, definition, options.appDist, say)), ...(key === 'ai-ready' && options.report ? checkReport(spec) : [])];
    say(`==> ${spec.name}: ${spec.tables.length} tables, ${spec.tables.reduce((sum, table) => sum + (table.measures?.length ?? 0), 0)} measures, ${spec.relationships.length} relationships, ${definition.parts.length} parts.`);
    for (const stat of definition.stats) say(`  ${stat.table.padEnd(18)} ${String(stat.rows).padStart(6)} rows  csv ${String(stat.csvBytes).padStart(8)}  embedded ${String(stat.packedBytes).padStart(8)} bytes in ${stat.chunks} piece(s)`);
    if (problems.length) throw new Error(`The generated ${spec.name} is not valid:\n${problems.map((problem) => `  - ${problem}`).join('\n')}`);
    const accepted = acceptedDependencies(spec);
    if (accepted.size) say(`  note      ${new Set([...accepted.values()].flat()).size} visible measures read ${accepted.size} hidden date columns on purpose (${[...accepted.keys()].join(', ')}).`);
    built.push({ key, spec, checks, definition });
  }
  fs.mkdirSync(options.outDir, { recursive: true });
  for (const model of built) say(`  definition written to ${writeDefinition(options.outDir, model.key, model.definition.parts)}`);
  if (built.some((model) => model.key === 'ai-ready') && options.report) say(`  report written to ${writeDefinition(options.outDir, REPORT_KEY, buildReport({ modelId: PLACEHOLDER_MODEL_ID }))} (bound to a placeholder: a real run binds it to the model)`);
  fs.writeFileSync(path.join(options.outDir, 'totals.json'), `${JSON.stringify({ seed: data.seed, rows: Object.fromEntries(Object.entries(data.tables).map(([name, rows]) => [name, rows.length])), totals: data.totals }, null, 2)}\n`);
  say(`Totals (identical in both models): net sales ${number(data.totals.netAmount)}, units ${number(data.totals.units)}, orders ${number(data.totals.orders)}, customers with orders ${number(data.totals.customersWithOrders)}, `
    + `units on hand at ${data.latestDate} ${number(data.totals.inventoryUnitsOnHandLatest)}, purchase spend ${number(data.totals.purchaseSpend)}.`);
  if (options.dryRun) {
    await describePlan(options, say);
    say('Dry run: nothing was written to Fabric.');
    return { built, data };
  }

  // The workspace: one that exists is used as it is; a new one needs an Active capacity, which is named or is the only one that is Active.
  const context = { workspaceName: options.workspaceName, capacityId: undefined, workspaceId: undefined, admins: options.admins, say };
  const api = createDemoApi(context);
  let workspace = await api.findWorkspace(options.workspaceName);
  if (workspace) say(`Workspace ${workspace.displayName} (${workspace.id}) exists: reusing it as it is${options.capacityId || options.capacityName ? ' (the capacity option is not used)' : ''}.`);
  else {
    const capacity = chooseCapacity(await api.capacities(), options);
    context.capacityId = capacity.id;
    workspace = await api.createWorkspace(options.workspaceName, capacity.id);
    say(`Workspace ${workspace.displayName} (${workspace.id}) created on ${capacity.displayName} (${capacity.id}, ${capacity.sku}; ${capacityChoice(options)}).`);
  }
  context.workspaceId = workspace.id;

  // Only the principals that were asked for are added, as Admin; the account that created the workspace is its Admin already.
  const admins = [];
  if (options.admins.length) {
    const present = await api.roleAssignments(workspace.id);
    for (const admin of options.admins) {
      const existing = present.find((entry) => String(entry.principal?.id ?? '').toLowerCase() === admin.id);
      if (existing) admins.push({ ...admin, result: `already ${existing.role}` });
      else { await api.addAdmin(admin); admins.push({ ...admin, result: 'added as Admin' }); }
    }
  }
  say(`Admins: ${admins.length ? adminList(admins) : 'none requested, so nobody was added'}.`);

  const previous = fs.existsSync(options.manifest) ? JSON.parse(fs.readFileSync(options.manifest, 'utf8')) : undefined;
  const kept = previous?.workspace?.id === workspace.id ? (previous.models ?? []).filter((entry) => !options.models.includes(entry.key)) : [];
  const manifest = {
    createdAt: new Date().toISOString(), seed: data.seed, workspace: { id: workspace.id, name: workspace.displayName, capacityId: workspace.capacityId ?? context.capacityId, url: `https://app.powerbi.com/groups/${workspace.id}` },
    admins, totals: data.totals, models: kept, ...(previous?.workspace?.id === workspace.id && previous.report ? { report: previous.report } : {}),
  };
  const save = () => {
    manifest.models.sort((a, b) => MODEL_KEYS.indexOf(a.key) - MODEL_KEYS.indexOf(b.key));
    fs.mkdirSync(path.dirname(options.manifest), { recursive: true });
    fs.writeFileSync(options.manifest, `${JSON.stringify(manifest, null, 2)}\n`);
  };
  save();

  const failures = [];
  for (const model of built) {
    const { spec, checks, definition } = model;
    const entry = { key: model.key, name: spec.name, id: undefined, state: 'not created', url: undefined };
    manifest.models.push(entry);
    try {
      say(`\n==> ${spec.name}`);
      const existing = await api.findModel(spec.name);
      const parts = toApiParts(definition.parts);
      const phase = Date.now();
      if (existing && options.recreate) {
        say(`  deleting the existing semantic model ${existing.id}...`);
        await api.deleteModel(existing.id, spec.name);
      }
      if (existing && !options.recreate) {
        say(`  updating the definition of the existing semantic model ${existing.id}...`);
        await api.updateModel(existing.id, parts);
        entry.id = existing.id;
      } else {
        say('  creating the semantic model...');
        entry.id = await api.createModel(spec.name, parts);
        if (!entry.id) throw new Error('The semantic model was created but its id is not known.');
      }
      entry.url = `https://app.powerbi.com/groups/${workspace.id}/datasets/${entry.id}`;
      entry.state = 'created';
      entry.writeSeconds = Number(((Date.now() - phase) / 1000).toFixed(1));
      save();
      say(`  ${entry.id} accepted in ${entry.writeSeconds} s; refreshing...`);
      if (model.key === 'ai-ready') {
        entry.largeStorage = await ensureLargeStorage(api, entry.id, say);
        save();
      }
      entry.refreshSeconds = Number((await api.refresh(entry.id)).seconds.toFixed(1));
      entry.state = 'refreshed';
      save();
      say(`  refreshed in ${entry.refreshSeconds} s; verifying...`);
      const result = await verifyModel(api, entry.id, model, say);
      const returned = await api.getDefinition(entry.id);
      const roundTrip = compareRoundTrip(definition.parts, returned);
      say(`  definition read back: ${returned.length} parts; ${roundTrip.summary}`);
      Object.assign(entry, { rows: result.rows, measures: result.measures, reconcile: result.reconcile, filters: result.filters, knownDifferences: checks.knownDifferences, roundTrip });
      entry.problems = [...result.problems, ...roundTrip.problems];
      entry.state = entry.problems.length ? 'refreshed (problems)' : 'refreshed+verified';
      save();
      if (entry.problems.length) failures.push(`${spec.name}: ${entry.problems.join(' ')}`);
      // The report that verified answers are made from follows the AI ready model, and is bound to the id that this run left it with.
      if (model.key === 'ai-ready' && options.report && !entry.problems.length) {
        try {
          say('  the report of this model...');
          manifest.report = await publishReport(api, workspace, entry.id, say);
          save();
          if (manifest.report.problems.length) failures.push(`${manifest.report.name}: ${manifest.report.problems.join(' ')}`);
        } catch (error) {
          const message = hideSecrets(error instanceof Error ? error.message : String(error));
          manifest.report = { name: REPORT_NAME, modelId: entry.id, state: 'not created', error: message };
          save();
          failures.push(`${REPORT_NAME}: ${message}`);
          say(`  FAILED: ${message}`);
        }
      }
    } catch (error) {
      entry.error = hideSecrets(error instanceof Error ? error.message : String(error));
      save();
      failures.push(`${spec.name}: ${entry.error}`);
      say(`  FAILED: ${entry.error}`);
    }
  }
  say(`\nWorkspace ${workspace.displayName} (${workspace.id})\n${manifest.models.map((model) => `  ${model.name}: ${model.id ?? '-'} ${model.state}`).join('\n')}${manifest.report ? `\n  ${manifest.report.name}: ${manifest.report.id ?? '-'} ${manifest.report.state}` : ''}\n  manifest ${options.manifest}\n  total ${((Date.now() - started) / 1000).toFixed(0)} s`);
  if (failures.length) throw new Error(`The run found problems:\n${failures.map((failure) => `  - ${failure}`).join('\n')}`);
  say('Everything was created, refreshed and verified.');
  if (manifest.report?.id) say('Verified answers are made by a person, from the visuals of that report, in Power BI (docs/demo-models.md, "The report and the verified answers"). A model that this run updated in place keeps the ones it has; a model that it created again has none.');
  return { built, data, manifest };
}

async function main() {
  const options = parseDemoArgs(process.argv.slice(2));
  if (options.help) { console.log(HELP); return; }
  await runDemo(options);
}

if (isMain(import.meta.url)) {
  main().catch((error) => { console.error(hideSecrets(error instanceof Error ? error.message : 'The run failed.')); process.exitCode = 1; });
}

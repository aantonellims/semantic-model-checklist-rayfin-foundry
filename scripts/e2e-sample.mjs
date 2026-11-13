#!/usr/bin/env node
// Builds, inside an EXISTING Fabric workspace, a self-contained copy of a semantic model whose Import partitions read public CSV files: the copy embeds a downsampled
// sample of those files in its own M queries, so it needs no data source, no credentials and no connection. It creates (or updates) the model, refreshes it and verifies it.
//   node scripts/e2e-sample.mjs --workspace-id <guid> --definition-dir <folder> --name "ManufacturingOps (E2E sample)" [--max-rows 3000] [--cache-dir <folder>] [--recreate] [--json] [--manifest <file>]
// --definition-dir holds the parts that getDefinition?format=TMDL returned for the original (.platform, definition.pbism, definition/..., Copilot/..., .pbi/...); an
// _index.json next to them is not a part and is ignored. The only writes are to semantic models of the workspace given with --workspace-id: no connection, gateway,
// data source or capacity is ever touched. Requires an Azure CLI sign-in that can create items in that workspace, and access to raw.githubusercontent.com.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { GUID, azureToken, fabric, hideSecrets, isMain, root, sleep } from './lib/cli.mjs';
import {
  DEFAULT_MAX_ROWS, assertAllowedWrite, compareDefinitions, csvDialect, daxMeasure, daxTable, daxText, extractEmbedded, listSources, measureNames, partText, rewriteParts,
  sampleCsv, tableName, tmdlPartitions,
} from './e2e/sample.mjs';

// The list of what was created in the throwaway workspace of the end-to-end test, so that it can be cleaned up later; .e2e/ is not tracked by git.
const DEFAULT_MANIFEST = path.join(root, '.e2e', 'manifest.json');
const MEASURE_TABLE = 'Business Measures';
const FABRIC_AUDIENCE = 'https://api.fabric.microsoft.com';
const POWER_BI_AUDIENCE = 'https://analysis.windows.net/powerbi/api';
const FABRIC_API = 'https://api.fabric.microsoft.com/v1';
const POWER_BI_API = 'https://api.powerbi.com/v1.0/myorg';
// A token is only sent to these hosts. Fabric answers the status of a long running operation from a host of analysis.windows.net.
const TOKEN_HOSTS = /^(?:api\.fabric\.microsoft\.com|api\.powerbi\.com|(?:[a-z0-9-]+\.)+analysis\.windows\.net)$/i;

const HELP = `Usage: node scripts/e2e-sample.mjs --workspace-id <guid> --definition-dir <folder> --name "<display name>" [options]

Builds a self-contained copy of a semantic model in an existing Fabric workspace, refreshes it and checks it. Its Import partitions embed a downsampled sample of the public
CSV files the original reads, so it needs no data source, no credentials and no connection. (The data source of the original is shared by every model that reads the same
address, so credentials cannot be given to a copy safely.)

  --workspace-id <guid>      The workspace to create the copy in (required). It is the only workspace that is written to, and only semantic models in it are.
  --definition-dir <folder>  The parts of the model to copy, as getDefinition?format=TMDL returned them (required). An _index.json next to them is ignored.
  --name "<display name>"    The name of the copy (required).
  --max-rows <n>             Data rows kept per table (default ${DEFAULT_MAX_ROWS}). A file with no more rows is kept whole, so the small dimension tables stay complete; a bigger one
                             (a fact table) is cut to evenly spaced rows, header kept, and the sample spans the whole file.
  --cache-dir <folder>       Where the downloaded CSV files are kept, one download each (default: .e2e/cache in this repository).
  --recreate                 Delete the semantic model of that name in the workspace and create it again. Without it, an existing model gets the new definition.
  --manifest <file>          The JSON file whose "items" list receives the copy, to find it again when the workspace is cleaned up (default: .e2e/manifest.json in this repository).
  --json                     Print the final manifest as JSON on stdout (the progress goes to stderr).
  --help                     This text.

After a full refresh it verifies that: every table has rows, at least three measures of "${MEASURE_TABLE}" return a number, the definition the service returns equals the original
except for the source of the partitions, the .platform displayName and the definition.pbism version, the service holds exactly the embedded sample, and the model needs no
data source. It exits with 1 when something fails, with the message of the service.
`;

export function parseSampleArgs(argv) {
  const options = { maxRows: DEFAULT_MAX_ROWS, cacheDir: path.join(root, '.e2e', 'cache'), manifest: DEFAULT_MANIFEST, recreate: false, json: false };
  const withValue = { '--workspace-id': 'workspaceId', '--definition-dir': 'definitionDir', '--name': 'name', '--max-rows': 'maxRows', '--cache-dir': 'cacheDir', '--manifest': 'manifest' };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help') options.help = true;
    else if (arg === '--recreate') options.recreate = true;
    else if (arg === '--json') options.json = true;
    else if (arg in withValue) {
      const value = argv[++i];
      if (value === undefined || value.startsWith('--')) throw new Error(`Missing value for ${arg}`);
      options[withValue[arg]] = value;
    } else if (arg.startsWith('--')) throw new Error(`Unknown option: ${arg}`);
    else throw new Error(`Unexpected argument: ${arg}`);
  }
  if (options.help) return options;
  for (const key of ['workspaceId', 'definitionDir', 'name']) {
    if (!options[key]) throw new Error(`--${key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)} is required.`);
  }
  if (!GUID.test(options.workspaceId)) throw new Error('--workspace-id must be a GUID.');
  options.workspaceId = options.workspaceId.toLowerCase();
  options.name = options.name.trim();
  if (!options.name || options.name.length > 256) throw new Error('--name must be 1 to 256 characters.');
  options.maxRows = Number(options.maxRows);
  if (!Number.isInteger(options.maxRows) || options.maxRows < 1) throw new Error('--max-rows must be a whole number of at least 1.');
  return options;
}

// ---------- the definition and the data ----------
// The parts in a folder, as Fabric takes them. The _index.json that was saved next to a definition is not one of them.
function readDefinition(folder) {
  const base = path.resolve(folder);
  if (!fs.existsSync(base) || !fs.statSync(base).isDirectory()) throw new Error(`--definition-dir ${folder} is not a folder.`);
  const parts = [];
  const walk = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      const relative = path.relative(base, full).split(path.sep).join('/');
      if (entry.isDirectory()) walk(full);
      else if (relative.toLowerCase() !== '_index.json') parts.push({ path: relative, payload: fs.readFileSync(full).toString('base64'), payloadType: 'InlineBase64' });
    }
  };
  walk(base);
  parts.sort((a, b) => (a.path < b.path ? -1 : 1));
  for (const required of ['definition.pbism', 'definition/model.tmdl']) if (!parts.some((part) => part.path === required)) throw new Error(`${folder} has no ${required}: it is not a TMDL definition.`);
  return parts;
}

// The file at an address, downloaded once: the cache name carries a hash of the address, so another version of the data never reads this one. A big file is streamed to
// disk, and it only gets its name when it is complete.
async function cachedFile(url, cacheDir, say) {
  if (new URL(url).protocol !== 'https:') throw new Error(`Refusing to download ${url}: only https addresses are fetched.`);
  const name = decodeURIComponent(new URL(url).pathname.split('/').pop());
  const file = path.join(cacheDir, `${createHash('sha256').update(url).digest('hex').slice(0, 8)}-${name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')}`);
  if (fs.existsSync(file) && fs.statSync(file).size > 0) return file;
  say(`  downloading ${name}...`);
  fs.mkdirSync(cacheDir, { recursive: true });
  const partial = `${file}.part`;
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(10 * 60_000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(partial));
      const announced = Number(response.headers.get('content-length'));
      if (!response.headers.get('content-encoding') && announced && fs.statSync(partial).size !== announced) throw new Error('the file is shorter than announced');
      fs.renameSync(partial, file);
      return file;
    } catch (error) {
      fs.rmSync(partial, { force: true });
      if (attempt >= 3) throw new Error(`Could not download ${url}: ${error.message}`);
      await sleep(2000 * attempt);
    }
  }
}

// ---------- Fabric and Power BI ----------
const SERVICE_ERROR_FIELDS = ['errorCode', 'code', 'message'];
function errorText({ status, json, text }) {
  const error = json?.error ?? json ?? {};
  const details = (error['pbi.error']?.details ?? []).map((detail) => detail?.detail?.value).filter(Boolean);
  const message = [...SERVICE_ERROR_FIELDS.map((field) => error[field]), ...details, json === undefined ? text : undefined].filter((value) => typeof value === 'string' && value.trim());
  return hideSecrets(`HTTP ${status}${message.length ? `: ${[...new Set(message)].join(' - ')}` : ''}`).slice(0, 1500);
}

const pad = (value, width, right = false) => (right ? String(value).padStart(width) : String(value).padEnd(width));

// Why a refresh failed, as a short text: the code of the error, then the details of the service exception and the messages the refresh lists, each once.
function refreshFailure(refresh) {
  let code;
  let details = [];
  try {
    const { error } = JSON.parse(refresh.serviceExceptionJson);
    code = error?.code;
    details = (error?.['pbi.error']?.details ?? []).map((detail) => detail?.detail?.value);
  } catch { /* no service exception, or not JSON: the messages say it */ }
  const lines = [...new Set([...details, ...(refresh.messages ?? []).map((message) => message.message ?? message.code)].filter(Boolean))];
  return hideSecrets([code, ...lines.slice(0, 4)].filter(Boolean).join(' | ') || String(refresh.serviceExceptionJson ?? 'no message')).slice(0, 1500);
}

function createApi(workspaceId) {
  const tokens = new Map();
  const token = (audience) => {
    const cached = tokens.get(audience);
    if (cached && cached.until > Date.now()) return cached.value;
    const value = azureToken(audience);
    tokens.set(audience, { value, until: Date.now() + 20 * 60_000 });
    return value;
  };

  // Every request of this script goes through here (or through `lib`, below), where a change outside the workspace and the models in it is refused.
  async function call(method, url, { audience = FABRIC_AUDIENCE, body, repeat = method === 'GET' } = {}) {
    assertAllowedWrite(method, url, workspaceId);
    const { hostname, protocol } = new URL(url);
    if (protocol !== 'https:' || !TOKEN_HOSTS.test(hostname)) throw new Error(`Refusing to send a token to ${hostname}.`);
    for (let attempt = 1; ; attempt++) {
      let response;
      try {
        response = await fetch(url, {
          method, headers: { Authorization: `Bearer ${token(audience)}`, 'Content-Type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(180_000),
        });
      } catch (error) {
        if (repeat && attempt < 4) { await sleep(2000 * attempt); continue; }
        throw new Error(`${method} ${hostname} got no answer (${error?.cause?.code ?? error?.message}).`);
      }
      // 429 and 503 say the request was not taken, so it is asked again even when it creates something.
      if ([429, 503].includes(response.status) && attempt < 6) {
        await sleep(Math.min(60, Number(response.headers.get('retry-after')) || 5 * attempt) * 1000);
        continue;
      }
      const text = await response.text();
      let json;
      try { json = text ? JSON.parse(text) : undefined; } catch { json = undefined; }
      return { status: response.status, headers: response.headers, json, text };
    }
  }

  // Reads and deletes through the retrying helper of the other scripts, which does not return headers.
  const lib = (method, route, body) => {
    assertAllowedWrite(method, `${FABRIC_API}${route}`, workspaceId);
    return fabric(method, route, body, { token: token(FABRIC_AUDIENCE) });
  };

  // The answer of a request that can be a long running operation: done at once (200/201), or 202 with the address to follow.
  async function finish(what, first, { result = false, minutes = 15 } = {}) {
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
        // An update has no result to read (the service answers 400 OperationHasNoResult); a creation and a getDefinition have.
        if (!result) return undefined;
        const answer = await call('GET', poll.headers.get('location') ?? `${location.replace(/\/+$/, '')}/result`);
        if (answer.status !== 200) throw new Error(`${what}: reading the result failed (${errorText(answer)})`);
        return answer.json;
      }
      if (state === 'Failed' || state === 'Cancelled') throw new Error(`${what} ${state.toLowerCase()}: ${hideSecrets([poll.json.error?.errorCode, poll.json.error?.message].filter(Boolean).join(' - ')).slice(0, 1500)}`);
      if (Date.now() > deadline) throw new Error(`${what} did not finish within ${minutes} minutes (last state: ${state ?? 'unknown'}).`);
    }
  }

  const models = `${FABRIC_API}/workspaces/${workspaceId}/semanticModels`;
  return {
    async workspace() {
      const answer = await lib('GET', `/workspaces/${workspaceId}`);
      if (answer.status !== 200) throw new Error(`The workspace ${workspaceId} cannot be read (${errorText(answer)}): it does not exist, or the signed-in account has no access to it.`);
      return answer.json;
    },
    async findModel(name) {
      let continuation;
      do {
        const page = await lib('GET', `/workspaces/${workspaceId}/items?type=SemanticModel${continuation ? `&continuationToken=${encodeURIComponent(continuation)}` : ''}`);
        if (page.status !== 200) throw new Error(`Listing the semantic models failed (${errorText({ status: page.status, json: page.json })})`);
        const found = (page.json.value ?? []).find((item) => item.displayName.toLowerCase() === name.toLowerCase());
        if (found) return found;
        continuation = page.json.continuationToken;
      } while (continuation);
      return undefined;
    },
    async deleteModel(id, name) {
      const answer = await lib('DELETE', `/workspaces/${workspaceId}/semanticModels/${id}`);
      if (answer.status !== 200 && answer.status !== 404) throw new Error(`Deleting the semantic model failed (${errorText({ status: answer.status, json: answer.json })})`);
      // The name is free again a little later.
      for (let waited = 0; waited < 90_000 && await this.findModel(name); waited += 3000) await sleep(3000);
    },
    async createModel(displayName, parts) {
      const created = await finish('Creating the semantic model', await call('POST', models, { body: { displayName, definition: { parts } } }), { result: true });
      return created.id ?? (await this.findModel(displayName))?.id;
    },
    async updateModel(id, parts) {
      await finish('Updating the semantic model', await call('POST', `${models}/${id}/updateDefinition`, { body: { definition: { parts } } }));
    },
    async getDefinition(id) {
      const answer = await finish('Reading the definition', await call('POST', `${models}/${id}/getDefinition?format=TMDL`, { repeat: true }), { result: true });
      if (!Array.isArray(answer?.definition?.parts)) throw new Error('Reading the definition returned no parts.');
      return answer.definition.parts;
    },
    // A full refresh; resolves when it completed, rejects with the message of the service when it did not.
    async refresh(id) {
      const base = `${POWER_BI_API}/groups/${workspaceId}/datasets/${id}/refreshes`;
      const started = Date.now();
      const post = await call('POST', base, { audience: POWER_BI_AUDIENCE, body: { type: 'full' } });
      if (post.status !== 200 && post.status !== 202) throw new Error(`Starting the refresh failed (${errorText(post)})`);
      const requestId = post.headers.get('x-ms-request-id') ?? post.headers.get('requestid');
      const location = post.headers.get('location');
      const statusUrl = location && TOKEN_HOSTS.test(new URL(location).hostname) ? location : requestId ? `${base}/${requestId}` : `${base}?$top=1`;
      for (;;) {
        await sleep(3000);
        const answer = await call('GET', statusUrl, { audience: POWER_BI_AUDIENCE });
        // The refresh is not always listed in the first seconds, and the service answers 202 for one that is still running.
        if (answer.status === 404 && Date.now() - started < 60_000) continue;
        if (answer.status !== 200 && answer.status !== 202) throw new Error(`Asking for the state of the refresh failed (${errorText(answer)})`);
        const refresh = answer.json?.value ? answer.json.value[0] : answer.json;
        const state = refresh?.status;
        if (state === 'Completed') return { seconds: (Date.now() - started) / 1000 };
        if (['Failed', 'Cancelled', 'TimedOut', 'Disabled'].includes(state)) throw new Error(`The refresh ${state.toLowerCase()}: ${refreshFailure(refresh)}`);
        if (Date.now() - started > 20 * 60_000) throw new Error(`The refresh did not finish within 20 minutes (last state: ${state ?? 'unknown'}).`);
      }
    },
    async dax(id, query) {
      const answer = await call('POST', `${POWER_BI_API}/groups/${workspaceId}/datasets/${id}/executeQueries`, {
        audience: POWER_BI_AUDIENCE, repeat: true, body: { queries: [{ query }], serializerSettings: { includeNulls: true } },
      });
      if (answer.status !== 200) throw new Error(errorText(answer));
      const result = answer.json?.results?.[0];
      if (result?.error) throw new Error(hideSecrets(JSON.stringify(result.error)).slice(0, 600));
      return result?.tables?.[0]?.rows ?? [];
    },
    async dataSources(id) {
      const answer = await call('GET', `${POWER_BI_API}/groups/${workspaceId}/datasets/${id}/datasources`, { audience: POWER_BI_AUDIENCE });
      return answer.status === 200 ? (answer.json?.value ?? []) : undefined;
    },
  };
}

// ---------- verification ----------
async function rowsOf(api, id, tables) {
  const counts = new Map();
  try {
    const rows = await api.dax(id, `EVALUATE UNION(${tables.map((table) => `ROW("t", ${daxText(table)}, "n", COUNTROWS(${daxTable(table)}))`).join(', ')})`);
    for (const row of rows) counts.set(row['[t]'], Number(row['[n]'] ?? 0));
  } catch {
    // One failing table hides the others in a single query: ask table by table, to say which one.
    for (const table of tables) {
      try { counts.set(table, Number((await api.dax(id, `EVALUATE ROW("n", COUNTROWS(${daxTable(table)}))`))[0]?.['[n]'] ?? 0)); } catch (error) { counts.set(table, error.message); }
    }
  }
  return counts;
}

async function valuesOf(api, id, names) {
  const values = new Map();
  try {
    const [row] = await api.dax(id, `EVALUATE ROW(${names.map((name, index) => `"m${index}", ${daxMeasure(name)}`).join(', ')})`);
    names.forEach((name, index) => values.set(name, row?.[`[m${index}]`] ?? null));
  } catch {
    for (const name of names) {
      try { values.set(name, (await api.dax(id, `EVALUATE ROW("v", ${daxMeasure(name)})`))[0]?.['[v]'] ?? null); } catch (error) { values.set(name, `error: ${error.message}`); }
    }
  }
  return values;
}

const number = (value) => (typeof value === 'number' ? value.toLocaleString('en-US', { maximumFractionDigits: 2 }) : String(value));

// Checks what the service holds for the copy against the original and against the sample that was embedded. Returns the rows to show and the problems found.
async function verify({ api, id, name, sourceParts, createdParts, sources, samples }) {
  const problems = [];
  const tableParts = sourceParts.filter((part) => /^definition\/tables\/[^/]+\.tmdl$/.test(part.path));
  const tables = tableParts.map((part) => tableName(partText(part))).sort((a, b) => a.localeCompare(b));
  const counts = await rowsOf(api, id, tables);
  const created = new Map(createdParts.map((part) => [part.path, part]));
  const embedded = new Map();
  for (const part of createdParts.filter((candidate) => /^definition\/tables\/[^/]+\.tmdl$/.test(candidate.path))) {
    const text = partText(part);
    const partition = tmdlPartitions(text).find((candidate) => candidate.kind === 'm' && candidate.source);
    if (partition) embedded.set(tableName(text), extractEmbedded(text.slice(partition.source.start, partition.source.end)));
  }
  const rows = tables.map((table) => {
    const count = counts.get(table);
    const source = sources.find((candidate) => candidate.table === table && candidate.kind === 'm');
    const sample = source && samples.get(table);
    const held = embedded.get(table);
    const row = { table, rows: count, file: source?.file ?? '(calculated)', sampled: source ? sample.sampled : undefined, embeddedRows: sample?.keptRows, fileRows: sample?.totalRows, embeddedMatches: source ? Boolean(held && sample.bytes.equals(held)) : undefined };
    if (typeof count !== 'number') problems.push(`Table ${table}: counting its rows failed: ${count}`);
    else if (count < 1) problems.push(`Table ${table} has no rows.`);
    else if (source && count > sample.keptRows) problems.push(`Table ${table} has ${count} rows, more than the ${sample.keptRows} embedded.`);
    if (source && !row.embeddedMatches) problems.push(`Table ${table}: the sample the service holds is not the sample that was embedded.`);
    return row;
  });

  const measureNamesOfModel = tableParts.map((part) => partText(part)).filter((text) => tableName(text) === MEASURE_TABLE).flatMap(measureNames);
  const measures = await valuesOf(api, id, measureNamesOfModel);
  const numeric = [...measures].filter(([, value]) => typeof value === 'number' && Number.isFinite(value));
  if (numeric.length < 3) problems.push(`Only ${numeric.length} of the ${measures.size} measures of ${MEASURE_TABLE} return a number (at least 3 are expected).`);

  const report = compareDefinitions(sourceParts, createdParts);
  if (!report.ok) {
    for (const path of report.missing) problems.push(`The definition of the copy has no ${path}.`);
    for (const path of report.extra) problems.push(`The definition of the copy has a part the original does not have: ${path}.`);
    for (const change of report.changed) problems.push(`${change.path} differs from the original (line ${change.line}: "${change.expected}" became "${change.actual}").`);
  }
  const platform = created.get('.platform') && JSON.parse(partText(created.get('.platform')));
  if (platform && platform.metadata?.displayName !== name) problems.push(`.platform names the model "${platform.metadata?.displayName}", not "${name}".`);

  const dataSources = await api.dataSources(id);
  if (dataSources?.length) problems.push(`The model needs ${dataSources.length} data source(s): ${dataSources.map((source) => source.datasourceType).join(', ')}.`);
  return { rows, measures, numeric, report, dataSources, problems };
}

function showTable(rows) {
  const header = ['Table', 'Rows', 'Source file', 'Sampled', 'Embedded of file'];
  const cells = rows.map((row) => [row.table, typeof row.rows === 'number' ? row.rows.toLocaleString('en-US') : 'ERROR', row.file, row.sampled === undefined ? '-' : row.sampled ? 'yes' : 'no',
    row.embeddedRows === undefined ? '-' : `${row.embeddedRows.toLocaleString('en-US')} of ${row.fileRows.toLocaleString('en-US')}`]);
  const widths = header.map((title, column) => Math.max(title.length, ...cells.map((line) => line[column].length)));
  const line = (values) => values.map((value, column) => pad(value, widths[column], column === 1)).join('  ').trimEnd();
  return [line(header), line(widths.map((width) => '-'.repeat(width))), ...cells.map(line)];
}

// ---------- the manifest ----------
function recordInManifest(file, item) {
  const manifest = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  const items = manifest.items ?? [];
  const previous = items.find((entry) => entry.id === item.id);
  // A model of the same name in the same workspace that is not this one was deleted by --recreate.
  manifest.items = [...items.filter((entry) => entry.id !== item.id && !(entry.workspaceId === item.workspaceId && entry.name === item.name)), { ...item, createdAt: previous?.createdAt ?? item.createdAt }];
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

// The name of the model the definition comes from: the displayName of its .platform.
function originalName(parts, folder) {
  try {
    return JSON.parse(partText(parts.find((part) => part.path === '.platform'))).metadata.displayName;
  } catch {
    return path.basename(path.resolve(folder));
  }
}

// ---------- the run ----------
export async function runSample(options, say = console.log) {
  const started = Date.now();
  const { workspaceId, maxRows } = options;
  const elapsed = (since) => `${((Date.now() - since) / 1000).toFixed(1)} s`;
  const timings = {};

  say(`==> ${options.name}`);
  const sourceParts = readDefinition(options.definitionDir);
  const sources = listSources(sourceParts);
  const imports = sources.filter((source) => source.kind === 'm');
  say(`Definition ${options.definitionDir}: ${sourceParts.length} parts, ${imports.length} import partitions over ${new Set(imports.map((source) => source.url)).size} CSV files.`);

  // The workspace and the model are looked at before anything is downloaded, so that a wrong workspace stops the run at once.
  const api = createApi(workspaceId);
  const workspace = await api.workspace();
  say(`Workspace ${workspace.displayName} (${workspaceId})`);
  const existing = await api.findModel(options.name);
  const update = existing && !options.recreate;
  // A model that is updated keeps its own name, which can differ from --name in case only.
  const name = update ? existing.displayName : options.name;

  // One download and one sample per file, however many tables read it.
  const files = new Map();
  const samples = new Map();
  for (const source of imports) {
    const key = `${source.url}\n${source.options ?? ''}`;
    if (!files.has(key)) files.set(key, { file: source.file, sample: sampleCsv(fs.readFileSync(await cachedFile(source.url, options.cacheDir, say)), { maxRows, ...csvDialect(source.options) }) });
    samples.set(source.table, files.get(key).sample);
  }
  const parts = rewriteParts(sourceParts, new Map([...samples].map(([table, sample]) => [table, sample.bytes])), { displayName: name });
  for (const { file, sample } of files.values()) {
    say(`  ${file.padEnd(22)} ${sample.totalRows.toLocaleString('en-US').padStart(9)} rows -> ${sample.keptRows.toLocaleString('en-US').padStart(5)}${sample.sampled ? ' (evenly spaced)' : ' (all)'}`);
  }

  if (existing && options.recreate) {
    say(`Deleting the existing semantic model ${existing.id}...`);
    await api.deleteModel(existing.id, name);
  }
  const phase = Date.now();
  let id;
  if (update) {
    say(`Updating the definition of the existing semantic model ${existing.id}...`);
    await api.updateModel(existing.id, parts);
    id = existing.id;
  } else {
    say('Creating the semantic model...');
    id = await api.createModel(name, parts);
    if (!id) throw new Error('The semantic model was created but its id is not known.');
  }
  timings.write = elapsed(phase);
  say(`Semantic model ${id}: definition accepted in ${timings.write}.`);
  // Not the description of the item: that would add a line to .platform, which is meant to differ from the original in its displayName only.
  const purpose = `Self-contained end-to-end copy of ${originalName(sourceParts, options.definitionDir)}: the Import partitions embed up to ${maxRows} rows per table, so it needs no data source credentials.`;
  const manifest = recordInManifest(options.manifest, { id, name, type: 'SemanticModel', workspaceId, purpose, createdAt: new Date().toISOString() });

  say('Refreshing (full)...');
  const refresh = await api.refresh(id);
  timings.refresh = `${refresh.seconds.toFixed(1)} s`;
  say(`Refresh completed in ${timings.refresh}.`);

  const verifying = Date.now();
  say('Verifying...');
  const createdParts = await api.getDefinition(id);
  const result = await verify({ api, id, name, sourceParts, createdParts, sources, samples });
  timings.verify = elapsed(verifying);
  say(showTable(result.rows).map((line) => `  ${line}`).join('\n'));
  if (result.rows.some((row) => row.embeddedRows !== undefined && row.rows < row.embeddedRows)) say('  A table can hold fewer rows than were embedded where its M query filters rows after the source (these models keep the rows up to AsOfDate, today by default).');
  const shown = result.numeric.slice(0, 5).map(([measure, value]) => `${measure} = ${number(value)}`);
  say(`  Measures of ${MEASURE_TABLE}: ${result.numeric.length} of ${result.measures.size} return a number (${shown.join('; ')})`);
  const labels = { 'partition source': 'partition source', displayName: '.platform displayName', version: 'definition.pbism version' };
  const changes = Object.entries(result.report.expectedChanges.reduce((counts, { change }) => ({ ...counts, [change]: (counts[change] ?? 0) + 1 }), {})).map(([change, count]) => `${count} ${labels[change]}`);
  say(`  Definition: ${result.report.identical.length} of ${sourceParts.length} parts are identical to the original; the other ${result.report.expectedChanges.length} differ only in: ${changes.join(', ') || 'nothing'}.`);
  say(`  Data sources the model needs: ${result.dataSources === undefined ? 'unknown (not readable)' : result.dataSources.length || 'none'}.`);
  timings.total = elapsed(started);
  say([
    '', `Semantic model: ${name}`, `  id         ${id}`, `  workspace  ${workspace.displayName} (${workspaceId})`, `  url        https://app.powerbi.com/groups/${workspaceId}/datasets/${id}`,
    `  timings    write ${timings.write}, refresh ${timings.refresh}, verification ${timings.verify}, total ${timings.total}`, `  manifest   ${options.manifest}`,
  ].join('\n'));
  if (result.problems.length) throw new Error(`The semantic model ${id} was created and refreshed, but the verification found ${result.problems.length} problem(s):\n${result.problems.map((problem) => `  - ${problem}`).join('\n')}`);
  say('Verification passed.');
  return { id, manifest };
}

async function main() {
  const options = parseSampleArgs(process.argv.slice(2));
  if (options.help) { console.log(HELP); return; }
  // With --json stdout carries the manifest only.
  const result = await runSample(options, options.json ? (message) => console.error(message) : console.log);
  if (options.json) console.log(JSON.stringify(result.manifest, null, 2));
}

if (isMain(import.meta.url)) {
  main().catch((error) => { console.error(hideSecrets(error instanceof Error ? error.message : 'The sample run failed.')); process.exitCode = 1; });
}

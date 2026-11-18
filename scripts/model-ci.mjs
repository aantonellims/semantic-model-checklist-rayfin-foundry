#!/usr/bin/env node
// Backs up, checks, applies and restores ONE Fabric semantic model from a folder, for a pipeline or for a person.
//
//   node model-ci.mjs <backup|verify|apply|restore|detect> [options]      (node model-ci.mjs --help lists the options)
//
// What it never does: create a model or any other item, delete a model, remove parts of a model when it applies, take the workspace from anything but its
// options, send the token anywhere but to Fabric, print the token, or put it on a command line. It needs Node.js 20 or newer and nothing else:
// the files next to it (definition-apply.mjs and fingerprint.mjs, or the sources of this repository) are all it imports.
import * as core from '../rayfin-app/packages/functions/src/core/definition-apply.js';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const USAGE = `Usage: node model-ci.mjs <command> [options]

Commands
  backup    Save the live model as a folder (a backup) and a manifest.
  verify    Compare the live model with a folder, or with a fingerprint. Exit code 2 when they differ.
  apply     Make the live model equal to a folder: backup, check, write, read back, compare, roll back on failure.
  restore   Put the live model back to the content of a folder (a backup, or an older version from Git).
  detect    Find the one model folder a pipeline run is about.

Options
  --workspace <id>          The Fabric workspace, a GUID. Required, except for detect.
  --model <id|name>         The semantic model: its id, or its exact name. A name must match exactly one model.
                            Optional when the folder has a .platform file (its displayName is used). A model is never created.
  --folder <dir>            A model folder (<Name>.SemanticModel). For detect: the folder the request names.
  --backup-dir <dir>        Where backups are saved. Default: ./smc-backups.   (--out is the same option)
  --base-fingerprint <hex>  apply, verify: the fingerprint of the model the change was prepared on.
  --change-set <file>       apply: a change-set.json; its base fingerprint is used when the folder is the proposed model of that change set.
  --dry-run                 apply, restore: read and report; nothing is written, nothing is saved.
  --source <dir>            detect: the checkout to look in. Default: .
  --from <sha> --to <sha>   detect: the commits a push changed.
  --json                    Print one JSON object instead of the report (progress goes to stderr).
  --help                    Print this text.

Exit codes: 0 done or nothing to do, 1 failure (also a failed run that was rolled back), 2 the live model differs from what was expected
(verify found a difference, or apply refused because the model changed since the change set was prepared).
The token comes from the environment variable FABRIC_TOKEN, or from the Azure CLI (az login). It is never printed.
`;

const FABRIC_RESOURCE = 'https://api.fabric.microsoft.com';
const DEFAULT_BASE_URL = 'https://api.fabric.microsoft.com/v1';
const ALLOWED_HOST_SUFFIXES = ['fabric.microsoft.com', 'analysis.windows.net', 'powerbi.com'];
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_FINGERPRINT = /^[0-9a-f]{64}$/;
const TOKEN_SHAPE = /^[A-Za-z0-9._~+/=-]{20,8192}$/;
const SUFFIX = '.SemanticModel';
const LIMITS = Object.freeze({ files: 5000, fileBytes: 32_000_000, totalBytes: 96_000_000, pathChars: 240, pages: 100, changeSetBytes: 5_000_000, listed: 12 });
const RUN_LIMIT_MS = 45 * 60_000;
const STEP_MS = 150_000;
// Files that belong to a person's machine, not to the model: never read into a definition, never sent, never removed. Lower case.
const LOCAL_ONLY_NAMES = ['.gitignore', '.gitattributes', '.ds_store', 'thumbs.db', 'desktop.ini'];
const LOCAL_ONLY_PATHS = ['.pbi/localsettings.json', '.pbi/cache.abf'];
const RESERVED_NAMES = /^(con|prn|aux|nul|com\d|lpt\d)$/i;
const BACKUP_REASONS = new Set(['manual', 'export', 'before-apply', 'before-restore']);
const INVISIBLE = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;

export const EXIT = Object.freeze({ ok: 0, failure: 1, differs: 2 });

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Errors and text

/** A problem the person running the tool can act on. The message is plain and safe to show. */
export class CliError extends Error {
  constructor(message, { status = 'failed', exitCode = EXIT.failure, details = {} } = {}) {
    super(message);
    this.name = 'CliError';
    this.status = status;
    this.exitCode = exitCode;
    this.details = details;
  }
}

/** A value from outside (a name, a path, a message) made fit to print on one line. */
export function shown(value, max = 200) {
  const text = String(value ?? '').normalize('NFC').replace(INVISIBLE, ' ').replace(/`/g, "'").replace(/\s+/g, ' ').trim();
  const points = Array.from(text);
  return points.length > max ? `${points.slice(0, Math.max(1, max - 1)).join('').trimEnd()}…` : text;
}

const SECRET_PATTERNS = [
  [/\beyJ[\w-]{8,}\.[\w-]{8,}(?:\.[\w-]*)?/g, '[token hidden]'],
  [/\bBearer\s+[\w.~+/=-]{16,}/gi, 'Bearer [token hidden]'],
];

/** Text with the token, and anything shaped like one, taken out. */
export function scrub(text, secrets = []) {
  let out = String(text ?? '');
  for (const secret of secrets) if (secret && secret.length >= 8) out = out.split(secret).join('[token hidden]');
  return SECRET_PATTERNS.reduce((value, [pattern, replacement]) => value.replace(pattern, replacement), out);
}

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
const list = (items, max = LIMITS.listed) => `${items.slice(0, max).map((item) => shown(item, 120)).join(', ')}${items.length > max ? `, and ${items.length - max} more` : ''}`;
const normalizeName = (value) => String(value ?? '').normalize('NFC').trim();
const sameName = (a, b) => normalizeName(a).toLocaleLowerCase('en-US') === normalizeName(b).toLocaleLowerCase('en-US');

export function isLocalOnly(relative) {
  const lower = String(relative).toLowerCase();
  return LOCAL_ONLY_PATHS.includes(lower) || LOCAL_ONLY_NAMES.includes(lower.slice(lower.lastIndexOf('/') + 1));
}

/** The same folder name the bundle uses: letters, digits, space, dash, underscore and dot; never empty, never a device name. */
export function folderStem(displayName) {
  let name = String(displayName ?? '').normalize('NFC').replace(/[^\p{L}\p{N}\p{M} ._-]/gu, '_').replace(/ {2,}/g, ' ');
  name = Array.from(name).slice(0, 80).join('').replace(/^[ .]+|[ .]+$/g, '');
  if (!name) name = 'Model';
  if (RESERVED_NAMES.test(name.split('.')[0].trim())) name = `_${name}`;
  return name;
}

/** A path of a part as it may be written below a folder on any system. */
export function validatePartPath(relative) {
  if (typeof relative !== 'string' || !relative || relative.length > LIMITS.pathChars) throw new CliError(`A file name is empty or too long: ${shown(relative, 80)}`);
  if (/[\u0000-\u001f\u007f\\<>:"|?*]/.test(relative) || relative.startsWith('/') || relative.endsWith('/') || relative.split('/').some((segment) => !segment || segment === '.' || segment === '..' || /[ .]$/.test(segment))) {
    throw new CliError(`A file name cannot be stored safely in a folder: ${shown(relative, 80)}`);
  }
  return relative;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Arguments

const OPTIONS = {
  workspace: true, model: true, folder: true, out: true, 'backup-dir': true, 'base-fingerprint': true, 'change-set': true, source: true, from: true, to: true,
  'dry-run': false, json: false, help: false,
};
const COMMANDS = {
  backup: ['workspace', 'model', 'folder', 'out', 'backup-dir', 'json'],
  verify: ['workspace', 'model', 'folder', 'base-fingerprint', 'json'],
  apply: ['workspace', 'model', 'folder', 'out', 'backup-dir', 'base-fingerprint', 'change-set', 'dry-run', 'json'],
  restore: ['workspace', 'model', 'folder', 'out', 'backup-dir', 'dry-run', 'json'],
  detect: ['source', 'folder', 'from', 'to', 'json'],
};

/** @returns {{ command?: string, options: Record<string, string | boolean>, help: boolean }} */
export function parseArgs(argv) {
  if (argv.some((token) => token === '-h' || token === '--help')) return { options: {}, help: true };
  const options = {};
  let command;
  for (let index = 0; index < argv.length; index++) {
    const token = String(argv[index]);
    if (!token.startsWith('--')) {
      if (command !== undefined) throw new CliError(`Unexpected argument: ${shown(token, 60)}. See --help.`);
      command = token;
      continue;
    }
    const equals = token.indexOf('=');
    const name = token.slice(2, equals < 0 ? undefined : equals);
    if (!Object.hasOwn(OPTIONS, name)) throw new CliError(`Unknown option: --${shown(name, 40)}. See --help.`);
    if (Object.hasOwn(options, name)) throw new CliError(`The option --${name} is given twice.`);
    if (!OPTIONS[name]) {
      if (equals >= 0) throw new CliError(`The option --${name} takes no value.`);
      options[name] = true;
      continue;
    }
    const value = equals >= 0 ? token.slice(equals + 1) : argv[++index];
    if (value === undefined || (equals < 0 && String(value).startsWith('--')) || !String(value).trim()) throw new CliError(`The option --${name} needs a value.`);
    options[name] = String(value);
  }
  if (command === undefined) throw new CliError('Say what to do: backup, verify, apply, restore or detect. See --help.');
  if (!Object.hasOwn(COMMANDS, command)) throw new CliError(`Unknown command: ${shown(command, 40)}. The commands are backup, verify, apply, restore and detect.`);
  for (const name of Object.keys(options)) {
    if (!COMMANDS[command].includes(name)) throw new CliError(`The option --${name} is not used by ${command}. See --help.`);
  }
  return { command, options, help: false };
}

function requireGuid(value, option) {
  if (!GUID.test(String(value ?? ''))) throw new CliError(`${option} must be an id (a GUID), for example 00000000-0000-0000-0000-000000000000.`);
  return String(value).toLowerCase();
}

function requireFingerprint(value, option) {
  const text = String(value ?? '').trim().toLowerCase();
  if (!HEX_FINGERPRINT.test(text)) throw new CliError(`${option} must be 64 hexadecimal characters (the fingerprint in change-set.json).`);
  return text;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Output: a report for people, or one JSON object. The token never gets through.

function makeOutput({ stdout, stderr, json, secrets }) {
  return {
    json,
    secrets,
    say(line = '') { (json ? stderr : stdout).write(`${scrub(line, secrets)}\n`); },
    result(object) { stdout.write(`${scrub(JSON.stringify(object), secrets)}\n`); },
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Programs and the token

/** Runs a program without a shell and gives back what it printed. Nothing is echoed: the caller decides what may be shown. */
export function runProgram(file, args, { timeoutMs = 60_000, cwd, maxBytes = 4_000_000 } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(file, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, shell: false, cwd });
    } catch (error) {
      resolve({ status: null, stdout: '', stderr: '', error });
      return;
    }
    const chunks = { out: [], err: [] };
    const size = { out: 0, err: 0 };
    let finished = false;
    const finish = (result) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve({ stdout: Buffer.concat(chunks.out).toString('utf8'), stderr: Buffer.concat(chunks.err).toString('utf8'), ...result });
    };
    const keep = (kind) => (chunk) => {
      size[kind] += chunk.length;
      if (size[kind] <= maxBytes) chunks[kind].push(chunk);
    };
    const timer = setTimeout(() => { child.kill(); finish({ status: null, error: Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }) }); }, timeoutMs);
    child.stdout.on('data', keep('out'));
    child.stderr.on('data', keep('err'));
    child.on('error', (error) => finish({ status: null, error }));
    child.on('close', (status) => finish({ status }));
  });
}

/** The token: FABRIC_TOKEN, or the Azure CLI. Returned to the caller only, never printed. */
export async function getToken({ env, runCommand = runProgram, platform = process.platform }) {
  const fromEnv = typeof env.FABRIC_TOKEN === 'string' ? env.FABRIC_TOKEN.trim().replace(/^Bearer\s+/i, '') : '';
  if (env.FABRIC_TOKEN !== undefined && env.FABRIC_TOKEN !== '') {
    if (!TOKEN_SHAPE.test(fromEnv)) throw new CliError('FABRIC_TOKEN does not look like an access token. Unset it to use the Azure CLI (az login) instead.');
    return fromEnv;
  }
  const args = ['account', 'get-access-token', '--resource', FABRIC_RESOURCE, '--query', 'accessToken', '-o', 'tsv'];
  const [file, fileArgs] = platform === 'win32' ? ['cmd.exe', ['/c', 'az', ...args]] : ['az', args];
  const result = await runCommand(file, fileArgs, { timeoutMs: 90_000 });
  if (result.error?.code === 'ENOENT') throw new CliError('The Azure CLI (az) is not installed, so there is no way to get a token. Install it and run az login, or set FABRIC_TOKEN.');
  const token = String(result.stdout ?? '').trim();
  if (result.status !== 0 || !TOKEN_SHAPE.test(token)) throw new CliError('Could not get a token from the Azure CLI. Run az login (in a pipeline: sign in first, for example with azure/login), or set FABRIC_TOKEN.');
  return token;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Fabric: only to the base URL, only with the token, never more than the two reads the tool needs itself

/** The base URL: Fabric's, or one from FABRIC_BASE_URL that is a Fabric host over https, or this computer (which is how the tests run it). */
export function resolveBaseUrl(env) {
  const raw = env.FABRIC_BASE_URL;
  if (raw === undefined || raw === '') return DEFAULT_BASE_URL;
  let url;
  try { url = new URL(String(raw)); } catch { throw new CliError('FABRIC_BASE_URL is not a valid URL.'); }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  const host = url.hostname.toLowerCase();
  const allowedHost = ALLOWED_HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
  if (url.username || url.password || url.search || url.hash || !((url.protocol === 'https:' && allowedHost) || (['http:', 'https:'].includes(url.protocol) && loopback))) {
    throw new CliError('FABRIC_BASE_URL is not allowed: it must be https on a Fabric host (the token is never sent anywhere else).');
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

function explainStatus(status, retryAfter) {
  if (status === 401) return 'Fabric did not accept the token (401). Sign in again (az login), or check FABRIC_TOKEN.';
  if (status === 403) return 'Fabric refused access (403). The identity needs the role Contributor (or higher) in the workspace, and for a service principal the tenant setting "Service principals can use Fabric APIs" must be on.';
  if (status === 404) return 'Fabric did not find the workspace or the model (404). Check the ids, and that the identity can see the workspace.';
  if (status === 429) {
    const seconds = Number(retryAfter);
    return `Fabric is limiting the number of calls (429). Try again${Number.isFinite(seconds) && seconds > 0 ? ` in ${Math.ceil(seconds)} seconds` : ' later'}.`;
  }
  if (status >= 500) return `Fabric reported an error (${status}). Try again later.`;
  return `Fabric answered with an unexpected status (${status}).`;
}

async function fabricGet(ctx, pathAndQuery) {
  const url = new URL(`${ctx.baseUrl}${pathAndQuery}`);
  if (url.origin !== new URL(ctx.baseUrl).origin) throw new CliError('Refusing to send the token anywhere but to Fabric.');
  let response;
  for (let attempt = 1; ; attempt++) {
    try {
      response = await ctx.fetch(url.toString(), { method: 'GET', headers: { Authorization: `Bearer ${ctx.token}`, Accept: 'application/json' }, signal: AbortSignal.timeout(60_000) });
    } catch {
      throw new CliError('Could not reach Fabric. Check the network and try again.');
    }
    // A call that Fabric asks to be repeated, or that it answered with an error of its own, is tried again twice before it is reported.
    if ((response.status === 429 || response.status >= 500) && attempt < 3) {
      await ctx.sleep(Math.min(Math.max(Number(response.headers?.get?.('retry-after')) || 3, 1), 30) * 1000);
      continue;
    }
    break;
  }
  if (!response.ok) throw new CliError(explainStatus(response.status, response.headers?.get?.('retry-after')), { details: { httpStatus: response.status } });
  let body;
  try { body = JSON.parse(await response.text()); } catch { throw new CliError('Fabric sent an answer that could not be read.'); }
  if (!body || typeof body !== 'object') throw new CliError('Fabric sent an answer that could not be read.');
  return body;
}

const asModel = (item) => (item && typeof item === 'object' && GUID.test(String(item.id)) && typeof item.displayName === 'string' ? { id: String(item.id).toLowerCase(), displayName: item.displayName } : undefined);

async function listModels(ctx, workspaceId) {
  const found = [];
  let token = '';
  for (let page = 0; page < LIMITS.pages; page++) {
    const body = await fabricGet(ctx, `/workspaces/${workspaceId}/semanticModels${token ? `?continuationToken=${encodeURIComponent(token)}` : ''}`);
    if (!Array.isArray(body.value)) throw new CliError('Fabric sent a list of models that could not be read.');
    for (const item of body.value) {
      const model = asModel(item);
      if (model) found.push(model);
    }
    token = typeof body.continuationToken === 'string' ? body.continuationToken : '';
    if (!token) return found;
  }
  throw new CliError('The workspace has more semantic models than this tool is willing to list. Name the model by its id with --model.');
}

/** The one model the run is about: by id, or by exact name. It stops when there is none or more than one, and it never creates anything. */
export async function resolveModel(ctx, workspaceId, { model, folder }) {
  const wanted = model ?? (folder?.platform?.displayName || folder?.stem);
  if (!wanted) throw new CliError('Say which model: --model <id or name>, or use a folder that has a .platform file.');
  let resolved;
  if (GUID.test(wanted)) {
    const body = await fabricGet(ctx, `/workspaces/${workspaceId}/semanticModels/${wanted.toLowerCase()}`).catch((error) => {
      if (error.details?.httpStatus === 404) throw new CliError('No semantic model with this id was found in the workspace. Check --model and --workspace.');
      throw error;
    });
    resolved = asModel(body);
    if (!resolved) throw new CliError('Fabric sent a description of the model that could not be read.');
  } else {
    const all = await listModels(ctx, workspaceId);
    let matches = all.filter((item) => normalizeName(item.displayName) === normalizeName(wanted));
    if (!matches.length) matches = all.filter((item) => sameName(item.displayName, wanted));
    if (!matches.length) throw new CliError(`No semantic model named "${shown(wanted, 80)}" was found in the workspace. Check the name, or pass the id with --model. Nothing is ever created.`);
    if (matches.length > 1) throw new CliError(`More than one semantic model is named "${shown(wanted, 80)}" in the workspace (ids: ${matches.map((item) => item.id).join(', ')}). Pass the one you mean by its id with --model.`);
    [resolved] = matches;
  }
  const platformName = folder?.platform?.displayName;
  if (platformName && !sameName(platformName, resolved.displayName)) {
    throw new CliError(`The folder says the model is called "${shown(platformName, 80)}", but the model it would change is called "${shown(resolved.displayName, 80)}". If the model was renamed, change displayName in the .platform file of the folder; otherwise this is the wrong model or the wrong folder.`);
  }
  return { workspaceId, modelId: resolved.id, displayName: resolved.displayName };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// A model folder on disk, as definition parts

/**
 * Reads a folder into definition parts. Files of a person's machine are left out, a link stops everything, and the size is capped.
 * @returns {{ dir: string, name: string, stem: string, parts: { path: string, payload: string, payloadType: 'InlineBase64' }[], ignored: string[], platform: { type: string, displayName: string } | null }}
 */
export function readModelFolder(dir, fsApi = fs) {
  let info;
  try { info = fsApi.lstatSync(dir); } catch { throw new CliError(`The folder was not found: ${shown(dir)}`); }
  if (info.isSymbolicLink()) throw new CliError(`The folder is a link, which is not allowed: ${shown(dir)}`);
  if (!info.isDirectory()) throw new CliError(`This is not a folder: ${shown(dir)}`);
  const parts = [];
  const ignored = [];
  let total = 0;
  const walk = (current, prefix) => {
    const entries = fsApi.readdirSync(current, { withFileTypes: true }).sort((a, b) => byText(a.name, b.name));
    for (const entry of entries) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(current, entry.name);
      if (entry.isSymbolicLink()) throw new CliError(`${shown(relative)} is a link. Links are not allowed inside a model folder.`);
      if (entry.isDirectory()) {
        if (entry.name === '.git') { ignored.push(`${relative}/`); continue; }
        walk(full, relative);
        continue;
      }
      if (!entry.isFile()) throw new CliError(`${shown(relative)} is not a regular file.`);
      if (isLocalOnly(relative)) { ignored.push(relative); continue; }
      validatePartPath(relative);
      if (parts.length >= LIMITS.files) throw new CliError(`The folder has more than ${LIMITS.files} files.`);
      const bytes = fsApi.readFileSync(full);
      total += bytes.length;
      if (bytes.length > LIMITS.fileBytes || total > LIMITS.totalBytes) throw new CliError('The folder is larger than this tool is willing to send.');
      parts.push({ path: relative, payload: bytes.toString('base64'), payloadType: 'InlineBase64' });
    }
  };
  walk(dir, '');
  parts.sort((a, b) => byText(a.path, b.path));
  const have = new Set(parts.map((part) => part.path));
  if (have.has('model.bim')) throw new CliError('The folder holds the model in the TMSL format (model.bim). Only the TMDL format (definition/model.tmdl) is supported.');
  if (!have.has('definition.pbism') || !have.has('definition/model.tmdl')) {
    throw new CliError(`This does not look like a semantic model folder in the TMDL format: it needs definition.pbism and definition/model.tmdl. Folder: ${shown(dir)}`);
  }
  let platform = null;
  const platformPart = parts.find((part) => part.path === '.platform');
  if (platformPart) {
    try {
      const metadata = JSON.parse(Buffer.from(platformPart.payload, 'base64').toString('utf8'))?.metadata;
      if (metadata && typeof metadata === 'object') platform = { type: typeof metadata.type === 'string' ? metadata.type : '', displayName: typeof metadata.displayName === 'string' ? metadata.displayName.trim().slice(0, 256) : '' };
    } catch {
      throw new CliError('The .platform file of the folder is not valid JSON.');
    }
    if (platform?.type && platform.type !== 'SemanticModel') throw new CliError(`The folder is for an item of the type ${shown(platform.type, 40)}, not for a semantic model.`);
  }
  const name = path.basename(path.resolve(dir));
  return { dir, name, stem: name.endsWith(SUFFIX) ? name.slice(0, -SUFFIX.length) : name, parts, ignored, platform };
}

const asBytes = (part) => Buffer.from(part.payload, 'base64');
const inlineParts = (parts) => parts.filter((part) => !part.payloadType || part.payloadType === 'InlineBase64');

/** What differs between two definitions: strict, byte by byte. */
export function compareParts(live, target) {
  const hashes = (parts) => new Map(inlineParts(parts).map((part) => [part.path, sha256(asBytes(part))]));
  const a = hashes(live);
  const b = hashes(target);
  const changed = [];
  const added = [];
  const removed = [];
  for (const [file, hash] of b) {
    if (!a.has(file)) added.push(file);
    else if (a.get(file) !== hash) changed.push(file);
  }
  for (const file of a.keys()) if (!b.has(file)) removed.push(file);
  for (const group of [changed, added, removed]) group.sort(byText);
  return { changed, added, removed, same: b.size - changed.length - added.length, equal: !changed.length && !added.length && !removed.length };
}

/** Whether the live definition is the folder, allowing the differences the service is known to make when it stores a definition (the apply code decides which). */
function sameAsTarget(live, target, comparison) {
  if (comparison.equal) return { equal: true, problems: [] };
  if (typeof core.verifyApplied !== 'function') return { equal: false, problems: [] };
  const paths = [...new Set([...inlineParts(live), ...inlineParts(target)].map((part) => part.path))].sort(byText);
  try {
    const result = core.verifyApplied({ before: live, after: live, target, changedPaths: paths });
    return { equal: result?.ok === true, problems: Array.isArray(result?.problems) ? result.problems : [] };
  } catch {
    return { equal: false, problems: [] };
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Backups: a folder per backup, `<timestamp>-<reason>/<Name>.SemanticModel/...` and a manifest.json, written to disk and read back from disk

const stamp = (when) => new Date(when).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');

function writeDurable(file, bytes, fsApi) {
  const handle = fsApi.openSync(file, 'wx');
  try {
    fsApi.writeSync(handle, bytes, 0, bytes.length);
    fsApi.fsyncSync(handle);
  } finally {
    fsApi.closeSync(handle);
  }
}

function makeBackupStore({ dir, model, now, fsApi = fs }) {
  const root = path.resolve(dir);
  const folderName = `${folderStem(model.displayName)}${SUFFIX}`;
  const locate = (id) => {
    if (!/^[0-9]{8}T[0-9]{6}Z-[a-z-]+(?:-\d+)?$/.test(id)) throw new CliError('The backup name is not valid.');
    return path.join(root, id);
  };
  return {
    root,
    folderName,
    dirOf: (id) => locate(id),
    async save(parts, reason) {
      const label = BACKUP_REASONS.has(reason) ? reason : 'manual';
      const live = inlineParts(parts);
      if (!live.length) throw new CliError('The live model has no files, so there is nothing to back up.');
      const unsafe = live.find((part) => isLocalOnly(part.path));
      if (unsafe) throw new CliError(`The live model contains a file the tool cannot save as it is: ${shown(unsafe.path, 80)}. Nothing was changed.`);
      let id = `${stamp(now())}-${label}`;
      for (let attempt = 2; fsApi.existsSync(path.join(root, id)); attempt++) id = `${stamp(now())}-${label}-${attempt}`;
      const target = locate(id);
      try {
        fsApi.mkdirSync(path.join(target, folderName), { recursive: true });
        const rows = [];
        let bytes = 0;
        for (const part of [...live].sort((a, b) => byText(a.path, b.path))) {
          validatePartPath(part.path);
          const data = asBytes(part);
          const file = path.join(target, folderName, ...part.path.split('/'));
          fsApi.mkdirSync(path.dirname(file), { recursive: true });
          writeDurable(file, data, fsApi);
          rows.push({ path: part.path, sha256: sha256(data), bytes: data.length });
          bytes += data.length;
        }
        const manifest = {
          version: 1,
          tool: 'semantic-model-checklist',
          createdAt: new Date(now()).toISOString(),
          reason: label,
          model: { workspaceId: model.workspaceId, modelId: model.modelId, displayName: model.displayName },
          folder: folderName,
          fingerprint: core.fingerprintParts(live),
          partCount: rows.length,
          bytes,
          parts: rows,
        };
        writeDurable(path.join(target, 'manifest.json'), Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`), fsApi);
        return { id, fingerprint: manifest.fingerprint };
      } catch (error) {
        if (error instanceof CliError) throw error;
        throw new CliError(`The backup could not be written to ${shown(target)}. Nothing was changed in the model. (${shown(error?.code ?? 'error', 40)})`);
      }
    },
    /** Reads a backup back from disk and checks every file against the manifest. */
    async load(id) {
      return readBackup(path.join(locate(id), folderName), { fsApi }).parts;
    },
  };
}

/** The manifest.json next to a backup folder, when there is one that this tool wrote; undefined when there is none or it is someone else's. */
function readManifest(folderPath, fsApi, required) {
  const manifestPath = path.join(path.dirname(path.resolve(folderPath)), 'manifest.json');
  if (!fsApi.existsSync(manifestPath)) {
    if (required) throw new CliError('The backup has no manifest.json, so it cannot be checked.');
    return undefined;
  }
  let manifest;
  try {
    if (fsApi.statSync(manifestPath).size > LIMITS.changeSetBytes) throw new Error('too large');
    manifest = JSON.parse(fsApi.readFileSync(manifestPath, 'utf8'));
  } catch {
    if (required) throw new CliError('The manifest.json of the backup could not be read.');
    return undefined;
  }
  if (manifest?.tool !== 'semantic-model-checklist') {
    if (required) throw new CliError('The manifest.json of the backup is not one this tool wrote.');
    return undefined;
  }
  if (manifest.version !== 1 || !Array.isArray(manifest.parts) || manifest.folder !== path.basename(path.resolve(folderPath))) {
    throw new CliError('The manifest.json next to the folder does not belong to it, so the backup is not used.');
  }
  return manifest;
}

/** The parts of a backup folder, after checking them against the manifest.json next to the folder (a backup made by this tool has one). */
export function readBackup(folderPath, { fsApi = fs, requireManifest = true } = {}) {
  const folder = readModelFolder(folderPath, fsApi);
  const manifest = readManifest(folderPath, fsApi, requireManifest);
  if (manifest) {
    const expected = new Map(manifest.parts.map((row) => [row?.path, row?.sha256]));
    const problems = [];
    for (const part of folder.parts) {
      if (!expected.has(part.path)) problems.push(`${part.path} is not in the manifest`);
      else if (expected.get(part.path) !== sha256(asBytes(part))) problems.push(`${part.path} was changed`);
    }
    for (const file of expected.keys()) if (!folder.parts.some((part) => part.path === file)) problems.push(`${file} is missing`);
    if (problems.length) throw new CliError(`The backup was changed after it was made, so it is not used: ${list(problems, 5)}.`);
  }
  return { folder, manifest: manifest ?? null, parts: folder.parts };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// The change set that a bundle brings

function readChangeSet(file, fsApi = fs) {
  let text;
  try {
    if (fsApi.statSync(file).size > LIMITS.changeSetBytes) throw new Error('too large');
    text = fsApi.readFileSync(file, 'utf8');
  } catch (error) {
    throw new CliError(error?.code === 'ENOENT' ? `The change set was not found: ${shown(file)}` : `The change set could not be read: ${shown(file)}`);
  }
  let value;
  try { value = JSON.parse(text); } catch { throw new CliError('The change set is not valid JSON.'); }
  if (value?.version !== 1 || value?.tool !== 'semantic-model-checklist' || !HEX_FINGERPRINT.test(String(value?.base?.fingerprint)) || !HEX_FINGERPRINT.test(String(value?.proposed?.fingerprint))) {
    throw new CliError('The change set is not one this tool knows (version 1 of the Semantic Model Checklist).');
  }
  return { base: value.base.fingerprint, proposed: value.proposed.fingerprint };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Commands

async function connect(io) {
  const token = await getToken({ env: io.env, runCommand: io.runCommand, platform: io.platform });
  io.output.secrets.push(token);
  return { token, baseUrl: resolveBaseUrl(io.env), fetch: io.fetch, sleep: io.sleep, now: io.now, signal: AbortSignal.timeout(RUN_LIMIT_MS) };
}

function describeModel(out, model) {
  out.say(`Model: "${shown(model.displayName)}" (${model.modelId}) in workspace ${model.workspaceId}`);
}

async function readLive(ctx, model, io) {
  requireCore('getDefinition', 'fingerprintParts');
  for (let attempt = 1; ; attempt++) {
    try {
      return await core.getDefinition(ctx, model.workspaceId, model.modelId);
    } catch (error) {
      // The apply code has already waited for what Fabric asked for; a blip of Fabric's own is tried again twice before it is reported.
      if (error?.transient === true && attempt < 3) {
        await io.sleep(Math.min(Math.max(Number(error.retryAfter) || 5, 1), 30) * 1000);
        continue;
      }
      throw new CliError(shown(scrub(error?.message ?? 'The model could not be read.', [ctx.token]), 400) || 'The model could not be read.');
    }
  }
}

function explainDifferences(out, comparison, problems = []) {
  const parts = [
    [comparison.changed, 'different'],
    [comparison.added, 'only in the folder'],
    [comparison.removed, 'only in the live model'],
  ];
  for (const [files, label] of parts) if (files.length) out.say(`  ${plural(files.length, 'file')} ${label}: ${list(files)}`);
  for (const problem of problems.slice(0, 5)) out.say(`  ${shown(problem, 300)}`);
}

const differencesOf = (comparison) => ({ changed: comparison.changed.slice(0, 50), added: comparison.added.slice(0, 50), removed: comparison.removed.slice(0, 50) });

async function commandBackup(options, io) {
  const { output: out } = io;
  const workspaceId = requireGuid(options.workspace, '--workspace');
  const backupDir = backupDirOf(options, io);
  const folder = options.folder ? readModelFolder(path.resolve(io.cwd, options.folder)) : undefined;
  if (!options.model && !folder) throw new CliError('Say which model: --model <id or name>, or --folder with a .platform file.');
  const ctx = await connect(io);
  const model = await resolveModel(ctx, workspaceId, { model: options.model, folder });
  describeModel(out, model);
  const live = await readLive(ctx, model, io);
  const store = makeBackupStore({ dir: backupDir, model, now: io.now });
  const saved = await store.save(live, 'manual');
  await store.load(saved.id);
  const where = store.dirOf(saved.id);
  out.say(`Saved a backup of ${plural(inlineParts(live).length, 'file')} (fingerprint ${saved.fingerprint}).`);
  out.say(`Backup: ${shown(where)}`);
  return {
    ok: true, status: 'backed-up', exitCode: EXIT.ok, message: `Backup saved: ${shown(where)}`,
    model, backup: { id: saved.id, dir: where, folder: store.folderName, fingerprint: saved.fingerprint, partCount: inlineParts(live).length },
  };
}

async function commandVerify(options, io) {
  const { output: out } = io;
  const workspaceId = requireGuid(options.workspace, '--workspace');
  if (Boolean(options.folder) === Boolean(options['base-fingerprint'])) throw new CliError('verify needs one thing to compare the live model with: --folder <dir> or --base-fingerprint <hex>.');
  const expected = options['base-fingerprint'] ? requireFingerprint(options['base-fingerprint'], '--base-fingerprint') : '';
  const folder = options.folder ? readModelFolder(path.resolve(io.cwd, options.folder)) : undefined;
  const ctx = await connect(io);
  const model = await resolveModel(ctx, workspaceId, { model: options.model, folder });
  describeModel(out, model);
  const live = await readLive(ctx, model, io);
  const fingerprint = core.fingerprintParts(live);
  if (expected) {
    if (fingerprint === expected) return { ok: true, status: 'base-matches', exitCode: EXIT.ok, message: 'The live model is still the one the change was prepared on.', model, fingerprint };
    return {
      ok: false, status: 'base-differs', exitCode: EXIT.differs, model, fingerprint, expected,
      message: 'The live model is not the one the change was prepared on: it has changed since.',
    };
  }
  const comparison = compareParts(live, folder.parts);
  const verdict = sameAsTarget(live, folder.parts, comparison);
  if (verdict.equal) {
    return { ok: true, status: 'matches', exitCode: EXIT.ok, message: `The live model matches the folder (${plural(comparison.same, 'file')} compared).`, model, fingerprint, compared: comparison.same };
  }
  out.say('The live model is different from the folder:');
  explainDifferences(out, comparison, verdict.problems);
  return {
    ok: false, status: 'differs', exitCode: EXIT.differs, model, fingerprint, differences: differencesOf(comparison),
    message: `The live model is different from the folder (${plural(comparison.changed.length + comparison.added.length + comparison.removed.length, 'file')}).`,
  };
}

function backupDirOf(options, io) {
  if (options.out && options['backup-dir'] && path.resolve(io.cwd, options.out) !== path.resolve(io.cwd, options['backup-dir'])) throw new CliError('--out and --backup-dir are the same option: give one of them.');
  return path.resolve(io.cwd, options['backup-dir'] ?? options.out ?? 'smc-backups');
}

function operationSummary(operation) {
  return {
    id: operation.id, kind: operation.kind, state: operation.state, message: operation.message, done: operation.done, ok: operation.ok, backupId: operation.backupId,
    verification: operation.verification, rolledBack: operation.rolledBack === true, needsAttention: operation.needsAttention === true,
  };
}

/** Drives the resumable operation of the apply code until it is done. Progress is shown, and a summary is kept next to the backups. */
async function runOperation(ctx, operation, store, io, label) {
  const { output: out } = io;
  const started = io.now();
  let last = '';
  let current = operation;
  const journal = path.join(store.root, `${stamp(started)}-${label}-operation.json`);
  const remember = (state) => {
    try {
      fs.mkdirSync(store.root, { recursive: true });
      fs.writeFileSync(journal, `${JSON.stringify(operationSummary(state), null, 2)}\n`);
    } catch { /* the summary is a convenience: the backups are what matters */ }
  };
  const show = (state) => {
    if (state.message && state.message !== last) { out.say(`  ${shown(state.message, 400)}`); last = state.message; }
  };
  const deps = {
    saveBackup: (parts, reason) => store.save(parts, reason),
    loadBackup: (id) => store.load(id),
    onProgress: (state) => { show(state); remember(state); },
  };
  while (!current.done) {
    if (io.now() - started > RUN_LIMIT_MS) {
      throw new CliError(`The update did not finish in time. Do not run anything else yet: check the model in Fabric, then run verify. ${store.root ? `Backups so far are in ${shown(store.root)}.` : ''}`.trim());
    }
    const before = `${current.state}|${current.message}`;
    try {
      current = await core.advanceOperation(ctx, current, deps, { deadline: io.now() + STEP_MS });
    } catch (error) {
      throw new CliError(`${shown(scrub(error?.message ?? 'The update stopped.', [ctx.token]), 400)} The model may have been changed: check it in Fabric and run verify. Backups so far are in ${shown(store.root)}.`);
    }
    if (typeof current?.done !== 'boolean') throw new CliError('The apply code answered in a way this tool does not understand.');
    show(current);
    remember(current);
    if (!current.done && `${current.state}|${current.message}` === before) await io.sleep(2000);
  }
  return current;
}

function requireCore(...names) {
  for (const name of names) if (typeof core[name] !== 'function') throw new CliError(`This copy of the tool is incomplete: definition-apply.mjs has no ${name}.`);
}

async function commandApply(options, io) {
  const { output: out } = io;
  const workspaceId = requireGuid(options.workspace, '--workspace');
  if (!options.folder) throw new CliError('apply needs the folder that the model must become: --folder <dir>.');
  requireCore('getDefinition', 'newOperation', 'advanceOperation', 'fingerprintParts');
  const backupDir = backupDirOf(options, io);
  const folder = readModelFolder(path.resolve(io.cwd, options.folder));
  const changeSet = options['change-set'] ? readChangeSet(path.resolve(io.cwd, options['change-set'])) : undefined;
  let expected = options['base-fingerprint'] ? requireFingerprint(options['base-fingerprint'], '--base-fingerprint') : '';
  if (!expected && changeSet) {
    if (core.fingerprintParts(folder.parts) === changeSet.proposed) expected = changeSet.base;
    else out.say('Note: the folder is not exactly the proposed model of this change set (edited after the export?), so the change set is not used for the check against changes made since.');
  }
  const ctx = await connect(io);
  const model = await resolveModel(ctx, workspaceId, { model: options.model, folder });
  describeModel(out, model);
  if (folder.ignored.length) out.say(`Left out (not part of the model): ${list(folder.ignored, 6)}`);
  const live = await readLive(ctx, model, io);
  const comparison = compareParts(live, folder.parts);
  const verdict = sameAsTarget(live, folder.parts, comparison);
  if (verdict.equal) {
    return { ok: true, status: 'unchanged', exitCode: EXIT.ok, message: 'Nothing to do: the live model already matches the folder.', model, fingerprint: core.fingerprintParts(live) };
  }
  const liveFingerprint = core.fingerprintParts(live);
  if (expected && liveFingerprint !== expected) {
    throw new CliError('The model changed since the proposal was made, so nothing was written. Export the changes again from the current model, or run verify to see what is different.', { status: 'drift', exitCode: EXIT.differs, details: { fingerprint: liveFingerprint, expected } });
  }
  if (!expected) out.say('Note: no check against changes made since the change was prepared (no --base-fingerprint, and no change set that matches the folder).');
  if (comparison.removed.length) {
    throw new CliError(`The folder is missing ${plural(comparison.removed.length, 'file')} that the live model has: ${list(comparison.removed)}. Nothing was written: this tool does not remove parts of a model when it applies. Export the model into the folder again, or add the files.`, { status: 'removal-refused', details: { removed: comparison.removed.slice(0, 50) } });
  }
  out.say(`The folder differs from the live model in ${plural(comparison.changed.length + comparison.added.length, 'file')}:`);
  explainDifferences(out, comparison);
  if (options['dry-run']) {
    return { ok: true, status: 'dry-run', exitCode: EXIT.ok, message: 'Dry run: nothing was written and nothing was saved.', model, differences: differencesOf(comparison), checkedAgainstBase: Boolean(expected) };
  }
  const store = makeBackupStore({ dir: backupDir, model, now: io.now });
  const changedPaths = [...comparison.changed, ...comparison.added].sort(byText);
  const operation = core.newOperation({ kind: 'apply', workspaceId: model.workspaceId, modelId: model.modelId, expectedFingerprint: expected, targetParts: folder.parts, changedPaths });
  out.say('Applying (a backup of the live model is saved first):');
  const done = await runOperation(ctx, operation, store, io, 'apply');
  return finishOperation(done, { model, store, comparison, label: 'apply', drift: Boolean(expected) });
}

async function commandRestore(options, io) {
  const { output: out } = io;
  const workspaceId = requireGuid(options.workspace, '--workspace');
  if (!options.folder) throw new CliError('restore needs the folder that the model must go back to: --folder <dir>.');
  requireCore('getDefinition', 'newOperation', 'advanceOperation', 'fingerprintParts');
  const backupDir = backupDirOf(options, io);
  const folderPath = path.resolve(io.cwd, options.folder);
  const checked = readBackup(folderPath, { requireManifest: false });
  const folder = checked.folder;
  if (checked.manifest) out.say(`Backup checked: ${plural(checked.manifest.parts.length, 'file')} match the manifest (made ${shown(checked.manifest.createdAt, 40)}).`);
  const ctx = await connect(io);
  const model = await resolveModel(ctx, workspaceId, { model: options.model, folder });
  if (checked.manifest?.model?.modelId && checked.manifest.model.modelId !== model.modelId) {
    throw new CliError('This backup was made from another model (a different id). To use it for this model anyway, take the folder out of the backup (copy it elsewhere) and give that copy to --folder.');
  }
  describeModel(out, model);
  if (folder.ignored.length) out.say(`Left out (not part of the model): ${list(folder.ignored, 6)}`);
  const live = await readLive(ctx, model, io);
  const comparison = compareParts(live, folder.parts);
  const verdict = sameAsTarget(live, folder.parts, comparison);
  if (verdict.equal) {
    return { ok: true, status: 'unchanged', exitCode: EXIT.ok, message: 'Nothing to do: the live model already matches the folder.', model, fingerprint: core.fingerprintParts(live) };
  }
  out.say(`The live model differs from the folder in ${plural(comparison.changed.length + comparison.added.length + comparison.removed.length, 'file')}:`);
  explainDifferences(out, comparison);
  if (comparison.removed.length) out.say('A restore removes the files that only the live model has: that is what going back means.');
  if (options['dry-run']) {
    return { ok: true, status: 'dry-run', exitCode: EXIT.ok, message: 'Dry run: nothing was written and nothing was saved.', model, differences: differencesOf(comparison) };
  }
  const store = makeBackupStore({ dir: backupDir, model, now: io.now });
  const changedPaths = [...comparison.changed, ...comparison.added, ...comparison.removed].sort(byText);
  const operation = core.newOperation({ kind: 'restore', workspaceId: model.workspaceId, modelId: model.modelId, expectedFingerprint: '', targetParts: folder.parts, changedPaths });
  out.say('Restoring (a backup of the live model is saved first):');
  const done = await runOperation(ctx, operation, store, io, 'restore');
  return finishOperation(done, { model, store, comparison, label: 'restore', drift: false });
}

function finishOperation(done, { model, store, comparison, label, drift }) {
  const backup = done.backupId ? { id: done.backupId, dir: store.dirOf(done.backupId), folder: store.folderName } : undefined;
  const raw = String(done.message ?? '');
  const common = { model, backup, operation: operationSummary(done), differences: differencesOf(comparison) };
  if (done.ok) {
    const checked = done.verification;
    const detail = checked ? ` Read back and compared: ${plural(checked.changedPaths?.length ?? 0, 'changed file')} equal to the folder, ${plural(checked.unchangedChecked ?? 0, 'other file')} identical to before.` : '';
    return { ok: true, status: label === 'apply' ? 'applied' : 'restored', exitCode: EXIT.ok, message: `${label === 'apply' ? 'Applied' : 'Restored'}: the live model "${shown(model.displayName)}" matches the folder.${detail}${backup ? ` Backup of the model as it was: ${shown(backup.dir)}` : ''}`, ...common };
  }
  if (drift && /changed since/i.test(raw)) return { ok: false, status: 'drift', exitCode: EXIT.differs, message: shown(raw, 600), ...common };
  const status = done.rolledBack === true ? 'rolled-back' : done.needsAttention === true ? 'needs-attention' : 'failed';
  const text = status === 'needs-attention' ? raw.replace(/: download it from the backup list and restore it, or restore it with the command line tool\.$/, '.') : raw;
  const where = backup ? ` Backup: ${shown(backup.dir)}` : '';
  const how = status === 'needs-attention' && backup ? ` To put the model back, run restore with --folder "${shown(path.join(backup.dir, backup.folder))}".` : '';
  return { ok: false, status, exitCode: EXIT.failure, message: `${shown(text, 600)}${where}${how}`, ...common };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// detect: the one model folder a run is about

function folderOfChange(changedPath) {
  const segments = changedPath.split('/');
  for (let index = 0; index < segments.length - 1; index++) if (segments[index].endsWith(SUFFIX) && segments[index].length > SUFFIX.length) return segments.slice(0, index + 1).join('/');
  return undefined;
}

function scanForFolders(root, fsApi = fs) {
  const found = [];
  let visited = 0;
  const walk = (dir, prefix, depth) => {
    if (depth > 12) return;
    for (const entry of fsApi.readdirSync(dir, { withFileTypes: true }).sort((a, b) => byText(a.name, b.name))) {
      if (++visited > 200_000) throw new CliError('The checkout has too many files to look through.');
      if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name === '.git' || entry.name === 'node_modules') continue;
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.name.endsWith(SUFFIX) && entry.name.length > SUFFIX.length) found.push(relative);
      else walk(path.join(dir, entry.name), relative, depth + 1);
    }
  };
  walk(root, '', 0);
  return found;
}

function cleanRelative(value, option) {
  const text = String(value).replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/\/+$/, '');
  if (!text || text.startsWith('/') || /^[A-Za-z]:/.test(text) || /[\u0000-\u001f\u007f]/.test(text) || text.split('/').some((segment) => !segment || segment === '.' || segment === '..' || segment === '.git')) {
    throw new CliError(`${option} must be a folder inside the checkout, such as Sales.SemanticModel.`);
  }
  const leaf = text.split('/').at(-1);
  if (!leaf.endsWith(SUFFIX) || leaf.length <= SUFFIX.length) throw new CliError(`${option} must be a ${SUFFIX} folder with a name in front of it, such as Sales${SUFFIX}: ${shown(text, 80)}`);
  return text;
}

export async function detectFolder(options, io) {
  // A Windows-style checkout path (`.\smc-source`) is read the same way on every system: it is printed with forward slashes below, so it is resolved with them too
  // (on Linux and macOS a backslash would otherwise be part of a folder's name, and the checkout would not be found).
  const source = path.resolve(io.cwd, String(options.source ?? '.').replace(/\\/g, '/'));
  let info;
  try { info = fs.lstatSync(source); } catch { throw new CliError(`The checkout was not found: ${shown(options.source ?? '.')}`); }
  if (!info.isDirectory()) throw new CliError(`The checkout is not a folder: ${shown(options.source ?? '.')}`);
  let candidates;
  let origin;
  if (options.folder) {
    candidates = [cleanRelative(options.folder, '--folder')];
    origin = 'named';
  } else if (options.from || options.to) {
    if (!options.from || !options.to) throw new CliError('--from and --to go together.');
    const sha = /^[0-9a-f]{7,64}$/i;
    if (!sha.test(options.to) || !sha.test(options.from)) throw new CliError('--from and --to must be commit ids.');
    const newBranch = /^0+$/.test(options.from);
    const diff = newBranch ? undefined : await io.runCommand('git', ['-C', source, '-c', 'core.quotepath=false', 'diff', '--name-only', '-z', options.from, options.to, '--'], { timeoutMs: 120_000 });
    if (diff && diff.status === 0) {
      candidates = [...new Set(String(diff.stdout).split('\0').filter(Boolean).map(folderOfChange).filter(Boolean))].sort(byText);
      origin = 'changed';
      if (!candidates.length) throw new CliError('None of the files this push changed is in a *.SemanticModel folder.');
    } else {
      candidates = scanForFolders(source);
      origin = 'found';
    }
  } else {
    candidates = scanForFolders(source);
    origin = 'found';
  }
  if (!candidates.length) throw new CliError(`No ${SUFFIX} folder was found in the checkout. Name the folder with --folder.`);
  if (candidates.length > 1) {
    throw new CliError(`More than one model folder ${origin === 'changed' ? 'was changed' : 'was found'}: ${list(candidates)}. This pipeline changes one model per run: split the change, or run it by hand and name the folder.`);
  }
  const [chosen] = candidates;
  let target;
  try { target = fs.lstatSync(path.join(source, ...chosen.split('/'))); } catch { target = undefined; }
  if (!target) throw new CliError(`The folder ${shown(chosen, 80)} is not in this checkout (was it removed?). This pipeline never removes a model.`);
  if (target.isSymbolicLink() || !target.isDirectory()) throw new CliError(`${shown(chosen, 80)} is not a plain folder.`);
  const printed = options.source && options.source !== '.' ? `${String(options.source).replace(/\\/g, '/').replace(/\/+$/, '')}/${chosen}` : chosen;
  if (/[\u0000-\u001f\u007f]/.test(printed)) throw new CliError('The folder name has characters that are not allowed.');
  return { ok: true, status: 'found', exitCode: EXIT.ok, message: printed, folder: printed, relative: chosen };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------

/**
 * Runs one command. Everything that touches the world is passed in, so a test needs no network, no clock and no real program.
 * @returns {Promise<number>} the exit code
 */
export async function main(argv, {
  env = process.env, stdout = process.stdout, stderr = process.stderr, fetch: fetchImpl = globalThis.fetch, runCommand = runProgram,
  now = Date.now, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), cwd = process.cwd(), platform = process.platform,
} = {}) {
  const secrets = [];
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (error) {
    stderr.write(`${error instanceof CliError ? error.message : 'The command line could not be read.'}\n`);
    return EXIT.failure;
  }
  if (parsed.help) { stdout.write(USAGE); return EXIT.ok; }
  const { command, options } = parsed;
  const output = makeOutput({ stdout, stderr, json: options.json === true, secrets });
  const io = { env, output, fetch: fetchImpl, runCommand, now, sleep, cwd, platform };
  let result;
  try {
    if (command !== 'detect' && typeof fetchImpl !== 'function') throw new CliError('This version of Node.js has no fetch. Use Node.js 20 or newer.');
    const run = { backup: commandBackup, verify: commandVerify, apply: commandApply, restore: commandRestore, detect: detectFolder }[command];
    result = await run(options, io);
  } catch (error) {
    if (error instanceof CliError) result = { ok: false, status: error.status, exitCode: error.exitCode, message: error.message, ...error.details };
    else result = { ok: false, status: 'failed', exitCode: EXIT.failure, message: `Something unexpected went wrong: ${shown(scrub(error?.message ?? String(error), secrets), 300)}` };
  }
  if (output.json) {
    output.result({ ...result, command });
  } else if (result.ok) {
    if (command === 'detect') stdout.write(`${result.message}\n`);
    else output.say(result.message);
  } else {
    stderr.write(`${scrub(`Stopped: ${result.message}`, secrets)}\n`);
  }
  return result.exitCode;
}

const isMain = (() => {
  try { return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
})();

if (isMain) {
  process.once('SIGINT', () => {
    process.stderr.write('\nInterrupted. If an update was running, the model may be partly changed: check it in Fabric and run verify. Backups that were saved are kept.\n');
    process.exit(EXIT.failure);
  });
  process.exitCode = await main(process.argv.slice(2));
}

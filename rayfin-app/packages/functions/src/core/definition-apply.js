import { createHash, randomUUID } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { fingerprintParts } from './fingerprint.js';

export { fingerprintParts };

/** @typedef {{ path: string, payload: string, payloadType: 'InlineBase64' }} Part */
/** @typedef {{ token: string, baseUrl?: string, fetch?: typeof fetch, sleep?: (ms: number) => Promise<void>, now?: () => number, signal?: AbortSignal, requestTimeoutMs?: number, deadline?: number }} Ctx */

export const DEFAULT_BASE_URL = 'https://api.fabric.microsoft.com/v1';

/**
 * What Fabric does to the TMDL text it stores (live experiments on two models, 23 cases each) and that verification therefore accepts
 * in a changed TMDL file. Nothing else is accepted, and every other file must come back byte for byte.
 */
export const TOLERATED_NORMALISATIONS = Object.freeze([
  'line endings (CRLF to LF), trailing spaces and tabs, blank lines and a final blank line',
  'indentation with spaces instead of tabs',
  'the order of the properties of an object',
  'the order of objects of different kinds (a new measure is moved in front of the columns)',
  'the order of the measures of a table (Fabric keeps the order of the ones it had and stores a new measure after them, wherever the text that was sent put it)',
  'a true flag written as a bare keyword, and a flag that is off by default (isHidden: false) left out',
  'the case of enumeration values (summarizeBy: None is stored as none)',
  'quotes around a name or a value that does not need them',
  'the indentation of the lines of a DAX or Power Query expression',
  'the pretty-printing of the Copilot JSON files (the same data is the same file)',
]);

const TRUSTED_HOSTS = /(^|\.)(fabric\.microsoft\.com|analysis\.windows\.net|powerbi\.com)$/i;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256 = /^[0-9a-f]{64}$/;
const BACKUP_VERSION = 1;
const BACKUP_KIND = 'semantic-model-definition-backup';
const MANIFEST_KIND = 'semantic-model-backup-manifest';
const TOOL = 'semantic-model-checklist';

const MAX_PARTS = 5000;
const MAX_PATH = 400;
const MAX_TOTAL_BYTES = 128 * 1024 * 1024;
const MAX_RESPONSE_CHARS = 200_000_000;
const MAX_PACKED_CHARS = 200_000_000;
const MAX_PACKAGE_JSON_BYTES = 200_000_000;
const MAX_ZIP_BYTES = 200_000_000;
const MAX_PROBLEMS = 20;

/** The size limits that backups and ZIP files obey, for the code that reads them. */
export const LIMITS = Object.freeze({ maxParts: MAX_PARTS, maxTotalBytes: MAX_TOTAL_BYTES, maxZipBytes: MAX_ZIP_BYTES });

const REQUEST_TIMEOUT_MS = 60_000;
const READ_TIMEOUT_MS = 150_000;
const MAX_429_RETRIES = 3;
const MAX_AUTO_WAIT_S = 30;
const POLL_MS = 2_000;
const VERIFY_RETRY_MS = 4_000;
const UPDATE_TIMEOUT_MS = 15 * 60_000;
const MAX_VERIFY_ATTEMPTS = 3;
const MAX_GAVE_UP_VERIFY_ATTEMPTS = 12;
const MAX_PRE_WRITE_ATTEMPTS = 5;
const MAX_READ_ATTEMPTS = 5;
const MAX_POLL_FAILURES = 5;
const MAX_RECOVERY_ATTEMPTS = 3;
const MAX_STEPS = 400;

// ---------------------------------------------------------------------------------------------------------------------------------
// Errors and text safety

export class ApplyError extends Error {
  /** @param {string} message @param {{ code?: string, status?: number, retryAfter?: number, transient?: boolean }} [details] */
  constructor(message, { code = 'failed', status = 0, retryAfter = 0, transient = false } = {}) {
    super(message);
    this.name = 'ApplyError';
    this.code = code;
    this.status = status;
    this.retryAfter = retryAfter;
    this.transient = transient;
  }
}

const invalid = (message, code = 'invalid_input') => new ApplyError(message, { code });

const JWT = /\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*/g;
const BEARER = /\bBearer\s+[\w.~+/=-]+/gi;

/** Text that came from outside, made safe to show: no token, no control characters, one line, bounded. */
function scrub(value, token = '', limit = 300) {
  let text = String(value ?? '');
  if (token) text = text.split(token).join('[token removed]');
  text = text.replace(JWT, '[token removed]').replace(BEARER, '[token removed]').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

function requireGuid(value, label) {
  if (typeof value !== 'string' || !GUID.test(value.trim())) throw invalid(`${label} is not a valid identifier.`);
  return value.trim().toLowerCase();
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Parts: Fabric definition parts and the text files the review and the improver work with

/** True for a path that can be a part path and cannot escape a folder when it is written to disk. */
export function isSafePartPath(path) {
  if (typeof path !== 'string' || !path || path.length > MAX_PATH) return false;
  if (/[\\:\u0000-\u001f\u007f]/.test(path) || path.startsWith('/')) return false;
  return path.split('/').every((segment) => segment && segment !== '.' && segment !== '..');
}

export function assertPartPath(path) {
  if (!isSafePartPath(path)) throw invalid('The model definition contains an unsafe file path.', 'unsafe_path');
  return path;
}

export const decodePart = (part) => Buffer.from(part.payload, 'base64');
const isCanonicalBase64 = (payload) => typeof payload === 'string' && Buffer.from(payload, 'base64').toString('base64') === payload;

/**
 * Checks parts as they come from Fabric, a backup or a caller, and returns clean copies.
 * @returns {Part[]}
 */
export function normalizeParts(parts, { what = 'The model definition', allowEmpty = false } = {}) {
  if (!Array.isArray(parts)) throw invalid(`${what} has no parts.`);
  if (!parts.length && !allowEmpty) throw invalid(`${what} has no parts.`);
  if (parts.length > MAX_PARTS) throw invalid(`${what} has too many parts.`, 'too_large');
  const seen = new Set();
  const out = [];
  let total = 0;
  for (const part of parts) {
    if (!part || typeof part !== 'object') throw invalid(`${what} contains a part that is not valid.`);
    assertPartPath(part.path);
    const key = part.path.toLowerCase();
    if (seen.has(key)) throw invalid(`${what} lists the same file twice.`);
    seen.add(key);
    if (part.payloadType !== 'InlineBase64') throw invalid(`${what} has a part of a kind that the app cannot back up.`, 'unsupported');
    if (!isCanonicalBase64(part.payload)) throw invalid(`${what} has a part with unreadable content.`);
    total += Math.floor((part.payload.length * 3) / 4);
    if (total > MAX_TOTAL_BYTES) throw invalid(`${what} is too large.`, 'too_large');
    out.push({ path: part.path, payload: part.payload, payloadType: 'InlineBase64' });
  }
  return out;
}

/** @param {string} path @param {string} text @returns {Part} */
export function partFromText(path, text) {
  assertPartPath(path);
  return { path, payload: Buffer.from(text, 'utf8').toString('base64'), payloadType: 'InlineBase64' };
}

const textOf = (part) => decodePart(part).toString('utf8');

/** The definition as text files, the form the review and the change engine use. @param {Part[]} parts @returns {Map<string, string>} */
export function partsToFiles(parts) {
  return new Map(normalizeParts(parts).map((part) => [part.path, textOf(part)]));
}

/**
 * Parts for a map of text files, in the order of `template`. A file whose text did not change keeps the exact bytes of its template part,
 * a file that is not in the map is left out, and a file that the template does not have is added at the end.
 * @param {Map<string, string>} files @param {Part[]} template @returns {Part[]}
 */
export function filesToParts(files, template) {
  if (!(files instanceof Map)) throw invalid('The files are not valid.');
  const base = normalizeParts(template, { what: 'The original definition', allowEmpty: true });
  const known = new Set(base.map((part) => part.path));
  const out = [];
  for (const part of base) {
    if (!files.has(part.path)) continue;
    const text = files.get(part.path);
    if (typeof text !== 'string') throw invalid('A file of the definition is not text.');
    out.push(textOf(part) === text ? part : partFromText(part.path, text));
  }
  for (const path of [...files.keys()].filter((candidate) => !known.has(candidate)).sort()) {
    const text = files.get(path);
    if (typeof text !== 'string') throw invalid('A file of the definition is not text.');
    out.push(partFromText(path, text));
  }
  return out;
}

const byPath = (parts) => new Map(parts.map((part) => [part.path, decodePart(part)]));

/** Paths whose content differs between two definitions, or that exist in only one. @returns {string[]} */
export function changedPartPaths(before, after) {
  const a = byPath(normalizeParts(before, { allowEmpty: true }));
  const b = byPath(normalizeParts(after, { allowEmpty: true }));
  return [...new Set([...a.keys(), ...b.keys()])].filter((path) => !a.has(path) || !b.has(path) || Buffer.compare(a.get(path), b.get(path)) !== 0).sort();
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Talking to Fabric: every request goes through `send`, which is the only place where the token leaves this module

const now = (ctx) => (typeof ctx.now === 'function' ? ctx.now() : Date.now());

function sleep(ctx, ms) {
  if (typeof ctx.sleep === 'function') return ctx.sleep(ms);
  return new Promise((resolve, reject) => {
    const stopped = () => new ApplyError('The operation was stopped.', { code: 'aborted' });
    if (ctx.signal?.aborted) { reject(stopped()); return; }
    const onAbort = () => { clearTimeout(timer); reject(stopped()); };
    const timer = setTimeout(() => { ctx.signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    ctx.signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function requireToken(ctx) {
  const token = ctx?.token;
  if (typeof token !== 'string' || token.length < 8 || token.length > 8192 || !/^[\x21-\x7e]+$/.test(token)) throw new ApplyError('Sign in again: there is no valid Fabric sign-in to use.', { code: 'unauthorized' });
  return token;
}

const untrustedHost = () => new ApplyError('Fabric sent the app to an address it does not trust, so the request was stopped.', { code: 'untrusted_host' });

/** Only Fabric's own hosts (or, for local tests, the loopback address the caller configured) may receive the token. */
function trustedUrl(ctx, url) {
  let target;
  let base;
  try {
    target = new URL(url);
    base = new URL(ctx.baseUrl ?? DEFAULT_BASE_URL);
  } catch {
    throw untrustedHost();
  }
  if (target.username || target.password || base.username || base.password) throw untrustedHost();
  const official = (candidate) => candidate.protocol === 'https:' && TRUSTED_HOSTS.test(candidate.hostname);
  if (official(target)) return target;
  if (LOOPBACK_HOSTS.has(base.hostname) && target.origin === base.origin) return target;
  throw untrustedHost();
}

const baseUrlOf = (ctx) => String(ctx.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');

function retryAfterSeconds(response) {
  const raw = response.headers.get('retry-after');
  if (!raw) return 0;
  const seconds = /^\d+$/.test(raw.trim()) ? Number(raw) : Math.ceil((Date.parse(raw) - Date.now()) / 1000);
  return Number.isFinite(seconds) ? Math.min(Math.max(seconds, 0), 3600) : 0;
}

function requestSignal(ctx, timeoutMs) {
  const timeout = AbortSignal.timeout(timeoutMs ?? ctx.requestTimeoutMs ?? REQUEST_TIMEOUT_MS);
  if (!ctx.signal) return timeout;
  return typeof AbortSignal.any === 'function' ? AbortSignal.any([ctx.signal, timeout]) : ctx.signal;
}

function networkError(ctx, error) {
  if (ctx.signal?.aborted) return new ApplyError('The operation was stopped.', { code: 'aborted' });
  if (error?.name === 'TimeoutError' || error?.name === 'AbortError') return new ApplyError('Fabric did not answer in time.', { code: 'timeout', transient: true });
  return new ApplyError('Could not reach Fabric. Check the connection and try again.', { code: 'network', transient: true });
}

async function send(ctx, method, url, { body, timeoutMs } = {}) {
  const target = trustedUrl(ctx, url);
  trustedUrl(ctx, `${baseUrlOf(ctx)}/`);
  const token = requireToken(ctx);
  const doFetch = ctx.fetch ?? globalThis.fetch;
  if (typeof doFetch !== 'function') throw invalid('This environment cannot call Fabric.');
  for (let attempt = 0; ; attempt += 1) {
    let response;
    try {
      response = await doFetch(target.href, {
        method,
        redirect: 'manual',
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        body,
        signal: requestSignal(ctx, timeoutMs),
      });
    } catch (error) {
      throw networkError(ctx, error);
    }
    if (response.status === 429 && attempt < MAX_429_RETRIES) {
      const wait = retryAfterSeconds(response);
      const fits = wait <= MAX_AUTO_WAIT_S && (ctx.deadline === undefined || now(ctx) + wait * 1000 < ctx.deadline);
      if (fits) {
        await sleep(ctx, Math.max(wait, 1) * 1000);
        continue;
      }
    }
    return response;
  }
}

async function readText(response) {
  const length = Number(response.headers.get('content-length'));
  if (Number.isFinite(length) && length > MAX_RESPONSE_CHARS) throw new ApplyError('Fabric sent an answer that is too large.', { code: 'protocol' });
  const text = await response.text();
  if (text.length > MAX_RESPONSE_CHARS) throw new ApplyError('Fabric sent an answer that is too large.', { code: 'protocol' });
  return text;
}

async function readJson(response) {
  const text = await readText(response);
  if (!text.trim()) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    throw new ApplyError('Fabric sent an answer the app cannot read.', { code: 'protocol' });
  }
}

/** A plain error for an answer that is not a success. The detail from Fabric is cut down and cleaned, never passed through. */
async function describeFailure(ctx, response, doing) {
  const status = response.status;
  const retryAfter = retryAfterSeconds(response);
  let code = response.headers.get('x-ms-public-api-error-code') ?? '';
  let message = '';
  try {
    const body = JSON.parse((await response.text()).slice(0, 50_000));
    code = body?.errorCode ?? code;
    message = body?.message ?? '';
  } catch { /* the status is enough */ }
  const detail = [scrub(code, ctx.token, 64).replace(/[^\w.-]/g, ''), scrub(message, ctx.token)].filter(Boolean).join(': ').replace(/[.\s]+$/, '');
  if (status === 401) return new ApplyError('Fabric did not accept the sign-in. Sign in again and retry.', { code: 'unauthorized', status });
  if (status === 403) return new ApplyError('Read and Write permission are needed on this semantic model to read or change its definition.', { code: 'forbidden', status });
  if (status === 404) return new ApplyError('The semantic model was not found, or it is not visible to you.', { code: 'not_found', status });
  if (status === 429) return new ApplyError(`Fabric is throttling requests. Try again in ${retryAfter || 30} seconds.`, { code: 'throttled', status, retryAfter: retryAfter || 30, transient: true });
  if (status === 409) return new ApplyError('Fabric is busy with another change to this model. Try again in a moment.', { code: 'conflict', status, transient: true });
  if (status >= 500) return new ApplyError(`Fabric had a problem (HTTP ${status}). Try again in a moment.`, { code: 'server', status, transient: true });
  if (status >= 300 && status < 400) return new ApplyError('Fabric sent the app somewhere unexpected, so the request was stopped.', { code: 'protocol', status });
  return new ApplyError(`Fabric did not accept the request to ${doing} (HTTP ${status})${detail ? `: ${detail}` : ''}.`, { code: 'rejected', status });
}

/** Where to follow a long-running operation: the Location header, else the operation id, always on a trusted host. */
function operationLocation(ctx, response, requestUrl) {
  const location = response.headers.get('location');
  if (location) {
    let absolute;
    try {
      absolute = new URL(location, requestUrl).href;
    } catch {
      throw untrustedHost();
    }
    return trustedUrl(ctx, absolute).href;
  }
  const id = response.headers.get('x-ms-operation-id');
  if (id && GUID.test(id.trim())) return trustedUrl(ctx, `${baseUrlOf(ctx)}/operations/${id.trim()}`).href;
  throw new ApplyError('Fabric accepted the request but did not say where to follow it.', { code: 'protocol' });
}

const resultUrl = (operationUrl) => {
  const url = new URL(operationUrl);
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/result`;
  return url.href;
};

function operationError(error, token) {
  if (!error || typeof error !== 'object') return '';
  return [scrub(error.errorCode, token, 64).replace(/[^\w.-]/g, ''), scrub(error.message, token)].filter(Boolean).join(': ').replace(/[.\s]+$/, '');
}

function definitionBody(body) {
  const parts = body?.definition?.parts;
  if (!Array.isArray(parts)) throw new ApplyError('Fabric did not return a definition for this model.', { code: 'protocol' });
  try {
    return normalizeParts(parts, { what: 'The definition returned by Fabric' });
  } catch (error) {
    throw new ApplyError(error.message, { code: 'protocol' });
  }
}

/**
 * Reads the definition of a semantic model (TMDL) as Fabric returns it, handling the long-running operation.
 * @param {Ctx} ctx @param {string} workspaceId @param {string} modelId @param {{ timeoutMs?: number }} [options]
 * @returns {Promise<Part[]>}
 */
export async function getDefinition(ctx, workspaceId, modelId, { timeoutMs = READ_TIMEOUT_MS } = {}) {
  const workspace = requireGuid(workspaceId, 'The workspace');
  const model = requireGuid(modelId, 'The semantic model');
  const url = `${baseUrlOf(ctx)}/workspaces/${workspace}/semanticModels/${model}/getDefinition?format=TMDL`;
  const started = now(ctx);
  const response = await send(ctx, 'POST', url, { timeoutMs: Math.min(timeoutMs, REQUEST_TIMEOUT_MS) });
  if (response.status === 200) return definitionBody(await readJson(response));
  if (response.status !== 202) throw await describeFailure(ctx, response, 'read the definition');
  const location = operationLocation(ctx, response, url);
  for (let poll = 0; ; poll += 1) {
    if (now(ctx) - started > timeoutMs) throw new ApplyError('Fabric took too long to return the definition.', { code: 'timeout', transient: true });
    await sleep(ctx, poll < 5 ? 1000 : 2000);
    const state = await send(ctx, 'GET', location, { timeoutMs: Math.min(timeoutMs, REQUEST_TIMEOUT_MS) });
    if (!state.ok) throw await describeFailure(ctx, state, 'read the definition');
    const body = await readJson(state);
    if (body?.definition) return definitionBody(body);
    if (body?.status === 'Failed') throw new ApplyError(`Fabric could not produce the definition${operationError(body.error, ctx.token) ? `: ${operationError(body.error, ctx.token)}` : ''}.`, { code: 'rejected' });
    if (body?.status === 'Succeeded') {
      const result = await send(ctx, 'GET', resultUrl(location), { timeoutMs: Math.min(timeoutMs, REQUEST_TIMEOUT_MS) });
      if (!result.ok) throw await describeFailure(ctx, result, 'read the definition');
      return definitionBody(await readJson(result));
    }
  }
}

/**
 * Sends a complete definition to Fabric. Returns when Fabric has either finished (`done`) or accepted the work as a long-running
 * operation to follow with `pollOperation`. Never sets `updateMetadata` or `allowPurgeData`, so Fabric keeps the name of the model and
 * refuses any change that would have to delete data.
 * @param {Ctx} ctx @param {string} workspaceId @param {string} modelId @param {Part[]} parts
 * @returns {Promise<{ done: true } | { done: false, operationUrl: string }>}
 */
export async function updateDefinition(ctx, workspaceId, modelId, parts) {
  const workspace = requireGuid(workspaceId, 'The workspace');
  const model = requireGuid(modelId, 'The semantic model');
  const clean = normalizeParts(parts, { what: 'The definition to send' });
  const url = `${baseUrlOf(ctx)}/workspaces/${workspace}/semanticModels/${model}/updateDefinition`;
  const response = await send(ctx, 'POST', url, { body: JSON.stringify({ definition: { parts: clean } }) });
  if (response.status === 200 || response.status === 201 || response.status === 204) return { done: true };
  if (response.status !== 202) throw await describeFailure(ctx, response, 'update the definition');
  return { done: false, operationUrl: operationLocation(ctx, response, url) };
}

/**
 * The state of a long-running operation: running, succeeded or failed (with a short readable reason).
 * @param {Ctx} ctx @param {string} operationUrl
 * @returns {Promise<{ state: 'running' | 'succeeded' | 'failed', error?: string }>}
 */
export async function pollOperation(ctx, operationUrl) {
  const response = await send(ctx, 'GET', operationUrl);
  if (response.status === 404) return { state: 'failed', error: 'Fabric no longer has a record of this operation.' };
  if (!response.ok) throw await describeFailure(ctx, response, 'follow the operation');
  const body = await readJson(response);
  const status = typeof body?.status === 'string' ? body.status : '';
  if (status === 'Succeeded') return { state: 'succeeded' };
  if (status === 'Failed' || status === 'Cancelled' || status === 'Canceled') return { state: 'failed', error: operationError(body.error, ctx.token) || (status === 'Failed' ? '' : 'The operation was cancelled.') };
  return { state: 'running' };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Backups: the definition parts exactly as Fabric returned them, with checksums

/** A name that is safe as a folder name on every system. */
export function sanitizeFolderName(name) {
  let text = String(name ?? '').normalize('NFC').replace(/[^\p{L}\p{N} _.-]/gu, '_').replace(/\s+/g, ' ').trim().slice(0, 100).replace(/[. ]+$/g, '');
  if (!text || text === '.' || text === '..') text = 'SemanticModel';
  return text;
}

const isoDate = (value) => {
  const time = typeof value === 'string' ? Date.parse(value) : NaN;
  if (!Number.isFinite(time)) throw invalid('The backup time is not valid.');
  return new Date(time).toISOString();
};

/**
 * A backup package (version 1): the parts as they are, a checksum for each, and a fingerprint of the whole definition.
 * @param {Part[]} parts
 * @param {{ workspaceId: string, modelId: string, displayName: string, reason: string, createdAt: string }} info
 */
export function makeBackup(parts, { workspaceId, modelId, displayName, reason, createdAt }) {
  const clean = normalizeParts(parts, { what: 'The definition to back up' });
  if (typeof reason !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/.test(reason)) throw invalid('The reason for the backup is not valid.');
  const sorted = [...clean].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const bytes = sorted.reduce((sum, part) => sum + decodePart(part).length, 0);
  return {
    version: BACKUP_VERSION,
    tool: TOOL,
    kind: BACKUP_KIND,
    createdAt: isoDate(createdAt),
    reason,
    model: { workspaceId: requireGuid(workspaceId, 'The workspace'), modelId: requireGuid(modelId, 'The semantic model'), displayName: scrub(displayName, '', 256) },
    fingerprint: fingerprintParts(sorted),
    partCount: sorted.length,
    bytes,
    parts: sorted.map((part) => ({ path: part.path, payloadType: 'InlineBase64', payload: part.payload, sha256: sha256(decodePart(part)), bytes: decodePart(part).length })),
  };
}

/** Recomputes everything a backup package claims about itself. @returns {{ ok: boolean, problems: string[], fingerprint: string }} */
export function verifyBackup(pkg) {
  const problems = [];
  const bad = (text) => { if (problems.length < MAX_PROBLEMS) problems.push(text); };
  let fingerprint = '';
  if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) return { ok: false, problems: ['The backup is not a backup package.'], fingerprint };
  if (pkg.version !== BACKUP_VERSION) bad('The backup has a version this app does not know.');
  if (pkg.kind !== BACKUP_KIND || pkg.tool !== TOOL) bad('The file is not a backup made by this tool.');
  if (typeof pkg.reason !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/.test(pkg.reason)) bad('The backup does not say why it was made.');
  if (Number.isNaN(Date.parse(pkg.createdAt))) bad('The backup does not say when it was made.');
  const model = pkg.model;
  if (!model || typeof model !== 'object' || !GUID.test(String(model.workspaceId)) || !GUID.test(String(model.modelId)) || typeof model.displayName !== 'string') bad('The backup does not say which model it belongs to.');
  if (!Array.isArray(pkg.parts) || !pkg.parts.length) { bad('The backup has no parts.'); return { ok: false, problems, fingerprint }; }
  if (pkg.parts.length > MAX_PARTS) { bad('The backup has too many parts.'); return { ok: false, problems, fingerprint }; }
  const seen = new Set();
  const parts = [];
  let total = 0;
  for (const part of pkg.parts) {
    if (!part || typeof part !== 'object' || !isSafePartPath(part.path)) { bad('The backup contains an unsafe file path.'); continue; }
    if (seen.has(part.path.toLowerCase())) bad(`${scrub(part.path, '', 100)} appears twice in the backup.`);
    seen.add(part.path.toLowerCase());
    if (part.payloadType !== 'InlineBase64' || !isCanonicalBase64(part.payload)) { bad(`${scrub(part.path, '', 100)} has unreadable content.`); continue; }
    const content = decodePart(part);
    total += content.length;
    if (total > MAX_TOTAL_BYTES) { bad('The backup is too large.'); break; }
    if (typeof part.sha256 !== 'string' || !SHA256.test(part.sha256) || part.sha256 !== sha256(content)) bad(`${scrub(part.path, '', 100)} does not match its checksum.`);
    if (part.bytes !== content.length) bad(`${scrub(part.path, '', 100)} does not have the recorded size.`);
    parts.push({ path: part.path, payload: part.payload, payloadType: 'InlineBase64' });
  }
  if (pkg.partCount !== pkg.parts.length) bad('The number of parts does not match.');
  if (pkg.bytes !== total) bad('The total size does not match.');
  if (!problems.length) {
    fingerprint = fingerprintParts(parts);
    if (pkg.fingerprint !== fingerprint) bad('The fingerprint does not match the content.');
  }
  return { ok: problems.length === 0, problems, fingerprint };
}

export const tampered = (problems) => new ApplyError(`The backup cannot be used: ${String(problems[0] ?? 'it is not valid').replace(/\.$/, '')}.`, { code: 'tampered' });

/** The text form of a backup (JSON, gzip, base64). Refuses to pack a package that does not verify. */
export function packBackup(pkg) {
  const check = verifyBackup(pkg);
  if (!check.ok) throw tampered(check.problems);
  return gzipSync(Buffer.from(JSON.stringify(pkg), 'utf8')).toString('base64');
}

/** Reads the text form back, with limits on size, and verifies every checksum. Throws an ApplyError with code `tampered` otherwise. */
export function unpackBackup(text) {
  if (typeof text !== 'string' || !text || text.length > MAX_PACKED_CHARS) throw new ApplyError('The backup cannot be used: it is empty or too large.', { code: 'tampered' });
  let pkg;
  try {
    const compressed = Buffer.from(text, 'base64');
    pkg = JSON.parse(gunzipSync(compressed, { maxOutputLength: MAX_PACKAGE_JSON_BYTES }).toString('utf8'));
  } catch {
    throw new ApplyError('The backup cannot be used: it is damaged or it is not a backup.', { code: 'tampered' });
  }
  const check = verifyBackup(pkg);
  if (!check.ok) throw tampered(check.problems);
  return pkg;
}

/** @returns {Part[]} */
export function backupToParts(pkg) {
  const check = verifyBackup(pkg);
  if (!check.ok) throw tampered(check.problems);
  return pkg.parts.map((part) => ({ path: part.path, payload: part.payload, payloadType: 'InlineBase64' }));
}

/** What a backup says about itself without its content: the file that sits next to a folder or inside a ZIP. */
export function backupManifest(pkg) {
  const check = verifyBackup(pkg);
  if (!check.ok) throw tampered(check.problems);
  return {
    version: BACKUP_VERSION, tool: TOOL, kind: MANIFEST_KIND, createdAt: pkg.createdAt, reason: pkg.reason, model: { ...pkg.model },
    fingerprint: pkg.fingerprint, partCount: pkg.partCount, bytes: pkg.bytes, folder: `${sanitizeFolderName(pkg.model.displayName)}.SemanticModel`,
    parts: pkg.parts.map((part) => ({ path: part.path, sha256: part.sha256, bytes: part.bytes })),
  };
}

/** Checks parts (for instance read back from a folder) against a manifest: same files, same checksums, same fingerprint. */
export function verifyPartsAgainstManifest(parts, manifest) {
  const problems = [];
  const bad = (text) => { if (problems.length < MAX_PROBLEMS) problems.push(text); };
  let clean = [];
  try {
    clean = normalizeParts(parts, { what: 'The files' });
  } catch (error) {
    return { ok: false, problems: [error.message] };
  }
  if (!manifest || manifest.kind !== MANIFEST_KIND || manifest.version !== BACKUP_VERSION || !Array.isArray(manifest.parts)) return { ok: false, problems: ['The manifest is not valid.'] };
  const expected = new Map(manifest.parts.map((part) => [part?.path, part]));
  const actual = new Map(clean.map((part) => [part.path, decodePart(part)]));
  for (const [path, content] of actual) {
    const wanted = expected.get(path);
    if (!wanted) bad(`${scrub(path, '', 100)} is not in the manifest.`);
    else if (wanted.sha256 !== sha256(content) || wanted.bytes !== content.length) bad(`${scrub(path, '', 100)} does not match the manifest.`);
  }
  for (const path of expected.keys()) if (!actual.has(path)) bad(`${scrub(path, '', 100)} is missing.`);
  if (!problems.length && manifest.fingerprint !== fingerprintParts(clean)) bad('The fingerprint does not match the files.');
  return { ok: problems.length === 0, problems };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// TMDL normal form: what Fabric stores is the text that was sent, written the way Fabric writes it

const TMDL_TYPES = new Set([
  'database', 'model', 'table', 'column', 'measure', 'hierarchy', 'level', 'partition', 'relationship', 'role', 'expression', 'function', 'cultureinfo', 'culture',
  'perspective', 'perspectivetable', 'perspectivecolumn', 'perspectivemeasure', 'perspectivehierarchy', 'calculationgroup', 'calculationitem', 'kpi', 'annotation',
  'extendedproperty', 'tablepermission', 'columnpermission', 'member', 'rolemember', 'formatstringdefinition', 'detailrowsdefinition', 'datasource', 'querygroup',
  'refreshpolicy', 'linguisticmetadata', 'variation', 'alternateof', 'ref',
]);
const ENUM_PROPS = new Set(['summarizeby', 'datatype', 'datacategory', 'mode', 'crossfilteringbehavior', 'securityfilteringbehavior', 'fromcardinality', 'tocardinality', 'modelpermission', 'metadatapermission']);
const OFF_BY_DEFAULT = new Set(['ishidden', 'iskey', 'isunique', 'isdefaultlabel', 'isdefaultimage']);
const KIND_RANK = new Map([['measure', 0], ['column', 1], ['hierarchy', 2], ['partition', 3], ['annotation', 4]]);
const TAB_WIDTH = 4;
const LEADING = /^[ \t]*/;
const widthOf = (text) => [...LEADING.exec(text)[0]].reduce((sum, ch) => sum + (ch === '\t' ? TAB_WIDTH : 1), 0);
const spacedLine = (line) => (line === '' ? '' : ' '.repeat(widthOf(line)) + line.replace(LEADING, ''));

function readTmdlName(rest) {
  if (rest.startsWith("'")) {
    let name = '';
    let i = 1;
    while (i < rest.length) {
      if (rest[i] === "'") {
        if (rest[i + 1] === "'") { name += "'"; i += 2; continue; }
        return { name, after: rest.slice(i + 1).trimStart() };
      }
      name += rest[i];
      i += 1;
    }
    return { name, after: '' };
  }
  const name = /^[^\s=]+/.exec(rest)?.[0] ?? '';
  return { name, after: rest.slice(name.length).trimStart() };
}

function parseTmdlLine(content) {
  const word = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(content);
  if (!word) return { kind: 'text', text: content.trim() };
  const key = word[1].toLowerCase();
  const rest = content.slice(word[1].length);
  const colon = /^\s*:\s*/.exec(rest);
  if (colon) return { kind: 'prop', key, value: rest.slice(colon[0].length).trim(), expr: null };
  const equals = /^\s*=\s*/.exec(rest);
  if (TMDL_TYPES.has(key) && !equals && (rest === '' || /^\s/.test(rest))) {
    const tail = rest.trim();
    if (key === 'ref') return { kind: 'decl', type: key, name: tail, expr: null };
    const { name, after } = readTmdlName(tail);
    return { kind: 'decl', type: key, name, expr: after.startsWith('=') ? after.slice(1).trim() : null };
  }
  if (equals) return { kind: 'prop', key, value: '', expr: rest.slice(equals[0].length).trim() };
  if (rest.trim() === '') return { kind: 'prop', key, value: 'true', expr: null };
  return { kind: 'text', text: content.trim() };
}

/** The text of an expression: after the equals sign and on the lines two levels deeper (or between backticks), without the common indentation. */
function readTmdlExpression(lines, from, indent, inline) {
  const joined = (first, body) => {
    const pieces = [...(first && first !== '```' ? [first] : []), ...body];
    while (pieces.length && pieces[pieces.length - 1] === '') pieces.pop();
    return pieces.join('\n');
  };
  if (inline === '```') {
    let end = from;
    while (end < lines.length && lines[end].trim() !== '```') end += 1;
    if (end < lines.length) {
      const fence = widthOf(lines[end]);
      return { text: joined('', lines.slice(from, end).map((line) => spacedLine(line).slice(Math.min(fence, widthOf(line))))), next: end + 1 };
    }
  }
  const body = [];
  let next = from;
  while (next < lines.length && (lines[next] === '' || widthOf(lines[next]) >= indent + 2 * TAB_WIDTH)) { body.push(spacedLine(lines[next])); next += 1; }
  let common = Infinity;
  for (const line of body) if (line !== '') common = Math.min(common, widthOf(line));
  return { text: joined(inline, body.map((line) => (line === '' || !Number.isFinite(common) ? line : line.slice(common)))), next };
}

function parseTmdlTree(text) {
  const lines = text.replace(/^\uFEFF/, '').split(/\r\n|[\r\n\u0085\u2028\u2029\v\f]/).map((line) => line.replace(/[ \t]+$/, ''));
  const root = { type: '', name: '', indent: -1, docs: [], props: [], children: [], expr: null };
  const stack = [root];
  let docs = [];
  const strayDocs = (owner) => {
    if (docs.length) owner.props.push({ key: '\u0000doc', value: docs.join('\n') });
    docs = [];
  };
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    i += 1;
    if (line === '') { strayDocs(stack[stack.length - 1]); continue; }
    const indent = widthOf(line);
    const content = line.replace(LEADING, '');
    while (stack.length > 1 && stack[stack.length - 1].indent >= indent) stack.pop();
    const parent = stack[stack.length - 1];
    if (content.startsWith('///')) { docs.push(content.slice(3)); continue; }
    const parsed = parseTmdlLine(content);
    if (parsed.kind === 'decl') {
      const node = { type: parsed.type, name: parsed.name, indent, docs, props: [], children: [], expr: null };
      docs = [];
      parent.children.push(node);
      stack.push(node);
      if (parsed.expr !== null) {
        const body = readTmdlExpression(lines, i, indent, parsed.expr);
        node.expr = body.text;
        i = body.next;
      }
      continue;
    }
    strayDocs(parent);
    if (parsed.kind === 'prop') {
      const prop = { key: parsed.key, value: parsed.value };
      if (parsed.expr !== null) {
        const body = readTmdlExpression(lines, i, indent, parsed.expr);
        prop.value = body.text;
        i = body.next;
      }
      parent.props.push(prop);
    } else {
      parent.props.push({ key: '\u0000text', value: parsed.text });
    }
  }
  strayDocs(stack[stack.length - 1]);
  return root;
}

const unquoteValue = (value) => (value.length >= 2 && value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1).replace(/""/g, '"') : value);

function normalizedProp({ key, value }) {
  if (key.startsWith('\u0000')) return [key, value];
  let text = unquoteValue(value);
  if (ENUM_PROPS.has(key)) text = text.toLowerCase();
  if (OFF_BY_DEFAULT.has(key)) {
    text = text.toLowerCase();
    if (text === 'false') return null;
  }
  return [key, text];
}

function nodeForm(node, root = false, anyMeasureOrder = false) {
  const props = node.props.map(normalizedProp).filter(Boolean).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  const children = node.children.map((child, index) => ({ index, rank: root ? 0 : KIND_RANK.get(child.type) ?? 5, name: child.name, form: nodeForm(child, false, anyMeasureOrder) }));
  // The measures of a table have no order that means anything (Fabric keeps the order of the ones it had and stores a new one after them, wherever the text that was sent put it).
  const place = (a, b) => (anyMeasureOrder && a.rank === KIND_RANK.get('measure') ? (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) : 0) || a.index - b.index;
  if (!root) children.sort((a, b) => a.rank - b.rank || place(a, b));
  return [node.type, node.name, node.expr, node.docs, props, children.map((child) => child.form)];
}

/**
 * A comparable form of a TMDL file that ignores what Fabric rewrites when it stores a definition (see TOLERATED_NORMALISATIONS).
 * Two texts with the same form mean the same thing; two texts with another form differ in something that matters. With `anyMeasureOrder` the measures
 * of a table are compared by name and not by place; everything else (the columns, the partitions, every property) keeps its place.
 * @param {string} text @param {boolean} [anyMeasureOrder]
 */
export function canonicalizeTmdl(text, anyMeasureOrder = false) {
  return JSON.stringify(nodeForm(parseTmdlTree(String(text)), true, anyMeasureOrder));
}

/** @param {string} expected @param {string} actual @param {boolean} [anyMeasureOrder] */
export const tmdlEquivalent = (expected, actual, anyMeasureOrder = false) => expected === actual || canonicalizeTmdl(expected, anyMeasureOrder) === canonicalizeTmdl(actual, anyMeasureOrder);

const isTmdlPath = (path) => /^definition\/.+\.tmdl$/i.test(path);
const isCopilotJsonPath = (path) => /^Copilot\/.+\.json$/.test(path);

const sameJsonValue = (a, b) => {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((key) => Object.prototype.hasOwnProperty.call(b, key) && sameJsonValue(a[key], b[key]));
};

/** Fabric stores the Copilot JSON files pretty-printed with its own line endings: the same data is the same file. */
function jsonEquivalent(expected, actual) {
  try {
    return sameJsonValue(JSON.parse(expected), JSON.parse(actual));
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Models that an update of the definition can harm

function collectObjects(node, visit, trail = []) {
  for (const child of node.children) {
    visit(child, trail);
    collectObjects(child, visit, [...trail, child]);
  }
}

const listNames = (names) => `${[...names].sort().slice(0, 5).map((name) => scrub(name, '', 60)).join(', ')}${names.size > 5 ? ` and ${names.size - 5} more` : ''}`;

/**
 * What an update of the definition can do to a model beyond what the definition says. With an incremental refresh policy, the partitions
 * that a refresh created are not in the definition that an update replaces, so such a model is never updated from here (`blocked`). The
 * members of a security role are not part of the definition and cannot be read back, so they are only reported (`warnings`).
 * @param {Part[]} parts
 * @returns {{ blocked: string[], warnings: string[] }} plain sentences
 */
export function modelRisks(parts) {
  const policies = new Set();
  const roles = new Set();
  for (const part of normalizeParts(parts, { allowEmpty: true })) {
    if (!isTmdlPath(part.path)) continue;
    collectObjects(parseTmdlTree(textOf(part)), (node, trail) => {
      if (node.type === 'refreshpolicy') policies.add(trail.find((parent) => parent.type === 'table')?.name || 'a table');
      else if (node.type === 'role' && !trail.length) roles.add(node.name || 'a role');
    });
  }
  return {
    blocked: policies.size ? [`This model has an incremental refresh policy (${listNames(policies)}). An update of its definition could remove the partitions that refresh created, so it is not changed from here.`] : [],
    warnings: roles.size ? [`This model has security roles (${listNames(roles)}). Their members are not part of the definition and cannot be checked from here: check them in Fabric after the change.`] : [],
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Verification

/**
 * Checks a definition read back after an update: every changed path holds what was sent, every other path is byte for byte what it was
 * before, and no path has appeared or disappeared compared with what was sent. A changed TMDL file may differ from what was sent in the
 * ways Fabric rewrites text (TOLERATED_NORMALISATIONS) and in nothing else; `strict` turns that off. An optional
 * `equivalent({ path, expected, actual })` may accept more. The order of the measures of a table is one of the things Fabric rewrites: it keeps the order of
 * the measures that the table had and stores a new one after them, wherever the text that was sent put it.
 * @param {{ before: Part[], after: Part[], target: Part[], changedPaths: string[], strict?: boolean, equivalent?: (file: { path: string, expected: string, actual: string }) => boolean }} input
 */
export function verifyApplied({ before, after, target, changedPaths, strict = false, equivalent }) {
  const problems = [];
  const flagged = new Set();
  const flag = (path, text) => {
    if (flagged.has(path)) return;
    flagged.add(path);
    if (problems.length < MAX_PROBLEMS) problems.push(`${scrub(path, '', 100)} ${text}`);
  };
  const index = (parts, label) => {
    const map = new Map();
    for (const part of Array.isArray(parts) ? parts : []) {
      if (!part || !isSafePartPath(part.path) || !isCanonicalBase64(part.payload)) { flag(`(${label} definition)`, 'contains a file the app cannot read.'); continue; }
      if (map.has(part.path)) flag(part.path, `is listed twice in the ${label} definition.`);
      map.set(part.path, decodePart(part));
    }
    return map;
  };
  const was = index(before, 'original');
  const actualFiles = index(after, 'updated');
  const wanted = index(target, 'intended');
  const changed = new Set((Array.isArray(changedPaths) ? changedPaths : []).filter((path) => typeof path === 'string'));
  const same = (a, b) => a !== undefined && b !== undefined && Buffer.compare(a, b) === 0;

  let unchangedChecked = 0;
  // A changed file missing from the model, and a file that appeared in it, can be one file that Fabric moved: it names the file of a table (or a role, a
  // culture) after the object it declares, so a renamed table is stored under its new name. They are paired by their content after the update.
  const missing = [];
  const appeared = [];
  for (const path of [...new Set([...was.keys(), ...actualFiles.keys(), ...wanted.keys()])].sort()) {
    const isChanged = changed.has(path);
    const expected = isChanged ? wanted.get(path) : was.get(path);
    const actual = actualFiles.get(path);
    if (!isChanged && (was.has(path) !== wanted.has(path) || (was.has(path) && !same(was.get(path), wanted.get(path))))) flag(path, 'differs between the original and the intended definition but was not listed as changed.');
    if (expected === undefined && actual === undefined) continue;
    if (expected === undefined) {
      if (isChanged) flag(path, 'should have been removed but is still in the model.');
      else appeared.push(path);
    } else if (actual === undefined) {
      if (isChanged) missing.push(path);
      else flag(path, 'disappeared from the model although it was not meant to change.');
    } else if (!same(expected, actual)) {
      const accepted = isChanged && !strict && (
        (isTmdlPath(path) && tmdlEquivalent(expected.toString('utf8'), actual.toString('utf8'), true))
        || (isCopilotJsonPath(path) && jsonEquivalent(expected.toString('utf8'), actual.toString('utf8')))
        || (typeof equivalent === 'function' && equivalent({ path, expected: expected.toString('utf8'), actual: actual.toString('utf8') }) === true)
      );
      if (!accepted) flag(path, isChanged ? 'is not what was sent.' : 'changed although it was not meant to change.');
    }
    if (!isChanged && was.has(path) && actualFiles.has(path)) unchangedChecked += 1;
  }
  for (const path of missing) {
    const sent = wanted.get(path);
    const movedTo = !strict && isTmdlPath(path)
      ? appeared.find((other) => isTmdlPath(other) && (same(sent, actualFiles.get(other)) || tmdlEquivalent(sent.toString('utf8'), actualFiles.get(other).toString('utf8'), true)))
      : undefined;
    if (movedTo) appeared.splice(appeared.indexOf(movedTo), 1);
    else flag(path, 'is missing from the model after the update.');
  }
  for (const path of appeared) flag(path, 'appeared in the model although nothing was sent for it.');
  const more = problems.length >= MAX_PROBLEMS && flagged.size > problems.length ? ['More differences were found but are not listed.'] : [];
  return { ok: flagged.size === 0, problems: [...problems, ...more], changedPaths: [...changed].sort(), unchangedChecked };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// The operation: apply a definition (or restore a backup) in steps that can be repeated after a pause

const STATES = new Set(['new', 'backup', 'updating', 'verifying', 'recovering', 'done', 'failed']);

/**
 * A new apply or restore operation, as plain JSON for the caller to keep between calls of `advanceOperation`.
 * @param {{ kind: 'apply' | 'restore', workspaceId: string, modelId: string, expectedFingerprint?: string, targetParts: Part[], changedPaths?: string[], id?: string }} input
 */
export function newOperation({ kind, workspaceId, modelId, expectedFingerprint = '', targetParts, changedPaths = [], id }) {
  if (kind !== 'apply' && kind !== 'restore') throw invalid('An operation is either an apply or a restore.');
  if (expectedFingerprint !== '' && !SHA256.test(String(expectedFingerprint))) throw invalid('The fingerprint of the expected definition is not valid.');
  const target = normalizeParts(targetParts, { what: 'The definition to apply' });
  const paths = [...new Set(Array.isArray(changedPaths) ? changedPaths : [])];
  for (const path of paths) assertPartPath(path);
  return {
    id: typeof id === 'string' && id ? scrub(id, '', 100) : randomUUID(),
    kind,
    workspaceId: requireGuid(workspaceId, 'The workspace'),
    modelId: requireGuid(modelId, 'The semantic model'),
    expectedFingerprint,
    targetParts: target,
    targetFingerprint: fingerprintParts(target),
    changedPaths: paths.sort(),
    state: 'new',
    message: kind === 'apply' ? 'Ready to apply the change.' : 'Ready to restore the backup.',
    done: false,
    ok: false,
    backupId: '',
    backupFingerprint: '',
    backupVerified: false,
    liveFingerprint: '',
    submitted: false,
    operationUrl: '',
    submittedAt: 0,
    pollFailures: 0,
    pollGaveUp: false,
    attempts: 0,
    readFailures: 0,
    verifyAttempts: 0,
    ambiguousUpdate: false,
    reason: '',
    appliedFingerprint: '',
    warnings: [],
    validationFailed: false,
    recovery: { phase: 'check', submitted: false, operationUrl: '', startedAt: 0, attempts: 0, pollFailures: 0, verifyAttempts: 0, checks: 0 },
    rolledBack: false,
    needsAttention: false,
    log: [],
  };
}

/** What a page may see of an operation: no definition content. */
export function publicOperation(operation) {
  const view = { id: operation.id, kind: operation.kind, state: operation.state, message: operation.message, done: operation.done === true, ok: operation.ok === true };
  if (operation.backupId) view.backupId = operation.backupId;
  if (operation.verification) view.verification = operation.verification;
  if (operation.appliedFingerprint) view.appliedFingerprint = operation.appliedFingerprint;
  if (Array.isArray(operation.warnings) && operation.warnings.length) view.warnings = [...operation.warnings];
  if (operation.rolledBack) view.rolledBack = true;
  if (operation.needsAttention) view.needsAttention = true;
  return view;
}

function loadOperation(input) {
  const op = input && typeof input === 'object' ? { ...input } : null;
  if (!op || (op.kind !== 'apply' && op.kind !== 'restore') || !STATES.has(op.state) || !GUID.test(String(op.workspaceId)) || !GUID.test(String(op.modelId))) throw invalid('This operation is not valid.', 'invalid_operation');
  for (const key of ['expectedFingerprint', 'backupFingerprint', 'liveFingerprint']) {
    if (op[key] === undefined || op[key] === null) op[key] = '';
    if (op[key] !== '' && !SHA256.test(String(op[key]))) throw invalid('This operation is not valid.', 'invalid_operation');
  }
  for (const key of ['attempts', 'readFailures', 'verifyAttempts', 'pollFailures', 'submittedAt']) op[key] = Number.isFinite(op[key]) ? op[key] : 0;
  op.targetParts = normalizeParts(op.targetParts, { what: 'The definition to apply' });
  if (fingerprintParts(op.targetParts) !== op.targetFingerprint) throw invalid('The stored change was altered, so it will not be applied.', 'invalid_operation');
  op.changedPaths = Array.isArray(op.changedPaths) ? op.changedPaths.filter((path) => isSafePartPath(path)) : [];
  op.recovery = { phase: 'check', submitted: false, operationUrl: '', startedAt: 0, attempts: 0, pollFailures: 0, verifyAttempts: 0, checks: 0, ...(op.recovery ?? {}) };
  op.log = Array.isArray(op.log) ? op.log.slice(-39) : [];
  op.warnings = Array.isArray(op.warnings) ? op.warnings.filter((text) => typeof text === 'string').slice(0, 5).map((text) => scrub(text, '', 400)) : [];
  op.validationFailed = op.validationFailed === true;
  return op;
}

const shortId = (id) => scrub(id, '', 60);

function say(run, text) {
  run.op.message = text;
  if (run.op.log[run.op.log.length - 1] !== text) run.op.log = [...run.op.log.slice(-39), text];
}

function go(run, state, text) {
  run.op.state = state;
  say(run, text);
}

function finish(run, { ok, text, rolledBack = false, needsAttention = false }) {
  const { op } = run;
  op.state = ok ? 'done' : 'failed';
  op.done = true;
  op.ok = ok;
  op.rolledBack = rolledBack;
  op.needsAttention = needsAttention;
  say(run, text);
}

const backupLabel = (op) => (op.backupId ? `backup ${shortId(op.backupId)}` : 'the backup');
const upperFirst = (text) => text.charAt(0).toUpperCase() + text.slice(1);

async function nap(run, ms) {
  const room = run.deadline - run.now();
  if (room > 0) await sleep(run.ctx, Math.min(ms, room));
}

async function readLive(run, { fresh = false } = {}) {
  if (!fresh && run.cache.live) return run.cache.live;
  const remaining = Math.max(5_000, run.deadline - run.now());
  const live = await getDefinition({ ...run.ctx, deadline: run.deadline, requestTimeoutMs: Math.min(REQUEST_TIMEOUT_MS, remaining) }, run.op.workspaceId, run.op.modelId, { timeoutMs: Math.min(READ_TIMEOUT_MS, remaining) });
  run.cache.live = live;
  return live;
}

async function backupParts(run) {
  if (run.cache.backup) return run.cache.backup;
  const { op, deps } = run;
  if (!op.backupId || typeof deps?.loadBackup !== 'function') throw new ApplyError('The backup of the model is not available.', { code: 'backup' });
  let loaded;
  try {
    loaded = normalizeParts(await deps.loadBackup(op.backupId), { what: 'The backup' });
  } catch {
    throw new ApplyError('The backup of the model could not be read.', { code: 'backup' });
  }
  if (fingerprintParts(loaded) !== op.backupFingerprint) throw new ApplyError('The backup of the model does not match what was saved.', { code: 'backup' });
  run.cache.backup = loaded;
  return loaded;
}

const verifiedPaths = (op, before) => (op.kind === 'restore' ? [...new Set([...before.map((part) => part.path), ...op.targetParts.map((part) => part.path)])] : op.changedPaths);

/** True when the model already holds what the operation would write: exactly, or (for an apply) as Fabric stores it. */
function matchesTarget(op, live) {
  if (fingerprintParts(live) === op.targetFingerprint) return true;
  return op.kind === 'apply' && verifyApplied({ before: live, after: live, target: op.targetParts, changedPaths: op.changedPaths }).ok;
}

async function stepNew(run) {
  const { op } = run;
  say(run, 'Reading the current definition of the model.');
  const live = await readLive(run);
  op.liveFingerprint = fingerprintParts(live);
  if (matchesTarget(op, live)) {
    return finish(run, { ok: true, text: op.kind === 'apply' ? 'The model already matches the proposed definition. Nothing was changed.' : 'The model already matches this backup. Nothing was changed.' });
  }
  const risks = [modelRisks(live), modelRisks(op.targetParts)];
  op.warnings = [...new Set(risks.flatMap((risk) => risk.warnings))];
  const blocked = [...new Set(risks.flatMap((risk) => risk.blocked))];
  if (blocked.length) return finish(run, { ok: false, text: `${blocked[0]} Nothing was changed.` });
  if (op.expectedFingerprint && op.expectedFingerprint !== op.liveFingerprint) {
    return finish(run, { ok: false, text: op.kind === 'apply' ? 'The model changed since the proposal was made. Nothing was written. Make the proposal again from the current model.' : 'The model changed since you chose this backup. Nothing was written. Check the model and try again.' });
  }
  return go(run, 'backup', 'Saving a backup of the current definition.');
}

async function stepBackup(run) {
  const { op, deps } = run;
  const live = await readLive(run);
  const fingerprint = fingerprintParts(live);
  if (matchesTarget(op, live)) return finish(run, { ok: true, text: 'The model already matches the proposed definition. Nothing was changed.' });
  if (op.liveFingerprint && fingerprint !== op.liveFingerprint) return finish(run, { ok: false, text: 'The model changed while the operation was starting. Nothing was written. Try again.' });
  const stop = (text) => finish(run, { ok: false, text: `${text} Nothing was changed.` });
  if (typeof deps?.saveBackup !== 'function' || typeof deps?.loadBackup !== 'function') return stop('There is nowhere to keep a backup, so the model was not touched.');
  let saved;
  try {
    saved = await deps.saveBackup(live, op.kind === 'apply' ? 'before-apply' : 'before-restore');
  } catch {
    return stop('The backup could not be saved.');
  }
  if (!saved || typeof saved.id !== 'string' || !saved.id || saved.id.length > 200 || saved.fingerprint !== fingerprint) return stop('The backup could not be confirmed.');
  let loaded;
  try {
    loaded = normalizeParts(await deps.loadBackup(saved.id), { what: 'The backup' });
  } catch {
    return stop('The backup was saved but could not be read back.');
  }
  if (changedPartPaths(loaded, live).length || fingerprintParts(loaded) !== fingerprint) return stop('The saved backup does not match the model.');
  Object.assign(op, { backupId: saved.id, backupFingerprint: fingerprint, backupVerified: true });
  run.cache.backup = loaded;
  return go(run, 'updating', `A backup was saved and checked (${shortId(saved.id)}). Sending the change to Fabric.`);
}

async function stepUpdating(run) {
  const { op } = run;
  if (!op.backupVerified || !op.backupId) return finish(run, { ok: false, text: 'There is no verified backup, so the model was not touched.' });
  if (!op.submitted) return submitUpdate(run);
  return waitForUpdate(run);
}

async function submitUpdate(run) {
  const { op } = run;
  const live = await readLive(run, { fresh: true });
  const fingerprint = fingerprintParts(live);
  if (matchesTarget(op, live)) return go(run, 'verifying', 'The model already contains the change. Checking it.');
  if (fingerprint !== op.backupFingerprint) return finish(run, { ok: false, text: 'The model changed after the backup was made. Nothing was written. Try again.' });
  say(run, 'Sending the change to Fabric.');
  op.submitted = true;
  op.submittedAt = run.now();
  let result;
  try {
    result = await updateDefinition({ ...run.ctx, deadline: run.deadline }, op.workspaceId, op.modelId, op.targetParts);
  } catch (error) {
    if (error.code === 'aborted') { op.submitted = false; throw error; }
    op.ambiguousUpdate = !(error instanceof ApplyError) || ['network', 'timeout', 'server', 'protocol', 'untrusted_host', 'conflict'].includes(error.code);
    op.reason = error instanceof ApplyError ? error.message : 'The update did not go through.';
    return go(run, 'recovering', 'The update did not go through. Checking that the model is unchanged.');
  }
  run.cache.live = null;
  if (result.done) return go(run, 'verifying', 'Fabric accepted the change. Checking the result.');
  op.operationUrl = result.operationUrl;
  return say(run, 'Fabric is applying the change.');
}

async function waitForUpdate(run) {
  const { op } = run;
  if (!op.operationUrl) return go(run, 'verifying', 'Checking the result.');
  if (run.now() - op.submittedAt > UPDATE_TIMEOUT_MS) {
    op.pollGaveUp = true;
    op.reason = 'Fabric took too long to finish the update.';
    return go(run, 'verifying', 'Fabric is taking very long. Checking the model directly.');
  }
  let status;
  try {
    status = await pollOperation({ ...run.ctx, deadline: run.deadline }, op.operationUrl);
    op.pollFailures = 0;
  } catch (error) {
    if (error.code === 'aborted') throw error;
    op.pollFailures += 1;
    if (op.pollFailures >= MAX_POLL_FAILURES) {
      op.pollGaveUp = true;
      op.reason = error instanceof ApplyError ? error.message : 'The update could not be followed.';
      return go(run, 'verifying', 'The update could not be followed. Checking the model directly.');
    }
    return nap(run, (error.retryAfter || 0) * 1000 || POLL_MS);
  }
  if (status.state === 'running') return nap(run, POLL_MS);
  if (status.state === 'succeeded') return go(run, 'verifying', 'Fabric finished the update. Checking the result.');
  op.reason = `Fabric reported that the update failed${status.error ? `: ${status.error.replace(/[.\s]+$/, '')}` : ''}.`;
  return go(run, 'recovering', 'The update failed. Checking that the model is unchanged.');
}

/**
 * Runs the caller's check of the changed measures on the model as Fabric holds it (with the backup, the model before the change). A check that fails, throws or answers
 * nonsense is a failed check; what a check that passed says about itself (`notes`, such as which measures it found valid or that it could not run) is kept for the outcome.
 */
async function validateChange(run, parts, changedPaths, before) {
  const failed = (problems) => ({ ok: false, problems: problems.length ? problems : ['The changed measures did not pass the check that runs them.'], notes: [] });
  const clean = (list) => (Array.isArray(list) ? list.filter((text) => typeof text === 'string').slice(0, 5).map((text) => scrub(text, run.ctx.token, 300)).filter(Boolean) : []);
  try {
    const verdict = await run.deps.validate({ parts, changedPaths: [...changedPaths], before });
    if (verdict && verdict.ok === true) return { ok: true, problems: [], notes: clean(verdict.notes).slice(0, 3) };
    return failed(clean(verdict?.problems));
  } catch {
    return failed(['The changed measures could not be run to check them.']);
  }
}

async function stepVerifying(run) {
  const { op, deps } = run;
  const after = await readLive(run, { fresh: true });
  const before = await backupParts(run);
  const result = verifyApplied({ before, after, target: op.targetParts, changedPaths: verifiedPaths(op, before), strict: op.kind === 'restore', equivalent: deps?.equivalent });
  let validationFailed = false;
  let checked = [];
  if (result.ok && op.kind === 'apply' && typeof deps?.validate === 'function') {
    const verdict = await validateChange(run, after, result.changedPaths, before);
    if (!verdict.ok) {
      result.ok = false;
      result.problems = verdict.problems;
      validationFailed = true;
    }
    checked = verdict.notes;
  }
  op.verification = { ok: result.ok, problems: result.problems, changedPaths: result.changedPaths, unchangedChecked: result.unchangedChecked };
  op.readFailures = 0;
  if (result.ok) {
    op.appliedFingerprint = fingerprintParts(after);
    const changed = result.changedPaths.length;
    const note = [...op.warnings, ...checked].map((text) => ` ${text}`).join('');
    return finish(run, {
      ok: true,
      text: `${op.kind === 'apply'
        ? `The model was updated and checked: ${changed} file${changed === 1 ? '' : 's'} changed as intended and ${result.unchangedChecked} other file${result.unchangedChecked === 1 ? ' is' : 's are'} identical to the backup (${shortId(op.backupId)}).`
        : `The model was restored from the backup and checked. A backup of the state before the restore was kept (${shortId(op.backupId)}).`}${note}`,
    });
  }
  if (validationFailed) {
    op.validationFailed = true;
    op.reason = `The changed measures did not pass the check that runs them: ${result.problems[0].replace(/[.\s]+$/, '')}.`;
    return go(run, 'recovering', 'The check of the changed measures did not pass. Restoring the backup.');
  }
  op.verifyAttempts += 1;
  if (op.verifyAttempts < (op.pollGaveUp ? MAX_GAVE_UP_VERIFY_ATTEMPTS : MAX_VERIFY_ATTEMPTS)) {
    say(run, 'The check did not match yet. Looking again in a few seconds.');
    return nap(run, VERIFY_RETRY_MS);
  }
  op.reason = op.pollGaveUp && op.reason ? op.reason : `The model does not match the change: ${result.problems[0] ?? 'it differs'}`;
  return go(run, 'recovering', 'The check did not pass. Checking the model and restoring the backup if needed.');
}

async function stepRecovering(run) {
  const { op } = run;
  const recovery = op.recovery;
  const attention = (text) => finish(run, { ok: false, needsAttention: true, text: `${text} ${upperFirst(backupLabel(op))} holds the original definition: download it from the backup list and restore it, or restore it with the command line tool.` });
  if (recovery.phase === 'check') {
    const live = await readLive(run, { fresh: true });
    if (fingerprintParts(live) === op.backupFingerprint) {
      if (op.ambiguousUpdate && recovery.checks < 3) {
        recovery.checks += 1;
        say(run, 'Waiting a moment to be sure that the update did not arrive late.');
        return nap(run, 10_000);
      }
      const unsure = op.ambiguousUpdate || op.pollGaveUp;
      return finish(run, { ok: false, text: `${op.reason || 'The change could not be applied.'} ${unsure ? `The model has not changed so far. If Fabric still applies the change later, restore ${backupLabel(op)} to undo it.` : 'The model was not changed.'}` });
    }
    if (!op.validationFailed && matchesTarget(op, live)) return go(run, 'verifying', 'The model contains the change after all. Checking it again.');
    recovery.phase = 'restore';
    return say(run, 'Restoring the backup.');
  }
  const restoreParts = await backupParts(run);
  if (recovery.phase === 'restore') {
    recovery.startedAt = run.now();
    let result;
    try {
      result = await updateDefinition({ ...run.ctx, deadline: run.deadline }, op.workspaceId, op.modelId, restoreParts);
    } catch (error) {
      if (error.code === 'aborted') throw error;
      recovery.attempts += 1;
      if (error.transient && recovery.attempts < MAX_RECOVERY_ATTEMPTS) return nap(run, (error.retryAfter || 0) * 1000 || POLL_MS);
      return attention(`The model could not be restored automatically: ${error instanceof ApplyError ? error.message : 'an unexpected problem occurred.'}`);
    }
    recovery.submitted = true;
    if (result.done) { recovery.phase = 'verify'; return say(run, 'Checking that the model matches the backup.'); }
    recovery.operationUrl = result.operationUrl;
    recovery.phase = 'wait';
    return say(run, 'Fabric is restoring the backup.');
  }
  if (recovery.phase === 'wait') {
    if (run.now() - recovery.startedAt > UPDATE_TIMEOUT_MS) { recovery.phase = 'verify'; return say(run, 'Checking the model directly.'); }
    let status;
    try {
      status = await pollOperation({ ...run.ctx, deadline: run.deadline }, recovery.operationUrl);
      recovery.pollFailures = 0;
    } catch (error) {
      if (error.code === 'aborted') throw error;
      recovery.pollFailures += 1;
      if (recovery.pollFailures >= MAX_POLL_FAILURES) { recovery.phase = 'verify'; return say(run, 'Checking the model directly.'); }
      return nap(run, POLL_MS);
    }
    if (status.state === 'running') return nap(run, POLL_MS);
    recovery.phase = 'verify';
    return say(run, status.state === 'succeeded' ? 'Checking that the model matches the backup.' : 'The restore reported a problem. Checking the model directly.');
  }
  const live = await readLive(run, { fresh: true });
  const differences = changedPartPaths(restoreParts, live);
  if (!differences.length) {
    return finish(run, {
      ok: false,
      rolledBack: true,
      text: `${op.kind === 'apply' ? 'The change could not be verified, so the model was rolled back.' : 'The restore could not be verified, so the model was returned to the state it had before.'} It matches ${backupLabel(op)} again. ${op.reason}`.trim(),
    });
  }
  recovery.verifyAttempts += 1;
  if (recovery.verifyAttempts < MAX_VERIFY_ATTEMPTS) { say(run, 'The model does not match the backup yet. Looking again in a few seconds.'); return nap(run, VERIFY_RETRY_MS); }
  return attention(`The model could not be restored automatically and may not be in the state you expect. These files still differ from the backup: ${differences.slice(0, 5).map((path) => scrub(path, '', 80)).join(', ')}${differences.length > 5 ? ' and others' : ''}.`);
}

const STEPS = { new: stepNew, backup: stepBackup, updating: stepUpdating, verifying: stepVerifying, recovering: stepRecovering };

/** What to do when a step failed with an error. Before anything was sent, the model is untouched and the operation stops or tries again. */
function handleError(run, error) {
  const { op } = run;
  if (error?.code === 'aborted') { say(run, 'Stopped before the operation finished. Continue it to resume.'); run.stopped = true; return; }
  const apply = error instanceof ApplyError ? error : new ApplyError('An unexpected problem stopped the operation.', { code: 'unexpected' });
  const untouched = op.state === 'new' || op.state === 'backup' || (op.state === 'updating' && !op.submitted);
  if (untouched) {
    op.attempts += 1;
    if (apply.transient && op.attempts < MAX_PRE_WRITE_ATTEMPTS) { say(run, `${apply.message} Trying again.`); run.pending = (apply.retryAfter || 0) * 1000 || POLL_MS; return; }
    finish(run, { ok: false, text: `${apply.message} Nothing was changed.` });
    return;
  }
  if (op.state === 'recovering') {
    op.recovery.attempts += 1;
    if (apply.transient && op.recovery.attempts < MAX_RECOVERY_ATTEMPTS + 2) { say(run, `${apply.message} Trying again.`); run.pending = (apply.retryAfter || 0) * 1000 || POLL_MS; return; }
    finish(run, { ok: false, needsAttention: true, text: `The model could not be checked or restored automatically: ${apply.message} ${upperFirst(backupLabel(op))} holds the original definition: download it from the backup list and restore it, or restore it with the command line tool.` });
    return;
  }
  op.readFailures += 1;
  if (apply.transient && op.readFailures < MAX_READ_ATTEMPTS) { say(run, `${apply.message} Trying again.`); run.pending = (apply.retryAfter || 0) * 1000 || POLL_MS; return; }
  op.reason = apply.message;
  go(run, 'recovering', 'The result could not be checked. Checking the model and restoring the backup if needed.');
}

/**
 * Runs as many steps as it can before `deadline` (epoch ms) and returns the updated operation. Keep it (it is plain JSON) and pass it
 * in again until `done`. Every step looks at the real state of the model again, so a call that was cut short can simply be repeated.
 * `deps` is `{ saveBackup(parts, reason) -> { id, fingerprint }, loadBackup(id) -> parts }` plus, optionally, `onProgress(operation)`,
 * `equivalent(file)` (see verifyApplied) and `validate({ parts, changedPaths, before }) -> { ok, problems?, notes? }`, which an apply runs on the model as
 * Fabric holds it after the text has been checked: Fabric accepts DAX that cannot run, so a measure that fails there rolls the change back. The notes of a check
 * that passed end the message of the outcome.
 * @param {Ctx} ctx
 * @param {object} operation from newOperation or an earlier call
 * @param {{ saveBackup: Function, loadBackup: Function, onProgress?: Function, equivalent?: Function, validate?: Function }} deps
 * @param {{ deadline?: number }} [options]
 */
export async function advanceOperation(ctx, operation, deps, { deadline } = {}) {
  const op = loadOperation(operation);
  const clock = () => now(ctx);
  const run = { ctx, op, deps, deadline: Number.isFinite(deadline) ? deadline : clock() + 150_000, cache: { live: null, backup: null }, now: clock, stopped: false, pending: 0 };
  for (let step = 0; step < MAX_STEPS && !op.done && !run.stopped && run.now() < run.deadline; step += 1) {
    const before = `${op.state}|${op.message}`;
    try {
      await STEPS[op.state](run);
    } catch (error) {
      handleError(run, error);
    }
    if (run.pending) { const wait = run.pending; run.pending = 0; await nap(run, wait); }
    if (typeof deps?.onProgress === 'function' && `${op.state}|${op.message}` !== before) {
      try { await deps.onProgress(op); } catch { /* the caller still gets the operation back */ }
    }
  }
  return op;
}

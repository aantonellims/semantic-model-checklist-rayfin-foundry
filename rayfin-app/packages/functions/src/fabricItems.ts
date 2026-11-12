import { setTimeout as sleep } from 'node:timers/promises';
import { CapacityLimitError, isCapacityLimit } from './core/capacity.js';
import { SIGN_IN_AGAIN } from './userAuth.js';

const FABRIC_API = 'https://api.fabric.microsoft.com/v1';
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_ITEMS = 1000;
const MAX_PAGES = 25;

export interface PickerItem { id: string; name: string }
export interface PickerList { items: PickerItem[]; truncated: boolean }

export function requireGuid(value: unknown, label: string): string {
  if (typeof value !== 'string' || !GUID.test(value.trim())) throw new Error(`${label} is not a valid identifier.`);
  return value.trim().toLowerCase();
}

function failure(status: number, subject: string): Error {
  if (status === 401) return new Error(SIGN_IN_AGAIN);
  if (status === 403) return new Error(`Your account does not have access to ${subject}.`);
  if (status === 404) return new Error(`${subject[0].toUpperCase()}${subject.slice(1)} was not found or is not visible to you.`);
  if (status === 429) return new Error('Fabric is throttling requests. Wait a moment and try again.');
  return new Error(`Fabric could not list ${subject} (HTTP ${status}).`);
}

/** Lists items with the caller's own token, so the result is exactly what that user is allowed to see. */
async function pagedList(token: string, route: string, subject: string, signal?: AbortSignal): Promise<PickerList> {
  const rows = new Map<string, PickerItem>();
  let continuation = '';
  for (let page = 0; page < MAX_PAGES; page++) {
    const separator = route.includes('?') ? '&' : '?';
    const url = `${FABRIC_API}${route}${continuation ? `${separator}continuationToken=${encodeURIComponent(continuation)}` : ''}`;
    let response: Response | undefined;
    for (let attempt = 0; attempt < 2; attempt++) {
      response = await fetch(url, {
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
        signal: signal ?? AbortSignal.timeout(30_000),
      });
      const wait = Number(response.headers.get('retry-after'));
      if (response.status !== 429 || attempt === 1 || !Number.isFinite(wait) || wait > 5) break;
      await sleep(Math.max(0, wait) * 1000);
    }
    if (!response?.ok) throw failure(response?.status ?? 0, subject);
    const body: unknown = await response.json().catch(() => undefined);
    if (!body || typeof body !== 'object' || !Array.isArray((body as { value?: unknown }).value)) throw new Error(`Fabric returned an invalid list of ${subject}.`);
    for (const row of (body as { value: unknown[] }).value) {
      if (!row || typeof row !== 'object') continue;
      const { id, displayName } = row as { id?: unknown; displayName?: unknown };
      if (typeof id === 'string' && GUID.test(id) && typeof displayName === 'string' && displayName.trim()) {
        rows.set(id.toLowerCase(), { id: id.toLowerCase(), name: displayName.trim().slice(0, 256) });
      }
    }
    const next = (body as { continuationToken?: unknown }).continuationToken;
    if (typeof next !== 'string' || !next) {
      return finish(rows, false);
    }
    continuation = next;
    if (rows.size >= MAX_ITEMS) break;
  }
  return finish(rows, true);
}

function finish(rows: Map<string, PickerItem>, more: boolean): PickerList {
  const sorted = [...rows.values()].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) || a.id.localeCompare(b.id));
  return { items: sorted.slice(0, MAX_ITEMS), truncated: more || sorted.length > MAX_ITEMS };
}

export const listWorkspaces = async (token: string, signal?: AbortSignal) => await pagedList(token, '/workspaces', 'workspaces', signal);
export const listSemanticModels = async (token: string, workspaceId: string, signal?: AbortSignal) =>
  await pagedList(token, `/workspaces/${requireGuid(workspaceId, 'The workspace')}/semanticModels`, 'semantic models in this workspace', signal);
export const listDataAgents = async (token: string, workspaceId: string, signal?: AbortSignal) =>
  await pagedList(token, `/workspaces/${requireGuid(workspaceId, 'The workspace')}/items?type=DataAgent`, 'Data Agents in this workspace', signal);
export const listReports = async (token: string, workspaceId: string, signal?: AbortSignal) =>
  await pagedList(token, `/workspaces/${requireGuid(workspaceId, 'The workspace')}/items?type=Report`, 'reports in this workspace', signal);

/** Fabric answers long-running reads with a Location on its own hosts; the caller's token is never sent anywhere else. */
const FABRIC_HOSTS = /(^|\.)(analysis\.windows\.net|fabric\.microsoft\.com|powerbi\.com)$/i;

/**
 * What the reader of a definition says about a read that Fabric refused or could not do: Fabric's own words about the export. It is no failure of the
 * connection to the query service, whatever words it uses ("Request timed out"), and the pages that classify failures by their words need to know.
 */
export class DefinitionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DefinitionError';
  }
}

function definitionFailure(status: number): Error {
  if (status === 401) return new DefinitionError(SIGN_IN_AGAIN);
  if (status === 403) return new DefinitionError('no permission to read its definition (Read and Write are needed)');
  if (status === 404) return new DefinitionError('it was not found or is not visible to you');
  if (status === 429) return new DefinitionError('Fabric is throttling requests');
  return new DefinitionError(`Fabric could not return its definition (HTTP ${status})`);
}

/**
 * Why a call that did not succeed failed. A capacity that is over its limits says so in the body of the answer, whatever the status, and then nothing else
 * about the answer matters: the call is refused until the capacity has recovered, which the page must be able to tell from a model that cannot be read.
 */
async function refusal(response: Response): Promise<Error> {
  const body = await response.text().catch(() => '');
  return isCapacityLimit(body.slice(0, 4_000)) ? new CapacityLimitError() : definitionFailure(response.status);
}

/**
 * What Fabric said about an operation that ended as failed (the export of a definition, as seen on 2026-11-12: `PFE_FABRIC_THROTTLED` with the words of a
 * capacity that is over its limits). A capacity that is over its limits is named as that; any other reason is kept in one line, without the token.
 */
function failedOperation(error: unknown, token: string): Error {
  if (isCapacityLimit(JSON.stringify(error ?? ''))) return new CapacityLimitError();
  const { errorCode, message } = (error && typeof error === 'object' ? error : {}) as { errorCode?: unknown; message?: unknown };
  const line = (value: unknown, max: number) => (typeof value === 'string'
    ? (token ? value.split(token).join('[redacted]') : value).replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : '');
  const reason = [line(errorCode, 64).replace(/[^\w.-]/g, ''), line(message, 240)].filter(Boolean).join(': ').replace(/[.\s]+$/, '');
  return new DefinitionError(`Fabric could not produce its definition${reason ? `: ${reason}` : ''}`);
}

/** How long the reader of a definition waits before it looks at an operation again. An object, so that the tests can shorten it. */
export const definitionPolling = { pauseMs: 1000 };

/**
 * Reads an item definition with the caller's token. Fabric asks clients to wait 20 s before the first poll, but the operation is usually
 * finished within 2 s (measured on report definitions), so this polls every second instead of sleeping for the advertised delay.
 * `format` names the definition format of an item that has several (a semantic model: TMDL).
 */
export async function getItemDefinition(token: string, workspaceId: string, itemId: string, signal: AbortSignal, format?: 'TMDL'): Promise<Map<string, string>> {
  const base = `${FABRIC_API}/workspaces/${requireGuid(workspaceId, 'The workspace')}/items/${requireGuid(itemId, 'The item')}`;
  const headers = { Authorization: `Bearer ${token}`, Accept: 'application/json' };
  let response = await fetch(`${base}/getDefinition${format ? `?format=${format}` : ''}`, { method: 'POST', headers, signal });
  if (response.status === 202) {
    const location = response.headers.get('location') ?? '';
    let host = '';
    try { host = new URL(location).hostname; } catch { /* rejected below */ }
    if (!FABRIC_HOSTS.test(host)) throw new DefinitionError('Fabric returned an unexpected operation location');
    for (let attempt = 0; attempt < 120; attempt++) {
      await sleep(definitionPolling.pauseMs, undefined, { signal });
      const poll = await fetch(location, { headers, signal });
      if (!poll.ok) throw await refusal(poll);
      const state = await poll.json().catch(() => ({})) as { status?: string; definition?: unknown; error?: unknown };
      if (state.definition) { response = new Response(JSON.stringify(state), { status: 200 }); break; }
      if (state.status === 'Failed') throw failedOperation(state.error, token);
      if (state.status === 'Succeeded') {
        response = await fetch(`${location}/result`, { headers, signal });
        break;
      }
    }
  }
  if (!response.ok) throw await refusal(response);
  const body = await response.json().catch(() => undefined) as { definition?: { parts?: { path?: unknown; payload?: unknown; payloadType?: unknown }[] } } | undefined;
  const parts = Array.isArray(body?.definition?.parts) ? body.definition.parts : [];
  return new Map(parts.flatMap((part) => part.payloadType === 'InlineBase64' && typeof part.path === 'string' && typeof part.payload === 'string'
    ? [[part.path, Buffer.from(part.payload, 'base64').toString('utf8')] as [string, string]] : []));
}

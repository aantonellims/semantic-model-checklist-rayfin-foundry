import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CAPACITY_LIMIT_TEXT, isCapacityLimit, isQueryBlock } from './core/capacity.js';
import { publicError } from './errors.js';
import { blockedUntil, parseVerifiedAnswersExport, unavailable, type ServiceCopilot } from './serviceCopilot.js';

const ENDPOINT = 'https://api.fabric.microsoft.com/v1/mcp/powerbi/authoring';
const POWER_BI_API = 'https://api.powerbi.com/v1.0/myorg';
/** A query that the REST API has not answered in this time is given up: the MCP server gives a query 45 seconds. */
const REST_QUERY_MS = 50_000;
/** The failure of a result that the REST API began to send and did not finish: the service is to blame, and the query may be sent again like any lost connection (`TRANSPORT_FAILURE` of eval.ts). */
const REST_CUT_SHORT = 'Power BI service error (the connection ended before the result was read).';
/** How long this process leaves the MCP endpoint alone after Power BI blocked it, while the queries go to the REST API. */
const MCP_BLOCK_MEMORY_MS = 10 * 60_000;
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : '');

/** The one person of a token that cannot be read (the tests', or none that Power BI would accept). */
const ANYONE = '';

/** Whose token it is: its `oid`, read and not verified (the token is only forwarded to Power BI, which verifies it), because it only keys a memory. */
function whoOf(token: string): string {
  try {
    const claims: unknown = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8'));
    return record(claims) && typeof claims.oid === 'string' ? claims.oid.toLowerCase() : ANYONE;
  } catch {
    return ANYONE;
  }
}

const blockedUntilByPerson = new Map<string, number>();
const forgetEnded = (now: number): void => { for (const [person, until] of blockedUntilByPerson) if (until <= now) blockedUntilByPerson.delete(person); };

/**
 * What this process knows about Power BI blocking its MCP endpoint (HTTP 429, `RequestBlocked`). Power BI limits how often one person may ask, and a block has lasted for
 * hours, whatever time its message gives. A request made during a block may only prolong it, so for a while the queries of that person are not sent to the endpoint but to
 * the REST API (`executeQueries`), which has limits of its own and kept answering all along. Someone else is not affected: the block is theirs who was given it. The
 * verified answers can only be read through the MCP endpoint, which is asked whenever they are read (a review loads them, and the checks that need them read them again),
 * so they say that they could not be read while it blocks.
 */
export const mcpBlock = {
  /** Whether anybody is known to be blocked: when nobody is, a query goes the way it always went, and does not even read whose token it holds. */
  any: (now: number = Date.now()): boolean => { forgetEnded(now); return blockedUntilByPerson.size > 0; },
  active: (who: string = ANYONE, now: number = Date.now()): boolean => (blockedUntilByPerson.get(who) ?? 0) > now,
  remember: (who: string = ANYONE, now: number = Date.now()): void => { forgetEnded(now); blockedUntilByPerson.set(who, now + MCP_BLOCK_MEMORY_MS); },
  forget: (): void => blockedUntilByPerson.clear(),
};

/** A block of the MCP endpoint. What the engine says about a query starts with "Power BI MCP:" and is final, whatever names it echoes: a column called RequestBlocked is a column. */
const isMcpBlock = (error: unknown): boolean => !messageOf(error).startsWith('Power BI MCP:') && isQueryBlock(error);

function toolData(result: unknown): unknown {
  if (!record(result) || !Array.isArray(result.content)) throw new Error('Power BI MCP returned an invalid response.');
  const text = result.content.filter((part) => record(part) && part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text).join('\n');
  let body: unknown;
  try { body = JSON.parse(text); } catch { throw new Error('Power BI MCP returned an invalid JSON result.'); }
  if (result.isError === true) {
    const message = record(body) && typeof body.message === 'string' ? body.message : 'The query was refused.';
    throw new Error(`Power BI MCP: ${publicError(new Error(message))}`);
  }
  if (!record(body) || !('data' in body)) throw new Error('Power BI MCP returned no result data.');
  return body.data;
}

export function readOnlyDax(query: unknown): string {
  if (typeof query !== 'string' || !query.trim() || query.length > 20_000) throw new Error('DAX must be a non-empty query of at most 20,000 characters.');
  const start = query.replace(/^(?:\s+|--[^\n]*(?:\n|$)|\/\/[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*/, '');
  if (!/^(EVALUATE|DEFINE)\b/i.test(start)) throw new Error('Only read-only EVALUATE/DEFINE DAX queries are allowed.');
  return query;
}

/** A signal that aborts when either of the two does (`AbortSignal.any` needs a newer Node than the app promises). */
function either(a: AbortSignal, b: AbortSignal): AbortSignal {
  const both = new AbortController();
  for (const signal of [a, b]) {
    if (signal.aborted) both.abort(signal.reason);
    else signal.addEventListener('abort', () => both.abort(signal.reason), { once: true });
  }
  return both.signal;
}

/** The words of Power BI's own block, so that everything that reads them (the pause before a second try, the stop of a run) reads the answer of the REST API too. */
function blockSentence(until: number): string {
  const date = new Date(until);
  const hour = date.getUTCHours();
  const clock = `${hour % 12 || 12}:${String(date.getUTCMinutes()).padStart(2, '0')}:${String(date.getUTCSeconds()).padStart(2, '0')} ${hour < 12 ? 'AM' : 'PM'}`;
  return `Request is blocked by the upstream service until: ${date.getUTCMonth() + 1}/${date.getUTCDate()}/${date.getUTCFullYear()} ${clock} (UTC)`;
}

/** What the REST API says about a query that it refused: the messages of its details (the engine's own words), else its message. */
function restReason(text: string): string {
  let body: unknown;
  try { body = JSON.parse(text); } catch { return text.replace(/\s+/g, ' ').slice(0, 300); }
  const error = record(body) && record(body.error) ? body.error : undefined;
  const pbi = error && record(error['pbi.error']) ? error['pbi.error'] : undefined;
  const details = pbi && Array.isArray(pbi.details) ? pbi.details : [];
  const messages = details.flatMap((entry): string[] => (
    record(entry) && record(entry.detail) && typeof entry.detail.value === 'string' && (entry.code === undefined || entry.code === 'DetailsMessage') ? [entry.detail.value] : []));
  const said = messages.length ? messages.join(' ') : error && typeof error.message === 'string' ? error.message : error && typeof error.code === 'string' ? error.code : '';
  return said.replace(/\s+/g, ' ').slice(0, 500);
}

/** What the REST API says when it will not run a query and gives no reason. It is what it says for every raw INFO function (INFO.CALCDEPENDENCY, INFO.STORAGE*, INFO.PARTITIONS, INFO.TABLES, ...): only INFO.VIEW.* and ordinary queries run. */
const REST_NO_REASON = /^Failed to execute the DAX query\.?$/i;
const REST_NO_REASON_WHY = '(the REST query API gave no reason: it does not run the raw INFO functions such as INFO.CALCDEPENDENCY, INFO.STORAGETABLECOLUMNS or INFO.PARTITIONS, only INFO.VIEW.* and ordinary queries)';

/**
 * The failure of a query sent to the REST API, in the words the rest of the app already reads. What the engine says about a query starts with "Power BI MCP:", whichever way
 * the query was sent, and is final; a block is worded as Power BI words it; a capacity that is over its limits is worded as the app words it everywhere (`CAPACITY_LIMIT_TEXT`).
 */
function restFailure(status: number, text: string, retryAfter: string | null, now: number): Error {
  if (isCapacityLimit(text)) return new Error(CAPACITY_LIMIT_TEXT);
  const reason = restReason(text);
  if (status === 429) {
    const seconds = Number(retryAfter);
    return new Error(blockSentence(now + (Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 120_000)));
  }
  if (status === 400) return new Error(`Power BI MCP: DAX query execution failed: ${REST_NO_REASON.test(reason) ? `${reason} ${REST_NO_REASON_WHY}` : reason || 'the query was refused.'}`);
  if (status === 401) return new Error('Power BI did not accept the sign-in for this query (HTTP 401). Sign in again.');
  if (status === 403) return new Error('Power BI refused the query (HTTP 403): the signed-in person needs the Build permission on this model.');
  if (status === 404) return new Error('Power BI could not find this model (HTTP 404).');
  if (status >= 500) return new Error(`Power BI service error (HTTP ${status}).`);
  return new Error(`Power BI answered HTTP ${status}${reason ? `: ${reason}` : ''}.`);
}

const newClient = () => new Client({ name: 'semantic-model-checklist', version: '1.0.0' });

/** The agent only gets Execute on a server-pinned connection, never the authoring tool set. */
export class PowerBiQueries {
  private client = newClient();
  private connecting?: Promise<string>;

  constructor(private readonly scope: {
    workspaceId: string; modelId: string; modelName: string;
    getWorkspaceName(): Promise<string>; getToken(): Promise<string>;
    /** How long a query sent to the REST API may take (default `REST_QUERY_MS`). */
    restTimeoutMs?: number;
  }) {}

  /**
   * The pinned connection, made once. A connection that was refused (Power BI blocks a caller that asks too often) is not kept, with its client: the next call connects again,
   * so that a caller that waits and tries a second time is not handed the first refusal.
   */
  private pinned(signal: AbortSignal): Promise<string> {
    this.connecting ??= this.connect(signal).catch(async (error: unknown) => {
      this.connecting = undefined;
      await this.client.close().catch(() => undefined);
      this.client = newClient();
      throw error;
    });
    return this.connecting;
  }

  private async connect(signal: AbortSignal): Promise<string> {
    const [token, workspaceName] = await Promise.all([this.scope.getToken(), this.scope.getWorkspaceName()]);
    signal.throwIfAborted();
    if (!workspaceName || workspaceName === this.scope.workspaceId) throw new Error('Could not resolve the workspace name for the Power BI query connection.');
    const transport = new StreamableHTTPClientTransport(new URL(ENDPOINT), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    });
    await this.client.connect(transport, { signal, timeout: 30_000 });
    // The preview advertises ID-based connections but currently only supports verified names.
    const connected = toolData(await this.client.callTool({
      name: 'connection_operations',
      arguments: { request: { operation: 'ConnectFabric', workspaceName, semanticModelName: this.scope.modelName } },
    }, undefined, { signal, timeout: 90_000 }));
    if (!record(connected) || typeof connected.connectionName !== 'string') throw new Error('Power BI MCP returned no connection name.');
    const connectionName = connected.connectionName;
    const databases = toolData(await this.client.callTool({
      name: 'database_operations', arguments: { request: { operation: 'List', connectionName } },
    }, undefined, { signal, timeout: 30_000 }));
    const matches = Array.isArray(databases) ? databases.filter((database) => record(database) && database.name === this.scope.modelName) : [];
    if (matches.length !== 1 || !record(matches[0]) || typeof matches[0].id !== 'string' || matches[0].id.toLowerCase() !== this.scope.modelId.toLowerCase()) {
      throw new Error('The Power BI query connection does not match the model URL. Reload the model and verify its workspace.');
    }
    return connectionName;
  }

  async execute(query: string, maxRows = 100, signal: AbortSignal = AbortSignal.timeout(180_000)) {
    const dax = readOnlyDax(query);
    // While Power BI blocks the MCP endpoint for this person, and for a while after it did, the queries go to the REST API: the checks and the evaluation go on, and the block is not asked again.
    // When nobody is known to be blocked the query goes the way it always went, without reading the token first.
    if (mcpBlock.any() && mcpBlock.active(whoOf(await this.scope.getToken()))) return this.executeRest(dax, maxRows, signal);
    try {
      return await this.executeMcp(dax, maxRows, signal);
    } catch (error) {
      if (!isMcpBlock(error)) throw error;
      mcpBlock.remember(whoOf(await this.scope.getToken()));
      return this.executeRest(dax, maxRows, signal);
    }
  }

  private async executeMcp(dax: string, maxRows: number, signal: AbortSignal) {
    const connectionName = await this.pinned(signal);
    signal.throwIfAborted();
    const started = Date.now();
    const data = toolData(await this.client.callTool({
      name: 'dax_query_operations',
      arguments: { request: { operation: 'Execute', connectionName, query: dax, maxRows, timeoutSeconds: 45 } },
    }, undefined, { signal, timeout: 50_000 }));
    if (!record(data) || !Array.isArray(data.rows) || typeof data.rowCount !== 'number') throw new Error('Power BI MCP returned an invalid query result.');
    return {
      rowCount: data.rowCount, rows: data.rows.slice(0, maxRows),
      isTruncated: data.isTruncated === true || data.rowCount > maxRows,
      executionTimeMs: typeof data.executionTimeMs === 'number' ? data.executionTimeMs : undefined,
      requestTimeMs: Date.now() - started,
    };
  }

  /** The same query through Power BI's REST API (`executeQueries`), as the signed-in person, by the ids of the model: the result has the shape that the MCP server gives it. */
  private async executeRest(dax: string, maxRows: number, signal: AbortSignal) {
    const token = await this.scope.getToken();
    signal.throwIfAborted();
    const started = Date.now();
    const timeoutMs = this.scope.restTimeoutMs ?? REST_QUERY_MS;
    const timeout = AbortSignal.timeout(timeoutMs);
    const timedOut = () => new Error(`Request timed out after ${timeoutMs}ms`);
    let response: Response;
    try {
      response = await fetch(`${POWER_BI_API}/groups/${this.scope.workspaceId}/datasets/${this.scope.modelId}/executeQueries`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ queries: [{ query: dax }], serializerSettings: { includeNulls: true } }),
        signal: either(signal, timeout),
      });
    } catch (error) {
      signal.throwIfAborted();
      throw timeout.aborted ? timedOut() : error;
    }
    let text = '';
    try {
      text = await response.text();
    } catch {
      signal.throwIfAborted();
      if (timeout.aborted) throw timedOut();
      // A refusal is read by its status, with or without its words; a result that was cut short is no result, and is not an empty one.
      if (response.ok) throw new Error(REST_CUT_SHORT);
    }
    if (!response.ok) throw restFailure(response.status, text, response.headers.get('retry-after'), Date.now());
    let body: unknown;
    try { body = JSON.parse(text); } catch { throw new Error('Power BI returned an invalid query result.'); }
    const result = record(body) && Array.isArray(body.results) && record(body.results[0]) ? body.results[0] : undefined;
    if (result && record(result.error)) throw new Error(`Power BI MCP: DAX query execution failed: ${restReason(JSON.stringify({ error: result.error }))}`);
    const table = result && Array.isArray(result.tables) && record(result.tables[0]) ? result.tables[0] : undefined;
    if (!table || !Array.isArray(table.rows)) throw new Error('Power BI returned an invalid query result.');
    const rows = table.rows as unknown[];
    return { rowCount: rows.length, rows: rows.slice(0, maxRows), isTruncated: rows.length > maxRows, executionTimeMs: undefined as number | undefined, requestTimeMs: Date.now() - started };
  }

  async close() {
    await this.client.close();
  }

  /** A read-only query through the REST API only, without the MCP connection: for a short question asked once, such as whether the model holds data. */
  async executeViaRest(query: string, maxRows = 100, signal: AbortSignal = AbortSignal.timeout(60_000)) {
    return this.executeRest(readOnlyDax(query), maxRows, signal);
  }

  /**
   * Power BI's own export of the model's verified answers, as the text of its reply. Read-only, on the same pinned connection as the queries, and
   * never offered to an agent. The definition API does not return the verified answers that were created in Power BI.
   */
  async exportVerifiedAnswers(signal: AbortSignal = AbortSignal.timeout(90_000)): Promise<string> {
    const connectionName = await this.pinned(signal);
    signal.throwIfAborted();
    const result = await this.client.callTool({
      name: 'model_operations',
      arguments: { request: { operation: 'ExportVerifiedAnswers', connectionName, exportVerifiedAnswersOptions: { workspaceId: this.scope.workspaceId, modelObjectId: this.scope.modelId } } },
    }, undefined, { signal, timeout: 60_000 });
    if (!record(result) || !Array.isArray(result.content)) throw new Error('Power BI MCP returned an invalid response.');
    const reply = result.content.filter((part) => record(part) && part.type === 'text' && typeof part.text === 'string').map((part) => String(record(part) ? part.text : '')).join('\n');
    if (result.isError === true) {
      let message = '';
      try { const body: unknown = JSON.parse(reply); message = record(body) && typeof body.message === 'string' ? body.message : ''; } catch { /* the reply is not JSON: the generic sentence follows */ }
      throw new Error(`Power BI MCP: ${publicError(new Error(message || 'the export of the verified answers was refused.'))}`);
    }
    return reply;
  }
}

/**
 * Asks Power BI for the verified answers of a model, and never fails: when it cannot answer (the preview server is off for the tenant, the person has
 * no access, it is slow) the result says so, and every check that needs the answers says "could not be read" instead of "none".
 */
export async function readServiceCopilot(queries: Pick<PowerBiQueries, 'exportVerifiedAnswers'>, now: () => string = () => new Date().toISOString(), ms = 75_000): Promise<ServiceCopilot> {
  const signal = AbortSignal.timeout(ms);
  try {
    return parseVerifiedAnswersExport(await queries.exportVerifiedAnswers(signal), now());
  } catch (error) {
    return unavailable(signal.aborted ? 'Power BI did not answer in time.' : publicError(error), now());
  }
}

const pause = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

/**
 * `readServiceCopilot` with a connection of its own for every try, and one more try after a block that ends soon enough. Power BI blocks a caller that asks too often
 * for a minute or two and says until when ("blocked by the upstream service until: 11/20/2026 8:20:58 PM (UTC)"). A refused connection is not used again, so the
 * second try opens a new one. `earlier` is the reason of a refusal that is already known: while the block it names lasts, Power BI is not asked (a request during a block
 * may only prolong it), the call waits for the block to end when that is within `waitUpToMs`, and otherwise answers with that refusal. The checks that need the verified
 * answers call this again when they run.
 */
export async function readServiceCopilotAfterBlock(
  open: () => Pick<PowerBiQueries, 'exportVerifiedAnswers' | 'close'>,
  options: { waitUpToMs: number; ms?: number; earlier?: string; now?: () => string; clock?: () => number; sleep?: (ms: number) => Promise<void> },
): Promise<ServiceCopilot> {
  const clock = options.clock ?? Date.now;
  const sleep = options.sleep ?? pause;
  // A second on top of what Power BI says, so that the request is not the last one of the block.
  const waitFor = (until: number) => until - clock() + 1_000;
  const known = blockedUntil(options.earlier);
  if (known !== undefined && known > clock()) {
    if (waitFor(known) > options.waitUpToMs) return unavailable(options.earlier ?? '', (options.now ?? (() => new Date().toISOString()))());
    await sleep(waitFor(known));
  }
  const once = async (): Promise<ServiceCopilot> => {
    const queries = open();
    try {
      return await readServiceCopilot(queries, options.now, options.ms);
    } finally {
      await queries.close().catch(() => undefined);
    }
  };
  const first = await once();
  const until = first.state === 'unavailable' ? blockedUntil(first.reason) : undefined;
  if (until === undefined || waitFor(until) > options.waitUpToMs) return first;
  await sleep(Math.max(0, waitFor(until)));
  return once();
}

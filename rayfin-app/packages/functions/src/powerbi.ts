import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { publicError } from './errors.js';
import { blockedUntil, parseVerifiedAnswersExport, unavailable, type ServiceCopilot } from './serviceCopilot.js';

const ENDPOINT = 'https://api.fabric.microsoft.com/v1/mcp/powerbi/authoring';
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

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

const newClient = () => new Client({ name: 'semantic-model-checklist', version: '1.0.0' });

/** The agent only gets Execute on a server-pinned connection, never the authoring tool set. */
export class PowerBiQueries {
  private client = newClient();
  private connecting?: Promise<string>;

  constructor(private readonly scope: {
    workspaceId: string; modelId: string; modelName: string;
    getWorkspaceName(): Promise<string>; getToken(): Promise<string>;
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

  async close() {
    await this.client.close();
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

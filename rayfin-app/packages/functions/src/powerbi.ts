import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { publicError } from './errors.js';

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
  const start = query.replace(/^(?:\s+|(?:--|\/\/)[^\r\n\u0085\u2028\u2029]*(?:[\r\n\u0085\u2028\u2029]|$)|\/\*[\s\S]*?\*\/)*/, '');
  if (!/^(EVALUATE|DEFINE)\b/i.test(start)) throw new Error('Only read-only EVALUATE/DEFINE DAX queries are allowed.');
  return query;
}

/** The agent only gets Execute on a server-pinned connection, never the authoring tool set. */
export class PowerBiQueries {
  private readonly client = new Client({ name: 'semantic-model-checklist', version: '1.0.0' });
  private connecting?: Promise<string>;

  constructor(private readonly scope: {
    workspaceId: string; modelId: string; modelName: string;
    getWorkspaceName(): Promise<string>; getToken(): Promise<string>;
  }) {}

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
    this.connecting ??= this.connect(signal);
    const connectionName = await this.connecting;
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
}

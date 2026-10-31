import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { PowerBiQueries } from '../dist/powerbi.js';

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });
const scope = {
  workspaceId: '00000000-0000-0000-0000-000000000001', modelId: '00000000-0000-0000-0000-000000000002',
  modelName: 'Test model', getWorkspaceName: async () => 'Test workspace', getToken: async () => 'test-owner-token',
};

function server({ mismatch = false, queryError = false, malformed = false } = {}) {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    assert.equal(String(url), 'https://api.fabric.microsoft.com/v1/mcp/powerbi/authoring');
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer test-owner-token');
    if (init.method === 'GET') return new Response(null, { status: 405 });
    const body = JSON.parse(init.body);
    if (body.method === 'notifications/initialized' || body.method === 'notifications/cancelled') return new Response(null, { status: 202 });
    let result;
    if (body.method === 'initialize') {
      result = { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'test', version: '1' } };
    } else if (body.method === 'tools/call') {
      calls.push(body.params);
      const { name, arguments: { request } } = body.params;
      let data;
      if (name === 'connection_operations') {
        assert.deepEqual(request, { operation: 'ConnectFabric', workspaceName: 'Test workspace', semanticModelName: 'Test model' });
        data = { connectionName: 'test-pinned-connection' };
      } else if (name === 'database_operations') {
        assert.equal(request.operation, 'List');
        data = [{ id: mismatch ? 'wrong-id' : scope.modelId, name: scope.modelName }];
      } else {
        assert.equal(name, 'dax_query_operations');
        assert.equal(request.operation, 'Execute');
        assert.equal(request.connectionName, 'test-pinned-connection');
        data = malformed ? {} : { rowCount: 1, rows: [{ value: 13 }], executionTimeMs: 42, isTruncated: false };
      }
      result = {
        content: [{ type: 'text', text: JSON.stringify({ message: queryError && name === 'dax_query_operations' ? 'Query permission denied' : 'OK', data }) }],
        isError: queryError && name === 'dax_query_operations',
      };
    } else throw new Error(`Unexpected method ${body.method}`);
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }), { headers: { 'Content-Type': 'application/json' } });
  };
  return calls;
}

test('live INFO queries use the owner Fabric token and a verified, pinned MCP connection', async () => {
  const calls = server();
  const queries = new PowerBiQueries(scope);
  try {
    const [first, second] = await Promise.all([
      queries.execute('EVALUATE ROW("Tables", COUNTROWS(INFO.VIEW.TABLES()))'),
      queries.execute('EVALUATE ROW("Columns", COUNTROWS(INFO.VIEW.COLUMNS()))'),
    ]);
    assert.equal(first.rows[0].value, 13);
    assert.equal(second.executionTimeMs, 42);
    assert.equal(calls.filter((call) => call.name === 'connection_operations').length, 1);
    assert.equal(calls.filter((call) => call.name === 'dax_query_operations').length, 2);
    assert.ok(calls.every((call) => ['ConnectFabric', 'List', 'Execute'].includes(call.arguments.request.operation)));
  } finally { await queries.close(); }
});

test('refuses to query when a name-based connection resolves to a different semantic model GUID', async () => {
  const calls = server({ mismatch: true });
  const queries = new PowerBiQueries(scope);
  try {
    await assert.rejects(queries.execute('EVALUATE {1}'), /does not match the model URL/);
    assert.equal(calls.some((call) => call.name === 'dax_query_operations'), false);
  } finally { await queries.close(); }
});

test('a refused or malformed query is an error, never an empty success', async () => {
  for (const options of [{ queryError: true }, { malformed: true }]) {
    server(options);
    const queries = new PowerBiQueries(scope);
    try { await assert.rejects(queries.execute('EVALUATE {1}'), /permission denied|invalid query result/); }
    finally { await queries.close(); }
  }
});

test('rejects mutations before establishing a connection', async () => {
  const calls = server();
  const queries = new PowerBiQueries(scope);
  try {
    await assert.rejects(queries.execute('<Execute>Refresh</Execute>'), /read-only/);
    assert.equal(calls.length, 0);
  } finally { await queries.close(); }
});

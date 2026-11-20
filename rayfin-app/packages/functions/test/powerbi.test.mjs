import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { PowerBiQueries, readServiceCopilot } from '../dist/powerbi.js';

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });
const scope = {
  workspaceId: '00000000-0000-0000-0000-000000000001', modelId: '00000000-0000-0000-0000-000000000002',
  modelName: 'Test model', getWorkspaceName: async () => 'Test workspace', getToken: async () => 'test-owner-token',
};

function server({ mismatch = false, queryError = false, malformed = false, verified, verifiedRefused, hangExport = false } = {}) {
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
      if (name === 'model_operations') {
        if (hangExport) return new Promise(() => {});
        // The export is not wrapped like the other operations: it is the export itself, or a refusal with a message.
        const text = verifiedRefused ? JSON.stringify({ message: verifiedRefused, operation: request.operation }) : verified;
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text }], isError: !!verifiedRefused } }), { headers: { 'Content-Type': 'application/json' } });
      }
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

const EXPORT = JSON.stringify({
  contractVersion: 1, summary: { total: 1 },
  verifiedAnswers: [{ verifiedAnswerId: 'a1', daxQuery: 'EVALUATE ROW("x", [Revenue])', questions: ['What is revenue?'], status: 'translated', error: null, filters: [] }],
});

test('the verified answers are exported on the same pinned connection, for the reviewed model only, and read-only', async () => {
  const calls = server({ verified: EXPORT });
  const queries = new PowerBiQueries(scope);
  try {
    const service = await readServiceCopilot(queries, () => '2026-11-20T10:00:00.000Z');
    assert.deepEqual(service, { state: 'read', at: '2026-11-20T10:00:00.000Z', verifiedAnswers: [{ id: 'a1', questions: ['What is revenue?'], dax: 'EVALUATE ROW("x", [Revenue])', status: 'translated', filters: [] }] });
    assert.deepEqual(calls.map((call) => call.arguments.request.operation), ['ConnectFabric', 'List', 'ExportVerifiedAnswers']);
    assert.deepEqual(calls.at(-1).arguments.request, {
      operation: 'ExportVerifiedAnswers', connectionName: 'test-pinned-connection', exportVerifiedAnswersOptions: { workspaceId: scope.workspaceId, modelObjectId: scope.modelId },
    });
  } finally { await queries.close(); }
});

test('when Power BI cannot give the verified answers the model is not said to have none: the reason is kept and nothing fails', async () => {
  const cases = [
    [{ verifiedRefused: 'The Power BI MCP server is disabled for your tenant.' }, /disabled for your tenant/],
    [{ verified: 'not json' }, /not JSON/],
    [{ verified: '{"verifiedAnswers":"x"}' }, /unexpected form/],
    [{ verified: EXPORT, mismatch: true }, /does not match the model URL/],
  ];
  for (const [options, reason] of cases) {
    const calls = server(options);
    const queries = new PowerBiQueries(scope);
    try {
      const service = await readServiceCopilot(queries);
      assert.equal(service.state, 'unavailable', JSON.stringify(options));
      assert.deepEqual(service.verifiedAnswers, []);
      assert.match(service.reason, reason);
      assert.equal(calls.some((call) => call.name === 'model_operations'), !options.mismatch, 'a connection to another model is never asked');
    } finally { await queries.close(); }
  }
});

test('a Power BI that does not answer in time costs the wait that was allowed, and says so', async () => {
  server({ hangExport: true });
  const queries = new PowerBiQueries(scope);
  try {
    const started = Date.now();
    const service = await readServiceCopilot(queries, () => '2026-11-20T10:00:00.000Z', 300);
    assert.deepEqual([service.state, service.reason], ['unavailable', 'Power BI did not answer in time.']);
    assert.ok(Date.now() - started < 5000);
  } finally { await queries.close(); }
});

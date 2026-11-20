import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { PowerBiQueries, readServiceCopilot, readServiceCopilotAfterBlock } from '../dist/powerbi.js';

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

test('a connection that Power BI refused is not kept: the next call connects again instead of repeating the refusal', async () => {
  const calls = server();
  const inner = globalThis.fetch;
  let refusals = 1;
  globalThis.fetch = async (url, init) => {
    if (init.method === 'POST' && JSON.parse(init.body).method === 'initialize' && refusals-- > 0) {
      return new Response(JSON.stringify({ error: { code: -32002, message: 'Request is blocked by the upstream service until: 11/20/2026 8:20:58 PM (UTC)' }, jsonrpc: '2.0', id: 0 }), { status: 429 });
    }
    return inner(url, init);
  };
  const queries = new PowerBiQueries(scope);
  try {
    await assert.rejects(queries.execute('EVALUATE {1}'), /blocked by the upstream service/);
    const again = await queries.execute('EVALUATE {1}');
    assert.equal(again.rows[0].value, 13);
    assert.equal(calls.filter((call) => call.name === 'connection_operations').length, 1, 'one connection, made after the refusal');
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

test('a block that Power BI says ends soon is waited for with a new connection, and a longer one is left to the checks that need the answers', async () => {
  const now = () => '2026-11-20T20:19:00.000Z';
  const clock = () => Date.UTC(2026, 10, 20, 20, 19, 0);
  const blocked = (until) => new Error(`Streamable HTTP error: Error POSTing to endpoint: {"error":{"code":-32002,"message":"Request is blocked by the upstream service until: ${until} (UTC)","data":{"errorCode":"RequestBlocked"}}}`);
  const slept = [];
  const options = { waitUpToMs: 20_000, now, clock, sleep: async (ms) => { slept.push(ms); } };
  // Every try opens a connection of its own and closes it; the replies are the script of what Power BI says.
  const connections = (replies) => {
    const log = { opened: 0, closed: 0 };
    return { log, open: () => {
      log.opened += 1;
      const reply = replies.shift();
      return { exportVerifiedAnswers: async () => { if (reply instanceof Error) throw reply; return reply; }, close: async () => { log.closed += 1; } };
    } };
  };

  const soon = connections([blocked('11/20/2026 8:19:05 PM'), EXPORT]);
  const read = await readServiceCopilotAfterBlock(soon.open, options);
  assert.deepEqual([read.state, read.verifiedAnswers.length, slept, soon.log], ['read', 1, [6000], { opened: 2, closed: 2 }], 'five seconds and one more: then it asks again, on a new connection');

  slept.length = 0;
  const long = connections([blocked('11/20/2026 8:21:00 PM'), EXPORT]);
  const refused = await readServiceCopilotAfterBlock(long.open, options);
  assert.deepEqual([refused.state, slept, long.log], ['unavailable', [], { opened: 1, closed: 1 }], 'two minutes is not waited for: the step that needs the answers asks later');
  assert.match(refused.reason, /blocked by the upstream service until: 11\/20\/2026 8:21:00 PM/);

  const other = connections([new Error('The Power BI MCP server is disabled for your tenant.'), EXPORT]);
  assert.equal((await readServiceCopilotAfterBlock(other.open, options)).state, 'unavailable');
  assert.equal(other.log.opened, 1, 'a refusal that is not a block is not tried again');

  const again = connections([blocked('11/20/2026 8:19:04 PM'), blocked('11/20/2026 8:19:05 PM'), EXPORT]);
  slept.length = 0;
  assert.equal((await readServiceCopilotAfterBlock(again.open, options)).state, 'unavailable');
  assert.equal(again.log.opened, 2, 'one more try, not a loop');

  // A refusal that is already known: Power BI is not asked while its block lasts.
  const earlier = (until) => blocked(until).message;
  slept.length = 0;
  const near = connections([EXPORT]);
  const waited = await readServiceCopilotAfterBlock(near.open, { ...options, earlier: earlier('11/20/2026 8:19:10 PM') });
  assert.deepEqual([waited.state, slept, near.log.opened], ['read', [11_000], 1], 'it waits for the end of the block, then asks once');
  slept.length = 0;
  const far = connections([EXPORT]);
  const kept = await readServiceCopilotAfterBlock(far.open, { ...options, earlier: earlier('11/20/2026 8:21:00 PM') });
  assert.deepEqual([kept.state, slept, far.log.opened], ['unavailable', [], 0], 'a long block is not asked about at all');
  assert.match(kept.reason, /blocked by the upstream service until: 11\/20\/2026 8:21:00 PM/);
  const over = connections([EXPORT]);
  assert.equal((await readServiceCopilotAfterBlock(over.open, { ...options, earlier: earlier('11/20/2026 8:18:00 PM') })).state, 'read', 'a block that is over is no block');
  assert.deepEqual(slept, [], 'and nothing is waited for');
});

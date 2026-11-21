import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { PowerBiQueries, mcpBlock, readServiceCopilot, readServiceCopilotAfterBlock } from '../dist/powerbi.js';
import { blockedUntil } from '../dist/serviceCopilot.js';

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; mcpBlock.forget(); });
const scope = {
  workspaceId: '00000000-0000-0000-0000-000000000001', modelId: '00000000-0000-0000-0000-000000000002',
  modelName: 'Test model', getWorkspaceName: async () => 'Test workspace', getToken: async () => 'test-owner-token',
};

function server({ mismatch = false, queryError = false, queryMessage = 'Query permission denied', malformed = false, verified, verifiedRefused, hangExport = false, token = 'test-owner-token' } = {}) {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    assert.equal(String(url), 'https://api.fabric.microsoft.com/v1/mcp/powerbi/authoring');
    assert.equal(new Headers(init.headers).get('authorization'), `Bearer ${token}`);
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
        content: [{ type: 'text', text: JSON.stringify({ message: queryError && name === 'dax_query_operations' ? queryMessage : 'OK', data }) }],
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
  const calls = server({ verified: '{"contractVersion":1,"summary":{"total":0},"verifiedAnswers":[]}' });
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
    // The verified answers can only be read through the MCP endpoint, so they show the refusal and the new connection (queries go to the REST API while a block is remembered).
    await assert.rejects(queries.exportVerifiedAnswers(), /blocked by the upstream service/);
    const again = await queries.exportVerifiedAnswers();
    assert.match(again, /verifiedAnswers/);
    assert.equal(calls.filter((call) => call.name === 'connection_operations').length, 1, 'one connection, made after the refusal');
  } finally { await queries.close(); }
});

// ---- Power BI blocks the MCP endpoint: the queries go to the REST API ----

const MCP_ENDPOINT = 'https://api.fabric.microsoft.com/v1/mcp/powerbi/authoring';
const REST_ENDPOINT = `https://api.powerbi.com/v1.0/myorg/groups/${scope.workspaceId}/datasets/${scope.modelId}/executeQueries`;
const restRows = (rows) => new Response(JSON.stringify({ results: [{ tables: [{ rows }] }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });

/** The MCP endpoint refuses every request with Power BI's block; the REST API answers with what `rest` says (a function that makes a new Response each time). */
function blockedMcp(rest) {
  const calls = { mcp: 0, rest: [], tokens: [] };
  globalThis.fetch = async (url, init) => {
    if (String(url) === MCP_ENDPOINT) {
      calls.mcp += 1;
      return new Response(JSON.stringify({ error: { code: -32002, message: 'Request is blocked by the upstream service until: 11/21/2026 1:19:05 PM (UTC)', data: { errorCode: 'RequestBlocked' } }, jsonrpc: '2.0', id: 0 }), { status: 429 });
    }
    assert.equal(String(url), REST_ENDPOINT, 'the REST API is asked by the ids of the model');
    calls.tokens.push(new Headers(init.headers).get('authorization'));
    calls.rest.push(JSON.parse(init.body));
    return rest(init);
  };
  return calls;
}

test('while Power BI blocks the MCP endpoint the queries go to the REST API, and the endpoint is left alone until the memory of the block ends', async () => {
  const calls = blockedMcp(() => restRows([{ '[Total]': 1500 }, { '[Total]': 7 }]));
  const queries = new PowerBiQueries(scope);
  try {
    const first = await queries.execute('EVALUATE ROW("Total", [Total Sales])', 1);
    assert.deepEqual([first.rowCount, first.rows, first.isTruncated], [2, [{ '[Total]': 1500 }], true], 'the result has the shape that the MCP server gives it, cut to the rows that were asked for');
    assert.deepEqual(calls.rest, [{ queries: [{ query: 'EVALUATE ROW("Total", [Total Sales])' }], serializerSettings: { includeNulls: true } }]);
    assert.deepEqual(calls.tokens, ['Bearer test-owner-token'], 'as the signed-in person');
    assert.ok(calls.mcp >= 1 && mcpBlock.active(), 'the block was met once and is remembered');
    const asked = calls.mcp;

    const second = await queries.execute('EVALUATE {1}');
    assert.equal(second.rowCount, 2);
    assert.equal(calls.mcp, asked, 'the endpoint is not asked again while the block is remembered: a request during a block may only prolong it');
    assert.equal(calls.rest.length, 2);

    mcpBlock.forget();
    await queries.execute('EVALUATE {1}');
    assert.ok(calls.mcp > asked, 'when the memory is over, the endpoint is asked once more');
    assert.equal(mcpBlock.active(), true, 'and it is blocked again, which is remembered again');
  } finally { await queries.close(); }
});

test('a block belongs to the person it was given to: the queries of someone else still go to the MCP endpoint', async () => {
  const tokenOf = (oid) => `e30.${Buffer.from(JSON.stringify({ oid })).toString('base64url')}.c2ln`;
  const blocked = tokenOf('00000000-0000-4000-8000-00000000000a');
  const other = tokenOf('00000000-0000-4000-8000-00000000000b');
  server({ token: other });
  const stand = globalThis.fetch;
  const seen = { refused: 0, rest: [] };
  globalThis.fetch = async (url, init) => {
    const bearer = new Headers(init.headers).get('authorization');
    if (String(url) === REST_ENDPOINT) { seen.rest.push(bearer); return restRows([{ '[Total]': 1 }]); }
    if (bearer === `Bearer ${blocked}`) {
      seen.refused += 1;
      return new Response(JSON.stringify({ error: { code: -32002, message: 'Request is blocked by the upstream service until: 11/21/2026 1:19:05 PM (UTC)' }, jsonrpc: '2.0', id: 0 }), { status: 429 });
    }
    return stand(url, init);
  };
  const as = (token) => new PowerBiQueries({ ...scope, getToken: async () => token });
  const [first, second] = [as(blocked), as(other)];
  try {
    assert.equal((await first.execute('EVALUATE {1}')).rows[0]['[Total]'], 1, 'the one who was blocked is answered by the REST API');
    assert.deepEqual(seen.rest, [`Bearer ${blocked}`]);
    assert.equal((await second.execute('EVALUATE {1}')).rows[0].value, 13, 'someone else is answered by the MCP server, as before');
    assert.deepEqual(seen.rest, [`Bearer ${blocked}`], 'and not by the REST API');
    const refused = seen.refused;
    await as(blocked).execute('EVALUATE {1}');
    assert.equal(seen.refused, refused, 'the one who was blocked is not asked of the MCP endpoint again, through another connection either');
  } finally { await Promise.all([first.close(), second.close()]); }
});

test('the REST API says what a query did in the words the rest of the app reads: the engine, a block, a capacity over its limits, and the rest', async () => {
  const engine = JSON.stringify({ error: { code: 'DatasetExecuteQueriesError', 'pbi.error': { code: 'DatasetExecuteQueriesError', details: [
    { code: 'DetailsMessage', detail: { type: 1, value: "Query (1, 19) The value for 'No Such Measure' cannot be determined." } }, { code: 'AnalysisServicesErrorCode', detail: { type: 1, value: '-1056' } },
  ] } } });
  const capacity = JSON.stringify({ error: { 'pbi.error': { details: [{ detail: { value: "Unable to complete the action because your organization's Fabric compute capacity has exceeded its limits. Try again later." } }] } } });
  const noReason = JSON.stringify({ error: { code: 'DatasetExecuteQueriesError', 'pbi.error': { code: 'DatasetExecuteQueriesError', details: [
    { code: 'DetailsMessage', detail: { type: 1, value: 'Failed to execute the DAX query.' } }, { code: 'AnalysisServicesErrorCode', detail: { type: 1, value: '3239575574' } },
  ] } } });
  const cases = [
    [() => new Response(engine, { status: 400 }), /^Power BI MCP: DAX query execution failed: Query \(1, 19\) The value for 'No Such Measure' cannot be determined\.$/],
    [() => new Response(noReason, { status: 400 }), /^Power BI MCP: DAX query execution failed: Failed to execute the DAX query\. \(the REST query API gave no reason: it does not run the raw INFO functions.*only INFO\.VIEW\.\* and ordinary queries\)$/],
    [() => new Response('{}', { status: 429, headers: { 'Retry-After': '90' } }), /^Request is blocked by the upstream service until: \d{1,2}\/\d{1,2}\/\d{4} \d{1,2}:\d{2}:\d{2} (AM|PM) \(UTC\)$/],
    [() => new Response(capacity, { status: 429 }), /Fabric capacity is over its limits/],
    [() => new Response(capacity, { status: 400 }), /Fabric capacity is over its limits/],
    [() => new Response('', { status: 401 }), /not accept the sign-in.*HTTP 401/],
    [() => new Response('', { status: 403 }), /Build permission/],
    [() => new Response('', { status: 404 }), /could not find this model/],
    [() => new Response('', { status: 503 }), /^Power BI service error \(HTTP 503\)\.$/],
    [() => new Response('{"results":[{"error":{"code":"DAX","message":"Boom"}}]}', { status: 200 }), /^Power BI MCP: DAX query execution failed: Boom$/],
    [() => new Response('not json', { status: 200 }), /invalid query result/],
    [() => new Response('{"results":[{"tables":[]}]}', { status: 200 }), /invalid query result/],
  ];
  for (const [answer, expected] of cases) {
    blockedMcp(answer);
    const queries = new PowerBiQueries(scope);
    try { await assert.rejects(queries.execute('EVALUATE {1}'), (error) => { assert.match(error.message, expected); return true; }); }
    finally { await queries.close(); mcpBlock.forget(); }
  }
  // A block that the REST API announces is worded so that the pause before a second try and the stop of a run read it, with the time it gives.
  blockedMcp(() => new Response('{}', { status: 429, headers: { 'Retry-After': '90' } }));
  const queries = new PowerBiQueries(scope);
  try {
    const error = await queries.execute('EVALUATE {1}').catch((failure) => failure);
    const wait = blockedUntil(error.message) - Date.now();
    assert.ok(wait > 80_000 && wait <= 90_000, `the time of Power BI's Retry-After (${wait} ms)`);
  } finally { await queries.close(); }
});

test('a query that the REST API does not answer in time is a timeout of the query service, whether the answer or its body is late, and one that the caller gave up on is left as that', async () => {
  const hangs = (init) => new Promise((_, reject) => { init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }); });
  // The block is remembered first, so that only the REST API is asked and the wait that is tested is the REST API's.
  const late = new PowerBiQueries({ ...scope, restTimeoutMs: 30 });
  const bodyLate = new PowerBiQueries({ ...scope, restTimeoutMs: 30 });
  const giving = new PowerBiQueries(scope);
  try {
    mcpBlock.remember();
    blockedMcp(hangs);
    await assert.rejects(late.execute('EVALUATE {1}'), (error) => error.message === 'Request timed out after 30ms');

    // The answer begins and its body never ends: the same timeout.
    blockedMcp((init) => new Response(new ReadableStream({ start(controller) { init.signal.addEventListener('abort', () => controller.error(init.signal.reason), { once: true }); } }), { status: 200 }));
    await assert.rejects(bodyLate.execute('EVALUATE {1}'), (error) => error.message === 'Request timed out after 30ms');

    // The caller's own signal is the caller's: its reason is not turned into a timeout of the service.
    blockedMcp(hangs);
    await assert.rejects(giving.execute('EVALUATE {1}', 10, AbortSignal.timeout(40)), (error) => error.name === 'TimeoutError' && !/Request timed out/.test(error.message));
  } finally { await Promise.all([late.close(), bodyLate.close(), giving.close()]); }
});

test('a result that the REST API began to send and did not finish is a lost connection, not an empty or an invalid result; a refusal is read by its status whatever its body', async () => {
  const cutShort = (status) => new Response(new ReadableStream({ start(controller) { controller.error(new TypeError('terminated')); } }), { status });
  const cases = [
    [() => cutShort(200), 'Power BI service error (the connection ended before the result was read).'],
    [() => cutShort(500), 'Power BI service error (HTTP 500).'],
    [() => cutShort(429), (message) => /^Request is blocked by the upstream service until: /.test(message)],
  ];
  for (const [answer, expected] of cases) {
    blockedMcp(answer);
    const queries = new PowerBiQueries(scope);
    try {
      await assert.rejects(queries.execute('EVALUATE {1}'), (error) => {
        if (typeof expected === 'string') assert.equal(error.message, expected); else assert.ok(expected(error.message), error.message);
        return true;
      });
    } finally { await queries.close(); mcpBlock.forget(); }
  }
});

test('a block is remembered for ten minutes, for the person who met it, and forgotten after that; a block without a Retry-After is worded as two minutes', async () => {
  const now = Date.parse('2026-11-21T13:00:00Z');
  const person = '00000000-0000-4000-8000-00000000000a';
  assert.equal(mcpBlock.any(now), false, 'nobody is known to be blocked, so a query does not even read whose token it holds');
  mcpBlock.remember(person, now);
  assert.deepEqual([mcpBlock.any(now), mcpBlock.active(person, now), mcpBlock.active('00000000-0000-4000-8000-00000000000b', now)], [true, true, false]);
  assert.equal(mcpBlock.active(person, now + 10 * 60_000 - 1), true);
  assert.equal(mcpBlock.active(person, now + 10 * 60_000), false, 'the memory ends after ten minutes');
  assert.equal(mcpBlock.any(now + 10 * 60_000), false, 'and what ended is dropped');

  blockedMcp(() => new Response('{}', { status: 429 }));
  const queries = new PowerBiQueries(scope);
  try {
    const error = await queries.execute('EVALUATE {1}').catch((failure) => failure);
    const wait = blockedUntil(error.message) - Date.now();
    assert.ok(wait > 100_000 && wait <= 120_000, `two minutes, as Power BI words its own block (${wait} ms)`);
  } finally { await queries.close(); }
});

test('while nobody is blocked a query goes the way it always went: the token is read once, for the connection, and the REST API is not asked', async () => {
  const calls = server();
  let tokens = 0;
  const queries = new PowerBiQueries({ ...scope, getToken: async () => { tokens += 1; return 'test-owner-token'; } });
  try {
    await queries.execute('EVALUATE {1}');
    await queries.execute('EVALUATE {2}');
    assert.equal(tokens, 1, 'by the connection, and by nothing else');
    assert.equal(calls.filter((call) => call.name === 'dax_query_operations').length, 2);
  } finally { await queries.close(); }
});

test('what the MCP server says about a query is final: the REST API is not asked, even when the answer names a column called RequestBlocked', async () => {
  for (const queryMessage of ['Query permission denied', "Function 'SUM' cannot work with values of type String on column 'RequestBlocked' in table 'Sales'."]) {
    server({ queryError: true, queryMessage });
    const queries = new PowerBiQueries(scope);
    try {
      // The stand-in of the MCP server fails any request to another address, so a call to the REST API would not give this error.
      await assert.rejects(queries.execute('EVALUATE {1}'), (error) => error.message.startsWith('Power BI MCP: ') && error.message.includes(queryMessage.slice(0, 20)));
      assert.equal(mcpBlock.active(), false, 'and no block is remembered');
    } finally { await queries.close(); }
  }
});

test('the verified answers are still asked of the MCP endpoint while its block is remembered, and say that they could not be read', async () => {
  const calls = blockedMcp(() => restRows([]));
  mcpBlock.remember();
  const queries = new PowerBiQueries(scope);
  try {
    const service = await readServiceCopilot(queries, () => '2026-11-21T13:00:00.000Z');
    assert.equal(service.state, 'unavailable');
    assert.match(service.reason, /blocked by the upstream service/);
    assert.ok(calls.mcp >= 1, 'only the MCP endpoint can export them');
    assert.equal(calls.rest.length, 0);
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

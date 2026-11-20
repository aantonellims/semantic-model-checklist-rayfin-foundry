import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { AGENT_NAMES, existingAgents, foundryClient, runAgent, validateProjectEndpoint } from '../dist/foundry.js';
import { withinDeadline } from '../dist/deadline.js';
import { publicError } from '../dist/errors.js';

const originalFetch = globalThis.fetch;
const client = { endpoint: 'https://test.services.ai.azure.com/api/projects/test', getToken: async () => 'test-token' };
const reply = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers });
const completed = (output = [], rest = {}) => ({ id: 'response-id', status: 'completed', output, ...rest });
const tool = (name, args, call_id = 'call-1') => ({ type: 'function_call', name, arguments: JSON.stringify(args), call_id });
beforeEach(() => { globalThis.fetch = async () => { throw new Error('Unexpected request'); }; });
afterEach(() => { globalThis.fetch = originalFetch; });

test('only accepts genuine Foundry project endpoints', () => {
  assert.equal(validateProjectEndpoint(`${client.endpoint}/`), client.endpoint);
  for (const endpoint of ['http://test.services.ai.azure.com/api/projects/test', `${client.endpoint}?redirect=elsewhere`, 'https://example.com/api/projects/test', `${client.endpoint}/../../other`]) {
    assert.throws(() => validateProjectEndpoint(endpoint));
  }
});

test('function calls keep the agent and response chain and can finish without a redundant final round', async () => {
  const requests = [];
  let recorded = false;
  globalThis.fetch = async (_url, init) => {
    requests.push(JSON.parse(init.body));
    return reply(completed([tool('record', { item_id: 'i01' })]));
  };
  const result = await runAgent(client, {
    agent: AGENT_NAMES.model, input: 'Check i01', timeoutMs: 1000,
    tools: { record: async (args, signal) => { signal.throwIfAborted(); recorded = args.item_id === 'i01'; return 'recorded'; } },
    stopWhen: () => recorded,
  });
  assert.equal(result.rounds, 1);
  assert.deepEqual(result.toolCalls, ['record']);
  assert.equal(requests[0].agent_reference.name, AGENT_NAMES.model);
  assert.equal('tools' in requests[0], false);
});

test('returns tool failures to the agent and continues using previous_response_id', async (t) => {
  t.mock.method(console, 'error', () => {});
  const requests = [];
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    requests.push(body);
    return reply(requests.length === 1
      ? completed([tool('read', { path: 'missing' })])
      : completed([{ type: 'message', content: [{ type: 'output_text', text: 'Unavailable, explicitly reported.' }] }]));
  };
  const result = await runAgent(client, {
    agent: AGENT_NAMES.model, input: 'Review', timeoutMs: 1000,
    tools: { read: async () => { throw new Error('File not found'); } },
  });
  assert.equal(result.text, 'Unavailable, explicitly reported.');
  assert.equal(requests[1].previous_response_id, 'response-id');
  assert.match(requests[1].input[0].output, /Tool error: File not found/);
});

test('rejects failed, incomplete, malformed and empty protocol responses', async () => {
  for (const response of [{}, [], { id: 'id', status: 'incomplete', output: [] }, { id: 'id', status: 'failed', output: [] }, { id: 'id', status: 'completed' }]) {
    globalThis.fetch = async () => reply(response);
    await assert.rejects(runAgent(client, { agent: AGENT_NAMES.summary, input: 'Summary', timeoutMs: 1000 }));
  }
});

test('enforces a deadline even when token acquisition never settles', async () => {
  const started = Date.now();
  await assert.rejects(runAgent({ ...client, getToken: () => new Promise(() => {}) }, {
    agent: AGENT_NAMES.model, input: 'Review', timeoutMs: 20,
  }), /timed out/);
  assert.ok(Date.now() - started < 1000);
});

test('enforces a deadline even when a tool ignores its abort signal', async () => {
  let signal;
  globalThis.fetch = async () => reply(completed([tool('hang', {})]));
  await assert.rejects(runAgent(client, {
    agent: AGENT_NAMES.model, input: 'Review', timeoutMs: 20,
    tools: { hang: async (_args, providedSignal) => { signal = providedSignal; return await new Promise(() => {}); } },
  }), /timed out/);
  assert.equal(signal.aborted, true);
});

test('honors Retry-After and does not retry beyond the step deadline', async () => {
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return reply({ error: { message: 'Rate limited' } }, 429, { 'retry-after': '120' });
  };
  await assert.rejects(runAgent(client, { agent: AGENT_NAMES.model, input: 'Review', timeoutMs: 1000 }), /temporarily unavailable.*429/);
  assert.equal(calls, 1);
});

test('retries a transient response but never retries a permanent authorization failure', async () => {
  let calls = 0;
  globalThis.fetch = async () => ++calls === 1 ? reply({}, 503, { 'retry-after': '0' }) : reply(completed([]));
  await runAgent(client, { agent: AGENT_NAMES.model, input: 'Review', timeoutMs: 5000 });
  assert.equal(calls, 2);
  calls = 0;
  globalThis.fetch = async () => { calls++; return reply({ error: { message: 'Forbidden' } }, 403); };
  await assert.rejects(runAgent(client, { agent: AGENT_NAMES.model, input: 'Review', timeoutMs: 5000 }), /Forbidden/);
  assert.equal(calls, 1);
});

test('one shared service-principal token request serves concurrent calls and secret rotation invalidates it', async () => {
  const secrets = {
    FOUNDRY_PROJECT_ENDPOINT: client.endpoint, FOUNDRY_TENANT_ID: 'test-tenant',
    FOUNDRY_CLIENT_ID: 'rotation-test', FOUNDRY_CLIENT_SECRET: 'first-test-secret',
  };
  let requests = 0;
  globalThis.fetch = async () => reply({ access_token: `token-${++requests}`, expires_in: 3600 });
  const service = foundryClient({ Secrets: secrets });
  assert.deepEqual(await Promise.all([service.getToken(), service.getToken(), service.getToken()]), ['token-1', 'token-1', 'token-1']);
  assert.equal(requests, 1);
  const rotated = foundryClient({ Secrets: { ...secrets, FOUNDRY_CLIENT_SECRET: 'second-test-secret' } });
  assert.equal(await rotated.getToken(), 'token-2');
});

test('configuration and malformed agent-list failures remain actionable', async () => {
  assert.throws(() => foundryClient({ Secrets: {} }), /FOUNDRY_PROJECT_ENDPOINT.*missing/);
  globalThis.fetch = async () => reply({});
  await assert.rejects(existingAgents(client), /invalid agent list/);
  globalThis.fetch = async () => reply({ data: Object.values(AGENT_NAMES).map((name) => ({ name })) });
  assert.deepEqual(await existingAgents(client), Object.values(AGENT_NAMES));
});

test('errors redact credentials, and finished operations clear their deadline timers', async () => {
  const redacted = publicError(new Error('Bearer secret-token client_secret=password123 access_token=another'));
  assert.ok(!redacted.includes('secret-token') && !redacted.includes('password123') && !redacted.includes('=another'));
  assert.equal(await withinDeadline(1000, async () => 'finished'), 'finished');
});

test('a paused or unreachable capacity is explained in plain words, and other errors are left alone', () => {
  const fabric = 'getDefinition failed: {"errorCode":"UnknownError","message":"Dataset Workload failed to export the dataset with dataset id fa000003-0000-4000-8000-00000000e004. Premium capacity connection health issue","isRetriable":false}';
  for (const text of [fabric, 'CapacityNotActive: the request cannot be processed', 'The capacity is paused.', 'Workspace capacity suspended by the administrator']) {
    const friendly = publicError(new Error(text));
    assert.match(friendly, /capacity that hosts this model is paused or not reachable/);
    assert.ok(!friendly.includes('fa000003') && !friendly.includes('{'), 'no ids or raw JSON reach the user');
  }
  for (const text of ['getDefinition failed (404). Reading the definition requires Read+Write permission.', 'Fabric is throttling requests. Wait a moment and try again.', 'The capacity unit limit was reached on the shared tier.']) {
    assert.equal(publicError(new Error(text)), text);
  }
});

test('a request that got no answer at all is explained, instead of "fetch failed", and a message that only mentions it is left alone', () => {
  for (const text of ['fetch failed', 'TypeError: fetch failed', ' fetch failed ']) {
    assert.match(publicError(new TypeError(text)), /^The connection to a service dropped before it answered, usually for a moment\. Nothing that was saved is lost: run the step again\.$/);
  }
  assert.equal(publicError(new Error('Power BI MCP: DAX query execution failed: fetch failed')), 'Power BI MCP: DAX query execution failed: fetch failed');
});

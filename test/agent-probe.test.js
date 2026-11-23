import test from 'node:test';
import assert from 'node:assert/strict';
import { modelRefused, probeAgent } from '../scripts/lib/agent-probe.mjs';

const ENDPOINT = 'https://account.services.ai.azure.com/api/projects/project/';
const reply = (body, status = 200) => ({ ok: status < 400, status, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) });
// A clock that moves one second at every look, and waits that do not wait.
const clock = () => { let t = 0; return { now: () => (t += 1000), sleep: async () => {} }; };

test('the words of a model that refuses what the agents send are told from every other failure', () => {
  assert.equal(modelRefused("400 Unsupported parameter: 'reasoning.effort' is not supported with this model."), true);
  assert.equal(modelRefused("The parameter 'temperature' is not supported with this model."), true);
  assert.equal(modelRefused('HTTP 403: the caller has no access'), false);
  assert.equal(modelRefused('429 Too many requests: rate_limit_exceeded'), false);
  assert.equal(modelRefused('No answer within 120 seconds.'), false);
  assert.equal(modelRefused(undefined), false);
});

test('a probe opens a conversation, asks in the background, polls, and says that the agent answered', async () => {
  const calls = [];
  const send = async (url, init) => {
    calls.push([init.method, String(url).replace(ENDPOINT.replace(/\/$/, ''), ''), init.body && JSON.parse(init.body)]);
    assert.equal(init.headers.Authorization, 'Bearer token');
    if (String(url).includes('/conversations?')) return reply({ id: 'conv_1' });
    if (init.method === 'POST') return reply({ id: 'resp_1', status: 'in_progress' });
    return reply({ id: 'resp_1', status: calls.filter((call) => call[0] === 'GET').length < 2 ? 'in_progress' : 'completed' });
  };
  const result = await probeAgent({ endpoint: ENDPOINT, agent: 'smc native/agent', token: 'token', fetch: send, ...clock() });
  assert.deepEqual(result, { ok: true, status: 'completed' });
  assert.deepEqual(calls.map((call) => call[0]), ['POST', 'POST', 'GET', 'GET']);
  assert.match(calls[0][1], /^\/agents\/smc%20native%2Fagent\/endpoint\/protocols\/openai\/conversations\?api-version=v1$/);
  assert.deepEqual(calls[1][2], { conversation: 'conv_1', store: true, background: true, input: 'Reply with the single word OK.' });
});

test('a response that fails says why, and so does a request that is refused', async () => {
  const failed = await probeAgent({
    endpoint: ENDPOINT, agent: 'a', token: 'token', ...clock(),
    fetch: async (url, init) => (String(url).includes('/conversations?') ? reply({ id: 'c' }) : init.method === 'POST' ? reply({ id: 'r', status: 'queued' }) : reply({ id: 'r', status: 'failed', error: { message: "400 Unsupported parameter: 'reasoning.effort' is not supported with this model." } })),
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.status, 'failed');
  assert.equal(modelRefused(failed.message), true);
  const refused = await probeAgent({ endpoint: ENDPOINT, agent: 'a', token: 'token', fetch: async () => reply({ error: { message: 'The caller has no access.' } }, 403), ...clock() });
  assert.deepEqual(refused, { ok: false, message: 'HTTP 403: The caller has no access.' });
  assert.equal(modelRefused(refused.message), false);
});

test('a probe that gets no answer in time, or cannot be made, says so and never throws', async () => {
  const slow = await probeAgent({
    endpoint: ENDPOINT, agent: 'a', token: 'token', timeoutMs: 10_000, ...clock(),
    fetch: async (url, init) => (String(url).includes('/conversations?') ? reply({ id: 'c' }) : init.method === 'POST' ? reply({ id: 'r', status: 'queued' }) : reply({ id: 'r', status: 'in_progress' })),
  });
  assert.deepEqual(slow, { ok: false, status: 'in_progress', message: 'No answer within 10 seconds.' });
  const broken = await probeAgent({ endpoint: ENDPOINT, agent: 'a', token: 'token', fetch: async () => { throw new Error('socket hang up'); }, ...clock() });
  assert.deepEqual(broken, { ok: false, message: 'socket hang up' });
  const noConversation = await probeAgent({ endpoint: ENDPOINT, agent: 'a', token: 'token', fetch: async () => reply({}), ...clock() });
  assert.equal(noConversation.ok, false);
  assert.match(noConversation.message, /no conversation/);
});

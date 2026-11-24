import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { addUsage, describeUsage, noUsage, readUsage, usageOf } from '../dist/usage.js';
import { runAgent, AGENT_NAMES } from '../dist/foundry.js';

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });
const client = { endpoint: 'https://test.services.ai.azure.com/api/projects/test', runtime: 'copilot', getToken: async () => 'test-token' };
const message = { type: 'message', content: [{ type: 'output_text', text: 'Finished.' }] };
const tokens = (input, cached, output, reasoning) => ({ input_tokens: input, input_tokens_details: { cached_tokens: cached }, output_tokens: output, output_tokens_details: { reasoning_tokens: reasoning } });
const reply = (body) => new Response(JSON.stringify(body));

test('the tokens Foundry reports on a response are read as they are, never more cached than read and never more reasoning than written', () => {
  assert.deepEqual(usageOf({ usage: tokens(95_103, 61_645, 2_022, 705) }), { responses: 1, input: 95_103, cached: 61_645, output: 2_022, reasoning: 705 });
  assert.deepEqual(usageOf({ usage: tokens(100, 400, 10, 90) }), { responses: 1, input: 100, cached: 100, output: 10, reasoning: 10 });
  assert.deepEqual(usageOf({ usage: { input_tokens: 7, output_tokens: 3 } }), { responses: 1, input: 7, cached: 0, output: 3, reasoning: 0 });
  assert.equal(usageOf({}), undefined);
  assert.equal(usageOf({ usage: null }), undefined);
  assert.equal(usageOf({ usage: tokens(0, 0, 0, 0) }), undefined);
  assert.equal(usageOf({ usage: { input_tokens: 'many', output_tokens: -4 } }), undefined, 'a count that is not a number says nothing');
});

test('usages are added in place, and a step answer that carries none or something odd reads as none', () => {
  const total = noUsage();
  assert.equal(addUsage(total, { responses: 1, input: 10, cached: 4, output: 2, reasoning: 1 }), total);
  addUsage(total, { responses: 2, input: 5, cached: 5, output: 1, reasoning: 0 });
  addUsage(total, undefined);
  addUsage(total, { input: Number.NaN, output: 'x' });
  assert.deepEqual(total, { responses: 3, input: 15, cached: 9, output: 3, reasoning: 1 });
  assert.deepEqual(readUsage({ responses: 2, input: 100, cached: 40, output: 9, reasoning: 3 }), { responses: 2, input: 100, cached: 40, output: 9, reasoning: 3 });
  assert.equal(readUsage(undefined), undefined);
  assert.equal(readUsage('text'), undefined);
  assert.equal(readUsage({ responses: 1 }), undefined);
});

test('a usage is described in one line that a person can read', () => {
  assert.equal(describeUsage({ responses: 3, input: 95_103, cached: 61_645, output: 2_022, reasoning: 705 }), '95,103 input tokens (61,645 from the cache, 65 %), 2,022 output, 3 responses');
  assert.equal(describeUsage({ responses: 1, input: 0, cached: 0, output: 5, reasoning: 0 }), '0 input tokens, 5 output, 1 response');
});

test('a run adds up the tokens of its completed responses, tells each one as it arrives, and a run that reports none has none', async () => {
  let responses = 0;
  globalThis.fetch = async (url) => {
    if (String(url).includes('/conversations?')) return reply({ id: 'conversation' });
    responses++;
    return reply({
      id: `response-${responses}`, status: 'completed', usage: tokens(responses === 1 ? 1_000 : 1_400, responses === 1 ? 0 : 900, 50, 20),
      output: responses === 1 ? [{ type: 'function_call', name: 'record', call_id: 'a', arguments: '{}' }] : [message],
    });
  };
  const told = [];
  const result = await runAgent(client, { agent: AGENT_NAMES.model, input: 'Review', timeoutMs: 5_000, tools: { record: async () => 'Saved' }, onUsage: (used) => told.push(used) });
  assert.deepEqual(result.usage, { responses: 2, input: 2_400, cached: 900, output: 100, reasoning: 40 });
  assert.deepEqual(told.map((used) => used.input), [1_000, 1_400]);
  responses = 0;
  globalThis.fetch = async (url) => (String(url).includes('/conversations?') ? reply({ id: 'conversation' }) : reply({ id: 'response', status: 'completed', output: [message] }));
  const none = await runAgent(client, { agent: AGENT_NAMES.model, input: 'Review', timeoutMs: 5_000 });
  assert.equal('usage' in none, false, 'nothing is reported when Foundry reports nothing');
});

test('a run that fails after a response still told what that response used, and a failing listener cannot fail the run', async () => {
  let responses = 0;
  globalThis.fetch = async (url) => {
    if (String(url).includes('/conversations?')) return reply({ id: 'conversation' });
    responses++;
    if (responses === 1) return reply({ id: 'response-1', status: 'completed', usage: tokens(800, 0, 20, 5), output: [{ type: 'function_call', name: 'record', call_id: 'a', arguments: '{}' }] });
    return reply({ id: 'response-2', status: 'failed', error: { code: 'server_error', message: 'The model is not available.' } });
  };
  const told = [];
  await assert.rejects(runAgent(client, {
    agent: AGENT_NAMES.model, input: 'Review', timeoutMs: 5_000, tools: { record: async () => 'Saved' },
    onUsage: (used) => { told.push(used); throw new Error('a listener that breaks'); },
  }), /The model is not available/);
  assert.deepEqual(told, [{ responses: 1, input: 800, cached: 0, output: 20, reasoning: 5 }]);
});

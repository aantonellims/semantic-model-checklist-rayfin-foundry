import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { runAgent, nativeMcpApproval, existingAgents, pollWait, AGENT_NAMES } from '../dist/foundry.js';

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });
const client = { endpoint: 'https://test.services.ai.azure.com/api/projects/test', runtime: 'copilot', getToken: async () => 'test-token' };
const reply = (body) => new Response(JSON.stringify(body));
const complete = (output) => ({ id: 'response', status: 'completed', output });
const message = { type: 'message', content: [{ type: 'output_text', text: 'Finished.' }] };

test('a response that is still running is looked at again soon at first, and at most every two seconds after that', () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 40].map(pollWait), [500, 750, 1000, 1250, 1500, 1750, 2000, 2000]);
  assert.ok(pollWait(0) < 1_500, 'the first look comes sooner than the 1.5 s it used to wait');
  assert.ok(pollWait(1_000) <= 2_000, 'a long turn never goes longer than two seconds without a look');
});

test('native harness requests use an explicit isolated conversation and never previous_response_id or agent_reference', async () => {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url: String(url), body, headers: new Headers(init.headers) });
    if (String(url).includes('/conversations?')) return reply({ id: `conversation-${calls.length}` });
    return reply(complete([message]));
  };
  const first = await runAgent(client, { agent: AGENT_NAMES.model, input: 'First review', timeoutMs: 1000 });
  const second = await runAgent(client, { agent: AGENT_NAMES.model, input: 'Second review', timeoutMs: 1000 });
  assert.notEqual(first.conversationId, second.conversationId);
  const requests = calls.filter((call) => call.url.includes('/responses?'));
  assert.equal(requests.length, 2);
  for (const request of requests) {
    assert.ok(request.url.includes(`/agents/${AGENT_NAMES.model}/endpoint/protocols/openai/responses?api-version=v1`));
    assert.equal(request.headers.get('Foundry-Features'), 'MicrosoftCopilot=V1Preview');
    assert.equal(typeof request.body.conversation, 'string');
    assert.equal('previous_response_id' in request.body, false);
    assert.equal('agent_reference' in request.body, false);
  }
});

test('harness-executed filesystem/Skill calls are not executed again by the application', async () => {
  let applicationCalls = 0;
  globalThis.fetch = async (url) => String(url).includes('/conversations?')
    ? reply({ id: 'conversation' })
    : reply(complete([
      { type: 'function_call', name: 'read_file', call_id: 'builtin', arguments: '{"path":"SKILL.md"}' },
      { type: 'function_call_output', call_id: 'builtin', output: 'Native skill content' },
      message,
    ]));
  const result = await runAgent(client, {
    agent: AGENT_NAMES.model, input: 'Load Skill', timeoutMs: 1000,
    tools: { read_file: async () => { applicationCalls++; return 'Wrong executor'; } },
  });
  assert.equal(applicationCalls, 0);
  assert.equal(result.text, 'Finished.');
});

test('pending application callbacks return outputs in the same conversation and let the harness finish', async () => {
  const requests = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/conversations?')) return reply({ id: 'conversation' });
    const body = JSON.parse(init.body);
    requests.push(body);
    return reply(complete(requests.length === 1
      ? [{ type: 'function_call', name: 'record', call_id: 'external', arguments: '{}' }]
      : [message]));
  };
  await runAgent(client, {
    agent: AGENT_NAMES.model, input: 'Review', timeoutMs: 1000,
    tools: { record: async () => 'Saved' },
  });
  assert.equal(requests.length, 2);
  assert.equal(requests[1].conversation, 'conversation');
  assert.deepEqual(requests[1].input, [{ type: 'function_call_output', call_id: 'external', output: 'Saved' }]);
});

test('a status line is appended to every tool result of a round, and nothing but tool results is sent with them', async () => {
  const requests = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/conversations?')) return reply({ id: 'conversation' });
    requests.push(JSON.parse(init.body));
    return reply(complete(requests.length === 1
      ? [{ type: 'function_call', name: 'record', call_id: 'a', arguments: '{}' }, { type: 'function_call', name: 'record', call_id: 'b', arguments: '{}' }]
      : [message]));
  };
  let asked = 0;
  await runAgent(client, {
    agent: AGENT_NAMES.model, input: 'Review', timeoutMs: 1000,
    tools: { record: async () => 'Saved' }, statusLine: () => `[status ${++asked}]`,
  });
  assert.equal(asked, 1, 'the clock is read once per round, after the tools have finished');
  assert.deepEqual(requests[1].input, [
    { type: 'function_call_output', call_id: 'a', output: 'Saved\n\n[status 1]' },
    { type: 'function_call_output', call_id: 'b', output: 'Saved\n\n[status 1]' },
  ]);
  // The harness rejects a text message next to tool results ("Tool continuation cannot be combined with text input").
  assert.ok(requests[1].input.every((entry) => entry.type === 'function_call_output'));
});

test('an empty status line adds nothing, and no status is asked for once the run is finished', async () => {
  const requests = [];
  let recorded = false;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/conversations?')) return reply({ id: 'conversation' });
    requests.push(JSON.parse(init.body));
    return reply(complete(requests.length === 1
      ? [{ type: 'function_call', name: 'record', call_id: 'a', arguments: '{}' }]
      : [message]));
  };
  let asked = 0;
  await runAgent(client, {
    agent: AGENT_NAMES.model, input: 'Review', timeoutMs: 1000,
    tools: { record: async () => { recorded = true; return 'Saved'; } }, statusLine: () => { asked++; return ''; },
  });
  assert.equal(recorded, true);
  assert.deepEqual(requests[1].input, [{ type: 'function_call_output', call_id: 'a', output: 'Saved' }]);
  asked = 0;
  requests.length = 0;
  await runAgent(client, {
    agent: AGENT_NAMES.model, input: 'Review', timeoutMs: 1000,
    tools: { record: async () => 'Saved' }, stopWhen: () => true, statusLine: () => { asked++; return 'never sent'; },
  });
  assert.equal(asked, 0);
  assert.equal(requests.length, 1);
});

test('stopWhen ends a native run as soon as the application has recorded everything, without another model round', async () => {
  const requests = [];
  let recorded = false;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/conversations?')) return reply({ id: 'conversation' });
    requests.push(JSON.parse(init.body));
    return reply(complete([{ type: 'function_call', name: 'record', call_id: 'external', arguments: '{}' }]));
  };
  const result = await runAgent(client, {
    agent: AGENT_NAMES.model, input: 'Review', timeoutMs: 1000,
    tools: { record: async () => { recorded = true; return 'Saved'; } }, stopWhen: () => recorded,
  });
  assert.equal(requests.length, 1);
  assert.equal(result.text, 'DONE');
  assert.equal(result.conversationId, 'conversation');
});

test('native responses run in the background and are polled with short requests until terminal', async () => {
  const calls = [];
  let polls = 0;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), method: init.method, body: init.body ? JSON.parse(init.body) : undefined });
    if (String(url).includes('/conversations?')) return reply({ id: 'conversation' });
    if (init.method === 'POST') return reply({ id: 'resp_1', status: 'in_progress' });
    polls++;
    return reply(polls < 2 ? { id: 'resp_1', status: 'in_progress' } : complete([message]));
  };
  const result = await runAgent(client, { agent: AGENT_NAMES.model, input: 'Review', timeoutMs: 60_000 });
  assert.equal(result.text, 'Finished.');
  const submit = calls.find((call) => call.url.includes('/responses?') && call.method === 'POST');
  assert.equal(submit.body.background, true);
  const polled = calls.filter((call) => call.method === 'GET');
  assert.equal(polled.length, 2);
  assert.ok(polled.every((call) => call.url.includes('/responses/resp_1?api-version=v1')));
});

test('a transient poll failure is retried instead of failing the step', async () => {
  let polls = 0;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/conversations?')) return reply({ id: 'conversation' });
    if (init.method === 'POST') return reply({ id: 'resp_1', status: 'queued' });
    polls++;
    return polls === 1 ? new Response('{}', { status: 503 }) : reply(complete([message]));
  };
  const result = await runAgent(client, { agent: AGENT_NAMES.model, input: 'Review', timeoutMs: 60_000 });
  assert.equal(result.text, 'Finished.');
  assert.equal(polls, 2);
});

test('an unfinished native response is cancelled before the step deadline instead of hanging', async () => {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), method: init.method });
    if (String(url).includes('/conversations?')) return reply({ id: 'conversation' });
    return reply({ id: 'resp_stuck', status: 'in_progress' });
  };
  await assert.rejects(
    runAgent(client, { agent: AGENT_NAMES.model, input: 'Review', timeoutMs: 5_000 }),
    /did not finish within the time available/,
  );
  assert.ok(calls.some((call) => call.method === 'POST' && call.url.includes('/responses/resp_stuck/cancel?api-version=v1')));
});

test('a stalled native response is cancelled and the run restarts in a fresh conversation with the rebuilt prompt', async () => {
  const calls = [];
  let conversations = 0;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), method: init.method, body: init.body ? JSON.parse(init.body) : undefined });
    if (String(url).includes('/conversations?')) return reply({ id: `conversation-${++conversations}` });
    if (String(url).includes('/cancel')) return reply({ id: 'resp_stuck', status: 'cancelled' });
    if (init.method === 'POST') return reply(conversations === 1 ? { id: 'resp_stuck', status: 'in_progress' } : complete([message]));
    return reply({ id: 'resp_stuck', status: 'in_progress' });
  };
  const result = await runAgent(client, {
    agent: AGENT_NAMES.model, input: 'Review i01 and i02', timeoutMs: 120_000, stallMs: 20, pollMs: 5,
    maxRestarts: 1, restartInput: () => 'Review i02 only',
  });
  assert.equal(result.text, 'Finished.');
  assert.equal(result.conversationId, 'conversation-2');
  assert.ok(result.toolCalls.includes('restart:stalled-response'));
  assert.ok(calls.some((call) => call.method === 'POST' && call.url.includes('/responses/resp_stuck/cancel?api-version=v1')));
  const submissions = calls.filter((call) => call.method === 'POST' && call.url.includes('/responses?'));
  assert.deepEqual(submissions.map((call) => [call.body.conversation, call.body.input]), [
    ['conversation-1', 'Review i01 and i02'], ['conversation-2', 'Review i02 only'],
  ]);
});

test('a stall is an explicit error when restarts are unavailable or exhausted, never a silent success', async () => {
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/conversations?')) return reply({ id: 'conversation' });
    if (String(url).includes('/cancel')) return reply({ id: 'resp_stuck', status: 'cancelled' });
    return reply({ id: 'resp_stuck', status: 'in_progress' });
  };
  const options = { agent: AGENT_NAMES.model, input: 'Review', timeoutMs: 120_000, stallMs: 20, pollMs: 5 };
  await assert.rejects(runAgent(client, options), /stopped responding/);
  await assert.rejects(runAgent(client, { ...options, maxRestarts: 2, restartInput: () => 'Retry' }), /stopped responding/);
});

test('a restart is not attempted when too little time remains to finish it', async () => {
  let conversations = 0;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/conversations?')) return reply({ id: `conversation-${++conversations}` });
    if (String(url).includes('/cancel')) return reply({ id: 'resp_stuck', status: 'cancelled' });
    return reply({ id: 'resp_stuck', status: 'in_progress' });
  };
  await assert.rejects(
    runAgent(client, { agent: AGENT_NAMES.model, input: 'Review', timeoutMs: 40_000, stallMs: 20, pollMs: 5, maxRestarts: 2 }),
    /stopped responding/,
  );
  assert.equal(conversations, 1);
});

test('tool-call ids the harness reports but never stored are recovered by restarting in a fresh conversation', async () => {
  let conversations = 0;
  const submissions = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/conversations?')) return reply({ id: `conversation-${++conversations}` });
    const body = JSON.parse(init.body);
    submissions.push(body);
    if (submissions.length === 1) return reply(complete([{ type: 'function_call', name: 'record', call_id: 'lost', arguments: '{}' }]));
    if (submissions.length === 2) return new Response(JSON.stringify({ error: { message: 'Invalid function_call_output batch; unknown call IDs: lost' } }), { status: 400 });
    return reply(complete([message]));
  };
  const result = await runAgent(client, {
    agent: AGENT_NAMES.model, input: 'Review', timeoutMs: 120_000, maxRestarts: 1, restartInput: () => 'Review again',
    tools: { record: async () => 'Saved' },
  });
  assert.equal(result.text, 'Finished.');
  assert.equal(result.conversationId, 'conversation-2');
  assert.deepEqual(submissions.map((body) => body.conversation), ['conversation-1', 'conversation-1', 'conversation-2']);
  assert.equal(submissions[2].input, 'Review again');
  submissions.length = 0;
  await assert.rejects(runAgent(client, { agent: AGENT_NAMES.model, input: 'Review', timeoutMs: 120_000, tools: { record: async () => 'Saved' } }), /stopped responding/);
});

test('a failed or cancelled native response is reported, never treated as an answer', async () => {
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/conversations?')) return reply({ id: 'conversation' });
    return reply({ id: 'resp_1', status: 'failed', error: { message: 'model overloaded' } });
  };
  await assert.rejects(runAgent(client, { agent: AGENT_NAMES.model, input: 'Review', timeoutMs: 5_000 }), /failed: model overloaded/);
});

const rateLimited = { id: 'resp_limited', status: 'failed', error: { code: 'rate_limit_exceeded', message: 'Model deployment rate limit exceeded. Retry later.' } };

test('a run that the model deployment rate limited is repeated in a fresh conversation after a wait, and finishes', async () => {
  let conversations = 0;
  const submissions = [];
  const events = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/conversations?')) return reply({ id: `conversation-${++conversations}` });
    submissions.push(JSON.parse(init.body));
    return reply(submissions.length < 3 ? rateLimited : complete([message]));
  };
  const result = await runAgent(client, {
    agent: AGENT_NAMES.model, input: 'Review', timeoutMs: 120_000, throttleMs: 5, onProgress: (event, unusual) => events.push([event, unusual]),
  });
  assert.equal(result.text, 'Finished.');
  assert.equal(result.conversationId, 'conversation-3');
  assert.deepEqual(submissions.map((body) => [body.conversation, body.input]), [['conversation-1', 'Review'], ['conversation-2', 'Review'], ['conversation-3', 'Review']]);
  assert.equal(result.toolCalls.filter((call) => call === 'restart:rate-limited').length, 2);
  assert.deepEqual(events.filter(([, unusual]) => unusual).map(([event]) => event.replace(/waiting \d+s/, 'waiting Ns')), [
    'restart: the model deployment is rate limited, waiting Ns (repeat 1)', 'restart: the model deployment is rate limited, waiting Ns (repeat 2)',
  ]);
});

test('a rate limited run is repeated from the rebuilt prompt once application tools have run, and never from the first prompt', async () => {
  let conversations = 0;
  const submissions = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/conversations?')) return reply({ id: `conversation-${++conversations}` });
    submissions.push(JSON.parse(init.body));
    if (submissions.length === 1) return reply(complete([{ type: 'function_call', name: 'record', call_id: 'call-1', arguments: '{}' }]));
    if (submissions.length === 2) return reply(rateLimited);
    return reply(complete([message]));
  };
  const recorded = [];
  const tools = { record: async () => { recorded.push('i01'); return 'Saved'; } };
  const result = await runAgent(client, {
    agent: AGENT_NAMES.model, input: 'Review i01 and i02', timeoutMs: 120_000, throttleMs: 5, tools, maxRestarts: 1, restartInput: () => 'Review i02 only',
  });
  assert.equal(result.text, 'Finished.');
  assert.equal(submissions[2].conversation, 'conversation-2');
  assert.equal(submissions[2].input, 'Review i02 only');
  assert.deepEqual(recorded, ['i01']);
  submissions.length = 0;
  conversations = 0;
  await assert.rejects(runAgent(client, { agent: AGENT_NAMES.model, input: 'Review i01 and i02', timeoutMs: 120_000, throttleMs: 5, tools }), /out of capacity for the moment/);
  assert.equal(submissions.length, 2);
});

test('a model deployment that stays rate limited ends the step with what to do, after a bounded number of repeats', async () => {
  let submissions = 0;
  globalThis.fetch = async (url) => {
    if (String(url).includes('/conversations?')) return reply({ id: 'conversation' });
    submissions++;
    return reply(rateLimited);
  };
  await assert.rejects(
    runAgent(client, { agent: AGENT_NAMES.model, input: 'Review', timeoutMs: 120_000, throttleMs: 1 }),
    /out of capacity for the moment \(rate limit exceeded\).*run the check again in a minute.*raise the capacity of the model deployment/s,
  );
  assert.equal(submissions, 7);
});

test('a rate limited run is not repeated when the step has too little time left to finish it', async () => {
  let submissions = 0;
  globalThis.fetch = async (url) => {
    if (String(url).includes('/conversations?')) return reply({ id: 'conversation' });
    submissions++;
    return reply(rateLimited);
  };
  await assert.rejects(runAgent(client, { agent: AGENT_NAMES.model, input: 'Review', timeoutMs: 30_000, throttleMs: 1 }), /out of capacity for the moment/);
  assert.equal(submissions, 1);
});

/** A request the service never answers: it only ends when the caller gives up on it, as a real connection does. */
const silent = (init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }));

test('a request the service does not answer in time is asked again, in the same conversation, and the step carries on', async () => {
  const submissions = [];
  const events = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/conversations?')) return reply({ id: 'conversation' });
    submissions.push(JSON.parse(init.body));
    return submissions.length === 1 ? silent(init) : reply(complete([message]));
  };
  const started = Date.now();
  const result = await runAgent(client, {
    agent: AGENT_NAMES.model, input: 'Review', timeoutMs: 60_000, requestMs: 40, onProgress: (event, unusual) => events.push([event, unusual === true]),
  });
  assert.equal(result.text, 'Finished.');
  assert.deepEqual(submissions.map((body) => body.conversation), ['conversation', 'conversation']);
  assert.ok(Date.now() - started < 5_000, 'the step did not wait for the silent request');
  assert.deepEqual(events.find(([event]) => /no answer within/.test(event)), ['round 1: no answer within 40 ms, asking again', true]);
  assert.deepEqual(events.find(([event]) => /asking the agent/.test(event)), ['round 1: asking the agent', false]);
});

test('a service that never answers a request ends the step with a clear message, or restarts in a fresh conversation when there is time for it', async () => {
  let conversations = 0;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/conversations?')) return reply({ id: `conversation-${++conversations}` });
    return conversations === 1 ? silent(init) : reply(complete([message]));
  };
  const options = { agent: AGENT_NAMES.model, input: 'Review', requestMs: 30, maxRestarts: 1, restartInput: () => 'Review again' };
  const refused = /Foundry did not answer the request within 30 ms, even when it was repeated\. Completed results are saved; run the check again\./;
  // With less than 100 s left a fresh conversation cannot repeat the whole check: the step ends and the check is run again from the start.
  await assert.rejects(runAgent(client, { ...options, timeoutMs: 90_000 }), refused);
  assert.equal(conversations, 1);
  conversations = 0;
  const result = await runAgent(client, { ...options, timeoutMs: 150_000 });
  assert.equal(result.conversationId, 'conversation-2');
  assert.ok(result.toolCalls.includes('restart:stalled-response'));
  conversations = 0;
  await assert.rejects(runAgent(client, { ...options, timeoutMs: 150_000, maxRestarts: 0 }), refused);
});

test('a failure of the connection itself is reported as it is, not repeated like a request that was not answered', async () => {
  let submissions = 0;
  globalThis.fetch = async (url) => {
    if (String(url).includes('/conversations?')) return reply({ id: 'conversation' });
    submissions++;
    throw new TypeError('fetch failed');
  };
  await assert.rejects(runAgent(client, { agent: AGENT_NAMES.model, input: 'Review', timeoutMs: 60_000, requestMs: 40 }), /fetch failed/);
  assert.equal(submissions, 1);
});

test('a service that asks to be left alone for longer than a step can spare is reported at once, and a short wait is spent and reported', async () => {
  let calls = 0;
  globalThis.fetch = async (url) => {
    if (String(url).includes('/conversations?')) return reply({ id: 'conversation' });
    calls++;
    return new Response(JSON.stringify({ error: { message: 'Rate limited' } }), { status: 429, headers: { 'retry-after': '60' } });
  };
  const started = Date.now();
  await assert.rejects(
    runAgent(client, { agent: AGENT_NAMES.model, input: 'Review', timeoutMs: 150_000 }),
    /Foundry is temporarily unavailable \(HTTP 429, asked to wait 60 s\)\. Retry the unfinished check/,
  );
  assert.equal(calls, 1);
  assert.ok(Date.now() - started < 2_000, 'the step did not sit through the wait');
  const events = [];
  calls = 0;
  globalThis.fetch = async (url) => {
    if (String(url).includes('/conversations?')) return reply({ id: 'conversation' });
    return ++calls === 1 ? new Response('{}', { status: 429, headers: { 'retry-after': '0' } }) : reply(complete([message]));
  };
  await runAgent(client, { agent: AGENT_NAMES.model, input: 'Review', timeoutMs: 60_000, onProgress: (event, unusual) => events.push([event, unusual === true]) });
  assert.deepEqual(events.find(([event]) => /HTTP 429/.test(event)), ['round 1: Foundry answered HTTP 429, trying again in 0s', true]);
});

test('a request that was accepted slowly is reported, and one that was not is not', async (t) => {
  const events = [];
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  let delay = 60;
  globalThis.fetch = async (url) => {
    if (String(url).includes('/conversations?')) return reply({ id: 'conversation' });
    now += delay;
    return reply(complete([message]));
  };
  const options = { agent: AGENT_NAMES.model, input: 'Review', timeoutMs: 60_000, slowRequestMs: 30, onProgress: (event, unusual) => events.push([event, unusual === true]) };
  await runAgent(client, options);
  assert.ok(events.some(([event, unusual]) => /^round 1: Foundry took \d+s to accept the request$/.test(event) && unusual));
  events.length = 0;
  delay = 0;
  await runAgent(client, options);
  assert.ok(!events.some(([event]) => /took/.test(event)));
});

test('a step that runs out of time says what it was doing at that moment', async () => {
  globalThis.fetch = async (url, init) => (String(url).includes('/conversations?') ? reply({ id: 'conversation' }) : silent(init));
  await assert.rejects(
    runAgent(client, { agent: AGENT_NAMES.model, input: 'Review', timeoutMs: 150, requestMs: 100_000 }),
    /This step timed out \(last activity: round 1: asking the agent\)\. Saved results are safe; retry the unfinished check\./,
  );
});

test('native MCP approval is limited to explicit Help, never model access, mutation or cache clearing', () => {
  const approval = (name, operation, label = 'powerbi_modeling') => nativeMcpApproval({
    name, server_label: label, arguments: JSON.stringify({ request: { operation } }),
  });

  assert.equal(approval('connection_operations', 'Help').approve, true);
  assert.equal(approval('dax_query_operations', 'Help').approve, true);
  assert.equal(approval('powerbi_modeling___connection_operations', 'Help', 'managed_tools').approve, true);
  assert.equal(approval('powerbi_modeling___dax_query_operations', 'Help', 'managed_tools').approve, true);
  for (const operation of ['ConnectFabric', 'Execute', 'Validate', 'ClearCache', 'Delete', 'Update']) {
    assert.equal(approval('dax_query_operations', operation).approve, false);
  }
  assert.equal(approval('database_operations', 'Help').approve, false);
  assert.equal(approval('connection_operations', 'Help', 'untrusted').approve, false);
  assert.equal(approval('powerbi_modeling___connection_operations', 'Help', 'untrusted').approve, false);
  assert.equal(approval('untrusted___connection_operations', 'Help', 'managed_tools').approve, false);
  assert.equal(approval('powerbi_modeling___database_operations', 'Help', 'managed_tools').approve, false);
  assert.equal(approval('powerbi_modeling___dax_query_operations', 'Execute', 'managed_tools').approve, false);
  assert.equal(nativeMcpApproval({ name: 'connection_operations', server_label: 'powerbi_modeling', arguments: 'not json' }).approve, false);
});

test('Learn grounding approves only curated public topics and canonical articles, including harness namespacing', () => {
  const approval = (name, args, server_label = 'microsoft_learn') =>
    nativeMcpApproval({ name, server_label, arguments: JSON.stringify(args) });
  const query = 'Power BI prepare semantic model for AI data schema AI instructions verified answers';
  assert.equal(approval('microsoft_docs_search', { query }).approve, true);
  assert.equal(approval('microsoft_docs_search', { query: ` ${query.toUpperCase()} ` }).approve, true);
  assert.equal(approval('microsoft_learn___microsoft_docs_search', { query }, 'managed_tools').approve, true);
  const url = 'https://learn.microsoft.com/power-bi/create-reports/copilot-prepare-data-ai';
  assert.equal(approval('microsoft_docs_fetch', { url }).approve, true);
  assert.equal(approval('microsoft_docs_fetch', { url: url.replace('.com/', '.com/en-us/') }).approve, true);
  for (const unsafe of [
    { query: 'Customer ExamplePrivateModel actual measure SUM(Secret[Amount])' },
    { query: `${query} workspace 00000000-0000-0000-0000-000000000001` },
    { query: `${' '.repeat(300)}${query}` },
    { query, access_token: 'private-test-value' },
  ]) assert.equal(approval('microsoft_docs_search', unsafe).approve, false);
  for (const unsafe of [
    url.replace('https:', 'http:'), url.replace('learn.microsoft.com', 'learn.microsoft.com.example.com'),
    url.replace('https://', 'https://customer@'), `${url}?model=private`, `${url}#private-data`,
    url.replace('/power-bi/', '/private/../power-bi/'), 'https://learn.microsoft.com/azure/private-query',
  ]) assert.equal(approval('microsoft_docs_fetch', { url: unsafe }).approve, false);
  assert.equal(approval('microsoft_docs_fetch', { url, headers: { secret: 'private-test-value' } }).approve, false);
  assert.equal(approval('microsoft_code_sample_search', { query }).approve, false);
  assert.equal(approval('microsoft_docs_search', { query }, 'untrusted').approve, false);
  assert.equal(approval('microsoft_learn___microsoft_docs_search', { query }, 'untrusted').approve, false);
  assert.equal(approval('other___microsoft_docs_search', { query }, 'managed_tools').approve, false);
});

test('approval responses are returned through the native conversation protocol', async () => {
  const requests = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/conversations?')) return reply({ id: 'conversation' });
    requests.push(JSON.parse(init.body));
    return reply(complete(requests.length === 1 ? [{
      type: 'mcp_approval_request', id: 'approval', name: 'dax_query_operations', server_label: 'powerbi_modeling',
      arguments: JSON.stringify({ request: { operation: 'ClearCache' } }),
    }] : [message]));
  };
  await runAgent(client, { agent: AGENT_NAMES.model, input: 'Review', timeoutMs: 1000 });
  assert.equal(requests[1].input[0].type, 'mcp_approval_response');
  assert.equal(requests[1].input[0].approval_request_id, 'approval');
  assert.equal(requests[1].input[0].approve, false);
});

test('native health requires a published harness and genuine immutable Skill references', async () => {
  let definition;
  globalThis.fetch = async (url) => reply(String(url).includes('/agents?')
    ? { data: [{ name: AGENT_NAMES.model }] }
    : { versions: { latest: { definition } } });
  for (const bad of [
    { skills: [{ name: 'review', version: '1' }] },
    { harness: { type: 'microsoft_copilot_preview' }, skills: [] },
    { harness: { type: 'microsoft_copilot_preview' }, skills: ['not a reference'] },
    { harness: { type: 'microsoft_copilot_preview' }, skills: [{ name: 'review', version: 'latest' }] },
  ]) {
    definition = bad;
    await assert.rejects(existingAgents(client), /harness or native Skill/);
  }
  definition = { harness: { type: 'microsoft_copilot_preview' }, skills: [{ name: 'review', version: '2' }] };
  assert.deepEqual(await existingAgents(client), [AGENT_NAMES.model]);
});

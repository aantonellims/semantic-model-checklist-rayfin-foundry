import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { continuationPrompt, reviewPrompt, reviewSection, VERDICT_RULES } from '../dist/engine.js';
import { DAX_METADATA_REFERENCE } from '../dist/foundryGuidance.js';
import { runAgent, AGENT_NAMES } from '../dist/foundry.js';
import { resourceDir } from '../dist/resources.js';
import { MAX_LANES, SESSION_LIMITS, claimSession, laneOf, parseSession, releaseSession, sessionArtifact, sessionUnusable } from '../dist/session.js';
import { testStore } from './helpers/store.mjs';

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

const native = { endpoint: 'https://test.services.ai.azure.com/api/projects/test', runtime: 'copilot', getToken: async () => 'test-token' };
const files = new Map([['definition/tables/A.tmdl', 'table A\n\tcolumn ID\n\t\tdataType: int64\n']]);
const info = { id: 'model', displayName: 'Test model' };
const model = { workspaceId: 'workspace', modelId: 'model', loadDefinition: async () => files, executeDax: async () => ({ rowCount: 1, rows: [{ value: 1 }] }) };
const section = { id: 's1', title: 'Model', scope: 'model', notes: ['Notes of the section.'], items: [{ id: 'i01', text: 'Check schema', critical: false }, { id: 'i04', text: 'Check partitions', critical: false }] };
const tool = (name, args, call_id = name) => ({ type: 'function_call', name, arguments: JSON.stringify(args), call_id });
const verdict = (item_id) => ({ item_id, status: 'pass', headline: 'Fine', evidence: '- ok', recommendation: '', fixable: false });
const reply = (body, status = 200) => new Response(JSON.stringify(body), { status });
const run = (options = {}, client = native) => reviewSection(client, { section, itemIds: ['i01', 'i04'], model, info, skillsDir: join(resourceDir(), 'skills'), timeoutMs: 100_000, ...options });

test('a step that goes on in an earlier conversation says only what is new, in that conversation, and starts no conversation', async () => {
  const posts = [];
  let answered = 0;
  globalThis.fetch = async (url, init) => {
    posts.push({ url: String(url), body: init.body ? JSON.parse(init.body) : undefined });
    return reply({ id: 'response', status: 'completed', output: ++answered === 1 ? [tool('record_item_result', verdict('i01'), 'a'), tool('record_item_result', verdict('i04'), 'b')] : [] });
  };
  const result = await run({ session: { conversationId: 'conv_earlier' } });
  assert.equal(posts.filter((entry) => entry.url.includes('/conversations?')).length, 0);
  const [first] = posts.filter((entry) => entry.url.includes('/responses?'));
  assert.equal(first.body.conversation, 'conv_earlier');
  const prompt = first.body.input;
  assert.match(prompt, /^Next step of this review, in the same conversation/);
  assert.match(prompt, /- i01: Check schema/);
  assert.match(prompt, /- i04: Check partitions/);
  assert.match(prompt, /Context: Notes of the section\./);
  assert.match(prompt, /Execution budget: \d+ seconds for this batch/);
  assert.ok(!prompt.includes(VERDICT_RULES) && !prompt.includes(DAX_METADATA_REFERENCE), 'the conversation already holds the rules and the reference');
  assert.doesNotMatch(prompt, /Files of the model definition|Complete read-only TMDL snapshot|harness skill tool/);
  assert.deepEqual([...result.findings.keys()], ['i01', 'i04']);
  assert.deepEqual(result.conversations, { i01: 'conv_earlier', i04: 'conv_earlier' });
});

test('a conversation that cannot be gone on in is replaced by a new one that gets the whole task, and the step carries on', async () => {
  for (const [code, message, status] of [['not_found', "Conversation 'conv_gone' not found. [Request ID: abc]", 404], ['bad_request', 'Pending function calls require function_call_output before new input', 400], ['conflict', 'A response of this conversation is still running.', 409]]) {
    const posts = [];
    const events = [];
    let answered = 0;
    globalThis.fetch = async (url, init) => {
      const body = init.body ? JSON.parse(init.body) : undefined;
      posts.push({ url: String(url), body });
      if (String(url).includes('/conversations?')) return reply({ id: 'conv_new' });
      if (body.conversation === 'conv_gone') return reply({ error: { code, message } }, status);
      return reply({ id: 'response', status: 'completed', output: ++answered === 1 ? [tool('record_item_result', verdict('i01'), 'a'), tool('record_item_result', verdict('i04'), 'b')] : [] });
    };
    const result = await run({ session: { conversationId: 'conv_gone' }, onProgress: (event, unusual) => events.push([event, unusual]) });
    const asked = posts.filter((entry) => entry.url.includes('/responses?'));
    assert.deepEqual(asked.map((entry) => entry.body.conversation), ['conv_gone', 'conv_new', 'conv_new'], message);
    assert.match(asked[0].body.input, /^Next step of this review/);
    assert.ok(asked[1].body.input.includes(VERDICT_RULES) && asked[1].body.input.includes('Files of the model definition'), 'a new conversation knows nothing, so it is told everything');
    assert.deepEqual(result.conversations, { i01: 'conv_new', i04: 'conv_new' });
    assert.equal(result.failures.size, 0);
    assert.ok(events.some(([event, unusual]) => /could not be gone on in \(.*\), starting a new one/.test(event) && unusual === true));
  }
});

test('a conversation that is gone on in and answers with no tool call, so does none of the work, is replaced by a new one that gets the whole task', async () => {
  const posts = [];
  const events = [];
  let answered = 0;
  globalThis.fetch = async (url, init) => {
    const body = init.body ? JSON.parse(init.body) : undefined;
    posts.push({ url: String(url), body });
    if (String(url).includes('/conversations?')) return reply({ id: 'conv_new' });
    if (body.conversation === 'conv_earlier') return reply({ id: 'response', status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'DONE' }] }] });
    return reply({ id: 'response', status: 'completed', output: ++answered === 1 ? [tool('record_item_result', verdict('i01'), 'a'), tool('record_item_result', verdict('i04'), 'b')] : [] });
  };
  const result = await run({ session: { conversationId: 'conv_earlier' }, onProgress: (event, unusual) => events.push([event, unusual]) });
  const asked = posts.filter((entry) => entry.url.includes('/responses?'));
  assert.deepEqual(asked.map((entry) => entry.body.conversation), ['conv_earlier', 'conv_new', 'conv_new']);
  assert.match(asked[0].body.input, /^Next step of this review/);
  assert.ok(asked[1].body.input.includes(VERDICT_RULES) && asked[1].body.input.includes('Files of the model definition'), 'a new conversation knows nothing, so it is told everything');
  assert.deepEqual(result.conversations, { i01: 'conv_new', i04: 'conv_new' });
  assert.deepEqual([...result.findings.keys()], ['i01', 'i04']);
  assert.equal(result.failures.size, 0);
  assert.ok(events.some(([event, unusual]) => /answered the conversation of the earlier step without doing the work, starting a new one/.test(event) && unusual === true));
});

test('a new conversation that answers with no tool call is not replaced: it is the step\'s failure, as it always was', async () => {
  const posts = [];
  globalThis.fetch = async (url, init) => {
    posts.push({ url: String(url), body: init.body ? JSON.parse(init.body) : undefined });
    if (String(url).includes('/conversations?')) return reply({ id: 'conv_new' });
    return reply({ id: 'response', status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'DONE' }] }] });
  };
  const result = await run({ session: {} });
  assert.equal(posts.filter((entry) => entry.url.includes('/responses?')).length, 1);
  assert.equal(posts.filter((entry) => entry.url.includes('/conversations?')).length, 1);
  assert.deepEqual([...result.failures.keys()].sort(), ['i01', 'i04']);
});

test('a step that keeps its conversation hands the results back and reads the closing answer, so the conversation can be gone on in', async () => {
  const requests = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/conversations?')) return reply({ id: 'conv_kept' });
    requests.push(JSON.parse(init.body));
    return reply({ id: `response-${requests.length}`, status: 'completed', output: requests.length === 1 ? [tool('record_item_result', verdict('i01'), 'a'), tool('record_item_result', verdict('i04'), 'b')] : [{ type: 'message', content: [{ type: 'output_text', text: 'DONE' }] }] });
  };
  const result = await run({ session: {} });
  assert.equal(requests.length, 2, 'the results are handed back and the closing answer is read');
  assert.deepEqual(requests[1].input.map((entry) => [entry.type, entry.call_id, entry.output]), [['function_call_output', 'a', 'recorded'], ['function_call_output', 'b', 'recorded']]);
  assert.equal(requests[1].conversation, 'conv_kept');
  assert.deepEqual(result.conversations, { i01: 'conv_kept', i04: 'conv_kept' });
  assert.equal(result.failures.size, 0);
  assert.equal(result.reusable, true, 'it ends on an answer, so it is owed nothing');
  // Without a session the step ends as soon as everything is recorded, with no round to spare.
  requests.length = 0;
  const alone = await run();
  assert.equal(requests.length, 1);
  assert.equal(alone.reusable, false, 'it still owes the results of its last calls');
});

test('a step that keeps its conversation does not spend more than two rounds handing back, and not at all once Fabric has refused its queries', async (t) => {
  t.mock.method(console, 'error', () => {});
  const requests = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/conversations?')) return reply({ id: 'conv_kept' });
    requests.push(JSON.parse(init.body));
    return reply({ id: `response-${requests.length}`, status: 'completed', output: [tool('record_item_result', verdict('i01'), `a${requests.length}`), tool('record_item_result', verdict('i04'), `b${requests.length}`)] });
  };
  const result = await run({ session: {} });
  assert.equal(requests.length, 3, 'the agent that keeps calling tools is let go after the first answer and two more rounds');
  assert.equal(result.failures.size, 0);
  assert.equal(result.reusable, false, 'it was let go while it was still owed results, so the conversation cannot be gone on in');
  requests.length = 0;
  const refused = { ...model, executeDax: async () => { throw new Error("Power BI MCP: Unable to complete the action because your organization's Fabric compute capacity has exceeded its limits. Try again later."); } };
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/conversations?')) return reply({ id: 'conv_kept' });
    requests.push(JSON.parse(init.body));
    return reply({ id: 'response', status: 'completed', output: [tool('run_dax', { query: 'EVALUATE ROW("a", 1)' }, 'dax')] });
  };
  const limited = await run({ session: {}, model: refused });
  assert.equal(limited.capacityLimited, true);
  assert.equal(requests.length, 1, 'nothing more is asked of the agent once Fabric has refused');
});

test('a failure of the first request in an earlier conversation is the new conversation\'s to repeat, and a conversation that worked is not replaced later', async () => {
  let started = 0;
  globalThis.fetch = async (url) => {
    if (String(url).includes('/conversations?')) { started++; return reply({ id: 'conv_new' }); }
    return reply({ error: { code: 'bad_request', message: 'The input is not valid.' } }, 400);
  };
  await assert.rejects(runAgent(native, { agent: AGENT_NAMES.model, input: 'Next', conversationId: 'conv_earlier', timeoutMs: 120_000 }), /The input is not valid/);
  assert.equal(started, 1, 'a new conversation was tried once, and the failure is the step\'s when it fails the same way');
  let calls = 0;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/conversations?')) return reply({ id: 'conv_new' });
    calls++;
    const body = JSON.parse(init.body);
    if (calls === 1) return reply({ id: 'response-1', status: 'completed', output: [tool('record', {}, 'a')] });
    return reply({ error: { code: 'not_found', message: `Conversation '${body.conversation}' not found.` } }, 404);
  };
  await assert.rejects(runAgent(native, { agent: AGENT_NAMES.model, input: 'Next', conversationId: 'conv_earlier', tools: { record: async () => 'ok' }, timeoutMs: 120_000 }), /Conversation 'conv_earlier' not found/);
});

test('a closing round that fails ends the step with what it recorded, in the same conversation, and the conversation is not kept', async () => {
  for (const [label, failure] of [
    ['a request that is refused', () => reply({ error: { code: 'bad_request', message: 'Unknown call ids: a, b' } }, 400)],
    ['a response that ends as a failure', () => reply({ id: 'closing', status: 'failed', error: { code: 'server_error', message: 'The harness failed.' } })],
    ['a model deployment that turns the run away', () => reply({ id: 'closing', status: 'failed', error: { code: 'rate_limit_exceeded', message: 'Rate limit exceeded' } })],
  ]) {
    const posts = [];
    const events = [];
    globalThis.fetch = async (url, init) => {
      posts.push(String(url));
      if (String(url).includes('/conversations?')) return reply({ id: 'conv_kept' });
      const body = JSON.parse(init.body);
      if (typeof body.input === 'string') return reply({ id: 'first', status: 'completed', output: [tool('record_item_result', verdict('i01'), 'a'), tool('record_item_result', verdict('i04'), 'b')] });
      return failure();
    };
    const result = await run({ session: {}, onProgress: (event, unusual) => events.push([event, unusual]) });
    assert.equal(posts.filter((entry) => entry.includes('/conversations?')).length, 1, `${label}: no conversation is started for a task that has nothing left in it`);
    assert.equal(posts.filter((entry) => entry.includes('/responses?')).length, 2, label);
    assert.deepEqual([...result.findings.keys()], ['i01', 'i04'], label);
    assert.equal(result.failures.size, 0, label);
    assert.equal(result.reusable, false, label);
    assert.ok(events.some(([event, unusual]) => /the closing round failed/.test(event) && unusual === true), label);
  }
});

test('a first response of an earlier conversation that ends as a failure is as good as a refused request: the step starts a new conversation', async () => {
  const posts = [];
  let answered = 0;
  globalThis.fetch = async (url, init) => {
    const body = init.body ? JSON.parse(init.body) : undefined;
    posts.push({ url: String(url), body });
    if (String(url).includes('/conversations?')) return reply({ id: 'conv_new' });
    if (body.conversation === 'conv_gone') return reply({ id: 'response', status: 'failed', error: { code: 'bad_request', message: 'Pending function calls require function_call_output before new input' } });
    return reply({ id: 'response', status: 'completed', output: ++answered === 1 ? [tool('record_item_result', verdict('i01'), 'a'), tool('record_item_result', verdict('i04'), 'b')] : [] });
  };
  const result = await run({ session: { conversationId: 'conv_gone' } });
  assert.deepEqual(posts.filter((entry) => entry.url.includes('/responses?')).map((entry) => entry.body.conversation), ['conv_gone', 'conv_new', 'conv_new']);
  assert.equal(result.failures.size, 0);
  assert.deepEqual(result.conversations, { i01: 'conv_new', i04: 'conv_new' });
  // A step that was not going on in an earlier conversation has nothing to start over from: such a failure stays its own, as it always was.
  globalThis.fetch = async (url) => (String(url).includes('/conversations?')
    ? reply({ id: 'conv_new' })
    : reply({ id: 'response', status: 'failed', error: { code: 'bad_request', message: 'The request was refused.' } }));
  const plain = await run();
  assert.match(plain.failures.get('i01'), /The Copilot harness run failed: .*The request was refused/);
});

test('the legacy runtime has no conversations to go on in, so it asks for the whole task as it always did', async () => {
  const inputs = [];
  globalThis.fetch = async (_url, init) => {
    inputs.push(JSON.parse(init.body).input);
    return reply({ id: 'response', status: 'completed', output: [tool('record_item_result', verdict('i01'), 'a')] });
  };
  await run({ itemIds: ['i01'], session: { conversationId: 'conv_earlier' } }, { endpoint: native.endpoint, getToken: native.getToken });
  assert.ok(inputs.every((input) => typeof input === 'string' && !/^Next step of this review/.test(input)));
});

test('the continuation names the checks and the evidence of its step, and the first task is exactly what it was', () => {
  const prompt = continuationPrompt(section, undefined, 'PREP-DIGEST', ['EXTRA-BLOCK']);
  assert.match(prompt, /Prep for AI configuration of this model \(assess it; the checks below refer to it\):\nPREP-DIGEST/);
  assert.match(prompt, /EXTRA-BLOCK\nAssess every item below/);
  assert.match(prompt, /a verdict you gave before is never a reason for one of these/);
  const whole = reviewPrompt(section, model, info, 'Workspace', undefined, 'PREP-DIGEST', ['EXTRA-BLOCK']);
  assert.match(whole, /Checklist section: "Model"\nContext: Notes of the section\.\nPrep for AI configuration of this model \(assess it; the checks below refer to it\):\nPREP-DIGEST\nEXTRA-BLOCK\nHow to decide the status of each item/);
});

const stored = (change = {}) => ({ conversationId: 'conv_0123456789abcdef', at: 1_000_000, steps: 2, tokens: 30_000, busy: false, ...change });

test('a stored session is read only when it holds what a session holds', () => {
  assert.deepEqual(parseSession(JSON.stringify(stored())), stored());
  assert.equal(parseSession(undefined), undefined);
  assert.equal(parseSession('not json'), undefined);
  assert.equal(parseSession('"text"'), undefined);
  assert.equal(parseSession(JSON.stringify({ ...stored(), steps: 'two' })), undefined);
  assert.equal(parseSession(JSON.stringify({ ...stored(), busy: 'no' })), undefined);
  assert.equal(parseSession(JSON.stringify(stored({ tokens: -1 }))), undefined);
  assert.equal(parseSession(JSON.stringify(stored({ conversationId: 'bad id!' }))).conversationId, '', 'an identifier that is not one is no conversation');
  assert.deepEqual(parseSession(JSON.stringify(stored({ stamp: 'copy-1' }))), stored({ stamp: 'copy-1' }), 'the copy of the model that the conversation read');
  assert.deepEqual(parseSession(JSON.stringify(stored({ stamp: 5 }))), stored(), 'a stamp that is no text is no stamp');
});

test('a session is gone on in while it is young, small and short, and otherwise the reason is said in a few words', () => {
  const now = 1_000_000 + 60_000;
  assert.equal(sessionUnusable(stored(), now), undefined);
  assert.equal(sessionUnusable(undefined, now), 'none yet');
  assert.equal(sessionUnusable(stored({ conversationId: '' }), now), 'none yet');
  assert.equal(sessionUnusable(stored({ busy: true }), now), 'in use, or a step was cut off');
  assert.equal(sessionUnusable(stored(), 1_000_000 + SESSION_LIMITS.idleMs), undefined, 'up to the limit');
  assert.equal(sessionUnusable(stored(), 1_000_000 + SESSION_LIMITS.idleMs + 1), 'idle 5 min, cache expired');
  assert.equal(sessionUnusable(stored({ tokens: SESSION_LIMITS.tokens - 1 }), now), undefined);
  assert.equal(sessionUnusable(stored({ tokens: SESSION_LIMITS.tokens }), now), 'already 55K tokens');
  assert.equal(sessionUnusable(stored({ steps: SESSION_LIMITS.steps - 1 }), now), undefined);
  assert.equal(sessionUnusable(stored({ steps: SESSION_LIMITS.steps }), now), 'already 6 steps');
  assert.equal(sessionUnusable(stored({ stamp: 'copy-1' }), now, 'copy-1'), undefined, 'the same copy of the model');
  assert.equal(sessionUnusable(stored({ stamp: 'copy-1' }), now, 'copy-2'), 'the model changed since', 'its files were replaced since the conversation read them');
  assert.equal(sessionUnusable(stored(), now, 'copy-1'), 'the model changed since', 'a record that does not say which copy it read is not trusted');
  assert.equal(sessionUnusable(stored({ stamp: 'copy-1' }), now), undefined, 'without a copy to compare with nothing is compared');
});

test('claiming the session marks it busy for the step, and releasing it gives back the conversation the step ended in, or nothing', async () => {
  const { ctx, rows } = testStore();
  const text = () => rows.AgentArtifact.filter((row) => row.name === sessionArtifact('model')).map((row) => row.content).join('');
  assert.deepEqual(await claimSession(ctx, 'run', 'model', 1_000_000), { why: 'none yet' });
  assert.deepEqual(JSON.parse(text()), { conversationId: '', at: 1_000_000, steps: 0, tokens: 0, busy: true }, 'the claim is made even when there is nothing to go on in');
  await releaseSession(ctx, 'run', 'model', { conversationId: 'conv_0123456789abcdef', steps: 1, tokens: 31_234.6 }, 1_100_000);
  assert.deepEqual(JSON.parse(text()), { conversationId: 'conv_0123456789abcdef', at: 1_100_000, steps: 1, tokens: 31_235, busy: false });
  const claimed = await claimSession(ctx, 'run', 'model', 1_160_000);
  assert.deepEqual(claimed, { earlier: { conversationId: 'conv_0123456789abcdef', at: 1_100_000, steps: 1, tokens: 31_235, busy: false } });
  assert.equal(JSON.parse(text()).busy, true, 'the conversation is marked while the step uses it');
  assert.deepEqual(await claimSession(ctx, 'run', 'model', 1_170_000), { why: 'in use, or a step was cut off' }, 'a second step does not go on in it');
  await releaseSession(ctx, 'run', 'model', undefined, 1_180_000);
  assert.deepEqual(JSON.parse(text()), { conversationId: '', at: 1_180_000, steps: 0, tokens: 0, busy: false });
  await releaseSession(ctx, 'run', 'model', { conversationId: 'bad id!', steps: 3, tokens: 1 }, 1_190_000);
  assert.equal(JSON.parse(text()).conversationId, '', 'a conversation that is not one is not kept');
  assert.equal(await claimSession(ctx, 'other-run', 'dax', 1_000_000).then((claim) => claim.why), 'none yet', 'each run and each agent has its own');
});

test('a database that cannot be read or written leaves the step a conversation of its own instead of failing it', async (t) => {
  t.mock.method(console, 'error', () => {});
  const { ctx } = testStore();
  const broken = { ...ctx, getDataClient: () => { throw new Error('HTTP Error 503'); } };
  assert.equal(await claimSession(broken, 'run', 'model'), undefined);
});

test('the claim and the release carry the copy of the model that the conversation read, and a conversation that read another copy is not gone on in', async () => {
  const { ctx, rows } = testStore();
  const text = () => rows.AgentArtifact.filter((row) => row.name === sessionArtifact('model')).map((row) => row.content).join('');
  await claimSession(ctx, 'run', 'model', 1_000_000, 'copy-1');
  await releaseSession(ctx, 'run', 'model', { conversationId: 'conv_0123456789abcdef', steps: 1, tokens: 1_000, stamp: 'copy-1' }, 1_100_000);
  assert.equal(JSON.parse(text()).stamp, 'copy-1');
  assert.equal((await claimSession(ctx, 'run', 'model', 1_160_000, 'copy-1')).earlier.conversationId, 'conv_0123456789abcdef');
  assert.equal(JSON.parse(text()).stamp, 'copy-1', 'the claim keeps it');
  await releaseSession(ctx, 'run', 'model', { conversationId: 'conv_0123456789abcdef', steps: 2, tokens: 2_000, stamp: 'copy-1' }, 1_200_000);
  assert.deepEqual(await claimSession(ctx, 'run', 'model', 1_260_000, 'copy-2'), { why: 'the model changed since' });
  assert.equal(JSON.parse(text()).conversationId, '', 'the conversation is dropped, and a new one is claimed');
});

test('each lane keeps a conversation of its own for each agent, so that steps that run at the same time never share one', async () => {
  const { ctx, rows } = testStore();
  assert.deepEqual([sessionArtifact('model'), sessionArtifact('model', 1), sessionArtifact('model', 3), sessionArtifact('dax', 2)], ['session-model-1', 'session-model-1', 'session-model-3', 'session-dax-2']);
  assert.deepEqual([1, 8].map(laneOf), [1, 8]);
  assert.deepEqual([0, 9, 2.5, '1', null].map(laneOf), [0, 0, 0, 0, 0]);
  assert.equal(MAX_LANES, 8);
  const text = (lane) => rows.AgentArtifact.filter((row) => row.name === sessionArtifact('model', lane)).map((row) => row.content).join('');
  await claimSession(ctx, 'run', 'model', 1_000_000, undefined, 1);
  await claimSession(ctx, 'run', 'model', 1_000_000, undefined, 2);
  await releaseSession(ctx, 'run', 'model', { conversationId: 'conv_lane_one_0123456', steps: 1, tokens: 10 }, 1_100_000, 1);
  await releaseSession(ctx, 'run', 'model', { conversationId: 'conv_lane_two_0123456', steps: 1, tokens: 20 }, 1_100_000, 2);
  assert.equal(JSON.parse(text(1)).conversationId, 'conv_lane_one_0123456');
  assert.equal(JSON.parse(text(2)).conversationId, 'conv_lane_two_0123456');
  assert.equal((await claimSession(ctx, 'run', 'model', 1_160_000, undefined, 2)).earlier.conversationId, 'conv_lane_two_0123456');
  assert.equal(JSON.parse(text(2)).busy, true, 'lane 2 is in use');
  assert.equal(JSON.parse(text(1)).busy, false, 'lane 1 is not');
  assert.equal((await claimSession(ctx, 'run', 'model', 1_160_000, undefined, 1)).earlier.conversationId, 'conv_lane_one_0123456', 'a step of another lane is not held up by it');
  assert.equal(await claimSession(ctx, 'run', 'model', 1_160_000, undefined, 3).then((claim) => claim.why), 'none yet', 'a lane that has no conversation yet starts one');
});

test('a record that cannot be read is replaced, so the reuse does not stay off for the rest of the run', async () => {
  const { ctx, rows } = testStore();
  // Two steps that wrote the record at the same moment can leave two copies of its first part, which no read accepts.
  const copy = (id) => ({ id, owner_id: 'test-owner', referenceId: 'run', name: sessionArtifact('model'), part: 0, content: '{}' });
  rows.AgentArtifact.push(copy('a'), copy('b'));
  assert.deepEqual(await claimSession(ctx, 'run', 'model', 1_000_000), { why: 'the record could not be read' });
  const left = rows.AgentArtifact.filter((row) => row.name === sessionArtifact('model'));
  assert.equal(left.length, 1);
  assert.equal(JSON.parse(left[0].content).busy, true);
  assert.deepEqual(await claimSession(ctx, 'run', 'model', 1_010_000), { why: 'none yet' }, 'the record is readable again: it holds a claim with no conversation yet');
});
